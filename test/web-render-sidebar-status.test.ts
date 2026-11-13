/**
 * R-08（W-n）：侧栏 Bot 状态徽标 + 标题栏总未读 + `activity` 事件接未读。
 *
 * 上游 R-07 段 1（PR #265 / D198）给了 SSE `activity` 事件，这条单是**消费端**：摘掉轮询、收到事件就
 * 「替换行 + 重算」、断线重连整拉一次。判据（`docs/specs/remaining-work-plan.md` R-08）：
 * 1. 三只 Bot（空闲 / 在跑 / 需要你处理）→ 三种徽标文案各出现一次；
 * 2. 标题栏总未读只在 > 0 时渲染（0 条不留空壳）；
 * 3. 一条 `activity` 事件把未读 0 → 1，**且不触发任何 `/api/unread` 请求**；
 * 4. SSE 重连 → **恰好一次** `/api/unread`；
 * 5. 没有 Bot / 没有行时不渲染空壳；接线里一个定时器都不排（空闲 60 秒 0 次请求的结构保证）。
 *
 * 请求数用「假 `EventSource` + 真 `api('/api/unread')`（`fetch` 被替换成计数器）」来数，不是把判断 stub 掉。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { Sidebar, botStatusOf, BOT_STATUS_LABEL } = await importWeb<{
  Sidebar: any;
  botStatusOf: (unread: number, running: boolean) => 'idle' | 'running' | 'needs-you';
  BOT_STATUS_LABEL: Record<string, string>;
}>('features/sidebar/Sidebar');
const { ChatArea } = await importWeb<{ ChatArea: any }>('features/chat/ChatArea');
const { attachUnreadFeed, parseActivityRows } = await importWeb<{
  attachUnreadFeed: any;
  parseActivityRows: (raw: unknown) => any[] | null;
}>('lib/unreadFeed');
const { totalUnread } = await importWeb<{ totalUnread: (byBotId: Record<string, number>) => number }>('lib/unread');
const { applyUnreadRows, resetStore, store } = await importWeb<{
  applyUnreadRows: (rows: any[], options?: { replaceAll?: boolean }) => void;
  resetStore: () => void;
  store: { get: () => any };
}>('store/state');
const { api } = await importWeb<{ api: (endpoint: string) => Promise<any> }>('lib/api');

// ------------------------------------------------------------------ 夹具

const BOTS = [
  { id: 'bot-idle', name: '豆见' },
  { id: 'bot-running', name: 'AI对话采集' },
  { id: 'bot-needs', name: '北京国贸公寓' },
];

/** 一只「在跑」的 Bot：`runningBotIds` 是从看板行（`status === 'running'`）派生的，见 `App.tsx`。 */
const RUNNING = new Set(['bot-running']);
/** 一只「需要你处理」的 Bot：有未读行。 */
const UNREAD = { 'bot-needs': 2 };

const noop = () => {};
const noopAsync = async () => {};

const sidebarProps = (over: Record<string, unknown> = {}) => ({
  bots: BOTS,
  groups: [],
  activeBotId: null,
  runningBotIds: RUNNING,
  unreadByBot: UNREAD,
  onSelectBot: noop,
  onOpenSettings: noop,
  onCreateBot: noop,
  onCreateGroup: noop,
  onMoveBot: noopAsync,
  onEditBot: noop,
  onCloneBot: noop,
  onDeleteBot: noopAsync,
  onToggleBotPin: noopAsync,
  onToggleGroupPin: noopAsync,
  ...over,
});

const renderSidebar = (over: Record<string, unknown> = {}) => renderUi(h(Sidebar, sidebarProps(over)));

/**
 * `ChatArea` 在 SSR 下会打两条 `useLayoutEffect does nothing on the server`（`Composer` / `ChatInputBar` 的输入框
 * 测量）—— React 对布局副作用的固定警告，与本单无关。这里只过滤**那一句**，别的错误照旧打出来。
 */
const renderChatArea = async () => {
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].includes('useLayoutEffect does nothing on the server')) return;
    originalError(...args);
  };
  try {
    return await renderUi(
      h(ChatArea, {
        activeBot: BOTS[0],
        allBots: BOTS,
        availableModels: [],
        entries: [],
        liveState: null,
        tasks: [],
        onSendMessage: noopAsync,
        onResetThread: noopAsync,
        onSelectBot: noop,
        onUpdateBot: noopAsync,
      }),
    );
  } finally {
    console.error = originalError;
  }
};

/** `/api/unread` 的一行（与 `activity` 事件里的一行同形）。 */
const row = (botId: string, latestSeq: number, recentSeqs: number[] = [latestSeq]) => ({
  botId,
  conversationId: `conv-${botId}`,
  latestSeq,
  recentSeqs,
});

