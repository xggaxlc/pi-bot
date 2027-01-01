/**
 * 回执后台巡检调度与 Outbox 状态判定单测（H3 / D258）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const {
  RECEIPT_BACKOFF_CAP_MS,
  RECEIPT_GIVE_UP_MS,
  SWEEP_FIRST_DELAY_MS,
  SWEEP_INTERVAL_MS,
  createReceiptSweep,
  nextReceiptCheckAt,
  receiptBackoffMs,
} = await import('../src/runtime/delivery/sweep.js');

const { decideReceiptStep } = await import('../src/runtime/delivery/receipt-outbox.js');
type ReceiptRecord = import('../src/runtime/delivery/confirm.js').ReceiptRecord;
const { receiptAttemptRequestId, reportRequestId } = await import('../src/runtime/work-ids.js');

const S = 1_000;
const T0 = 1_700_000_000_000;
const WORK = 'tmw9d_sweep_1';
const BASE = reportRequestId(WORK);

const queued: ReceiptRecord = { type: 'input', status: 'queued', submissionId: 101 };
const placed: ReceiptRecord = { type: 'input', status: 'placed', entry: { id: 1 } };
const withdrawn: ReceiptRecord = { type: 'input', status: 'unanswered', reason: 'aborted' };

function fakeTimerHarness(scanImpl: () => Promise<{ scanned: number; skipped?: number }>) {
  const scheduled: Array<{ fn: () => unknown; delayMs: number; handle: object }> = [];
  const cleared: object[] = [];
  const logs: Array<{ message: string; error?: unknown }> = [];
  return {
    timers: () => scheduled,
    cleared,
    logs,
    async fireNext(): Promise<number | undefined> {
      const next = scheduled.shift();
      if (!next) return undefined;
      await next.fn();
      return next.delayMs;
    },
    ports: {
      scanOnce: scanImpl,
      setTimer: (fn: () => void, delayMs: number) => {
        const handle = { delayMs };
        scheduled.push({ fn, delayMs, handle });
        return handle;
      },
      clearTimer: (handle: unknown) => {
        cleared.push(handle as object);
      },
      log: (message: string, error?: unknown) => {
        logs.push({ message, error });
      },
    },
  };
}

test('1. start() 之后：30 秒首扫，之后每 60 秒', async () => {
  let scans = 0;
  const h = fakeTimerHarness(async () => {
    scans += 1;
    return { scanned: 1 };
  });
  const sweep = createReceiptSweep(h.ports);
  sweep.start();
  sweep.start(); // 幂等
  assert.deepEqual(
    h.timers().map((t) => t.delayMs),
    [SWEEP_FIRST_DELAY_MS],
  );
  assert.equal(scans, 0);
  assert.equal(await h.fireNext(), SWEEP_FIRST_DELAY_MS);
  assert.equal(scans, 1);
  assert.deepEqual(
    h.timers().map((t) => t.delayMs),
    [SWEEP_INTERVAL_MS],
  );
  sweep.stop();
});

test('2. 两个 scanOnce() 重叠：第二个就地返回 skipped=true', async () => {
  let scans = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = fakeTimerHarness(async () => {
    scans += 1;
    await gate;
    return { scanned: 2, delivered: 2 };
  });
  const sweep = createReceiptSweep(h.ports);
  const first = sweep.scanOnce();
  const second = await sweep.scanOnce();
  assert.deepEqual(second, { skipped: true, scanned: 0 });
  release();
  assert.deepEqual(await first, {
    skipped: false,
    scanned: 2,
    delivered: 2,
  });
  assert.equal(scans, 1);
});

test('3. stop()：clearTimer 收到 handle，到点后的回调不再重排；scanOnce 异常隔离', async () => {
  let shouldThrow = true;
  const h = fakeTimerHarness(async () => {
    if (shouldThrow) {
      shouldThrow = false;
      throw new Error('scan exploded');
    }
    return { scanned: 0 };
  });
  const sweep = createReceiptSweep(h.ports);
  sweep.start();
  const handle = h.timers()[0]!.handle;
  // 首扫抛错：记日志但仍重排下一轮，不会死在半路。
  await h.fireNext();
  assert.equal(h.logs.length, 1);
  assert.equal(h.timers().length, 1);
  const secondHandle = h.timers()[0]!.handle;
  assert.notEqual(secondHandle, handle);

  sweep.stop();
  assert.deepEqual(h.cleared, [secondHandle]);
  sweep.stop(); // 幂等
  assert.equal(h.cleared.length, 1);
});

test('4. 退避阶梯：60 / 120 / 240 / 480，封顶 15 分钟', () => {
  assert.equal(receiptBackoffMs(0), 60_000);
  assert.equal(receiptBackoffMs(59_999), 60_000);
  assert.equal(receiptBackoffMs(60_000), 120_000);
  assert.equal(receiptBackoffMs(179_999), 120_000);
  assert.equal(receiptBackoffMs(180_000), 240_000);
  assert.equal(receiptBackoffMs(420_000), 480_000);
  assert.equal(receiptBackoffMs(Number.MAX_SAFE_INTEGER), RECEIPT_BACKOFF_CAP_MS);
  assert.equal(receiptBackoffMs(Number.NaN), 60_000);
  for (const waited of [0, 60, 180, 420, 880, 899]) {
    const now = T0 + waited * S;
    const at = nextReceiptCheckAt({ completedAt: T0, now });
    assert.ok(at <= T0 + RECEIPT_GIVE_UP_MS);
    assert.ok(at > now);
  }
  assert.ok(nextReceiptCheckAt({ completedAt: T0, now: T0 + 5_000 * S }) < T0 + 5_000 * S);
  assert.equal(nextReceiptCheckAt({ completedAt: T0, now: T0 + 880 * S }), T0 + RECEIPT_GIVE_UP_MS);
});

test('5. decideReceiptStep：终态行或未到 nextCheckAt 的 sweep 一律 noop', () => {
  assert.deepEqual(
    decideReceiptStep({
      row: {
        id: BASE,
        status: 'delivered',
        attemptSeq: 0,
        activeRequestId: BASE,
        legacyCopies: null,
        failureRetries: 0,
        nextCheckAt: null,
        createdAt: T0,
      },
      trigger: 'sweep',
      record: withdrawn,
      now: T0 + 100 * S,
    }),
    { kind: 'noop' },
  );

  assert.deepEqual(
    decideReceiptStep({
      row: {
        id: BASE,
        status: 'pending',
        attemptSeq: 0,
        activeRequestId: BASE,
        legacyCopies: null,
        failureRetries: 0,
        nextCheckAt: T0 + 60_000,
        createdAt: T0,
      },
      trigger: 'sweep',
      record: withdrawn,
      now: T0 + 59_999,
    }),
    { kind: 'noop' },
  );
});

test('6. decideReceiptStep：未提交（nextCheckAt=null）即便离线过 15 分钟仍用原 id 补交；已提交超时才判 timeout', () => {
  assert.deepEqual(
    decideReceiptStep({
      row: {
        id: BASE,
        status: 'pending',
        attemptSeq: 0,
        activeRequestId: BASE,
        legacyCopies: null,
        failureRetries: 0,
        nextCheckAt: null,
        createdAt: T0,
      },
      trigger: 'sweep',
      record: undefined,
      now: T0 + RECEIPT_GIVE_UP_MS + 60_000,
    }),
    { kind: 'submit', requestId: BASE, attemptSeq: 0 },
  );

  assert.deepEqual(
    decideReceiptStep({
      row: {
        id: BASE,
        status: 'pending',
        attemptSeq: 0,
        activeRequestId: BASE,
        legacyCopies: null,
        failureRetries: 0,
        nextCheckAt: T0 + 60_000,
        createdAt: T0,
      },
      trigger: 'sweep',
      record: undefined,
      now: T0 + RECEIPT_GIVE_UP_MS,
    }),
    { kind: 'exhaust', reason: 'timeout' },
  );
});

test('7. decideReceiptStep：queued 永不判死（即便超过 15 分钟）；进转录立刻 deliver', () => {
  assert.deepEqual(
    decideReceiptStep({
      row: {
        id: BASE,
        status: 'pending',
        attemptSeq: 1,
        activeRequestId: receiptAttemptRequestId(BASE, 1),
        legacyCopies: null,
        failureRetries: 0,
        nextCheckAt: T0 + RECEIPT_GIVE_UP_MS,
        createdAt: T0,
      },
      trigger: 'sweep',
      record: queued,
      now: T0 + RECEIPT_GIVE_UP_MS + 600_000,
    }),
    {
      kind: 'wait',
      nextCheckAt: T0 + RECEIPT_GIVE_UP_MS,
      submissionId: 101,
    },
  );

  assert.deepEqual(
    decideReceiptStep({
      row: {
        id: BASE,
        status: 'pending',
        attemptSeq: 3,
        activeRequestId: receiptAttemptRequestId(BASE, 3),
        legacyCopies: null,
        failureRetries: 0,
        nextCheckAt: T0 + 60_000,
        createdAt: T0,
      },
      trigger: 'sweep',
      record: placed,
      now: T0 + 70_000,
    }),
    { kind: 'deliver', at: T0 + 70_000 },
  );
});

test('8. decideReceiptStep：故障重交只许一次（failureRetries 0→1），但 stop_recovery 无限制且不耗故障配额', () => {
  // 故障 0→1：走 :re
  assert.deepEqual(
    decideReceiptStep({
      row: {
        id: BASE,
        status: 'pending',
        attemptSeq: 0,
        activeRequestId: BASE,
        legacyCopies: null,
        failureRetries: 0,
        nextCheckAt: T0,
        createdAt: T0,
      },
      trigger: 'sweep',
      record: withdrawn,
      now: T0 + 60_000,
    }),
    {
      kind: 'advance_and_submit',
      nextAttemptSeq: 1,
      nextRequestId: receiptAttemptRequestId(BASE, 1),
      incrementFailureRetry: true,
    },
  );

  // 故障配额已满再死 → exhausted
  assert.deepEqual(
    decideReceiptStep({
      row: {
        id: BASE,
        status: 'pending',
        attemptSeq: 1,
        activeRequestId: receiptAttemptRequestId(BASE, 1),
        legacyCopies: null,
        failureRetries: 1,
        nextCheckAt: T0,
        createdAt: T0,
      },
      trigger: 'sweep',
      record: withdrawn,
      now: T0 + 120_000,
    }),
    { kind: 'exhaust', reason: 'retry_exhausted' },
  );

  // Stop 撤回恢复：就算已经过 16 分钟且 failureRetries=1，依然无损推进到 :a2
  assert.deepEqual(
    decideReceiptStep({
      row: {
        id: BASE,
        status: 'pending',
        attemptSeq: 1,
        activeRequestId: receiptAttemptRequestId(BASE, 1),
        legacyCopies: null,
        failureRetries: 1,
        nextCheckAt: T0,
        createdAt: T0,
      },
      trigger: 'stop_recovery',
      record: withdrawn,
      now: T0 + RECEIPT_GIVE_UP_MS + 120_000,
    }),
    {
      kind: 'advance_and_submit',
      nextAttemptSeq: 2,
      nextRequestId: receiptAttemptRequestId(BASE, 2),
      incrementFailureRetry: false,
    },
  );
});

test('9. 源码：delivery-sweep.ts 不 import 任何平台 / 账本 / 底座模块，纯零依赖叶子模块', () => {
  const code = fs
    .readFileSync(new URL('../src/runtime/delivery/sweep.ts', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  for (const banned of ['Date.now', 'performance.now', 'new Date(', 'node:sqlite', 'platform', 'harness', 'setTimeout']) {
    assert.equal(code.includes(banned), false, `delivery-sweep.ts 不该出现 ${banned}`);
  }
  const imports = [...code.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1]);
  assert.deepEqual(imports, []);
});
