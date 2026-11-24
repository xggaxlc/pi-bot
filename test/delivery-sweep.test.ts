/**
 * H3 `delivery-sweep`：回执巡检的退避、抢占、timer 与旗标（`src/runtime/delivery-sweep.ts`）。
 *
 * 方案：`docs/archive/refactor/c1g-h-i-plan.md` §2.4 巡检段 / §2.5；规格：`docs/archive/refactor/01-spec-workitems-ledger.md` §3.2 /
 * §6 的 C1-h 第 2、3、9 条。**纯函数 + 注入端口**：假时钟、假库、假 timer，一条真时间都不等（`fire()` 手动触发，
 * 每次 fire 的 `delayMs` 就是「下一次隔多久」的可观测形式）。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | `start()` 之后 | 只排一个 30 秒的首扫；触发之前不读库，触发之后按 60 秒再排 |
 * | 2 | 两个 `scanOnce()` 重叠 | 第二个就地返回 `skipped`：`pending()` 只读一次，也不提交 |
 * | 3 | `stop()` | `clearTimer` 收到 handle；到点的那一次不再重排 |
 * | 4 | 退避阶梯 | 60 → 120 → 240 → 480，封顶 15 分钟；`next_check_at` 不晚于放弃时刻 |
 * | 5 | 还没到 `next_check_at` | `skip`：不读记录、不写库 |
 * | 6 | 第一条还没发（没有 `receipt_id`） | `skip`：巡检从不发第一条 |
 * | 7 | 记录不存在 | `submit` **原 id**（同一幂等键，不是 `:re`） |
 * | 8 | 还排队 | `wait`：写 `next_check_at`，不提交 |
 * | 9 | 已进转录（placed / done / 有 entry 的 unanswered） | `delivered`，写当前时刻 |
 * | 10 | 原 id 死了 | `submit` 一次 `:re`，期望值仍是原 id |
 * | 11 | `:re` 也死了 | `exhausted`，不再换 key |
 * | 12 | 15 分钟到：还排队 | **`wait`**（排队不是死，等它落地；过了放弃时刻也照等）；记录不见 / 已死才 `exhausted`；已进转录的那条仍然 `delivered` |
 * | 12b | 放弃过的行（`meta.receipt='exhausted'`）迟到落地 | `delivered` + `rollback`（连 `meta.receipt` 一起改回送达态）；没落地就只 `wait`，绝不再交、不再写第二条 note |
 * | 12c | 副本（`receipt-copy:`）的记录（#502） | 副本还排队：过了 15 分钟也是 `wait`（原 id 死了也不判死、不换 `:re`）；副本进转录：`delivered`（放弃过的行要 `rollback`）；副本也死了才回到原规则 |
 * | 13 | 两个巡检同一行、原提交已死（§6 第 9 条） | `claim` 只赢一次 → 只有一个 `:re` 提交；`attempts` 0→1 一次 |
 * | 14 | 单行读记录抛错 | 记一笔日志，同一次扫描的其它行照走 |
 * | 15 | 源码 | 不 import `platform.ts` / harness / sqlite，不读时钟，不自己 `setTimeout` |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const {
  RECEIPT_BACKOFF_CAP_MS,
  RECEIPT_GIVE_UP_MS,
  RECEIPT_ROLLBACK_WATCH_MS,
  SWEEP_FIRST_DELAY_MS,
  SWEEP_INTERVAL_MS,
  createReceiptSweep,
  nextReceiptCheckAt,
  planReceiptStep,
  receiptBackoffMs,
} = await import('../src/runtime/delivery-sweep.js');
type PendingReceipt = import('../src/runtime/delivery-sweep.js').PendingReceipt;
type ReceiptSweepPorts = import('../src/runtime/delivery-sweep.js').ReceiptSweepPorts;
type ReceiptRecord = import('../src/runtime/delivery-confirm.js').ReceiptRecord;
const { receiptCopyRequestId, receiptRetryRequestId, reportRequestId } = await import('../src/runtime/work-ids.js');

const T0 = 1_700_000_000_000;
const S = 1_000;
const WORK = 'tmw9dbs0sf91';
/** 一条回执的 id 一律走 H1 的前缀函数（不手写字面量），`:re` 也一样。 */
const ID = reportRequestId(WORK);
const RETRY = receiptRetryRequestId(ID);

