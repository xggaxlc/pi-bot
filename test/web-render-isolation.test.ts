/**
 * W-c 渲染隔离（07-spec-web-batch2 §2）的三刀，每刀一条可判定的用例。
 *
 * 为什么不用 Profiler / jsdom：本仓库的前端测试基座是 `react-dom/server` 的静态渲染（`test/helpers/web.ts`），
 * 静态标记看不出「提交了几次」。所以三刀分别钉在三处**能判定**的地方：
 *
 * 1. token 级输入到不了列表：把 `partial` / `partialThinking` / `tools` 塞给列表，输出里**一个都不出现**；
 *    同一份输入给 `LiveBubble`，恰好出现一次。重渲染次数 = 0 vs 1，是这条断言在说的事。
 * 2. `MessageRenderer` 的 memo 比较函数：只有正文 / 思考 / 开关 / `bots` 内容变了才返回 false。
 * 3. 行级模型 + 行比较函数：一次「追加一条 entry」/「任务状态更新」里，**没变的行一个都不重画**（纯函数计数）。
 *
 * 不加 jsdom、不加 RTL、不加 Profiler 依赖。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

// ───────────────────────────────────────────────────────────────── 夹具

/** 只写渲染真的读到的字段；fixture 不做成假 store，缺字段就是组件没用到。 */
const BOT: any = { id: 'bot-a', name: '豆见' };
const PEER: any = { id: 'bot-b', name: 'AI对话采集' };

const T0 = 1_700_000_000_000;
let seq = 0;

const entry = (over: Record<string, unknown>): any => {
  seq += 1;
  return {
    id: String(seq),
    conversationId: 'conv-1',
    kind: 'app.chat',
    role: 'user',
    text: '',
    ts: T0,
    seq,
    ...over,
  };
};

const messageList = async (entries: any[], extra: Record<string, unknown> = {}): Promise<any> => {
  const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
  return h(ChatMessageList, {
    entries,
    activeBot: BOT,
    allBots: [BOT, PEER],
    tasks: [],
    liveState: null,
    showTools: true,
    onSelectBot: () => {},
    ...extra,
  });
};

const occurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

// ═════════════════════════════════════════════════ 第一刀：流式气泡搬出列表

test('第一刀：live 的 token 输入（partial / partialThinking / tools）进不了列表', async () => {
  const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');
  assert.ok(ChatMessageList, '列表组件在');

  const entries = [
    entry({ role: 'user', text: '帮我看看构建' }),
    entry({ role: 'assistant', text: '**构建通过了**' }),
  ];

  // 旧形状（今天 SSE 推的整份 live 状态）：列表以前整份吃下去，于是每个 token 都整表重画。
  const html = await renderUi(
    await messageList(entries, {
      liveState: {
        conversationId: 'conv-1',
        running: true,
        partial: 'TOKEN',
        partialThinking: 'THINKTOKEN',
        tools: [{ callId: 'call-1', name: 'bash', status: 'running', output: 'TOOLTOKEN' }],
        compactions: [],
        compactionFailure: null,
      },
    }),
  );

  // 历史行还在（列表照常画 entries）……
  assert.match(html, /帮我看看构建/);
  assert.match(html, /构建通过了/);
  // ……流式正文 / 思考 / 工具输出一个都不在列表里：它们现在只属于 `LiveBubble`。
  assert.equal(occurrences(html, 'TOKEN'), 0, 'partial 不再进列表');
  assert.equal(occurrences(html, 'THINKTOKEN'), 0, 'partialThinking 不再进列表');
  assert.equal(occurrences(html, '执行本地命令'), 0, '这一轮跑过的工具卡不再进列表');
});

test('waitingForUser shows a static prompt rather than an empty streaming bubble', async () => {
  const { LiveBubble } = await importWeb<{ LiveBubble: any }>('features/chat/LiveBubble');
  const html = await renderUi(h(LiveBubble, {
    running: true, waitingForUser: true, partial: '', activeBot: BOT,
    allBots: [BOT], showThinking: true, showTools: true, onSelectBot: () => {},
  }));
  assert.match(html, /等待你的答复/);
  assert.doesNotMatch(html, /data-live-bubble|处理中|animate-pulse/);
  const { narrowChatLiveBanner } = await importWeb<{ narrowChatLiveBanner: (live: any) => any }>('lib/liveBanner');
  assert.equal(narrowChatLiveBanner({ running: true, waitingForUser: true }).running, false);
});

test('第一刀：同一份 token 输入在 LiveBubble 里恰好画一次', async () => {
  const { LiveBubble } = await importWeb<{ LiveBubble: any }>('features/chat/LiveBubble');

  const html = await renderUi(
    h(LiveBubble, {
      running: true,
      partial: 'TOKEN',
      partialThinking: 'THINKTOKEN',
      tools: [{ callId: 'call-1', name: 'bash', status: 'running', output: 'TOOLTOKEN' }],
      activeBot: BOT,
      allBots: [BOT, PEER],
      showThinking: true,
      showTools: true,
      onSelectBot: () => {},
    }),
  );

  assert.equal(occurrences(html, 'TOKEN'), 1, '流式正文画一次');
  assert.equal(occurrences(html, '执行本地命令'), 1, '跑过的工具画一张卡（工具卡的正文默认折着，只断言卡片本身）');

  // 不跑 / 有阻塞压缩时气泡不画（条件原样搬过来的）。
  const { LiveBubble: Bubble } = await importWeb<{ LiveBubble: any }>('features/chat/LiveBubble');
  const idle = await renderUi(
    h(Bubble, { running: false, partial: 'TOKEN', activeBot: BOT, allBots: [BOT], showThinking: true, showTools: false, onSelectBot: () => {} }),
  );
  assert.equal(idle, '', '不跑的时候没有气泡');
  const blocked = await renderUi(
    h(Bubble, {
      running: true,
      partial: 'TOKEN',
      blockingCompaction: true,
      activeBot: BOT,
      allBots: [BOT],
      showThinking: true,
      showTools: false,
      onSelectBot: () => {},
    }),
  );
  assert.equal(blocked, '', '这一轮在等压缩时气泡不画');
});

