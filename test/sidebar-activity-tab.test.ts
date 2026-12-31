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
  formatRelativeActivityTime,
  pruneRecentVisits,
  readRecentVisits,
  readSidebarViewMode,
  recordRecentVisit,
  writeSidebarViewMode,
} = await importWeb<any>('features/sidebar/sidebarActivity');
const { Sidebar } = await importWeb<{ Sidebar: any }>('features/sidebar/Sidebar');
const { SidebarCollapsedRail } = await importWeb<{ SidebarCollapsedRail: any }>('features/sidebar/SidebarCollapsedRail');
const { RelativeActivityTime } = await importWeb<{ RelativeActivityTime: any }>('features/sidebar/RelativeActivityTime');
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

  // 待审批 > 等待答复 > 未读（按 serverLatestAt 降序）；隐藏 Bot 被排除
  assert.deepEqual(
    view.attention.map((i: any) => i.bot.id),
    ['bot-approval', 'bot-waiting', 'bot-unread-new', 'bot-unread-old'],
  );
  // bot-unread-new 同时 running + unread，只出现在待处理，不重复进运行中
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
  // 全部已读只包含有普通未读的 Bot，不包含待审批与等待答复
  assert.deepEqual(view.unreadBotIds, ['bot-unread-new', 'bot-unread-old']);
  assert.equal(view.nextAttentionBot?.id, 'bot-approval');
});

