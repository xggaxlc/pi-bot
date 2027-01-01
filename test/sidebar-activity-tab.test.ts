import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';

import {
  h,
  importWeb,
  installSsrDialogPortal,
  readWebSource,
  renderUi,
  webRoot,
} from './helpers/web.js';
import { installMinimalDom } from './helpers/web-render.js';

installSsrDialogPortal();

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const {
  RECENT_ACTIVITY_MAX,
  RECENT_ACTIVITY_MIN_FALLBACK,
  RECENT_ACTIVITY_WINDOW_MS,
  SIDEBAR_RECENT_VISITS_STORAGE_KEY,
  SIDEBAR_VIEW_STORAGE_KEY,
  buildActivityView,
  findNextAttentionBot,
  formatRelativeActivityTime,
  pruneRecentVisits,
  readRecentVisits,
  readSidebarViewMode,
  recordRecentVisit,
  writeSidebarViewMode,
} = await importWeb<any>('features/sidebar/sidebarActivity');
const { nextRelativeActivityTickMs } = await importWeb<any>('lib/liveClock');
const { Sidebar } = await importWeb<{ Sidebar: any }>('features/sidebar/Sidebar');
const { SidebarBotRow } = await importWeb<{ SidebarBotRow: any }>('features/sidebar/SidebarBotRow');
const { SidebarCollapsedRail } = await importWeb<{ SidebarCollapsedRail: any }>('features/sidebar/SidebarCollapsedRail');
const { RelativeActivityTime } = await importWeb<{ RelativeActivityTime: any }>('features/sidebar/RelativeActivityTime');
const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');
const { CommandPalette } = await importWeb<{ CommandPalette: any }>('shell/CommandPalette');
const { markManyRead } = await importWeb<any>('lib/unread');
const { parseActivityRows } = await importWeb<any>('lib/unreadFeed');
const i18n = await importWeb<{
  setLocalePreference: (pref: string) => string;
  resetLocaleStateForTests: () => void;
}>('lib/i18n');

const noop = () => {};
const noopAsync = async () => {};

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

const GROUPS = [
  { id: 'g-work', name: '工作', createdAt: 1, updatedAt: 1 },
  { id: 'g-ops', name: '平台维护', createdAt: 2, updatedAt: 2 },
];

const makeBot = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  group: null,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

const baseSidebarProps = (over: Record<string, unknown> = {}) => ({
  bots: [],
  groups: GROUPS,
  activeBotId: null,
  runningBotIds: new Set<string>(),
  unreadByBot: {},
  unreadRows: {},
  approvals: [],
  schedules: [],
  onSelectBot: noop,
  onOpenSettings: noop,
  onCreateBot: noop,
  onCreateGroup: noop,
  onMoveBot: noopAsync,
  onEditBot: noop,
  onCloneBot: noop,
  onDeleteBot: noopAsync,
  onToggleBotPin: noopAsync,
  onToggleBotLocked: noopAsync,
  onToggleGroupPin: noopAsync,
  ...over,
});

const NOW = 1_800_000_000_000;

test('buildActivityView: 三区互斥、优先级排序与隐藏 Bot 过滤', () => {
  const bots = [
    makeBot('bot-hidden', 'Hidden', { hidden: true }),
    makeBot('bot-unread-old', 'Unread Old', { group: 'g-work' }),
    makeBot('bot-unread-new', 'Unread New', { group: 'g-ops' }),
    makeBot('bot-waiting', 'Waiting Bot', { group: 'g-work' }),
    makeBot('bot-approval', 'Approval Bot', { group: 'g-work' }),
    makeBot('bot-running', 'Running Bot', { group: 'g-ops' }),
    makeBot('bot-recent', 'Recent Bot', { group: 'g-work' }),
  ];

  const view = buildActivityView({
    bots,
    groups: GROUPS,
    activeBotId: null,
    isLiveRunning: false,
    runningBotIds: new Set(['bot-running', 'bot-unread-new']),
    botStatuses: { 'bot-waiting': 'waiting', 'bot-hidden': 'waiting' },
    unreadByBot: { 'bot-unread-old': 1, 'bot-unread-new': 3, 'bot-hidden': 5 },
    unreadRows: {
      'bot-unread-old': { botId: 'bot-unread-old', conversationId: 'c1', latestSeq: 1, recentSeqs: [1], latestAt: NOW - 300_000 },
      'bot-unread-new': { botId: 'bot-unread-new', conversationId: 'c2', latestSeq: 2, recentSeqs: [2], latestAt: NOW - 60_000 },
      'bot-recent': { botId: 'bot-recent', conversationId: 'c3', latestSeq: 1, recentSeqs: [1], latestAt: NOW - 120_000 },
    },
    pendingApprovalsByBotId: new Map([['bot-approval', 1]]),
    recentVisits: {},
    stickyAttentionBotId: null,
    nowMs: NOW,
  });

  assert.deepEqual(
    view.attention.map((i: any) => i.bot.id),
    ['bot-approval', 'bot-waiting', 'bot-unread-new', 'bot-unread-old'],
  );
  assert.deepEqual(
    view.running.map((i: any) => i.bot.id),
    ['bot-running'],
  );
  assert.deepEqual(
    view.recent.map((i: any) => i.bot.id),
    ['bot-recent'],
  );
  assert.equal(view.attention[0].groupName, '工作');
  assert.equal(view.attention[2].groupName, '平台维护');
  assert.equal(view.attentionCount, 4);
  assert.equal(view.runningCount, 1);
  assert.deepEqual(view.unreadBotIds, ['bot-unread-new', 'bot-unread-old']);
  assert.equal(view.nextAttentionBot?.id, 'bot-approval');
});

test('buildActivityView: 活跃 Bot 未看底时保留真实未读并被「全部已读」一并清除，不再复活', () => {
  const bots = [
    makeBot('b-active', 'Active Unread'),
    makeBot('b-other', 'Other Unread'),
  ];
  const view = buildActivityView({
    bots,
    groups: [],
    activeBotId: 'b-active',
    isLiveRunning: false,
    runningBotIds: new Set(),
    botStatuses: {},
    unreadByBot: { 'b-active': 15, 'b-other': 2 },
    unreadRows: {
      'b-active': { botId: 'b-active', conversationId: 'c1', latestSeq: 20, recentSeqs: [20], latestAt: NOW - 10_000 },
      'b-other': { botId: 'b-other', conversationId: 'c2', latestSeq: 5, recentSeqs: [5], latestAt: NOW - 20_000 },
    },
    pendingApprovalsByBotId: new Map(),
    recentVisits: {},
    stickyAttentionBotId: null,
    nowMs: NOW,
  });

  assert.deepEqual(view.attention.map((i: any) => i.bot.id), ['b-active', 'b-other']);
  assert.equal(view.attention[0].unread, 15);
  assert.equal(view.attention[0].hasRealAttention, true);
  assert.equal(view.attention[0].stickyRead, false);
  assert.equal(view.attentionCount, 2);
  assert.deepEqual(view.unreadBotIds, ['b-active', 'b-other']);
  assert.equal(view.nextAttentionBot?.id, 'b-other');

  const cleared = markManyRead(
    {
      rows: {
        'b-active': { botId: 'b-active', conversationId: 'c1', latestSeq: 20, recentSeqs: [20], latestAt: NOW - 10_000 },
        'b-other': { botId: 'b-other', conversationId: 'c2', latestSeq: 5, recentSeqs: [5], latestAt: NOW - 20_000 },
      },
      marks: { 'b-active': 5, 'b-other': 3 },
      byBotId: { 'b-active': 15, 'b-other': 2 },
    },
    view.unreadBotIds,
    'b-active',
    false,
  );
  assert.equal(cleared.marks['b-active'], 20);
  assert.equal(cleared.byBotId['b-active'], 0);
  assert.equal(cleared.marks['b-other'], 5);
  assert.equal(cleared.byBotId['b-other'], 0);
});