test('第一刀：列表的 live 指纹只看不随 token 变的那几项', async () => {
  const { chatLiveBannerKey, narrowChatLiveBanner } = await importWeb<{
    chatLiveBannerKey: (live: any) => string;
    narrowChatLiveBanner: (live: any) => any;
  }>('lib/liveBanner');

  const base = {
    conversationId: 'conv-1',
    running: true,
    partial: 'a',
    tools: [] as any[],
    compactions: [{ id: 'c1', trigger: 'threshold', blocking: false, attempt: 1 }],
    compactionFailure: null,
  };

  // 一个 token 过去了：partial / partialThinking / tools / queue / turns 全变，指纹不变 —— 列表不重画。
  const token = {
    ...base,
    partial: 'a much longer partial',
    partialThinking: '想了很久',
    tools: [{ callId: 'c1', name: 'bash', status: 'running', output: 'x' }],
    queue: [{ id: 'q1', text: '排队', mode: 'steer' }],
    turns: 3,
    contextTokens: 12_345,
  };
  assert.equal(chatLiveBannerKey(base), chatLiveBannerKey(token), 'token 级字段不进指纹');
  assert.notEqual(chatLiveBannerKey(base), chatLiveBannerKey({ ...base, running: false }), '跑没跑是列表要看的');
  assert.notEqual(
    chatLiveBannerKey(base),
    chatLiveBannerKey({ ...base, compactions: [{ id: 'c1', trigger: 'overflow', blocking: true, attempt: 1 }] }),
    '压缩换了一条 / 变成阻塞，提示条要换',
  );
  assert.notEqual(
    chatLiveBannerKey(base),
    chatLiveBannerKey({ ...base, compactionFailure: { id: 'c1', trigger: 'threshold', error: 'boom' } }),
    '压缩失败要显示',
  );
  assert.equal(chatLiveBannerKey(undefined), chatLiveBannerKey(null), '没有 live 状态是同一个空指纹');

  // 窄化后的形状：只要的三项，空值归一（`undefined` → `[]` / `null`）。
  assert.deepEqual(narrowChatLiveBanner(null), null);
  const narrow = narrowChatLiveBanner({ conversationId: 'conv-1', running: true, partial: 'x', tools: [] });
  assert.deepEqual(narrow, { running: true, compactions: [], compactionFailure: null });
  assert.equal('partial' in (narrow as any), false, '窄化对象里没有 partial');
});

// ═════════════════════════════════════════════════ 第二刀：MessageRenderer 的 memo

test('第二刀：正文没变就不重画 Markdown —— 只有 content / thinking / 开关 / bots 内容能拆 memo', async () => {
  const { messageRendererPropsEqual } = await importWeb<{
    messageRendererPropsEqual: (prev: any, next: any) => boolean;
  }>('features/chat/MessageRenderer');

  const bots = [{ id: 'bot-a', name: '豆见' }];
  const base = {
    content: '正文',
    thinking: '想了一下',
    showThinking: true,
    isStreaming: false,
    allBots: bots,
    onSelectBot: () => {},
  };

  // 父组件重画：数组和回调都是新对象，但内容一样 → 不重画（返回 true = 跳过）。
  assert.equal(
    messageRendererPropsEqual(base, { ...base, allBots: [{ id: 'bot-a', name: '豆见' }], onSelectBot: () => {} }),
    true,
    'allBots 比内容、onSelectBot 不进比较',
  );

  // 真正影响渲染结果的四样东西：变一个就重画。
  assert.equal(messageRendererPropsEqual(base, { ...base, content: '正文！' }), false, 'content 变了');
  assert.equal(messageRendererPropsEqual(base, { ...base, thinking: '又想了一下' }), false, 'thinking 变了');
  assert.equal(messageRendererPropsEqual(base, { ...base, showThinking: false }), false, 'showThinking 变了');
  assert.equal(messageRendererPropsEqual(base, { ...base, isStreaming: true }), false, 'isStreaming 变了');
  assert.equal(
    messageRendererPropsEqual(base, { ...base, allBots: [{ id: 'bot-a', name: 'AI对话采集' }] }),
    false,
    'bot 改名会改变 @提及药丸，必须重画',
  );

  // 缺省值与显式默认值等价（组件里 `showThinking = true` / `isStreaming = false`）。
  assert.equal(
    messageRendererPropsEqual({ content: 'x' }, { content: 'x', showThinking: true, isStreaming: false }),
    true,
    '缺省值为默认值的 props 不算变化',
  );
});

// ═════════════════════════════════════════════════ 接线钉（源码级）

test('第一刀：气泡不在列表里画 —— 列表源码不再读 partial / partialThinking / tools', () => {
  const list = readWebSource('features/chat/ChatMessageList.tsx');
  assert.equal(list.includes('liveState.partial'), false, '列表不再读 partial');
  assert.equal(list.includes('liveState.partialThinking'), false, '列表不再读 partialThinking');
  assert.equal(list.includes('liveState.tools'), false, '列表不再读 liveState.tools');

  const area = readWebSource('features/chat/ChatArea.tsx');
  const viewport = readWebSource('features/chat/area/ChatViewport.tsx');
  assert.match(area, /<ChatViewport/, 'ChatArea 渲染 ChatViewport');
  assert.match(viewport, /<LiveStreamBubble/, '气泡由 ChatViewport 直接渲染（列表的兄弟）');
  assert.match(area, /narrowChatLiveBanner\(liveState\)/, '列表拿的是窄化对象');
  assert.match(area, /\[liveBannerKey\]/, '窄化对象按内容指纹 memo，否则每渲染都是新对象');
  // T4：token 字段的订阅下沉到叶子，`ChatArea` 与 `ChatViewport` 都不再把 partial / partialThinking / tools 往下传。
  assert.equal(area.includes('partial={liveState'), false, 'ChatArea 不再把 partial 传给气泡');
  assert.equal(area.includes('partialThinking={liveState'), false, 'ChatArea 不再把 partialThinking 传给气泡');
  assert.equal(area.includes('tools={liveState'), false, 'ChatArea 不再把 tools 传给气泡');
  assert.equal(viewport.includes('partial={'), false, 'ChatViewport 不再把 partial 传给气泡');
  assert.equal(viewport.includes('partialThinking={'), false, 'ChatViewport 不再把 partialThinking 传给气泡');
  assert.equal(viewport.includes('tools={'), false, 'ChatViewport 不再把 tools 传给气泡');
  assert.match(
    area,
    /useSlice\(\(state\) => state\.threads\.live, liveControlEqual\)/,
    'ChatArea 按控制面订阅（不是整份 live）',
  );
  const leaf = readWebSource('features/chat/LiveStreamBubble.tsx');
  assert.match(leaf, /useSlice\(selectLiveStream, shallowEqual\)/, '气泡自己订阅流式字段');
  assert.match(leaf, /<LiveBubble/, '叶子只负责把流式字段喂给气泡本体');

  const renderer = readWebSource('features/chat/MessageRenderer.tsx');
  assert.match(
    renderer,
    /export const MessageRenderer = React\.memo\(MessageRendererImpl, messageRendererPropsEqual\)/,
    '第二刀：渲染器外壳走 memo，比较函数同导出',
  );
});

