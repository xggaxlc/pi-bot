/**
 * R-08（W-n）：侧栏 Bot 状态徽标 + 标题栏总未读 + `activity` 事件接未读。
 *
 * 上游 R-07 段 1（PR #265 / D198）给了 SSE `activity` 事件，这条单是**消费端**：摘掉轮询、收到事件就
 * 「替换行 + 重算」、断线重连整拉一次。判据（remaining-work-plan R-08）：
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
import { findCalls, findAll, listWebSources, parseWebSource, textOf } from './helpers/web-ast.js';

const { Sidebar, botStatusOf, BOT_STATUS_LABEL } = await importWeb<{
  Sidebar: any;
  botStatusOf: (unread: number, running: boolean, waiting?: boolean) => 'idle' | 'running' | 'needs-you' | 'waiting';
  BOT_STATUS_LABEL: Record<string, string>;
}>('features/sidebar/Sidebar');
const { isBotCurrentlyActive } = await importWeb<{
  isBotCurrentlyActive: (
    botId: string,
    activeBotId: string | null,
    isLiveRunning: boolean,
    runningBotIds: Set<string>,
    botStatuses: Record<string, string>,
  ) => boolean;
}>('features/sidebar/sidebarHelpers');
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
  onToggleBotLocked: noopAsync,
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

test('侧栏三只 Bot：空闲 / 绿点运行中（无「在跑」文字）/ 需要你处理，状态与文案各自准确', async () => {
  const html = await renderSidebar();

  // `>文案<` 只命中标签体（`title` 里的同名字样不会被算进来）。
  assert.equal(countOf(html, '>空闲<'), 1, html);
  assert.equal(countOf(html, '>在跑<'), 0, '「在跑」文字已去掉，由绿色状态点 + 正在思考与回复… 表示');
  assert.equal(countOf(html, '>正在思考与回复…<'), 1, html);
  assert.equal(countOf(html, 'bg-emerald-400 opacity-75'), 1, '运行中 Bot 头像应显示绿色呼吸状态点');
  assert.equal(countOf(html, '>需要你处理<'), 1, html);

  // 结构上也对得上：每只 Bot 恰好一个状态徽标。
  assert.equal(countOf(html, 'data-bot-status="idle"'), 1);
  assert.equal(countOf(html, 'data-bot-status="running"'), 1);
  assert.equal(countOf(html, 'data-bot-status="needs-you"'), 1);
  assert.equal(countOf(html, 'data-bot-status='), 3);
});

test('waiting bot renders a reply-needed status without a running animation', async () => {
  const html = await renderSidebar({ runningBotIds: new Set(), unreadByBot: {}, botStatuses: { 'bot-idle': 'waiting' } });
  assert.equal(countOf(html, 'data-bot-status="waiting"'), 1);
  assert.equal(countOf(html, '>等待你的答复<'), 1);
  assert.equal(countOf(html, 'bg-emerald-400 opacity-75'), 0);
});

test('徽标判据：有未读优先于运行中，两者都不满足才是空闲；切走后仍以 botStatuses 显示忙碌态', () => {
  assert.equal(botStatusOf(0, false), 'idle');
  assert.equal(botStatusOf(0, true), 'running');
  assert.equal(botStatusOf(3, false), 'needs-you');
  // 同时运行又有未读 → 需要你处理（未读优先）
  assert.equal(botStatusOf(3, true), 'needs-you');
  assert.equal(botStatusOf(0, false, true), 'waiting');
  assert.deepEqual(BOT_STATUS_LABEL, { idle: '空闲', running: '', 'needs-you': '需要你处理', waiting: '等待你的答复' });

  // 切到别的 Bot（activeBotId = bot-b）时，bot-a 仅靠 botStatuses === 'busy' 也必须判为运行中
  assert.equal(isBotCurrentlyActive('bot-a', 'bot-b', false, new Set(), { 'bot-a': 'busy' }), true);
  assert.equal(isBotCurrentlyActive('bot-a', 'bot-b', false, new Set(), { 'bot-a': 'idle' }), false);
  // 当前打开的 Bot 若后台有任务/分身 busy（isLiveRunning=false），也保持运行态
  assert.equal(isBotCurrentlyActive('bot-b', 'bot-b', false, new Set(), { 'bot-b': 'busy' }), true);
  assert.equal(isBotCurrentlyActive('bot-b', 'bot-b', true, new Set(), { 'bot-b': 'idle' }), true);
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

/**
 * `features/` 里允许自建 `setInterval` 的**既有**文件，一条一句理由。
 *
 * 为什么要这张表：D226 的结构扫描只覆盖 `app/`，而「每张卡一个定时器」那类回归恰恰发生在 `features/`
 * —— #533 之前 `useWorkElapsedLabel` 就是自己 `setInterval` + 自己听 `visibilitychange`，没有任何门禁会拦。
 * 时间显示（耗时 / 相对时间）一律走共享的 `lib/liveClock.ts`（一个定时器 + 全局可见性）；能留在表里的
 * 只有「拉数据 / 跟面板自己的可见性」的轮询，且**必须写清为什么它不是共享时钟能替代的那种**。
 * 名单外的文件出现 `setInterval` 直接红；表里的定时器被删掉也红（别留死权限）。
 */
