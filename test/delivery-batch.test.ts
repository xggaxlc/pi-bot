/**
 * H2 `delivery-batch`：合并回执的分桶与 `flushAt`（`src/runtime/delivery-batch.ts`）。
 *
 * 方案：`docs/archive/refactor/c1g-h-i-plan.md` §2.4；规格：`docs/archive/refactor/01-spec-workitems-ledger.md` §3.3 / §6 的
 * C1-h 第 4–7 条。**纯函数**：没有假时钟、没有库——时间只是行上的 `completedAt`，本模块一个时间函数都不调。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 0 与 59（间隔 59 秒） | 一桶，`flushAt` = 119 秒（`lastAt + 60`） |
 * | 2 | 只有 0 与 61 | 两桶：0 的 `flushAt` 60 秒，61 另开 |
 * | 3 | 0 / 50 / 100 / 121 | 前三并进同一桶（硬顶 120 秒），121 另开（§6 第 6 条） |
 * | 4 | 正好落在 `flushAt` 上（0 与 60） | 另开桶：`>=` 不是 `>` |
 * | 5 | 跨过边界但桶被追长（0 / 59 / 60） | 并进同一桶，`flushAt` 硬顶 120 秒 |
 * | 6 | 空输入 / 空桶 | `bucketReceipts([])` 是 `[]`；`batchFlushAt([])` 抛（调用方 bug，不吞） |
 * | 7 | 桶里只有一条 | `flushAt` = 自己 + 60 秒；长度 1 就是「不合并」的信号 |
 * | 8 | 可合并表 | `completed` / `timeout`、`failed` 且 reason 是 `''` / `unknown` |
 * | 9 | 绝不合并 | 可续跑原因（`turn_limit` / `provider_error`）、`cancelled`、`decision` / `blocked`（不在这张表里的都拒）、全部 `routine_run` |
 * | 10 | 窗口里插一条 `turn_limit` | 它不进 `items`，也**不**把 flush 往后推（§6 第 7 条） |
 * | 11 | 乱序输入 / 同一时刻 | `items` 按 `(completedAt, workId)` 升序；入参不被修改 |
 * | 12 | 坏 `completedAt`（NaN） | 抛，不产出「永远不刷」的桶 |
 * | 13 | 源码 | 不 `submit`、不读时钟、不连库、不 import `platform.ts` |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const { BATCH_MAX_MS, BATCH_WINDOW_MS, batchFlushAt, bucketReceipts, isMergeable } = await import(
  '../src/runtime/delivery-batch.js'
);
type BatchCandidate = import('../src/runtime/delivery-batch.js').BatchCandidate;

/** 一个固定的「现在」：用例只往前推它，不读真时钟。 */
const T0 = 1_700_000_000_000;
const S = 1_000;

/** 一条 0 秒后完成的工单回执；`at` 是相对 `T0` 的秒数。 */
const row = (id: string, at: number, overrides: Partial<BatchCandidate> = {}): BatchCandidate => ({
  workId: id,
  kind: 'assignment',
  status: 'completed',
  failureReason: '',
  completedAt: T0 + at * S,
  ...overrides,
});

/** 桶的「形状」：每个桶的 openedAt 偏移（秒）+ 条数 + flushAt 偏移（秒）。 */
const shape = (batches: readonly { openedAt: number; flushAt: number; items: readonly BatchCandidate[] }[]) =>
  batches.map((batch) => ({
    openedAt: (batch.openedAt - T0) / S,
    count: batch.items.length,
    flushAt: (batch.flushAt - T0) / S,
  }));

test('1. 0 与 59：一桶，flush 在 119 秒', () => {
  const batches = bucketReceipts([row('a', 0), row('b', 59)]);
  assert.deepEqual(shape(batches), [{ openedAt: 0, count: 2, flushAt: 119 }]);
  assert.deepEqual(
    batches[0].items.map((item) => item.workId),
    ['a', 'b'],
  );
});

test('2. 只有 0 与 61：两桶（60 秒那一刻已经刷了）', () => {
  const batches = bucketReceipts([row('a', 0), row('b', 61)]);
  assert.deepEqual(shape(batches), [
    { openedAt: 0, count: 1, flushAt: 60 },
    { openedAt: 61, count: 1, flushAt: 121 },
  ]);
});

test('3. 0 / 50 / 100 / 121：硬顶 120 秒说了算', () => {
  const batches = bucketReceipts([row('a', 0), row('b', 50), row('c', 100), row('d', 121)]);
  assert.deepEqual(shape(batches), [
    { openedAt: 0, count: 3, flushAt: 120 },
    { openedAt: 121, count: 1, flushAt: 181 },
  ]);
  // 100 在、121 不在：硬顶之后的第一条另开桶。
  assert.deepEqual(
    batches[0].items.map((item) => item.workId),
    ['a', 'b', 'c'],
  );
});

test('4. 正好落在 flushAt 上：另开桶（`>=` 不是 `>`）', () => {
  assert.deepEqual(shape(bucketReceipts([row('a', 0), row('b', 60)])), [
    { openedAt: 0, count: 1, flushAt: 60 },
    { openedAt: 60, count: 1, flushAt: 120 },
  ]);
});

test('5. 跨过边界但桶被追长：并进同一桶', () => {
  // 0 的桶本来 60 秒刷，59 并进来之后变成 119 秒——于是 60 仍然落在这个桶里。
  assert.deepEqual(shape(bucketReceipts([row('a', 0), row('b', 59), row('c', 60)])), [
    { openedAt: 0, count: 3, flushAt: 120 },
  ]);
});

test('6. 空输入 / 空桶', () => {
  assert.deepEqual(bucketReceipts([]), []);
  assert.throws(() => batchFlushAt([]), /空桶没有 flushAt/);
});

