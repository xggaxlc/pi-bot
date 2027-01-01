/**
 * #512 第 1、2 条的回归（真 `Platform` + 真 SQLite + 真 pi-durable 底座）：
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 巡检已过预检、Stop 随后命中，且恢复意图没来得及跑就「进程退出」（#512-1） | 绝不判死；撤回意图落库后重启的一拍按 `stop_recovery` 补齐，最终照常送达 |
 * | 2 | 原请求已进转录、账本 active 却是 `:re`（#512-2 场景 1） | 启动对账按完整历史认出来直接盖章，不再补投 |
 * | 3 | 原件与旧副本同时排队（#512-2 场景 2） | 只留一条在途提交，其余当场作废，最终转录里只有一条回执 |
 * | 4 | 历史 `exhausted` 行在对账**之后**才落地（#512-2 场景 3） | 观察窗口不提前结束（与 #514 同一套机制），之后仍能补盖章 |
 *
 * 第 3 条（巡检逐行兜住毒行、同拍后续照投、`failed` 计数）已由
 * `test/receipt-outbox-migration.test.ts` 的「#511 巡检毒行」覆盖，这里不重复。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-512-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-512-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { LiveDoc } = await import('@earendil-works/pi-durable');
const {
  enqueueReceipt,
  getReceipt,
  markReceiptWithdrawn,
  migrateLegacyReceiptsToOutbox,
} = await import('../src/runtime/delivery/receipt-outbox-store.js');
const { RECEIPT_GIVE_UP_MS } = await import('../src/runtime/delivery/sweep.js');
const { receiptRetryRequestId, subagentReportRequestId } = await import('../src/runtime/work-ids.js');

type ReceiptOutbox = import('../src/runtime/delivery/receipt-outbox.js').ReceiptOutbox;
type LegacyReconcileReport = import('../src/runtime/delivery/receipt-outbox.js').LegacyReconcileReport;

const ctx = BACKGROUND_CONTEXT;
const MODEL = { provider: 'pi-test', modelId: 'test-plain' };
/** 回执正文里稳定出现的标记：用来数「转录里到底进了几条回执」。 */
const MARK = '回执正文';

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

let botSeq = 0;

async function fixture(name: string): Promise<Fixture> {
  botSeq += 1;
  const bot = platform.store.createBot({ name: `${name}${botSeq}`, model: MODEL });
  const dm = await platform.ensureDmThread(bot.id);
  const fx = { botId: bot.id, dmKey: String(dm.id), dmId: Number(dm.id) };
  // 会话「正在跑」：新提交才会排队（in-flight），这正是回执被 Stop 撤回的前提。
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, fx.dmId as never);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, ctx);
  return fx;
}

function seedWork(input: {
  id: string;
  owner: string;
  origin: string;
  completedAt: number;
  meta?: Record<string, unknown>;
}): void {
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', ?, ?, '', 2, 0, ?, ?, ?, NULL, ?)`,
    )
    .run(
      input.id,
      input.owner,
      input.owner,
      input.origin,
      `分身 ${input.id}`,
      MARK,
      input.completedAt,
      input.completedAt,
      input.completedAt,
      JSON.stringify(input.meta ?? {}),
    );
}

function deliveredAtOf(workId: string): number | null {
  const row = platform.db.db.prepare('SELECT delivered_at FROM work_items WHERE id = ?').get(workId) as {
    delivered_at: unknown;
  };
  return row.delivered_at == null ? null : Number(row.delivered_at);
}

interface SubmissionRow {
  readonly id: number;
  readonly requestId?: string;
  readonly status: string;
  readonly hasEntry: boolean;
}

function submissionsOf(fx: Fixture): SubmissionRow[] {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const rows = db
      .prepare(
        `SELECT id, request_id AS requestId, status,
                json_extract(record, '$.entry') IS NOT NULL AS hasEntry
           FROM submissions WHERE conversation_id = ? ORDER BY id`,
      )
      .all(fx.dmId) as unknown as Array<{
      id: number;
      requestId: string | null;
      status: string;
      hasEntry: number;
    }>;
    return rows.map((row) => ({
      id: Number(row.id),
      ...(row.requestId === null || row.requestId === '' ? {} : { requestId: String(row.requestId) }),
      status: row.status,
      hasEntry: Number(row.hasEntry) === 1,
    }));
  } finally {
    db.close();
  }
}

function submissionOf(fx: Fixture, requestId: string): SubmissionRow | undefined {
  return submissionsOf(fx).find((submission) => submission.requestId === requestId);
}

