/**
 * #518 四条边界回归（真 `Platform` + 真 SQLite + 真 `pi-durable` 底座）：
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 巡检已过预检，Stop 已落 `withdrawn_at` 但尚未 `abort` 时巡检先读到 `queued`，随后 `abort` 且进程退出（#518-1） | 巡检看到 `queued` 不清 `withdrawn_at`、不往后推 `next_check_at`；重启巡检仍认出跨重启证据按 `stop_recovery` 补齐，绝不判死 |
 * | 2 | 原请求已进转录（含未盖章 `required` 与已盖章 `delivered` 两种遗留状态），旧副本仍在 `pi-durable` 排队（#518-2） | 启动对账盖章送达后仍继续撤回全部多余在途副本，队列清空、转录仅一条回执 |
 * | 3 | 升级对账撤回多余排队副本时 `abortSubmission` 抛错（分别测 `pending` 收编与已落地 `delivered` 两条路径）（#518-3） | 保留待清理副本 ID 在 `legacy_copies_json`（不计 `cleared`、计 `failed`）；下次启动对账重试并成功作废、随后清掉标记 |
 * | 4 | 回执在窗口内最后一次巡检之后、观察截止之前进转录，下一拍时已过 `next_check_at`（#518-4） | 收窗写「没能送到」前先在锁内复核底座，当场回滚成 `delivered`，不写 note、不停在 `exhausted` |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-518-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-518-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { InboxDoc, LiveDoc } = await import('@earendil-works/pi-durable');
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
const MARK = '518回执正文';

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
  deliveredAt?: number | null;
  meta?: Record<string, unknown>;
}): void {
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', ?, ?, '', 2, 0, ?, ?, ?, ?, ?)`,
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
      input.deliveredAt ?? null,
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

function exhaustedNotes(fx: Fixture): string[] {
  return submissionsOf(fx)
    .map((s) => s.requestId ?? '')
    .filter((requestId) => requestId.startsWith('report-exhausted:'));
}

async function inboxSubmissionIds(fx: Fixture): Promise<number[]> {
  const inbox = await platform.harnessInstance.snapshot(InboxDoc, fx.dmId as never, ctx);
  const items = (inbox?.items ?? []) as Array<{ id?: number }>;
  return items.map((item) => Number(item.id));
}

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
    const inbox = await tx.doc(InboxDoc, fx.dmId as never);
    const items = inbox.items as unknown as Array<{ id: number }>;
    const idx = items.findIndex((item) => Number(item.id) === Number(id));
    if (idx >= 0) items.splice(idx, 1);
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

function outbox(): ReceiptOutbox {
  return (platform as unknown as { workRuntime: { outbox: ReceiptOutbox } }).workRuntime.outbox;
}

function makeDue(receiptId: string): void {
  platform.db.db
    .prepare("UPDATE receipts SET next_check_at = 0 WHERE id = ? AND status = 'pending'")
    .run(receiptId);
}

function expireLateLandingWatch(receiptId: string): void {
  platform.db.db
    .prepare("UPDATE receipts SET next_check_at = ? WHERE id = ? AND status = 'exhausted'")
    .run(Date.now() - 1_000, receiptId);
}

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

test('1. #518-1：Stop 写撤回意图后、abort 前巡检先读到 queued，绝不清 withdrawn_at 也不推迟 next_check_at', async () => {
  const fx = await fixture('Issue518WithdrawnQueued');
  const now = Date.now();
  const workId = 'sa-518-1';
  const receiptId = await seedReceipt(fx, workId, now - RECEIPT_GIVE_UP_MS - 60_000);
  const firstSubmission = submissionOf(fx, receiptId)!;
  makeDue(receiptId);

  let concurrentSweep: Promise<unknown> | undefined;
  await outbox().withReceiptLock(receiptId, async () => {
    // 1) Stop 先落库撤回意图，但尚未调 abort()；
    assert.equal(markReceiptWithdrawn(platform.db.db, receiptId, now), true);
    // 2) 巡检已在锁外通过预检并进到锁上，等锁释放后它会在 `abortSubmission` 之前读到 `queued`。
    concurrentSweep = outbox().sweepDueOnce();
  });
  await concurrentSweep;

  const afterQueuedSweep = receiptRow(receiptId)!;
  assert.equal(afterQueuedSweep.status, 'pending');
  assert.notEqual(afterQueuedSweep.withdrawnAt, null, '读到 queued 时绝不许提前清除撤回标记');
  assert.equal(afterQueuedSweep.nextCheckAt, null, '带撤回标记等待时不得被退避推到未来');
  assert.equal(afterQueuedSweep.attemptSeq, 0);

  // 3) 随后真正的 abort 把底座排队项打成 unanswered，且进程在 recoverWithdrawn() 之前退出。
  const abortOutcome = await platform.harnessInstance.abortSubmission(firstSubmission.id as never, ctx, fx.dmId as never);
  assert.equal(abortOutcome, 'aborted');
  assert.equal(submissionOf(fx, receiptId)?.status, 'unanswered');

  // 4) 重启后下一拍巡检（不人工 makeDue）：必须仍认出 withdrawn_at，按 stop_recovery 无损推进到 :re。
  await outbox().sweepDueOnce();
  const healed = receiptRow(receiptId)!;
  assert.equal(healed.status, 'pending', '跨重启撤回证据仍在，绝不许超时判死');
  assert.equal(healed.attemptSeq, 1);
  assert.equal(healed.failureRetries, 0, 'stop_recovery 不消耗故障配额');
  assert.equal(healed.activeRequestId, receiptRetryRequestId(receiptId));
  assert.equal(healed.withdrawnAt, null, '推进到下一轮后才清除撤回意图');
  assert.equal(submissionOf(fx, receiptRetryRequestId(receiptId))?.status, 'queued');
  assert.deepEqual(exhaustedNotes(fx), []);

  // 5) 最终落地并盖章，转录中只有唯一一条回执。
  await land(fx, submissionOf(fx, receiptRetryRequestId(receiptId))!.id, workId);
  makeDue(receiptId);
  await outbox().sweepDueOnce();
  assert.equal(receiptRow(receiptId)?.status, 'delivered');
  assert.ok((deliveredAtOf(workId) ?? 0) > 0);
  assert.equal(await transcriptReceipts(fx), 1);
  assert.deepEqual(exhaustedNotes(fx), []);
});

test('2. #518-2：原请求已进转录而旧副本仍在真底座排队 → 启动对账盖章后继续作废多余副本', async () => {
  // 2a) 未盖章的 required 历史行：原请求已进转录，旧副本仍在队列。
  const fx = await fixture('Issue518LandedWithQueuedCopy');
  const workId = 'sa-518-2a';
  const base = subagentReportRequestId(workId);
  const legacyCopy = `receipt-copy:${workId}:5182`;
  const completedAt = Date.now() - 20 * 60_000;

  const baseSubId = await queueBotMessage(fx, { requestId: base, workId, text: `［分身 #${workId} 完成] 原件` });
  await land(fx, baseSubId, workId);
  const copySubId = await queueBotMessage(fx, { requestId: legacyCopy, workId, text: `［分身 #${workId} 完成] 旧副本` });
  assert.equal((await inboxSubmissionIds(fx)).includes(copySubId), true, '前提：旧副本确实排在真底座 InboxDoc 中');

  seedWork({
    id: workId,
    owner: fx.botId,
    origin: fx.dmKey,
    completedAt,
    meta: { receipt: 'required', receipt_id: base, receipt_copies: [legacyCopy] },
  });
  migrateLegacyReceiptsToOutbox(platform.db.db, { now: Date.now() });

  const report = await reconcileLegacy();
  assert.equal(report.delivered, 1);
  assert.equal(report.voided, 1, '已落地之后仍须作废真底座里还在排队的旧副本');
  assert.equal(report.cleared, 1);
  assert.equal(receiptRow(base)?.status, 'delivered');
  assert.equal(receiptRow(base)?.legacyCopies, null);
  assert.ok((deliveredAtOf(workId) ?? 0) > 0);
  assert.notEqual(submissionOf(fx, legacyCopy)?.status, 'queued');
  assert.deepEqual(await inboxSubmissionIds(fx), [], '旧副本必须从 InboxDoc 中移除');
  assert.equal(await transcriptReceipts(fx), 1);

  // 2b) 迁移前已盖章（work_items.delivered_at 非空）但仍带旧副本排队：同样要在启动对账里清掉在途副本。
  const fx2 = await fixture('Issue518DeliveredWithQueuedCopy');
  const workId2 = 'sa-518-2b';
  const base2 = subagentReportRequestId(workId2);
  const legacyCopy2 = `receipt-copy:${workId2}:51822`;
  const baseSubId2 = await queueBotMessage(fx2, { requestId: base2, workId: workId2, text: `［分身 #${workId2} 完成] 原件` });
  await land(fx2, baseSubId2, workId2);
  const copySubId2 = await queueBotMessage(fx2, { requestId: legacyCopy2, workId: workId2, text: `［分身 #${workId2} 完成] 旧副本` });
  assert.equal((await inboxSubmissionIds(fx2)).includes(copySubId2), true);

  seedWork({
    id: workId2,
    owner: fx2.botId,
    origin: fx2.dmKey,
    completedAt,
    deliveredAt: completedAt + 1_000,
    meta: { receipt: 'required', receipt_id: base2, receipt_copies: [legacyCopy2] },
  });
  migrateLegacyReceiptsToOutbox(platform.db.db, { now: Date.now() });
  assert.equal(receiptRow(base2)?.status, 'delivered');
  assert.deepEqual(receiptRow(base2)?.legacyCopies?.copies, [legacyCopy2]);

  const report2 = await reconcileLegacy();
  assert.equal(report2.voided, 1, '已盖章的遗留回执同样必须作废残留排队副本');
  assert.equal(report2.cleared, 1);
  assert.equal(receiptRow(base2)?.legacyCopies, null);
  assert.notEqual(submissionOf(fx2, legacyCopy2)?.status, 'queued');
  assert.deepEqual(await inboxSubmissionIds(fx2), []);
});

test('3. #518-3：撤回旧副本抛错时保留待清理记录，下一次启动对账重试并成功作废', async () => {
  // 3a) pending 双在途场景：收编主线后撤回旧副本失败 → 留着 legacy_copies_json → 下次启动重试成功。
  const fx = await fixture('Issue518RetryWithdrawPending');
  const workId = 'sa-518-3a';
  const base = subagentReportRequestId(workId);
  const legacyCopy = `receipt-copy:${workId}:5183`;
  const completedAt = Date.now() - 20 * 60_000;

  await queueBotMessage(fx, { requestId: base, workId, text: `［分身 #${workId} 完成] 原件` });
  const copySubId = await queueBotMessage(fx, { requestId: legacyCopy, workId, text: `［分身 #${workId} 完成] 旧副本` });
  seedWork({
    id: workId,
    owner: fx.botId,
    origin: fx.dmKey,
    completedAt,
    meta: { receipt: 'required', receipt_id: base, receipt_copies: [legacyCopy] },
  });
  migrateLegacyReceiptsToOutbox(platform.db.db, { now: Date.now() });

  const harness = platform.harnessInstance as unknown as {
    abortSubmission: (...args: unknown[]) => Promise<unknown>;
  };
  const realAbortSubmission = harness.abortSubmission.bind(platform.harnessInstance);
  let failWithdraw = true;
  harness.abortSubmission = async (...args: unknown[]) => {
    if (failWithdraw) throw new Error('simulated abortSubmission failure');
    return await realAbortSubmission(...args);
  };

  try {
    const first = await reconcileLegacy();
    assert.equal(first.adopted, 1);
    assert.equal(first.voided, 0);
    assert.equal(first.failed, 1);
    assert.equal(first.cleared, 0, '撤回失败绝不许清掉待清理记录');
    assert.equal(receiptRow(base)?.activeRequestId, base);
    assert.deepEqual(receiptRow(base)?.legacyCopies?.copies, [legacyCopy], '必须保留未撤回成功的副本 ID');
    assert.equal(submissionOf(fx, legacyCopy)?.status, 'queued');

    // 模拟下一次启动再次跑对账：不再抛错，应该把旧副本真正撤掉并清空标记。
    failWithdraw = false;
    const second = await reconcileLegacy();
    assert.equal(second.voided, 1, '下一次启动对账必须按日志所说重试并作废成功');
    assert.equal(second.failed, 0);
    assert.equal(second.cleared, 1);
    assert.equal(receiptRow(base)?.legacyCopies, null);
    assert.notEqual(submissionOf(fx, legacyCopy)?.status, 'queued');
    assert.equal(submissionsOf(fx).filter((s) => s.status === 'queued').length, 1);
    assert.equal((await inboxSubmissionIds(fx)).includes(copySubId), false);
  } finally {
    harness.abortSubmission = realAbortSubmission;
  }

  // 3b) 原件已落地 + 旧副本排队，撤回抛错 → 盖章送达但保留未作废副本 ID → 下次启动重试作废。
  const fx2 = await fixture('Issue518RetryWithdrawDelivered');
  const workId2 = 'sa-518-3b';
  const base2 = subagentReportRequestId(workId2);
  const legacyCopy2 = `receipt-copy:${workId2}:51832`;
  const baseSubId2 = await queueBotMessage(fx2, { requestId: base2, workId: workId2, text: `［分身 #${workId2} 完成] 原件` });
  await land(fx2, baseSubId2, workId2);
  await queueBotMessage(fx2, { requestId: legacyCopy2, workId: workId2, text: `［分身 #${workId2} 完成] 旧副本` });
  seedWork({
    id: workId2,
    owner: fx2.botId,
    origin: fx2.dmKey,
    completedAt,
    meta: { receipt: 'required', receipt_id: base2, receipt_copies: [legacyCopy2] },
  });
  migrateLegacyReceiptsToOutbox(platform.db.db, { now: Date.now() });

  failWithdraw = true;
  harness.abortSubmission = async (...args: unknown[]) => {
    if (failWithdraw) throw new Error('simulated abortSubmission failure on delivered path');
    return await realAbortSubmission(...args);
  };
  try {
    const first = await reconcileLegacy();
    assert.equal(first.delivered, 1);
    assert.equal(first.voided, 0);
    assert.equal(first.failed, 1);
    assert.equal(first.cleared, 0);
    assert.equal(receiptRow(base2)?.status, 'delivered');
    assert.deepEqual(receiptRow(base2)?.legacyCopies?.copies, [legacyCopy2]);
    assert.equal(submissionOf(fx2, legacyCopy2)?.status, 'queued');

    failWithdraw = false;
    const second = await reconcileLegacy();
    assert.equal(second.delivered, 0);
    assert.equal(second.voided, 1);
    assert.equal(second.failed, 0);
    assert.equal(second.cleared, 1);
    assert.equal(receiptRow(base2)?.legacyCopies, null);
    assert.notEqual(submissionOf(fx2, legacyCopy2)?.status, 'queued');
    assert.deepEqual(await inboxSubmissionIds(fx2), []);
  } finally {
    harness.abortSubmission = realAbortSubmission;
  }
});

test('4. #518-4：回执在最后一次巡检后、观察截止前落地 → 收窗前锁内终检治愈为 delivered，不写 note', async () => {
  const fx = await fixture('Issue518FinalCheckAtDeadline');
  const now = Date.now();
  const workId = 'sa-518-4';
  const completedAt = now - RECEIPT_GIVE_UP_MS - 60_000;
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

  // 模拟底座读/写可见性竞态（已提交过一次进入退避，但巡检读不到记录）→ 满 15 分钟判 exhausted 并开观察窗口。
  makeDue(receiptId);
  await outbox().sweepDueOnce();
  const exhaustedRow = receiptRow(receiptId)!;
  assert.equal(exhaustedRow.status, 'exhausted');
  assert.ok((exhaustedRow.nextCheckAt ?? 0) > Date.now(), '必须处于迟到落地观察窗口内');
  assert.deepEqual(exhaustedNotes(fx), []);

  // 窗口中间扫一拍（尚未落地）：仍停在 exhausted，不写 note。
  await outbox().sweepDueOnce();
  assert.equal(receiptRow(receiptId)?.status, 'exhausted');
  assert.deepEqual(exhaustedNotes(fx), []);

  // 关键竞态：在「最后一次巡检之后、观察截止之前」真实落地，紧接着下一拍到来时已经过截止时刻。
  const subId = await queueBotMessage(fx, { requestId: receiptId, workId, text: `［分身 #${workId} 完成] ${MARK}` });
  await land(fx, subId, workId);
  expireLateLandingWatch(receiptId);

  const deadlineSweep = await outbox().sweepDueOnce();
  assert.equal(deadlineSweep.lateLanded, 1, '收窗前锁内复核必须发现已落地并治愈');
  assert.equal(deadlineSweep.lateExpired, 0, '绝不能写成过期失败');
  const healed = receiptRow(receiptId)!;
  assert.equal(healed.status, 'delivered');
  assert.equal(healed.nextCheckAt, null);
  assert.ok((deliveredAtOf(workId) ?? 0) > 0);
  assert.deepEqual(exhaustedNotes(fx), [], '真实回执已进转录，绝不许写「没能送到」');
  assert.equal(await transcriptReceipts(fx), 1);
});
