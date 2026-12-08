/**
 * W-f · store 的纯函数单测（07-spec-web-store §2 / §7）。
 *
 * 这一层不需要 jsdom：`createStore` 是 60 行的手写 store，各片的写入是 `store/reducers.ts` 里的纯函数
 *（`unread` 那片是 D200 加的，写入在 `lib/unread.ts`）。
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

const { actions, store, resetStore, applyRoute, setSubagentRuns, INITIAL_STATE } = await importWeb<{
  actions: Record<string, (recipe: (slice: any) => any) => void>;
  store: { get(): any; set(recipe: (state: any) => any): void };
  resetStore: (initial?: any) => void;
  applyRoute: (route: any) => void;
  setSubagentRuns: (botId: string, runs: any[]) => void;
  INITIAL_STATE: any;
}>('store/state');

const { parseHash, formatHash, pickBotId, EMPTY_ROUTE, SETTINGS_TABS } = await importWeb<{
  parseHash: (hash: string) => { botId: string | null; settingsTab: string | null; workId: string | null };
  formatHash: (route: { botId: string | null; settingsTab: string | null; workId: string | null }) => string;
  pickBotId: (requested: string | null, bots: readonly any[], groups: readonly any[]) => string | null;
  EMPTY_ROUTE: any;
  SETTINGS_TABS: readonly string[];
}>('store/route');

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
  box.set(() => ({ n: 1 }));
  assert.deepEqual(seen, ['a', 'b']);
  box.set(() => ({ n: 2 }));
  assert.deepEqual(seen, ['a', 'b', 'b'], '第一个订阅者已经退订');
});

// ------------------------------------------------------------------ 各片的引用纪律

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

test('INITIAL_STATE 是冻结形状的起点：七片都在，ui 默认什么都不开', () => {
  resetStore();
  const state = store.get();
  // 加一片要改这一行（有意的刹车）：`unread` 是 R-08 / D200 加进来的第七片。
  assert.deepEqual(Object.keys(state).sort(), ['approvals', 'board', 'session', 'subagents', 'threads', 'ui', 'unread']);
  assert.deepEqual(state.unread, { rows: {}, marks: {}, byBotId: {} });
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

test('mergeThreadEntries: 带 slashCommand 的乐观气泡与服务端条目正确去重（含裸 ACP、独立技能与未知指令）', () => {
  const now = Date.now();
  // 1. 显式 /skill: 两端均剥离，正常认领
  const tempSkill = entry({
    id: 'temp-skill',
    text: '帮我改下样式',
    slashCommand: { kind: 'skill', name: 'gemini-frontend-design', raw: '/skill:gemini-frontend-design' },
    ts: now,
    seq: Number.MAX_SAFE_INTEGER,
  });
  const mergedSkill = mergeThreadEntries(
    [tempSkill],
    [
      entry({
        id: 'e10',
        text: '帮我改下样式',
        slashCommand: { kind: 'skill', name: 'gemini-frontend-design', raw: '/skill:gemini-frontend-design' },
        ts: now,
        seq: 10,
      }),
    ],
    now,
  );
  assert.deepEqual(
    mergedSkill.entries.map((item) => item.id),
    ['e10'],
  );
  assert.deepEqual(
    mergedSkill.dropped.map((item) => item.id),
    ['temp-skill'],
  );

  // 2. 裸 `/<agentId>`：乐观气泡未剥离、服务端剥离并附带 slashCommand，依然按还原全文认领
  const tempBareAcp = entry({
    id: 'temp-acp',
    text: '/claude-code 检查 auth',
    ts: now,
    seq: Number.MAX_SAFE_INTEGER,
  });
  const mergedAcp = mergeThreadEntries(
    [tempBareAcp],
    [
      entry({
        id: 'e11',
        text: '检查 auth',
        slashCommand: { kind: 'acp', name: 'claude-code', label: 'Claude Code', raw: '/claude-code' },
        ts: now,
        seq: 11,
      }),
    ],
    now,
  );
  assert.deepEqual(
    mergedAcp.entries.map((item) => item.id),
    ['e11'],
  );

  // 3. 未知技能：乐观气泡剥离、服务端未展开保留原文，也能认领
  const tempUnknown = entry({
    id: 'temp-unknown',
    text: 'foo',
    slashCommand: { kind: 'skill', name: 'not-exists', raw: '/skill:not-exists' },
    ts: now,
    seq: Number.MAX_SAFE_INTEGER,
  });
  const mergedUnknown = mergeThreadEntries(
    [tempUnknown],
    [entry({ id: 'e12', text: '/skill:not-exists foo', ts: now, seq: 12 })],
    now,
  );
  assert.deepEqual(
    mergedUnknown.entries.map((item) => item.id),
    ['e12'],
  );

  // 4. 独立技能 `/skill:a` 与 `/skill:b`（text 均为空串）不误认领
  const tempStandaloneA = entry({
    id: 'temp-sa',
    text: '',
    slashCommand: { kind: 'skill', name: 'a', raw: '/skill:a' },
    ts: now,
    seq: Number.MAX_SAFE_INTEGER,
  });
  const keptStandaloneA = mergeThreadEntries(
    [tempStandaloneA],
    [
      entry({
        id: 'e13',
        text: '',
        slashCommand: { kind: 'skill', name: 'b', raw: '/skill:b' },
        ts: now,
        seq: 13,
      }),
    ],
    now,
  );
  assert.deepEqual(
    keptStandaloneA.entries.map((item) => item.id),
    ['e13', 'temp-sa'],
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

// ------------------------------------------------------------------ hash 路由（PR3）

test('parseHash: 三种形态 + 空 hash；其它一律当没路由（不抛错）', () => {
  assert.deepEqual(parseHash('#/b/bot-a'), { botId: 'bot-a', settingsTab: null, workId: null });
  assert.deepEqual(parseHash('#/b/bot-a/settings/providers'), {
    botId: 'bot-a',
    settingsTab: 'providers',
    workId: null,
  });
  assert.deepEqual(parseHash('#/b/bot-a/work/t-42'), { botId: 'bot-a', settingsTab: null, workId: 't-42' });
  for (const empty of ['', '#', '#/', '#/b', '#/b/', '#/bots/x']) {
    assert.equal(parseHash(empty), EMPTY_ROUTE, `${empty} 应当落到空路由`);
  }
  // 不认识的尾段只丢尾段，Bot 仍然解析出来（以后加新路径时旧链接不会突然失效）。
  assert.deepEqual(parseHash('#/b/bot-a/unknown/x'), { botId: 'bot-a', settingsTab: null, workId: null });
  // 不认识的页签当成没写（不把整条链接判废）；坏转义不能让解析抛错。
  assert.deepEqual(parseHash('#/b/bot-a/settings/nope'), { botId: 'bot-a', settingsTab: null, workId: null });
  assert.equal(parseHash('#/b/%E0%A4%A').botId, '%E0%A4%A');
});

test('formatHash: 与 parseHash 往返一致；没有 Bot 时是空串；id 里有 `/` 也能往返', () => {
  const routes = [
    { botId: 'bot-a', settingsTab: null, workId: null },
    { botId: 'bot-a', settingsTab: 'skills' as const, workId: null },
    { botId: 'bot-a', settingsTab: null, workId: 't/42' },
    { botId: 'böt-a', settingsTab: null, workId: null },
  ];
  for (const route of routes) assert.deepEqual(parseHash(formatHash(route)), route);
  assert.equal(formatHash({ botId: null, settingsTab: null, workId: null }), '');
  // 设置的每个页签都能往返（列表就是 `SettingsModal` 的 TabId）。
  for (const tab of SETTINGS_TABS) {
    assert.equal(parseHash(formatHash({ botId: 'b', settingsTab: tab as any, workId: null })).settingsTab, tab);
  }
});

/** 侧栏 / 默认 Bot 用例里的最小 Bot 夹具：只写排序判据用得到的字段。 */
const botFixture = (id: string, over: Record<string, unknown> = {}): any => ({
  id,
  name: id,
  title: '',
  avatar: {},
  createdAt: 0,
  updatedAt: 0,
  ...over,
});
const groupFixture = (id: string, over: Record<string, unknown> = {}): any => ({
  id,
  name: id,
  createdAt: 0,
  updatedAt: 0,
  ...over,
});

