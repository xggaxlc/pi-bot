/**
 * #519 审稿遗留（#518 那一批的补漏）：
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 519-1 | 目标会话解析不出来（`target_missing`）+ 行上挂着 Stop 的撤回意图 `withdrawn_at`（既有 bug，非 #518 引入） | 清意图与判死落进同一条 `UPDATE`：终态 `exhausted`、`withdrawn_at` 清空、唯一一条「没能送到」、此后不再每拍重扫 |
 * | 519-3 | 运行期判死（不是启动对账）时 `legacy_copies_json` 里还有没撤回成功的旧副本 ID | 保留那些 ID（交给下次启动继续撤），不许把「这条副本还可能落地」的唯一线索抹掉 |
 * | 519-4 | `withdrawSubmission` 端口没接线（老夹具 / 不接底座的场景） | `failed` 照实计数、副本 ID 保留（不许报告看着一切正常） |
 * | 519-5 | `readRecord` 的 await 期间 `active_request_id` 被换成别的提交 | `freshRow` 校验一并比 `activeRequestId`，绝不用旧 id 再投一次 |
 * | 520 | 旧副本撤回失败（待清理 ID 已在账本里）+ **原件被普通巡检正常盖章**（不是判死、也不是启动对账） | 「待清理 ID」是这条副本还可能落地的唯一线索，只能由**清理成功**路径收缩：普通送达后 ID 仍在（落盘、换个连接读得到），下一次启动对账重试撤回成功，转录始终只有一条回执 |
 *
 * 前两条用真 `Platform` + 真 SQLite + 真 `pi-durable` 底座；后两条要构造「端口缺省 / 读到一半被改」的
 * 非法端口组合，用内存库 + 假底座（生产里这些都由锁内单写者保证，这里只是在验防御性校验本身）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-519-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-receipt-519-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { LiveDoc } = await import('@earendil-works/pi-durable');
const {
  enqueueReceipt,
  getReceipt,
  markReceiptWithdrawn,
  setLegacyCopies,
} = await import('../src/runtime/delivery/receipt-outbox-store.js');
const { createReceiptOutbox } = await import('../src/runtime/delivery/receipt-outbox.js');
const { RECEIPT_GIVE_UP_MS } = await import('../src/runtime/delivery/sweep.js');
const { subagentReportRequestId } = await import('../src/runtime/work-ids.js');
const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');

type ReceiptOutbox = import('../src/runtime/delivery/receipt-outbox.js').ReceiptOutbox;
type ReceiptRecord = import('../src/runtime/delivery/confirm.js').ReceiptRecord;

const ctx = BACKGROUND_CONTEXT;
const MODEL = { provider: 'pi-test', modelId: 'test-plain' };
const T0 = 1_700_000_000_000;
const MARK = '520回执正文';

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
  // 让 DM 会话处在「正在跑」的状态：回执提交才会排进队列（否则直接落地，构造不出排队 / 撤回场景）。
  await platform.harnessInstance.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, fx.dmId as never);
    (live as never as { run?: unknown }).run = { taskId: 999_999, inputs: [], turns: 0 };
  }, ctx);
  return fx;
}

function seedWork(input: { id: string; owner: string; origin: string; completedAt: number }): void {
  platform.db.db
    .prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
         status, title, result, error, turns, resume_round,
         created_at, updated_at, completed_at, delivered_at, meta
       ) VALUES (?, 'subagent', ?, ?, ?, 'completed', ?, '正文', '', 2, 0, ?, ?, ?, NULL, '{}')`,
    )
    .run(
      input.id,
      input.owner,
      input.owner,
      input.origin,
      `分身 ${input.id}`,
      input.completedAt,
      input.completedAt,
      input.completedAt,
    );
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

function receiptRow(id: string) {
  return getReceipt(platform.db.db, id);
}

/** 把 `pending` 行的下一次巡检时刻拨到「已到点」（生产里退避迟早会到点，这里只关心到点那一拍）。 */
function makeDue(receiptId: string): void {
  platform.db.db
    .prepare("UPDATE receipts SET next_check_at = 0 WHERE id = ? AND status = 'pending'")
    .run(receiptId);
}

function outbox(): ReceiptOutbox {
  return (platform as unknown as { workRuntime: { outbox: ReceiptOutbox } }).workRuntime.outbox;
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
  assert.equal(submissionOf(fx, receiptId)?.status, 'queued', '前提：首交应该排队中');
  return receiptId;
}