test('buildActivityView: 点开待处理 Bot 进入 stickyRead 原位不动；重新运行则流转至运行中；切走落最近活跃首位', () => {
  const bots = [
    makeBot('b1', 'One', { group: 'g-work' }),
    makeBot('b2', 'Two', { group: 'g-work' }),
    makeBot('b3', 'Three', { group: 'g-work' }),
  ];
  const unreadRows = {
    b1: { botId: 'b1', conversationId: 'c1', latestSeq: 10, recentSeqs: [10], latestAt: NOW - 60_000 },
    b2: { botId: 'b2', conversationId: 'c2', latestSeq: 20, recentSeqs: [20], latestAt: NOW - 120_000 },
    b3: { botId: 'b3', conversationId: 'c3', latestSeq: 30, recentSeqs: [30], latestAt: NOW - 180_000 },
  };

  const stickyView = buildActivityView({
    bots,
    groups: GROUPS,
    activeBotId: 'b2',
    isLiveRunning: false,
    runningBotIds: new Set(),
    botStatuses: {},
    unreadByBot: { b1: 1, b2: 0, b3: 1 },
    unreadRows,
    pendingApprovalsByBotId: new Map(),
    recentVisits: { b2: NOW },
    stickyAttentionBotId: 'b2',
    nowMs: NOW,
  });

  assert.deepEqual(stickyView.attention.map((i: any) => i.bot.id), ['b1', 'b2', 'b3']);
  assert.equal(stickyView.attention[1].stickyRead, true);
  assert.equal(stickyView.attentionCount, 2);
  assert.equal(stickyView.nextAttentionBot?.id, 'b1');

  // b2 重新开始运行：解除 stickyRead，自然流转到「运行中」并计入 runningCount
  const runningView = buildActivityView({
    bots,
    groups: GROUPS,
    activeBotId: 'b2',
    isLiveRunning: true,
    runningBotIds: new Set(),
    botStatuses: {},
    unreadByBot: { b1: 1, b2: 0, b3: 1 },
    unreadRows,
    pendingApprovalsByBotId: new Map(),
    recentVisits: { b2: NOW },
    stickyAttentionBotId: 'b2',
    nowMs: NOW,
  });
  assert.deepEqual(runningView.attention.map((i: any) => i.bot.id), ['b1', 'b3']);
  assert.deepEqual(runningView.running.map((i: any) => i.bot.id), ['b2']);
  assert.equal(runningView.runningCount, 1);

  // 切到 b1：b2 落到「最近活跃」第 1 位
  const afterSwitch = buildActivityView({
    bots,
    groups: GROUPS,
    activeBotId: 'b1',
    isLiveRunning: false,
    runningBotIds: new Set(),
    botStatuses: {},
    unreadByBot: { b1: 0, b2: 0, b3: 1 },
    unreadRows,
    pendingApprovalsByBotId: new Map(),
    recentVisits: { b1: NOW + 5000, b2: NOW },
    stickyAttentionBotId: 'b1',
    nowMs: NOW + 5000,
  });

  assert.deepEqual(afterSwitch.attention.map((i: any) => i.bot.id), ['b1', 'b3']);
  assert.deepEqual(afterSwitch.recent.map((i: any) => i.bot.id), ['b2']);
});

test('findNextAttentionBot: 轻量查找跳过活跃/隐藏 Bot 并与待处理优先级一致', () => {
  const bots = [
    makeBot('hidden', 'Hidden', { hidden: true }),
    makeBot('active-approval', 'Active Approval'),
    makeBot('unread-old', 'Unread Old'),
    makeBot('unread-new', 'Unread New'),
    makeBot('waiting', 'Waiting'),
  ];
  const found = findNextAttentionBot({
    bots,
    activeBotId: 'active-approval',
    botStatuses: { waiting: 'waiting' },
    unreadByBot: { hidden: 9, 'unread-old': 1, 'unread-new': 2 },
    unreadRows: {
      'unread-old': { botId: 'unread-old', conversationId: 'c1', latestSeq: 1, recentSeqs: [1], latestAt: NOW - 5000 },
      'unread-new': { botId: 'unread-new', conversationId: 'c2', latestSeq: 2, recentSeqs: [2], latestAt: NOW - 1000 },
    },
    pendingApprovalsByBotId: new Map([['hidden', 2], ['active-approval', 1]]),
  });
  assert.equal(found?.id, 'waiting');

  const foundUnread = findNextAttentionBot({
    bots,
    activeBotId: 'waiting',
    botStatuses: { waiting: 'waiting' },
    unreadByBot: { 'unread-old': 1, 'unread-new': 2 },
    unreadRows: {
      'unread-old': { botId: 'unread-old', conversationId: 'c1', latestSeq: 1, recentSeqs: [1], latestAt: NOW - 5000 },
      'unread-new': { botId: 'unread-new', conversationId: 'c2', latestSeq: 2, recentSeqs: [2], latestAt: NOW - 1000 },
    },
    pendingApprovalsByBotId: new Map(),
  });
  assert.equal(foundUnread?.id, 'unread-new');
});

