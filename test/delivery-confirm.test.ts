/**
 * 送达确认与 Outbox attempt id 纯函数单测（D258 收敛为单记录判定 + 单调序列）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const { confirmReceipt } = await import('../src/runtime/delivery/confirm.js');
type ReceiptRecord = import('../src/runtime/delivery/confirm.js').ReceiptRecord;

const {
  REPORT_BATCH_PREFIX,
  REPORT_CANCEL_PREFIX,
  REPORT_PREFIX,
  SCHED_NOTIFY_PREFIX,
  SCHED_REPORT_PREFIX,
  SUBAGENT_REPORT_PREFIX,
  isReceiptRetryRequest,
  receiptAttemptRequestId,
  receiptBaseIdOf,
  receiptRetryRequestId,
  reportBatchRequestId,
  reportCancelRequestId,
  reportRequestId,
  scheduledReportRequestId,
  scheduledWakeRequestId,
  subagentReportRequestId,
} = await import('../src/runtime/work-ids.js');

const { decideReceiptStep } = await import('../src/runtime/delivery/receipt-outbox.js');

const T0 = 1_700_000_000_000;
const WORK = 'tmw9dbs0sf91';
const BASE = reportRequestId(WORK);
const RETRY = receiptRetryRequestId(BASE);

test('1. 同一 (workId, kind, bucket) 两次调用完全相同', () => {
  assert.equal(reportRequestId(WORK), reportRequestId(WORK));
  assert.equal(reportRequestId(WORK, 2), reportRequestId(WORK, 2));
  assert.equal(subagentReportRequestId('sa123'), subagentReportRequestId('sa123'));
  assert.equal(scheduledReportRequestId('sr123'), scheduledReportRequestId('sr123'));
  assert.equal(scheduledWakeRequestId('sr123'), scheduledWakeRequestId('sr123'));
  assert.equal(reportCancelRequestId(WORK), reportCancelRequestId(WORK));
  assert.equal(reportBatchRequestId('dm-1', T0), reportBatchRequestId('dm-1', T0));
});

test('2. 不同 bucket / round / 动作换 key', () => {
  assert.notEqual(reportRequestId(WORK, 0), reportRequestId(WORK, 1));
  assert.notEqual(reportBatchRequestId('dm-1', T0), reportBatchRequestId('dm-1', T0 + 1));
  assert.notEqual(reportBatchRequestId('dm-1', T0), reportBatchRequestId('dm-2', T0));
  assert.notEqual(reportRequestId(WORK), reportCancelRequestId(WORK));
  assert.notEqual(scheduledReportRequestId('sr1'), scheduledWakeRequestId('sr1'));
});

test('3. 前缀互不冲突：同一 workId 的六条前缀两两不同', () => {
  const prefixes = [
    REPORT_PREFIX,
    REPORT_CANCEL_PREFIX,
    REPORT_BATCH_PREFIX,
    SUBAGENT_REPORT_PREFIX,
    SCHED_REPORT_PREFIX,
    SCHED_NOTIFY_PREFIX,
  ];
  assert.equal(new Set(prefixes).size, prefixes.length);
  const ids = [
    reportRequestId(WORK),
    reportCancelRequestId(WORK),
    reportBatchRequestId(WORK, T0),
    subagentReportRequestId(WORK),
    scheduledReportRequestId(WORK),
    scheduledWakeRequestId(WORK),
  ];
  assert.equal(new Set(ids).size, ids.length);
});

test('4. isReceiptRetryRequest：只认一次 `:re`', () => {
  assert.equal(isReceiptRetryRequest(BASE), false);
  assert.equal(isReceiptRetryRequest(RETRY), true);
  assert.equal(isReceiptRetryRequest('report:x:re:extra'), false);
});

test('5. 没有记录：用原 id 再交一次', () => {
  assert.deepEqual(confirmReceipt({ requestId: BASE, record: undefined, now: T0 }), {
    action: 'submit',
    requestId: BASE,
  });
});

test('6. queued：只观察，不提交也不盖章', () => {
  const record: ReceiptRecord = { type: 'input', status: 'queued', submissionId: 42 };
  assert.deepEqual(confirmReceipt({ requestId: BASE, record, now: T0 }), {
    action: 'observe',
  });
});

test('7. done：盖章，时间取参数', () => {
  const record: ReceiptRecord = { type: 'input', status: 'done', entry: { id: 1 } };
  assert.deepEqual(confirmReceipt({ requestId: BASE, record, now: T0 + 1234 }), {
    action: 'stamp',
    deliveredAt: T0 + 1234,
  });
});

test('8. placed：撤不回来，算送达', () => {
  const record: ReceiptRecord = { type: 'input', status: 'placed', entry: { id: 1 } };
  assert.deepEqual(confirmReceipt({ requestId: BASE, record, now: T0 }), {
    action: 'stamp',
    deliveredAt: T0,
  });
});

test('9. unanswered 但有 entry：也盖章（底座只撤 queued）', () => {
  const record: ReceiptRecord = { type: 'input', status: 'unanswered', entry: { id: 1 }, reason: 'aborted' };
  assert.deepEqual(confirmReceipt({ requestId: BASE, record, now: T0 }), {
    action: 'stamp',
    deliveredAt: T0,
  });
});

test('10. unanswered 且无 entry：换一次 `:re`', () => {
  const record: ReceiptRecord = { type: 'input', status: 'unanswered', reason: 'aborted' };
  assert.deepEqual(confirmReceipt({ requestId: BASE, record, now: T0 }), {
    action: 'retry',
    requestId: RETRY,
  });
});

test('11. `:re` 也死了：放弃，不再换 key', () => {
  const record: ReceiptRecord = { type: 'input', status: 'unanswered', reason: 'aborted' };
  assert.deepEqual(confirmReceipt({ requestId: RETRY, record, now: T0 }), {
    action: 'exhausted',
  });
});

test('12. write：done 盖章、unanswered 走 `:re`', () => {
  const doneWrite: ReceiptRecord = { type: 'write', status: 'done', entry: { id: 9 } };
  assert.deepEqual(confirmReceipt({ requestId: BASE, record: doneWrite, now: T0 }), {
    action: 'stamp',
    deliveredAt: T0,
  });
  const deadWrite: ReceiptRecord = { type: 'write', status: 'unanswered' };
  assert.deepEqual(confirmReceipt({ requestId: BASE, record: deadWrite, now: T0 }), {
    action: 'retry',
    requestId: RETRY,
  });
});

test('13. 同一输入调两次结果相同；换 now 只动 deliveredAt', () => {
  const record: ReceiptRecord = { type: 'input', status: 'done', entry: 1 };
  const first = confirmReceipt({ requestId: BASE, record, now: T0 });
  const second = confirmReceipt({ requestId: BASE, record, now: T0 });
  const later = confirmReceipt({ requestId: BASE, record, now: T0 + 5_000 });
  assert.deepEqual(first, second);
  assert.deepEqual(later, { action: 'stamp', deliveredAt: T0 + 5_000 });
});

test('13b. D258 Outbox 判定：queued 携带 submissionId；stop_recovery 与故障 retry 分离', () => {
  const baseRow = {
    id: BASE,
    status: 'pending' as const,
    attemptSeq: 0,
    activeRequestId: BASE,
    legacyCopies: null,
    failureRetries: 0,
    nextCheckAt: null,
    createdAt: T0,
  };
  assert.deepEqual(
    decideReceiptStep({
      row: baseRow,
      trigger: 'sweep',
      record: { type: 'input', status: 'queued', submissionId: 88 },
      now: T0 + 5_000,
    }),
    { kind: 'wait', nextCheckAt: T0 + 65_000, submissionId: 88 },
  );
  // Stop 撤回恢复：推进 attemptSeq → 1（:re），不消耗 failureRetries。
  assert.deepEqual(
    decideReceiptStep({
      row: baseRow,
      trigger: 'stop_recovery',
      record: { type: 'input', status: 'unanswered' },
      now: T0 + 5_000,
    }),
    {
      kind: 'advance_and_submit',
      nextAttemptSeq: 1,
      nextRequestId: RETRY,
      incrementFailureRetry: false,
    },
  );
});

test('13c. D258 单调序列 id：0 → 原 id，1 → :re，>=2 → :a<k>，可逆回基 id', () => {
  assert.equal(receiptAttemptRequestId(BASE, 0), BASE);
  assert.equal(receiptAttemptRequestId(BASE, 1), RETRY);
  assert.equal(receiptAttemptRequestId(BASE, 2), `${BASE}:a2`);
  assert.equal(receiptAttemptRequestId(BASE, 11), `${BASE}:a11`);
  assert.equal(receiptBaseIdOf(`${BASE}:a11`), BASE);
  assert.equal(receiptBaseIdOf(RETRY), BASE);
});

test('14. 源码：delivery-confirm.ts 不读时钟、不连库、不碰 harness / platform.ts', () => {
  const source = fs
    .readFileSync(new URL('../src/runtime/delivery/confirm.ts', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  for (const banned of ['Date.now', 'performance.now', 'new Date(', 'node:sqlite', 'platform', 'harness']) {
    assert.equal(source.includes(banned), false, `delivery-confirm.ts 不该出现 ${banned}`);
  }
  const imports = [...source.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1]);
  assert.deepEqual(imports, ['../work-ids.js']);
});