/** 「没能送到」的 note 是独立提交（`report-exhausted:` 前缀）：一条都不许出现。 */
function exhaustedNotes(fx: Fixture): string[] {
  return submissionsOf(fx)
    .map((s) => s.requestId ?? '')
    .filter((requestId) => requestId.startsWith('report-exhausted:'));
}

/** 转录里有几条回执（读真转录，不是读账本）。 */
async function transcriptReceipts(fx: Fixture): Promise<number> {
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  const page = await conversation!.entries({ order: 'ascending' }, 200, undefined, ctx);
  return page.items.filter((entry) => JSON.stringify(entry.data ?? '').includes(MARK)).length;
}

async function queueBotMessage(
  fx: Fixture,
  input: { requestId?: string; workId: string; text: string },
): Promise<number> {
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  const submission = await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: input.text }],
      whenBusy: 'followUp',
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      entry: {
        kind: 'app.bot-message',
        data: {
          from: fx.botId,
          to: fx.botId,
          text: input.text,
          direction: 'reply',
          taskId: input.workId,
          notice: 'subagent-done',
          at: Date.now(),
        },
      } as never,
    },
    ctx,
  );
  return Number(submission.id);
}

/** 把一条排队提交真正放进转录（`queued → placed` + 一条 entry）。 */
async function land(fx: Fixture, id: number, workId: string): Promise<void> {
  await platform.harnessInstance.commit(async (tx) => {
    const entry = await tx.appendEntry(fx.dmId as never, {
      kind: 'app.bot-message',
      data: {
        from: fx.botId,
        to: fx.botId,
        text: `［分身 #${workId} 完成] ${MARK}`,
        direction: 'reply',
        taskId: workId,
        notice: 'subagent-done',
        roundStatus: 'done',
        at: Date.now(),
      },
      model: [{ role: 'user', content: [{ type: 'text', text: MARK }] }],
    } as never);
    tx.placeSubmission(id as never, entry.id);
  }, ctx);
}

function receiptRow(id: string) {
  return getReceipt(platform.db.db, id);
}

async function reconcileLegacy(): Promise<LegacyReconcileReport> {
  return await (
    platform as unknown as { workRuntime: { reconcileLegacyReceipts(): Promise<LegacyReconcileReport> } }
  ).workRuntime.reconcileLegacyReceipts();
}

/** 生产 Outbox 本体（平台那张单写者执行器）：`sweepDueOnce` 才有 `failed` 这类逐行统计。 */
function outbox(): ReceiptOutbox {
  return (platform as unknown as { workRuntime: { outbox: ReceiptOutbox } }).workRuntime.outbox;
}

/**
 * 让一条 **pending** 回执这一拍就到期。`exhausted` 行的 `next_check_at` 是迟到落地观察窗口的截止时刻（#514），
 * 拨到过去就等于当场收窗，所以这里只碰 pending。
 */
function makeDue(receiptId: string): void {
  platform.db.db
    .prepare("UPDATE receipts SET next_check_at = 0 WHERE id = ? AND status = 'pending'")
    .run(receiptId);
}

/** seed 一条分身回执并完成首交。 */
async function seedReceipt(fx: Fixture, workId: string, completedAt: number): Promise<string> {
  seedWork({ id: workId, owner: fx.botId, origin: fx.dmKey, completedAt });
  const receiptId = subagentReportRequestId(workId);
  enqueueReceipt(platform.db.db, {
    id: receiptId,
    kind: 'subagent',
    conversationId: fx.dmKey,
    workIds: [workId],
    createdAt: completedAt,
    now: completedAt,
  });
  await platform.flushReceiptBatches();
  assert.equal(submissionOf(fx, receiptId)?.status, 'queued', '首交应该排队中');
  return receiptId;
}

/** 让某条提交一定进了转录：还在排队就落一次，已经落地就算数。 */
async function ensureLanded(fx: Fixture, requestId: string, workId: string): Promise<void> {
  const submission = submissionOf(fx, requestId);
  if (submission === undefined || submission.hasEntry) return;
  if (submission.status === 'queued') {
    await land(fx, submission.id, workId);
    return;
  }
  // 已经 placed / done：等底座或窗口那一拍盖章即可，这里不做任何事。
}