// ═════════════════════════════════════════════ 第三刀：行拆出来 + 行级 memo

/**
 * 一行 props 的装配（与 `ChatMessageList` 的 map 同一套输入）：行模型走组件真实的纯函数，剩下的只有
 * 看板行查找与稳定回调。测的是**比较函数的判定**，也就是 React.memo 真正用的那个结论 ——
 * 数它跳过了多少行，跟数「行渲染函数被调了多少次」是一件事，而且不需要 DOM。
 */
const EMPTY: Record<string, never> = {};
const CALLBACKS = {
  onSelectBot: () => {},
  onSelectTask: () => {},
  onOpenHandoff: () => {},
  onOpenRunsDialog: () => {},
  onOpenLightbox: () => {},
  onOpenBotMessage: () => {},
  onOpenCompaction: () => {},
  onToggleReport: () => {},
  onToggleWorkCard: () => {},
  onContinueWork: () => {},
  onAnswerDecision: () => {},
};

async function rowHarness() {
  const { buildChatEntryRows, chatEntryRowPropsEqual } = await importWeb<{
    buildChatEntryRows: (params: any) => any[];
    chatEntryRowPropsEqual: (prev: any, next: any) => boolean;
  }>('features/chat/ChatEntryRow');
  const { buildWorkCardLayout } = await importWeb<{ buildWorkCardLayout: (entries: any[], tasks: any[]) => any }>(
    'lib/workCard',
  );
  const { stackScheduledReports } = await importWeb<{ stackScheduledReports: (entries: any[]) => any }>(
    'features/chat/lib/scheduled-report-stack',
  );

  const workCardLayout = (entries: any[], tasks: any[]) => buildWorkCardLayout(entries, tasks);
  const reportLayout = (entries: any[]) => stackScheduledReports(entries);

  const propsFor = (params: {
    entries: any[];
    tasks?: any[];
    expanded?: Record<string, boolean>;
    /**
     * 两张聚合视图：父组件各有一个 `useMemo`（`workCards` 看 entries + tasks，`reportStacks` 只看 entries），
     * 所以这里也分开传 —— 不然会把「只改了 tasks」误算成「汇报叠重建了」。
     */
    workCards?: any;
    reportStacks?: any;
  }): any[] => {
    const tasks = params.tasks ?? [];
    const shownEntries = params.entries;
    const workCards = params.workCards ?? workCardLayout(shownEntries, tasks);
    const reportStacks = params.reportStacks ?? reportLayout(shownEntries);
    const rows = buildChatEntryRows({ entries: params.entries, shownEntries, workCards, reportStacks });
    const taskMap = new Map(tasks.map((task: any) => [task.id, task]));
    return rows.map((row) => ({
      entry: row.entry,
      rowKey: row.rowKey,
      workCard: row.workCard,
      hidden: row.hidden,
      reportStack: row.reportStack,
      collapsedIntoPrev: row.collapsedIntoPrev,
      displayTs: row.displayTs,
      task: row.workCard ? taskMap.get(row.workCard.taskId) : taskMap.get(row.entry.taskId ?? ''),
      schedule: undefined,
      activeBot: BOT,
      allBots: [{ ...BOT }, { ...PEER }],
      showThinking: true,
      showTools: true,
      workCardExpanded: row.workCard ? params.expanded?.[row.workCard.taskId] ?? false : undefined,
      reportExpanded: params.expanded?.[row.rowKey] ?? false,
      continuePending: undefined,
      continueError: undefined,
      decisionPending: EMPTY,
      decisionNotices: EMPTY,
      ...CALLBACKS,
    }));
  };

  /** 数「这一批行里有多少行要重画」：新出现的行也算（它没有上一份 props 可跳过）。 */
  const countChanged = (prev: any[], next: any[]): number => changedIndexes(prev, next).length;

  /** 哪些下标要重画（新行也列出来）—— 断言里直接写具体下标，比只比个数更能看清是哪一行。 */
  const changedIndexes = (prev: any[], next: any[]): number[] => {
    const length = Math.max(prev.length, next.length);
    const changed: number[] = [];
    for (let i = 0; i < length; i += 1) {
      if (!prev[i] || !next[i] || !chatEntryRowPropsEqual(prev[i], next[i])) changed.push(i);
    }
    return changed;
  };

  return { propsFor, countChanged, changedIndexes, workCardLayout, reportLayout };
}