test('7. 桶里只有一条：flushAt 是自己 + 60 秒（长度 1 = 用原 id，不用批形状）', () => {
  const [batch] = bucketReceipts([row('a', 7)]);
  assert.equal(batch.items.length, 1);
  assert.equal(batch.flushAt, T0 + 7 * S + BATCH_WINDOW_MS);
});

test('8. 可合并表：完成的、超时的、说不出原因的失败', () => {
  for (const kind of ['assignment', 'subagent']) {
    assert.equal(isMergeable({ kind, status: 'completed' }), true);
    assert.equal(isMergeable({ kind, status: 'timeout' }), true);
    for (const failureReason of ['', 'unknown'] as const) {
      assert.equal(isMergeable({ kind, status: 'failed', failureReason }), true, `${kind} failed ${failureReason}`);
    }
    // DDL 的默认值就是空串：缺字段与 '' 同一件事。
    assert.equal(isMergeable({ kind, status: 'failed' }), true);
  }
});

test('9. 绝不合并：可续跑的失败 / 取消 / 进展状态 / 全部 routine_run', () => {
  // P0-2（PR #543 评审）：能从 `failed` 回到 `running` 的原因一条都不能进桶。进了桶就会在 Outbox 里留一条
  // `pending` 的 `report:<id>`，用户点重试之后重投会按 `running` 行拼出一条假的「[任务 #<id> 完成]」。
  for (const failureReason of ['turn_limit', 'provider_error'] as const) {
    for (const kind of ['assignment', 'subagent']) {
      assert.equal(isMergeable({ kind, status: 'failed', failureReason }), false, `${kind} failed ${failureReason}`);
      assert.equal(
        bucketReceipts([row('a', 0), row('resumable', 1, { status: 'failed', failureReason })]).flatMap((batch) =>
          batch.items.map((item) => item.workId),
        ).includes('resumable'),
        false,
        `${failureReason} 不进桶`,
      );
    }
  }
  assert.equal(isMergeable({ kind: 'assignment', status: 'cancelled' }), false);
  for (const status of ['queued', 'running', 'skipped', 'decision', 'blocked', 'whatever']) {
    assert.equal(isMergeable({ kind: 'assignment', status }), false, status);
  }
  for (const status of ['completed', 'timeout', 'failed']) {
    assert.equal(isMergeable({ kind: 'routine_run', status, failureReason: '' }), false, `routine_run ${status}`);
  }
});

test('10. 窗口里插一条 turn_limit / 取消 / 定时行：都不进桶，也不把 flush 往后推', () => {
  const batches = bucketReceipts([
    row('a', 0),
    // 若这条被算进窗口，flush 会变成 110 秒，61 就会被错误地并进来。
    row('turn-limit', 50, { status: 'failed', failureReason: 'turn_limit' }),
    row('b', 61),
    row('cancel', 30, { status: 'cancelled' }),
    row('routine', 40, { kind: 'routine_run' }),
  ]);
  assert.deepEqual(shape(batches), [
    { openedAt: 0, count: 1, flushAt: 60 },
    { openedAt: 61, count: 1, flushAt: 121 },
  ]);
  assert.deepEqual(
    batches.flatMap((batch) => batch.items.map((item) => item.workId)),
    ['a', 'b'],
    '不可合并的四条一条都不进 batch.items（§6 第 7 条）',
  );
  // 同理：中间那条 turn_limit 也不能把 0 与 100 拉进同一个窗口（0 的桶 60 秒就该刷）。
  assert.deepEqual(
    shape(
      bucketReceipts([row('a', 0), row('tl', 50, { status: 'failed', failureReason: 'turn_limit' }), row('c', 100)]),
    ),
    [
      { openedAt: 0, count: 1, flushAt: 60 },
      { openedAt: 100, count: 1, flushAt: 160 },
    ],
  );
});

test('11. 乱序输入、同一时刻：按 (completedAt, workId) 升序，且不改入参', () => {
  const input = [row('c', 30), row('b', 10), row('a', 10)];
  const before = input.map((item) => item.workId);
  const batches = bucketReceipts(input);
  assert.deepEqual(
    batches[0].items.map((item) => item.workId),
    ['a', 'b', 'c'],
  );
  assert.deepEqual(
    input.map((item) => item.workId),
    before,
  );
});

test('12. 坏 completedAt（NaN / 缺失）抛错，不产出永远不刷的桶', () => {
  assert.throws(() => batchFlushAt([row('a', 0, { completedAt: Number.NaN })]), /不是有限数/);
  assert.throws(() => bucketReceipts([row('a', 0, { completedAt: Number.POSITIVE_INFINITY })]), /不是有限数/);
});

test('13. 源码：不 submit、不读时钟、不连库、不 import platform.ts', () => {
  // 只扫代码不扫注释：注释里本来就要解释「为什么不能 submit」。
  const code = fs
    .readFileSync(new URL('../src/runtime/delivery-batch.ts', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  for (const banned of ['.submit(', 'Date.now', 'performance.now', 'new Date(', 'node:sqlite', 'platform', 'setTimeout']) {
    assert.equal(code.includes(banned), false, `delivery-batch.ts 不该出现 ${banned}`);
  }
  const imports = [...code.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1]);
  assert.deepEqual(
    imports,
    ['../contracts/work.js', './turn-limit.js'],
    '合同层（可续跑 allowlist）+ 失败原因的**类型**；运行期不碰库、不读钟',
  );
  // 硬顶必须比窗口长，否则窗口形同虚设（桶永远在 60 秒那一刻刷）。
  assert.ok(BATCH_MAX_MS > BATCH_WINDOW_MS);
});
