import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApprovalRequest,
  BoardTask,
  BotConfig,
  EditableQueuedMessage,
  LiveStateView,
  MessageReply,
  ModelInfo,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
  ScheduledTask,
  SendMode,
  ThreadAttachment,
  ThreadEntry,
} from '../../types';
import { runExtensionCommand, type ScheduleDraftPayload, type TodoMutationAction } from '../../lib/api';
import {
  focusComposerAfterCommand,
  renderCommandPrompt,
  resolveExtensionCommands,
  shouldFocusComposerAfterCommand,
  type ResolvedExtensionCommand,
} from '../../lib/extensionCommands';
import type { SettingsTab } from '../../store/route';
import { useVisualViewport } from '../../lib/visualViewport';
import { ChatMessageList } from './ChatMessageList';
import { resolveTrailingLiveTurn } from './ChatEntryRow';
import { LiveStreamBubble } from './LiveStreamBubble';
import { chatLiveBannerKey, liveControlEqual, narrowChatLiveBanner } from '../../lib/liveBanner';
import { pickCompactionHint } from '../../lib/compactionHint';
import { resolveTranscriptView } from '../../lib/transcriptLoad';
import { MARKDOWN_RUNTIME_LOAD_ERROR, useMarkdownRuntimeState } from '../../lib/markdownRuntime';
import { openWork } from '../../store/state';
import { patchExtCardInEntries, patchExtState } from '../../app/appStore';
import { totalUnread } from '../../lib/unread';
import { formatScrollBottomLabel } from '../../lib/unreadAnchor';
import { useSlice } from '../../store/useStore';
import { ChatInputBar, type ChatInputBarHandle } from './ChatInputBar';
import type { TopicsPanelData } from '../sidebar/TopicList';
import { Hint } from '../../components/Tooltip';
import { InspectorSkeleton } from '../../ui/InspectorSkeleton';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { usePresence, usePresenceValue } from '../../lib/usePresence';
import { ArrowDown, X } from 'lucide-react';
import { TranscriptErrorState, TranscriptLoadingState, TranscriptSyncErrorBanner } from './area/TranscriptStates';
import { useChatScrollFollow } from './area/useChatScrollFollow';
import { useLoadEarlierMessages } from './area/useLoadEarlierMessages';
import { useInspectorPanel } from './area/useInspectorPanel';
import { useChatAreaController } from './area/useChatAreaController';
import { ChatHeaderBar, OtherApprovalsBanner } from './area/ChatHeaderBar';
import { FollowUpPanel } from './area/FollowUpPanel';
import { TodoPanelSkeleton } from './area/TodoPanelSkeleton';
import { hasRunningBackgroundJobs, useChatBackgroundJobs } from './area/useChatBackgroundJobs';
import { QueueEditBanner } from './area/QueueEditBanner';
import { restoreQueueEdit } from './area/queueEditRestore';
import { QueuedMessagesPanel } from './area/QueuedMessagesPanel';
import { ChatAreaModals } from './area/ChatAreaModals';
import { useDecisionAnswers } from './useDecisionAnswers';
import { useI18n } from '../../lib/i18n';

export { describeBotMessageTitle } from './area/chatTitles';

/**
 * 右侧工作台（W-b / headroom）：默认收起（`resolveInitialInspectorOpen(null) === false`），
 * 只有用户展开面板或点定时任务入口时才下载它的 chunk。
 *
 * 挂载点包了一层 `<ErrorBoundary>`（D221）：chunk 404 / 断网时 `import()` 的 rejection 会从 `React.lazy`
 * 里抛出来，没边界就冒到根、整页白；有了边界只把这一块换成错误卡片，对话区照旧可用。
 */
const RightTaskPanel = lazy(() =>
  import('../board/RightTaskPanel').then((m) => ({ default: m.RightTaskPanel })),
);
const DesktopPanel = lazy(() =>
  import('../desktop/DesktopPanel').then((m) => ({ default: m.DesktopPanel })),
);
const TodoPanel = lazy(() =>
  import('./area/TodoPanel').then((m) => ({ default: m.TodoPanel })),
);

