/**
 * 回执的状态机：`exhausted` 与「重交成功」不能两头都写（生产实证 2026-11-24，豆见 会话 494 / 分身 `samwupnaf3qqc3`）。
 *
 * 现场：分身完成 → 回执 `subagent-report:<runId>` 投进父会话，父会话正忙所以排队；用户点了一次停止，排队项被
 * `withdrawQueuedInputs()` 结算成 `unanswered`/`aborted`（无 entry），队列恢复又把它当匿名副本重投了一遍。巡检看到
 * 原 id 已死 → 换 `:re` 重交（`receipt_attempts: 1`），`:re` 也一直在排队。15 分钟到，巡检把这一行判成 `exhausted`
 * 并写了一条「任务 #x 的回执没能送到」；**十几秒之后那条 `:re` 就进了转录** —— 于是界面上同时挂着「没能送到」
 * 与回执本身，而 `delivered_at` 永远是 NULL、`meta.receipt` 永远 `exhausted`。
 *
 * 根因：`planReceiptStep` 的放弃分支在 `observe`（还在排队）之前就命中 —— 排队中的回执是「还没轮到」，不是「死了」；
 * 判死之后账本再也不看这一行（巡检谓词只认 `receipt='required'`），迟到落地的那条永远盖不上章。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 父会话忙：第一次回执排队后被停止撤掉（结算 `aborted`），巡检换 `:re`，`:re` 继续排队 | 15 分钟到也不判死（不写 note、不换 key、不再交）；之后 `:re` 落地 → `delivered_at` 落库、`receipt` 仍是 `required`；队列里的匿名副本被清掉，别的回执与用户消息一条不动；队列投影带 `notice`（不是「收到 X 的消息」） |
 * | 2 | 已经 `exhausted` 的行（线上那一行的状态）：那条 `:re` 后来才进转录 | 巡检回滚成已送达：写 `delivered_at`、`receipt` 回到 `required`、不重交、不写第二条 note |
 * | 3 | `exhausted` 且记录是死的 | 一次都不再交（提交数不变）、不写 note、状态不动 |
 * | 4 | 放弃时队列里还挂着同 taskId 的匿名副本（`requeueWithdrawn()` 重投那条） | 放弃与清场同一步：副本 settle 成 `superseded` 并移出队列，诱饵与用户消息不动；此后不再交、不再写 note |
 * | 5 | 停止 → 队列恢复 → 16 分钟 → 副本落地（#502） | 恢复入队的那条拿的是与原回执同源的 id（`receipt-copy:<workId>:<token>`）并记进账本；副本还排队时**不判死、不清副本、不换 `:re`**；它进了转录 → `delivered_at` 落库、`receipt` 仍是 `required`、没有多余的 exhausted note |
 * | 6 | 恢复入队后连副本也死了（#502） | 正常 `exhausted`：副本不是免死金牌；note 只写一条，之后不再交 |
 * | 7 | 已经送达的行：队列里又冒出一条同 taskId 的旧副本，再停止一次（#502） | 不记新副本（账本不回头追已送达的行），重投只当普通消息；队列里别人的副本与用户消息一条不动 |
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-state-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-state-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { InboxDoc, LiveDoc } = await import('@earendil-works/pi-durable');
const { DatabaseSync } = await import('node:sqlite');
const { receiptStateOf } = await import('../src/runtime/delivery-ledger.js');
type ReceiptStateOfRow = import('../src/runtime/delivery-ledger.js').ReceiptStateOfRow;

const ctx = BACKGROUND_CONTEXT;
const MODEL = { provider: 'pi-test', modelId: 'test-plain' };

after(async () => {
  await platform.stop();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

interface Fixture {
  botId: string;
  dmKey: string;
  dmId: number;
}

async function fixture(name: string): Promise<Fixture> {
  const bot = platform.store.createBot({ name, model: MODEL });
  const dm = await platform.ensureDmThread(bot.id);
  return { botId: bot.id, dmKey: String(dm.id), dmId: Number(dm.id) };
}

/** 让 dm 看起来正在跑一轮：交回执时它会**排队**（用户现场就是父会话忙）。 */
async function fakeRunning(dmId: number): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, dmId as never);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, ctx);
  assert.equal((await platform.liveState(String(dmId))).running, true, 'dm 现在是「忙」的');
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