/** 假库的一行：`work_items` 上巡检会碰的那几列，加上 `meta` 里的两个键。 */
interface FakeRow {
  workId: string;
  receiptId?: string;
  nextCheckAt?: number;
  completedAt: number;
  /** `meta.receipt_attempts`，0 或 1。 */
  attempts: number;
  deliveredAt?: number;
  exhausted?: string;
}

/** 一条被停止撤掉的回执（dead，且没有 entry）。 */
const withdrawn: ReceiptRecord = { type: 'input', status: 'unanswered', reason: 'aborted' };
/** 已进转录、父 Bot 还在答。 */
const placed: ReceiptRecord = { type: 'input', status: 'placed', entry: 11 };

/**
 * 假端口。`claim` 逐字照账本 §3.2 的 CAS 写：条件仍是 `meta.receipt_id`，赢的那一次把
 * `receipt_attempts` 从 0 改成 1（`:re` 不再改它，所以它不走 attempts 条件）。
 */
function harness(
  input: { rows?: FakeRow[]; records?: Map<string, ReceiptRecord>; failOn?: Set<string> } = {},
): {
  ports: ReceiptSweepPorts;
  store: Map<string, FakeRow>;
  records: Map<string, ReceiptRecord>;
  clock: { now: number };
  calls: {
    pending: number;
    submits: { workId: string; requestId: string }[];
    delivered: [string, number][];
    nextCheck: [string, number][];
    exhaust: [string, string][];
    claims: number;
    logs: string[];
    cleared: unknown[];
  };
  timers: () => { delayMs: number }[];
  fire: () => Promise<number>;
  deferredPending: () => void;
} {
  const store = new Map((input.rows ?? []).map((row) => [row.workId, row]));
  const records = input.records ?? new Map<string, ReceiptRecord>();
  const clock = { now: T0 };
  const calls: ReturnType<typeof harness>['calls'] = {
    pending: 0,
    submits: [],
    delivered: [],
    nextCheck: [],
    exhaust: [],
    claims: 0,
    logs: [],
    cleared: [],
  };
  const timers: { callback: () => void | Promise<void>; delayMs: number }[] = [];
  let gate: { promise: Promise<void>; release: () => void } | undefined;
  const ports: ReceiptSweepPorts = {
    now: () => clock.now,
    pending: async () => {
      calls.pending += 1;
      if (gate !== undefined) await gate.promise;
      return [...store.values()].map((row) => ({
        workId: row.workId,
        receiptId: row.receiptId,
        nextCheckAt: row.nextCheckAt,
        completedAt: row.completedAt,
      }));
    },
    record: async (requestId: string) => {
      if (input.failOn?.has(requestId)) throw new Error(`读不到 ${requestId}`);
      return records.get(requestId);
    },
    claim: async ({ workId, expectedReceiptId, requestId }) => {
      calls.claims += 1;
      const row = store.get(workId);
      assert.ok(row, `没有 ${workId}`);
      if (row.receiptId !== expectedReceiptId) return false;
      row.receiptId = requestId;
      if (row.attempts === 0) row.attempts = 1;
      return true;
    },
    submit: async ({ workId, requestId }) => {
      calls.submits.push({ workId, requestId });
    },
    delivered: async (workId, at) => {
      calls.delivered.push([workId, at]);
      const row = store.get(workId);
      if (row) row.deliveredAt = at;
    },
    nextCheck: async (workId, at) => {
      calls.nextCheck.push([workId, at]);
      const row = store.get(workId);
      if (row) row.nextCheckAt = at;
    },
    exhaust: async ({ workId, requestId }) => {
      calls.exhaust.push([workId, requestId]);
      const row = store.get(workId);
      if (row) row.exhausted = requestId;
    },
    setTimer: (callback, delayMs) => {
      // 排着的「timer」就是这一条：`clearTimer` 收到的 handle 与测试看到的是同一个对象。
      const handle = { callback, delayMs };
      timers.push(handle);
      return handle;
    },
    clearTimer: (handle) => {
      calls.cleared.push(handle);
    },
    log: (message) => {
      calls.logs.push(message);
    },
  };

  return {
    ports,
    store,
    records,
    clock,
    calls,
    timers: () => timers,
    fire: async () => {
      const next = timers.shift();
      assert.ok(next, '没有排着的 timer');
      await next.callback();
      return next.delayMs;
    },
    /** 让下一次 `pending()` 挂住，直到调用返回的函数——用来制造「两次扫描重叠」。 */
    deferredPending: () => {
      let release = (): void => {};
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      gate = { promise, release };
      return () => {
        gate = undefined;
        release();
      };
    },
  };
}