export interface ChatAreaProps {
  activeBot: BotConfig | null;
  conversationId?: string | null;
  allBots: BotConfig[];
  availableModels: ModelInfo[];
  entries: ThreadEntry[];
  transcriptTruncated?: boolean;
  /** 正在拉当前 Bot 的聊天记录：消息区显示加载态，不能显示「还没有消息」。 */
  transcriptLoading?: boolean;
  /** 拉聊天记录失败的可读文案：消息区显示错误态 + 重试，也不能落空态。 */
  transcriptError?: string | null;
  /** 屏幕上已有旧消息、后台正在补拉：顶部一条提示，不动旧消息。 */
  transcriptSyncing?: boolean;
  /** 这一轮后台补拉开始的时刻（300ms 展示延迟由它算）。 */
  transcriptSyncStartedAt?: number | null;
  /** 后台补拉失败的短句：顶部原地提示 + 重试，不换成整屏错误态。 */
  transcriptSyncError?: string | null;
  /** 服务端 `/api/unread` 是否至少水合过一次，防止冷启动无本地缓存时提前覆盖远端水线。 */
  unreadHydrated?: boolean;
  onRetryTranscript?: () => void;
  liveState?: LiveStateView | null;
  tasks: BoardTask[];
  schedules?: ScheduledTask[];
  defaultTimezone?: string;
  focusSchedulesSeq?: number;
  openResetSeq?: number;
  openStopAllSeq?: number;
  toggleDesktopSeq?: number;
  extCommandRequest?: { seq: number; command: ResolvedExtensionCommand } | null;
  approvals?: ApprovalRequest[];
  onOpenMobileMenu?: () => void;
  onSendMessage: (
    text: string,
    mode?: SendMode,
    files?: File[],
    reply?: MessageReply,
    stagedUploads?: string[],
    existingAttachments?: ThreadAttachment[],
  ) => Promise<void>;
  onResetThread: (options?: { swarmAction?: 'pause' | 'cancel' }) => Promise<void>;
  onAbortThread?: () => Promise<void>;
  onSelectBot: (botId: string) => void;
  onUpdateBot: (botId: string, patch: Partial<BotConfig>) => Promise<void>;
  onSaveSchedule?: (payload: ScheduleDraftPayload, existingId?: string) => Promise<void>;
  onToggleScheduleEnabled?: (schedule: ScheduledTask, enabled: boolean) => Promise<void>;
  onRunScheduleNow?: (scheduleId: string) => Promise<void>;
  onCancelScheduleRun?: (scheduleId: string) => Promise<void>;
  onDeleteSchedule?: (scheduleId: string) => Promise<void>;
  onSteerQueue?: (submissionId: string) => Promise<void>;
  onInterruptQueue?: (submissionId: string) => Promise<void>;
  onCancelQueue?: (submissionId: string) => Promise<void>;
  onBeginEditQueue?: (submissionId: string) => Promise<EditableQueuedMessage>;
  /**
   * 清掉服务端的「编辑中」留底（N1）：用户在「智能体已空闲」弹窗里选了保留在输入框 / 放弃之后，
   * 这条消息不再属于队列，下次打开会话不该再被恢复一次。
   */
  onClearQueueEditDraft?: (conversationId: string) => Promise<void>;
  onReinsertQueue?: (input: {
    conversationId?: string;
    text: string;
    mode?: 'steer' | 'followUp';
    existingAttachments?: ThreadAttachment[];
    stagedUploads?: string[];
    replyToEntryId?: string;
    anchor?: QueuedEditAnchor;
    onlyIfBusy?: boolean;
  }) => Promise<ReinsertQueueItemResult>;
  onEditQueue?: (
    submissionId: string,
    text: string,
    options?: { keepImageUrls?: string[]; removeImageUrls?: string[]; removeImageNames?: string[] }
  ) => Promise<void>;
  onDecideApproval?: (id: string, decision: 'allow' | 'deny' | 'always') => Promise<void>;
  onUpdateTodos?: (action: TodoMutationAction, id?: string) => Promise<void>;
  onCancelFollowUp?: (followUpId: string) => Promise<void>;
  /** 没配模型时打开设置的「模型厂商」页（G-14）。 */
  onOpenProviders?: () => void;
  /** 可选：打开全局设置弹窗。 */
  onOpenSettings?: (tab?: SettingsTab) => void;
  /** 可选：打开全局命令面板 (⌘K)。 */
  onOpenCommandPalette?: () => void;
  topicsPanel?: TopicsPanelData;
  showThinking?: boolean;
  showTools?: boolean;
}

