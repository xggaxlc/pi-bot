/**
 * 终态写与 Outbox 原子入队 + 并发单写者契约单测（H4 / D258）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');
const {
  applyWithReceipt,
  createDeliveryLedger,
  loadWorkRowsForReceipt,
  receiptForMerge,
  receiptForTransition,
  toReceiptRecord,
  workItemKindOf,
} = await import('../src/runtime/delivery-ledger.js');
const { createReceiptOutbox } = await import('../src/runtime/receipt-outbox.js');
const {
  OUTBOX_QUERY_CHUNK_SIZE,
  getReceipt,
  getReceiptForWork,
} = await import('../src/runtime/receipt-outbox-store.js');
const { applyWorkStatus } = await import('../src/runtime/work-status.js');
type WorkStatusTransition = import('../src/runtime/work-status.js').WorkStatusTransition;
const { receiptRetryRequestId, scheduledReportRequestId } = await import('../src/runtime/work-ids.js');

const S = 1_000;
const T0 = 1_700_000_000_000;
const RUN = 'sr_ledger_1';
const CARD_ID = scheduledReportRequestId(RUN);

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  createEmptyLedger(db, T0);
  return db;
}

function seedWork(
  db: DatabaseSync,
  overrides: Partial<{
    id: string;
    kind: string;
    status: string;
    origin_conversation_id: string | null;
    completed_at: number | null;
    delivered_at: number | null;
    meta: string;
  }> = {},
): void {
  db.prepare(
    `INSERT INTO work_items (
       id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, status,
       title, spec, progress, result, error, schedule_id, created_at, updated_at, completed_at, delivered_at, meta
     ) VALUES (?, ?, 'bot1', 'bot1', ?, ?, '每日早报', '', '', '三条：一、二、三', '', 'sch1', ?, ?, ?, ?, ?)`,
  ).run(
    overrides.id ?? RUN,
    overrides.kind ?? 'routine_run',
    overrides.origin_conversation_id === undefined ? 'dm-1' : overrides.origin_conversation_id,
    overrides.status ?? 'running',
    T0,
    T0,
    overrides.completed_at ?? null,
    overrides.delivered_at ?? null,
    overrides.meta ?? JSON.stringify({ trigger: 'scheduled' }),
  );
}

const delivers = (status: string, result: string, notify?: boolean) =>
  !(status === 'completed' && (notify === false || (notify === undefined && result.trim() === '')));

test('1. 终态写与 Outbox enqueue 在同一 savepoint 落库', () => {
  const db = freshDb();
  seedWork(db, { kind: 'routine_run', status: 'running' });

  const outcome = applyWithReceipt(
    db,
    {
      workId: RUN,
      from: 'running',
      to: 'completed',
      result: '三条：一、二、三',
      now: T0 + 60 * S,
    },
    'required',
  );
  assert.equal(outcome.applied, true);

  const row = getReceiptForWork(db, RUN);
  assert.ok(row, 'Outbox 里应该同步出现一条 pending 回执');
  assert.equal(row!.id, CARD_ID);
  assert.equal(row!.kind, 'routine_run');
  assert.equal(row!.status, 'pending');
  assert.equal(row!.attemptSeq, 0);
  assert.equal(row!.activeRequestId, CARD_ID);
  assert.deepEqual(row!.workIds, [RUN]);
});

test('2. 裸 applyWorkStatus 与 silent / CAS 失败都不向 Outbox 入队', () => {
  const db = freshDb();
  seedWork(db, { id: 'bare', status: 'running' });
  applyWorkStatus(db, { workId: 'bare', from: 'running', to: 'completed', now: T0 });
  assert.equal(getReceiptForWork(db, 'bare'), undefined);

  seedWork(db, { id: 'silent_run', status: 'running' });
  applyWithReceipt(
    db,
    { workId: 'silent_run', from: 'running', to: 'completed', result: '', notify: false, now: T0 },
    'silent',
  );
  assert.equal(getReceiptForWork(db, 'silent_run'), undefined);

  seedWork(db, { id: 'already_done', status: 'completed', completed_at: T0 });
  const casMiss = applyWithReceipt(
    db,
    { workId: 'already_done', from: 'running', to: 'completed', result: '后到', now: T0 + S },
    'required',
  );
  assert.equal(casMiss.applied, false);
  assert.equal(getReceiptForWork(db, 'already_done'), undefined);
});

test('3. receiptForTransition / receiptForMerge 口径与 workItemKindOf', () => {
  const db = freshDb();
  seedWork(db, { id: RUN, kind: 'routine_run' });
  seedWork(db, { id: 'task1', kind: 'assignment' });
  assert.equal(workItemKindOf(db, RUN), 'routine_run');
  assert.equal(workItemKindOf(db, 'missing'), undefined);

  assert.equal(
    receiptForTransition({ workId: RUN, from: 'running', to: 'completed', result: '', notify: false, now: T0 }, 'routine_run', delivers),
    'silent',
  );
  assert.equal(
    receiptForTransition({ workId: RUN, from: 'running', to: 'completed', result: '有内容', now: T0 }, 'routine_run', delivers),
    'required',
  );
  assert.equal(
    receiptForMerge({ workId: 'task1', from: 'running', to: 'failed', failureReason: 'turn_limit', now: T0 }, 'assignment', delivers),
    undefined,
  );
  assert.equal(
    receiptForMerge({ workId: 'task1', from: 'running', to: 'completed', result: 'ok', now: T0 }, 'assignment', delivers),
    'required',
  );
});

test('3b. receiptForMerge 合并/不合并矩阵与 isMergeable 迁前一致', () => {
  const mergeChange = (to: string, failureReason?: string): WorkStatusTransition =>
    ({
      workId: 'task1',
      from: 'running',
      to: to as WorkStatusTransition['to'],
      now: T0,
      ...(failureReason === undefined ? {} : { failureReason: failureReason as WorkStatusTransition['failureReason'] }),
    });

  for (const kind of ['assignment', 'subagent']) {
    assert.equal(receiptForMerge(mergeChange('completed'), kind, delivers), 'required', `${kind} completed`);
    assert.equal(receiptForMerge(mergeChange('timeout'), kind, delivers), 'required', `${kind} timeout`);
    for (const failureReason of ['', 'unknown'] as const) {
      assert.equal(
        receiptForMerge(mergeChange('failed', failureReason), kind, delivers),
        'required',
        `${kind} failed ${failureReason}`,
      );
    }
    assert.equal(receiptForMerge(mergeChange('failed'), kind, delivers), 'required', `${kind} failed 缺 reason`);
    for (const failureReason of ['turn_limit', 'provider_error'] as const) {
      assert.equal(
        receiptForMerge(mergeChange('failed', failureReason), kind, delivers),
        undefined,
        `${kind} failed ${failureReason}`,
      );
    }
    assert.equal(receiptForMerge(mergeChange('cancelled'), kind, delivers), undefined, `${kind} cancelled`);
    for (const status of ['queued', 'running', 'skipped', 'decision', 'blocked', 'whatever']) {
      assert.equal(receiptForMerge(mergeChange(status), kind, delivers), undefined, `${kind} ${status}`);
    }
  }

  assert.equal(receiptForMerge(mergeChange('completed'), undefined, delivers), undefined, 'kind 缺失');
  assert.equal(
    receiptForMerge(
      { workId: RUN, from: 'running', to: 'completed', result: '', notify: false, now: T0 },
      'routine_run',
      delivers,
    ),
    'silent',
    'routine_run 走 receiptForTransition，不走 isMergeable',
  );
  assert.equal(
    receiptForMerge(
      { workId: RUN, from: 'running', to: 'completed', result: '有内容', now: T0 },
      'routine_run',
      delivers,
    ),
    'required',
  );
});

test('4. 并发 initial / sweep 对同一 receiptId 排队互斥，最多提交一次且不重复建尝试', async () => {
  const db = freshDb();
  seedWork(db, { id: 'task-race', kind: 'assignment', status: 'running' });
  const ledger = createDeliveryLedger({
    db,
    receiptOf: (change, kind) => receiptForMerge(change, kind, delivers),
  });
  ledger.apply({
    workId: 'task-race',
    from: 'running',
    to: 'completed',
    result: '完成',
    now: T0 + 60 * S,
  });

  const receipt = getReceiptForWork(db, 'task-race')!;
  const submits: string[] = [];
  const store = new Map<string, { type: 'input'; status: 'queued' | 'done'; entry?: unknown; submissionId: number }>();

  const outbox = createReceiptOutbox({
    db,
    now: () => T0 + 120 * S,
    resolveTarget: () => ({ conversationId: 'dm-1' }),
    readRecord: async (_cid, reqId) => store.get(reqId),
    submit: async (_target, reqId) => {
      submits.push(reqId);
      const rec = { type: 'input' as const, status: 'done' as const, entry: { ok: 1 }, submissionId: submits.length };
      store.set(reqId, rec);
      return { submissionId: rec.submissionId, record: rec };
    },
    writeExhaustedNote: async () => undefined,
  });

  await Promise.all([
    outbox.reconcile(receipt.id, 'initial'),
    outbox.reconcile(receipt.id, 'sweep'),
    outbox.reconcile(receipt.id, 'flush'),
  ]);

  assert.deepEqual(submits, [receipt.id], '按 receiptId 串行互斥：第一交成功后其余全部 noop');
  assert.equal(getReceipt(db, receipt.id)?.status, 'delivered');
});

test('5. toReceiptRecord 与 loadWorkRowsForReceipt 超 500 分块加载（无 SQLite 变量上限）', () => {
  assert.equal(toReceiptRecord(undefined), undefined);
  assert.equal(toReceiptRecord({ type: 'continue', status: 'done' } as never), undefined);
  assert.deepEqual(
    toReceiptRecord({ id: 77, type: 'input', status: 'queued' } as never),
    { type: 'input', status: 'queued', submissionId: 77 },
  );

  const db = freshDb();
  const ids: string[] = [];
  for (let i = 0; i < OUTBOX_QUERY_CHUNK_SIZE + 55; i += 1) {
    const id = `t_${String(i).padStart(4, '0')}`;
    ids.push(id);
    seedWork(db, { id, kind: 'assignment', status: 'completed', completed_at: T0 + i });
  }
  const loaded = loadWorkRowsForReceipt(db, ids);
  assert.equal(loaded.length, OUTBOX_QUERY_CHUNK_SIZE + 55);
  assert.equal(receiptRetryRequestId(CARD_ID), `${CARD_ID}:re`);
});