/** 把这一行的时间往前拨：`completed_at` 决定退避与放弃时刻，`next_check_at` 决定这一扫看不看它。 */
function ageRow(workId: string, minutesAgo: number): void {
  platform.db.db
    .prepare(`UPDATE work_items SET completed_at = ?, meta = json_set(meta, '$.next_check_at', ?) WHERE id = ?`)
    .run(Date.now() - minutesAgo * 60_000, Date.now() - 1, workId);
}

/** 直接把账本这一行摆成「放弃过 / 记着某个 receipt_id」，模拟线上已经写坏的那一行。 */
function forceReceiptMeta(workId: string, receipt: 'required' | 'exhausted', receiptId: string, attempts: number): void {
  platform.db.db
    .prepare(
      `UPDATE work_items
          SET meta = json_set(COALESCE(meta, '{}'), '$.receipt', ?, '$.receipt_id', ?, '$.receipt_attempts', ?)
        WHERE id = ?`,
    )
    .run(receipt, receiptId, attempts, workId);
}

function rowOf(workId: string): { delivered_at: number | null; meta: string } {
  return platform.db.db.prepare('SELECT delivered_at, meta FROM work_items WHERE id = ?').get(workId) as {
    delivered_at: number | null;
    meta: string;
  };
}

function stateOf(workId: string): ReceiptStateOfRow {
  return receiptStateOf(rowOf(workId).meta);
}

/**
 * 父会话里所有提交（巡检 / 刷桶器每次交付都留一条记录）。
 *
 * 走第二条连接读 `runtime.db` 的 `submissions` 表，不走 `inspect()`：`inspect()` 只交出还活着的那批，结算过的
 * （`unanswered` / `done`）根本不在里面，用它数「有没有多出一条提交」会永远数到 0。
 *
 * 两个坑：`readOnly` 打开读不到 pi-durable 那条连接还没 checkpoint 的 WAL 内容（表在、行不在）；`request_id`
 * 列存的是 **JSON 值**（裸串带引号），要 `json_extract`。
 */
function submissionsOf(fx: Fixture): Array<{ id: number; requestId?: string; status?: string }> {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const rows = db
      .prepare(
        "SELECT id, json_extract(request_id, '$') AS requestId, status FROM submissions WHERE conversation_id = ? ORDER BY id",
      )
      .all(fx.dmId) as unknown as Array<{ id: number; requestId: string | null; status: string }>;
    return rows.map((row) => ({
      id: Number(row.id),
      ...(row.requestId === null || row.requestId === '' ? {} : { requestId: String(row.requestId) }),
      status: row.status,
    }));
  } finally {
    db.close();
  }
}

function submissionIdOf(fx: Fixture, requestId: string): number | undefined {
  return submissionsOf(fx).find((submission) => submission.requestId === requestId)?.id;
}

function submissionOf(fx: Fixture, requestId: string): { id: number; status?: string } | undefined {
  return submissionsOf(fx).find((submission) => submission.requestId === requestId);
}

/** 「没能送到」的 note 提交（`report-exhausted:` 前缀）。 */
function exhaustedNotes(fx: Fixture): string[] {
  return submissionsOf(fx)
    .map((submission) => submission.requestId ?? '')
    .filter((requestId) => requestId.startsWith('report-exhausted:'));
}

/** 队列恢复（`requeueWithdrawn()`）的形状：同一条回执再投一遍，但**丢掉 requestId**（旧版本的名副其实 Anonymous）。 */
async function queueAnonymousCopy(fx: Fixture, workId: string, text = `【匿名副本】${workId} 的旧回执，本该被清掉`): Promise<void> {
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: `[分身 #${workId} 完成] ${text}` }],
      whenBusy: 'followUp',
      entry: {
        kind: 'app.bot-message',
        data: {
          from: fx.botId,
          to: fx.botId,
          text,
          direction: 'reply',
          taskId: workId,
          notice: 'subagent-done',
          at: Date.now(),
        },
      } as never,
    },
    ctx,
  );
}