async function queueBotMessage(fx: Fixture, input: { requestId: string; workId: string; text: string }): Promise<number> {
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  const submission = await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: input.text }],
      whenBusy: 'followUp',
      requestId: input.requestId,
    },
    ctx,
  );
  return Number(submission.id);
}

async function land(fx: Fixture, submissionId: number, workId: string): Promise<void> {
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
    tx.placeSubmission(submissionId as never, entry.id);
    const { InboxDoc } = await import('@earendil-works/pi-durable');
    const inbox = await tx.doc(InboxDoc, fx.dmId as never);
    const items = inbox.items as unknown as Array<{ id: number }>;
    const idx = items.findIndex((item) => Number(item.id) === Number(submissionId));
    if (idx >= 0) items.splice(idx, 1);
  }, ctx);
}

async function transcriptReceipts(fx: Fixture): Promise<number> {
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  const page = await conversation!.entries({ order: 'ascending' }, 200, undefined, ctx);
  return page.items.filter((entry) => JSON.stringify(entry.data ?? '').includes(MARK)).length;
}

/** 换一条新连接读落盘值（证明不是同一个连接里的内存残留）。 */
function persistedLegacyCopies(receiptId: string): string[] | null {
  const db = new DatabaseSync(path.join(data, 'bot.db'));
  try {
    const row = db.prepare('SELECT legacy_copies_json FROM receipts WHERE id = ?').get(receiptId) as
      | { legacy_copies_json: string | null }
      | undefined;
    if (!row || row.legacy_copies_json == null) return null;
    return (JSON.parse(row.legacy_copies_json) as { copies?: string[] }).copies ?? null;
  } finally {
    db.close();
  }
}

async function reconcileLegacy() {
  return await (
    platform as unknown as {
      workRuntime: { reconcileLegacyReceipts(): Promise<{ voided: number; cleared: number; checked: number }> };
    }
  ).workRuntime.reconcileLegacyReceipts();
}

test('1. #519-1：目标会话不存在 + 撤回意图 → 清意图与判死一起落定，不再每拍重扫', async () => {
  const fx = await fixture('Issue519TargetMissingWithdrawn');
  const now = Date.now();
  const workId = 'sa-519-1';
  const receiptId = await seedReceipt(fx, workId, now - RECEIPT_GIVE_UP_MS - 60_000);

  // 前提（生产现场）：Stop 已把撤回意图落库（#512-1），随后来源会话解析不出来（`resolveTarget` → undefined）。
  assert.equal(markReceiptWithdrawn(platform.db.db, receiptId, now), true, '撤回意图必须先落后库');
  platform.db.db.prepare("UPDATE receipts SET conversation_id = '519000' WHERE id = ?").run(receiptId);
  // 不拨 makeDue：撤回意图把 `next_check_at` 置成 NULL，`listDueReceipts` 照样把 NULL 当「到点」，
  // 这正是生产现场那一行的形态（pending / withdrawn 非空 / next=NULL，每拍都被重扫）。

  const first = await outbox().sweepDueOnce();
  const row = receiptRow(receiptId)!;
  assert.equal(
    row.status,
    'exhausted',
    `实际值：status=${row.status} withdrawn=${String(row.withdrawnAt)} next=${String(row.nextCheckAt)}`,
  );
  assert.equal(row.withdrawnAt, null, '意图永远兑现不了（没有目标会话）→ 必须和判死一起清掉');
  assert.equal(row.nextCheckAt, null, 'target_missing 没有底座记录可读，不该开迟到落地窗口');
  assert.equal(row.attemptSeq, 0, '这条路不允许拿旧 id 重投（不是 stop_recovery）');
  assert.equal(first.exhausted, 1);
  assert.equal(exhaustedNotes(fx).length, 1, '收口时写唯一一条「没能送到」');

  // 关键症状：修好之后这一行彻底退出扫描——不再是「永久 pending、每 60 秒重扫一次」。
  const settledAt = receiptRow(receiptId)!.updatedAt;
  const second = await outbox().sweepDueOnce();
  const flushed = await outbox().flushPendingOnce();
  assert.equal(second.scanned, 0, '已收口（非 pending）的行不许再进巡检扫描');
  assert.equal(flushed.scanned, 0);
  assert.equal(receiptRow(receiptId)!.updatedAt, settledAt, '后续每一拍都不许再改这一行');
  assert.equal(exhaustedNotes(fx).length, 1, 'note 仍然只有唯一一条（幂等）');
  assert.equal(submissionsOf(fx).filter((s) => s.status === 'queued').length, 1, '只剩那条早已排队的首交，不重投');
});