test('buildActivityView: 点开待处理 Bot 进入 stickyRead 原位不动，切走后落到最近活跃首位', () => {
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

  // 点开 b2（未读归零 + recentVisits 更新为 NOW），保持在 stickyAttentionBotId='b2'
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

  // b2 仍然留在原来第二位（index 1），没有因 recentVisits 跳到顶也没蒸发
  assert.deepEqual(stickyView.attention.map((i: any) => i.bot.id), ['b1', 'b2', 'b3']);
  assert.equal(stickyView.attention[1].stickyRead, true);
  // Tab 红标立刻减 1（只计真实待处理）
  assert.equal(stickyView.attentionCount, 2);
  assert.equal(stickyView.nextAttentionBot?.id, 'b1');

  // 随后切到 b1：b2 解除 stickyRead，凭 recentVisits=NOW 落到「最近活跃」第 1 位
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

  // 若全部超出 24h 窗口，仍按最近时间兜底补足到 RECENT_ACTIVITY_MIN_FALLBACK (5)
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
    activeBotId: 'b14', // 无时间戳的当前活跃 Bot 也要保留在最近活跃首位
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
  assert.equal(same, initial, '没有可推进的 Bot 时返回原引用');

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

test('storage helpers: 视图模式与最近访问读写及裁剪', () => {
  const storage = memoryStorage();
  assert.equal(readSidebarViewMode(storage), 'all');
  writeSidebarViewMode('activity', storage);
  assert.equal(storage.getItem(SIDEBAR_VIEW_STORAGE_KEY), 'activity');
  assert.equal(readSidebarViewMode(storage), 'activity');

  let visits = readRecentVisits(storage);
  visits = recordRecentVisit('b1', 1000, visits, storage);
  visits = recordRecentVisit('b2', 2000, visits, storage);
  visits = recordRecentVisit('b1', 500, visits, storage); // 单调不倒退
  assert.equal(visits.b1, 1000);
  assert.equal(visits.b2, 2000);
  assert.deepEqual(JSON.parse(storage.getItem(SIDEBAR_RECENT_VISITS_STORAGE_KEY)!), { b1: 1000, b2: 2000 });

  visits = pruneRecentVisits(['b2'], visits, storage);
  assert.deepEqual(visits, { b2: 2000 });
});

test('formatRelativeActivityTime 与 RelativeActivityTime 三语切换即时更新', async () => {
  assert.equal(formatRelativeActivityTime(NOW - 30_000, NOW, 'zh-Hans'), '刚刚');
  assert.equal(formatRelativeActivityTime(NOW - 30_000, NOW, 'zh-Hant'), '剛剛');
  assert.equal(formatRelativeActivityTime(NOW - 30_000, NOW, 'en'), 'Just now');
  assert.equal(formatRelativeActivityTime(NOW - 5 * 60_000, NOW, 'zh-Hans'), '5分钟前');
  assert.equal(formatRelativeActivityTime(NOW - 5 * 60_000, NOW, 'zh-Hant'), '5分鐘前');
  assert.equal(formatRelativeActivityTime(NOW - 5 * 60_000, NOW, 'en'), '5m');
  assert.equal(formatRelativeActivityTime(NOW - 3 * 3_600_000, NOW, 'zh-Hans'), '3小时前');
  assert.equal(formatRelativeActivityTime(NOW - 3 * 3_600_000, NOW, 'zh-Hant'), '3小時前');
  assert.equal(formatRelativeActivityTime(NOW - 3 * 3_600_000, NOW, 'en'), '3h');
  assert.equal(formatRelativeActivityTime(NOW - 2 * 86_400_000, NOW, 'zh-Hans'), '2天前');
  assert.equal(formatRelativeActivityTime(NOW - 2 * 86_400_000, NOW, 'en'), '2d');

  const ts = Date.now() - 5_000;
  let tree: any;
  try {
    i18n.setLocalePreference('en');
    await act(async () => {
      tree = create(h(RelativeActivityTime, { ts }));
    });
    assert.ok(JSON.stringify(tree.toJSON()).includes('Just now'));

    await act(async () => {
      i18n.setLocalePreference('zh-Hans');
    });
    assert.ok(JSON.stringify(tree.toJSON()).includes('刚刚'));

    await act(async () => {
      i18n.setLocalePreference('zh-Hant');
    });
    assert.ok(JSON.stringify(tree.toJSON()).includes('剛剛'));
  } finally {
    if (tree) {
      await act(async () => {
        tree.unmount();
      });
    }
    i18n.resetLocaleStateForTests();
  }
});

test('Sidebar SSR: 全部/动态分段切换器角标、动态三区渲染、无拖拽抓手、空态与窄轨', async () => {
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

    // 默认 all 模式：显示红标待处理数 1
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

    // 无未读但有运行中：显示绿点运行数
    const runBadgeHtml = await renderUi(
      h(Sidebar, baseSidebarProps({
        bots,
        unreadByBot: {},
        unreadRows,
        runningBotIds: new Set(['b-run']),
      })),
    );
    assert.ok(runBadgeHtml.includes('data-sidebar-view-badge="running"'));

    // activity 模式：渲染三区 + 全部已读 + 分组名 + 相对时间，无拖拽抓手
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
    assert.equal(activityHtml.includes('data-drag-grip='), false, '动态面板不应渲染拖拽抓手');

    // activity 空态
    const emptyHtml = await renderUi(
      h(Sidebar, baseSidebarProps({
        bots: [],
        viewMode: 'activity',
        onChangeViewMode: noop,
      })),
    );
    assert.ok(emptyHtml.includes('暂无动态'));
    assert.ok(emptyHtml.includes('查看全部智能体'));

    // 窄轨 activity 切换按钮与空态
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
  } finally {
    i18n.resetLocaleStateForTests();
  }
});

test('CommandPalette 与 App.tsx 接线：切换动态面板与跳到下一个待处理智能体', async () => {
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
    assert.match(appSrc, /unreadRows=\{unreadRows\}/);
    assert.match(appSrc, /onChangeViewMode=\{handleChangeSidebarViewMode\}/);
    assert.match(appSrc, /onMarkAllRead=\{handleMarkAllRead\}/);
    assert.match(appSrc, /onToggleSidebarViewMode=\{handleToggleSidebarViewMode\}/);
    assert.match(appSrc, /onJumpToNextAttention=\{handleJumpToNextAttention\}/);

    const sidebarSrc = readWebSource('features/sidebar/Sidebar.tsx');
    assert.match(sidebarSrc, /!normalizedQuery && effectiveViewMode === 'activity'/);
  } finally {
    i18n.resetLocaleStateForTests();
  }
});