/** 一份像真会话的时间线：对话、一张工作卡、一叠定时汇报、工具卡、压缩分隔线。 */
const timeline = (over: { extra?: any } = {}): any[] => {
  const rows: any[] = [
    entry({ role: 'user', text: '帮我看看构建' }),
    entry({ role: 'assistant', text: '**构建通过了**', thinking: '看了一遍日志' }),
    entry({ role: 'user', text: '再跑一次测试' }),
    entry({ role: 'assistant', text: '全部绿。\n\n```ts\nexport const ok = true;\n```' }),
    // 一项工作：派单工具 + note + task-card + 进展 → 4 行折成 1 张卡
    entry({ id: 't1-dispatch', role: 'tool', toolName: 'assign_task', isDispatch: true, taskId: 't1', to: PEER.id, text: '派给 AI对话采集' }),
    entry({ id: 't1-note', role: 'note', taskId: 't1', text: '已派出' }),
    entry({ id: 't1-card', role: 'task-card', taskId: 't1', cardDirection: 'outbound', title: '修构建' }),
    entry({ id: 't1-progress', role: 'work-progress', progressKind: 'progress', taskId: 't1', workId: 't1', text: '正在跑测试' }),
    // 同一计划的连续三次汇报 → 一叠
    entry({ id: 's1-a', role: 'scheduled-report', kind: 'app.scheduled-report', scheduleId: 's1', text: '第一次汇报' }),
    entry({ id: 's1-b', role: 'scheduled-report', kind: 'app.scheduled-report', scheduleId: 's1', text: '第二次汇报' }),
    entry({ id: 's1-c', role: 'scheduled-report', kind: 'app.scheduled-report', scheduleId: 's1', text: '第三次汇报' }),
    entry({ role: 'tool', toolName: 'bash', text: 'npm test', failed: false }),
    entry({ role: 'user', text: '好的' }),
    entry({ role: 'assistant', text: '收尾。' }),
    entry({ role: 'divider', kind: 'app.compaction', text: '## 摘要\n压缩了 20 条' }),
    entry({ role: 'assistant', text: '压缩之后继续。' }),
  ];
  if (over.extra) rows.push(over.extra);
  return rows;
};