export const ChatArea: React.FC<ChatAreaProps> = ({
  activeBot,
  conversationId = null,
  allBots,
  availableModels,
  entries,
  transcriptTruncated = false,
  transcriptLoading = false,
  transcriptError = null,
  transcriptSyncing = false,
  transcriptSyncStartedAt = null,
  transcriptSyncError = null,
  unreadHydrated = false,
  onRetryTranscript,
  liveState: liveStateProp,
  tasks,
  schedules = [],
  defaultTimezone,
  focusSchedulesSeq = 0,
  openResetSeq = 0,
  openStopAllSeq = 0,
  toggleDesktopSeq = 0,
  extCommandRequest = null,
  approvals = [],
  onOpenMobileMenu,
  onSendMessage,
  onResetThread,
  onAbortThread,
  onSelectBot,
  onUpdateBot,
  onSaveSchedule,
  onToggleScheduleEnabled,
  onRunScheduleNow,
  onCancelScheduleRun,
  onDeleteSchedule,
  onSteerQueue,
  onInterruptQueue,
  onCancelQueue,
  onBeginEditQueue,
  onClearQueueEditDraft,
  onReinsertQueue,
  onEditQueue,
  onDecideApproval,
  onUpdateTodos,
  onCancelFollowUp,
  onOpenProviders,
  onOpenSettings,
  onOpenCommandPalette,
  topicsPanel,
  showThinking = true,
  showTools = false,
}) => {
  const { t } = useI18n();
  // 只按**控制面**订阅（`lib/liveBanner.ts`）：token 帧只换 `partial` / `partialThinking` / `tools` /
  // `nestedTools`，这几样由 `LiveStreamBubble` 自己在叶子里订阅，所以 `ChatArea` 不为每个 token 重画。
  const storeLiveState = useSlice((state) => state.threads.live, liveControlEqual);
  const liveState = liveStateProp !== undefined ? liveStateProp : storeLiveState;
  const {
    rightPanelOpen: rightPanelOpenRaw,
    updateRightPanelOpen,
    scheduleModalOpen,
    setScheduleModalOpen,
    editingSchedule,
    setEditingSchedule,
    detailScheduleId,
    setDetailScheduleId,
    runsDialogTarget,
    setRunsDialogTarget,
    openSchedulesInspector,
  } = useInspectorPanel(focusSchedulesSeq);

  const [desktopOpenRaw, setDesktopOpenRaw] = useState(false);
  const desktopPresence = usePresence(desktopOpenRaw, 170);
  const rightPanelPresence = usePresence(rightPanelOpenRaw, 170);
  const desktopOpen = desktopPresence.present;
  const rightPanelOpen = rightPanelPresence.present;
  const updateDesktopOpen = useCallback((next: boolean) => {
    setDesktopOpenRaw(next);
  }, []);
  const lastToggleDesktopSeqRef = useRef(toggleDesktopSeq);
  useEffect(() => {
    if (toggleDesktopSeq !== lastToggleDesktopSeqRef.current) {
      lastToggleDesktopSeqRef.current = toggleDesktopSeq;
      if (toggleDesktopSeq > 0) {
        setDesktopOpenRaw((prev) => !prev);
      }
    }
  }, [toggleDesktopSeq]);

  const currentHandoffTask = useSlice((state) => state.ui.work);
  const unreadTotal = useSlice((state) => totalUnread(state.unread.byBotId, state.session.activeBotId));
  const activeReadMark = useSlice((state) => (activeBot?.id ? state.unread.marks[activeBot.id] : undefined));
  const activeBotUnreadCount = useSlice((state) => (activeBot?.id ? (state.unread.byBotId[activeBot.id] ?? 0) : 0));
  const extensions = useSlice((state) => state.session.extensions);
  const acpAgents = useSlice((state) => state.session.acpAgents);
  const canSteerQueue = !activeBot?.acpAgentId || acpAgents.some((a) => a.id === activeBot.acpAgentId && a.supportsSteering === true);

  const markdownRuntime = useMarkdownRuntimeState();
  const scroll = useChatScrollFollow({
    entries,
    activeBotId: activeBot?.id,
    conversationId,
    markdownReady: markdownRuntime.status === 'ready',
    transcriptLoading,
    unreadHydrated,
    activeReadMark,
    activeBotUnreadCount,
  });
  const earlier = useLoadEarlierMessages(scroll.scrollContainerRef, {
    onBeforeLoadEarlier: scroll.detachAutoFollow, canAutoLoadEarlier: scroll.canAutoLoadEarlier,
  });
  const { handleScroll: handleScrollFollow } = scroll;
  const { onScrollMaybeLoad } = earlier;
  const handleChatScroll = useCallback(() => {
    handleScrollFollow();
    onScrollMaybeLoad();
  }, [handleScrollFollow, onScrollMaybeLoad]);

  const ctrl = useChatAreaController({
    activeBot,
    allBots,
    conversationId,
    entries,
    liveState,
    tasks,
    schedules,
    topicsPanel,
    onSendMessage,
    onResetThread,
    onAbortThread,
    snapToBottomForSend: scroll.snapToBottomForSend,
    detailScheduleId,
    setRunsDialogTarget,
    runsDialogTarget,
    openResetSeq,
    openStopAllSeq,
  });

  const viewport = useVisualViewport();

  const otherPendingApprovals = approvals.filter(
    (a) => a.botId !== activeBot?.id && a.status === 'pending'
  );

  const liveBannerKey = chatLiveBannerKey(liveState);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 指纹就是这几项的全部内容（见 lib/liveBanner.ts）
  const listLiveState = useMemo(() => narrowChatLiveBanner(liveState), [liveBannerKey]);
  const blockingCompaction = pickCompactionHint(listLiveState)?.blocking === true;
  const liveTurnTail = useMemo(() => {
    if (!liveState?.running || liveState.waitingForUser || blockingCompaction) {
      return { trailingProcessGroup: null, hideHeader: false };
    }
    return resolveTrailingLiveTurn({
      entries,
      tasks,
      showThinking,
      showTools,
    });
  }, [liveState?.running, liveState?.waitingForUser, blockingCompaction, entries, tasks, showThinking, showTools]);

  const markdownRuntimeError = markdownRuntime.status === 'error' && !transcriptError;
  const transcriptView = resolveTranscriptView({
    loading: transcriptLoading || markdownRuntime.status === 'loading',
    error: transcriptError || (markdownRuntimeError ? MARKDOWN_RUNTIME_LOAD_ERROR : null),
    hasEntries: entries.length > 0,
    running: Boolean(liveState && liveState.running),
  });
  const retryTranscriptView = markdownRuntimeError ? markdownRuntime.retry : onRetryTranscript;
  const activeConversationId = conversationId || liveState?.conversationId || entries[0]?.conversationId || null;
  interface QueueEditSession {
    submissionId: string;
    conversationId: string;
    botId: string;
    mode: 'steer' | 'followUp';
    original: {
      text: string;
      attachments?: ThreadAttachment[];
      reply?: MessageReply;
    };
    editingReply: MessageReply | null;
    anchor: QueuedEditAnchor;
    hasSavedDraft: boolean;
    savedDraftReply: { id: string; conversationId: string; text: string } | null;
  }

  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const inputBarHandleRef = useRef<ChatInputBarHandle | null>(null);
  const [replyTarget, setReplyTarget] = useState<{ id: string; conversationId: string; text: string } | null>(null);
  const [historyTarget, setHistoryTarget] = useState<{ conversationId: string; entryId: string } | null>(null);
  const [editingSessions, setEditingSessions] = useState<Record<string, QueueEditSession>>({});
  const [cancellingQueueEdit, setCancellingQueueEdit] = useState(false);
  const [queueEditError, setQueueEditError] = useState<string | null>(null);
  const [queueEditIdleOpen, setQueueEditIdleOpen] = useState(false);
  /** 从服务端留底恢复过一次（提示「上次编辑未保存，已恢复」）。 */
  const [queueEditRestored, setQueueEditRestored] = useState(false);
  /** 已经恢复过的留底（`conversationId:submissionId:startedAt`）：同一条消息的两次编辑不互相顶掉。 */
  const restoredQueueEditsRef = useRef<Set<string>>(new Set());

  const activeEditSession = activeConversationId ? (editingSessions[activeConversationId] ?? null) : null;
  const activeEditSessionRef = useRef(activeEditSession);
  activeEditSessionRef.current = activeEditSession;
  const replyTargetRef = useRef(replyTarget);
  replyTargetRef.current = replyTarget;
  const activeBotRef = useRef(activeBot);
  activeBotRef.current = activeBot;

  const reply = activeEditSession
    ? (activeEditSession.editingReply ?? undefined)
    : replyTarget && replyTarget.conversationId === activeConversationId
      ? { entryId: replyTarget.id, preview: replyTarget.text.trim().slice(0, 2000) }
      : undefined;
  const replyPresence = usePresenceValue(reply, 120);
  const scrollToBottomPresence = usePresence(scroll.showScrollToBottom, 130);
  useEffect(() => {
    setReplyTarget(null);
    setHistoryTarget(null);
    setQueueEditError(null);
    setQueueEditIdleOpen(false);
    setQueueEditRestored(false);
  }, [activeConversationId]);
  const handleReply = useCallback((entry: ThreadEntry) => {
    const editing = activeEditSessionRef.current;
    if (editing && editing.conversationId === entry.conversationId) {
      const nextReply: MessageReply = { entryId: entry.id, preview: entry.text.trim().slice(0, 2000) };
      setEditingSessions((prev) => {
        const cur = prev[editing.conversationId];
        if (!cur) return prev;
        return { ...prev, [editing.conversationId]: { ...cur, editingReply: nextReply } };
      });
    } else {
      setReplyTarget(entry);
    }
    composerInputRef.current?.focus({ preventScroll: true });
  }, []);

  const clearEditSession = useCallback((cid: string) => {
    setEditingSessions((prev) => {
      if (!(cid in prev)) return prev;
      const next = { ...prev };
      delete next[cid];
      return next;
    });
    setQueueEditRestored(false);
  }, []);

  /** 把一条已撤出队列的消息放进输入框并开始一次编辑会话（点「编辑」和「恢复留底」共用）。 */
  const beginEditSession = useCallback((item: EditableQueuedMessage) => {
    const bot = activeBotRef.current;
    if (!bot) return;
    const swap = inputBarHandleRef.current?.swapForQueueEdit(bot.id, {
      text: item.text,
      attachments: item.attachments,
    }) ?? { hadSavedDraft: false };
    const currentReply = replyTargetRef.current;
    const savedDraftReply =
      currentReply && currentReply.conversationId === item.conversationId
        ? { id: currentReply.id, conversationId: currentReply.conversationId, text: currentReply.text }
        : null;
    setReplyTarget(null);
    setEditingSessions((prev) => ({
      ...prev,
      [item.conversationId]: {
        submissionId: item.submissionId,
        conversationId: item.conversationId,
        botId: bot.id,
        mode: item.mode,
        original: {
          text: item.text,
          attachments: item.attachments,
          reply: item.reply,
        },
        editingReply: item.reply ?? null,
        anchor: item.anchor,
        hasSavedDraft: swap.hadSavedDraft || Boolean(savedDraftReply),
        savedDraftReply,
      },
    }));
  }, []);

  const handleStartEditQueue = useCallback(async (submissionId: string) => {
    if (!onBeginEditQueue || !activeBotRef.current) return;
    setQueueEditError(null);
    setQueueEditRestored(false);
    const item = await onBeginEditQueue(submissionId);
    beginEditSession(item);
  }, [beginEditSession, onBeginEditQueue]);

  /**
   * 重新打开会话时把服务端留底（`live.pendingQueueEdit`）恢复进输入框（N1）：响应丢失、编辑中关页面、
   * 换设备之后，那条消息已经不在队列里，只有这份留底还在。恢复后照常可以保存 / 取消编辑。
   */
  useEffect(() => {
    const pending = liveState?.pendingQueueEdit;
    const cid = activeConversationId;
    if (!pending || !cid || !activeBot) return;
    if (liveState?.conversationId && liveState.conversationId !== cid) return;
    if (editingSessions[cid]) return;
    const key = `${cid}:${pending.submissionId}:${pending.startedAt}`;
    if (restoredQueueEditsRef.current.has(key)) return;
    restoredQueueEditsRef.current.add(key);
    beginEditSession({ ...pending, conversationId: cid });
    setQueueEditRestored(true);
  }, [activeBot, activeConversationId, beginEditSession, editingSessions, liveState?.conversationId, liveState?.pendingQueueEdit]);

  const handleCancelQueueEdit = useCallback(async () => {
    const session = activeEditSessionRef.current;
    if (!session || cancellingQueueEdit || !onReinsertQueue) return;
    setQueueEditError(null);

    setCancellingQueueEdit(true);
    try {
      // N7：不再用本地 `liveState.running` 预判「智能体已空闲」。服务端的判据是 `running || queue.length > 0`，
      // 队列里还有消息时会话并不空，预判会误弹询问框、让取消编辑走不完。总是先请求，只有 `idle_rejected` 才弹。
      const outcome = await restoreQueueEdit({
        session: {
          conversationId: session.conversationId,
          text: session.original.text,
          mode: session.mode,
          attachments: session.original.attachments,
          reply: session.original.reply,
          anchor: session.anchor,
        },
        reinsertQueue: onReinsertQueue,
      });
      if (outcome === 'idle_rejected') {
        setQueueEditIdleOpen(true);
        return;
      }
      inputBarHandleRef.current?.finishQueueEdit(session.botId, {
        mode: 'restore',
        cleanupCurrentStaged: true,
      });
      setReplyTarget(session.savedDraftReply);
      clearEditSession(session.conversationId);
    } catch (err) {
      setQueueEditError(t('chat.area.cancelQueueEditError', { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setCancellingQueueEdit(false);
    }
  }, [cancellingQueueEdit, clearEditSession, onReinsertQueue, t]);

  const handleQueueEditIdleKeep = useCallback(() => {
    const session = activeEditSessionRef.current;
    if (!session) return;
    // 不再放回队列：清掉服务端留底，否则下次打开会话又会把这条消息恢复出来（N1）。
    void onClearQueueEditDraft?.(session.conversationId)?.catch(() => undefined);
    inputBarHandleRef.current?.finishQueueEdit(session.botId, { mode: 'keep-current' });
    setReplyTarget(
      session.editingReply
        ? { id: session.editingReply.entryId, conversationId: session.conversationId, text: session.editingReply.preview }
        : null,
    );
    clearEditSession(session.conversationId);
  }, [clearEditSession, onClearQueueEditDraft]);

  const handleQueueEditIdleDiscard = useCallback(() => {
    const session = activeEditSessionRef.current;
    if (!session) return;
    void onClearQueueEditDraft?.(session.conversationId)?.catch(() => undefined);
    inputBarHandleRef.current?.finishQueueEdit(session.botId, {
      mode: 'restore',
      cleanupCurrentStaged: true,
    });
    setReplyTarget(session.savedDraftReply);
    clearEditSession(session.conversationId);
  }, [clearEditSession, onClearQueueEditDraft]);

  const handleSendReply = useCallback(async (
    text: string,
    mode?: SendMode,
    files?: File[],
    submittedReply?: MessageReply,
    stagedUploads?: string[],
    existingAttachments?: ThreadAttachment[],
  ) => {
    const session = activeEditSessionRef.current;
    if (session && onReinsertQueue) {
      setQueueEditError(null);
      await onReinsertQueue({
        conversationId: session.conversationId,
        text,
        mode: session.mode,
        existingAttachments,
        stagedUploads,
        replyToEntryId: submittedReply?.entryId,
        anchor: session.anchor,
      });
      inputBarHandleRef.current?.finishQueueEdit(session.botId, {
        mode: 'restore',
        cleanupCurrentStaged: false,
      });
      setReplyTarget(session.savedDraftReply);
      clearEditSession(session.conversationId);
      return;
    }
    await ctrl.handleSendMessage(text, mode, files, submittedReply, stagedUploads, existingAttachments);
    if (submittedReply) {
      setReplyTarget((current) => current?.id === submittedReply.entryId ? null : current);
    }
  }, [clearEditSession, ctrl.handleSendMessage, onReinsertQueue]);

  const extensionCommands = useMemo(
    () => resolveExtensionCommands(extensions, activeBot?.id),
    [extensions, activeBot?.id],
  );
  const [composerPrefill, setComposerPrefill] = useState<{ seq: number; text: string } | null>(null);
  const prefillSeqRef = useRef(0);
  const [extCommandError, setExtCommandError] = useState<string | null>(null);
  const extCommandErrorPresence = usePresenceValue(extCommandError || null, 120);
  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;
  useEffect(() => {
    setExtCommandError(null);
  }, [activeConversationId]);

  const handleRunExtensionCommand = useCallback(
    async (command: ResolvedExtensionCommand, args: string) => {
      setExtCommandError(null);
      if (command.promptTemplate) {
        if (availableModels.length === 0) {
          throw new Error(t('chat.area.noModelsExtError'));
        }
        const prompt = renderCommandPrompt(command.promptTemplate, args);
        if (!prompt) return;
        // 扩展命令的 promptTemplate 是「模型写的提示词」，展开结果里可能整段是用户没说过的要求，
        // 直接当成用户消息发出去等于替用户说话。改成预填进输入框（与 `takesArgs` 分支同一套
        // `prefillRequest`：写入即聚焦），用户看得见、改得动，回车才是真的发。
        setComposerPrefill({ seq: ++prefillSeqRef.current, text: prompt });
        return;
      }
      if (!command.actionId) return;
      if (!activeConversationId) {
        throw new Error(t('chat.area.threadNotReadyExtError'));
      }
      const res = await runExtensionCommand(command.extId, activeConversationId, command.name, args);
      if (!res.ok) {
        throw new Error(res.error || t('chat.area.extCommandFailed'));
      }
    },
    [activeConversationId, availableModels.length, t],
  );

  const lastExtCommandSeqRef = useRef(0);
  useEffect(() => {
    if (!extCommandRequest || extCommandRequest.seq === lastExtCommandSeqRef.current) return;
    lastExtCommandSeqRef.current = extCommandRequest.seq;
    const { command } = extCommandRequest;
    const originCid = activeConversationIdRef.current;
    setExtCommandError(null);
    if (command.takesArgs) {
      setComposerPrefill({ seq: ++prefillSeqRef.current, text: `${command.slashCommand} ` });
      return;
    }
    // Argument-less commands run right away and nothing else restores focus after the palette closes.
    if (shouldFocusComposerAfterCommand(command.takesArgs)) {
      focusComposerAfterCommand(composerInputRef);
    }
    void handleRunExtensionCommand(command, '').catch((err) => {
      if (activeConversationIdRef.current === originCid) {
        setExtCommandError(err instanceof Error ? err.message : String(err));
      }
    });
  }, [extCommandRequest, handleRunExtensionCommand]);

  const hasTodos = Boolean(liveState?.todos && liveState.todos.length > 0);
  const hasFollowUps = Boolean(liveState?.followUps && liveState.followUps.length > 0);
  const hasRunningBgJobs = hasRunningBackgroundJobs(liveState?.backgroundJobs);
  const chatBgJobs = useChatBackgroundJobs(activeConversationId, liveState);
  const decisionAnswers = useDecisionAnswers(entries, activeConversationId);
  const locateHighlightRef = useRef<{ el: HTMLElement; timer: number } | null>(null);
  useEffect(
    () => () => {
      if (locateHighlightRef.current) {
        window.clearTimeout(locateHighlightRef.current.timer);
        delete locateHighlightRef.current.el.dataset.located;
      }
    },
    [],
  );
  const highlightLocated = useCallback((el: HTMLElement, surface = el) => {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (locateHighlightRef.current) {
      window.clearTimeout(locateHighlightRef.current.timer);
      delete locateHighlightRef.current.el.dataset.located;
    }
    surface.dataset.located = 'true';
    const timer = window.setTimeout(() => {
      delete surface.dataset.located;
      if (locateHighlightRef.current?.el === surface) {
        locateHighlightRef.current = null;
      }
    }, 900);
    locateHighlightRef.current = { el: surface, timer };
  }, []);
  const handleLocateReply = useCallback((entryId: string) => {
    const el = scroll.scrollContainerRef.current?.querySelector<HTMLElement>(`[data-chat-entry="${CSS.escape(entryId)}"]`);
    if (el) highlightLocated(el);
    else if (activeConversationId) setHistoryTarget({ conversationId: activeConversationId, entryId });
  }, [activeConversationId, highlightLocated, scroll.scrollContainerRef]);
  const closeHistoryTarget = useCallback(() => setHistoryTarget(null), []);

  return (
    <div
      style={
        viewport
          ? {
              height: `${viewport.height}px`,
              maxHeight: `${viewport.height}px`,
              transform: viewport.offsetTop > 0 ? `translateY(${viewport.offsetTop}px)` : undefined,
            }
          : undefined
      }
      className="flex-1 h-full bg-[var(--bg-surface)] text-[var(--text-primary)] flex overflow-hidden min-w-0 relative"
    >
      <div className="flex-1 flex flex-col min-w-0 h-full">
        <ChatHeaderBar
          activeBot={activeBot}
          unreadTotal={unreadTotal}
          turns={ctrl.turns}
          maxTurns={ctrl.maxTurns}
          turnBudgetTight={ctrl.turnBudgetTight}
          contextTokens={ctrl.contextTokens}
          contextWindow={ctrl.contextWindow}
          enabledBotSchedulesCount={ctrl.enabledBotSchedulesCount}
          runningBotSchedulesCount={ctrl.runningBotSchedulesCount}
          stoppableCount={ctrl.stoppableCount}
          desktopOpen={desktopOpenRaw}
          rightPanelOpen={rightPanelOpenRaw}
          hasRunningTasks={tasks.some((t) => t.status === 'running')}
          transcriptSyncing={transcriptView.kind === 'chat' && transcriptSyncing}
          transcriptSyncStartedAt={transcriptSyncStartedAt}
          transcriptSyncError={transcriptView.kind === 'chat' ? transcriptSyncError : null}
          onOpenMobileMenu={onOpenMobileMenu}
          onOpenCommandPalette={onOpenCommandPalette}
          onOpenSchedulesInspector={openSchedulesInspector}
          onOpenStopAll={() => ctrl.openStopAll()}
          onOpenConfirmReset={() => ctrl.openConfirmReset()}
          onToggleDesktop={() => updateDesktopOpen(!desktopOpenRaw)}
          onToggleRightPanel={() => updateRightPanelOpen(!rightPanelOpenRaw)}
        />

        <OtherApprovalsBanner
          otherPendingApprovals={otherPendingApprovals}
          allBots={allBots}
          onSelectBot={onSelectBot}
        />
          <div className="relative flex-1 min-w-0 min-h-0 flex flex-col">
            {/* 后台补拉失败时：顶栏下方全宽细条，有明确边界、不遮消息、不挡输入框。 */}
            {transcriptView.kind === 'chat' ? (
              <TranscriptSyncErrorBanner error={transcriptSyncError} onRetry={retryTranscriptView} />
            ) : null}

            {hasTodos || hasFollowUps || hasRunningBgJobs ? (
              <div className="px-3 sm:px-6 lg:px-10 pt-2 shrink-0 z-10">
                <div className="max-w-[780px] mx-auto w-full space-y-1.5">
                  {hasTodos ? (
                    <ErrorBoundary title="dialogs.eb.todo">
                      <Suspense fallback={<TodoPanelSkeleton />}>
                        <TodoPanel todos={liveState!.todos!} key={activeConversationId ?? undefined} onUpdateTodos={onUpdateTodos} />
                      </Suspense>
                    </ErrorBoundary>
                  ) : null}
                  {chatBgJobs.panel}
                  {hasFollowUps ? (
                    <FollowUpPanel
                      followUps={liveState!.followUps!}
                      key={`fu-${activeConversationId ?? ''}`}
                      onCancelFollowUp={onCancelFollowUp}
                    />
                  ) : null}
                </div>
              </div>
            ) : null}
            {chatBgJobs.modal}

            <div
              ref={scroll.scrollContainerRef}
              onScroll={handleChatScroll}
              className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden chat-scroll-pane [overflow-anchor:none] px-3 sm:px-6 lg:px-10 py-4 sm:py-6"
            >
              <div className="chat-stream max-w-[780px] mx-auto w-full min-h-full">
                {transcriptView.kind === 'loading' ? (
                  <TranscriptLoadingState />
                ) : transcriptView.kind === 'error' ? (
                  <TranscriptErrorState message={transcriptView.message} onRetry={retryTranscriptView} />
                ) : (
                  <ErrorBoundary key={`${activeBot?.id ?? 'chat'}:${activeConversationId ?? ''}`}>
                    <ChatMessageList
                      entries={entries}
                      activeBot={activeBot}
                      allBots={allBots}
                      tasks={tasks}
                      schedules={schedules}
                      approvals={approvals}
                      liveState={listLiveState}
                      transcriptTruncated={transcriptTruncated}
                      earlierStatus={earlier.earlierStatus}
                      onLoadEarlier={earlier.loadEarlier}
                      unreadAnchorSeq={scroll.unreadAnchorSeq}
                      showThinking={showThinking}
                      showTools={showTools}
                      onSelectBot={onSelectBot}
                      onSelectTask={ctrl.handleSelectTask}
                      onOpenHandoff={ctrl.handleOpenHandoff}
                      onOpenSubagent={ctrl.handleOpenSubagent}
                      onOpenRunsDialog={ctrl.handleOpenRunsDialog}
                      onDecideApproval={onDecideApproval}
                      onOpenLightbox={ctrl.handleOpenLightbox}
                      onOpenBotMessage={ctrl.handleOpenBotMessage}
                      onOpenCompaction={ctrl.handleOpenCompaction}
                      dismissedCompactionError={ctrl.dismissedCompactionError}
                      onDismissCompactionError={ctrl.handleDismissCompactionError}
                      decisionAnswers={decisionAnswers}
                      extensions={extensions}
                      onExtCardUpdated={patchExtCardInEntries}
                      onReply={handleReply}
                      onLocateReply={handleLocateReply}
                    />
                    {/* `liveState` 只在调用方显式传入时下发（组件测试 / SSR 静态渲染）；生产路径由 `App` 渲染，
                        没有这个 prop，气泡就自己订阅流式字段 —— token 不会经过 `ChatArea`。 */}
                    <LiveStreamBubble
                      liveState={liveStateProp}
                      running={Boolean(liveState?.running)}
                      waitingForUser={liveState?.waitingForUser}
                      blockingCompaction={blockingCompaction}
                      trailingProcessGroup={liveTurnTail.trailingProcessGroup}
                      activeBot={activeBot}
                      allBots={allBots}
                      showThinking={showThinking}
                      showTools={showTools}
                      hideHeader={liveTurnTail.hideHeader}
                      onSelectBot={onSelectBot}
                    />
                  </ErrorBoundary>
                )}
                <div ref={scroll.messagesEndRef} data-messages-end="true" />
              </div>
            </div>

            {scrollToBottomPresence.present && (
              <Hint label={t('chat.area.scrollBottom')}>
                <button
                  type="button"
                  onClick={scroll.handleScrollToBottomClick}
                  aria-label={t('chat.area.scrollBottom')}
                  aria-hidden={!scrollToBottomPresence.visible || undefined}
                  tabIndex={!scrollToBottomPresence.visible ? -1 : undefined}
                  className={`absolute bottom-3 right-3 sm:right-6 z-20 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[color-mix(in_srgb,var(--bg-elevated)_95%,transparent)] backdrop-blur-md border border-[var(--border-strong)] text-[var(--text-secondary)] shadow-md hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] active:scale-95 transition-[color,background-color,transform] duration-150 cursor-pointer select-none ${
                    scrollToBottomPresence.visible ? 'animate-toast-in' : 'animate-toast-out pointer-events-none'
                  }`}
                >
                  <ArrowDown className="w-3.5 h-3.5" />
                  <span className="text-[11px] font-medium">
                    {formatScrollBottomLabel(scroll.unreadCount, Boolean(liveState?.running))}
                  </span>
                </button>
              </Hint>
            )}
          </div>

          <div className="px-3 sm:px-6 lg:px-10 pt-2 pb-[calc(0.625rem_+_env(safe-area-inset-bottom,0px))] bg-gradient-to-t from-[var(--bg-surface)] via-[color-mix(in_srgb,var(--bg-surface)_95%,transparent)] to-transparent">
            <div className="max-w-[780px] mx-auto w-full">
              {liveState?.queue && liveState.queue.length > 0 && (
                <QueuedMessagesPanel
                  queue={liveState.queue}
                  expanded={ctrl.queueExpanded}
                  onExpandedChange={ctrl.setQueueExpanded}
                  allBots={allBots}
                  onSteerQueue={canSteerQueue ? onSteerQueue : undefined}
                  onInterruptQueue={onInterruptQueue}
                  onCancelQueue={onCancelQueue}
                  onStartEditQueue={onBeginEditQueue ? handleStartEditQueue : undefined}
                  editQueueDisabled={Boolean(activeEditSession)}
                  onEditQueue={onBeginEditQueue ? undefined : onEditQueue}
                  onOpenLightbox={(images, index) => ctrl.setLightbox({ images, index })}
                  onPreviewFullText={(queueItem) => ctrl.setPreviewQueueId(queueItem.id)}
                />
              )}

              {activeEditSession && (
                <QueueEditBanner
                  mode={activeEditSession.mode}
                  busy={Boolean(liveState?.running)}
                  waitingForUser={Boolean(liveState?.waitingForUser)}
                  cancelling={cancellingQueueEdit}
                  error={queueEditError}
                  notice={queueEditRestored ? t('chat.area.queueEditRestored') : null}
                  onCancel={() => void handleCancelQueueEdit()}
                  onDismissError={() => setQueueEditError(null)}
                  onDismissNotice={() => setQueueEditRestored(false)}
                />
              )}

              {replyPresence.present && replyPresence.value && (
                <div
                  aria-hidden={!replyPresence.visible || undefined}
                  className={`mb-1.5 flex items-center gap-1 rounded-md border-l-2 border-[var(--border-strong)] bg-[var(--bg-surface-2)] py-0.5 pl-3 pr-2.5 text-xs text-[var(--text-secondary)] ${
                    replyPresence.visible ? 'animate-banner-in' : 'animate-banner-out pointer-events-none'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => handleLocateReply(replyPresence.value!.entryId)}
                    className="min-w-0 flex-1 truncate py-1.5 text-left cursor-pointer hover:text-[var(--text-primary)]"
                  >
                    {t('chat.area.replyPrefix')}{replyPresence.value.preview}
                  </button>
                  <button
                    type="button"
                    aria-label={t('chat.area.cancelReply')}
                    onClick={() => {
                      if (activeEditSession) {
                        setEditingSessions((prev) => {
                          const cur = prev[activeEditSession.conversationId];
                          if (!cur) return prev;
                          return { ...prev, [activeEditSession.conversationId]: { ...cur, editingReply: null } };
                        });
                      } else {
                        setReplyTarget(null);
                      }
                    }}
                    className="shrink-0 rounded p-1 hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
              {extCommandErrorPresence.present && extCommandErrorPresence.value && (
                <div
                  role="alert"
                  aria-hidden={!extCommandErrorPresence.visible || undefined}
                  className={`mb-1.5 flex items-center justify-between gap-2 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-700 dark:text-rose-300 ${
                    extCommandErrorPresence.visible ? 'animate-banner-in' : 'animate-banner-out pointer-events-none'
                  }`}
                >
                  <span className="min-w-0 truncate">{extCommandErrorPresence.value}</span>
                  <button
                    type="button"
                    aria-label={t('chat.area.closeError')}
                    onClick={() => setExtCommandError(null)}
                    className="shrink-0 rounded p-0.5 hover:bg-[var(--bg-hover)] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
              <ChatInputBar
                activeBot={activeBot}
                availableModels={availableModels}
                onUpdateBot={onUpdateBot}
                conversationId={activeConversationId}
                runtimeModel={liveState?.model}
                runtimeThinkingLevel={liveState?.thinkingLevel}
                onSendMessage={handleSendReply}
                inputRef={composerInputRef}
                reply={reply}
                running={Boolean(liveState?.running && !liveState.waitingForUser)}
                onAbort={liveState?.waitingForUser ? undefined : ctrl.handleAbort}
                onOpenLightbox={(images, index) => ctrl.setLightbox({ images, index })}
                onOpenProviders={onOpenProviders}
                onOpenAcpSettings={onOpenSettings ? () => onOpenSettings('acp') : undefined}
                onBeforeSend={scroll.snapToBottomForSend}
                onSlashNewTopic={activeBot ? ({ consume }) => ctrl.openConfirmReset(consume) : undefined}
                onSlashStopAll={activeBot && ctrl.stoppableCount > 0 ? ({ consume }) => ctrl.openStopAll(consume) : undefined}
                onSlashSchedule={activeBot ? openSchedulesInspector : undefined}
                onSlashSettings={onOpenSettings ? () => onOpenSettings('general') : onOpenProviders}
                extensionCommands={extensionCommands}
                onRunExtensionCommand={handleRunExtensionCommand}
                prefillRequest={composerPrefill}
                inputBarHandleRef={inputBarHandleRef}
                queueEditMode={
                  activeEditSession
                    ? { busy: Boolean(liveState?.running), busyAction: cancellingQueueEdit }
                    : null
                }
              />
            </div>
          </div>
        </div>

        {/* 远程电脑桌面面板 (按需懒加载，默认关闭以节省流量) */}
        {desktopOpen ? (
          <ErrorBoundary title="dialogs.eb.desktop">
            <Suspense fallback={<InspectorSkeleton />}>
              <DesktopPanel
                open={desktopPresence.visible}
                onClose={() => updateDesktopOpen(false)}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}

      {/* 右侧折叠面板 (按需懒加载) */}
      {rightPanelOpen ? (
        <ErrorBoundary title="dialogs.eb.inspector">
          <Suspense fallback={<InspectorSkeleton />}>
            <RightTaskPanel
              open={rightPanelPresence.visible}
              onClose={() => updateRightPanelOpen(false)}
              tasks={tasks}
              allBots={allBots}
              activeBot={activeBot}
              liveState={liveState}
              availableModels={availableModels}
              developerMode={showTools}
              conversationId={activeConversationId}
              extensions={extensions}
              onPatchExtState={patchExtState}
              onSelectTask={(task) => {
                openWork(task);
              }}
              schedules={schedules}
              onCreateSchedule={() => {
                setEditingSchedule(null);
                setScheduleModalOpen(true);
              }}
              onViewSchedule={(schedule: ScheduledTask) => {
                setDetailScheduleId(schedule.id);
              }}
              onEditSchedule={(schedule: ScheduledTask) => {
                setEditingSchedule(schedule);
                setScheduleModalOpen(true);
              }}
              onOpenScheduleRuns={(schedule: ScheduledTask) => {
                setRunsDialogTarget({ scheduleId: schedule.id });
              }}
              onToggleScheduleEnabled={onToggleScheduleEnabled}
              onRunScheduleNow={onRunScheduleNow}
              onCancelScheduleRun={onCancelScheduleRun}
              onDeleteSchedule={onDeleteSchedule}
              onCancelFollowUp={onCancelFollowUp}
              topicsPanel={ctrl.effectiveTopicsPanel}
            />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      <ChatAreaModals
        activeBot={activeBot}
        allBots={allBots}
        botById={ctrl.botById}
        conversationId={activeConversationId}
        stopAllConversationId={ctrl.stopAllConversationId}
        showTools={showTools}
        showThinking={showThinking}
        defaultTimezone={defaultTimezone}
        currentHandoffTask={currentHandoffTask}
        openTopic={ctrl.openTopic}
        historyEntryId={historyTarget?.conversationId === activeConversationId ? historyTarget?.entryId : undefined}
        onCloseHistoryEntry={closeHistoryTarget}
        onHighlightHistoryEntry={highlightLocated}
        openTopicNextId={ctrl.openTopicNextId}
        onCloseTopic={() => ctrl.setOpenTopic(null)}
        previewQueueItem={ctrl.previewQueueItem}
        onClosePreviewQueue={() => ctrl.setPreviewQueueId(null)}
        previewBotMessage={ctrl.previewBotMessage}
        onClosePreviewBotMessage={() => ctrl.setPreviewBotMessage(null)}
        previewCompaction={ctrl.previewCompaction}
        onClosePreviewCompaction={() => ctrl.setPreviewCompaction(null)}
        scheduleModalOpen={scheduleModalOpen}
        onScheduleModalOpenChange={setScheduleModalOpen}
        editingSchedule={editingSchedule}
        onSaveSchedule={onSaveSchedule}
        detailSchedule={ctrl.detailSchedule}
        onCloseDetailSchedule={() => setDetailScheduleId(null)}
        onEditFromDetail={(schedule: ScheduledTask) => {
          setEditingSchedule(schedule);
          setScheduleModalOpen(true);
        }}
        onOpenRunsFromDetail={(schedule: ScheduledTask) => {
          setRunsDialogTarget({ scheduleId: schedule.id });
        }}
        onToggleScheduleEnabled={onToggleScheduleEnabled}
        onCancelScheduleRun={onCancelScheduleRun}
        runsDialogSchedule={ctrl.runsDialogSchedule}
        runsDialogRunId={runsDialogTarget?.runId ?? null}
        onCloseRunsDialog={() => setRunsDialogTarget(null)}
        onRunScheduleNow={onRunScheduleNow}
        confirmResetOpen={ctrl.confirmResetOpen}
        resetHasActiveSwarm={ctrl.hasActiveSwarmForReset}
        resetCanCancelSwarm={ctrl.canCancelSwarmForReset}
        resetSwarmAction={ctrl.resetSwarmAction}
        onResetSwarmActionChange={ctrl.setResetSwarmAction}
        onConfirmResetOpenChange={ctrl.handleConfirmResetOpenChange}
        resetError={ctrl.resetError}
        onClearResetError={() => ctrl.setResetError('')}
        resetting={ctrl.resetting}
        onConfirmReset={ctrl.handleConfirmReset}
        stopAllOpen={ctrl.stopAllOpen}
        onStopAllOpenChange={ctrl.handleStopAllOpenChange} onStopAllStopped={ctrl.handleStopAllStopped}
        queueEditIdlePrompt={
          activeEditSession && queueEditIdleOpen
            ? {
                open: true,
                previewText: activeEditSession.original.text,
                attachmentCount: activeEditSession.original.attachments?.length ?? 0,
                hasSavedDraft: activeEditSession.hasSavedDraft,
              }
            : null
        }
        onQueueEditIdleOpenChange={setQueueEditIdleOpen}
        onQueueEditIdleKeep={handleQueueEditIdleKeep}
        onQueueEditIdleDiscard={handleQueueEditIdleDiscard}
        lightbox={ctrl.lightbox}
        lightboxImages={ctrl.lightboxImages}
        onLightboxIndexChange={(nextIndex) => {
          if (nextIndex === null) ctrl.setLightbox(null);
          else ctrl.setLightbox((prev) => (prev ? { ...prev, index: nextIndex } : null));
        }}
        onSelectBot={onSelectBot}
      />
    </div>
  );
};