test('buildActivityView: 24h 窗口 + 上限 10 + 兜底补足 5 + 活跃空闲 Bot 不蒸发', () => {
  const bots = Array.from({ length: 15 }, (_, idx) => makeBot(`b${idx}`, `Bot ${idx}`));
  const unreadRows: Record<string, any> = {};
  for (let i = 0; i < 12; i += 1) {
    unreadRows[`b${i}`] = {
      botId: `b${i}`,
      conversationId: `c${i}`,
      latestSeq: 1,
      recentSeqs: [1],
      latestAt: NOW - (i + 1) * 60_000,
    };
  }
  const capped = buildActivityView({
    bots,
    groups: [],
    activeBotId: null,
    isLiveRunning: false,
    runningBotIds: new Set(),
    botStatuses: {},
    unreadByBot: {},
    unreadRows,
    pendingApprovalsByBotId: new Map(),
    recentVisits: {},
    stickyAttentionBotId: null,
    nowMs: NOW,
  });
  assert.equal(capped.recent.length, RECENT_ACTIVITY_MAX);
  assert.equal(capped.recent[0].bot.id, 'b0');

  const oldRows: Record<string, any> = {};
  for (let i = 0; i < 8; i += 1) {
    oldRows[`b${i}`] = {
      botId: `b${i}`,
      conversationId: `c${i}`,
      latestSeq: 1,
      recentSeqs: [1],
      latestAt: NOW - RECENT_ACTIVITY_WINDOW_MS - (i + 1) * 3_600_000,
    };
  }
  const fallback = buildActivityView({
    bots,
    groups: [],
    activeBotId: 'b14',
    isLiveRunning: false,
    runningBotIds: new Set(),
    botStatuses: {},
    unreadByBot: {},
    unreadRows: oldRows,
    pendingApprovalsByBotId: new Map(),
    recentVisits: {},
    stickyAttentionBotId: null,
    nowMs: NOW,
  });
  assert.equal(fallback.recent[0].bot.id, 'b14');
  assert.equal(fallback.recent.length, RECENT_ACTIVITY_MIN_FALLBACK + 1);
});

test('markManyRead 与 parseActivityRows(latestAt)', () => {
  const initial = {
    rows: {
      a: { botId: 'a', conversationId: '1', latestSeq: 10, recentSeqs: [10, 8], latestAt: NOW - 1000 },
      b: { botId: 'b', conversationId: '2', latestSeq: 5, recentSeqs: [5], latestAt: NOW - 2000 },
    },
    marks: { a: 7, b: 5 },
    byBotId: { a: 2, b: 0 },
  };
  const same = markManyRead(initial, ['b'], null, false);
  assert.equal(same, initial);

  const updated = markManyRead(initial, ['a', 'b'], null, false);
  assert.equal(updated.marks.a, 10);
  assert.equal(updated.byBotId.a, 0);
  assert.equal(updated.marks.b, 5);

  const parsed = parseActivityRows({
    bots: [
      { botId: 'a', conversationId: '1', latestSeq: 3, recentSeqs: [3], latestAt: NOW },
      { botId: 'bad', conversationId: '2', latestSeq: 3, recentSeqs: [3], latestAt: 'nope' },
    ],
  });
  assert.deepEqual(parsed?.map((r: any) => r.botId), ['a']);
});

test('storage helpers: 多标签页合并防覆盖与裁剪', () => {
  const storage = memoryStorage();
  assert.equal(readSidebarViewMode(storage), 'all');
  writeSidebarViewMode('activity', storage);
  assert.equal(storage.getItem(SIDEBAR_VIEW_STORAGE_KEY), 'activity');
  assert.equal(readSidebarViewMode(storage), 'activity');

  let visits = readRecentVisits(storage);
  visits = recordRecentVisit('b1', 1000, visits, storage);
  // 模拟另一标签页用旧内存态 `{}` 写入 b2，不应抹掉 b1
  const otherTabVisits = recordRecentVisit('b2', 2000, {}, storage);
  assert.deepEqual(otherTabVisits, { b1: 1000, b2: 2000 });
  visits = recordRecentVisit('b1', 500, otherTabVisits, storage);
  assert.equal(visits.b1, 1000);
  assert.deepEqual(JSON.parse(storage.getItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY)!), { b1: 1000, b2: 2000 });

  visits = pruneRecentVisits(['b2'], visits, storage);
  assert.deepEqual(visits, { b2: 2000 });
});

test('pruneRecentVisits: 多标签页裁剪先合并共享存储，不覆盖其他页更新且无变化不写盘', () => {
  const rawStorage = memoryStorage();
  let setItemCalls = 0;
  const storage: Storage = {
    get length() {
      return rawStorage.length;
    },
    clear() {
      rawStorage.clear();
    },
    getItem(key: string) {
      return rawStorage.getItem(key);
    },
    key(index: number) {
      return rawStorage.key(index);
    },
    removeItem(key: string) {
      rawStorage.removeItem(key);
    },
    setItem(key: string, value: string) {
      setItemCalls += 1;
      rawStorage.setItem(key, value);
    },
  };

  // 场景 A（#1241）：A 页缓存旧快照 { keep: 900, gone: 1000 }，B 页已写入 { keep: 2000, new: 3000 }
  rawStorage.setItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY, JSON.stringify({ keep: 2000, new: 3000 }));
  setItemCalls = 0;
  const synced = pruneRecentVisits(['keep', 'new'], { keep: 900, gone: 1000 }, storage);
  assert.deepEqual(synced, { keep: 2000, new: 3000 });
  assert.deepEqual(JSON.parse(rawStorage.getItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY)!), { keep: 2000, new: 3000 });
  assert.equal(setItemCalls, 0, '存储已与合并过滤结果一致时不应无谓写入');

  // 场景 B：共享存储里仍保留 gone，A 页删除 gone 后应合并 B 页较新时间戳并写回
  rawStorage.setItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY, JSON.stringify({ keep: 2000, gone: 1000, new: 3000 }));
  setItemCalls = 0;
  const pruned = pruneRecentVisits(['keep', 'new'], { keep: 900, gone: 1000 }, storage);
  assert.deepEqual(pruned, { keep: 2000, new: 3000 });
  assert.deepEqual(JSON.parse(rawStorage.getItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY)!), { keep: 2000, new: 3000 });
  assert.equal(setItemCalls, 1);

  // 场景 C：内存与存储完全一致时返回原引用且不写盘
  setItemCalls = 0;
  const unchanged = pruneRecentVisits(['keep', 'new'], pruned, storage);
  assert.equal(unchanged, pruned);
  assert.equal(setItemCalls, 0);

  // 场景 D：内存中有比存储更新的时间戳（即使未删 Bot）也要落盘
  const newerPrev = { keep: 2500, new: 3000 };
  setItemCalls = 0;
  const flushed = pruneRecentVisits(['keep', 'new'], newerPrev, storage);
  assert.equal(flushed, newerPrev);
  assert.deepEqual(JSON.parse(rawStorage.getItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY)!), { keep: 2500, new: 3000 });
  assert.equal(setItemCalls, 1);

  // 场景 E：内存快照为空时仍能清理共享存储里的已删 Bot
  rawStorage.setItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY, JSON.stringify({ gone: 1000, keep: 2000 }));
  setItemCalls = 0;
  const prunedFromEmpty = pruneRecentVisits(['keep'], {}, storage);
  assert.deepEqual(prunedFromEmpty, { keep: 2000 });
  assert.deepEqual(JSON.parse(rawStorage.getItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY)!), { keep: 2000 });
  assert.equal(setItemCalls, 1);
});

