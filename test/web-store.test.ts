/**
 * W-f · store 的纯函数单测（`docs/refactor/07-spec-web-store.md` §2 / §7）。
 *
 * 这一层不需要 jsdom：`createStore` 是 60 行的手写 store，六片的写入是 `store/reducers.ts` 里的纯函数。
 * 规格要求 node 测的就是这些规则 —— 「乱序的 schedule 事件不覆盖新状态」「终态审批不复活」「snapshot 的
 * conversationId 对不上就丢」「乐观气泡被真条目认领 / 超时丢弃」。渲染（`renderUi`）不在这里。
 *
 * 为什么不断言组件：App 的接线是 `useSlice` + 一行 action，点不出浏览器看不出区别；规则抽出来之后
 * 这里能直接把它钉死（见 `test/web-polling.test.ts` 里 task / approval 的同一套做法）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb } from './helpers/web.js';

const { createStore } = await importWeb<{
  createStore: <T>(initial: T) => {
    get(): T;
    set(recipe: (state: T) => T): void;
    subscribe(listener: () => void): () => void;
  };
}>('store/createStore');

const {
  isForConversation,
  mergeThreadEntries,
  normalizeForCompare,
  textsMatch,
  TEMP_ENTRY_TTL_MS,
} = await importWeb<{
  isForConversation: (payload: { conversationId?: string | null } | null | undefined, current: string | null) => boolean;
  mergeThreadEntries: (previous: any[], incoming: any[], now: number) => { entries: any[]; dropped: any[] };
  normalizeForCompare: (s: string) => string;
  textsMatch: (a: string, b: string) => boolean;
  TEMP_ENTRY_TTL_MS: number;
}>('store/reducers');

const { actions, store, resetStore, setSubagentRuns, INITIAL_STATE } = await importWeb<{
  actions: Record<string, (recipe: (slice: any) => any) => void>;
  store: { get(): any; set(recipe: (state: any) => any): void };
  resetStore: (initial?: any) => void;
  setSubagentRuns: (botId: string, runs: any[]) => void;
  INITIAL_STATE: any;
}>('store/state');

const entry = (over: Record<string, unknown> = {}): any => ({
  id: 'e1',
  conversationId: 'conv-1',
  kind: 'text',
  role: 'user',
  text: '你好',
  ts: 1_700_000_000_000,
  seq: 1,
  ...over,
});

// ------------------------------------------------------------------ createStore

test('createStore: set 只换引用，订阅者拿到的是新状态；同一个引用不通知（StrictMode 跑两遍靠它去重）', () => {
  const box = createStore({ n: 0 });
  let notified = 0;
  const off = box.subscribe(() => {
    notified += 1;
  });
  box.set((state) => ({ n: state.n + 1 }));
  assert.equal(box.get().n, 1);
  assert.equal(notified, 1);
  box.set((state) => state);
  assert.equal(notified, 1, 'recipe 返回同一个引用 = 没有变化，不通知');
  off();
  box.set((state) => ({ n: state.n + 1 }));
  assert.equal(notified, 1, '退订之后不再收到');
  assert.equal(box.get().n, 2);
});

test('createStore: 通知过程中退订（组件卸载）不打乱这一轮', () => {
  const box = createStore({ n: 0 });
  const seen: string[] = [];
  const offFirst = box.subscribe(() => {
    seen.push('a');
    offFirst();
  });
  box.subscribe(() => seen.push('b'));
  box.set((state) => ({ n: 1 }));
  assert.deepEqual(seen, ['a', 'b']);
  box.set((state) => ({ n: 2 }));
  assert.deepEqual(seen, ['a', 'b', 'b'], '第一个订阅者已经退订');
});

// ------------------------------------------------------------------ 六片的引用纪律

test('actions: 只换这一片，其它片保持原引用（订阅者靠引用决定要不要重渲染）', () => {
  resetStore();
  const before = store.get();
  actions.board((board: any) => ({ ...board, tasks: [entry({ id: 't1' })] }));
  const after = store.get();
  assert.equal(after.session, before.session, 'session 片没有被换引用');
  assert.equal(after.threads, before.threads);
  assert.equal(after.approvals, before.approvals);
  assert.notEqual(after.board, before.board);
  assert.equal(after.board.tasks.length, 1);
});

test('actions: recipe 返回同一片 = 什么都不换（写一行没变化的看板不会触发整棵树重渲染）', () => {
  resetStore();
  const before = store.get();
  actions.board((board: any) => board);
  assert.equal(store.get(), before);
});

test('setSubagentRuns: 按 Bot 分桶，切 Bot 不会把上一个 Bot 的分身算到这一个头上', () => {
  resetStore();
  const runs = [{ id: 'sa1', botId: 'bot-a', status: 'running' }];
  setSubagentRuns('bot-a', runs);
  assert.deepEqual(store.get().subagents.runsByBotId['bot-a'], runs);
  assert.equal(store.get().subagents.runsByBotId['bot-b'], undefined);
  const before = store.get().subagents;
  setSubagentRuns('bot-a', runs);
  assert.equal(store.get().subagents, before, '同一个数组再写一次不换引用（轮询器每次都给新数组，这里只挡同引用）');
});

test('INITIAL_STATE 是冻结形状的起点：六片都在，ui 默认什么都不开', () => {
  resetStore();
  const state = store.get();
  assert.deepEqual(Object.keys(state).sort(), ['approvals', 'board', 'session', 'subagents', 'threads', 'ui']);
  assert.equal(state.ui.settingsTab, null);
  assert.equal(state.ui.work, null);
  assert.deepEqual(state.board.tasks, []);
  assert.equal(INITIAL_STATE.session.activeBotId, null);
});

// ------------------------------------------------------------------ 时间线（entries 事件）

test('mergeThreadEntries: 按 id 合并（不按到达顺序覆盖整表），仍是按 seq 排', () => {
  const previous = [entry({ id: 'e1', seq: 1 }), entry({ id: 'e2', seq: 2 })];
  const merged = mergeThreadEntries(previous, [entry({ id: 'e3', seq: 3 })], Date.now());
  assert.deepEqual(
    merged.entries.map((item) => `${item.id}:${item.seq}`),
    ['e1:1', 'e2:2', 'e3:3'],
  );
  assert.deepEqual(merged.dropped, []);
});

test('mergeThreadEntries: 服务端认领了那条用户消息 → 丢掉对应的临时气泡，并把它交给调用方撤销', () => {
  const now = Date.now();
  const temp = entry({ id: 'temp-1', text: '你好', ts: now, seq: Number.MAX_SAFE_INTEGER });
  const merged = mergeThreadEntries([temp], [entry({ id: 'e9', text: '你好  ', ts: now, seq: 9 })], now);
  assert.deepEqual(
    merged.entries.map((item) => item.id),
    ['e9'],
  );
  assert.deepEqual(
    merged.dropped.map((item) => item.id),
    ['temp-1'],
  );
});

test('mergeThreadEntries: 没被认领的临时气泡留在列表尾；超时（30s 还没人认领）才丢', () => {
  const now = Date.now();
  const fresh = entry({ id: 'temp-fresh', text: '还没回', ts: now, seq: Number.MAX_SAFE_INTEGER });
  const kept = mergeThreadEntries([fresh], [entry({ id: 'e9', seq: 9 })], now);
  assert.deepEqual(
    kept.entries.map((item) => item.id),
    ['e9', 'temp-fresh'],
  );
  const stale = entry({ id: 'temp-old', text: '幽灵', ts: now - TEMP_ENTRY_TTL_MS - 1, seq: Number.MAX_SAFE_INTEGER });
  const dropped = mergeThreadEntries([stale], [], now);
  assert.deepEqual(
    dropped.entries.map((item) => item.id),
    [],
  );
  assert.deepEqual(
    dropped.dropped.map((item) => item.id),
    ['temp-old'],
  );
});

test('isForConversation: 对不上当前会话 / 没有当前会话 → 一律丢（切 Bot 过渡期的旧连接事件）', () => {
  assert.equal(isForConversation({ conversationId: 'conv-1' }, 'conv-1'), true);
  assert.equal(isForConversation({ conversationId: 'conv-2' }, 'conv-1'), false);
  assert.equal(isForConversation({ conversationId: 'conv-1' }, null), false);
  assert.equal(isForConversation(null, 'conv-1'), false);
});

test('normalizeForCompare / textsMatch: \\r\\n 与多余空白不算差别，前缀宽松匹配', () => {
  assert.equal(normalizeForCompare('a\r\nb  c\n'), 'a b c');
  assert.equal(textsMatch('你好\r\n世界', '你好 世界'), true);
  assert.equal(textsMatch('你好', '你好，我是 Bot'), true, '服务端保留了尾巴行也算同一条');
  assert.equal(textsMatch('你好', '再见'), false);
});