const FEATURE_TIMER_ALLOWLIST: Record<string, string> = {
  'features/chat/area/BackgroundJobLogModal.tsx': '后台命令日志弹窗展开且命令运行中时每 2 秒轮询最新日志（拉数据，关闭即停）',
  'features/chat/area/FollowUpPanel.tsx': '追问面板倒计时：有提醒才排、收起即停，跟的是面板可见性',
  'features/chat/handoff/use-bot-handoff/hook.ts': '交接单未到终态时轮询任务详情（POLL_INTERVAL_MS）：拉数据，不是时间刷新',
  'features/inspector/FollowUpsSection.tsx': '提醒面板倒计时：有提醒才排（秒级 / 15 秒档）',
  'features/inspector/ScheduledTasksSection.tsx': '定时任务面板每 30 秒刷新一次倒计时',
  'features/settings/AboutTab.tsx': '升级进行中（upgrading 且未完成）每 500ms 刷新当前步骤耗时显示；升级结束或卸载即停，不改动 liveClock 分钟刻度',
  'features/swarm/swarmIdleClock.ts': 'Swarm 成员静默变黄检测：全局单例 15s 低频定时器（附带 serverClockOffset），无活跃卡片/抽屉或页面隐藏即停，不改动 liveClock 分钟刻度',
};

/**
 * 耗时文案的落点。这些文件里出现 `setInterval` 或自己的 `visibilitychange` 监听，就是回到了 #533 之前
 * 「每卡一个定时器、后台标签页也跳」的形状 —— 哪怕有人把它加进上面的登记表也不许（下面单独钉死）。
 */
const ELAPSED_CLOCK_FILES: readonly string[] = [
  'features/board/WorkCard.tsx',
  'features/chat/BotHandoffDialog.tsx',
  'features/chat/handoff/HandoffOutcomeCards.tsx',
  'features/chat/handoff/handoffDescribe.ts',
  'features/chat/handoff/useWorkElapsedLabel.ts',
];

test('`web/src/features/` 里不许自建定时器（耗时显示走共享 liveClock），既有轮询逐条登记', () => {
  // 覆盖范围从 `app/` 扩到 `features/`：`features/` 是耗时卡 / 详情头 / 交接卡真正住的地方，
  // 自建定时器的那次回归就发生在这里（`useWorkElapsedLabel`）。
  const featureFiles = listWebSources().filter((file) => file.startsWith('features/'));
  assert.ok(featureFiles.length >= 30, `features/ 下应当有 30 个以上文件，实际 ${featureFiles.length} 个`);

  const offenders: string[] = [];
  const stale: string[] = [];
  for (const file of featureFiles) {
    const program = parseWebSource(file);
    // `setInterval` 与 `window.setInterval` 是同一种东西（`calleePath` 会给出 `window.setInterval`）。
    const intervals = findCalls(program, /(^|\.)setInterval$/);
    const reason = FEATURE_TIMER_ALLOWLIST[file];
    for (const call of intervals) {
      if (reason === undefined) offenders.push(`${file}:${textOf(file, call.callee)}`);
    }
    if (reason !== undefined && intervals.length === 0) stale.push(file);
  }
  assert.deepEqual(offenders, [], 'features/ 里自建 setInterval 必须登记理由：时间显示走 lib/liveClock.ts');
  assert.deepEqual(stale, [], '登记表里的定时器已经没了：把这条登记删掉，别留死权限');

  // 耗时文案的落点：零自建定时器、零自带 `visibilitychange`（全局可见性只由 liveClock 处理）。
  for (const file of ELAPSED_CLOCK_FILES) {
    const program = parseWebSource(file);
    assert.deepEqual(
      findCalls(program, /(^|\.)setInterval$/).map((call) => textOf(file, call.callee)),
      [],
      `${file} 的耗时刷新必须走 lib/liveClock.ts，不许自建定时器`,
    );
    const ownVisibility = findCalls(program, /(^|\.)addEventListener$/).filter(
      (call) => call.arguments?.[0]?.value === 'visibilitychange',
    );
    assert.deepEqual(
      ownVisibility.map((call) => textOf(file, call.callee)),
      [],
      `${file} 不许自己听 visibilitychange：可见性由 liveClock 统一处理`,
    );
  }

  // 正方向：共享时钟真的被接上了（只证明「没有定时器」会漏掉「压根不刷新」这种死法）。
  const elapsed = parseWebSource('features/chat/handoff/useWorkElapsedLabel.ts');
  assert.equal(
    findCalls(elapsed, 'subscribeElapsedMinuteTick').length,
    1,
    'useWorkElapsedLabel 必须订 liveClock 的分钟刻度（只删定时器不订阅 = 永远不刷新）',
  );
});