const countOf = (html: string, needle: string): number => html.split(needle).length - 1;

/** 假 `EventSource`：只实现接线用到的 `addEventListener` + 一个手动 `emit`。 */
class FakeEventSource {
  private readonly handlers = new Map<string, Array<(event: { data?: unknown }) => void>>();

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(listener);
    this.handlers.set(type, list);
  }

  emit(type: string, event: { data?: unknown } = {}): void {
    for (const listener of this.handlers.get(type) ?? []) listener(event);
  }
}

// ------------------------------------------------------------------ 侧栏三态徽标

test('侧栏三只 Bot：空闲 / 在跑 / 需要你处理，三种徽标文案各出现一次', async () => {
  const html = await renderSidebar();

  // `>文案<` 只命中标签体（`title` 里的同名字样不会被算进来）。
  assert.equal(countOf(html, '>空闲<'), 1, html);
  assert.equal(countOf(html, '>在跑<'), 1, html);
  assert.equal(countOf(html, '>需要你处理<'), 1, html);

  // 结构上也对得上：每只 Bot 恰好一个状态徽标。
  assert.equal(countOf(html, 'data-bot-status="idle"'), 1);
  assert.equal(countOf(html, 'data-bot-status="running"'), 1);
  assert.equal(countOf(html, 'data-bot-status="needs-you"'), 1);
  assert.equal(countOf(html, 'data-bot-status='), 3);
});

test('徽标判据：有未读优先于在跑，两者都不满足才是空闲', () => {
  assert.equal(botStatusOf(0, false), 'idle');
  assert.equal(botStatusOf(0, true), 'running');
  assert.equal(botStatusOf(3, false), 'needs-you');
  // 同时在跑又有未读 → 需要你处理（未读优先）
  assert.equal(botStatusOf(3, true), 'needs-you');
  assert.deepEqual(BOT_STATUS_LABEL, { idle: '空闲', running: '在跑', 'needs-you': '需要你处理' });
});

// ------------------------------------------------------------------ 标题栏总未读

test('标题栏未读数：总数 0 不渲染，收到 activity 后为 1 就出现（且不打 /api/unread）', async () => {
  resetStore();

  const zero = await renderChatArea();
  assert.ok(!zero.includes('data-unread-total'), '0 条未读时标题栏不该留空壳');

  // 一次整表（等价于首屏那一次 `/api/unread`）：先见到的 Bot 按「已读」记水线。
  applyUnreadRows([row('bot-a', 10), row('bot-b', 10), row('bot-c', 10)], { replaceAll: true });
  assert.equal(totalUnread(store.get().unread.byBotId), 0);

  const seeded = await renderChatArea();
  assert.ok(!seeded.includes('data-unread-total'));

  // 一条 activity：bot-b 多了一条助手回复 → 总数 1
  let unreadRequests = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    unreadRequests += 1;
    return { ok: true, status: 200, text: async () => '{"bots":[]}' } as any;
  }) as any;
  try {
    const source = new FakeEventSource();
    attachUnreadFeed(source, {
      pull: () => api('/api/unread'),
      apply: (rows: any[], replaceAll: boolean) => applyUnreadRows(rows, { replaceAll }),
    });
    source.emit('activity', {
      data: JSON.stringify({ bots: [row('bot-b', 11)], total: 1, reason: 'entry' }),
    });
    assert.equal(store.get().unread.byBotId['bot-b'], 1);
    assert.equal(unreadRequests, 0, 'activity 事件不该触发 /api/unread');
  } finally {
    globalThis.fetch = originalFetch;
  }

  const html = await renderChatArea();
  // `>1 条未读<` 只命中标签体（`aria-label` 里那句「其他智能体 1 条未读」不算）。
  assert.equal(countOf(html, 'data-unread-total="1"'), 1, html);
  assert.equal(countOf(html, '>1 条未读<'), 1, html);
});

test('总数 = 所有 Bot 未读行数之和（与侧栏同一口径）', async () => {
  resetStore();
  applyUnreadRows([row('bot-a', 10), row('bot-b', 10)], { replaceAll: true });
  applyUnreadRows([row('bot-a', 12, [12, 11]), row('bot-b', 11)], { replaceAll: false });

  assert.equal(totalUnread(store.get().unread.byBotId), 3);
  const html = await renderChatArea();
  assert.equal(countOf(html, 'data-unread-total="3"'), 1, html);
});

// ------------------------------------------------------------------ 重连整拉一次