/** 一行「已交过一条回执」的终态行。 */
const sent = (overrides: Partial<FakeRow> = {}): FakeRow => ({
  workId: WORK,
  receiptId: ID,
  completedAt: T0,
  attempts: 1,
  ...overrides,
});

test('1. start() 之后：30 秒首扫，之后每 60 秒', async () => {
  const h = harness({ rows: [sent()], records: new Map([[ID, withdrawn]]) });
  const sweep = createReceiptSweep(h.ports);
  sweep.start();
  sweep.start(); // 幂等：不会排第二个
  assert.deepEqual(
    h.timers().map((timer) => timer.delayMs),
    [SWEEP_FIRST_DELAY_MS],
  );
  assert.equal(h.calls.pending, 0, '首扫之前不读库');
  assert.equal(await h.fire(), SWEEP_FIRST_DELAY_MS);
  assert.equal(h.calls.pending, 1);
  assert.deepEqual(
    h.timers().map((timer) => timer.delayMs),
    [SWEEP_INTERVAL_MS],
  );
  sweep.stop();
});

test('2. 两个 scanOnce() 重叠：第二个就地丢掉，pending 只读一次', async () => {
  const h = harness({ rows: [sent()], records: new Map([[ID, placed]]) });
  const sweep = createReceiptSweep(h.ports);
  const release = h.deferredPending();
  const first = sweep.scanOnce();
  const second = await sweep.scanOnce();
  assert.deepEqual(second, { skipped: true, scanned: 0 });
  release();
  assert.deepEqual(await first, { skipped: false, scanned: 1 });
  assert.equal(h.calls.pending, 1);
  assert.deepEqual(h.calls.delivered, [[WORK, T0]], '只有一次盖章：重叠的那次什么都没做');
});

test('3. stop()：clearTimer 收到 handle，到点的那一次不再重排', async () => {
  const h = harness({ rows: [] });
  const sweep = createReceiptSweep(h.ports);
  sweep.start();
  const handle = h.timers()[0];
  assert.equal(typeof handle, 'object');
  sweep.stop();
  assert.equal(h.calls.cleared.length, 1);
  assert.equal(h.calls.cleared[0], handle, '清的是自己排的那一个');
  sweep.stop(); // 幂等
  assert.equal(h.calls.cleared.length, 1);
  // 已经到点的那一次即使跑完也不再排下一次（`stopped` 挡住）。
  sweep.start();
  sweep.stop();
  assert.equal(h.timers().length, 2, '第二次 start 又排了首扫');
});

test('4. 退避阶梯：60 / 120 / 240 / 480，封顶 15 分钟', () => {
  assert.equal(receiptBackoffMs(0), 60_000);
  assert.equal(receiptBackoffMs(59_999), 60_000);
  assert.equal(receiptBackoffMs(60_000), 120_000);
  assert.equal(receiptBackoffMs(179_999), 120_000);
  assert.equal(receiptBackoffMs(180_000), 240_000);
  assert.equal(receiptBackoffMs(420_000), 480_000);
  assert.equal(receiptBackoffMs(Number.MAX_SAFE_INTEGER), RECEIPT_BACKOFF_CAP_MS);
  assert.equal(receiptBackoffMs(Number.NaN), 60_000, '坏输入按第一档，不产出 NaN 的等待');
  // `next_check_at` 永远不晚于放弃时刻：正好等于它时那一扫直接收尾。还没到放弃时刻的一定排在将来。
  for (const waited of [0, 60, 180, 420, 880, 899]) {
    const now = T0 + waited * S;
    const at = nextReceiptCheckAt({ completedAt: T0, now });
    assert.ok(at <= T0 + RECEIPT_GIVE_UP_MS, `waited=${waited}s 时排到了放弃之后`);
    assert.ok(at > now, `waited=${waited}s 时排到了过去`);
  }
  // 已经过了放弃时刻：不再往后排（返回的是过去的时刻 = 这一扫就收尾，不再空等）。
  assert.ok(nextReceiptCheckAt({ completedAt: T0, now: T0 + 5_000 * S }) < T0 + 5_000 * S);
  assert.equal(nextReceiptCheckAt({ completedAt: T0, now: T0 + 880 * S }), T0 + RECEIPT_GIVE_UP_MS);
});