test('`web/src/app/` 里没有未读轮询了（定时器不许加回来），且 runningBotIds 合并任务与定时运行', () => {
  // D226：这一条现在是**结构性的**「整个 app/ 目录里没有任何定时器」，不是「这四个文件里没有那两个字符串」。
  // 旧写法连正则都只盯 `setInterval(...refreshUnread)`：把轮询挪进 `useEffect` 换个函数名、或改用
  // `setTimeout` 自递归，它全是绿的。现在扫的是 `app/` 下**每一个文件**的每一个调用。
  const appFiles = listWebSources().filter((file) => file.startsWith('app/'));
  assert.ok(appFiles.length >= 4, `app/ 下应当有 4 个以上文件，实际 ${appFiles.length} 个`);

  const intervals: string[] = [];
  const unreadTimers: string[] = [];
  const leftovers: string[] = [];
  for (const file of appFiles) {
    const program = parseWebSource(file);
    // 1) 一个 `setInterval` 都不许有：轮询就是这个形状（`global` 事件的 250ms 去抖用的是 `setTimeout`，那不是轮询）。
    for (const call of findCalls(program, 'setInterval')) intervals.push(`${file}:${textOf(file, call.callee)}`);
    // 2) `setTimeout` 允许（去抖），但**回调里不许出现任何拉未读的调用**。
    for (const call of findCalls(program, 'setTimeout')) {
      const callback = call.arguments?.[0];
      if (callback === undefined) continue;
      const pulls = findAll(callback, 'CallExpression').filter((inner) => /unread/i.test(textOf(file, inner.callee)));
      for (const pull of pulls) unreadTimers.push(`${file}:${textOf(file, pull.callee)}`);
    }
    for (const identifier of findAll(program, 'Identifier', (node) => node.name === 'UNREAD_POLL_MS')) {
      leftovers.push(`${file}:${identifier.start}`);
    }
  }
  assert.deepEqual(intervals, [], 'app/ 里不该有 setInterval：未读只由 SSE 的 activity / connected 事件驱动');
  assert.deepEqual(unreadTimers, [], '定时器里不许拉未读（这就是被摘掉的那个轮询）');
  assert.deepEqual(leftovers, [], 'UNREAD_POLL_MS 这个轮询间隔常量不许加回来');

  assert.equal(
    findCalls(parseWebSource('app/useAppEvents.ts'), 'attachUnreadFeed').length,
    1,
    'SSE 上的未读接线应该在 useAppEvents 里（且只接一次）',
  );
  assert.equal(findCalls(parseWebSource('app/App.tsx'), 'useAppEvents').length, 1, 'App.tsx 必须挂载 useAppEvents');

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

test('useAppEvents 监听 bot_status 与 connected.statuses 以实时同步其他 Bot 状态', () => {
  const eventsProgram = parseWebSource('app/events/systemHandlers.ts');
  const botStatusCalls = findCalls(eventsProgram, 'patchBotStatus');
  assert.equal(botStatusCalls.length, 1, 'bot_status 处理必须用 patchBotStatus 消费 SSE 事件');
  const connectedCalls = findCalls(eventsProgram, 'setBotStatuses');
  assert.equal(connectedCalls.length, 1, 'connected 处理必须用 setBotStatuses 对齐切换/重连后的状态');
  const wiring = readWebSource('app/useAppEvents.ts');
  assert.match(wiring, /es\.addEventListener\('bot_status'/);
  assert.match(wiring, /es\.addEventListener\('connected'/);
});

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