test('2. #519-3：运行期判死保留没撤回成功的旧副本 ID，交给下次启动继续撤', async () => {
  const fx = await fixture('Issue519ExhaustKeepsCopies');
  const now = Date.now();
  const workId = 'sa-519-3';
  const receiptId = await seedReceipt(fx, workId, now - RECEIPT_GIVE_UP_MS - 60_000);
  const copyId = `receipt-copy:${workId}:5193`;
  const conversation = await platform.harnessInstance.conversation(fx.dmId as never, ctx);
  const copySubmission = await conversation!.submit(
    {
      type: 'input',
      content: [{ type: 'text', text: '旧副本' }],
      whenBusy: 'followUp',
      requestId: copyId,
    },
    ctx,
  );
  assert.equal(typeof Number(copySubmission.id), 'number');
  setLegacyCopies(platform.db.db, receiptId, { checkLateLanding: false, copies: [copyId] }, now);
  assert.equal(submissionOf(fx, copyId)?.status, 'queued', '前提：那条旧副本确实还排在底座里');

  // 首交死掉（终态、没有 entry）+ 早已过 15 分钟 → 巡检这一拍运行期判死。
  const abortOutcome = await platform.harnessInstance.abortSubmission(
    submissionOf(fx, receiptId)!.id as never,
    ctx,
    fx.dmId as never,
  );
  assert.equal(abortOutcome, 'aborted');
  makeDue(receiptId);

  const stats = await outbox().sweepDueOnce();
  assert.equal(stats.exhausted, 1);
  const row = receiptRow(receiptId)!;
  assert.equal(row.status, 'exhausted');
  assert.deepEqual(
    row.legacyCopies?.copies,
    [copyId],
    `判死不许抹掉没撤回成功的副本 ID（实际：${JSON.stringify(row.legacyCopies)}）`,
  );
  assert.equal(submissionOf(fx, copyId)?.status, 'queued', '副本还在排队，抹掉 ID 就等于放弃防重');
});

for (const ageHours of [25, 1]) {
  test(`#522: ${ageHours}h exhausted cleanup never loses a queued copy or reopens observation`, async () => {
    const fx = await fixture(`cleanup${ageHours}`);
    const workId = `sa-522-${ageHours}`;
    const id = await seedReceipt(fx, workId, Date.now() - ageHours * 3600_000);
    const copy = `receipt-copy:${workId}:1`;
    await queueBotMessage(fx, { requestId: copy, workId, text: '副本' });
    assert.equal(await platform.harnessInstance.abortSubmission(submissionOf(fx, id)!.id as never, ctx), 'aborted');
    setLegacyCopies(platform.db.db, id, { checkLateLanding: false, copies: [copy] });
    makeDue(id);
    await outbox().sweepDueOnce();
    platform.db.db.prepare('UPDATE receipts SET next_check_at = 0 WHERE id = ?').run(id);
    await outbox().sweepDueOnce();
    assert.equal(receiptRow(id)?.status, 'exhausted');
    assert.equal(receiptRow(id)?.nextCheckAt, null);
    assert.equal(exhaustedNotes(fx).length, 1);
    await reconcileLegacy();
    assert.equal(receiptRow(id)?.nextCheckAt, null, 'cleanup cannot reopen observation');
    assert.notEqual(submissionOf(fx, copy)?.status, 'queued', 'no surviving queued copy after successful cleanup');
    assert.equal(persistedLegacyCopies(id), null);
    await reconcileLegacy();
    assert.equal(exhaustedNotes(fx).length, 1);
  });
}