test('5. 还没到 next_check_at：skip，不读记录', () => {
  const row: PendingReceipt = { workId: WORK, receiptId: ID, completedAt: T0, nextCheckAt: T0 + 60_000 };
  assert.deepEqual(planReceiptStep({ row, record: withdrawn, now: T0 + 59_999 }), { action: 'skip' });
  // 到点就看（phas 的边界是 `>` 而不是 `>=`）。
  assert.deepEqual(planReceiptStep({ row, record: withdrawn, now: T0 + 60_000 }), {
    action: 'submit',
    expectedReceiptId: ID,
    requestId: RETRY,
  });
});

test('6. 没有 receipt_id：skip（巡检从不发第一条）', () => {
  assert.deepEqual(planReceiptStep({ row: { workId: WORK, completedAt: T0 }, record: undefined, now: T0 }), {
    action: 'skip',
  });
  // 哪怕已经过了放弃时刻也一样：没有 id 就没有「放弃哪一条」这回事。
  assert.deepEqual(
    planReceiptStep({ row: { workId: WORK, completedAt: T0 }, record: undefined, now: T0 + RECEIPT_GIVE_UP_MS }),
    { action: 'skip' },
  );
});

test('7. 记录不存在：用原 id 再交一次（不换 key）', () => {
  const row: PendingReceipt = { workId: WORK, receiptId: ID, completedAt: T0 };
  assert.deepEqual(planReceiptStep({ row, record: undefined, now: T0 }), {
    action: 'submit',
    expectedReceiptId: ID,
    requestId: ID,
  });
});

test('8. 还排队：wait，写 next_check_at，不提交', () => {
  const row: PendingReceipt = { workId: WORK, receiptId: ID, completedAt: T0 };
  assert.deepEqual(planReceiptStep({ row, record: { type: 'input', status: 'queued' }, now: T0 + 61 * S }), {
    action: 'wait',
    nextCheckAt: T0 + 61 * S + 120_000,
  });
});

test('9. 已进转录：delivered，写当前时刻', () => {
  const row: PendingReceipt = { workId: WORK, receiptId: ID, completedAt: T0 };
  for (const record of [
    placed,
    { type: 'input', status: 'done', entry: 11 } as ReceiptRecord,
    { type: 'input', status: 'unanswered', reason: 'aborted', entry: 11 } as ReceiptRecord,
  ]) {
    assert.deepEqual(planReceiptStep({ row, record, now: T0 + 5 * S }), { action: 'delivered', deliveredAt: T0 + 5 * S });
  }
});

test('10. 原 id 死了：交一次 `:re`，期望值仍是原 id', () => {
  const row: PendingReceipt = { workId: WORK, receiptId: ID, completedAt: T0 };
  assert.deepEqual(planReceiptStep({ row, record: withdrawn, now: T0 + 3 * S }), {
    action: 'submit',
    expectedReceiptId: ID,
    requestId: RETRY,
  });
});

test('11. `:re` 也死了：exhausted，不再换 key', () => {
  const row: PendingReceipt = { workId: WORK, receiptId: RETRY, completedAt: T0 };
  assert.deepEqual(planReceiptStep({ row, record: withdrawn, now: T0 + 3 * S }), {
    action: 'exhausted',
    requestId: RETRY,
  });
});