/** 一条带 requestId 的排队 input（巡检重交 / 刷桶器交出去的那条就是它）。 */
async function queueTracked(fx: Fixture, requestId: string, workId: string): Promise<number> {
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  const submission = await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: `[分身 #${workId} 完成] 回执正文` }],
      whenBusy: 'followUp',
      requestId,
      entry: {
        kind: 'app.bot-message',
        data: {
          from: fx.botId,
          to: fx.botId,
          text: '回执正文',
          direction: 'reply',
          taskId: workId,
          notice: 'subagent-done',
          at: Date.now(),
        },
      } as never,
    },
    ctx,
  );
  return Number(submission.id);
}

/**
 * 让队列里的这一条**真的落地**：与 inbox 边界用的是同两个 durable 原语（`appendEntry` + `placeSubmission`），
 * 不手写 submissions 记录。落地之后它就占着 inbox，按边界的规矩出队。
 */
async function landQueued(fx: Fixture, requestId: string, workId: string): Promise<void> {
  const id = submissionIdOf(fx, requestId);
  assert.ok(id !== undefined, `排队项 ${requestId} 应该在`);
  await platform.harnessInstance.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, fx.dmId as never);
    const items = inbox.items as unknown as Array<{ id: number }>;
    const index = items.findIndex((item) => String(item.id) === String(id));
    assert.ok(index >= 0, '排队项还在 inbox 里（这次落地的是队列里那条）');
    const entry = await tx.appendEntry(fx.dmId as never, {
      kind: 'app.bot-message',
      data: {
        from: fx.botId,
        to: fx.botId,
        text: `[分身 #${workId} 完成] 回执正文`,
        direction: 'reply',
        taskId: workId,
        notice: 'subagent-done',
        roundStatus: 'done',
        at: Date.now(),
      },
      model: [{ role: 'user', content: [{ type: 'text', text: '回执正文' }] }],
    } as never);
    tx.placeSubmission(id as never, entry.id);
    items.splice(index, 1);
  }, ctx);
  // `placeSubmission`：input 落地是 `placed`（`done` 是 write 的终态）。
  assert.equal(submissionOf(fx, requestId)?.status, 'placed', '落地之后记录是 placed（进了转录）');
}

/** 队列恢复重投出来的「回执副本」id（#502）：`receipt-copy:<workId>:<token>`。 */
function copyRequestIdsOf(fx: Fixture, workId: string): string[] {
  const prefix = `receipt-copy:${workId}:`;
  return submissionsOf(fx)
    .map((submission) => submission.requestId ?? '')
    .filter((requestId) => requestId.startsWith(prefix));
}

/** 父会话当前的排队项（用户看到的「排队中」那几行）。 */
async function queue(fx: Fixture): Promise<Array<{ text: string; origin?: string; notice?: string }>> {
  return (await platform.liveState(fx.dmKey)).queue;
}

async function queueTexts(fx: Fixture): Promise<string[]> {
  return (await queue(fx)).map((item) => item.text);
}