test('1. #512-1：巡检已过预检、Stop 随后命中且恢复意图没跑就「进程退出」→ 绝不判死，重启的一拍按 stop_recovery 补齐', async () => {
  const fx = await fixture('Issue512StopRace');
  const now = Date.now();
  const workId = 'sa-512-race';
  // 已经远超 15 分钟放弃上限：预检通过后若按老逻辑判死，这条回执就永久丢了。
  const receiptId = await seedReceipt(fx, workId, now - RECEIPT_GIVE_UP_MS - 60_000);
  const firstSubmission = submissionOf(fx, receiptId)!;
  makeDue(receiptId);

  let sweep: Promise<unknown> | undefined;
  // 巡检「先开始」：它已经通过预检（`isConversationRecovering` 为 false），正排在这条回执的锁上。
  await outbox().withReceiptLock(receiptId, async () => {
    // Stop 在这一瞬间命中。顺序与生产一致：撤回意图先落库（`ConversationQueue.abortWithQueueRecovery`
    // 在 abort 之前就这么写），再撤掉底座里的排队提交……
    markReceiptWithdrawn(platform.db.db, receiptId, Date.now());
    sweep = outbox().sweepDueOnce();
    await platform.harnessInstance.abortSubmission(firstSubmission.id as never, ctx, fx.dmId as never);
    // ……然后进程在这里退出：恢复意图（`outbox.recoverWithdrawn`）永远不会跑。
  });
  await sweep;

  const healed = receiptRow(receiptId)!;
  assert.equal(healed.status, 'pending', '撤回意图在，绝不允许判死（exhausted 就是永久丢回执）');
  assert.equal(healed.attemptSeq, 1, '重启后的那一拍必须按 stop_recovery 无损推进一次');
  assert.equal(healed.failureRetries, 0, 'Stop 恢复不消耗故障配额');
  assert.equal(healed.activeRequestId, receiptRetryRequestId(receiptId));
  assert.equal(healed.withdrawnAt, null, '意图已经被这次恢复清掉');
  assert.equal(submissionOf(fx, receiptRetryRequestId(receiptId))?.status, 'queued', ':re 已作为唯一活跃提交入队');
  assert.deepEqual(exhaustedNotes(fx), []);

  // 真实 Stop 路径同样走得通（`ConversationQueue` → 撤回意图 → `recoverWithdrawn`）：推进会 `:a2`。
  await platform.abortThread(fx.dmKey);
  const afterStop = receiptRow(receiptId)!;
  assert.equal(afterStop.attemptSeq, 2);
  assert.equal(afterStop.activeRequestId, `${receiptId}:a2`);
  assert.equal(afterStop.failureRetries, 0);

  // 最终照常送达，且转录里只有一条回执。
  await ensureLanded(fx, `${receiptId}:a2`, workId);
  makeDue(receiptId);
  await outbox().sweepDueOnce();
  assert.equal(receiptRow(receiptId)?.status, 'delivered');
  assert.ok((deliveredAtOf(workId) ?? 0) > 0);
  assert.equal(await transcriptReceipts(fx), 1, '只许一条回执进转录');
  assert.deepEqual(exhaustedNotes(fx), []);
});

test('2. #512-2 场景 1：原请求已进转录、账本 active 却是 :re → 启动对账按完整历史直接盖章，不补投', async () => {
  const fx = await fixture('Issue512LandedBase');
  const workId = 'sa-512-landed-base';
  const base = subagentReportRequestId(workId);
  const completedAt = Date.now() - 20 * 60_000;

  // 首交早就进了转录（旧版本写下的），但台账只记到「换过 key」：`receipt_id` 是 `:re`。
  const subId = await queueBotMessage(fx, { requestId: base, workId, text: `［分身 #${workId} 完成] ${MARK}` });
  await land(fx, subId, workId);
  seedWork({
    id: workId,
    owner: fx.botId,
    origin: fx.dmKey,
    completedAt,
    meta: { receipt: 'required', receipt_id: receiptRetryRequestId(base), receipt_attempts: 1 },
  });

  migrateLegacyReceiptsToOutbox(platform.db.db, { now: Date.now() });
  const migrated = receiptRow(base)!;
  assert.equal(migrated.status, 'pending');
  assert.equal(migrated.attemptSeq, 1, '迁移把 active 直接定成了 :re（#512-2 的假设前提）');
  assert.equal(migrated.activeRequestId, receiptRetryRequestId(base));

  const report = await reconcileLegacy();
  assert.equal(report.delivered, 1, '完整历史里有 entry 就必须在启动对账时盖章');
  assert.equal(receiptRow(base)?.status, 'delivered');
  assert.ok((deliveredAtOf(workId) ?? 0) > 0);
  assert.equal(submissionOf(fx, receiptRetryRequestId(base)), undefined, '绝不许补投 :re');

  // 之后每一拍都不许再交、也不许写「没能送到」。
  await outbox().sweepDueOnce();
  assert.equal(submissionOf(fx, receiptRetryRequestId(base)), undefined);
  assert.equal(await transcriptReceipts(fx), 1);
  assert.deepEqual(exhaustedNotes(fx), []);
});

