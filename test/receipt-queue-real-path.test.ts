/**
 * 分身回执送达之后，队列里那条同 `taskId` 的旧副本必须消失 —— **真路径**（第一版修死在哪，这里钉在哪）。
 *
 * 第一版把清理挂在 `deliverSubagent()` 上，review 插桩证明那条路对 `completed` / `timeout` 的分身一次都不走：
 * 这两种终态由 `receiptForMerge()` 写成 `meta.receipt = 'required'`（`delivery-ledger.ts`），终态那一刻只走
 * `shape.hold`（DM 卡 / progress / journal），**父会话那条 input 由刷桶器交**（`work-runtime.ts` 的
 * `batchFlush` → `WorkReceipts.submitWorkReceipt`，巡检 `:re` 重交也走同一个函数）。所以清理现在挂在
 * `submitWorkReceipt()` 里：回执真正写进去之后，按 `entry.data.taskId` 清掉同一条回执的其它排队副本。
 *
 * 这条用例跑的是**真 Platform**（`src/server.js`，与 `test/receipt-orphan.test.ts` 同一个造法）+ 真刷桶器
 * （`platform.flushReceiptBatches()`），只有「让 dm 看起来在忙」的那只幽灵 run 是夹具（`test/interrupt-handoff.test.ts`
 * 的做法：真跑一轮要模型）。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 分身 completed 行 `receipt='required'` + 队列里已有同 taskId 的匿名副本 | 刷桶一次后：回执进队列、**副本消失**（settle 成 `unanswered/superseded`）、别的分身回执与用户消息一条不动 |
 * | 2 | 同上，再扫一次巡检 | 回执那条不被误清（幂等） |
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-queue-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-queue-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { LiveDoc } = await import('@earendil-works/pi-durable');

type QueuedSubmission = import('../src/contracts/thread.js').QueuedSubmission;

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

const MODEL = { provider: 'pi-test', modelId: 'test-plain' };
const RUN_ID = 'sa-real-path';
const OTHER_RUN_ID = 'sa-decoy';
const STALE_TEXT = '［分身 #sa-real-path 完成] 旧副本：这条本该被清掉';

interface Fixture {
  botId: string;
  dmKey: string;
  dmId: number;
}

/** 一只开着待读的 dm：Bot + 它的主会话。 */
async function fixture(name: string): Promise<Fixture> {
  const bot = platform.store.createBot({ name, model: MODEL });
  const dm = await platform.ensureDmThread(bot.id);
  return { botId: bot.id, dmKey: String(dm.id), dmId: Number(dm.id) };
}

/**
 * 让 dm 看起来正在跑一轮：这样刷桶器交回执时它会**排队**（用户现场就是父会话忙），
 * 而且队列里的副本不会在边界那一刻被顺手放进转录（那样就测不到清理了）。
 */
async function fakeRunning(dmId: number): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, dmId);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, BACKGROUND_CONTEXT);
  assert.equal((await platform.liveState(String(dmId))).running, true, 'dm 现在是「忙」的');
}

async function clearRunning(dmId: number): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, dmId);
    delete (live as never as { run?: unknown }).run;
  }, BACKGROUND_CONTEXT);
}

/** 排队一条 input（harness 铸 id，不是手写）。`requestId` 给 `null` = 那条丢掉身份的匿名副本。 */
async function queueInput(
  fx: Fixture,
  input: { requestId: string | null; text: string; kind?: string; data?: Record<string, unknown> },
): Promise<number> {
  const conversation = await platform.harnessInstance.conversation(fx.dmId, BACKGROUND_CONTEXT);
  const submission = await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: input.text }],
      whenBusy: 'followUp',
      ...(input.requestId === null ? {} : { requestId: input.requestId }),
      entry: { kind: input.kind ?? 'app.chat', data: { text: input.text, at: Date.now(), ...input.data } } as never,
    },
    BACKGROUND_CONTEXT,
  );
  return Number(submission.id);
}

/** 一行「分身跑完了、账本要一条回执」的工作项（正常路径由 `app.work` 的终态写落这些列）。 */
function seedCompletedSubagent(fx: Fixture, workId: string, completedAt: number): void {
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', ?, ?, '', 3, 0, ?, ?, ?, NULL, ?)`,
    )
    .run(
      workId,
      fx.botId,
      fx.botId,
      fx.dmKey,
      `分身 ${workId}`,
      '真实路径：分身跑完了，回执该进父会话。',
      completedAt,
      completedAt,
      completedAt,
      JSON.stringify({ receipt: 'required' }),
    );
}

/** 父会话当前的排队项（用户看到的「排队中」那几行）。 */
async function queue(fx: Fixture): Promise<QueuedSubmission[]> {
  const live = await platform.liveState(fx.dmKey);
  return live.queue;
}

async function submissionOf(id: number): Promise<{ status?: string; reason?: string } | undefined> {
  const handle = await platform.harnessInstance.submission(id, BACKGROUND_CONTEXT);
  return (await handle?.status(BACKGROUND_CONTEXT)) as { status?: string; reason?: string } | undefined;
}