for (const status of ['pending', 'delivered'] as const) {
  test(`撤回端口读独立连接上的预存清单：${status}`, async () => {
    const fx = await fixture(status);
    const workId = `sa-prewrite-${status}`;
    const id = await seedReceipt(fx, workId, Date.now());
    const copy = `receipt-copy:${workId}`;
    await queueBotMessage(fx, { requestId: copy, workId, text: 'copy' });
    if (status === 'delivered') platform.db.db.prepare("UPDATE receipts SET status = 'delivered' WHERE id = ?").run(id);
    setLegacyCopies(platform.db.db, id, { checkLateLanding: false, copies: [copy] });
    const harness = platform.harnessInstance;
    const abort = harness.abortSubmission;
    const snapshots: (string[] | null)[] = [];
    harness.abortSubmission = async (...args) => {
      if (args[2] === fx.dmId) snapshots.push(persistedLegacyCopies(id));
      return abort.apply(harness, args);
    };
    try {
      await reconcileLegacy();
    } finally {
      harness.abortSubmission = abort;
    }
    const expected = status === 'pending' ? [copy] : [copy, id];
    assert.deepEqual(snapshots.map(ids => ids?.sort()), Array.from({ length: expected.length }, () => [...expected].sort()));
  });
}

test('迁移观察保留唯一排队副本，随后落地仍可盖章', async () => {
  const fx = await fixture('migration-watch');
  const workId = 'sa-migration-watch';
  const id = await seedReceipt(fx, workId, Date.now());
  await platform.harnessInstance.abortSubmission(submissionOf(fx, id)!.id as never, ctx);
  const copy = `receipt-copy:${workId}`;
  const sub = await queueBotMessage(fx, { requestId: copy, workId, text: 'copy' });
  platform.db.db.prepare("UPDATE receipts SET status = 'exhausted', next_check_at = NULL WHERE id = ?").run(id);
  setLegacyCopies(platform.db.db, id, { checkLateLanding: true, copies: [copy] });
  const report = await outbox().reconcileLegacyReceipts();
  assert.equal(report.watching, 1);
  assert.notEqual(receiptRow(id)?.nextCheckAt, null);
  assert.equal(submissionOf(fx, copy)?.status, 'queued');
  await land(fx, sub, workId);
  await outbox().sweepDueOnce();
  assert.equal(receiptRow(id)?.status, 'delivered');
});

test('启动清除无法解码的副本标记，不再重复扫描该终态行', async () => {
  const fx = await fixture('boot-bad-json');
  const id = await seedReceipt(fx, 'sa-boot-bad-json', Date.now());
  platform.db.db.prepare("UPDATE receipts SET status = 'waived', legacy_copies_json = '{bad' WHERE id = ?").run(id);
  const { listLegacyReconcileReceipts } = await import('../src/runtime/delivery/receipt-outbox-store.js');
  assert.ok(listLegacyReconcileReceipts(platform.db.db).some(r => r.id === id));
  await reconcileLegacy();
  assert.ok(!listLegacyReconcileReceipts(platform.db.db).some(r => r.id === id));
});

test('收窗容忍坏 JSON，只写一次失败提示', async () => {
  const fx = await fixture('bad-json');
  const id = await seedReceipt(fx, 'sa-bad-json', Date.now());
  await platform.harnessInstance.abortSubmission(submissionOf(fx, id)!.id as never, ctx);
  platform.db.db.prepare("UPDATE receipts SET status = 'exhausted', next_check_at = 0, legacy_copies_json = '{bad' WHERE id = ?").run(id);
  const first = await outbox().sweepDueOnce();
  assert.equal(first.failed, 0);
  assert.equal(first.lateExpired, 1);
  assert.equal(receiptRow(id)?.nextCheckAt, null);
  assert.equal((await outbox().sweepDueOnce()).lateExpired, 0);
  assert.equal(exhaustedNotes(fx).length, 1);
});

