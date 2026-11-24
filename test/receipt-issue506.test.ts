/**
 * #506 的两条边界：批量回执「已送达仍报失败」与「巡检拿旧快照撤掉刚恢复的副本」。
 *
 * 两个用例都走真路径：真 Platform、真刷桶器（`flushReceiptBatches`）、真停止/恢复入队（`abortThread`）、
 * 真底座（appendEntry + placeSubmission），巡检也是真的 `createReceiptSweep` + 真端口。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 一批两条共用一个 `receipt_id`；副本只记在第一条行上；第一条先盖章（第二条这一轮还没到检查时间） | 第二条不许判 `exhausted`、不许写「本窗口 2 项回执没能送到」：整批都已送达 |
 * | 2 | 巡检已经取了旧快照（`pendingReceipts` 里没有副本），同时发生停止 + 重新入队（副本登记进账本，那条还在队列里） | 巡检不许按旧快照放弃：不写 note、不改账本、刚恢复的那条副本留在队列里 |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import './helpers/hermetic-models.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-issue506-home-'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-issue506-data-'));
process.env.HOME = home;
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { InboxDoc, LiveDoc } = await import('@earendil-works/pi-durable');
const { DatabaseSync } = await import('node:sqlite');
const { receiptStateOf, pendingReceipts } = await import('../src/runtime/delivery-ledger.js');
const { createReceiptSweep } = await import('../src/runtime/delivery-sweep.js');
type ReceiptStateOfRow = import('../src/runtime/delivery-ledger.js').ReceiptStateOfRow;
type PendingReceipt = import('../src/runtime/delivery-sweep.js').PendingReceipt;
type ReceiptSweepPorts = import('../src/runtime/delivery-sweep.js').ReceiptSweepPorts;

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

function rowOf(workId: string): { delivered_at: number | null; meta: string } {
  return platform.db.db.prepare('SELECT delivered_at, meta FROM work_items WHERE id = ?').get(workId) as {
    delivered_at: number | null;
    meta: string;
  };
}

function stateOf(workId: string): ReceiptStateOfRow {
  return receiptStateOf(rowOf(workId).meta);
}

function setNextCheck(workId: string, at: number): void {
  platform.db.db
    .prepare(`UPDATE work_items SET meta = json_set(COALESCE(meta, '{}'), '$.next_check_at', ?) WHERE id = ?`)
    .run(at, workId);
}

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

function exhaustedNotes(fx: Fixture): string[] {
  return submissionsOf(fx)
    .map((submission) => submission.requestId ?? '')
    .filter((requestId) => requestId.startsWith('report-exhausted:'));
}

/** 「没能送到」note 的原始记录（批的 note 写「本窗口 N 项回执没能送到」）。 */
function exhaustedNoteRecords(fx: Fixture): string[] {
  const db = new DatabaseSync(path.join(data, 'runtime.db'));
  try {
    const rows = db
      .prepare(`SELECT record FROM entries WHERE conversation_id = ? AND record LIKE '%没能送到%' ORDER BY id`)
      .all(fx.dmId) as unknown as Array<{ record: string }>;
    return rows.map((row) => String(row.record));
  } finally {
    db.close();
  }
}

function copyRequestIdsOf(fx: Fixture, workId: string): string[] {
  const prefix = `receipt-copy:${workId}:`;
  return submissionsOf(fx)
    .map((submission) => submission.requestId ?? '')
    .filter((requestId) => requestId.startsWith(prefix));
}

async function queueTexts(fx: Fixture): Promise<string[]> {
  return (await platform.liveState(fx.dmKey)).queue.map((item) => item.text);
}

