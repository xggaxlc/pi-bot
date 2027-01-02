/**
 * `App` 的 store 订阅打包（从 `App.tsx` 里搬出来，**只是搬家**）。
 *
 * 抽之前它们是 `App` 开头连着的一大票 `useSlice((state) => …)`：每个都是一次独立的 `useSyncExternalStore`
 * 订阅，互相之间没有依赖，只是**数量多**，把主组件的骨架（侧栏 / 对话区 / 弹窗接线）压得很靠下。
 *
 * 三条硬约束（改的时候别破坏）：
 * 1. **顺序就是原来的顺序**。拆成两个 hook 是因为 `bots` 与粗粒度 `isLiveRunning` 这两条订阅各被一条接线守卫
 *    按源码钉在 `App.tsx` 里（`test/web-transfer-import.test.ts`、`test/web-render-isolation.test.ts`），搬走
 *    会让守卫失去意义。所以 `App` 里的调用位置是：`bots` → `useAppSessionSlices()` → `isLiveRunning` →
 *    `useAppChromeSlices()`，与拆分前逐位一致。
 * 2. **selector 只能是 store 片上已有引用 / 标量的直读**：不许在这里过滤、拼对象、算新数组
 *    （见 `store/useStore.ts` 里 `useSlice` 的注释：新引用会让 `getSnapshot` 一直变，无限重渲染）。
 * 3. 返回对象的字段名 = 原来的变量名，调用方解构出来才对得上。
 */
import { DIALOG_HOST_EXIT_MS, usePresenceValue } from '../lib/usePresence';
import { useSlice } from '../store/useStore';

/** Bot / 分组 / 模型 / 话题 / 对话记录：会话与线程那两片。 */
export function useAppSessionSlices() {
  const groups = useSlice((state) => state.session.groups);
  const availableModels = useSlice((state) => state.session.models);
  const botStatuses = useSlice((state) => state.session.statuses);
  const activeBotId = useSlice((state) => state.session.activeBotId);
  const systemVersion = useSlice((state) => state.session.version);
  const compaction = useSlice((state) => state.session.compaction);
  const globalSettingsValues = useSlice((state) => state.session.globalSettings);
  const templates = useSlice((state) => state.session.templates);
  const acpAgents = useSlice((state) => state.session.acpAgents);
  const conversationId = useSlice((state) => state.threads.conversationId);
  const topics = useSlice((state) => state.threads.topics);
  const topicsTruncated = useSlice((state) => state.threads.topicsTruncated);
  const topicsLoading = useSlice((state) => state.threads.topicsLoading);
  const topicsError = useSlice((state) => state.threads.topicsError);
  const topicsCursor = useSlice((state) => state.threads.topicsCursor);
  const topicsTotal = useSlice((state) => state.threads.topicsTotal);
  const topicsLoadingMore = useSlice((state) => state.threads.topicsLoadingMore);
  const topicsQuery = useSlice((state) => state.threads.topicsQuery);
  const entries = useSlice((state) => state.threads.entries);
  const transcriptTruncated = useSlice((state) => state.threads.truncated);
  const entriesCursor = useSlice((state) => state.threads.entriesCursor);
  const topicSeq = useSlice((state) => state.threads.topicSeq);
  const transcript = useSlice((state) => state.threads.transcript);

  return {
    groups,
    availableModels,
    botStatuses,
    activeBotId,
    systemVersion,
    compaction,
    globalSettingsValues,
    templates,
    acpAgents,
    conversationId,
    topics,
    topicsTruncated,
    topicsLoading,
    topicsError,
    topicsCursor,
    topicsTotal,
    topicsLoadingMore,
    topicsQuery,
    entries,
    transcriptTruncated,
    entriesCursor,
    topicSeq,
    transcript,
  };
}

/**
 * 外壳那一圈：界面开关（含设置的退场动画）、看板任务与定时任务、审批队列、未读数。
 *
 * `settingsPresence` 与它订阅的 `settingsTab` 留在同一个函数里：`usePresenceValue(settingsTab)` 是这次订阅的
 * 退场动画状态，两行分开会让「谁在驱动弹窗开关」变得难跟（`settingsTab` 本身不再往外给，`App` 只用结果）。
 */
export function useAppChromeSlices() {
  const liveConversationId = useSlice((state) => state.threads.live?.conversationId ?? null);
  const mobileMenuOpen = useSlice((state) => state.ui.mobileMenuOpen);
  const focusSchedulesSeq = useSlice((state) => state.ui.focusSchedulesSeq);
  const settingsTab = useSlice((state) => state.ui.settingsTab);
  const settingsPresence = usePresenceValue(settingsTab, DIALOG_HOST_EXIT_MS);
  const settingsOpen = settingsPresence.present;
  const tasks = useSlice((state) => state.board.tasks);
  const schedules = useSlice((state) => state.board.schedules);
  const defaultTimezone = useSlice((state) => state.board.defaultTimezone);
  const approvals = useSlice((state) => state.approvals.rows);
  const unreadByBot = useSlice((state) => state.unread.byBotId);
  const unreadRows = useSlice((state) => state.unread.rows);

  return {
    liveConversationId,
    mobileMenuOpen,
    focusSchedulesSeq,
    settingsPresence,
    settingsOpen,
    tasks,
    schedules,
    defaultTimezone,
    approvals,
    unreadByBot,
    unreadRows,
  };
}