test('pickBotId: hash 里的 id 还在列表里就用它，即使它不置顶也不是侧栏第一项', () => {
  const bots = [
    botFixture('bot-work', { group: 'work', sortOrder: 1 }),
    botFixture('bot-home', { pinned: true, pinnedOrder: 0 }),
  ];
  const groups = [groupFixture('work', { sortOrder: 0 })];
  assert.equal(pickBotId('bot-work', bots, groups), 'bot-work');
  // 隐藏 Bot 的深链接也照用：刷新必须留在那一只，默认项规则只管「没有 id / id 不存在」。
  assert.equal(pickBotId('bot-hidden', [botFixture('bot-hidden', { hidden: true }), ...bots], groups), 'bot-hidden');
});

test('pickBotId: 空 hash / 未知 id 落到置顶区第一个，而不是接口数组第一项', () => {
  // 接口顺序照 `listBots()`：全局按 sortOrder 排，「豆见」在前、「家」置顶却排在后面。
  const bots = [botFixture('bot-dj7z', { group: 'work', sortOrder: 0 }), botFixture('bot-home', { pinned: true, pinnedOrder: 0, sortOrder: 3 })];
  const groups = [groupFixture('work', { sortOrder: 1 })];
  assert.equal(pickBotId(null, bots, groups), 'bot-home', '空 hash 选置顶区第一个');
  assert.equal(pickBotId('bot-gone', bots, groups), 'bot-home', '未知 id 同样退回置顶区第一个');
});