/** 让队列里的这一条**真的落地**（与 inbox 边界用同两个 durable 原语）。 */
async function landQueued(fx: Fixture, requestId: string, text: string): Promise<void> {
  const id = submissionIdOf(fx, requestId);
  assert.ok(id !== undefined, `排队项 ${requestId} 应该在`);
  await platform.harnessInstance.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, fx.dmId as never);
    const items = inbox.items as unknown as Array<{ id: number }>;
    const index = items.findIndex((item) => String(item.id) === String(id));
    assert.ok(index >= 0, '排队项还在 inbox 里（这次落地的是队列里那条）');
    const entry = await tx.appendEntry(fx.dmId as never, {
      kind: 'app.bot-message',
      data: { from: fx.botId, to: fx.botId, text, direction: 'reply', at: Date.now() },
      model: [{ role: 'user', content: [{ type: 'text', text }] }],
    } as never);
    tx.placeSubmission(id as never, entry.id);
    items.splice(index, 1);
  }, ctx);
  assert.equal(submissionOf(fx, requestId)?.status, 'placed', '落地之后记录是 placed（进了转录）');
}

/** 真账本端口（巡检的 `pending` 之外全部是真的 `createDeliveryLedger` 那一套）。 */
type LedgerInternals = {
  sweep: Omit<ReceiptSweepPorts, 'now' | 'setTimer' | 'clearTimer' | 'log'>;
};
function ledgerSweepPorts(): LedgerInternals['sweep'] {
  const runtime = (platform as unknown as { workRuntime: { ledger: LedgerInternals } }).workRuntime;
  return runtime.ledger.sweep;
}

/** 用「上一刻取到的快照」跑一拍巡检：runner / 判定 / 端口全是真的，只有 `pending()` 是旧清单。 */
async function staleTick(snapshot: readonly PendingReceipt[]): Promise<void> {
  const sweep = createReceiptSweep({
    ...ledgerSweepPorts(),
    now: () => Date.now(),
    pending: async () => snapshot,
    setTimer: () => undefined,
    clearTimer: () => undefined,
  });
  await sweep.scanOnce();
}

function receiptSnapshot(workId: string): Record<string, unknown> {
  const row = rowOf(workId);
  const state = receiptStateOf(row.meta);
  return {
    workId,
    delivered_at: row.delivered_at,
    receipt: state.receipt ?? null,
    receipt_id: state.receiptId ?? null,
    receipt_copies: [...state.receiptCopies],
    receipt_attempts: state.receiptAttempts,
  };
}

test('边界 1：一批两条、副本只记在第一条上，第一条先盖章后第二条不许判 exhausted', async () => {
  const fx = await fixture('Issue506Batch');
  const first = 'sa-506-batch-1';
  const second = 'sa-506-batch-2';
  const completedAt = Date.now() - 20 * 60_000;
  await fakeRunning(fx.dmId);
  seedCompletedSubagent(fx, first, completedAt);
  seedCompletedSubagent(fx, second, completedAt + 1_000);

  // 真刷桶器：两行进同一个窗口 → 一条 `report-batch:` input，`claimFirstDelivery` 把同一个 id 写进两行。
  await platform.flushReceiptBatches({ now: Date.now() });
  const batchId = stateOf(first).receiptId;
  assert.ok(batchId !== undefined && batchId.startsWith('report-batch:'), `两行共用一个批 id（实际 ${String(batchId)}）`);
  assert.equal(stateOf(second).receiptId, batchId, '同一批共用同一个 receipt_id');

  // 用户点了一次停止：批那条被撤（unanswered、没有 entry），队列恢复把它当副本重投。
  // 副本只记在批的**第一条**行上（`batch.items[0].workId`）。
  await platform.abortThread(fx.dmKey);
  assert.equal(submissionOf(fx, batchId!)?.status, 'unanswered', '批那条被停止撤掉');
  const copies = copyRequestIdsOf(fx, first);
  assert.equal(copies.length, 1, '恢复入队的那条是副本');
  assert.deepEqual([...stateOf(first).receiptCopies], copies, '副本记在第一条行上');
  assert.deepEqual([...stateOf(second).receiptCopies], [], '第二条行上看不到副本（这正是边界 1 的起点）');

  // 副本落地（父会话空下来，那条被放进转录）：整批其实已经送达。
  await landQueued(fx, copies[0]!, '［分身 batched 完成] 一批两条的回执');

  // 第二条这一轮还没到检查时间（上一拍写过退避）：第一拍只处理第一条。
  setNextCheck(second, Date.now() + 10 * 60_000);
  setNextCheck(first, Date.now() - 1);
  await platform.sweepReceiptsOnce();
  console.log('[506-1] 第一拍之后', JSON.stringify({ first: receiptSnapshot(first), second: receiptSnapshot(second) }));
  assert.ok(rowOf(first).delivered_at !== null, '第一条（持有副本那条）进了转录就盖章');

  // 时间过去，第二条也到点了：真巡检第二拍。
  setNextCheck(second, Date.now() - 1);
  await platform.sweepReceiptsOnce();
  const actual = { first: receiptSnapshot(first), second: receiptSnapshot(second), notes: exhaustedNoteRecords(fx) };
  console.log('[506-1] 第二拍之后', JSON.stringify(actual));

  assert.ok(rowOf(second).delivered_at !== null, '整批都已送达：第二条也必须盖章');
  assert.equal(stateOf(second).receipt, 'required', '第二条不许判 exhausted');
  assert.deepEqual(exhaustedNotes(fx), [], '不许写「本窗口 N 项回执没能送到」');
  assert.deepEqual(exhaustedNoteRecords(fx), [], '父会话里也不许出现这条 note');
});

