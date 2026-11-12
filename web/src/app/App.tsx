import React, { lazy, Suspense, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Sidebar } from '../features/sidebar/Sidebar';
import { ChatArea } from '../features/chat/ChatArea';
import { orderEntries } from '../lib/entryOrder';
import {
  beginTranscriptSwitch,
  loadTranscript,
  nextTranscriptState,
  type TranscriptState,
} from '../lib/transcriptLoad';
import {
  CATCH_UP_MAX_PAGES,
  applyTranscriptEntries,
  applyTranscriptLoad,
  catchUpPath,
  transcriptWatermark,
} from '../lib/transcriptSync';
import { avatarDiffers } from '../lib/avatar';
import { TooltipProvider } from '../components/Tooltip';
import { ModalSkeleton } from '../ui/ModalSkeleton';
import {
  api,
  cancelScheduleRun,
  createSchedule,
  deleteSchedule,
  postMessage,
  renameGroup,
  runScheduleNow,
  updateSchedule,
  type ScheduleDraftPayload,
} from '../lib/api';
import { classifyFile, displayMessage } from '../lib/attachments';
import { patchApprovalStatus, upsertApproval, upsertTask } from '../lib/boardUpsert';
import { deleteBot } from '../lib/botData';
import { useHashRoute } from './useHashRoute';
import { normalizeForCompare, reduceScheduleEvent } from '../store/reducers';
import type { SettingsTab } from '../store/route';
import {
  actions,
  applyUnreadRows,
  hydrateUnread,
  markActiveBotRead,
  pruneUnreadBots,
  store,
} from '../store/state';
import { useSlice } from '../store/useStore';
import type { UnreadRow } from '../lib/unread';
import { attachUnreadFeed } from '../lib/unreadFeed';
import {
  BotAvatar,
  BotConfig,
  BotGroup,
  ThreadEntry,
  LiveStateView,
  BoardTask,
  ScheduledTask,
  ApprovalRequest,
  BootstrapData,
  BotTemplateSummary,
  CompactionPolicy,
  ModelInfo,
  SendMode,
  Topic,
  TopicsPayload,
} from '../types';

function releaseTempMedia(item: ThreadEntry) {
  for (const attachment of item.attachments ?? []) {
    if (attachment.url.startsWith('blob:')) URL.revokeObjectURL(attachment.url);
  }
}

/*
 * 拆包：重的弹窗改成按需加载（W-b，07-web-perf F3）。
 *
 * 两条约束，少一条就白拆：
 * 1. `React.lazy` 只在**第一次真正渲染**时才去下载 chunk —— 所以下面每个懒弹窗都改成「`open` 时才挂载」，
 *    否则一进页面就把所有 chunk 全拉下来（体积没省，还多了一轮并行请求）。
 * 2. 每次挂载都要包一层 `<Suspense>`，fallback 用 `ModalSkeleton`（同形态遮罩 + 居中卡片），不能白屏。
 *
 * 用 `.then((m) => ({ default: m.X }))` 而不是给每个组件文件加 default export：组件保持具名导出，
 * 现有 import（含测试）不受影响，chunk 名也仍然从模块文件名推出来（`SettingsModal-<hash>.js`）。
 */
const SettingsModal = lazy(() => import('../features/settings/SettingsModal').then((m) => ({ default: m.SettingsModal })));
const EditBotModal = lazy(() => import('../components/EditBotModal').then((m) => ({ default: m.EditBotModal })));
const CreateBotModal = lazy(() => import('../components/CreateBotModal').then((m) => ({ default: m.CreateBotModal })));
const CloneBotModal = lazy(() => import('../components/CloneBotModal').then((m) => ({ default: m.CloneBotModal })));
// 首屏还债第二轮：分组命名弹窗只有点了「新建 / 重命名分组」才会出现（perf/web-headroom）。
const GroupNameModal = lazy(() =>
  import('../components/GroupNameModal').then((m) => ({ default: m.GroupNameModal })),
);

// 乐观去重的规则（`normalizeForCompare` / `textsMatch` / `TEMP_ENTRY_TTL_MS`）住在 `store/reducers.ts`：
// entries 合并与发送失败回滚用的是同一套，抽出去才能被 node 单测盯住（W-f PR3）。

/**
 * SSE 的 `data` 是 JSON。坏一条事件不能让整条连接失效（与各 handler 里的 `try/catch` 一致：记下来、跳过）。
 * `task` / `approval` / `approval_resolved` 现在都按 payload 合并本地状态，所以需要一个共用的解析入口。
 */
function parseEventData<T>(event: MessageEvent, name: string): T | null {
  try {
    return JSON.parse(event.data) as T;
  } catch (err) {
    console.error(`Error parsing ${name} event:`, err);
    return null;
  }
}

// 压缩策略的默认值跟着 store 走了（`web/src/store/state.ts` 的 `DEFAULT_COMPACTION`）：首屏默认值只在一处定义。

/** 与 `useState` 的 setter 同形：store 驱动的字段也允许「传值」和「传函数」两种写法。 */
type Setter<T> = T | ((prev: T) => T);

// 未读的行（`/api/unread` 与 `activity` 事件同形）在 `lib/unread.ts`；接线在 `lib/unreadFeed.ts`。
// 这里**没有**轮询间隔：W-n 把那条定时器摘掉了，空闲时 `/api/unread` 的请求数是 0。

/**
 * 发送失败时按服务端错误码给文案（G-14，D152）。码在后端定，文案在前端定：一句中文 + 下一步做什么。
 * 没有码的错误还是「发送失败」+ 后端原文，不会被吞。
 */
const SEND_ERROR_MESSAGES: Record<string, string> = {
  no_model: '还没有可用的模型。请先在「设置 → 模型厂商」里添加一个，再发消息。',
};