/** 把测试留下的排队项收干净，别让它们在 `platform.stop()` 时被放出去跑一轮。 */
async function drain(fx: Fixture): Promise<void> {
  await clearRunning(fx.dmId);
  const inspection = await platform.harnessInstance.inspect(BACKGROUND_CONTEXT);
  for (const submission of inspection.submissions) {
    if (submission.conversationId !== fx.dmId || submission.status !== 'queued') continue;
    await platform.harnessInstance.abortSubmission(submission.id, BACKGROUND_CONTEXT, fx.dmId);
  }
}

const texts = (items: QueuedSubmission[]): string[] => items.map((item) => item.text);

test('分身 completed 走刷桶器交付：同 taskId 的旧副本被 settle 成 superseded 并移出队列', async () => {
  const fx = await fixture('RealPath');
  const now = Date.now();
  await fakeRunning(fx.dmId);

  // 队列现状：一条旧副本（匿名，无 requestId）、一条别的分身的回执、一条用户消息。
  const staleId = await queueInput(fx, {
    requestId: null,
    text: STALE_TEXT,
    kind: 'app.bot-message',
    data: { taskId: RUN_ID, direction: 'reply', notice: 'subagent-done', from: fx.botId, to: fx.botId },
  });
  const decoyId = await queueInput(fx, {
    requestId: null,
    text: '［分身 #sa-decoy 完成] 这是另一项工作，别动我',
    kind: 'app.bot-message',
    data: { taskId: OTHER_RUN_ID, direction: 'reply', notice: 'subagent-done', from: fx.botId, to: fx.botId },
  });
  const userMessageId = await queueInput(fx, {
    requestId: null,
    text: '用户自己还没发出去的那句话',
    data: { author: 'user' },
  });

  assert.equal((await queue(fx)).length, 3, '三行都在队列里（夹具就位）');

  // 分身 completed + receipt='required'：刷桶器在窗口到点后把回执交给父会话。
  seedCompletedSubagent(fx, RUN_ID, now - 120_000);
  await platform.flushReceiptBatches({ now });

  const after = await queue(fx);
  const flat = texts(after);
  assert.equal(flat.includes(STALE_TEXT), false, '旧副本必须从队列里消失（用户现场那行「排队中」）');
  assert.ok(
    flat.some((text) => text.includes('真实路径：分身跑完了')),
    '真回执进了队列（证明刷桶器 / submitWorkReceipt 这条路真的跑到了）',
  );
  assert.ok(flat.includes('［分身 #sa-decoy 完成] 这是另一项工作，别动我'), '别的分身的回执一条不动');
  assert.ok(flat.includes('用户自己还没发出去的那句话'), '用户自己的排队消息一条不动');

  const stale = await submissionOf(staleId);
  assert.equal(stale?.status, 'unanswered', '副本的提交记录被结算');
  assert.equal(stale?.reason, 'superseded', '原因是 superseded（不是 aborted，也不是伪造的 done）');

  const decoy = await submissionOf(decoyId);
  assert.equal(decoy?.status, 'queued', '别的分身那条还在排队');
  assert.equal((await submissionOf(userMessageId))?.status, 'queued', '用户消息还在排队');

  const row = platform.db.db.prepare('SELECT meta FROM work_items WHERE id = ?').get(RUN_ID) as { meta: string };
  assert.equal(
    JSON.parse(row.meta).receipt_id,
    `subagent-report:${RUN_ID}`,
    '账本记下了这条回执的 id（下一步巡检 `:re` 用它）',
  );

  await drain(fx);
});

test('再扫一次巡检：真回执那条不会被误清（清理只认「同一 taskId 的其它副本」）', async () => {
  const fx = await fixture('RealPathIdempotent');
  const now = Date.now();
  // 工作项 id 是全库唯一的（`work_items` 主键），第二个用例换一个。
  const runId = `${RUN_ID}-2`;
  await fakeRunning(fx.dmId);

  await queueInput(fx, {
    requestId: null,
    text: `［分身 #${runId} 完成] 又一条旧副本`,
    kind: 'app.bot-message',
    data: { taskId: runId, direction: 'reply', notice: 'subagent-done', from: fx.botId, to: fx.botId },
  });
  seedCompletedSubagent(fx, runId, now - 120_000);
  await platform.flushReceiptBatches({ now });

  const flushed = await queue(fx);
  assert.equal(flushed.length, 1, '旧副本清掉，只剩真回执');
  assert.ok(flushed[0].text.includes('真实路径：分身跑完了'));

  // 巡检（`:re` 重交那条路也走 submitWorkReceipt）再跑一次：没有副本可清，真回执也不能被清掉。
  await platform.sweepReceiptsOnce();
  const swept = await queue(fx);
  assert.equal(swept.length, 1, '真回执还在队列里');
  assert.ok(swept[0].text.includes('真实路径：分身跑完了'));

  await drain(fx);
});