const boardTask = (over: Record<string, unknown> = {}): any => ({
  id: 't1',
  title: '修构建',
  status: 'running',
  toBotId: PEER.id,
  fromBotId: BOT.id,
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

/** 基准时间线只建一次：真实 SSE 的 `entries` 事件是 merge，老 entry 对象不会换。 */
const BASE_TIMELINE = timeline();

test('第三刀：行模型是纯函数 —— 同一份 entries 再算一遍，没变的行还是同一个 entry', async () => {
  const { buildChatEntryRows } = await importWeb<{ buildChatEntryRows: (params: any) => any[] }>(
    'features/chat/ChatEntryRow',
  );
  const { buildWorkCardLayout } = await importWeb<{ buildWorkCardLayout: (entries: any[], tasks: any[]) => any }>(
    'lib/workCard',
  );
  const { stackScheduledReports } = await importWeb<{ stackScheduledReports: (entries: any[]) => any }>(
    'features/chat/lib/scheduled-report-stack',
  );

  const entries = timeline();
  const layout = (list: any[]) =>
    buildChatEntryRows({
      entries: list,
      shownEntries: list,
      workCards: buildWorkCardLayout(list, []),
      reportStacks: stackScheduledReports(list),
    });

  const first = layout(entries);
  const second = layout(entries);

  // 一项工作一张卡：4 行折成 1 张卡（其余 3 行 hidden）。
  assert.equal(first.filter((row: any) => row.workCard).length, 1, '只有派单那条是卡片的锚点');
  assert.equal(first.filter((row: any) => row.hidden).length, 5, '3 行折进工作卡 + 2 行折进汇报叠');
  assert.ok(
    first.some((row: any) => row.reportStack && row.reportStack.older.length === 2),
    '三次汇报收成一叠（头 + 此前 2 次）',
  );
  assert.equal(first.length, entries.length, '行模型与 entries 一一对应（画不画由 hidden 说）');

  // 纯函数：同样的输入，同样的 entry 对象；行级字段逐个相等。
  for (let i = 0; i < first.length; i += 1) {
    assert.equal(second[i].entry, first[i].entry, `第 ${i} 行复用同一个 entry 对象`);
    assert.equal(second[i].rowKey, first[i].rowKey);
    assert.equal(second[i].hidden, first[i].hidden);
    assert.equal(second[i].displayTs, first[i].displayTs);
  }

  // 行身份 = entry.id + entry.seq（没有 id 的旧数据退回下标）。
  // rowKey 的分隔符就是 \u0000，这里断言它存在。
  // oxlint-disable-next-line eslint/no-control-regex -- rowKey uses NUL delimiter
  assert.match(first[0].rowKey, /\u0000/, 'rowKey 带上 seq');
  const noId = { ...entries[0], id: '' };
  const noIdRows = layout([noId]);
  assert.equal(noIdRows[0].rowKey, 'idx-0', '没有 id 的旧数据按下标');
});

test('第三刀：同一个 entry 引用不变 → 行不重画（token / 追加 / 任务事件各数一次）', async () => {
  const { propsFor, changedIndexes, workCardLayout, reportLayout } = await rowHarness();
  const { messageRendererPropsEqual } = await importWeb<{ messageRendererPropsEqual: (a: any, b: any) => boolean }>(
    'features/chat/MessageRenderer',
  );

  const entries = BASE_TIMELINE;
  const tasks = [boardTask()];
  const workCards = workCardLayout(entries, tasks);
  const reportStacks = reportLayout(entries);
  const before = propsFor({ entries, tasks, workCards, reportStacks });
  assert.equal(before.length, 16, '夹具 16 行');

  // ① 一个 token 过去了：live 变化不再进列表，行 props 一个都不变。
  //    改前：`liveState` 整份换 identity → 列表重画 → 16 行全画（16/16）。
  assert.deepEqual(
    changedIndexes(before, propsFor({ entries, tasks, workCards, reportStacks })),
    [],
    'token 级更新：0 行重画',
  );

  // ② 时间线追加一条 assistant 消息（SSE 的 `entries` 事件是 merge，老 entry **对象不变**）：
  //    只有新那一行 + 两张聚合视图（工作卡锚点、汇报叠的头）会重建，**其它 13 行一个不动**。
  //    改前：16 行全画（内联 map 没有 memo 边界）。
  const appended = [...entries, entry({ role: 'assistant', text: '又一条' })];
  const afterAppend = propsFor({ entries: appended, tasks });
  assert.equal(afterAppend.length, 17);
  assert.deepEqual(
    changedIndexes(before, afterAppend),
    [4, 10, 16],
    '追加一条：新行 + 工作卡锚点 + 汇报叠的头（改前 17/17）',
  );

  // ③ 任务 SSE：`tasks` 换数组 → 工作卡视图重建。只有**带这个 taskId 的行**（4–7）+ 卡片锚点要重画，
  //    对话 / 定时汇报 / 工具卡都不动。改前：16 行全画。
  const taskDone = [boardTask({ status: 'completed', updatedAt: T0 + 1000 })];
  const afterTask = propsFor({ entries, tasks: taskDone, reportStacks });
  assert.deepEqual(changedIndexes(before, afterTask), [4, 5, 6, 7], '任务状态更新：只有这张卡的那 4 行');

  // ① / ② / ③ 里没重画的行里的 Markdown：`MessageRenderer` 的比较函数同样全部跳过。
  //    改前：每次父组件重画，每条 assistant 正文都重新解析一遍 markdown（夹具 4 条 → 4/4）。
  const rendererProps = (list: any[]) =>
    list
      .filter((row) => row.entry.role === 'assistant' && row.entry.text)
      .map((row) => ({
        content: row.entry.text,
        thinking: row.entry.thinking,
        showThinking: true,
        isStreaming: false,
        allBots: [{ ...BOT }, { ...PEER }],
      }));
  const renderersBefore = rendererProps(before);
  assert.equal(renderersBefore.length, 4, '夹具里 4 条有正文的 assistant 消息');
  const rerenderedMarkdown = (next: any[]) =>
    rendererProps(next).filter((prev, index) => !messageRendererPropsEqual(prev, rendererProps(next)[index])).length;
  assert.equal(rerenderedMarkdown(afterAppend), 0, '追加一条消息：历史 4 条 Markdown 一条都不重解析');
  assert.equal(rerenderedMarkdown(afterTask), 0, '任务事件：Markdown 也不重解析');
});

test('第三刀：行比较函数的判定面（什么变了才重画）', async () => {
  const { chatEntryRowPropsEqual } = await importWeb<{
    chatEntryRowPropsEqual: (prev: any, next: any) => boolean;
  }>('features/chat/ChatEntryRow');
  const { propsFor } = await rowHarness();
  const rows = propsFor({ entries: timeline(), tasks: [boardTask()] });
  const target = rows[4]; // 工作卡锚点（派单工具那条）
  assert.ok(target.workCard, '这一行是工作卡');

  assert.equal(chatEntryRowPropsEqual(target, { ...target }), true, '同一行、同样的 props：跳过');
  assert.equal(
    chatEntryRowPropsEqual(target, { ...target, allBots: [{ ...BOT }, { ...PEER }] }),
    true,
    'allBots 比内容：内容相同的新数组不拆 memo',
  );
  assert.equal(
    chatEntryRowPropsEqual(target, { ...target, onToggleWorkCard: () => {} }),
    false,
    '回调身份变了要重画（所以父组件必须 useCallback）',
  );
  assert.equal(chatEntryRowPropsEqual(target, { ...target, decisionPending: { x: true } }), false, '决定卡在飞态变了');
  assert.equal(chatEntryRowPropsEqual(target, { ...target, task: boardTask({ status: 'completed' }) }), false, '看板行变了');
  assert.equal(chatEntryRowPropsEqual(target, { ...target, hidden: true }), false, '折进卡片 / 叠了');

  // entry 对象换了就重画：快照重解析、决定卡补丁都会给出新对象，不能拿 id + seq 猜内容没变。
  const patched = { ...target, entry: { ...target.entry, text: '补丁后的正文' } };
  assert.equal(chatEntryRowPropsEqual(target, patched), false, '同一行但 entry 换了对象（补丁）');

  // 换了一行（id / seq 不同）：必须重画。
  assert.equal(
    chatEntryRowPropsEqual(target, { ...target, entry: { ...target.entry, seq: target.entry.seq + 1 } }),
    false,
  );
  assert.equal(chatEntryRowPropsEqual(target, { ...target, rowKey: 'other' }), false, '行 key 变了（旧数据换下标）');
});

test('第三刀：接线 —— 列表按行模型渲染，行体不在列表里', () => {
  const list = readWebSource('features/chat/ChatMessageList.tsx');
  assert.match(list, /buildChatEntryRows\(\{/, '行模型由纯函数算');
  assert.match(list, /<ChatEntryRow/, '列表只拼 props');
  assert.match(list, /chatEntryRowKey|row\.rowKey/, '行 key 来自行身份');

  const row = readWebSource('features/chat/ChatEntryRow');
  assert.match(row, /React\.memo\(function ChatEntryRow/, '行是 memo 组件');
  assert.match(row, /export function chatEntryRowPropsEqual/, '比较函数导出（测试直接跑）');
  assert.match(row, /prev\.entry\.id !== next\.entry\.id \|\| prev\.entry\.seq !== next\.entry\.seq/, '行身份 = id + seq');
});

test('ChatEntryRow 拆分后各分支静态渲染行为不变', async () => {
  const { ChatEntryRow } = await importWeb<{ ChatEntryRow: any }>('features/chat/ChatEntryRow');
  const { propsFor } = await rowHarness();

  const entries = [
    entry({ role: 'user', text: '用户提问正文' }),
    entry({ role: 'assistant', text: '助手回复正文', error: '模型超时' }),
    entry({ role: 'work-progress', progressKind: 'blocked', text: '等待环境就绪' }),
    entry({ role: 'bot-message', kind: 'app.bot-message', from: BOT.id, to: PEER.id, text: '请帮我核对' }),
    entry({ role: 'task-card', taskId: 't-card', cardDirection: 'outbound', to: PEER.id, title: '核对账单', status: 'running' }),
    entry({ role: 'divider', kind: 'app.compaction', text: '## 摘要\n已压缩' }),
  ];

  const rows = propsFor({ entries });
  const htmls = await Promise.all(rows.map((props) => renderUi(h(ChatEntryRow, props))));

  assert.ok(htmls[0]!.includes('用户提问正文'));
  assert.ok(htmls[1]!.includes('模型调用失败') && htmls[1]!.includes('模型超时'));
  assert.ok(htmls[2]!.includes('卡住了') && htmls[2]!.includes('等待环境就绪'));
  assert.ok(htmls[3]!.includes('已发消息给') && htmls[3]!.includes(PEER.name));
  // 带 taskId 的 task-card 在 buildWorkCardLayout 下折成 WorkCardRow；不传 workCard 时直接走 TaskCardEntryRow。
  assert.ok(htmls[4]!.includes('核对账单'));
  const standaloneCardHtml = await renderUi(h(ChatEntryRow, { ...rows[4]!, workCard: undefined }));
  assert.ok(standaloneCardHtml.includes('派发任务给') && standaloneCardHtml.includes('核对账单'));
  assert.ok(htmls[5]!.includes('上下文已压缩 · 查看摘要'));

  const hiddenHtml = await renderUi(h(ChatEntryRow, { ...rows[0]!, hidden: true }));
  assert.equal(hiddenHtml, '', 'hidden 行不渲染');
});

test('第四刀：流式隔离贯穿 App / Sidebar / 动作 hook，不再每 token 失效整张时间线', () => {
  const app = readWebSource('app/App.tsx');
  assert.equal(
    app.includes('useSlice((state) => state.threads.live)'),
    false,
    'App 不得订阅整个 state.threads.live，否则每个流式 token 都会重画整棵 App 树',
  );
  assert.match(app, /useSlice\(\(state\) => Boolean\(state\.threads\.live\?\.running && !state\.threads\.live\.waitingForUser\)\)/, 'App 只订阅粗粒度 isLiveRunning');
  assert.match(app, /const handleSelectBot = useCallback/, 'App 传给 ChatArea/Sidebar 的回调必须用 useCallback 稳定');
  assert.match(app, /const topicsPanel = useMemo/, 'topicsPanel 必须 useMemo 稳定');

  const threadActions = readWebSource('app/useThreadActions.ts');
  for (const name of ['handleSendMessage', 'handleSteerQueue', 'handleCancelQueue', 'handleEditQueue', 'handleInterruptQueue', 'handleResetThread', 'handleAbortThread', 'handleDecideApproval']) {
    assert.match(threadActions, new RegExp(`const ${name} = useCallback`), `${name} 必须用 useCallback 固定引用`);
  }

  const botActions = readWebSource('app/useBotActions.ts');
  for (const name of ['handleCreateBot', 'handleMoveBot', 'handleDeleteBot', 'handleUpdateBot']) {
    assert.match(botActions, new RegExp(`const ${name} = useCallback`), `${name} 必须用 useCallback 固定引用`);
  }

  const sidebar = readWebSource('features/sidebar/Sidebar.tsx');
  assert.match(sidebar, /export const Sidebar: React\.FC<SidebarProps> = React\.memo\(/, 'Sidebar 外壳走 React.memo');

  const list = readWebSource('features/chat/ChatMessageList.tsx');
  assert.match(list, /useMemo\(\s*\(\) =>\s*buildChatEntryRows\(/, 'buildChatEntryRows 必须包在 useMemo 里');
  assert.equal(list.includes('rows.slice(idx + 1)'), false, '禁止在 rows.map 内做 O(N^2) rows.slice(idx + 1) 扫描');
});

test('第四刀行为验证：只有最后一条可见行的过程组头部显示「处理中」（turnStreaming），末尾含隐藏行也不丢失', async () => {
  const entries = [
    entry({ role: 'user', text: '第一轮问题' }),
    entry({ role: 'tool', toolName: 'bash', text: 'ls -la', status: 'done' }),
    entry({ role: 'assistant', text: '第一轮回答' }),
    entry({ role: 'user', text: '第二轮问题' }),
    entry({ role: 'tool', toolName: 'read', text: 'README.md', status: 'done' }),
    // 第二条连续 tool 会被收进上一条过程组（anchors 在 idx=4，idx=5 的 hidden=true），
    // 因此 lastVisibleRowIdx === 4 < rows.length - 1，直接检验 idx >= lastVisibleRowIdx
    entry({ role: 'tool', toolName: 'bash', text: 'pwd', status: 'done' }),
  ];

  // blocking 压缩期间 deferTrailingProcess=false，过程组留在列表内并携带 turnHeader.streaming
  const html = await renderUi(
    await messageList(entries, {
      liveState: {
        conversationId: 'conv-1',
        running: true,
        partial: '',
        tools: [],
        compactions: [{ id: 'c-1', status: 'running', blocking: true }],
        compactionFailure: null,
      },
    }),
  );

  // 两个过程组都渲染了，但只有最后一条可见过程组（idx=4）带 turnStreaming（「处理中」脉冲标记）；
  // 若写成 idx > lastVisibleRowIdx，计数会变成 0；若未限制最后一条，计数会变成 2。
  assert.equal(occurrences(html, '<span>处理中</span>'), 1, '只有最后一条可见行 turnStreaming 为真');
});

test('第四刀行为验证：live.partial 流式 token 更新不会触发只订阅 running 的父组件与 memo 子列表重渲染', async () => {
  const { store, resetStore } = await importWeb<{
    store: { get: () => any; set: (fn: (s: any) => any) => void };
    resetStore: () => void;
  }>('store/state');
  const { chatEntryRowPropsEqual } = await importWeb<{
    chatEntryRowPropsEqual: (a: any, b: any) => boolean;
  }>('features/chat/ChatEntryRow');
  const { propsFor } = await rowHarness();

  resetStore();
  try {
    // 模拟 App.tsx / Sidebar 的粗粒度 selector：只关心 Boolean(state.threads.live?.running)
    const selectIsLiveRunning = (state: any) => Boolean(state.threads.live?.running);
    let lastSelected = selectIsLiveRunning(store.get());
    let parentRenderCount = 0;
    let childListRenderCount = 0;

    const baseEntries = [
      entry({ role: 'user', text: '请开始流式输出' }),
      entry({ role: 'assistant', text: '好的' }),
    ];
    let prevRowProps = propsFor({ entries: baseEntries });

    const unsubscribe = store.subscribe(() => {
      const nextSelected = selectIsLiveRunning(store.get());
      if (Object.is(lastSelected, nextSelected)) return;
      lastSelected = nextSelected;
      parentRenderCount += 1;
      const nextRowProps = propsFor({ entries: baseEntries });
      const allRowsMemoHit = nextRowProps.every((next, i) => chatEntryRowPropsEqual(prevRowProps[i]!, next));
      if (!allRowsMemoHit) childListRenderCount += 1;
      prevRowProps = nextRowProps;
    });

    try {
      // 1. 回合启动（running: false -> true）：粗粒度状态变化 1 次
      store.set((state: any) => ({
        ...state,
        threads: {
          ...state.threads,
          live: { conversationId: 'conv-1', running: true, partial: '', tools: [] },
        },
      }));
      assert.equal(parentRenderCount, 1, 'running 启动触发 1 次粗粒度更新');
      assert.equal(childListRenderCount, 0, 'entries 与稳定回调未变，ChatEntryRow memo 全部命中（0 次重画）');

      // 2. 连续推送 5 个流式 token（partial / partialThinking / tools 变化，running 保持 true）
      for (const token of ['H', 'He', 'Hel', 'Hell', 'Hello']) {
        store.set((state: any) => ({
          ...state,
          threads: {
            ...state.threads,
            live: {
              ...state.threads.live,
              running: true,
              partial: token,
              partialThinking: `think-${token}`,
            },
          },
        }));
      }
      assert.equal(parentRenderCount, 1, 'partial 流式 token 更新期间父树重渲染次数为 0');
      assert.equal(childListRenderCount, 0, 'partial 流式 token 更新期间 ChatMessageList/Row 重渲染次数为 0');
    } finally {
      unsubscribe();
    }
  } finally {
    resetStore();
  }
});


// ═════════════════════════════════════════════════ 第四刀（T4）：token 订阅下沉到气泡叶子

/**
 * T4 的判据全是**纯函数**判定：`liveControlEqual` 是 `useSlice` 的比较函数，`shallowEqual` 是叶子那层的。
 * 两者都说「相等」⇒ `useSyncExternalStore` 不会把订阅者拉进渲染 —— 「重渲染 0 次」就是这两条断言在说的事，
 * 不需要 Profiler，也不需要 jsdom（本仓库前端测试基座只有 `react-dom/server`）。
 */
test('T4：控制面比较函数只放过 token 级字段 —— 一个 token 不换 identity', async () => {
  const { liveControlEqual } = await importWeb<{ liveControlEqual: (a: any, b: any) => boolean }>('lib/liveBanner');

  const base = {
    conversationId: 'conv-1',
    running: true,
    partial: 'a',
    partialThinking: 'think-a',
    tools: [{ callId: 'c1', name: 'bash', status: 'running' }],
    nestedTools: [],
    queue: [],
    turns: 2,
    maxTurns: 200,
    contextTokens: 12_000,
    contextWindow: 100_000,
    compactions: [],
    compactionFailure: null,
  };

  // 一个 token：只有流式四件套变，控制面一个字段都没动 → 相等（`ChatArea` 不重画）。
  assert.equal(
    liveControlEqual(base, {
      ...base,
      partial: 'a much longer partial',
      partialThinking: 'think-a plus',
      tools: [{ callId: 'c1', name: 'bash', status: 'done' }],
      nestedTools: [{ callId: 'n1', name: 'read', status: 'running' }],
    }),
    true,
    'token 级字段不进控制面',
  );

  // 每个控制面字段单独变一次 → 必须判不等（漏一个就是父组件显示旧值）。
  const controlMutations: Array<[string, any]> = [
    ['conversationId', { ...base, conversationId: 'conv-2' }],
    ['running', { ...base, running: false }],
    ['waitingForUser', { ...base, waitingForUser: true }],
    ['queue', { ...base, queue: [{ id: 'q1', text: '排队', mode: 'steer' }] }],
    ['todos', { ...base, todos: [{ id: 't1', text: '待办', status: 'pending' }] }],
    ['followUps', { ...base, followUps: [{ id: 'f1', fireAt: 1 }] }],
    ['turns', { ...base, turns: 3 }],
    ['maxTurns', { ...base, maxTurns: 100 }],
    ['contextTokens', { ...base, contextTokens: 12_001 }],
    ['contextWindow', { ...base, contextWindow: 200_000 }],
    ['cacheReadTokens', { ...base, cacheReadTokens: 900 }],
    ['cacheHitRatio', { ...base, cacheHitRatio: 0.5 }],
    ['ttftMs', { ...base, ttftMs: 120 }],
    ['tokensPerSecond', { ...base, tokensPerSecond: 40.2 }],
    ['model', { ...base, model: { provider: 'p', modelId: 'm' } }],
    ['thinkingLevel', { ...base, thinkingLevel: 'high' }],
    ['compactions', { ...base, compactions: [{ id: 'c1', trigger: 'threshold', blocking: true }] }],
    ['compactionFailure', { ...base, compactionFailure: { id: 'c1', trigger: 'threshold', error: 'boom' } }],
    ['failure', { ...base, failure: 'provider_error: boom' }],
  ];
  for (const [name, next] of controlMutations) {
    assert.equal(liveControlEqual(base, next), false, `${name} 变了必须判不等`);
  }

  // 服务端每帧都是新对象 / 新数组：内容一样时必须判等，否则这条比较函数等于没写。
  assert.equal(
    liveControlEqual(base, JSON.parse(JSON.stringify(base))),
    true,
    '内容相同的新对象（每帧都是这个形状）判等',
  );
  assert.equal(
    liveControlEqual({ ...base, queue: [{ id: 'q1' }] }, { ...base, queue: [{ id: 'q1' }] }),
    true,
    '数组内容相同判等（不是比引用）',
  );
  assert.equal(liveControlEqual(base, { ...base, unknownFutureField: 1 }), false, '新字段默认算控制面（排除法）');

  // null / undefined 的边界：两者都不是 live 状态，等同于同一个空值。
  assert.equal(liveControlEqual(null, null), true);
  assert.equal(liveControlEqual(undefined, undefined), true);
  assert.equal(liveControlEqual(null, base), false);
  assert.equal(liveControlEqual(base, null), false);
});

test('T4：LiveStreamBubble 的订阅切片只有流式四件套，且浅比较能压住同内容的新帧', async () => {
  const { store, resetStore } = await importWeb<{
    store: { get: () => any; set: (fn: (s: any) => any) => void };
    resetStore: () => void;
  }>('store/state');
  const { shallowEqual } = await importWeb<{ shallowEqual: (a: any, b: any) => boolean }>('store/useStore');
  const { liveControlEqual } = await importWeb<{ liveControlEqual: (a: any, b: any) => boolean }>('lib/liveBanner');

  resetStore();
  try {
    // 叶子与父组件用的是同一份 store：一个 token 帧里，父组件的比较函数说「没变」，
    // 叶子的比较函数说「变了」—— 两者合起来正好是「tokoken 只重画气泡」。
    const withPartial = (partial: string, tools: any[]) => ({
      ...store.get(),
      threads: {
        ...store.get().threads,
        live: { conversationId: 'conv-1', running: true, partial, partialThinking: '', tools },
      },
    });
    store.set(() => withPartial('a', []));
    const first = store.get().threads.live;
    store.set(() => withPartial('ab', [{ callId: 'c1', name: 'bash', status: 'running' }]));
    const second = store.get().threads.live;

    assert.equal(liveControlEqual(first, second), true, '父组件：一个 token 不重画');
    const fields = (live: any) => ({
      partial: live?.partial ?? '',
      partialThinking: live?.partialThinking,
      tools: live?.tools,
      nestedTools: live?.nestedTools,
    });
    assert.equal(shallowEqual(fields(first), fields(second)), false, '气泡：一个 token 要重画');

    // 浅比较只比第一层（`store/useStore.ts` 的 `shallowEqual`）：引用没换的字段一律判等。
    // 这就是「`store` 因别的原因通知了、但流式四样都没换」时的判据 —— 气泡不动。
    const same = fields(second);
    assert.equal(shallowEqual(same, { ...same }), true, '字段引用全同 → 判等，气泡不重画');
    assert.equal(
      shallowEqual(same, { ...same, partial: 'abc' }),
      false,
      '正文长了一个字符 → 判不等（这正是要的那一次重画）',
    );
    // 数组内容相同但换了 identity 仍判不等：那是**一次**重画，不是「快照一直在变」——
    // `useSlice` 的 `eq` 只负责把相等的快照压回上一次的引用，不做深比较（深比较留给父组件的
    // `liveControlEqual`，那边每帧都要跑）。
    assert.equal(
      shallowEqual(same, { ...same, tools: [{ callId: 'c1', name: 'bash', status: 'running' }] }),
      false,
      '新数组 identity → 判不等，重画一次',
    );

    const leaf = readWebSource('features/chat/LiveStreamBubble.tsx');
    for (const field of ['partial', 'partialThinking', 'tools', 'nestedTools']) {
      assert.ok(leaf.includes(`${field}: live.${field}`), `叶子订阅 ${field}`);
    }
    assert.equal(/live\.(queue|todos|contextTokens|compactions|running)/.test(leaf), false, '叶子不订阅控制面字段');
  } finally {
    resetStore();
  }
});

test('T4：贴底滚动不再挂在「父组件为 token 重画」上 —— 提交信号 + ResizeObserver 直接驱动', () => {
  // 贴底实现拆在 hook 与同目录的 intent 模块里（行数棘轮）：两处一起看，断言意图不变。
  const scroll =
    readWebSource('features/chat/area/useChatScrollFollow.ts')
    + readWebSource('features/chat/area/useChatScrollFollowIntent.ts');
  // 不再吃整份 liveState（那是 token 级输入），只吃控制面布尔。
  assert.equal(/liveState\?\./.test(scroll), false, 'hook 不再直接读 liveState 的字段');
  assert.equal(/liveState: LiveStateView/.test(scroll), false, 'hook 的入参不再有整份 liveState');
  assert.match(scroll, /subscribeStreamContentChanged\(/, '订阅「流式内容已提交」的信号（本帧绘制前贴底）');
  assert.match(scroll, /new ResizeObserver\(/, '尺寸变化（视口 + 异步布局）也直接驱动贴底');
  assert.match(
    scroll,
    /const stickToBottomIfFollowing = useCallback\(\(\) => \{\s*if \(!followingRef\.current\) return;/,
    '脱离跟随后绝不把人拉回底部',
  );

  // 信号必须在 `useLayoutEffect` 里发：store 回调早于提交（读到旧高度），rAF 晚于绘制（用户先看到跳动）。
  const leaf = readWebSource('features/chat/LiveStreamBubble.tsx');
  assert.match(leaf, /useIsomorphicLayoutEffect\(\(\) => \{/, '叶子在 layout effect（SSR 下退化成 effect）里发信号');
  assert.match(leaf, /notifyStreamContentChanged\(\)/, '叶子真的发信号');
  assert.equal(
    /store\.subscribe\(/.test(scroll),
    false,
    '贴底不再依赖 store 订阅（那是提交前的高度，会少滚一截）',
  );

  // 连「在跑」这个布尔都不再需要：贴底已经和父组件的渲染彻底解耦。
  assert.equal(/\.liveState\b/.test(scroll), false, 'hook 不再持有任何 live 输入');
});