export default function App() {
  // ------------------------------------------------------------------ store（W-f PR3）
  // 会话、时间线、壳层开合都在 `web/src/store/state.ts`：这里只订阅，组件里不再有第二份（§2.3 禁止双写）。
  // 读：`useSlice` 的 selector 只返回片上已有引用或标量（禁止 filter / map，否则快照每次都变）。
  // 写：下面的 `set*` 形状与 `useState` 的 setter 一致（传值或传函数），所以调用点保持原样。
  const bots = useSlice((state) => state.session.bots);
  const groups = useSlice((state) => state.session.groups);
  const availableModels = useSlice((state) => state.session.models);
  const botStatuses = useSlice((state) => state.session.statuses);
  const activeBotId = useSlice((state) => state.session.activeBotId);
  const conversationId = useSlice((state) => state.threads.conversationId);
  const topics = useSlice((state) => state.threads.topics);
  const topicsTruncated = useSlice((state) => state.threads.topicsTruncated);
  const topicsLoading = useSlice((state) => state.threads.topicsLoading);
  const topicsError = useSlice((state) => state.threads.topicsError);
  const entries = useSlice((state) => state.threads.entries);
  // 当前话题比一轮返回的上限长：主窗口只显示最近 N 条，顶部要说明「更早的未加载」（不静默截断）。
  const transcriptTruncated = useSlice((state) => state.threads.truncated);
  // 切 Bot 时这段正文本的加载态：加载中不能显示上一个 Bot 的记录，也不能显示「还没有消息」空态。
  const transcript = useSlice((state) => state.threads.transcript);
  const liveState = useSlice((state) => state.threads.live);
  const mobileMenuOpen = useSlice((state) => state.ui.mobileMenuOpen);
  const focusSchedulesSeq = useSlice((state) => state.ui.focusSchedulesSeq);
  const settingsTab = useSlice((state) => state.ui.settingsTab);
  /** 设置开着 = hash 里有 `settings/:tab`（§3.2：开合由路由决定，不再是第二个 boolean）。 */
  const settingsOpen = settingsTab !== null;

  const setBots = (next: Setter<BotConfig[]>) =>
    actions.session((session) => ({ ...session, bots: typeof next === 'function' ? next(session.bots) : next }));
  const setGroups = (next: Setter<BotGroup[]>) =>
    actions.session((session) => ({ ...session, groups: typeof next === 'function' ? next(session.groups) : next }));
  const setAvailableModels = (next: Setter<ModelInfo[]>) =>
    actions.session((session) => ({ ...session, models: typeof next === 'function' ? next(session.models) : next }));
  const setBotStatuses = (next: Record<string, string>) => actions.session((session) => ({ ...session, statuses: next }));
  const setActiveBotId = (next: string | null) =>
    actions.session((session) => (session.activeBotId === next ? session : { ...session, activeBotId: next }));
  const setConversationId = (next: string | null) =>
    actions.threads((threads) => (threads.conversationId === next ? threads : { ...threads, conversationId: next }));
  const setEntries = (next: Setter<ThreadEntry[]>) =>
    actions.threads((threads) => {
      const value = typeof next === 'function' ? next(threads.entries) : next;
      return value === threads.entries ? threads : { ...threads, entries: value };
    });
  const setTranscriptTruncated = (next: boolean) =>
    actions.threads((threads) => (threads.truncated === next ? threads : { ...threads, truncated: next }));
  const setTranscript = (next: Setter<TranscriptState>) =>
    actions.threads((threads) => ({ ...threads, transcript: typeof next === 'function' ? next(threads.transcript) : next }));
  const setLiveState = (next: Setter<LiveStateView | null>) =>
    actions.threads((threads) => {
      const value = typeof next === 'function' ? next(threads.live) : next;
      return value === threads.live ? threads : { ...threads, live: value };
    });
  const setTopics = (next: Topic[]) => actions.threads((threads) => ({ ...threads, topics: next }));
  const setTopicsTruncated = (next: boolean) => actions.threads((threads) => ({ ...threads, topicsTruncated: next }));
  const setTopicsLoading = (next: boolean) => actions.threads((threads) => ({ ...threads, topicsLoading: next }));
  const setTopicsError = (next: string) => actions.threads((threads) => ({ ...threads, topicsError: next }));
  const setMobileMenuOpen = (next: boolean) =>
    actions.ui((ui) => (ui.mobileMenuOpen === next ? ui : { ...ui, mobileMenuOpen: next }));
  const setFocusSchedulesSeq = (next: Setter<number>) =>
    actions.ui((ui) => ({ ...ui, focusSchedulesSeq: typeof next === 'function' ? next(ui.focusSchedulesSeq) : next }));
  /** 设置页签：`null` = 关着。开就是设页签（store → hash 的同步 effect 会把它写进地址栏）。 */
  const setSettingsTab = (next: SettingsTab | null) =>
    actions.ui((ui) => (ui.settingsTab === next ? ui : { ...ui, settingsTab: next }));
  const setSettingsOpen = (next: boolean) => {
    if (!next) setSettingsTab(null);
  };

  // hash ⇄ store（`web/src/app/useHashRoute.ts`）：刷新后仍停在同一个 Bot / 设置页签 / 工作详情，链接可分享。
  useHashRoute();
  // 看板 / 审批已经进 store（W-f PR2，`docs/archive/refactor/07-spec-web-store.md` §2.3）：App 里不再留第二份，也不许双写。
  // 下面三个 `write*` 是 store 的**唯一**入口，形状与 `useState` 的 setter 一致 —— 调用点不用跟着改写。
  const tasks = useSlice((state) => state.board.tasks);
  const schedules = useSlice((state) => state.board.schedules);
  const defaultTimezone = useSlice((state) => state.board.defaultTimezone);
  const approvals = useSlice((state) => state.approvals.rows);
  const writeTasks = (next: Setter<BoardTask[]>) =>
    actions.board((board) => ({ ...board, tasks: typeof next === 'function' ? next(board.tasks) : next }));
  const writeSchedules = (next: Setter<ScheduledTask[]>) =>
    actions.board((board) => ({ ...board, schedules: typeof next === 'function' ? next(board.schedules) : next }));
  const writeApprovals = (next: Setter<ApprovalRequest[]>) =>
    actions.approvals((slice) => ({ ...slice, rows: typeof next === 'function' ? next(slice.rows) : next }));
  /** 侧边栏每个 Bot 的未读条数（当前打开的 Bot 恒为 0）：算好的那份在 store 的 `unread.byBotId`。 */
  const unreadByBot = useSlice((state) => state.unread.byBotId);
  
  // 弹窗状态（设置页签与模板列表也进了 store；下面这些是纯表单/弹窗状态，§2.3「永远不迁」）
  const systemVersion = useSlice((state) => state.session.version);
  const compaction = useSlice((state) => state.session.compaction);
  const globalSettingsValues = useSlice((state) => state.session.globalSettings);
  const templates = useSlice((state) => state.session.templates);
  const setSystemVersion = (next: string) => actions.session((session) => ({ ...session, version: next }));
  const setCompaction = (next: CompactionPolicy) => actions.session((session) => ({ ...session, compaction: next }));
  const setGlobalSettingsValues = (next: Record<string, unknown>) =>
    actions.session((session) => ({ ...session, globalSettings: next }));
  /** 模板列表来自 bootstrap，删/改名后重拉（另一个窗口靠 `settings` 全局事件，D45）。 */
  const setTemplates = (next: BotTemplateSummary[]) => actions.session((session) => ({ ...session, templates: next }));
  const [editingBot, setEditingBot] = useState<BotConfig | null>(null);
  const [createBotOpen, setCreateBotOpen] = useState(false);
  /** 从模板面板点「建 Bot」时预选的模板 id（复合 id，D50）。 */
  const [createBotTemplateId, setCreateBotTemplateId] = useState<string | null>(null);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [cloningBot, setCloningBot] = useState<BotConfig | null>(null);

  // SSE EventSource ref
  const eventSourceRef = useRef<EventSource | null>(null);
  /**
   * 这个会话的 SSE **有没有送过权威当前态**（`snapshot` / `live` 事件落地时置成该会话 id）。
   * 首屏加载比它早发出的话，加载结果里的 `live` 一律丢掉 —— 见 `lib/transcriptSync.ts` 的 `applyTranscriptLoad`。
   */
  const sseLiveRef = useRef<string | null>(null);

  // 已经没有 Bot 了吗？直接读 store：`loadTasksAndApprovals` 是 `useCallback([])`，用 ref 才能对在途请求可见
  // （否则删除前发出、删除后才落地的响应会把旧行写回来）。

  // ---------------------------------------------------------------- unread（R-08 / D200）
  // 侧栏未读：服务端只给「每只 Bot 的 DM 最近 entry seq」（`/api/unread`），已读水线只存在浏览器本地。
  // 数据有两条来路，接线全在 `lib/unreadFeed.ts`（有 node 单测）：写路径推来的 `activity` 事件 —— 替换行 +
  // 用本窗口水线重算；每次（重）连上 SSE —— **整拉一次** `/api/unread`（首屏与断线兜底都靠它）。
  // 当前打开的 Bot 的消息就在眼前，所以它恒为 0，顺手把它的水线推到最新。

  /** 整拉一次 `/api/unread`。只有「SSE 连上」会调它（首屏一次，之后每次重连一次）。 */
  const refreshUnread = useCallback(async () => {
    try {
      const data = await api<{ bots: UnreadRow[] }>('/api/unread');
      applyUnreadRows(data?.bots ?? [], { replaceAll: true });
    } catch (err) {
      // 未读只是提示：拉不到就保持上一次的数字，不打扰用户（下一次重连还会再拉）。
      console.error('Failed to load unread badges:', err);
    }
  }, []);

  // 已读水线在 `localStorage`：首屏读回内存一次。必须早于第一次 `refreshUnread()` —— 那一拉在 SSE `connected`
  // 之后（网络事件），这个 effect 在它之前跑。
  useEffect(() => {
    hydrateUnread();
  }, []);

  // 切 Bot / 会话就绪：立刻把该 Bot 的水线推到它当前的最新 seq 并清零徽标（只重算，不拉取）。
  useEffect(() => {
    if (!activeBotId || !conversationId) return;
    markActiveBotRead();
  }, [activeBotId, conversationId]);

  // 1. 初始化平台元数据
  const loadBootstrap = useCallback(async () => {
    try {
      const data = await api<BootstrapData>('/api/bootstrap');
      if (data.version) setSystemVersion(data.version);
      const nextBots = data.bots || [];
      setBots(nextBots);
      // 别的窗口删了 Bot：把它的未读行与水线一起丢掉（残留会让侧栏徽标与标题栏总数挂着幽灵数字）。
      pruneUnreadBots(nextBots.map((bot) => bot.id));
      setGroups(data.groups || []);
      setTemplates(data.templates || []);
      setAvailableModels(data.models || []);
      setBotStatuses(data.statuses || {});
      if (Array.isArray(data.schedules)) writeSchedules(data.schedules);
      if (data.defaultTimezone) {
        actions.board((board) => ({ ...board, defaultTimezone: data.defaultTimezone as string }));
      }
      if (data.settings?.compaction) setCompaction(data.settings.compaction);
      if (data.settings?.values) setGlobalSettingsValues(data.settings.values);
      // 「默认选中第一个 Bot」不在这里做了：那是路由的活（`pickBotId`，§3.2）。空 hash 与未知 botId 都退回第一个，
      // 由 `useHashRoute` 一处决定；放在这里会和 hash 里的深链接抢同一格状态。
    } catch (err) {
      console.error('Failed to load bootstrap data:', err);
    }
  }, []);

  // bootstrap 的身份是稳定的（`useCallback([])`）。用 ref 取最新实现只是为了让 SSE effect 的依赖保持
  // 只有 `conversationId`：连接不能因为一次 bootstrap 重拉而重连。
  const loadBootstrapRef = useRef(loadBootstrap);
  useEffect(() => {
    loadBootstrapRef.current = loadBootstrap;
  }, [loadBootstrap]);

  // 加载任务和待审批列表
  const loadTasksAndApprovals = useCallback(async () => {
    try {
      const [tasksRes, approvalsRes] = await Promise.all([
        api<BoardTask[]>('/api/tasks').catch(() => []),
        api<ApprovalRequest[]>('/api/approvals').catch(() => []),
      ]);
      // 删光 Bot 之后，在途请求的响应不再写回（状态已被 handleDeleteBot 清空）。
      if (store.get().session.bots.length === 0) return;
      writeTasks(tasksRes);
      writeApprovals(approvalsRes);
    } catch (err) {
      console.error('Failed to load tasks/approvals:', err);
    }
  }, []);

  useEffect(() => {
    loadBootstrap();
    loadTasksAndApprovals();
  }, [loadBootstrap, loadTasksAndApprovals]);

  // 2. 当 activeBotId 改变时，查询或建立对应 conversation
  //
  // 切 Bot 的每一步都要「先清空再说」：等待期里界面上绝不能还挂着上一个 Bot 的正文/截断标记/运行指示，
  // 否则用户看到的是别人家的对话（像串号）。加载失败要报错 + 给重试入口，不能静默吞掉。
  const transcriptSeqRef = useRef(0);

  const loadConversation = useCallback(async (botId: string) => {
    // 请求序号：每次加载递增，回填前校验它仍是最新一次。快速 A→B→A 时旧响应必须被丢弃。
    const seq = ++transcriptSeqRef.current;
    const isCurrent = () => seq === transcriptSeqRef.current && store.get().session.activeBotId === botId;

    await loadTranscript({
      botId,
      isCurrent,
      listThreads: (id) =>
        api<Array<{ conversationId: string; kind: string; archived?: boolean }>>(
          `/api/threads?botId=${encodeURIComponent(id)}`,
        ),
      ensureThread: (id) => api<{ conversationId: string }>(`/api/bots/${encodeURIComponent(id)}/thread`),
      fetchDetail: (cid) =>
        api<{ entries: ThreadEntry[]; truncated?: boolean; live: LiveStateView }>(
          `/api/threads/${encodeURIComponent(cid)}`,
        ),
      onStart: () => {
        // 「进入加载态要把哪些字段写成什么」只在 `beginTranscriptSwitch` 里定义一次，这里只负责 set。
        // （原先这里是五句手写 setState，而 `onIdle` / `onError` 里也有同样的清空，
        // 删掉这里那一句只有读源码才看得出来。）
        const started = beginTranscriptSwitch();
        setTranscript(started.state);
        setEntries(started.entries);
        setTranscriptTruncated(started.truncated);
        setLiveState(started.live);
        // 断开上一个 Bot 的 SSE：它的 snapshot/entries 事件不能写进新窗口。
        setConversationId(started.conversationId);
      },
      onLoaded: (result) => {
        // 只增不删（W-q / D211）：这一次加载可能是 140ms 之前发出的，期间 SSE 已经把助手回复推进来了
        // —— 整表替换会把回复擦掉、把 `live.running` 按回 true，页面永远停在「正在生成回复…」。
        const threads = store.get().threads;
        const window = applyTranscriptLoad(
          { entries: threads.entries, truncated: threads.truncated, live: threads.live },
          result,
          sseLiveRef.current,
          Date.now(),
        );
        setConversationId(result.conversationId);
        setEntries(window.entries);
        setTranscriptTruncated(window.truncated);
        setLiveState(window.live);
        setTranscript((prev) => nextTranscriptState(prev, { type: 'success' }));
      },
      onIdle: () => {
        // 这个 Bot 还没有 DM 线程：没有内容可显示，但不是加载失败。
        setConversationId(null);
        setEntries([]);
        setTranscriptTruncated(false);
        setLiveState(null);
        setTranscript((prev) => nextTranscriptState(prev, { type: 'success' }));
      },
      onError: (message, cause) => {
        console.error('Failed to load conversation transcript:', cause ?? message);
        setEntries([]);
        setTranscriptTruncated(false);
        setLiveState(null);
        setTranscript((prev) => nextTranscriptState(prev, { type: 'failure', error: message }));
      },
    });
  }, []);

  useEffect(() => {
    if (!activeBotId) return;
    void loadConversation(activeBotId);
  }, [activeBotId, loadConversation]);

  /** 错误态里的「重试」：重新走一遍同一个加载流程（共用 `loadConversation`，不另写一份）。 */
  const handleRetryTranscript = useCallback(() => {
    const botId = store.get().session.activeBotId;
    if (!botId) return;
    void loadConversation(botId);
  }, [loadConversation]);

  /**
   * 断线重连后补的那一拉（§2.1 「断线」/ §8.2）。EventSource 会自己重连，但**不补差量**：
   * 断开期间新增的 entries 不会自己回来，而 `connected` 之后不会再有 `snapshot`。
   *
   * 有 `conversationId` 就按它重取一次 detail（不进入 loading 态、不闪空窗口）；还没有会话就退回完整加载。
   * 过期响应用 `transcriptSeqRef` 丢掉 —— 与切 Bot 共用同一条序号，重连期间用户切走了就不会被写回。
   */
  const refreshTranscript = useCallback(async () => {
    const state = store.get();
    const botId = state.session.activeBotId;
    const cid = state.threads.conversationId;
    if (!botId) return;
    if (!cid) {
      await loadConversation(botId);
      return;
    }
    const seq = ++transcriptSeqRef.current;
    const isCurrent = () => seq === transcriptSeqRef.current && store.get().session.activeBotId === botId;
    try {
      const detail = await api<{ entries: ThreadEntry[]; truncated?: boolean; live: LiveStateView }>(
        `/api/threads/${encodeURIComponent(cid)}`,
      );
      if (!isCurrent()) return;
      actions.threads((threads) => {
        // entries 只并集、不整表替换：这一拉在途时 `entries` 事件可能先到（重连后紧接着就写库），替换会把它擦掉。
        const absorbed = applyTranscriptEntries(threads, detail.entries ?? [], Date.now());
        for (const item of absorbed.dropped) releaseTempMedia(item);
        return {
          ...threads,
          entries: absorbed.window.entries,
          truncated: Boolean(detail.truncated),
          live: detail.live ?? null,
        };
      });
    } catch (err) {
      // 补偿失败不打扰用户：界面留着旧内容，下一次事件 / 下一次重连还会再试。
      console.error('Failed to refresh transcript after reconnect:', err);
    }
  }, [loadConversation]);

  /**
   * 一条连接上「我们从这一刻开始收事件」的那一刻，按本地水位**增量补拉**一次（W-q / D211）。
   *
   * `connected` 说的是「从这一刻起事件会送到你」，**不是**「你手里的已经是最新的」：服务端先读快照、再订阅，
   * 这一小段里写进去的 entry 谁也推不到（DROP 在 `platform.subscribe` 的 `seen` 里，第二次也不会补发）；
   * 断线期间更是整段没人送。所以**每一次**都补（含首连），起点是本地已经渲染到的最大 `seq`。
   *
   * 用 `/api/threads/:cid/entries?cursor=<after>&limit=` 而不是 `GET /api/threads/:cid`：后者是整页重拉
   * （多读一整个窗口，还会把 `live` 一起带回来），补拉只需要「我错过的那些」。
   */
  const catchUpTranscript = useCallback(async (cid: string) => {
    const botId = store.get().session.activeBotId;
    if (!botId) return;
    let path = catchUpPath(cid, transcriptWatermark(store.get().threads.entries));
    try {
      for (let page = 0; page < CATCH_UP_MAX_PAGES; page += 1) {
        const result = await api<{ entries: ThreadEntry[]; prevCursor?: string | null }>(path);
        // 过期响应丢掉：这期间用户可能已经切走（与 `loadConversation` 共用同一把尺子）。
        if (store.get().threads.conversationId !== cid || store.get().session.activeBotId !== botId) return;
        const incoming = result?.entries ?? [];
        if (incoming.length > 0) {
          const absorbed = applyTranscriptEntries(store.get().threads, incoming, Date.now());
          for (const item of absorbed.dropped) releaseTempMedia(item);
          setEntries(absorbed.window.entries);
        }
        // 一页就够（`prevCursor` 为空），或者服务端连一条都没给：到此为止，别空转。
        if (!result?.prevCursor || incoming.length === 0) return;
        path = catchUpPath(cid, 0, result.prevCursor);
      }
    } catch (err) {
      // 补拉失败不打扰用户：界面留着已有内容，下一次重连会再补（与 `refreshTranscript` 同一口径）。
      console.error('Failed to catch up the transcript after connect:', err);
    }
  }, []);

  // SSE effect 只跟着 `conversationId` 重建；用 ref 取最新的补偿实现（与 `loadBootstrapRef` 同一个理由）。
  const catchUpTranscriptRef = useRef(catchUpTranscript);
  useEffect(() => {
    catchUpTranscriptRef.current = catchUpTranscript;
  }, [catchUpTranscript]);

  // SSE effect 只跟着 `conversationId` 重建；用 ref 取最新的补偿实现（与 `loadBootstrapRef` 同一个理由）。
  const refreshTranscriptRef = useRef(refreshTranscript);
  useEffect(() => {
    refreshTranscriptRef.current = refreshTranscript;
  }, [refreshTranscript]);

  // 3. 建立 SSE 连接监听实时事件
  useEffect(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    if (!conversationId) return;

    const url = `/api/events?conversationId=${encodeURIComponent(conversationId)}`;
    const es = new EventSource(url);
    eventSourceRef.current = es;

    es.addEventListener('snapshot', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        if (data && data.conversationId === conversationId) {
          const incoming: ThreadEntry[] = data.entries || [];
          // 这一格现在有过权威当前态了：之后到岸的首屏加载结果只当补充（见 `applyTranscriptLoad`）。
          sseLiveRef.current = conversationId;
          setEntries(orderEntries(incoming));
          setTranscriptTruncated(Boolean(data.truncated));
          setLiveState(data.live || null);
          // 看板/审批**不**跟着快照重拉：它们是全局状态，不随会话切换而变（由 `task` / `approval` 事件维护，
          // 断线重连由 `connected` 做一次全量对齐）。快照里的 `app.task-card` 只带 taskId，卡片正文从已加载的
          // 看板行里取 —— 这里重拉解决不了“行不在最近 500 行里”的情况，只会在每次切 Bot 时白打两枪。
        }
      } catch (err) {
        console.error('Error parsing snapshot:', err);
      }
    });

    es.addEventListener('entries', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        if (data && data.conversationId === conversationId) {
          const incoming: ThreadEntry[] = data.entries || [];
          if (incoming.length === 0) return;

          // 合并规则（按 id 合并 + 乐观气泡被认领 / 超时丢弃）在 `store/reducers.ts`，有 node 单测；
          // 这里只负责撤销被丢掉那些临时气泡的 blob 附件（副作用不进 reducer）。
          sseLiveRef.current = conversationId;
          const absorbed = applyTranscriptEntries(store.get().threads, incoming, Date.now());
          for (const item of absorbed.dropped) releaseTempMedia(item);
          setEntries(absorbed.window.entries);
        }
      } catch (err) {
        console.error('Error parsing entries event:', err);
      }
    });

    es.addEventListener('live', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as LiveStateView;
        sseLiveRef.current = conversationId;
        setLiveState((prev) => {
          if (!data) return null;
          // 保留尚未同步回来的本地乐观排队项
          const backendQueue = data.queue || [];
          const pendingTemps = (prev?.queue || []).filter((q) => {
            if (!q.id.startsWith('temp-queue-')) return false;
            const local = normalizeForCompare(q.text);
            return !backendQueue.some((item) => {
              const remote = normalizeForCompare(item.text);
              return remote === local || remote.startsWith(local);
            });
          });
          return {
            ...data,
            queue: [...backendQueue, ...pendingTemps],
          };
        });
      } catch (err) {
        console.error('Error parsing live event:', err);
      }
    });

    // 未读：`activity` 事件直接带行（替换 + 重算），`connected` 时整拉一次 —— 判断全在 `lib/unreadFeed.ts`，
    // 组件只把连接交过去。「拉还是不拉」不在这里写第二份。
    attachUnreadFeed(es, {
      pull: refreshUnread,
      apply: (rows, replaceAll) => applyUnreadRows(rows, { replaceAll }),
    });

    // `task` / `approval` 事件**带着完整的一行**（`work.ts` 13 处 `publish`、`approvals.ts:83`）：按 id 合并到
    // 本地状态就够了，不再为每条事件全量重拉 `/api/tasks`（最多 500 行）+ `/api/approvals`（W-d）。
    // 合并规则（乱序保护、新行插最前）在 `lib/boardUpsert.ts`，那边有单测。
    es.addEventListener('task', (e: MessageEvent) => {
      const next = parseEventData<BoardTask>(e, 'task');
      if (next?.id) writeTasks((prev) => upsertTask(prev, next));
    });

    es.addEventListener('approval', (e: MessageEvent) => {
      const next = parseEventData<ApprovalRequest>(e, 'approval');
      if (next?.id) writeApprovals((prev) => upsertApproval(prev, next));
    });

    // 审批也会被**别的窗口**处理（或 600 秒超时）：这条事件只带 `{ id, status }`，把已知的那行推到终态。
    es.addEventListener('approval_resolved', (e: MessageEvent) => {
      const patch = parseEventData<{ id: string; status: ApprovalRequest['status'] }>(e, 'approval_resolved');
      if (patch?.id) writeApprovals((prev) => patchApprovalStatus(prev, patch));
    });

    es.addEventListener('schedule', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as {
          botId?: string;
          schedule?: ScheduledTask;
          deletedId?: string;
        };
        // 合并规则（`updatedAt` 更旧的丢掉，与 `task` 同一把尺子）在 `store/reducers.ts`，有 node 单测。
        writeSchedules((prev) => reduceScheduleEvent(prev, data));
      } catch (err) {
        console.error('Error parsing schedule event:', err);
      }
    });

    // 全局变更（D45）：别的窗口改了 Bot / 群组 / 全局设置，服务端在同一条连接上发一条 `global`。
    // 250ms 去抖：一次操作可能连着几个写（删群组会给每个成员 Bot 各写一次），只需要重拉一次 bootstrap。
    let bootstrapTimer: ReturnType<typeof setTimeout> | undefined;
    es.addEventListener('global', () => {
      if (bootstrapTimer) clearTimeout(bootstrapTimer);
      bootstrapTimer = setTimeout(() => {
        bootstrapTimer = undefined;
        // 不用按 `what` 分流：bootstrap 一次带回 bots / groups / statuses / settings.compaction，
        // 比按类别维护「哪条事件刷新哪块状态」的映射更不容易漏（settings 也在这里面）。
        // 未读表不在这里重算：bootstrap 回来后 `pruneUnreadBots()` 会丢掉已不存在的 Bot 的行与水线。
        void loadBootstrapRef.current();
      }, 250);
    });

    // 连接建立的补偿：EventSource 会自己重连，但**不补发**错过的全局事件（手机切后台、服务重启、切 Bot）。
    // 每次（重）连上服务端都会发一条 `connected`。
    //
    // **`connected` 不等于「已经同步」**（W-q / D211）：它只说「从这一刻起事件会送到你」。服务端是先读快照、
    // 再订阅（`src/server.ts` 的 `/api/events`），这一段里写进去的 entry 谁也推不到；断线期间更是整段没人送。
    // 所以**首连也要补**（原先首连被当握手跳过，正好是漏得最狠的那一次：页面刚打开就发消息）。
    let sawConnected = false;
    es.addEventListener('connected', () => {
      const first = !sawConnected;
      sawConnected = true;
      // 会话正文：按本地水位增量补（每次连接都补，含首连）。
      void catchUpTranscriptRef.current(conversationId);
      if (first) return;
      // 其余是「重连才需要」的全量对齐：bootstrap + 看板/审批 + 运行态（`live` 只能从详情读，补拉只带 entry）。
      void loadBootstrapRef.current();
      void loadTasksAndApprovals();
      void refreshTranscriptRef.current();
    });

    return () => {
      if (bootstrapTimer) clearTimeout(bootstrapTimer);
      es.close();
      eventSourceRef.current = null;
      // 这条连接不再是这个会话的「权威当前态」来源：清掉标记，下次首屏加载的 `live` 还能落地。
      if (sseLiveRef.current === conversationId) sseLiveRef.current = null;
    };
  }, [conversationId, loadTasksAndApprovals, refreshUnread]);

  // 发送消息
  const handleSendMessage = async (text: string, mode?: SendMode, files?: File[]) => {
    if (!activeBotId) return;

    const isRunning = Boolean(liveState && liveState.running);
    const chosenMode: SendMode | undefined = mode || (isRunning ? 'followUp' : undefined);
    const shown = displayMessage(
      text,
      (files ?? []).map((file) => ({ name: file.name, kind: classifyFile(file) === 'image' ? 'image' as const : 'text' as const })),
    );

    if (isRunning && chosenMode !== 'interrupt') {
      // 正在生成回复中，新消息加入队列（不放入已完成的 entries，避免倒挂在正在流式的气泡上方）
      const tempQueueId = `temp-queue-${Date.now()}`;
      setLiveState((prev) => {
        if (!prev) return prev;
        const currentQueue = prev.queue || [];
        return {
          ...prev,
          queue: [...currentQueue, { id: tempQueueId, text: shown, mode: chosenMode === 'steer' ? 'steer' : 'followUp' }],
        };
      });
    } else {
      // 闲置状态下，立即乐观展示用户气泡
      const tempUserEntry: ThreadEntry = {
        id: `temp-${Date.now()}`,
        conversationId: conversationId || '',
        kind: 'text',
        role: 'user',
        text: shown,
        ts: Date.now(),
        // Optimistic bubble: no real entry id yet, so park it after everything else until the server's
        // entry arrives and replaces it.
        seq: Number.MAX_SAFE_INTEGER,
        attachments: (files ?? []).filter((file) => classifyFile(file) === 'image').map((file) => ({
          name: file.name,
          kind: 'image' as const,
          url: URL.createObjectURL(file),
        })),
      };
      setEntries((prev) => [...prev, tempUserEntry]);
      if (chosenMode === 'interrupt') {
        setLiveState((prev) => (prev ? { ...prev, running: false, partial: '', tools: [] } : prev));
      }
    }

    try {
      const res = await postMessage(activeBotId, {
        text,
        mode: chosenMode,
        threadId: conversationId || undefined,
        files,
      });

      if (res?.conversationId && res.conversationId !== conversationId) {
        setConversationId(res.conversationId);
      }
      // 发送本身不再重拉看板/审批：这一轮里新建或推进的任务都由 `task` 事件按 payload 合并进来（W-d）。
    } catch (err: any) {
      // 服务端结构化错误码 → 能照做的文案（G-14，D152）。没有码就还是原来的「发送失败」+ 后端原文。
      const code = typeof err?.code === 'string' ? err.code : '';
      alert(SEND_ERROR_MESSAGES[code] ?? `发送失败: ${err.message || err}`);
      setEntries((prev) => prev.filter((item) => {
        const drop = item.id.startsWith('temp-') && normalizeForCompare(item.text) === normalizeForCompare(shown);
        if (drop) releaseTempMedia(item);
        return !drop;
      }));
      setLiveState((prev) => {
        if (!prev?.queue) return prev;
        return {
          ...prev,
          queue: prev.queue.filter(
            (item) => !(item.id.startsWith('temp-queue-') && normalizeForCompare(item.text) === normalizeForCompare(shown)),
          ),
        };
      });
      throw err;
    }
  };

  // 指令干预排队项
  const handleSteerQueue = async (submissionId: string) => {
    if (!conversationId) return;
    setLiveState((prev) => {
      if (!prev || !prev.queue) return prev;
      return {
        ...prev,
        queue: prev.queue.map((item) => (item.id === submissionId ? { ...item, mode: 'steer' as const } : item)),
      };
    });
    try {
      await api(`/api/threads/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(submissionId)}/steer`, {
        method: 'POST',
      });
    } catch (err: any) {
      console.error('Steer failed:', err);
    }
  };

  // 取消排队项
  const handleCancelQueue = async (submissionId: string) => {
    if (!conversationId) return;
    setLiveState((prev) => {
      if (!prev || !prev.queue) return prev;
      return {
        ...prev,
        queue: prev.queue.filter((item) => item.id !== submissionId),
      };
    });
    try {
      await api(`/api/threads/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(submissionId)}`, {
        method: 'DELETE',
      });
    } catch (err: any) {
      console.error('Cancel queue failed:', err);
    }
  };

  const handleEditQueue = async (
    submissionId: string,
    text: string,
    options?: { keepImageUrls?: string[]; removeImageNames?: string[] },
  ) => {
    if (!conversationId) return;
    const next = text.trim();
    if (!next) return;
    setLiveState((prev) => {
      if (!prev?.queue) return prev;
      return {
        ...prev,
        queue: prev.queue.map((item) => {
          if (item.id !== submissionId) return item;
          let attachments = item.attachments;
          if (options?.keepImageUrls && attachments) {
            attachments = attachments.filter((att) => options.keepImageUrls!.includes(att.url));
          } else if (options?.removeImageNames && attachments) {
            attachments = attachments.filter((att) => !options.removeImageNames!.includes(att.name));
          }
          return { ...item, text: next, attachments };
        }),
      };
    });
    try {
      await api(`/api/threads/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(submissionId)}`, {
        method: 'PATCH',
        body: {
          text: next,
          keepImageUrls: options?.keepImageUrls,
          removeImageNames: options?.removeImageNames,
        },
      });
    } catch (err: any) {
      alert(`修改排队消息失败: ${err.message || err}`);
      throw err;
    }
  };

  const handleInterruptQueue = async (submissionId: string) => {
    if (!conversationId) return;
    try {
      await api(
        `/api/threads/${encodeURIComponent(conversationId)}/queue/${encodeURIComponent(submissionId)}/interrupt`,
        { method: 'POST' },
      );
    } catch (err: any) {
      alert(`打断排队消息失败: ${err.message || err}`);
      throw err;
    }
  };

  const handleSaveCompaction = async (policy: CompactionPolicy) => {
    const saved = await api<{ compaction: CompactionPolicy }>('/api/settings', {
      method: 'PUT',
      body: { compaction: policy },
    });
    setCompaction(saved.compaction);
  };

  // 重置话题
  const handleResetThread = async () => {
    if (!conversationId) return;
    try {
      await api(`/api/threads/${encodeURIComponent(conversationId)}/reset`, {
        method: 'POST',
        body: {},
      });
      setEntries([]);
      // 新话题从空开始：上一个话题被截断过，「更早的消息未加载」不能留在空窗口上。
      setTranscriptTruncated(false);
      setLiveState(null);
      // reset 开了一个新话题：侧边栏的列表要跟着重拉，否则「当前」还停在旧段上。
      await loadTopics();
    } catch (err: any) {
      alert(`重置失败: ${err.message || err}`);
    }
  };

  const handleAbortThread = async () => {
    if (!conversationId) return;
    try {
      await api(`/api/threads/${encodeURIComponent(conversationId)}/abort`, {
        method: 'POST',
      });
    } catch (err: any) {
      console.error('Abort thread failed:', err);
    }
  };

  // 创建 Bot
  const handleCreateBot = async (params: {
    name: string;
    avatar: BotAvatar;
    group?: string;
    soul?: string;
    template?: string;
  }) => {
    const newBot = await api<BotConfig>('/api/bots', {
      method: 'POST',
      body: params,
    });
    // `POST /api/bots` 从模板建 Bot 时忽略 body.avatar（头像是模板的一部分），但弹窗允许改色 ——
    // 改了才补一次 PATCH，没改就不多发一个请求。
    if (params.template && avatarDiffers(params.avatar, newBot.avatar)) {
      await api(`/api/bots/${newBot.id}`, { method: 'PATCH', body: { avatar: params.avatar } });
    }
    await loadBootstrap();
    setActiveBotId(newBot.id);
    setCreateBotTemplateId(null);
  };

  // 新建文件夹/分组（错误交给弹窗内联展示）
  const handleCreateGroup = async (name: string) => {
    await api('/api/groups', {
      method: 'POST',
      body: { name },
    });
    await loadBootstrap();
  };

  // 重命名文件夹/分组（只改 name，groupId 与组内 Bot 归属不变）
  const handleRenameGroup = async (groupId: string, name: string) => {
    await renameGroup(groupId, name);
    await loadBootstrap();
  };

  // 删除文件夹/分组 (后端保留组内 Bot 并设 group: null)
  const handleDeleteGroup = async (groupId: string) => {
    try {
      await api(`/api/groups/${encodeURIComponent(groupId)}`, {
        method: 'DELETE',
      });
      await loadBootstrap();
    } catch (err: any) {
      console.error(`删除分组失败:`, err);
    }
  };

  // 移动 Bot 到指定文件夹
  const handleMoveBot = async (botId: string, targetGroupId: string | null) => {
    try {
      await api(`/api/bots/${encodeURIComponent(botId)}`, {
        method: 'PATCH',
        body: { group: targetGroupId },
      });
      await loadBootstrap();
    } catch (err: any) {
      console.error(`移动失败:`, err);
    }
  };

  // 切换 Bot 置顶
  const handleToggleBotPin = async (botId: string, pinned: boolean) => {
    try {
      await api(`/api/bots/${encodeURIComponent(botId)}`, {
        method: 'PATCH',
        body: { pinned },
      });
      await loadBootstrap();
    } catch (err: any) {
      console.error('切换 Bot 置顶失败:', err);
    }
  };

  // 切换分组置顶
  const handleToggleGroupPin = async (groupId: string, pinned: boolean) => {
    try {
      await api(`/api/groups/${encodeURIComponent(groupId)}`, {
        method: 'PATCH',
        body: { pinned },
      });
      await loadBootstrap();
    } catch (err: any) {
      console.error('切换分组置顶失败:', err);
    }
  };

  // 克隆 Bot
  const handleCloneBot = async (botId: string, name: string) => {
    try {
      const cloned = await api<BotConfig>(`/api/bots/${encodeURIComponent(botId)}/clone`, {
        method: 'POST',
        body: { name },
      });
      await loadBootstrap();
      if (cloned?.id) {
        setActiveBotId(cloned.id);
      }
    } catch (err: any) {
      console.error(`克隆失败:`, err);
    }
  };

  // 删除 Bot（R-17 段 3 / D209：`purgeConversations` 来自删除弹窗的勾选，默认不勾 = 与以前逐字相同）
  const handleDeleteBot = async (botId: string, options?: { purgeConversations?: boolean }) => {
    try {
      await deleteBot(botId, options?.purgeConversations === true);
      const remaining = bots.filter((b) => b.id !== botId);
      setBots(remaining);
      writeSchedules((prev) => prev.filter((s) => s.botId !== botId));
      // 不需要再「同步镜像一份 ref」了：`loadTasksAndApprovals` 读的是 store（`store.get().session.bots`），
      // 而 store 的写入是同步的 —— 在途响应看到的就是删完之后的列表。
      if (activeBotId === botId) {
        if (remaining.length > 0) {
          setActiveBotId(remaining[0].id);
        } else {
          // 最后一个 Bot 被删掉：这些消息已经没有主人了。留着它们会让界面继续显示已删 Bot 的旧正文，
          // 而且 `activeBot` 为空时没有任何入口能发消息。（切 Bot 的 effect 在 activeBotId 为 null 时直接 return，
          // 不会替我们清。）
          setActiveBotId(null);
          setConversationId(null);
          setEntries([]);
          setTranscriptTruncated(false);
          setLiveState(null);
          // 右侧看板/待审批列表也一起清：它们来自全局接口（`/api/tasks`、`/api/approvals`），不会随 Bot 删除
          // 自动消失；而 SSE 断开之后 `task` / `approval` 事件也不会再来刷新它们。
          writeTasks([]);
          writeSchedules([]);
          writeApprovals([]);
        }
      }
      await loadBootstrap();
    } catch (err: any) {
      console.error(`删除失败:`, err);
      // 往上抛：删除弹窗要留一行原因（Bot 还在原地，静默关掉会让人以为删掉了）。
      throw err;
    }
  };

  // 更新 Bot 配置（如模型、思考等级）
  const handleUpdateBot = async (botId: string, patch: Partial<BotConfig>) => {
    try {
      const updated = await api<BotConfig>(`/api/bots/${encodeURIComponent(botId)}`, {
        method: 'PATCH',
        body: patch,
      });
      setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, ...updated } : b)));
    } catch (err: any) {
      console.error(`更新设置失败:`, err);
    }
  };

  // 审批操作
  const handleDecideApproval = async (id: string, decision: 'allow' | 'deny' | 'always') => {
    try {
      const updated = await api<ApprovalRequest>(`/api/approvals/${encodeURIComponent(id)}`, {
        method: 'POST',
        body: { decision },
      });
      // 用响应里的终态合并本地这一行，不再全量重拉（`approval_resolved` 事件也会送一遍，两条都幂等）。
      if (updated?.id) writeApprovals((prev) => upsertApproval(prev, updated));
    } catch (err: any) {
      console.error(`审批操作失败:`, err);
    }
  };

  // 定时任务操作
  const upsertLocalSchedule = useCallback((item: ScheduledTask) => {
    writeSchedules((prev) => reduceScheduleEvent(prev, { schedule: item }));
  }, []);

  const handleSaveSchedule = useCallback(
    async (payload: ScheduleDraftPayload, existingId?: string) => {
      if (existingId) {
        const saved = await updateSchedule(existingId, payload);
        upsertLocalSchedule(saved);
        return;
      }
      if (!payload.botId || !payload.title || !payload.prompt) return;
      const created = await createSchedule({
        ...payload,
        botId: payload.botId,
        title: payload.title,
        prompt: payload.prompt,
      });
      upsertLocalSchedule(created);
    },
    [upsertLocalSchedule],
  );

  const handleToggleScheduleEnabled = useCallback(
    async (schedule: ScheduledTask, enabled: boolean) => {
      const saved = await updateSchedule(schedule.id, { enabled });
      upsertLocalSchedule(saved);
    },
    [upsertLocalSchedule],
  );

  const handleRunScheduleNow = useCallback(
    async (scheduleId: string) => {
      const res = await runScheduleNow(scheduleId);
      if (res.schedule) upsertLocalSchedule(res.schedule);
    },
    [upsertLocalSchedule],
  );

  const handleCancelScheduleRun = useCallback(
    async (scheduleId: string) => {
      const res = await cancelScheduleRun(scheduleId);
      if (res.schedule) upsertLocalSchedule(res.schedule);
    },
    [upsertLocalSchedule],
  );

  const handleDeleteSchedule = useCallback(async (scheduleId: string) => {
    await deleteSchedule(scheduleId);
    writeSchedules((prev) => reduceScheduleEvent(prev, { deletedId: scheduleId }));
  }, []);

  /** 话题列表只有 App 拉：Sidebar 渲染它，查看器用同一个对象，避免两处各 fetch 一份。 */
  const loadTopics = useCallback(async () => {
    if (!conversationId) {
      setTopics([]);
      setTopicsTruncated(false);
      setTopicsError('');
      return;
    }
    setTopicsLoading(true);
    setTopicsError('');
    try {
      const data = await api<TopicsPayload>(`/api/threads/${encodeURIComponent(conversationId)}/topics`);
      setTopics(data.topics ?? []);
      setTopicsTruncated(Boolean(data.truncated));
    } catch (err) {
      // 失败要看得见：Sidebar 会显示「话题列表加载失败」+ 重试。
      setTopics([]);
      setTopicsError(err instanceof Error ? err.message : '话题列表加载失败');
    } finally {
      setTopicsLoading(false);
    }
  }, [conversationId]);

  useEffect(() => {
    void loadTopics();
  }, [loadTopics]);

  const activeBot = bots.find((b) => b.id === activeBotId) || null;
  // 正在跑任务的 Bot：任务列表在 SSE 的 `task` 事件里重载，定时任务运行状态也实时推送。
  const runningBotIds = useMemo(() => {
    const ids = new Set(tasks.filter((t) => t.status === 'running').map((t) => t.toBotId));
    for (const s of schedules) {
      if (s.runningRunId) ids.add(s.botId);
    }
    return ids;
  }, [tasks, schedules]);

  // 计算当前 Bot 的「展示思考过程」有效值：Bot override 优先，其次全局，默认 true。
  const activeShowThinking = useMemo(() => {
    const botOverride = activeBot?.overrides?.['ui.showThinking'];
    if (typeof botOverride === 'boolean') return botOverride;
    const globalVal = globalSettingsValues['ui.showThinking'];
    if (typeof globalVal === 'boolean') return globalVal;
    return true;
  }, [activeBot, globalSettingsValues]);

  // 计算当前 Bot 的「展示工具调用」有效值：Bot override 优先，其次全局，默认 false。
  const activeShowTools = useMemo(() => {
    const botOverride = activeBot?.overrides?.['ui.showTools'];
    if (typeof botOverride === 'boolean') return botOverride;
    const globalVal = globalSettingsValues['ui.showTools'];
    if (typeof globalVal === 'boolean') return globalVal;
    return false;
  }, [activeBot, globalSettingsValues]);

  return (
    <TooltipProvider delayDuration={120} skipDelayDuration={300}>
      <div className="flex h-full h-[100dvh] w-full overflow-hidden bg-white text-zinc-900 font-sans relative">
        {/* 左侧边栏 */}
        <Sidebar
          version={systemVersion}
          bots={bots}
          groups={groups}
          activeBotId={activeBotId}
          onToggleBotPin={handleToggleBotPin}
          onToggleGroupPin={handleToggleGroupPin}
          botStatuses={botStatuses}
          runningBotIds={runningBotIds}
          isLiveRunning={Boolean(liveState?.running)}
          unreadByBot={unreadByBot}
          approvals={approvals}
          schedules={schedules}
          mobileOpen={mobileMenuOpen}
          onCloseMobile={() => setMobileMenuOpen(false)}
          onSelectBot={(botId) => {
            setActiveBotId(botId);
            setMobileMenuOpen(false);
          }}
          onOpenSchedulesForBot={(botId) => {
            setActiveBotId(botId);
            setFocusSchedulesSeq((n) => n + 1);
          }}
          onOpenSettings={(tab) => {
            // 不传 tab（例如侧栏齿轮）就回到默认的「通用」；传了就听调用方的（版本号/更新角标 → 'about'）。
            // 开设置 = 把页签写进 store（hash 同步 effect 随后写出 `#/b/:id/settings/:tab`）——不再另有一个 boolean。
            setSettingsTab((tab ?? 'general') as any);
          }}
          onCreateBot={() => setCreateBotOpen(true)}
          onCreateGroup={() => setCreateGroupOpen(true)}
          onMoveBot={handleMoveBot}
          onEditBot={(bot) => setEditingBot(bot)}
          onCloneBot={(bot) => setCloningBot(bot)}
          onDeleteBot={handleDeleteBot}
          onDeleteGroup={handleDeleteGroup}
          onRenameGroup={handleRenameGroup}
        />

        {/* 主对话区 */}
        <ChatArea
          activeBot={activeBot}
          allBots={bots}
          availableModels={availableModels}
          entries={entries}
          transcriptTruncated={transcriptTruncated}
          transcriptLoading={transcript.loading}
          transcriptError={transcript.error}
          onRetryTranscript={handleRetryTranscript}
          liveState={liveState}
          tasks={tasks}
          schedules={schedules}
          defaultTimezone={defaultTimezone}
          focusSchedulesSeq={focusSchedulesSeq}
          approvals={approvals}
          showThinking={activeShowThinking}
          showTools={activeShowTools}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          onSendMessage={handleSendMessage}
          onResetThread={handleResetThread}
          onAbortThread={handleAbortThread}
          onSelectBot={(botId) => {
            setActiveBotId(botId);
            setMobileMenuOpen(false);
          }}
          onUpdateBot={handleUpdateBot}
          onSaveSchedule={handleSaveSchedule}
          onToggleScheduleEnabled={handleToggleScheduleEnabled}
          onRunScheduleNow={handleRunScheduleNow}
          onCancelScheduleRun={handleCancelScheduleRun}
          onDeleteSchedule={handleDeleteSchedule}
          onSteerQueue={handleSteerQueue}
          onInterruptQueue={handleInterruptQueue}
          onCancelQueue={handleCancelQueue}
          onEditQueue={handleEditQueue}
          onDecideApproval={handleDecideApproval}
          onOpenProviders={() => {
            // 引导卡「去设置」（G-14）：直接落在「模型厂商」页，而不是让用户自己找。
            setSettingsTab('providers');
          }}
          topicsPanel={{
            topics,
            truncated: topicsTruncated,
            loading: topicsLoading,
            error: topicsError,
            onReload: () => void loadTopics(),
            onOpenTopic: () => {},
          }}
        />

        {settingsOpen ? (
          <Suspense fallback={<ModalSkeleton label="正在加载设置…" />}>
            <SettingsModal
              open={settingsOpen}
              onOpenChange={setSettingsOpen}
              initialTab={settingsTab ?? 'general'}
              // 页签内部切换也回写 store（→ hash）：刷新后回到你离开时的那个页签。
              onTabChange={setSettingsTab}
              activeBot={activeBot}
              allBots={bots}
              availableModels={availableModels}
              compaction={compaction}
              onSaveCompaction={handleSaveCompaction}
              onUpdateBot={handleUpdateBot}
              templates={templates}
              onTemplatesChanged={loadBootstrap}
              onProvidersChanged={loadBootstrap}
              onUseTemplate={(template) => {
                // 关掉设置、带着这个模板打开建 Bot 弹窗：两件事在同一个手势里完成。
                setSettingsTab(null);
                setCreateBotTemplateId(template.id);
                setCreateBotOpen(true);
              }}
            />
          </Suspense>
        ) : null}

        {editingBot ? (
          <Suspense fallback={<ModalSkeleton label="正在加载 Bot 设置…" />}>
            <EditBotModal
              bot={editingBot}
              open={Boolean(editingBot)}
              onOpenChange={(open) => { if (!open) setEditingBot(null); }}
              onSaved={loadBootstrap}
            />
          </Suspense>
        ) : null}

        {/* 新建 Bot 对话框 */}
        {createBotOpen ? (
          <Suspense fallback={<ModalSkeleton label="正在加载新建 Bot…" />}>
            <CreateBotModal
              open={createBotOpen}
              onOpenChange={(next) => {
                setCreateBotOpen(next);
                if (!next) setCreateBotTemplateId(null);
              }}
              groups={groups}
              templates={templates}
              initialTemplateId={createBotTemplateId}
              onCreate={handleCreateBot}
            />
          </Suspense>
        ) : null}

        {/* 新建文件夹/分组 对话框 */}
        {createGroupOpen ? (
          <Suspense fallback={<ModalSkeleton label="正在加载分组信息…" />}>
            <GroupNameModal
              open={createGroupOpen}
              onOpenChange={setCreateGroupOpen}
              mode="create"
              onSubmit={handleCreateGroup}
            />
          </Suspense>
        ) : null}

        {/* 克隆智能体 对话框 */}
        {cloningBot ? (
          <Suspense fallback={<ModalSkeleton label="正在加载克隆…" />}>
            <CloneBotModal
              open={Boolean(cloningBot)}
              onOpenChange={(open) => { if (!open) setCloningBot(null); }}
              bot={cloningBot}
              onClone={handleCloneBot}
            />
          </Suspense>
        ) : null}
      </div>
    </TooltipProvider>
  );
}
