/**
 * 单条与批量回执模板及 Outbox 批回执原子性单测（D249 / D258）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');
const {
  BATCH_ITEM_TEXT_LIMIT,
  batchReceiptInput,
  singleReceiptInput,
  singleReceiptRequestId,
} = await import('../src/runtime/delivery/batch-flush.js');
type BatchFlushRow = import('../src/runtime/delivery/batch-flush.js').BatchFlushRow;
const { loadWorkRowsForReceipt } = await import('../src/runtime/delivery/ledger.js');
const {
  enqueueReceipt,
  getReceipt,
  markReceiptDelivered,
  markReceiptExhausted,
} = await import('../src/runtime/delivery/receipt-outbox-store.js');
const { receiptCopyOf } = await import('../src/runtime/work-delivery.js');
const { reportBatchRequestId, reportRequestId, subagentReportRequestId } = await import('../src/runtime/work-ids.js');

const T0 = 1_700_000_000_000;
const ORIGIN = '9001';

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  createEmptyLedger(db, T0);
  return db;
}

function seedWork(
  db: DatabaseSync,
  input: {
    id: string;
    kind?: 'assignment' | 'subagent';
    status?: string;
    completedAt?: number;
    origin?: string;
    title?: string;
    result?: string;
    resumeRound?: number;
  },
): void {
  const kind = input.kind ?? 'assignment';
  const completedAt = input.completedAt ?? T0;
  db.prepare(
    `INSERT INTO work_items (
       id, kind, owner_bot_id, executor_bot_id, origin_conversation_id, status,
       title, spec, progress, result, error, failure_reason, resume_round,
       created_at, updated_at, completed_at, meta
     ) VALUES (?, ?, 'owner-1', 'worker-1', ?, ?, ?, '', '', ?, '', '', ?, ?, ?, ?, '{}')`,
  ).run(
    input.id,
    kind,
    input.origin ?? ORIGIN,
    input.status ?? 'completed',
    input.title ?? `任务 ${input.id}`,
    input.result ?? `正文 ${input.id}`,
    input.resumeRound ?? 0,
    completedAt - 1_000,
    completedAt,
    completedAt,
  );
}

function deliveredAtOf(db: DatabaseSync, id: string): number | null {
  const row = db.prepare('SELECT delivered_at FROM work_items WHERE id = ?').get(id) as
    | { delivered_at: unknown }
    | undefined;
  return row?.delivered_at == null ? null : Number(row.delivered_at);
}

test('1. singleReceiptRequestId 与 singleReceiptInput：保留原 id 与单卡折叠所需 taskId', () => {
  const taskRow: BatchFlushRow = {
    workId: 'solo',
    kind: 'assignment',
    status: 'completed',
    completedAt: T0,
    originConversationId: ORIGIN,
    ownerBotId: 'owner-1',
    executorBotId: 'worker-1',
    title: '查一下',
    result: '结论 A',
    error: '',
    resumeRound: 2,
  };
  const reqId = singleReceiptRequestId(taskRow);
  assert.equal(reqId, reportRequestId('solo', 2));
  const input = singleReceiptInput({
    row: taskRow,
    text: receiptCopyOf({ kind: 'assignment', workId: 'solo', status: 'completed', title: '查一下', result: '结论 A' }),
    requestId: reqId,
    now: T0,
  });
  assert.equal(input.entry.data.taskId, 'solo');
  assert.equal(input.entry.data.batch, undefined);
  assert.match(input.content, /请据此向用户汇报，或决定下一步/);

  const subRow: BatchFlushRow = { ...taskRow, workId: 'sa1', kind: 'subagent', resumeRound: 3 };
  assert.equal(singleReceiptRequestId(subRow), subagentReportRequestId('sa1'));
});

test('2. batchReceiptInput：超长条目截断 500 字且不写 taskId（防同窗折叠覆盖）', () => {
  const longText = 'X'.repeat(BATCH_ITEM_TEXT_LIMIT + 120);
  const rows: BatchFlushRow[] = [
    {
      workId: 'w1',
      kind: 'assignment',
      status: 'completed',
      completedAt: T0,
      originConversationId: ORIGIN,
      ownerBotId: 'owner-1',
      executorBotId: 'worker-1',
      title: '第一项',
      result: 'ok',
      error: '',
      resumeRound: 0,
    },
    {
      workId: 'w2',
      kind: 'subagent',
      status: 'completed',
      completedAt: T0 + 1,
      originConversationId: ORIGIN,
      ownerBotId: 'owner-1',
      executorBotId: 'owner-1',
      title: '第二项',
      result: 'ok2',
      error: '',
      resumeRound: 0,
    },
  ];
  const reqId = reportBatchRequestId(ORIGIN, T0);
  const input = batchReceiptInput({
    rows,
    texts: ['短文', longText],
    requestId: reqId,
    flushAt: T0 + 60_000,
  });
  assert.equal(input.entry.data.notice, 'work-batch');
  assert.equal(input.entry.data.taskId, undefined);
  const batch = input.entry.data.batch as { items: Array<{ workId: string; text: string }> };
  assert.deepEqual(
    batch.items.map((item) => item.workId),
    ['w1', 'w2'],
  );
  assert.equal(batch.items[1]!.text.length, BATCH_ITEM_TEXT_LIMIT);
});

test('3. Outbox batch：同一批次共用一行 receipts，deliver / exhaust 原子作用于全体成员（#506 / #510-2）', () => {
  const db = freshDb();
  seedWork(db, { id: 'a1', completedAt: T0 });
  seedWork(db, { id: 'a2', completedAt: T0 + 1 });
  seedWork(db, { id: 'a3', completedAt: T0 + 2 });
  const batchId = reportBatchRequestId(ORIGIN, T0);
  assert.equal(
    enqueueReceipt(db, {
      id: batchId,
      kind: 'batch',
      conversationId: ORIGIN,
      workIds: ['a1', 'a2', 'a3'],
      createdAt: T0,
      now: T0,
    }),
    true,
  );

  const loaded = loadWorkRowsForReceipt(db, ['a1', 'a2', 'a3']);
  assert.deepEqual(
    loaded.map((r) => r.workId),
    ['a1', 'a2', 'a3'],
  );

  assert.equal(markReceiptDelivered(db, batchId, T0 + 5_000), true);
  assert.equal(getReceipt(db, batchId)?.status, 'delivered');
  assert.deepEqual(
    ['a1', 'a2', 'a3'].map((id) => deliveredAtOf(db, id)),
    [T0 + 5_000, T0 + 5_000, T0 + 5_000],
  );
  // 已经 delivered 之后不再允许转 exhausted
  assert.equal(markReceiptExhausted(db, batchId, 0, T0 + 9_000), false);
});

test('4. provider_error 从 work_items.error 回建回执正文：不重复加前缀也不重复截断', () => {
  const base = {
    kind: 'assignment' as const,
    workId: 'p1',
    status: 'failed' as const,
    title: '配额测试',
    result: '',
    failureReason: 'provider_error' as const,
  };

  const prefixed = receiptCopyOf({ ...base, error: '模型服务出错：1308 quota' });
  assert.ok(prefixed.includes('模型服务出错：1308 quota'));
  assert.equal(prefixed.includes('模型服务出错：模型服务出错：'), false);

  const truncatedError = `模型服务出错：${'a'.repeat(300)}…`;
  const preserved = receiptCopyOf({ ...base, error: truncatedError });
  assert.ok(preserved.includes(truncatedError));
  assert.equal(preserved.includes('……'), false);

  const emptyStored = receiptCopyOf({ ...base, error: '模型服务出错（供应商没有给出原因）' });
  assert.ok(emptyStored.includes('模型服务出错（供应商没有给出原因）'));
  assert.equal(emptyStored.includes('模型服务出错：模型服务出错'), false);

  const rawStored = receiptCopyOf({ ...base, error: '429 rate limit' });
  assert.ok(rawStored.includes('模型服务出错：429 rate limit'));

  const blankStored = receiptCopyOf({ ...base, error: '' });
  assert.ok(blankStored.includes('模型服务出错（供应商没有给出原因）'));
});