test('pickBotId: 没有置顶时按侧栏顺序（分组顺序 + 组内 sortOrder），不是全局 sortOrder 最小', () => {
  const bots = [
    botFixture('bot-b', { group: 'g-b', sortOrder: 0 }), // 接口数组第一项、sortOrder 全局最小
    botFixture('bot-a', { group: 'g-a', sortOrder: 5 }),
  ];
  const groups = [groupFixture('g-b', { sortOrder: 1 }), groupFixture('g-a', { sortOrder: 0 })];
  assert.equal(pickBotId(null, bots, groups), 'bot-a', 'g-a 排在 g-b 前（分组 sortOrder 0 < 1）');
  // 分组都是空的 → 「全部智能体」第一个（未分组内按 sortOrder / createdAt / id）。
  const ungrouped = [botFixture('bot-x', { sortOrder: 9 }), botFixture('bot-y', { sortOrder: 2 })];
  assert.equal(pickBotId(null, ungrouped, [groupFixture('g-a')]), 'bot-y');
});

test('pickBotId: 置顶 Bot 是 hidden → 跳过，落到后面第一个可见的', () => {
  const groups = [groupFixture('work', { sortOrder: 0 })];
  // 可见置顶排在隐藏置顶之后 → 选中可见的那只置顶。
  assert.equal(
    pickBotId(null, [
      botFixture('bot-home', { pinned: true, pinnedOrder: 0, hidden: true }),
      botFixture('bot-other', { pinned: true, pinnedOrder: 1 }),
    ], groups),
    'bot-other',
  );
  // 唯一的置顶 Bot 被隐藏 → 落到分组里第一个可见 Bot。
  assert.equal(
    pickBotId(null, [
      botFixture('bot-home', { pinned: true, pinnedOrder: 0, hidden: true }),
      botFixture('bot-dj7z', { group: 'work', sortOrder: 0 }),
    ], groups),
    'bot-dj7z',
  );
  // 全部隐藏 / 列表为空 → null（隐藏 Bot 不能当默认项）。
  assert.equal(pickBotId(null, [botFixture('bot-home', { pinned: true, hidden: true })], groups), null);
  assert.equal(pickBotId(null, [], []), null);
});

// ------------------------------------------------------------------ hash → store（刷新后的深链接）

test('applyRoute: 刷新后仍停在 hash 里的 Bot，而不是 bots[0]', () => {
  resetStore();
  actions.session((session: any) => ({ ...session, bots: [{ id: 'bot-a' }, { id: 'bot-b' }] }));
  applyRoute(parseHash('#/b/bot-b'));
  assert.equal(store.get().session.activeBotId, 'bot-b');
  applyRoute(parseHash(''));
  assert.equal(store.get().session.activeBotId, 'bot-a', '空 hash 落到第一个');
  applyRoute(parseHash('#/b/bot-gone'));
  assert.equal(store.get().session.activeBotId, 'bot-a', '未知 bot 退回第一个');
});

test('applyRoute: 设置页签只在 hash 里带 `settings/:tab` 时才是开着的', () => {
  resetStore();
  actions.session((session: any) => ({ ...session, bots: [{ id: 'bot-a' }] }));
  applyRoute(parseHash('#/b/bot-a/settings/mcp'));
  assert.equal(store.get().ui.settingsTab, 'mcp');
  applyRoute(parseHash('#/b/bot-a'));
  assert.equal(store.get().ui.settingsTab, null, '关掉设置 = hash 里没有 settings 段');
});

test('applyRoute: 工作详情优先用已经开着的那一张行（分身/合成行不在看板里），否则从看板反查，都没有就关着', () => {
  resetStore();
  const subagentRow = { id: 'sa-1', title: '分身行', status: 'running' };
  actions.session((session: any) => ({ ...session, bots: [{ id: 'bot-a' }] }));
  // 1) 已经开着的那一份：id 对得上就保留（刷新后的第一帧也走这条）。
  actions.ui((ui: any) => ({ ...ui, work: subagentRow }));
  applyRoute(parseHash('#/b/bot-a/work/sa-1'));
  assert.equal(store.get().ui.work, subagentRow);
  // 2) 看板行反查（刷新后 hash 只带回 id，行在 `/api/tasks` 里）。
  actions.ui((ui: any) => ({ ...ui, work: null }));
  actions.board((board: any) => ({ ...board, tasks: [{ id: 't-9', title: '看板行' }] }));
  applyRoute(parseHash('#/b/bot-a/work/t-9'));
  assert.equal(store.get().ui.work.title, '看板行');
  // 3) 两地都没有：不留在空层上（随后 store → hash 的 effect 会把 work 段摘掉）。
  applyRoute(parseHash('#/b/bot-a/work/ghost'));
  assert.equal(store.get().ui.work, null);
});

test('applyRoute: 空路由不碰工作详情以外的片（不顺手清时间线）', () => {
  resetStore();
  actions.threads((threads: any) => ({ ...threads, entries: [entry()], conversationId: 'conv-1' }));
  const before = store.get().threads;
  applyRoute(parseHash('#/b/bot-a'));
  assert.equal(store.get().threads, before);
  assert.equal(store.get().ui.work, null);
});