test('1. 排队中的 `:re` 到 15 分钟不判死；落地之后才算送达，且不写「没能送到」', async () => {
  const fx = await fixture('ReceiptStateQueued');
  const workId = 'sa-state-queued';
  const copyText = `【匿名副本】${workId} 的旧回执，本该被清掉`;
  const decoyText = '【匿名副本】sa-state-decoy 的旧回执，一条都不许动';
  await fakeRunning(fx.dmId);
  seedCompletedSubagent(fx, workId, Date.now() - 60_000);

  // 队列里先有一份「别的分身」的副本与一条用户消息：清理只认同一条回执，谁也不许误伤。
  await queueAnonymousCopy(fx, 'sa-state-decoy', decoyText);
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: '用户自己还没发出去的那句话' }],
      whenBusy: 'followUp',
      entry: { kind: 'app.chat', data: { author: 'user' } } as never,
    },
    ctx,
  );

  // 第一次交付：进队列（父会话忙），账本记下原 id，不盖章。
  await platform.flushReceiptBatches({ now: Date.now() });
  const firstId = submissionIdOf(fx, `subagent-report:${workId}`);
  assert.ok(firstId !== undefined, '第一次交付进了队列');
  assert.equal(stateOf(workId).receiptId, `subagent-report:${workId}`);
  assert.equal(rowOf(workId).delivered_at, null, '排队中不盖章');
  // 队列投影必须带结构化标记：否则前端只能画成「收到 <这只 Bot> 的消息（排队中）」（生产现场那一行）。
  const queuedReceipt = (await queue(fx)).find((item) => item.text.includes('真实路径：分身跑完了'));
  assert.equal(queuedReceipt?.origin, 'bot');
  assert.equal(queuedReceipt?.notice, 'subagent-done', '排队中的分身回执带 notice（不是一条普通消息）');

  // 用户点了一次停止：排队项被 abort 结算成 unanswered/aborted，队列恢复把它当匿名副本重投一遍（D118）。
  await platform.harnessInstance.abortSubmission(firstId as never, ctx, fx.dmId);
  assert.equal(submissionOf(fx, `subagent-report:${workId}`)?.status, 'unanswered');
  await queueAnonymousCopy(fx, workId, copyText);

  // 8 分钟后这一扫：原 id 已死 → 换一次 `:re`；队列里同一条回执的匿名副本顺手清掉。
  ageRow(workId, 8);
  await platform.sweepReceiptsOnce();
  assert.equal(stateOf(workId).receiptId, `subagent-report:${workId}:re`, '换了一次 `:re`');
  assert.equal(stateOf(workId).receiptAttempts, 1, '只换一次');
  const afterRetry = await queueTexts(fx);
  assert.equal(
    afterRetry.some((text) => text.includes(copyText)),
    false,
    '队列里同一条回执的匿名副本被结算成 superseded 并移出（用户看到的那行「排队中」）',
  );
  assert.ok(
    afterRetry.some((text) => text.includes(decoyText)),
    '别的分身的副本一条不动',
  );
  assert.ok(afterRetry.includes('用户自己还没发出去的那句话'), '用户自己的排队消息一条不动');

  // 16 分钟：`:re` 从头到尾都还在队列里排着 —— 它没死，这一行不能判死。
  ageRow(workId, 16);
  await platform.sweepReceiptsOnce();
  const waiting = stateOf(workId);
  assert.equal(waiting.receipt, 'required', '排队中的回执不许被判 exhausted');
  assert.equal(rowOf(workId).delivered_at, null, '还没落地就不盖章');
  assert.equal(waiting.receiptAttempts, 1, '不再换 key、不再交第二条');
  assert.deepEqual(exhaustedNotes(fx), [], '没有写「回执没能送到」的 note');
  assert.ok(
    (await queueTexts(fx)).some((text) => text.includes('真实路径：分身跑完了')),
    '那条回执还在队列里等着',
  );

  // 父会话空下来，`:re` 被边界放进转录 —— 这一条到这里才算真的送达。
  await landQueued(fx, `subagent-report:${workId}:re`, workId);
  ageRow(workId, 20);
  await platform.sweepReceiptsOnce();
  const delivered = rowOf(workId);
  assert.ok(delivered.delivered_at !== null && delivered.delivered_at > 0, '进了转录就盖 delivered_at');
  assert.equal(receiptStateOf(delivered.meta).receipt, 'required', '送达态（exhausted 从没落定过）');
  assert.deepEqual(exhaustedNotes(fx), [], '全程没有第二条「没送到」');
});