test('pruneRecentVisits: 兼容脏数据、截断到存储上限且按 validBotIds(Set) 过滤', () => {
  const storage = memoryStorage();

  // 脏 JSON 回退为空存储后仍写入合法的 prev 时间戳
  storage.setItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY, '{not-json');
  const fromCorrupt = pruneRecentVisits(new Set(['a']), { a: 1500.8 }, storage);
  assert.deepEqual(fromCorrupt, { a: 1500 });
  assert.deepEqual(JSON.parse(storage.getItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY)!), { a: 1500 });

  // 非正数 / NaN / Infinity / 字符串等脏值被清洗，prev 中非正或 NaN 项不污染结果
  storage.setItem(
    SIDEBAR_RECENT_VISITS_STORAGE_KEY,
    JSON.stringify({ a: 'oops', b: -10, c: null, d: 0, ok: 1234.9, gone: 9999 }),
  );
  const cleaned = pruneRecentVisits(
    new Set(['a', 'b', 'c', 'd', 'ok', 'nan', 'inf', 'neg']),
    { a: 500, nan: Number.NaN, inf: Number.POSITIVE_INFINITY, neg: -5 },
    storage,
  );
  assert.deepEqual(cleaned, { ok: 1234, a: 500 });
  assert.deepEqual(JSON.parse(storage.getItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY)!), { ok: 1234, a: 500 });

  // 合并存储与旧快照后超上限（80）只保留最新 80 条：其他页新增的 extraNew 不被挤掉，已删 gone 不复活
  const storedEntries: Record<string, number> = {};
  for (let i = 0; i < 80; i += 1) storedEntries[`k${i}`] = 10_000 + (80 - i) * 100;
  storage.setItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY, JSON.stringify(storedEntries));
  const capped = pruneRecentVisits(
    Object.keys(storedEntries).concat(['extraNew']),
    { k0: 500, k79: 15_000, extraNew: 20_000, gone: 99_000 },
    storage,
  );
  assert.equal(Object.keys(capped).length, 80);
  assert.equal(capped.extraNew, 20_000);
  assert.equal(capped.k0, 18_000, '存储里较大的时间戳不被旧快照覆盖');
  assert.equal(capped.k79, 15_000, '旧快照里较大的时间戳被采纳');
  assert.equal(capped.gone, undefined, '不在 validBotIds 里的 Bot 即使时间戳最新也被裁掉');
  assert.equal(capped.k78, undefined, '合并后最老的 k78(10200) 被上限截断');
  assert.ok(capped.k77 !== undefined && capped.k0 !== undefined);
  assert.deepEqual(JSON.parse(storage.getItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY)!), capped);
});

test('buildActivityView: 24h 窗口随 nowMs 推进移出第 6 个空闲 Bot（不触发不足 5 个补足）', () => {
  const bots = Array.from({ length: 6 }, (_, idx) => makeBot(`b${idx}`, `Bot ${idx}`));
  const unreadRows: Record<string, any> = {};
  for (let i = 0; i < 5; i += 1) {
    unreadRows[`b${i}`] = {
      botId: `b${i}`,
      conversationId: `c${i}`,
      latestSeq: 1,
      recentSeqs: [1],
      latestAt: NOW - (i + 1) * 60_000,
    };
  }
  unreadRows.b5 = {
    botId: 'b5',
    conversationId: 'c5',
    latestSeq: 1,
    recentSeqs: [1],
    latestAt: NOW - (RECENT_ACTIVITY_WINDOW_MS - 60_000),
  };
  const input = {
    bots,
    groups: [],
    activeBotId: 'b0',
    isLiveRunning: false,
    runningBotIds: new Set<string>(),
    botStatuses: {},
    unreadByBot: {},
    unreadRows,
    pendingApprovalsByBotId: new Map<string, number>(),
    recentVisits: {},
    stickyAttentionBotId: null,
  };

  const before = buildActivityView({ ...input, nowMs: NOW });
  assert.equal(before.recent.length, 6);
  assert.ok(before.recent.some((item: any) => item.bot.id === 'b5'));

  const after = buildActivityView({ ...input, nowMs: NOW + 2 * 60_000 });
  assert.equal(after.recent.length, 5);
  assert.equal(after.recent.some((item: any) => item.bot.id === 'b5'), false);
});

test('Sidebar 动态视图与窄轨: 当前 Bot 仍有未读时按真实未读展示，「全部」视图保持清零', async () => {
  i18n.resetLocaleStateForTests();
  i18n.setLocalePreference('zh-Hans');
  try {
    const bots = [makeBot('b-active', 'Active', { group: 'g-work' })];
    const unreadRows = {
      'b-active': { botId: 'b-active', conversationId: 'c1', latestSeq: 15, recentSeqs: [15], latestAt: NOW - 30_000 },
    };
    const decode = (html: string) =>
      html
        .replaceAll('&quot;', '"')
        .replaceAll('&#x27;', "'")
        .replaceAll('&amp;', '&');

    // 动态展开视图：待处理计数为 1，且行本身展示真实未读 15 与「需要你处理」（不是空闲）
    const activityHtml = decode(
      await renderUi(
        h(Sidebar, baseSidebarProps({
          bots,
          activeBotId: 'b-active',
          viewMode: 'activity',
          onChangeViewMode: noop,
          onMarkAllRead: noop,
          unreadByBot: { 'b-active': 15 },
          unreadRows,
        })),
      ),
    );
    assert.ok(activityHtml.includes('data-sidebar-view-badge="attention"'));
    assert.ok(activityHtml.includes('aria-label="动态：1 个智能体待处理"'));
    assert.ok(activityHtml.includes('aria-label="15 条未读"'), activityHtml);
    assert.ok(activityHtml.includes('>15<'), activityHtml);
    assert.ok(activityHtml.includes('data-bot-status="needs-you"'), activityHtml);
    assert.ok(activityHtml.includes('>需要你处理<'), activityHtml);
    assert.equal(activityHtml.includes('data-bot-status="idle"'), false);

    // 全部展开视图：Tab 红标仍计入 1，但行内保持原语义（当前 Bot 显示 0 / 空闲）
    const allHtml = decode(
      await renderUi(
        h(Sidebar, baseSidebarProps({
          bots,
          activeBotId: 'b-active',
          viewMode: 'all',
          onChangeViewMode: noop,
          unreadByBot: { 'b-active': 15 },
          unreadRows,
        })),
      ),
    );
    assert.ok(allHtml.includes('data-sidebar-view-badge="attention"'));
    assert.equal(allHtml.includes('aria-label="15 条未读"'), false);
    assert.ok(allHtml.includes('data-bot-status="idle"'));
    assert.ok(allHtml.includes('>空闲<'));

    // 动态窄轨（经 Sidebar 端到端接线与独立渲染）：展示真实未读 15 与红点
    const collapsedActivityHtml = decode(
      await renderUi(
        h(Sidebar, baseSidebarProps({
          bots,
          activeBotId: 'b-active',
          desktopCollapsed: true,
          viewMode: 'activity',
          onChangeViewMode: noop,
          unreadByBot: { 'b-active': 15 },
          unreadRows,
        })),
      ),
    );
    assert.ok(collapsedActivityHtml.includes('data-collapsed-badge="unread"'), collapsedActivityHtml);
    assert.ok(collapsedActivityHtml.includes('>15<'), collapsedActivityHtml);
    assert.ok(collapsedActivityHtml.includes('aria-label="Active · 15 条未读"'), collapsedActivityHtml);
    assert.ok(collapsedActivityHtml.includes('bg-rose-500'), collapsedActivityHtml);

    // 全部窄轨：当前 Bot 仍清零
    const collapsedAllHtml = decode(
      await renderUi(
        h(SidebarCollapsedRail, {
          bots,
          activeBotId: 'b-active',
          isLiveRunning: false,
          runningBotIds: new Set<string>(),
          botStatuses: {},
          unreadByBot: { 'b-active': 15 },
          onSelectBot: noop,
          viewMode: 'all',
        }),
      ),
    );
    assert.equal(collapsedAllHtml.includes('data-collapsed-badge="unread"'), false);
    assert.equal(collapsedAllHtml.includes('15 条未读'), false);
    assert.equal(collapsedAllHtml.includes('bg-rose-500'), false);
  } finally {
    i18n.resetLocaleStateForTests();
  }
});