test('边界 2：巡检拿旧快照、同时重新入队 → 不许撤掉刚恢复的副本', async () => {
  const fx = await fixture('Issue506Stale');
  const workId = 'sa-506-stale';
  await fakeRunning(fx.dmId);
  seedCompletedSubagent(fx, workId, Date.now() - 20 * 60_000);

  // 第一次交付：父会话忙 → 那条回执进队列。
  await platform.flushReceiptBatches({ now: Date.now() });
  const receiptId = stateOf(workId).receiptId;
  assert.ok(receiptId !== undefined, '账本记下了回执 id');
  const queued = submissionIdOf(fx, receiptId!);
  assert.ok(queued !== undefined, '第一次交付进了队列');

  // 巡检取快照：这一刻账本上没有任何副本（旧清单）。
  const snapshot = pendingReceipts(platform.db.db, Date.now()).filter((row) => row.workId === workId);
  assert.equal(snapshot.length, 1, '快照里有这一行');
  assert.equal((snapshot[0]!.copies ?? []).length, 0, '旧快照：还没有副本');

  // 同一时刻用户点了停止：原 id 被撤 + 队列恢复把回执重新入队（副本登记进账本、那条在队列里）。
  await platform.abortThread(fx.dmKey);
  assert.equal(submissionOf(fx, receiptId!)?.status, 'unanswered', '原 id 被停止撤掉');
  const copies = copyRequestIdsOf(fx, workId);
  assert.equal(copies.length, 1, '恢复入队的那条是副本');
  assert.deepEqual([...stateOf(workId).receiptCopies], copies, '副本已经登记进账本');
  assert.ok(
    (await queueTexts(fx)).some((text) => text.includes('真实路径：分身跑完了')),
    '副本正在队列里等着（可送达）',
  );
  setNextCheck(workId, Date.now() - 1);

  // 巡检拿着旧快照跑完这一拍。
  await staleTick(snapshot);
  const afterStale = {
    row: receiptSnapshot(workId),
    notes: exhaustedNoteRecords(fx),
    queueHasCopy: (await queueTexts(fx)).some((text) => text.includes('真实路径：分身跑完了')),
  };
  console.log('[506-2] 旧快照那一拍之后', JSON.stringify(afterStale));

  assert.equal(stateOf(workId).receipt, 'required', '旧快照不许把这一行判死');
  assert.deepEqual(exhaustedNotes(fx), [], '不许写「没能送到」');
  assert.ok(afterStale.queueHasCopy, '刚恢复的那条副本不许被撤掉');
  assert.equal(rowOf(workId).delivered_at, null, '还没落地就不盖章');

  // 副本落地之后再说送达：账本最终是 delivered 的形状。
  await landQueued(fx, copies[0]!, '［分身 #sa-506-stale 完成] 副本落地');
  await platform.sweepReceiptsOnce();
  assert.ok(rowOf(workId).delivered_at !== null, '副本进了转录 → 盖章');
  assert.equal(stateOf(workId).receipt, 'required', '送达态');
});