test('2. 已经 exhausted 的行：那条 `:re` 后来进了转录 → 回滚成已送达，不重交、不写第二条 note', async () => {
  const fx = await fixture('ReceiptStateRollback');
  const workId = 'sa-state-rollback';
  const requestId = `subagent-report:${workId}:re`;
  await fakeRunning(fx.dmId);
  // 线上那一行：15 分钟判死时 `:re` 已经在队列里，note 写了，之后那条 `:re` 才落地。
  seedCompletedSubagent(fx, workId, Date.now() - 20 * 60_000);
  forceReceiptMeta(workId, 'exhausted', requestId, 1);
  await queueTracked(fx, requestId, workId);
  await landQueued(fx, requestId, workId);

  await platform.sweepReceiptsOnce();
  const row = rowOf(workId);
  const state = receiptStateOf(row.meta);
  assert.ok(row.delivered_at !== null && row.delivered_at > 0, '迟到落地的那条也必须盖章');
  assert.equal(state.receipt, 'required', '`exhausted` 回滚成送达态（与其它已送达的行同一个形状）');
  assert.equal(state.receiptAttempts, 1, '不因为回滚再换 key');
  assert.deepEqual(exhaustedNotes(fx), [], '不写第二条「没能送到」');

  // 再扫一次：已经送达的行不再被捞，也不重复盖章。
  const stampedAt = row.delivered_at;
  await platform.sweepReceiptsOnce();
  assert.equal(rowOf(workId).delivered_at, stampedAt, '盖章只写一次');
  assert.equal(receiptStateOf(rowOf(workId).meta).receipt, 'required');
});

test('3. `exhausted` 一旦落定就不再重交：记录是死的也不换 key、不再写 note', async () => {
  const fx = await fixture('ReceiptStateTerminal');
  const workId = 'sa-state-terminal';
  seedCompletedSubagent(fx, workId, Date.now() - 30 * 60_000);
  forceReceiptMeta(workId, 'exhausted', `subagent-report:${workId}:re`, 1);
  const before = submissionsOf(fx).length;

  await platform.sweepReceiptsOnce();
  await platform.sweepReceiptsOnce();

  assert.equal(submissionsOf(fx).length, before, '一条新提交都没有（原 id / `:re` 都不再交）');
  assert.deepEqual(exhaustedNotes(fx), [], '不回写第二条 note');
  const row = rowOf(workId);
  assert.equal(receiptStateOf(row.meta).receipt, 'exhausted', '状态不动');
  assert.equal(receiptStateOf(row.meta).receiptAttempts, 1);
  assert.equal(row.delivered_at, null);
});

test('4. 放弃时队列里还挂着同 taskId 的匿名副本：与 note 同一步把它收掉，别的两位不动', async () => {
  const fx = await fixture('ReceiptStateExhaustedCopy');
  const workId = 'sa-state-exhausted-copy';
  const copyText = `【匿名副本】${workId} 的旧回执，放弃之后不许再落地`;
  const decoyText = '【匿名副本】sa-state-decoy-2 的旧回执，一条都不许动';
  await fakeRunning(fx.dmId);
  // 这一行：`:re` 已经用掉、还没放弃（`required`）。那条 `:re` 被停止撤掉 → 记录死了，队列里留下它的匿名副本。
  seedCompletedSubagent(fx, workId, Date.now() - 20 * 60_000);
  forceReceiptMeta(workId, 'required', `subagent-report:${workId}:re`, 1);
  const retryId = await queueTracked(fx, `subagent-report:${workId}:re`, workId);
  await queueAnonymousCopy(fx, workId, copyText);
  await queueAnonymousCopy(fx, 'sa-state-decoy-2', decoyText);
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: '用户自己还没发出去的那句话' }],
      whenBusy: 'followUp',
      entry: { kind: 'app.chat', data: { author: 'user' } } as never,
    },
    ctx,
  );
  await platform.harnessInstance.abortSubmission(retryId as never, ctx, fx.dmId);
  assert.equal(submissionOf(fx, `subagent-report:${workId}:re`)?.status, 'unanswered');

  // 巡检：`:re` 已死、等满 15 分钟 → 放弃。放弃与清场同一步：队列里那条副本不许再跑一整轮。
  await platform.sweepReceiptsOnce();
  const row = rowOf(workId);
  assert.equal(receiptStateOf(row.meta).receipt, 'exhausted', '判死');
  assert.equal(exhaustedNotes(fx).length, 1, '写了一条「没能送到」');
  const queuedNow = await queueTexts(fx);
  assert.equal(
    queuedNow.some((text) => text.includes(copyText)),
    false,
    '同 taskId 的匿名副本被收掉（否则它与「没能送到」直接打架）',
  );
  assert.ok(queuedNow.some((text) => text.includes(decoyText)), '别的分身的副本一条不动');
  assert.ok(queuedNow.includes('用户自己还没发出去的那句话'), '用户自己的排队消息一条不动');
  const copy = submissionsOf(fx).find((submission) => submission.requestId === undefined && submission.status === 'unanswered');
  assert.ok(copy !== undefined, '副本的提交记录被结算过（不是凭空消失）');

  // 再扫两次：不再交、不再写第二条 note。
  const after = submissionsOf(fx).length;
  await platform.sweepReceiptsOnce();
  await platform.sweepReceiptsOnce();
  assert.equal(submissionsOf(fx).length, after, '放弃之后一条新提交都没有');
  assert.equal(exhaustedNotes(fx).length, 1, 'note 只有那一条');
});