test('Sidebar 动态面板: 持续可见时随 liveClock 推进 24h 窗口，隐藏时停止推进并在恢复可见后补刷', async () => {
  i18n.resetLocaleStateForTests();
  i18n.setLocalePreference('zh-Hans');
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realNow = Date.now;
  let fakeNow = new Date(2026, 5, 1, 12, 0, 0).getTime();
  let seq = 0;
  const longTimers = new Map<number, { delay: number; fire: () => void }>();
  const visibilityListeners = new Set<() => void>();

  (globalThis as any).setTimeout = (cb: any, delay?: number, ...rest: any[]) => {
    const ms = Number(delay ?? 0);
    if (ms < 1000) return realSetTimeout(cb, ms, ...rest);
    const id = ++seq;
    longTimers.set(id, {
      delay: ms,
      fire: () => {
        longTimers.delete(id);
        cb(...rest);
      },
    });
    return id;
  };
  (globalThis as any).clearTimeout = (id: any) => {
    const numId = Number(id);
    if (longTimers.delete(numId)) return;
    realClearTimeout(id);
  };
  Date.now = () => fakeNow;

  const restoreDom = installMinimalDom();
  const doc = (globalThis as any).document;
  doc.body.classList = { add() {}, remove() {} };
  doc.visibilityState = 'hidden';
  doc.addEventListener = (type: string, fn: () => void) => {
    if (type === 'visibilitychange') visibilityListeners.add(fn);
  };
  doc.removeEventListener = (type: string, fn: () => void) => {
    if (type === 'visibilitychange') visibilityListeners.delete(fn);
  };
  const emitVisibility = (state: 'visible' | 'hidden') => {
    doc.visibilityState = state;
    for (const fn of Array.from(visibilityListeners)) fn();
  };
  const flushDueTimers = async () => {
    const entries = [...longTimers.values()];
    await act(async () => {
      for (const timer of entries) timer.fire();
    });
  };
  const recentIdsOf = (t: any): string[] => {
    const section = t.root.find(
      (n: any) => n.type === 'section' && n.props['data-activity-section'] === 'recent',
    );
    return section
      .findAll((n: any) => n.type === 'div' && typeof n.props['data-bot-item'] === 'string')
      .map((n: any) => n.props['data-bot-item']);
  };

  const bots = Array.from({ length: 6 }, (_, idx) => makeBot(`b${idx}`, `Bot ${idx}`));
  const unreadRows: Record<string, any> = {};
  for (let i = 0; i < 5; i += 1) {
    unreadRows[`b${i}`] = {
      botId: `b${i}`,
      conversationId: `c${i}`,
      latestSeq: 1,
      recentSeqs: [1],
      latestAt: fakeNow - (2 * 60 + i) * 60_000,
    };
  }
  // b5 距今 23h58m30s：第 1 个分钟 tick 后仍保留（23h59m30s），第 2 个 tick 后移出（24h00m30s）
  unreadRows.b5 = {
    botId: 'b5',
    conversationId: 'c5',
    latestSeq: 1,
    recentSeqs: [1],
    latestAt: fakeNow - (RECENT_ACTIVITY_WINDOW_MS - 90_000),
  };

  const renderTree = () =>
    h(
      TooltipProvider,
      { delayDuration: 0 },
      h(
        Sidebar,
        baseSidebarProps({
          bots,
          activeBotId: 'b0',
          viewMode: 'activity',
          onChangeViewMode: noop,
          unreadRows,
        }),
      ),
    );

  let tree: any;
  try {
    // 1. 以 hidden 状态挂载：不排分钟级定时器
    await act(async () => {
      tree = create(renderTree());
    });
    assert.deepEqual(recentIdsOf(tree), ['b0', 'b1', 'b2', 'b3', 'b4', 'b5']);
    assert.equal(
      [...longTimers.values()].some((t) => t.delay <= 61_000),
      false,
      '页面不可见时不应排分钟级窗口刷新定时器',
    );

    // 2. 切为 visible：启动分钟级定时器
    await act(async () => {
      emitVisibility('visible');
    });
    assert.equal(
      [...longTimers.values()].some((t) => t.delay >= 59_000 && t.delay <= 61_000),
      true,
      '动态面板可见时应订阅 liveClock 分钟刻度',
    );

    // 3. 持续可见推进 60.05s（b5 距今 23h59m30s）：仍在列表并重排下次 tick
    fakeNow += 60_050;
    await flushDueTimers();
    assert.deepEqual(recentIdsOf(tree), ['b0', 'b1', 'b2', 'b3', 'b4', 'b5']);

    // 4. 切为 hidden 后推进 2 分钟并触发残余定时器：Sidebar 已退订，窗口不前移
    await act(async () => {
      emitVisibility('hidden');
    });
    fakeNow += 120_000;
    await flushDueTimers();
    assert.deepEqual(recentIdsOf(tree), ['b0', 'b1', 'b2', 'b3', 'b4', 'b5']);

    // 5. 恢复 visible：立即补刷窗口并移出 b5
    await act(async () => {
      emitVisibility('visible');
    });
    assert.deepEqual(recentIdsOf(tree), ['b0', 'b1', 'b2', 'b3', 'b4']);

    // 6. 重建一棵持续可见的树，验证不切换可见性也会连续两次 tick 后移出 b5
    await act(async () => {
      tree.unmount();
    });
    fakeNow = new Date(2026, 5, 1, 12, 0, 0).getTime();
    doc.visibilityState = 'visible';
    await act(async () => {
      tree = create(renderTree());
    });
    assert.equal(recentIdsOf(tree).length, 6);
    fakeNow += 60_050;
    await flushDueTimers();
    assert.equal(recentIdsOf(tree).length, 6);
    fakeNow += 60_050;
    await flushDueTimers();
    assert.deepEqual(recentIdsOf(tree), ['b0', 'b1', 'b2', 'b3', 'b4']);
  } finally {
    if (tree) {
      await act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
    Date.now = realNow;
    (globalThis as any).setTimeout = realSetTimeout;
    (globalThis as any).clearTimeout = realClearTimeout;
    i18n.resetLocaleStateForTests();
  }
});

test('Sidebar 动态面板: 页面可见时切到「全部」退订窗口时钟，切回「动态」立即补刷（不等下一分钟 tick）', async () => {
  i18n.resetLocaleStateForTests();
  i18n.setLocalePreference('zh-Hans');
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realNow = Date.now;
  const t0 = new Date(2026, 5, 1, 12, 0, 0).getTime();
  let fakeNow = t0;
  let seq = 0;
  const longTimers = new Map<number, { delay: number; fire: () => void }>();
  const visibilityListeners = new Set<() => void>();

  (globalThis as any).setTimeout = (cb: any, delay?: number, ...rest: any[]) => {
    const ms = Number(delay ?? 0);
    if (ms < 1000) return realSetTimeout(cb, ms, ...rest);
    const id = ++seq;
    longTimers.set(id, {
      delay: ms,
      fire: () => {
        longTimers.delete(id);
        cb(...rest);
      },
    });
    return id;
  };
  (globalThis as any).clearTimeout = (id: any) => {
    const numId = Number(id);
    if (longTimers.delete(numId)) return;
    realClearTimeout(id);
  };
  Date.now = () => fakeNow;

  const restoreDom = installMinimalDom();
  const doc = (globalThis as any).document;
  doc.visibilityState = 'visible';
  doc.addEventListener = (type: string, fn: () => void) => {
    if (type === 'visibilitychange') visibilityListeners.add(fn);
  };
  doc.removeEventListener = (type: string, fn: () => void) => {
    if (type === 'visibilitychange') visibilityListeners.delete(fn);
  };

  const recentIdsOf = (t: any): string[] => {
    const section = t.root.find(
      (n: any) => n.type === 'section' && n.props['data-activity-section'] === 'recent',
    );
    return section
      .findAll((n: any) => n.type === 'div' && typeof n.props['data-bot-item'] === 'string')
      .map((n: any) => n.props['data-bot-item']);
  };
  const bots = Array.from({ length: 6 }, (_, idx) => makeBot(`b${idx}`, `Bot ${idx}`));
  const unreadRows: Record<string, any> = {};
  for (let i = 0; i < 5; i += 1) {
    unreadRows[`b${i}`] = {
      botId: `b${i}`,
      conversationId: `c${i}`,
      latestSeq: 1,
      recentSeqs: [1],
      latestAt: t0 - (5 + i) * 60_000,
    };
  }
  // b5 挂载时距今 23h59m40s，切走 30s 后超过 24h（30s < 1 分钟 tick 间隔）
  unreadRows.b5 = {
    botId: 'b5',
    conversationId: 'c5',
    latestSeq: 1,
    recentSeqs: [1],
    latestAt: t0 - (RECENT_ACTIVITY_WINDOW_MS - 20_000),
  };

  const renderTree = (viewMode: 'all' | 'activity') =>
    h(
      TooltipProvider,
      { delayDuration: 0 },
      h(
        Sidebar,
        baseSidebarProps({
          bots,
          activeBotId: 'b0',
          viewMode,
          onChangeViewMode: noop,
          unreadRows,
        }),
      ),
    );

  let tree: any;
  try {
    await act(async () => {
      tree = create(renderTree('activity'));
    });
    assert.deepEqual(recentIdsOf(tree), ['b0', 'b1', 'b2', 'b3', 'b4', 'b5']);
    assert.equal(longTimers.size, 1, '动态面板可见时 liveClock 只挂一个共享定时器');
    const activityVisibilityCount = visibilityListeners.size;

    await act(async () => {
      tree.update(renderTree('all'));
    });
    assert.equal(longTimers.size, 0, '切离动态面板后共享时钟应无剩余定时器');
    assert.equal(visibilityListeners.size, activityVisibilityCount - 2, '切离后 useActivityNow 与 liveClock 都退订了可见性监听');

    fakeNow += 30_000;
    await act(async () => {
      tree.update(renderTree('activity'));
    });
    // 不触发任何定时器，仅靠进入动态面板的补刷就应移出已过 24h 的 b5
    assert.deepEqual(recentIdsOf(tree), ['b0', 'b1', 'b2', 'b3', 'b4']);
    assert.equal(longTimers.size, 1, '重新进入动态面板只挂一个共享时钟定时器（不重复订阅）');

    await act(async () => {
      tree.unmount();
    });
    tree = null;
    assert.equal(longTimers.size, 0, '卸载后不留残余长定时器');
    assert.equal(visibilityListeners.size, 0, '卸载后不留残余可见性监听');
  } finally {
    if (tree) {
      await act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
    Date.now = realNow;
    (globalThis as any).setTimeout = realSetTimeout;
    (globalThis as any).clearTimeout = realClearTimeout;
    i18n.resetLocaleStateForTests();
  }
});

test('nextRelativeActivityTickMs 与 RelativeActivityTime: 时钟偏移 + 分钟/小时/天 + 三语即时更新', async () => {
  // 未来时间戳（服务端时钟快 200ms）：绝不返回 null
  const skewTick = nextRelativeActivityTickMs(NOW + 200, NOW);
  assert.ok(skewTick !== null && skewTick > NOW, '时钟偏移时必须排下次跳变');
  // 5 分钟前：按分钟边界跳变（1 分钟后）
  const minTick = nextRelativeActivityTickMs(NOW - 5 * 60_000, NOW);
  assert.equal(minTick, NOW + 60_000);
  // 3 小时前：按小时边界跳变（1 小时后，不超过午夜）
  const noon = new Date(2026, 5, 1, 12, 0, 0).getTime();
  const hourTick = nextRelativeActivityTickMs(noon - 3 * 3_600_000, noon);
  assert.equal(hourTick, noon + 3_600_000);
  // 接近午夜：被午夜截断以更新 title
  const nearMidnight = new Date(2026, 5, 1, 23, 50, 0).getTime();
  const expectedMidnight = new Date(2026, 5, 2, 0, 0, 0).getTime();
  assert.equal(nextRelativeActivityTickMs(nearMidnight - 3 * 3_600_000, nearMidnight), expectedMidnight);

  // 唯一格式化函数三语全档位验证（注入固定 NOW）
  assert.equal(formatRelativeActivityTime(NOW - 30_000, NOW, 'zh-Hans'), '刚刚');
  assert.equal(formatRelativeActivityTime(NOW - 30_000, NOW, 'zh-Hant'), '剛剛');
  assert.equal(formatRelativeActivityTime(NOW - 30_000, NOW, 'en'), 'Just now');
  assert.equal(formatRelativeActivityTime(NOW + 500, NOW, 'zh-Hans'), '刚刚');
  assert.equal(formatRelativeActivityTime(NOW - 5 * 60_000, NOW, 'zh-Hans'), '5分钟前');
  assert.equal(formatRelativeActivityTime(NOW - 5 * 60_000, NOW, 'zh-Hant'), '5分鐘前');
  assert.equal(formatRelativeActivityTime(NOW - 5 * 60_000, NOW, 'en'), '5m');
  assert.equal(formatRelativeActivityTime(NOW - 3 * 3_600_000, NOW, 'zh-Hans'), '3小时前');
  assert.equal(formatRelativeActivityTime(NOW - 3 * 3_600_000, NOW, 'zh-Hant'), '3小時前');
  assert.equal(formatRelativeActivityTime(NOW - 3 * 3_600_000, NOW, 'en'), '3h');
  assert.equal(formatRelativeActivityTime(NOW - 2 * 86_400_000, NOW, 'zh-Hans'), '2天前');
  assert.equal(formatRelativeActivityTime(NOW - 2 * 86_400_000, NOW, 'en'), '2d');

  let tree: any;
  try {
    i18n.setLocalePreference('en');
    await act(async () => {
      tree = create(h(RelativeActivityTime, { ts: NOW - 5 * 60_000, nowMs: NOW }));
    });
    assert.ok(JSON.stringify(tree.toJSON()).includes('5m'));

    await act(async () => {
      i18n.setLocalePreference('zh-Hans');
    });
    assert.ok(JSON.stringify(tree.toJSON()).includes('5分钟前'));

    await act(async () => {
      i18n.setLocalePreference('zh-Hant');
    });
    assert.ok(JSON.stringify(tree.toJSON()).includes('5分鐘前'));
  } finally {
    if (tree) {
      await act(async () => {
        tree.unmount();
      });
    }
    i18n.resetLocaleStateForTests();
  }
});

test('Sidebar 交互态: 防幽灵留驻、外部切 viewMode 清搜索与 sticky、搜索态重选当前 tab 退出搜索', async () => {
  i18n.resetLocaleStateForTests();
  i18n.setLocalePreference('zh-Hans');
  const bots = [
    makeBot('b1', 'Alpha', { group: 'g-work' }),
    makeBot('b2', 'Beta', { group: 'g-work' }),
  ];
  const unreadRows = {
    b1: { botId: 'b1', conversationId: 'c1', latestSeq: 1, recentSeqs: [1], latestAt: NOW - 60_000 },
    b2: { botId: 'b2', conversationId: 'c2', latestSeq: 1, recentSeqs: [1], latestAt: NOW - 120_000 },
  };
  let tree: any;
  const restoreDom = installMinimalDom();
  (globalThis as any).document.body.classList = { add() {}, remove() {} };
  const renderTree = (over: Record<string, unknown>) =>
    h(TooltipProvider, { delayDuration: 0 }, h(Sidebar, baseSidebarProps(over)));
  try {
    await act(async () => {
      tree = create(
        renderTree({
          bots,
          viewMode: 'activity',
          onChangeViewMode: noop,
          unreadByBot: { b1: 1, b2: 0 },
          unreadRows,
        }),
      );
    });

    // 1. 外部切换到 b1（原本在待处理）：进入 stickyRead 留驻在 attention
    await act(async () => {
      tree.update(
        renderTree({
          bots,
          activeBotId: 'b1',
          viewMode: 'activity',
          onChangeViewMode: noop,
          unreadByBot: { b1: 0, b2: 0 },
          unreadRows,
        }),
      );
    });
    const attentionAfterOpen = tree.root.findAll(
      (n: any) => n.type === 'section' && n.props['data-activity-section'] === 'attention',
    );
    assert.equal(attentionAfterOpen.length, 1, '点开待处理 Bot 后应原位留驻在待处理');

    // 2. 外部切到 b2（空闲）：应清 stickyAttentionBotId
    await act(async () => {
      tree.update(
        renderTree({
          bots,
          activeBotId: 'b2',
          viewMode: 'activity',
          onChangeViewMode: noop,
          unreadByBot: { b1: 0, b2: 0 },
          unreadRows,
        }),
      );
    });
    // 3. 再次切回已空闲的 b1：不应幽灵复活回「待处理」
    await act(async () => {
      tree.update(
        renderTree({
          bots,
          activeBotId: 'b1',
          viewMode: 'activity',
          onChangeViewMode: noop,
          unreadByBot: { b1: 0, b2: 0 },
          unreadRows,
        }),
      );
    });
    const attentionAfterReturn = tree.root.findAll(
      (n: any) => n.type === 'section' && n.props['data-activity-section'] === 'attention',
    );
    assert.equal(attentionAfterReturn.length, 0, '空闲 Bot 再次切回不得幽灵留驻在待处理');

    // 4. 在动态面板输入搜索词，再点击当前已高亮的「动态」Tab 退出搜索
    const input = tree.root.findByType('input');
    await act(async () => {
      input.props.onChange({ target: { value: 'Alpha' } });
    });
    assert.equal(tree.root.findByType('input').props.value, 'Alpha');

    const activityTab = tree.root.find(
      (n: any) => n.type === 'button' && n.props['data-segmented-value'] === 'activity',
    );
    await act(async () => {
      activityTab.props.onClick();
    });
    assert.equal(tree.root.findByType('input').props.value, '', '搜索态重选当前 tab 应清空搜索');

    // 5. 输入搜索词后，外部切换 viewMode 到 all 也要清空搜索
    await act(async () => {
      tree.root.findByType('input').props.onChange({ target: { value: 'Beta' } });
    });
    await act(async () => {
      tree.update(
        renderTree({
          bots,
          activeBotId: 'b1',
          viewMode: 'all',
          onChangeViewMode: noop,
          unreadByBot: {},
          unreadRows,
        }),
      );
    });
    assert.equal(tree.root.findByType('input').props.value, '', '外部切换 viewMode 应清空搜索');
  } finally {
    if (tree) {
      await act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
    i18n.resetLocaleStateForTests();
  }
});

test('键盘无障碍: 非拖拽模式 SidebarBotRow 具备 tabIndex=0 且 Enter/Space 选中', async () => {
  let selected = 0;
  let tree: any;
  const restoreDom = installMinimalDom();
  try {
    await act(async () => {
      tree = create(
        h(SidebarBotRow, {
          bot: makeBot('b1', 'One'),
          isActive: false,
          running: false,
          unread: 0,
          pendingApprovalsCount: 0,
          botSchedules: [],
          canDrag: false,
          onSelect: () => {
            selected += 1;
          },
          menuContent: null,
        }),
      );
    });
    const row = tree.root.find((n: any) => n.props?.['data-bot-item'] === 'b1' && n.type === 'div');
    assert.equal(row.props.tabIndex, 0);
    await act(async () => {
      row.props.onKeyDown({ key: 'Enter', target: row, currentTarget: row, preventDefault: noop });
      row.props.onKeyDown({ key: ' ', target: row, currentTarget: row, preventDefault: noop });
    });
    assert.equal(selected, 2);
  } finally {
    if (tree) {
      await act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
  }
});

test('Sidebar SSR 与 DESIGN.md 合规: 分段切换器、AA 对比度、减弱动效、读屏语义与窄轨', async () => {
  i18n.resetLocaleStateForTests();
  i18n.setLocalePreference('zh-Hans');
  try {
    const bots = [
      makeBot('b-unread', 'Claude', { group: 'g-ops' }),
      makeBot('b-run', 'UCC', { group: 'g-work' }),
      makeBot('b-recent', 'DevBox', { group: 'g-work' }),
    ];
    const unreadRows = {
      'b-unread': { botId: 'b-unread', conversationId: 'c1', latestSeq: 2, recentSeqs: [2], latestAt: Date.now() - 60_000 },
      'b-recent': { botId: 'b-recent', conversationId: 'c2', latestSeq: 1, recentSeqs: [1], latestAt: Date.now() - 300_000 },
    };

    const allHtml = await renderUi(
      h(Sidebar, baseSidebarProps({
        bots,
        unreadByBot: { 'b-unread': 2 },
        unreadRows,
        runningBotIds: new Set(['b-run']),
      })),
    );
    assert.ok(allHtml.includes('data-sidebar-view-switch="all"'));
    assert.ok(allHtml.includes('>全部<'));
    assert.ok(allHtml.includes('>动态<'));
    assert.ok(allHtml.includes('data-sidebar-view-badge="attention"'));
    assert.ok(allHtml.includes('aria-label="动态：1 个智能体待处理"'));

    const runBadgeHtml = await renderUi(
      h(Sidebar, baseSidebarProps({
        bots,
        unreadByBot: {},
        unreadRows,
        runningBotIds: new Set(['b-run']),
      })),
    );
    assert.ok(runBadgeHtml.includes('data-sidebar-view-badge="running"'));
    assert.ok(runBadgeHtml.includes('text-emerald-700'));
    assert.ok(runBadgeHtml.includes('motion-safe:animate-pulse'));
    assert.ok(runBadgeHtml.includes('aria-label="动态：1 个智能体运行中"'));

    const activityHtml = await renderUi(
      h(Sidebar, baseSidebarProps({
        bots,
        viewMode: 'activity',
        onChangeViewMode: noop,
        onMarkAllRead: noop,
        unreadByBot: { 'b-unread': 2 },
        unreadRows,
        runningBotIds: new Set(['b-run']),
      })),
    );
    assert.ok(activityHtml.includes('data-sidebar-activity-list=""'));
    assert.ok(activityHtml.includes('data-activity-section="attention"'));
    assert.ok(activityHtml.includes('data-activity-section="running"'));
    assert.ok(activityHtml.includes('data-activity-section="recent"'));
    assert.ok(activityHtml.includes('data-activity-mark-all-read=""'));
    assert.ok(activityHtml.includes('data-bot-group-label=""'));
    assert.ok(activityHtml.includes('data-bot-activity-time=""'));
    assert.equal(activityHtml.includes('data-drag-grip='), false);

    // 静态「运行中」分区头圆点不得使用 animate-pulse
    const runningHeader = activityHtml.match(/data-activity-section="running"[\s\S]*?<span class="truncate">运行中<\/span>/)?.[0] ?? '';
    assert.equal(runningHeader.includes('animate-pulse'), false, '静态分区头圆点不应 animate-pulse');

    const emptyHtml = await renderUi(
      h(Sidebar, baseSidebarProps({
        bots: [],
        viewMode: 'activity',
        onChangeViewMode: noop,
      })),
    );
    assert.ok(emptyHtml.includes('暂无动态'));
    assert.ok(emptyHtml.includes('查看全部智能体'));

    const railHtml = await renderUi(
      h(SidebarCollapsedRail, {
        bots: [],
        activeBotId: null,
        isLiveRunning: false,
        runningBotIds: new Set(),
        botStatuses: {},
        unreadByBot: {},
        onSelectBot: noop,
        viewMode: 'activity',
        onChangeViewMode: noop,
      }),
    );
    assert.ok(railHtml.includes('data-collapsed-view-toggle="activity"'));
    assert.ok(railHtml.includes('aria-pressed="true"'));
  } finally {
    i18n.resetLocaleStateForTests();
  }
});

test('CommandPalette 与 App.tsx 接线：切换动态面板、通知点击记录与轻量 findNextAttentionBot', async () => {
  i18n.resetLocaleStateForTests();
  i18n.setLocalePreference('zh-Hans');
  try {
    const html = await renderUi(
      h(CommandPalette, {
        open: true,
        onOpenChange: noop,
        bots: [makeBot('b1', 'One')],
        activeBotId: null,
        onSelectBot: noop,
        onOpenSettings: noop,
        sidebarViewMode: 'all',
        onToggleSidebarViewMode: noop,
        nextAttentionBot: { id: 'b1', name: 'One' },
        onJumpToNextAttention: noop,
      }),
    );
    assert.ok(html.includes('切换到侧栏「动态」面板'));
    assert.ok(html.includes('跳到下一个待处理智能体'));
    assert.ok(html.includes('前往「One」'));

    const appSrc = readWebSource('app/App.tsx');
    assert.match(appSrc, /findNextAttentionBot\(/);
    assert.match(appSrc, /onSelectBot:\s*handleSelectBot/);
    assert.match(appSrc, /unreadRows=\{unreadRows\}/);
    assert.match(appSrc, /onChangeViewMode=\{sidebarShell\.handleChangeSidebarViewMode\}/);
    assert.match(appSrc, /onMarkAllRead=\{handleMarkAllRead\}/);
    assert.match(appSrc, /onToggleSidebarViewMode=\{sidebarShell\.handleToggleSidebarViewMode\}/);
    assert.match(appSrc, /onJumpToNextAttention=\{handleJumpToNextAttention\}/);

    const sidebarSrc = readWebSource('features/sidebar/Sidebar.tsx');
    assert.match(sidebarSrc, /!activity\.normalizedQuery && activity\.effectiveViewMode === 'activity'/);
  } finally {
    i18n.resetLocaleStateForTests();
  }
});