test('12. 15 分钟到：排队中的照等（不判死），记录不见 / 已死的才放弃', () => {
  const at = T0 + RECEIPT_GIVE_UP_MS;
  const row: PendingReceipt = { workId: WORK, receiptId: ID, completedAt: T0 };
  // 排队中：它还会落地（或者被人撤掉之后才成「死」）。判死就等于「先说没送到、随后它又送到」（生产现场）。
  assert.deepEqual(planReceiptStep({ row, record: { type: 'input', status: 'queued' }, now: at }), {
    action: 'wait',
    nextCheckAt: at + RECEIPT_BACKOFF_CAP_MS,
  });
  // 过了放弃时刻还在排队：继续往后排（不往 `completed_at + 15 分钟` 上夹，那个时刻在过去）。
  assert.deepEqual(planReceiptStep({ row, record: { type: 'input', status: 'queued' }, now: at + 3_600_000 }), {
    action: 'wait',
    nextCheckAt: at + 3_600_000 + RECEIPT_BACKOFF_CAP_MS,
  });
  assert.deepEqual(planReceiptStep({ row, record: undefined, now: at }), {
    action: 'exhausted',
    requestId: ID,
  });
  assert.deepEqual(planReceiptStep({ row, record: withdrawn, now: at }), { action: 'exhausted', requestId: ID });
  assert.deepEqual(planReceiptStep({ row, record: placed, now: at }), { action: 'delivered', deliveredAt: at });
  // 差一毫秒还没到：仍然按排队观察。
  assert.deepEqual(planReceiptStep({ row, record: { type: 'input', status: 'queued' }, now: at - 1 }), {
    action: 'wait',
    nextCheckAt: at,
  });
  // 坏时间（NULL / NaN）不许静默：算不出放弃时刻时抛，让巡检的 runner 记一行日志，不写一个 NaN 的 `next_check_at`。
  assert.throws(
    () => planReceiptStep({ row: { ...row, completedAt: Number.NaN }, record: placed, now: T0 }),
    /completedAt 不是有限数/,
  );
});

test('12b. 放弃过的行：迟到落地 → delivered + rollback；没落地就只等，绝不再交', () => {
  const at = T0 + 2 * RECEIPT_GIVE_UP_MS;
  const row: PendingReceipt = { workId: WORK, receiptId: RETRY, completedAt: T0, exhausted: true };
  // 已经放弃，那条 `:re` 后来真的进了转录：这一判是错的，账本得自己改回来（`delivered_at` + `meta.receipt`）。
  assert.deepEqual(planReceiptStep({ row, record: placed, now: at }), {
    action: 'delivered',
    deliveredAt: at,
    rollback: true,
  });
  // 还没落地：只等。不交原 id、不交 `:re`、也不再写一条「没能送到」。
  for (const record of [undefined, withdrawn, { type: 'input', status: 'queued' } as ReceiptRecord]) {
    assert.deepEqual(planReceiptStep({ row, record, now: at }), {
      action: 'wait',
      nextCheckAt: at + RECEIPT_BACKOFF_CAP_MS,
    });
  }
  // 放弃过的行没有「再往后退」这一说：过了 15 分钟也是同一档，不再往 future 之外滚。
  assert.deepEqual(planReceiptStep({ row, record: withdrawn, now: at + 10 * RECEIPT_GIVE_UP_MS }), {
    action: 'wait',
    nextCheckAt: at + 10 * RECEIPT_GIVE_UP_MS + RECEIPT_BACKOFF_CAP_MS,
  });
  // 观察窗口之外：彻底放手（`skip`），连记录都不必再读。
  assert.deepEqual(
    planReceiptStep({ row, record: withdrawn, now: T0 + RECEIPT_ROLLBACK_WATCH_MS + 1 }),
    { action: 'skip' },
  );
});

test('12c. 副本的记录也参与判定：副本还在排队就不判死，副本落地就算送达（#502）', () => {
  const at = T0 + RECEIPT_GIVE_UP_MS;
  const COPY = receiptCopyRequestId(WORK, '12');
  const row: PendingReceipt = { workId: WORK, receiptId: ID, copies: [COPY], completedAt: T0 };
  // 原 id 被停止撤掉（死），副本还在队列里：排队不是死，到 15 分钟也一样。
  assert.deepEqual(
    planReceiptStep({ row, record: withdrawn, copyRecords: [{ type: 'input', status: 'queued' }], now: at }),
    { action: 'wait', nextCheckAt: at + RECEIPT_BACKOFF_CAP_MS },
  );
  // 副本进了转录：用户已经看见的那条回执，盖章。
  assert.deepEqual(
    planReceiptStep({
      row,
      record: withdrawn,
      copyRecords: [undefined, { type: 'input', status: 'placed', entry: 7 }],
      now: at,
    }),
    { action: 'delivered', deliveredAt: at },
  );
  // 放弃过的行也一样：副本迟到落地要回滚成送达（#499 的规则对副本一样成立）。
  assert.deepEqual(
    planReceiptStep({
      row: { ...row, exhausted: true },
      record: withdrawn,
      copyRecords: [{ type: 'input', status: 'placed', entry: 7 }],
      now: at,
    }),
    { action: 'delivered', deliveredAt: at, rollback: true },
  );
  // 副本也死了：回到原规则（原 id 死了 → 一次 `:re`；`:re` 也死了 → 放弃）。
  assert.deepEqual(
    planReceiptStep({ row, record: withdrawn, copyRecords: [{ type: 'input', status: 'unanswered' }], now: T0 + 3 * S }),
    { action: 'submit', expectedReceiptId: ID, requestId: RETRY },
  );
  assert.deepEqual(
    planReceiptStep({ row, record: withdrawn, copyRecords: [{ type: 'input', status: 'unanswered' }], now: at }),
    { action: 'exhausted', requestId: ID },
  );
  // 副本记录不存在（提交前崩了）：与「底座里没有这条」同待遇，原 id 幂等重交、不换 key。
  assert.deepEqual(
    planReceiptStep({ row, record: withdrawn, copyRecords: [undefined], now: T0 + 3 * S }),
    { action: 'submit', expectedReceiptId: ID, requestId: RETRY },
  );
});