test('5. 停止 → 重新入队 → 后续送达：副本受同一账本追踪，不判死、不清副本、最终盖章', async () => {
  const fx = await fixture('ReceiptRequeueDelivered');
  const workId = 'sa-requeue-delivered';
  await fakeRunning(fx.dmId);
  seedCompletedSubagent(fx, workId, Date.now() - 60_000);

  // 第一次交付：父会话忙，回执进队列；账本记下原 id，还没有副本。
  await platform.flushReceiptBatches({ now: Date.now() });
  assert.ok(submissionIdOf(fx, `subagent-report:${workId}`) !== undefined, '第一次交付进了队列');
  assert.deepEqual(stateOf(workId).receiptCopies, [], '还没停止过，没有副本');

  // 用户点了一次停止：原 id 被撤（`unanswered` / `aborted`），队列恢复把同一条回执重新入队。
  await platform.abortThread(fx.dmKey);
  assert.equal(submissionOf(fx, `subagent-report:${workId}`)?.status, 'unanswered', '原 id 被停止撤掉');
  const copies = copyRequestIdsOf(fx, workId);
  assert.equal(copies.length, 1, '恢复入队的那条用的是与原回执同源的 id（不是匿名副本）');
  assert.deepEqual([...stateOf(workId).receiptCopies], copies, '账本记下了这条副本');
  assert.equal(rowOf(workId).delivered_at, null, '只是排队，不盖章');
  assert.equal((await queueTexts(fx)).filter((text) => text.includes('真实路径：分身跑完了')).length, 1, '队列里只有这一份');

  // 16 分钟：原 id 已经死了，但副本还在队列里排着 —— 这一行不许判死，也不许把副本清掉。
  ageRow(workId, 16);
  await platform.sweepReceiptsOnce();
  assert.equal(stateOf(workId).receipt, 'required', '副本还在排队 ⇒ 不许判 exhausted');
  assert.equal(rowOf(workId).delivered_at, null, '还没落地就不盖章');
  assert.equal(stateOf(workId).receiptAttempts, 0, '副本排队时不换 `:re`（不许影子重交）');
  assert.deepEqual(exhaustedNotes(fx), [], '没有写「回执没能送到」的 note');
  assert.ok(
    (await queueTexts(fx)).some((text) => text.includes('真实路径：分身跑完了')),
    '那份副本还在队列里：放弃那一刻不许把它清掉',
  );

  // 父会话空下来，副本被边界放进转录 —— 到这里才算真的送达。
  await landQueued(fx, copies[0]!, workId);
  ageRow(workId, 16);
  await platform.sweepReceiptsOnce();
  const delivered = rowOf(workId);
  assert.ok(delivered.delivered_at !== null && delivered.delivered_at > 0, '副本进了转录也算送达：盖 delivered_at');
  assert.equal(receiptStateOf(delivered.meta).receipt, 'required', '送达态（exhausted 从没落定过）');
  assert.deepEqual(exhaustedNotes(fx), [], '全程没有「没送到」的 note');

  // 再扫一次：盖章只写一次，队列里也不会再多出一条回执。
  const stampedAt = delivered.delivered_at;
  await platform.sweepReceiptsOnce();
  assert.equal(rowOf(workId).delivered_at, stampedAt, '盖章只写一次');
  assert.deepEqual(await queueTexts(fx), [], '副本落地后队列是空的（没有留下第二条）');
});