test('无目标：24h 内保留重试，过期只停止自动扫描，恢复会话引用仍能撤回', async () => {
  const fx = await fixture('orphan');
  const id = await seedReceipt(fx, 'sa-orphan', Date.now());
  const copy = 'receipt-copy:orphan';
  await queueBotMessage(fx, { requestId: copy, workId: 'sa-orphan', text: 'copy' });
  const db = platform.db.db;
  db.prepare("UPDATE receipts SET status = 'delivered', conversation_id = NULL WHERE id = ?").run(id);
  db.prepare("UPDATE work_items SET origin_conversation_id = NULL WHERE id = 'sa-orphan'").run();
  setLegacyCopies(db, id, { checkLateLanding: false, copies: [copy] });
  assert.ok((await outbox().reconcileLegacyReceipts()).failed > 0);
  assert.equal(receiptRow(id)?.legacyCopies?.orphaned, undefined);
  db.prepare('UPDATE receipts SET created_at = ? WHERE id = ?').run(Date.now() - 25 * 3600_000, id);
  const report = await outbox().reconcileLegacyReceipts();
  assert.equal(report.orphaned, 1);
  assert.equal(report.failed, 0);
  assert.deepEqual(persistedLegacyCopies(id), [copy]);
  assert.equal(receiptRow(id)?.legacyCopies?.orphaned, true);
  const { listLegacyReconcileReceipts } = await import('../src/runtime/delivery/receipt-outbox-store.js');
  assert.ok(!listLegacyReconcileReceipts(db).some(r => r.id === id));
  db.prepare('UPDATE receipts SET conversation_id = ? WHERE id = ?').run(fx.dmKey, id);
  await reconcileLegacy();
  assert.notEqual(submissionOf(fx, copy)?.status, 'queued');
  assert.equal(persistedLegacyCopies(id), null);
});

test('清理时底座返回 not_found 表示已无排队项，不保留重试 ID', async () => {
  const fx = await fixture('not-found');
  const id = await seedReceipt(fx, 'sa-not-found', Date.now());
  await land(fx, submissionOf(fx, id)!.id, 'sa-not-found');
  const copy = 'receipt-copy:not-found';
  await queueBotMessage(fx, { requestId: copy, workId: 'sa-not-found', text: 'copy' });
  setLegacyCopies(platform.db.db, id, { checkLateLanding: false, copies: [copy] });
  const harness = platform.harnessInstance;
  const abort = harness.abortSubmission;
  harness.abortSubmission = async (...args) => {
    await abort.apply(harness, args);
    return 'not_found'; // 读 queued 到撤回请求之间，另一清理者已移走该项。
  };
  try {
    const report = await outbox().reconcileLegacyReceipts();
    assert.equal(report.failed, 0);
    assert.equal(persistedLegacyCopies(id), null);
    assert.notEqual(submissionOf(fx, copy)?.status, 'queued');
  } finally {
    harness.abortSubmission = abort;
  }
});