test('SSE 重连：整拉一次 /api/unread（首连 1 次，重连 1 次，activity 不拉）', () => {
  resetStore();
  let pulls = 0;
  const applied: Array<[any[], boolean]> = [];
  const source = new FakeEventSource();
  attachUnreadFeed(source, {
    pull: () => {
      pulls += 1;
    },
    apply: (rows: any[], replaceAll: boolean) => applied.push([rows, replaceAll]),
  });

  source.emit('connected', { data: '' }); // 首连 = 首屏那一拉
  assert.equal(pulls, 1);

  source.emit('connected', { data: '' }); // 重连（EventSource 自己重连后服务端再发一条 connected）
  assert.equal(pulls, 2, '重连必须补一次整拉：断开期间的 activity 不会重发');

  source.emit('activity', { data: JSON.stringify({ bots: [row('bot-a', 9)], total: 1, reason: 'task' }) });
  assert.equal(pulls, 2, 'activity 事件不该再去打 /api/unread');
  assert.deepEqual(applied.map(([, replaceAll]) => replaceAll), [false]);
  assert.equal(applied[0][0][0].botId, 'bot-a');
});

test('activity 事件体：`bots` 行原样收下，坏行只丢那一行', () => {
  assert.equal(parseActivityRows({ bots: [] })?.length, 0);
  assert.equal(parseActivityRows({}), null);
  assert.equal(parseActivityRows(null), null);
  assert.equal(parseActivityRows({ bots: 'nope' }), null);

  const rows = parseActivityRows({
    bots: [row('bot-a', 7), { botId: 'bot-b' }, { botId: '', latestSeq: 1, recentSeqs: [] }],
    total: 3,
    reason: 'entry',
  });
  assert.deepEqual(rows, [row('bot-a', 7)]);
});

// ------------------------------------------------------------------ 空闲不轮询

test('接线里不排任何定时器（空闲 60 秒 0 次请求的结构保证）', () => {
  resetStore();
  const originalSetTimeout = globalThis.setTimeout;
  const originalSetInterval = globalThis.setInterval;
  let timers = 0;
  globalThis.setTimeout = ((...args: any[]) => {
    timers += 1;
    return (originalSetTimeout as any)(...args);
  }) as any;
  globalThis.setInterval = ((...args: any[]) => {
    timers += 1;
    return (originalSetInterval as any)(...args);
  }) as any;
  try {
    const source = new FakeEventSource();
    attachUnreadFeed(source, { pull: noop, apply: noop });
    source.emit('connected', {});
    source.emit('activity', { data: JSON.stringify({ bots: [], total: 0, reason: 'entry' }) });
    assert.equal(timers, 0);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.setInterval = originalSetInterval;
  }
});

const { computeRunningBotIds } = await importWeb<{
  computeRunningBotIds: (tasks: any[], schedules: any[]) => Set<string>;
}>('app/useUnreadAndTasks');

test('`web/src/app/` 里没有未读轮询了（定时器不许加回来），且 runningBotIds 合并任务与定时运行', () => {
  const appFiles = ['app/App.tsx', 'app/useAppEvents.ts', 'app/useUnreadAndTasks.ts', 'app/useAppBootstrap.ts'];
  for (const file of appFiles) {
    const source = readWebSource(file);
    assert.ok(!source.includes('UNREAD_POLL_MS'), `${file} 不许再有未读轮询间隔常量`);
    assert.ok(!/setInterval\([^)]*refreshUnread/.test(source), `${file} 不许排 /api/unread 的定时器`);
  }
  const eventsSource = readWebSource('app/useAppEvents.ts');
  const appSource = readWebSource('app/App.tsx');
  assert.ok(eventsSource.includes('attachUnreadFeed('), 'SSE 上的未读接线应该在 useAppEvents 里');
  assert.match(appSource, /useAppEvents\(/, 'App.tsx 必须挂载 useAppEvents');

  // 行为验证：runningBotIds 合并运行中的看板任务与正在跑的定时任务
  const ids = computeRunningBotIds(
    [
      { toBotId: 'bot-running', status: 'running' },
      { toBotId: 'bot-done', status: 'completed' },
    ],
    [
      { botId: 'bot-sched', runningRunId: 'run-1' },
      { botId: 'bot-idle', runningRunId: null },
    ],
  );
  assert.deepEqual([...ids].sort(), ['bot-running', 'bot-sched']);
});

// ------------------------------------------------------------------ 无数据不渲染空壳

test('无数据：没有 Bot 就没有徽标，没有未读就没有标题栏元素', async () => {
  resetStore();
  assert.equal(totalUnread({}), 0);

  const sidebar = await renderSidebar({ bots: [], unreadByBot: {} });
  assert.ok(!sidebar.includes('data-bot-status'), '没有 Bot 时不该渲染状态徽标');
  for (const label of ['>空闲<', '>在跑<', '>需要你处理<']) assert.equal(countOf(sidebar, label), 0);

  const chat = await renderChatArea();
  assert.ok(!chat.includes('data-unread-total'));
  assert.ok(!chat.includes('条未读'));
});