test('6. 恢复入队后连副本也死了：正常判 exhausted，副本不是免死金牌', async () => {
  const fx = await fixture('ReceiptRequeueExhausted');
  const workId = 'sa-requeue-exhausted';
  await fakeRunning(fx.dmId);
  seedCompletedSubagent(fx, workId, Date.now() - 60_000);
  await platform.flushReceiptBatches({ now: Date.now() });
  await platform.abortThread(fx.dmKey);

  const copies = copyRequestIdsOf(fx, workId);
  assert.equal(copies.length, 1, '恢复入队的那条带着同源 id');
  // 这条副本也被人撤掉、这次不再放回去：账本认识的每一条都死了。
  const copySubmissionId = submissionIdOf(fx, copies[0]!);
  assert.ok(copySubmissionId !== undefined, '副本是一条真提交');
  await platform.harnessInstance.abortSubmission(copySubmissionId as never, ctx, fx.dmId);
  assert.equal(submissionOf(fx, copies[0]!)?.status, 'unanswered', '副本也死了');

  ageRow(workId, 16);
  await platform.sweepReceiptsOnce();
  const row = rowOf(workId);
  assert.equal(receiptStateOf(row.meta).receipt, 'exhausted', '副本也死了就该正常放弃');
  assert.equal(row.delivered_at, null);
  assert.equal(exhaustedNotes(fx).length, 1, '写了一条「没能送到」');

  // 放弃之后不再交、不再写第二条 note。
  const after = submissionsOf(fx).length;
  await platform.sweepReceiptsOnce();
  await platform.sweepReceiptsOnce();
  assert.equal(submissionsOf(fx).length, after, '放弃之后一条新提交都没有');
  assert.equal(exhaustedNotes(fx).length, 1, 'note 只有那一条');
});

test('7. 已经送达的行不再记副本：旧副本重投只当普通消息，别人的副本与用户消息一条不动', async () => {
  const fx = await fixture('ReceiptRequeueAfterDelivery');
  const workId = 'sa-requeue-after-delivery';
  const decoyText = '【匿名副本】sa-requeue-after-decoy 的旧回执，一条都不许动';
  await fakeRunning(fx.dmId);
  seedCompletedSubagent(fx, workId, Date.now() - 60_000);
  await platform.flushReceiptBatches({ now: Date.now() });
  await platform.abortThread(fx.dmKey);
  const copies = copyRequestIdsOf(fx, workId);
  await landQueued(fx, copies[0]!, workId);
  ageRow(workId, 16);
  await platform.sweepReceiptsOnce();
  const stampedAt = rowOf(workId).delivered_at;
  assert.ok(stampedAt !== null, '先送到（走副本落地这条路）');
  const tracked = [...stateOf(workId).receiptCopies];

  // 送达之后队列里又冒出一条同 taskId 的旧副本，旁边还排着别的回执与用户自己的话。
  await fakeRunning(fx.dmId);
  await queueAnonymousCopy(fx, workId, '【匿名副本】已经送达的那份回执的旧副本');
  await queueAnonymousCopy(fx, 'sa-requeue-after-decoy', decoyText);
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: '用户自己还没发出去的那句话' }],
      whenBusy: 'followUp',
      entry: { kind: 'app.chat', data: { author: 'user' } } as never,
    },
    ctx,
  );

  // 再停止一次：账本已经不再追这一行（盖章了），重投只当普通消息 —— 不记副本、不动账本。
  await platform.abortThread(fx.dmKey);
  assert.deepEqual([...stateOf(workId).receiptCopies], tracked, '已经送达的行不记新副本');
  assert.equal(copyRequestIdsOf(fx, workId).length, tracked.length, '也没有多出一条 `receipt-copy:` 提交');
  assert.equal(rowOf(workId).delivered_at, stampedAt, '送达之后的重投不改账本');
  const queuedNow = await queueTexts(fx);
  assert.ok(
    queuedNow.some((text) => text.includes('已经送达的那份回执的旧副本')),
    '旧副本照旧被放回队列（它已经是普通消息了）',
  );
  assert.ok(queuedNow.some((text) => text.includes(decoyText)), '别的回执的副本一条不动');
  assert.ok(queuedNow.includes('用户自己还没发出去的那句话'), '用户自己的排队消息一条不动');
});