test('3. #519-4：未接 withdrawSubmission 端口时 failed 照实计数、副本 ID 保留', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    createEmptyLedger(db, T0);
    db.prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, status,
         title, spec, progress, result, error, created_at, updated_at, completed_at, meta
       ) VALUES ('w-519-4', 'assignment', 'owner-1', 'worker-1', 'dm-1', 'completed', 't', '', '', 'ok', '', ?, ?, ?, '{}')`,
    ).run(T0, T0, T0);
    const receiptId = 'report:w-519-4';
    const copyId = 'receipt-copy:w-519-4:1';
    enqueueReceipt(db, {
      id: receiptId,
      kind: 'assignment',
      conversationId: 'dm-1',
      workIds: ['w-519-4'],
      createdAt: T0,
      now: T0,
    });
    setLegacyCopies(db, receiptId, { checkLateLanding: false, copies: [copyId] }, T0);

    // 底座里两条都还在排队（升级遗留的双在途）：只允许留一条，另一条当场作废——但这次没接撤回端口。
    const base = new Map<string, ReceiptRecord & { submissionId: number }>([
      [receiptId, { type: 'input', status: 'queued', submissionId: 1 }],
      [copyId, { type: 'input', status: 'queued', submissionId: 2 }],
    ]);
    let submits = 0;
    const local = createReceiptOutbox({
      db,
      now: () => T0,
      resolveTarget: () => ({ conversationId: 'dm-1' }),
      readRecord: async (_cid, requestId) => base.get(requestId),
      submit: async () => {
        submits += 1;
        return { submissionId: 3 };
      },
      writeExhaustedNote: () => undefined,
      // 故意不接 `withdrawSubmission`（老夹具 / 不接底座的场景）。
    });

    const report = await local.reconcileLegacyReceipts();
    assert.equal(submits, 0);
    assert.equal(report.adopted, 1, '只留最早那条在途');
    assert.equal(report.voided, 0, '没接线就一条都撤不掉');
    assert.equal(report.cleared, 0);
    assert.equal(report.failed, 1, `没接线也是「这次没撤成」，不许从报告里消失（实际 failed=${report.failed}）`);
    assert.deepEqual(getReceipt(db, receiptId)?.legacyCopies?.copies, [copyId], '副本 ID 必须留着等下次启动');
  } finally {
    db.close();
  }
});

test('4. #519-5：readRecord 期间 active 被换掉 → 绝不用旧 id 再投一次', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    createEmptyLedger(db, T0);
    db.prepare(
      `INSERT INTO work_items (
         id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, status,
         title, spec, progress, result, error, created_at, updated_at, completed_at, meta
       ) VALUES ('w-519-5', 'assignment', 'owner-1', 'worker-1', 'dm-1', 'completed', 't', '', '', 'ok', '', ?, ?, ?, '{}')`,
    ).run(T0, T0, T0);
    const receiptId = 'report:w-519-5';
    enqueueReceipt(db, {
      id: receiptId,
      kind: 'assignment',
      conversationId: 'dm-1',
      workIds: ['w-519-5'],
      createdAt: T0,
      now: T0,
    });

    const adopted = `${receiptId}:adopted`;
    let submits = 0;
    const local = createReceiptOutbox({
      db,
      now: () => T0,
      resolveTarget: () => ({ conversationId: 'dm-1' }),
      // 防御性场景：读到一半 active 被换成别的提交（生产里由回执锁保证不会，但校验条件要写成互斥的）。
      readRecord: async () => {
        db.prepare('UPDATE receipts SET active_request_id = ? WHERE id = ?').run(adopted, receiptId);
        return undefined;
      },
      submit: async () => {
        submits += 1;
        return { submissionId: 1 };
      },
      writeExhaustedNote: () => undefined,
    });

    const outcome = await local.reconcile(receiptId, 'sweep');
    assert.equal(outcome, 'noop', '手里那条 record 已经不是这一行的活口了，裁决必须放弃');
    assert.equal(submits, 0, `active 变了就绝不许拿旧 id 再投一次（实际提交 ${submits} 次）`);
    assert.equal(getReceipt(db, receiptId)?.activeRequestId, adopted);
  } finally {
    db.close();
  }
});

test('5. #520：普通巡检盖章不许抹掉撤回失败的旧副本 ID —— 重启后仍重试撤回，转录只有一条', async () => {
  const fx = await fixture('Issue520DeliveredKeepsCopies');
  const now = Date.now();
  const workId = 'sa-520';
  const receiptId = await seedReceipt(fx, workId, now - 60_000);
  const copyId = `receipt-copy:${workId}:520`;
  const copySubmissionId = await queueBotMessage(fx, { requestId: copyId, workId, text: `［分身 #${workId} 完成] 旧副本` });
  // 升级遗留（撤回失败）：账本里留着待清理 ID，底座里那条副本仍在排队。
  setLegacyCopies(platform.db.db, receiptId, { checkLateLanding: false, copies: [copyId] }, now);
  assert.equal(submissionOf(fx, copyId)?.status, 'queued', '前提：旧副本确实还排在底座里');

  // 原件落进转录 → **普通巡检**（不是启动对账、不是判死）盖章送达。
  await land(fx, submissionOf(fx, receiptId)!.id, workId);
  makeDue(receiptId);
  await outbox().sweepDueOnce();
  assert.equal(receiptRow(receiptId)?.status, 'delivered', '原件已进转录 → 普通送达');
  assert.deepEqual(
    persistedLegacyCopies(receiptId),
    [copyId],
    `待清理副本 ID 必须仍在落盘记录里（实际 ${JSON.stringify(persistedLegacyCopies(receiptId))}）`,
  );

  // 关库重开 = 下一次启动对账：仍会看到这条待清理记录并重试撤回。
  const restart = await reconcileLegacy();
  assert.equal(restart.voided, 1, '重启后必须重试撤回那条副本（报告里额看不到就是线索已经丢了）');
  assert.equal(receiptRow(receiptId)?.legacyCopies, null, '撤回成功之后才收缩待清理记录');
  assert.notEqual(submissionOf(fx, copyId)?.status, 'queued');

  // 最终转录只能有一条：那条副本只要还能落地，就说明账本已经放弃防重。
  if (submissionOf(fx, copyId)?.status === 'queued') await land(fx, copySubmissionId, workId);
  const lines = await transcriptReceipts(fx);
  assert.equal(lines, 1, `转录里只能有一条同一回执（实际 ${lines} 条）`);
});
