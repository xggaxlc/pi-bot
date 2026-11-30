/**
 * `createToolCallArgsCache` 的边界回归（#567 P2）。
 *
 * 背景：实时视图靠这份缓存给运行中的工具补 `arguments`（`live-view.ts` 的 `toolCallArgs`）。原实现只有
 * 「会话数 × 条数」两道闸，且会话是 FIFO、`get` 不刷新顺序：
 * - 一条 2MB 的 `write` 入参能进缓存，几百条就把进程内存吃满（没有字节预算）；
 * - 热会话被更晚的冷会话挤掉（不是 LRU）；
 * - 单条超大参数会把整份缓存冲空。
 *
 * 负对照：这三个用例在修复前是红的——`createToolCallArgsCache` 只接受两个参数，`options.maxBytes` /
 * `maxEntryBytes` 被忽略，`stats()` 不存在；「热会话不被淘汰」也会因为 FIFO 淘汰掉 a 而红。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { createToolCallArgsCache } from '../src/runtime/live-view-entry-helpers.js';

/** 用参数里的 `n` 当字节数，测试不依赖真实 JSON 长度。 */
const measure = (args: Record<string, unknown>): number => Number(args.n ?? 0);

test('缓存 LRU：get 命中刷新顺序，热会话不被后到的冷会话淘汰', () => {
  const cache = createToolCallArgsCache(2, 10, { measure });

  cache.remember('a', [{ callId: '1', args: { n: 10 } }]);
  cache.remember('b', [{ callId: '1', args: { n: 10 } }]);
  // 命中一次 a：它变成「最近使用」，淘汰顺序应变成 b → a。
  assert.deepEqual(cache.get('a', '1'), { n: 10 });

  cache.remember('c', [{ callId: '1', args: { n: 10 } }]); // 会话数 3 > 2 → 淘汰最久未用的 b
  assert.deepEqual(cache.get('a', '1'), { n: 10 }, '热会话 a 不能被淘汰');
  assert.equal(cache.get('b', '1'), undefined, '最久未用的会话先淘汰');
  assert.deepEqual(cache.get('c', '1'), { n: 10 });
  assert.equal(cache.stats().conversations, 2);
});

test('缓存字节预算：超预算按最旧淘汰，`stats().bytes` 不越界', () => {
  const cache = createToolCallArgsCache(100, 100, { maxBytes: 300, measure });

  cache.remember('c1', [
    { callId: '1', args: { n: 100 } },
    { callId: '2', args: { n: 100 } },
  ]);
  cache.remember('c2', [{ callId: '1', args: { n: 100 } }]);
  assert.equal(cache.stats().bytes, 300, '刚好到预算时不淘汰');

  cache.remember('c2', [{ callId: '2', args: { n: 100 } }]); // 400 > 300 → 淘汰最旧的 c1/1
  assert.equal(cache.stats().bytes, 300);
  assert.equal(cache.get('c1', '1'), undefined, '超预算时淘汰最旧的一条');
  assert.deepEqual(cache.get('c1', '2'), { n: 100 }, '次旧的还在');
  assert.deepEqual(cache.get('c2', '2'), { n: 100 }, '刚写入的一定在');
});

test('单条超大参数不进缓存，也不把整份缓存冲掉（明确降级）', () => {
  const cache = createToolCallArgsCache(10, 10, { maxBytes: 1000, maxEntryBytes: 400, measure });

  cache.remember('c1', [{ callId: 'small', args: { n: 100 } }]);
  cache.remember('c1', [{ callId: 'huge', args: { n: 5000 } }]);

  assert.equal(cache.get('c1', 'huge'), undefined, '超过单条上限的入参不缓存');
  assert.deepEqual(cache.get('c1', 'small'), { n: 100 }, '小入参不受牵连');
  assert.ok(cache.stats().bytes <= 1000, '预算不被突破');
  assert.equal(cache.stats().skipped, 1, '跳过次数可观测（用于诊断「参数过大未缓存」）');

  // 同 id 之前缓过小值、后来来了超大值：旧值一并清掉，避免两条路给出不同答案。
  cache.remember('c1', [{ callId: 'small', args: { n: 5000 } }]);
  assert.equal(cache.get('c1', 'small'), undefined);
  assert.equal(cache.stats().calls, 0);
});

test('会话内条数上限按 LRU 淘汰，重复 remember 不重复计量', () => {
  const cache = createToolCallArgsCache(10, 2, { measure });

  cache.remember('c', [
    { callId: '1', args: { n: 10 } },
    { callId: '2', args: { n: 10 } },
  ]);
  cache.get('c', '1'); // 刷新 1，淘汰时应先丢 2
  cache.remember('c', [{ callId: '3', args: { n: 10 } }]);

  assert.deepEqual(cache.get('c', '1'), { n: 10 });
  assert.equal(cache.get('c', '2'), undefined, '会话内上限淘汰最久未用的条目');
  assert.deepEqual(cache.get('c', '3'), { n: 10 });
  assert.equal(cache.stats().bytes, 20, '重复写入同 id 只算一次');

  // 同 id 重写（新对象）：旧占用先扣掉，不会凭空翻倍。
  cache.remember('c', [{ callId: '3', args: { n: 10 } }]);
  assert.equal(cache.stats().bytes, 20);
});

test('默认计量走 JSON 序列化长度，无法序列化的参数不进缓存', () => {
  const cache = createToolCallArgsCache();
  const args = { command: 'echo hi' };
  cache.remember('c', [{ callId: '1', args }]);
  assert.equal(cache.stats().bytes, JSON.stringify(args).length);
  assert.deepEqual(cache.get('c', '1'), args);

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  cache.remember('c', [{ callId: '2', args: circular }]);
  assert.equal(cache.get('c', '2'), undefined, '循环引用无法计量 → 不缓存');
  assert.ok(cache.stats().skipped >= 1);
});