test('3. #512-2 场景 2：原件与旧副本同时排队 → 只留一条在途提交，其余当场作废，转录里只有一条回执', async () => {
  const fx = await fixture('Issue512DoubleInflight');
  const workId = 'sa-512-double';
  const base = subagentReportRequestId(workId);
  const legacyCopy = `receipt-copy:${workId}:4242`;
  const completedAt = Date.now() - 20 * 60_000;

  // 两条都在队列里排着（升级前旧版本留下的现场）。
  await queueBotMessage(fx, { requestId: base, workId, text: `［分身 #${workId} 完成] 原件` });
  const copyId = await queueBotMessage(fx, { requestId: legacyCopy, workId, text: `［分身 #${workId} 完成] 旧副本` });
  seedWork({
    id: workId,
    owner: fx.botId,
    origin: fx.dmKey,
    completedAt,
    meta: { receipt: 'required', receipt_id: base, receipt_copies: [legacyCopy] },
  });

  migrateLegacyReceiptsToOutbox(platform.db.db, { now: Date.now() });
  const report = await reconcileLegacy();
  assert.equal(report.adopted, 1, '只收编一条');
  assert.equal(report.voided, 1, '多出来的在途提交必须当场作废');
  assert.equal(receiptRow(base)?.activeRequestId, base, '留在途的应该是最早的那条（原件）');
  assert.notEqual(submissionOf(fx, legacyCopy)?.status, 'queued', '旧副本不许继续排队');
  assert.equal(submissionsOf(fx).filter((s) => s.status === 'queued').length, 1, '底座里只允许一条在途提交');
  assert.notEqual(copyId, 0);

  // 在途那条落地 → 盖章；被作废的那条就算之后被人放回来也不该产生第二条回执。
  await land(fx, submissionOf(fx, base)!.id, workId);
  makeDue(base);
  await outbox().sweepDueOnce();
  assert.equal(receiptRow(base)?.status, 'delivered');
  await land(fx, copyId, workId);
  makeDue(base);
  await outbox().sweepDueOnce();
  assert.equal(receiptRow(base)?.status, 'delivered', '终态吸收：第二条落地不许把账本翻回去');
});

test('4. #512-2 场景 3：历史 exhausted 行在对账之后才落地 → 观察窗口不提前结束，仍能补盖章', async () => {
  const fx = await fixture('Issue512LateAfterBoot');
  const workId = 'sa-512-late';
  const base = subagentReportRequestId(workId);
  const completedAt = Date.now() - 20 * 60_000;

  await queueBotMessage(fx, { requestId: base, workId, text: `［分身 #${workId} 完成] ${MARK}` });
  seedWork({
    id: workId,
    owner: fx.botId,
    origin: fx.dmKey,
    completedAt,
    meta: { receipt: 'exhausted', receipt_id: base, receipt_attempts: 1 },
  });

  migrateLegacyReceiptsToOutbox(platform.db.db, { now: Date.now() });
  assert.equal(receiptRow(base)?.status, 'exhausted');

  // 第一次对账：底座里还没有 entry → 不许把观察标记清掉（清掉 = 之后再落地就永远补不上章）。
  const first = await reconcileLegacy();
  assert.equal(first.watching, 1, '24h 迁移窗口内必须点亮运行期观察窗口');
  const watched = receiptRow(base)!;
  assert.equal(watched.status, 'exhausted');
  assert.notEqual(watched.nextCheckAt, null, '必须留在迟到落地扫描里');
  assert.notEqual(watched.legacyCopies, null, '完整历史的观察标记不许提前清');

  // 对账之后才落地：窗口内的某一拍必须滚回 delivered，且不写「没能送到」。
  await ensureLanded(fx, base, workId);
  makeDue(base);
  await outbox().sweepDueOnce();
  assert.equal(receiptRow(base)?.status, 'delivered');
  assert.ok((deliveredAtOf(workId) ?? 0) > 0);
  assert.deepEqual(exhaustedNotes(fx), []);
});