test('13. 两个巡检同一行、原提交已死：只有一个 `:re`（§6 第 9 条）', async () => {
  const h = harness({ rows: [sent()], records: new Map([[ID, withdrawn]]) });
  const first = createReceiptSweep(h.ports);
  const second = createReceiptSweep(h.ports);
  // 两次 `pending()` 都在同一个 turn 里进（谁说先到谁先读，行都是一样的），再一起放行：
  // 两个实例拿到的都是「原提交已死」那份快照，接下来只能靠 `claim` 分出胜负。
  const release = h.deferredPending();
  const a = first.scanOnce();
  const b = second.scanOnce();
  release();
  const [outA, outB] = await Promise.all([a, b]);
  assert.equal(outA.skipped || outB.skipped, false, '两个实例各有自己的旗标：两次都会跑');
  assert.deepEqual(h.calls.submits, [{ workId: WORK, requestId: RETRY }], '只交了一条 `:re`');
  assert.equal(h.calls.claims, 2, '两个都抢了');
  assert.equal(h.store.get(WORK)!.attempts, 1, `attempts 0→1 只有一次（${h.store.get(WORK)!.attempts}）`);
  assert.equal(h.store.get(WORK)!.receiptId, RETRY, '记的是真正交出去的那条 id');

  // 第三扫：`:re` 也死了 → 放弃，不再提交。
  h.records.set(RETRY, withdrawn);
  h.store.get(WORK)!.nextCheckAt = undefined;
  h.clock.now = T0 + 3 * S;
  await first.scanOnce();
  assert.deepEqual(h.calls.exhaust, [[WORK, RETRY]]);
  assert.equal(h.calls.submits.length, 1, 'exhausted 之后一次都不再交');
});

test('14. 单行读记录抛错：记日志，同一次扫描的其它行照走', async () => {
  const other = 'tmwother';
  const h = harness({
    rows: [sent(), { workId: other, receiptId: reportRequestId(other), completedAt: T0, attempts: 1 }],
    records: new Map([[reportRequestId(other), placed]]),
    failOn: new Set([ID]),
  });
  const sweep = createReceiptSweep(h.ports);
  assert.deepEqual(await sweep.scanOnce(), { skipped: false, scanned: 2 });
  assert.equal(h.calls.logs.length, 1);
  assert.match(h.calls.logs[0], new RegExp(WORK));
  assert.deepEqual(h.calls.delivered, [[other, T0]], '坏掉的那行不拖累别人');
});

test('15. 源码：不 import platform.ts / harness / sqlite，不读时钟，不自己 setTimeout', () => {
  const code = fs
    .readFileSync(new URL('../src/runtime/delivery-sweep.ts', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  for (const banned of ['Date.now', 'performance.now', 'new Date(', 'node:sqlite', 'platform', 'harness', 'setTimeout']) {
    assert.equal(code.includes(banned), false, `delivery-sweep.ts 不该出现 ${banned}`);
  }
  const imports = [...code.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1]);
  assert.deepEqual(imports, ['./delivery-confirm.js'], '只依赖确认函数这一层，不碰 platform / db');
});
