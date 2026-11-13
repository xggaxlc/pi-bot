import React, { lazy, Suspense, useState, useRef, useEffect, useMemo, useCallback } from 'react';
import {
  ApprovalRequest,
  BoardTask,
  BotConfig,
  LiveStateView,
  ModelInfo,
  ScheduledTask,
  SendMode,
  ThreadAttachment,
  ThreadEntry,
  Topic,
} from '../../types';
import type { ScheduleDraftPayload } from '../../lib/api';
import { api } from '../../lib/api';
import { BotAvatarIcon } from '../../components/BotAvatarIcon';
import { ConfirmDialog } from '../dialogs/ConfirmDialog';
import { ContextRing } from '../../components/ContextRing';
import { RightTaskPanel } from '../board/RightTaskPanel';
import { StopAllDialog } from './StopAllDialog';
import { ChatMessageList } from './ChatMessageList';
import { LiveBubble } from './LiveBubble';
import { chatLiveBannerKey, narrowChatLiveBanner } from '../../lib/liveBanner';
import { pickCompactionHint } from '../../lib/compactionHint';
import { ModalSkeleton } from '../../ui/ModalSkeleton';
import { resolveTranscriptView } from '../../lib/transcriptLoad';
import { MARKDOWN_RUNTIME_LOAD_ERROR, useMarkdownRuntimeState } from '../../lib/markdownRuntime';
import { resolveInitialInspectorOpen } from '../../lib/inspectorDefault';
import { closeWork, openWork } from '../../store/state';
import { totalUnread } from '../../lib/unread';
import { useSlice } from '../../store/useStore';
import { stoppableCount as countStoppableWork } from '../../lib/stoppableCount';
import { classifyBotMessage, SUBAGENT_DONE_LEAD, WORKER_ROUND_LEAD, workerRoundOutcomeLabel } from '../../lib/botMessageKind';
import { ChatInputBar } from './ChatInputBar';
import type { TopicsPanelData } from '../sidebar/TopicList';
import { Hint } from '../../components/Tooltip';
import {
  ArrowDown,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  Menu,
  MessageSquarePlus,
  PanelRight,
  RefreshCw,
  ShieldAlert,
  Square,
} from 'lucide-react';

const INSTANT_WINDOW_MS = 1500;
const FOLLOW_THRESHOLD = 60;

/*
 * 拆包（W-b，07-web-perf F3）：四个重弹窗按需加载。约束同 App.tsx —— **只在 `open` 时挂载**
 *（`React.lazy` 是“首次渲染时才下载”），每次挂载包一层 `<Suspense>` + `ModalSkeleton` 兜底。
 */
const BotHandoffDialog = lazy(() =>
  import('./BotHandoffDialog').then((m) => ({ default: m.BotHandoffDialog })),
);
const TopicHistoryDialog = lazy(() =>
  import('../sidebar/TopicHistoryDialog').then((m) => ({ default: m.TopicHistoryDialog })),
);
/*
 * 首屏还债第二轮（perf/web-headroom）：下面三个都是「点开才出现」的浮层，从首屏闭包里搬出去。
 * 约束同上面那些 —— 只在需要时挂载，挂载时包 `<Suspense>` + `ModalSkeleton`，不能白屏。
 */
const TextPreviewDialog = lazy(() =>
  import('../dialogs/TextPreviewDialog').then((m) => ({ default: m.TextPreviewDialog })),
);
const MessageDialog = lazy(() => import('../dialogs/MessageDialog').then((m) => ({ default: m.MessageDialog })));
const ImageLightbox = lazy(() => import('../dialogs/ImageLightbox').then((m) => ({ default: m.ImageLightbox })));
const ScheduleTaskModal = lazy(() =>
  import('../board/ScheduleTaskModal').then((m) => ({ default: m.ScheduleTaskModal })),
);
const ScheduleRunsDialog = lazy(() =>
  import('../board/ScheduleRunsDialog').then((m) => ({ default: m.ScheduleRunsDialog })),
);

/*
 * 排队行也是「有排队消息才出现」的，所以同样搬出首屏。它比弹窗敏感：用户刚敲完回车就要看到自己的
 * 消息进了队列，所以 fallback 必须是**同高同形的占位行**（见 `QueuedRowSkeleton`），不能拿一块白代。
 */
const QueuedMessageRow = lazy(() =>
  import('./QueuedMessageRow').then((m) => ({ default: m.QueuedMessageRow })),
);

/** 排队行 chunk 没到时占位：与 `QueuedMessageRow` 的根节点同高（`py-1.5` + 一行文字），不跳版。 */
const QueuedRowSkeleton: React.FC = () => (
  <div className="h-8 animate-pulse rounded-xl border border-zinc-200/80 bg-zinc-100/70" aria-hidden="true" />
);

interface ChatAreaProps {
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  availableModels: ModelInfo[];
  entries: ThreadEntry[];
  transcriptTruncated?: boolean;
  /** 正在拉当前 Bot 的聊天记录：消息区显示加载态，不能显示「还没有消息」。 */
  transcriptLoading?: boolean;
  /** 拉聊天记录失败的可读文案：消息区显示错误态 + 重试，也不能落空态。 */
  transcriptError?: string | null;
  onRetryTranscript?: () => void;
  liveState: LiveStateView | null;
  tasks: BoardTask[];
  schedules?: ScheduledTask[];
  defaultTimezone?: string;
  focusSchedulesSeq?: number;
  approvals?: ApprovalRequest[];
  onOpenMobileMenu?: () => void;
  onSendMessage: (text: string, mode?: SendMode, files?: File[]) => Promise<void>;
  onResetThread: () => Promise<void>;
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
  onEditQueue?: (
    submissionId: string,
    text: string,
    options?: { keepImageUrls?: string[]; removeImageUrls?: string[]; removeImageNames?: string[] }
  ) => Promise<void>;
  onDecideApproval?: (id: string, decision: 'allow' | 'deny' | 'always') => Promise<void>;
  /** 没配模型时打开设置的「模型厂商」页（G-14）。 */
  onOpenProviders?: () => void;
  topicsPanel?: TopicsPanelData;
  showThinking?: boolean;
  showTools?: boolean;
}

export function describeBotMessageTitle(
  entry: ThreadEntry,
  activeBotId?: string | null,
  getBot?: (id?: string) => BotConfig | undefined,
): string {
  const isOutgoing = Boolean(activeBotId && entry.from === activeBotId);
  const peerId = isOutgoing ? entry.to : entry.from;
  const kind = classifyBotMessage(entry);
  const peerBot = getBot ? getBot(peerId) : undefined;
  const peerName = peerBot?.name ?? peerId ?? '';

  // Same classification as the transcript row (D123): the dialog title must not call a self-addressed round-end
  // notice 「发给 <自己> 的消息」 either.
  if (kind === 'worker-round' || kind === 'subagent-done') {
    const outcome = workerRoundOutcomeLabel(entry.roundStatus);
    const lead = kind === 'subagent-done' ? SUBAGENT_DONE_LEAD : WORKER_ROUND_LEAD;
    return outcome ? `${lead} · ${outcome}` : lead;
  }

  if (kind === 'task-reply') {
    return isOutgoing
      ? (peerName ? `交付给 ${peerName} 的任务成果` : '交付的任务成果')
      : (peerName ? `来自 ${peerName} 的任务成果回执` : '任务成果回执');
  }

  return isOutgoing
    ? (peerName ? `发给 ${peerName} 的消息` : '发出的消息')
    : (peerName ? `来自 ${peerName} 的消息` : '收到的消息');
}

/**
 * 加载态：一个 spinner + 骨架行。加载中 ≠ 空，所以这里绝不能落到「还没有消息」的空态。
 */
const TranscriptLoadingState: React.FC = () => (
  <div
    className="h-full flex flex-col items-center justify-center text-center p-8 select-none"
    role="status"
    aria-live="polite"
    aria-busy="true"
  >
    <div className="flex items-center gap-2 text-xs text-zinc-500 font-medium">
      <span className="w-3.5 h-3.5 rounded-full border-2 border-zinc-300 border-t-zinc-600 animate-spin" />
      <span>正在加载聊天记录…</span>
    </div>
    <div className="w-full max-w-md mt-6 space-y-3" aria-hidden="true">
      {[
        { align: 'start', widths: ['70%', '45%'] },
        { align: 'end', widths: ['55%', '30%'] },
        { align: 'start', widths: ['65%', '40%'] },
      ].map((row, rowIndex) => (
        <div
          key={rowIndex}
          className={`flex flex-col gap-1.5 ${row.align === 'end' ? 'items-end' : 'items-start'}`}
        >
          {row.widths.map((width, index) => (
            <div
              key={index}
              className="h-3 rounded-full bg-zinc-200/70 animate-pulse"
              style={{ width }}
            />
          ))}
        </div>
      ))}
    </div>
  </div>
);

/**
 * 失败态：说清发生了什么 + 一个重试按钮。网络挂了不能静默当「没有消息」。
 */
const TranscriptErrorState: React.FC<{ message: string; onRetry?: () => void }> = ({ message, onRetry }) => (
  <div className="h-full flex flex-col items-center justify-center text-center p-8 select-none" role="alert">
    <div className="w-10 h-10 rounded-full bg-rose-50 border border-rose-200/70 flex items-center justify-center mb-3">
      <RefreshCw className="w-4 h-4 text-rose-500" />
    </div>
    <h3 className="font-semibold text-zinc-800 text-sm mb-1">聊天记录没能加载出来</h3>
    <p className="text-xs text-zinc-500 max-w-xs leading-relaxed">{message}</p>
    {onRetry && (
      <button
        type="button"
        onClick={onRetry}
        aria-label="重新加载聊天记录"
        className="mt-4 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-white bg-zinc-900 hover:bg-zinc-800 active:scale-95 transition-all cursor-pointer"
      >
        <RefreshCw className="w-3.5 h-3.5" />
        <span>重试</span>
      </button>
    )}
  </div>
);

export const ChatArea: React.FC<ChatAreaProps> = ({
  activeBot,
  allBots,
  availableModels,
  entries,
  transcriptTruncated = false,
  transcriptLoading = false,
  transcriptError = null,
  onRetryTranscript,
  liveState,
  tasks,
  schedules = [],
  defaultTimezone,
  focusSchedulesSeq = 0,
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
  onEditQueue,
  onDecideApproval,
  onOpenProviders,
  topicsPanel,
  showThinking = true,
  showTools = false,
}) => {
  const [previewQueueId, setPreviewQueueId] = useState<string | null>(null);
  const [queueExpanded, setQueueExpanded] = useState(false);
  const [lightbox, setLightbox] = useState<{ entryId?: string; images?: ThreadAttachment[]; index: number } | null>(null);
  const [previewBotMessage, setPreviewBotMessage] = useState<ThreadEntry | null>(null);
  const [previewCompaction, setPreviewCompaction] = useState<ThreadEntry | null>(null);
  const [dismissedCompactionError, setDismissedCompactionError] = useState<string | null>(null);
  // 检查器默认收起（首屏不挂载它的各个区块）；用户手动开 / 关过就按 localStorage 记住的来。
  const [rightPanelOpen, setRightPanelOpen] = useState<boolean>(() => {
    try {
      return resolveInitialInspectorOpen(localStorage.getItem('pi-right-inspector-open'));
    } catch {
      return resolveInitialInspectorOpen(null);
    }
  });
  const updateRightPanelOpen = (next: boolean) => {
    setRightPanelOpen(next);
    try {
      localStorage.setItem('pi-right-inspector-open', String(next));
    } catch {
      // ignore
    }
  };

  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<ScheduledTask | null>(null);
  const [runsDialogTarget, setRunsDialogTarget] = useState<{ scheduleId: string; runId?: string | null } | null>(null);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    };
  }, []);

  const openSchedulesInspector = () => {
    try {
      localStorage.setItem('pi-inspector-section-scheduled-tasks', 'true');
    } catch {
      // ignore
    }
    updateRightPanelOpen(true);
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = setTimeout(() => {
      document.getElementById('inspector-scheduled-tasks')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      scrollTimerRef.current = null;
    }, 60);
  };

  useEffect(() => {
    if (focusSchedulesSeq > 0) {
      openSchedulesInspector();
    }
  }, [focusSchedulesSeq]);

  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  /** 「开启新话题」失败的原因：确认框保持打开，原因显示在框里（不弹浏览器原生弹窗）。 */
  const [resetError, setResetError] = useState('');
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);

  // 工作详情开着哪一张现在在 store（W-f PR3，`ui.work`）：hash `#/b/:id/work/:workId` 与它双向同步，刷新还能打开同一层。
  // `null` = 关着 —— 不再另有一个 `handoffOpen` boolean（两个状态总要一起改，是 bug 的温床）。
  const currentHandoffTask = useSlice((state) => state.ui.work);
  // 标题栏的总未读（R-08）：所有 Bot 未读行数之和，与侧栏逐行同一个数（当前打开的 Bot 恒为 0）。
  const unreadTotal = useSlice((state) => totalUnread(state.unread.byBotId));
  const handoffOpen = currentHandoffTask !== null;
  const [stopAllOpen, setStopAllOpen] = useState(false);

  const [openTopic, setOpenTopic] = useState<Topic | null>(null);
  const openTopicIndex =
    openTopic && topicsPanel?.topics
      ? topicsPanel.topics.findIndex((item) => item.id === openTopic.id)
      : -1;
  const openTopicNextId =
    openTopicIndex >= 0 && topicsPanel?.topics
      ? topicsPanel.topics[openTopicIndex + 1]?.id ?? null
      : null;

  const effectiveTopicsPanel = useMemo(() => {
    if (!topicsPanel) return undefined;
    return {
      ...topicsPanel,
      onOpenTopic: (topic: Topic) => {
        setOpenTopic(topic);
        topicsPanel.onOpenTopic?.(topic);
      },
    };
  }, [topicsPanel]);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const lastBotIdRef = useRef<string | null | undefined>(undefined);
  const instantUntilRef = useRef(0);
  const lastEntriesRef = useRef<ThreadEntry[] | null>(null);
  const followingRef = useRef(true);
  const lastDistanceRef = useRef(Number.POSITIVE_INFINITY);
  // markdown / 高亮按需加载（`lib/markdownRuntime.ts`）。没到之前聊天区整体保持加载骨架，到了才一次性挂载列表。
  const markdownRuntime = useMarkdownRuntimeState();
  const markdownReady = markdownRuntime.status === 'ready';
  const lastMarkdownReadyRef = useRef(markdownReady);

  const otherPendingApprovals = approvals.filter(
    (a) => a.botId !== activeBot?.id && a.status === 'pending'
  );
  const previewQueueItem = previewQueueId
    ? liveState?.queue?.find((item) => item.id === previewQueueId) ?? null
    : null;

  const lightboxImages = useMemo(() => {
    if (!lightbox) return [];
    if (lightbox.images) return lightbox.images;
    const pick = (attachments?: ThreadAttachment[]) =>
      (attachments ?? []).filter((item) => item.kind === 'image' && item.url);
    const fromEntry = entries.find((entry) => entry.id === lightbox.entryId);
    if (fromEntry) return pick(fromEntry.attachments);
    const fromQueue = liveState?.queue?.find((item) => item.id === lightbox.entryId);
    return pick(fromQueue?.attachments);
  }, [lightbox, entries, liveState?.queue]);

  const distanceToBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight;

  const scrollToBottom = (instant = false) => {
    followingRef.current = true;
    setShowScrollToBottom(false);
    setUnreadCount(0);
    const container = scrollContainerRef.current;
    if (!container) {
      messagesEndRef.current?.scrollIntoView({ behavior: instant ? 'auto' : 'smooth' });
      return;
    }
    container.scrollTo({ top: container.scrollHeight, behavior: instant ? 'auto' : 'smooth' });
  };

  const handleScroll = () => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const distance = distanceToBottom(container);
    const prevDistance = lastDistanceRef.current;
    lastDistanceRef.current = distance;

    if (distance < FOLLOW_THRESHOLD) {
      followingRef.current = true;
      setShowScrollToBottom(false);
      setUnreadCount(0);
      return;
    }
    if (distance > prevDistance) {
      followingRef.current = false;
      setShowScrollToBottom(true);
    }
  };

  const handleScrollToBottomClick = () => {
    scrollToBottom(true);
  };

  useEffect(() => {
    const botId = activeBot?.id ?? null;
    const firstMount = lastBotIdRef.current === undefined;
    const botChanged = lastBotIdRef.current !== botId;
    const entriesChanged = lastEntriesRef.current !== entries;
    lastBotIdRef.current = botId;
    lastEntriesRef.current = entries;
    // 库刚到 = 列表刚刚一次性挂载（之前一直是加载骨架）：和首次挂载一样瞬时贴底，不等下一次 entries 变化。
    const markdownJustReady = markdownReady && !lastMarkdownReadyRef.current;
    lastMarkdownReadyRef.current = markdownReady;

    if (firstMount || botChanged || (markdownJustReady && followingRef.current)) {
      instantUntilRef.current = Date.now() + INSTANT_WINDOW_MS;
      scrollToBottom(true);
      return;
    }

    if (!followingRef.current) {
      if (entriesChanged) setUnreadCount((n) => n + 1);
      return;
    }

    scrollToBottom(Date.now() < instantUntilRef.current);
  }, [entries, liveState?.partial, liveState?.running, liveState?.tools, activeBot?.id, markdownReady]);

  const handleSendMessage = useCallback(async (text: string, mode?: SendMode, files?: File[]) => {
    followingRef.current = true;
    scrollToBottom(true);
    await onSendMessage(text, mode, files);
  }, [onSendMessage]);

  const handleAbort = useCallback(async () => {
    if (onAbortThread) {
      await onAbortThread();
      return;
    }
    const cid = liveState?.conversationId || entries[0]?.conversationId;
    if (cid) {
      await api(`/api/threads/${encodeURIComponent(cid)}/abort`, { method: 'POST' }).catch((err) =>
        console.error('Abort thread failed:', err)
      );
    }
  }, [onAbortThread, liveState?.conversationId, entries]);

  const handleConfirmReset = async () => {
    if (resetting) return;
    setResetting(true);
    setResetError('');
    try {
      await onResetThread();
    } catch (err) {
      setResetError(`开启新话题失败: ${err instanceof Error ? err.message : String(err)}`);
      // 抛回 `ConfirmDialog`：它在 onConfirm 失败时不关框，用户能看到原因并重试。
      throw err;
    } finally {
      setResetting(false);
    }
  };

  const botById = useCallback((id?: string) => (id ? allBots.find((b) => b.id === id) : undefined), [allBots]);

  /*
   * 两档停止（C1-c）：输入框里的按钮停这一轮（`onAbortThread`）；「全部停止」放在这里，先拉预览再确认。
   * 只有在真的可能有活要停的时候才出现（这一轮在跑，或这个 Bot 还有排队中/进行中的工单），没活时不添乱。
   * 数字必须等于 `stop_all_work` 真正会停的范围：别人派给这个 Bot 的工单不算（G-24，口径在 lib/stoppableCount）。
   */
  const stopAllConversationId = liveState?.conversationId || entries[0]?.conversationId || '';
  // memo：这是流式渲染的主路径（每来一个 token ChatArea 都重画），BFS 不能跟着 token 跑（W-c 的账）。
  const stoppableCount = useMemo(
    () =>
      activeBot
        ? countStoppableWork({
            botId: activeBot.id,
            conversationId: stopAllConversationId,
            tasks,
            turn: Boolean(liveState?.running),
          })
        : 0,
    [activeBot, stopAllConversationId, tasks, liveState?.running],
  );

  /*
   * 行级 memo（W-c 第三刀）要求越过行边界的回调**身份稳定**：下面这一串都是 `useCallback`，依赖只能是
   * 稳定的东西（`tasks` 通过 ref 读）。否则任务 SSE 一来 `tasks` 换数组，所有回调跟着换，整表重画。
   */
  const tasksRef = useRef(tasks);
  useEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);

  const findTaskForEntry = useCallback((entry: ThreadEntry) => {
    // 只认结构化字段（W-w）：以前是 `/#([a-zA-Z0-9_-]+)/`，正文里随便一个 `#` 都会被当任务号。
    if (!entry.taskId) return null;
    return tasksRef.current.find((t) => t.id === entry.taskId) ?? null;
  }, []);

  const handleOpenHandoff = useCallback((entry: ThreadEntry, targetBot?: BotConfig) => {
    const task = findTaskForEntry(entry);
    if (task) {
      openWork(task);
    } else {
      const fromBotId = entry.from ?? '';
      const toBotId = entry.to ?? targetBot?.id ?? '';
      const isRecord = (fromBotId === '' && toBotId === '') || fromBotId === toBotId;
      openWork({
        id: 'handoff',
        title: entry.title ?? (isRecord ? '工作记录' : '跨智能体协作传话'),
        spec: entry.text,
        result: '',
        priority: 'normal',
        status: 'completed',
        fromBotId,
        fromConversationId: '',
        toBotId,
        conversationId: null,
        runtimeTaskId: null,
        depth: 1,
        progress: '已完成',
        error: '',
        createdAt: entry.ts,
        updatedAt: entry.ts,
        completedAt: entry.ts,
      });
    }
  }, [findTaskForEntry]);

  /** 时间线里选一条工单 / 看板行（`ChatEntryRow` 的比较键是身份，所以包成稳定引用）。 */
  const handleSelectTask = useCallback((task: BoardTask) => {
    openWork(task);
  }, []);
  const handleOpenRunsDialog = useCallback((scheduleId: string, runId?: string | null) => {
    setRunsDialogTarget({ scheduleId, runId });
  }, []);
  const handleOpenLightbox = useCallback(
    (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => setLightbox(options),
    [],
  );
  const handleOpenBotMessage = useCallback((entry: ThreadEntry) => setPreviewBotMessage(entry), []);
  const handleOpenCompaction = useCallback((entry: ThreadEntry) => setPreviewCompaction(entry), []);
  const handleDismissCompactionError = useCallback((err: string) => setDismissedCompactionError(err), []);

  /*
   * 列表只看「不随 token 变」的 live 状态（W-c 第一刀）：指纹不变就让 `ChatMessageList` 拿回同一份对象，
   * 浅比较才能过；否则每来一个 token 整张时间线（以及每一条历史 markdown）都要重画一次。
   * `partial` / `partialThinking` / `tools` 不进这份对象 —— 它们是下面 `LiveBubble` 的输入。
   */
  const liveBannerKey = chatLiveBannerKey(liveState);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 指纹就是这几项的全部内容（见 lib/liveBanner.ts）
  const listLiveState = useMemo(() => narrowChatLiveBanner(liveState), [liveBannerKey]);
  /** 这一轮在等压缩：气泡不画，压缩提示条说明原因（与搬走之前同一条件）。 */
  const blockingCompaction = pickCompactionHint(listLiveState)?.blocking === true;

  const turns = liveState?.running === true && typeof liveState.turns === 'number' ? liveState.turns : null;
  const maxTurns = typeof liveState?.maxTurns === 'number' && liveState.maxTurns > 0 ? liveState.maxTurns : null;
  const turnBudgetTight = turns !== null && maxTurns !== null && turns / maxTurns >= 0.8;
  const contextTokens =
    typeof liveState?.contextTokens === 'number' && liveState.contextTokens >= 0 ? liveState.contextTokens : null;
  const contextWindow =
    typeof liveState?.contextWindow === 'number' && liveState.contextWindow > 0 ? liveState.contextWindow : null;

  const activeBotSchedules = useMemo(
    () => (activeBot ? schedules.filter((s) => s.botId === activeBot.id) : []),
    [schedules, activeBot]
  );
  const enabledBotSchedulesCount = activeBotSchedules.filter((s) => s.enabled).length;
  const runningBotSchedulesCount = activeBotSchedules.filter((s) => Boolean(s.runningRunId)).length;
  const runsDialogSchedule = runsDialogTarget
    ? schedules.find((s) => s.id === runsDialogTarget.scheduleId) ?? null
    : null;

  // 「这块区域该渲染什么」只在 `resolveTranscriptView` 里判断一次，JSX 不自己拼条件（否则那两个分支
  // 死掉也看不出来）。
  // 「库还没到」算加载态（继续显示骨架），「库加载失败」算错误态（重试按钮重新拉库）；记录本身的错误优先。
  const markdownRuntimeError = markdownRuntime.status === 'error' && !transcriptError;
  const transcriptView = resolveTranscriptView({
    loading: transcriptLoading || markdownRuntime.status === 'loading',
    error: transcriptError || (markdownRuntimeError ? MARKDOWN_RUNTIME_LOAD_ERROR : null),
    hasEntries: entries.length > 0,
    running: Boolean(liveState && liveState.running),
  });
  const retryTranscriptView = markdownRuntimeError ? markdownRuntime.retry : onRetryTranscript;

  return (
    <div className="flex-1 h-full bg-[#fbfbfb] flex flex-col overflow-hidden relative">
      {/* 顶部轻量栏 */}
      <div className="h-12 px-3 sm:px-6 pt-safe border-b border-zinc-200/60 bg-white/80 backdrop-blur-md flex items-center justify-between select-none z-10">
        <div className="flex items-center gap-2 min-w-0">
          <Hint label="打开智能体列表">
            <button
              type="button"
              onClick={onOpenMobileMenu}
              className="md:hidden p-1.5 -ml-1 rounded-lg text-zinc-600 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer"
              aria-label="打开侧边栏"
            >
              <Menu className="w-5 h-5" />
            </button>
          </Hint>

          {activeBot && (
            <div className="md:hidden flex-shrink-0 cursor-pointer" onClick={onOpenMobileMenu}>
              <BotAvatarIcon avatar={activeBot.avatar} name={activeBot.name} size="xs" />
            </div>
          )}

          <span className="font-semibold text-xs text-zinc-900 truncate max-w-[140px] sm:max-w-none">
            {activeBot?.name || '选择一个智能体'}
          </span>
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 flex-shrink-0">
          {/* 标题栏未读数（R-08）：只在 > 0 时出现 —— 0 条不该在标题栏留一个空壳。 */}
          {unreadTotal > 0 && (
            <Hint label={`其他智能体还有 ${unreadTotal} 条未读 · 在侧栏切过去看`}>
              <span
                role="status"
                aria-label={`其他智能体 ${unreadTotal} 条未读`}
                data-unread-total={unreadTotal}
                className="shrink-0 whitespace-nowrap px-1.5 py-0.5 rounded-md text-[11px] font-medium tabular-nums text-rose-700 border border-rose-200/80 bg-rose-50"
              >
                {unreadTotal} 条未读
              </span>
            </Hint>
          )}
          {turns !== null && (
            <Hint
              label={`本次回复已用 ${turns} 个工具轮次${maxTurns !== null ? ` / 上限 ${maxTurns}` : ''}`}
            >
              <span
                className={`text-[11px] tabular-nums px-1.5 py-0.5 rounded-md border truncate ${
                  turnBudgetTight
                    ? 'text-amber-700 border-amber-200 bg-amber-50'
                    : 'text-zinc-500 border-zinc-200 bg-zinc-50'
                }`}
              >
                ⚡ {turns}{maxTurns !== null ? `/${maxTurns}` : ''}
              </span>
            </Hint>
          )}

          {contextTokens !== null && contextWindow !== null && (
            <ContextRing tokens={contextTokens} window={contextWindow} />
          )}

          {activeBot && (
            <Hint
              label={
                runningBotSchedulesCount > 0
                  ? `${runningBotSchedulesCount} 个定时任务正在后台执行 · 点击在工作台查看`
                  : enabledBotSchedulesCount > 0
                    ? `当前启用 ${enabledBotSchedulesCount} 个定时任务 · 点击在工作台查看与管理`
                    : '查看或新建定时任务'
              }
            >
              <button
                type="button"
                aria-label="查看当前 Bot 的定时任务"
                onClick={openSchedulesInspector}
                className={`flex items-center gap-1 px-2 sm:px-2.5 py-1 text-xs rounded-lg transition-colors cursor-pointer tabular-nums ${
                  runningBotSchedulesCount > 0
                    ? 'bg-blue-50 text-blue-700 border border-blue-200/80'
                    : enabledBotSchedulesCount > 0
                      ? 'bg-emerald-50/80 text-emerald-700 border border-emerald-200/70 hover:bg-emerald-50'
                      : 'text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100'
                }`}
              >
                <CalendarClock className="w-3.5 h-3.5 flex-shrink-0" />
                <span className="hidden sm:inline">定时</span>
                {(enabledBotSchedulesCount > 0 || runningBotSchedulesCount > 0) && (
                  <span className="font-semibold">
                    {runningBotSchedulesCount > 0 ? `${runningBotSchedulesCount} 运行` : enabledBotSchedulesCount}
                  </span>
                )}
                {runningBotSchedulesCount > 0 && (
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
                )}
              </button>
            </Hint>
          )}

          {activeBot && stoppableCount > 0 && (
            <Hint label="停掉这个 Bot 发起的全部工作（会先列出会停什么）">
              <button
                type="button"
                aria-label="全部停止"
                onClick={() => setStopAllOpen(true)}
                className="flex items-center gap-1 px-2 sm:px-2.5 py-1 text-xs text-rose-700 bg-rose-50 border border-rose-200/80 hover:bg-rose-100 rounded-lg transition-colors cursor-pointer tabular-nums"
              >
                <Square className="w-3 h-3 fill-current" />
                <span className="hidden sm:inline">全部停止</span>
                <span className="font-semibold">{stoppableCount}</span>
              </button>
            </Hint>
          )}

          {activeBot && (
            <Hint label="清空当前上下文并开启新话题（需确认）">
              <button
                type="button"
                aria-label="清空当前上下文并开启新话题（需确认）"
                onClick={() => setConfirmResetOpen(true)}
                className="flex items-center gap-1 px-2 sm:px-2.5 py-1 text-xs text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100 rounded-lg transition-colors cursor-pointer"
              >
                <MessageSquarePlus className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">新话题</span>
              </button>
            </Hint>
          )}

          {/* 右侧面板折叠开关 */}
          <Hint label={rightPanelOpen ? '收起工作台面板' : '展开工作台面板'}>
            <button
              aria-label={rightPanelOpen ? '收起工作台面板' : '展开工作台面板'}
              type="button"
              onClick={() => updateRightPanelOpen(!rightPanelOpen)}
              className={`w-7 h-7 rounded-lg flex items-center justify-center transition-colors cursor-pointer relative ${
                rightPanelOpen
                  ? 'bg-zinc-200/90 text-zinc-900 shadow-2xs'
                  : 'text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100'
              }`}
            >
              <PanelRight className="w-4 h-4" />
              {(tasks.filter((t) => t.status === 'running').length > 0 || runningBotSchedulesCount > 0) && (
                <span className="w-1.5 h-1.5 rounded-full bg-blue-500 absolute top-1 right-1" />
              )}
            </button>
          </Hint>
        </div>
      </div>

      {/* 其它 Bot 待审批提示横幅 */}
      {otherPendingApprovals.length > 0 && (
        <div className="bg-amber-50/90 border-b border-amber-200/80 px-3 sm:px-4 py-2 flex items-center justify-between text-xs text-amber-900 z-10 animate-in fade-in select-none gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <ShieldAlert className="w-3.5 h-3.5 text-amber-600 flex-shrink-0" />
            <span className="truncate">
              智能体 <strong className="font-semibold">{allBots.find((b) => b.id === otherPendingApprovals[0].botId)?.name || otherPendingApprovals[0].botId}</strong> 等待审批
            </span>
          </div>
          <button
            type="button"
            onClick={() => onSelectBot(otherPendingApprovals[0].botId)}
            className="text-amber-800 font-semibold hover:underline flex items-center gap-1 cursor-pointer text-xs shrink-0 whitespace-nowrap"
          >
            处理 →
          </button>
        </div>
      )}

      {/* 主体双栏区域：左侧聊天，右侧折叠协作任务面板 */}
      <div className="flex-1 flex overflow-hidden min-h-0 relative">
        {/* 左侧消息主区域 */}
        <div className="flex-1 flex flex-col min-w-0 h-full">
          {/* 消息滚动区（relative 供右下角“回到底部”按钮定位，不遮挡输入框） */}
          <div className="relative flex-1 min-w-0 min-h-0 flex flex-col">
            <div
              ref={scrollContainerRef}
              onScroll={handleScroll}
              className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden px-3 sm:px-12 py-3 sm:py-6 space-y-3 sm:space-y-4"
            >
              {transcriptView.kind === 'loading' ? (
                <TranscriptLoadingState />
              ) : transcriptView.kind === 'error' ? (
                <TranscriptErrorState message={transcriptView.message} onRetry={retryTranscriptView} />
              ) : (
                <>
                  <ChatMessageList
                    entries={entries}
                    activeBot={activeBot}
                    allBots={allBots}
                    tasks={tasks}
                    schedules={schedules}
                    approvals={approvals}
                    liveState={listLiveState}
                    transcriptTruncated={transcriptTruncated}
                    showThinking={showThinking}
                    showTools={showTools}
                    onSelectBot={onSelectBot}
                    onSelectTask={handleSelectTask}
                    onOpenHandoff={handleOpenHandoff}
                    onOpenRunsDialog={handleOpenRunsDialog}
                    onDecideApproval={onDecideApproval}
                    onOpenLightbox={handleOpenLightbox}
                    onOpenBotMessage={handleOpenBotMessage}
                    onOpenCompaction={handleOpenCompaction}
                    dismissedCompactionError={dismissedCompactionError}
                    onDismissCompactionError={handleDismissCompactionError}
                  />
                  {/* 流式气泡是列表的**兄弟**（W-c 第一刀）：一个 token 只重画这一个气泡，不走整表。 */}
                  <LiveBubble
                    running={Boolean(liveState?.running)}
                    partial={liveState?.partial ?? ''}
                    partialThinking={liveState?.partialThinking}
                    tools={liveState?.tools}
                    blockingCompaction={blockingCompaction}
                    activeBot={activeBot}
                    allBots={allBots}
                    showThinking={showThinking}
                    showTools={showTools}
                    onSelectBot={onSelectBot}
                  />
                </>
              )}
              <div ref={messagesEndRef} />
            </div>

            {showScrollToBottom && (
              <Hint label="回到底部">
                <button
                  type="button"
                  onClick={handleScrollToBottomClick}
                  aria-label="回到底部"
                  className="absolute bottom-3 right-3 sm:right-6 z-20 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/95 backdrop-blur border border-zinc-200 text-zinc-600 shadow-md hover:bg-white hover:text-zinc-900 hover:border-zinc-300 active:scale-95 transition-all cursor-pointer select-none animate-in fade-in"
                >
                  <ArrowDown className="w-3.5 h-3.5" />
                  <span className="text-[11px] font-medium">
                    {unreadCount > 0 ? `${unreadCount > 99 ? '99+' : unreadCount} 条新消息` : '回到底部'}
                  </span>
                </button>
              </Hint>
            )}
          </div>

          {/* 底部输入框。还没发出去的消息钉在输入框上方，不进对话流。 */}
          <div className="p-2.5 sm:px-12 pb-[calc(0.625rem_+_env(safe-area-inset-bottom,0px))] bg-gradient-to-t from-[#fbfbfb] via-[#fbfbfb] to-transparent">
            {liveState?.queue && liveState.queue.length > 0 && (() => {
              const queue = liveState.queue;
              const hasMultiQueue = queue.length > 2;
              const displayedQueue = hasMultiQueue && !queueExpanded ? queue.slice(-2) : queue;
              const hiddenCount = queue.length - 2;

              return (
                <div className="mb-2 space-y-1.5">
                  {hasMultiQueue && queueExpanded && (
                    <div className="flex items-center justify-between px-1 text-[11px] text-zinc-500 font-medium select-none">
                      <span className="flex items-center gap-1.5">
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                        <span>待处理队列（共 {queue.length} 条）</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setQueueExpanded(false)}
                        className="inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100 px-2 py-0.5 rounded-md transition-colors cursor-pointer shrink-0 whitespace-nowrap"
                      >
                        <span>收起</span>
                        <ChevronUp className="w-3 h-3 shrink-0" />
                      </button>
                    </div>
                  )}

                  {hasMultiQueue && !queueExpanded && (
                    <button
                      type="button"
                      onClick={() => setQueueExpanded(true)}
                      className="w-full py-1 px-2.5 rounded-xl bg-zinc-100/90 hover:bg-zinc-200/80 text-zinc-600 border border-zinc-200/60 text-[11px] font-medium flex items-center justify-between transition-colors cursor-pointer shadow-2xs select-none"
                    >
                      <span className="flex items-center gap-1.5 whitespace-nowrap shrink-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse shrink-0" />
                        <span>↑ 还有 {hiddenCount} 条排队中</span>
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-zinc-500 hover:text-zinc-800 whitespace-nowrap shrink-0">
                        <span>点击展开</span>
                        <ChevronDown className="w-3 h-3 shrink-0" />
                      </span>
                    </button>
                  )}

                  <div
                    className={`space-y-1.5 overscroll-contain ${
                      queueExpanded ? 'max-h-36 sm:max-h-48 overflow-y-auto pr-0.5' : ''
                    }`}
                  >
                    <Suspense
                      fallback={displayedQueue.map((item) => (
                        <QueuedRowSkeleton key={item.id} />
                      ))}
                    >
                      {displayedQueue.map((item) => (
                        <QueuedMessageRow
                          key={item.id}
                          item={item}
                          allBots={allBots}
                          onSteerQueue={onSteerQueue}
                          onInterruptQueue={onInterruptQueue}
                          onCancelQueue={onCancelQueue}
                          onSaveEdit={onEditQueue}
                          onOpenLightbox={(images, index) => setLightbox({ images, index })}
                          onPreviewFullText={(queueItem) => setPreviewQueueId(queueItem.id)}
                        />
                      ))}
                    </Suspense>
                  </div>
                </div>
              );
            })()}

            <ChatInputBar
              activeBot={activeBot}
              availableModels={availableModels}
              onUpdateBot={onUpdateBot}
              onSendMessage={handleSendMessage}
              running={Boolean(liveState?.running)}
              onAbort={handleAbort}
              onOpenLightbox={(images, index) => setLightbox({ images, index })}
              onOpenProviders={onOpenProviders}
              onBeforeSend={() => {
                followingRef.current = true;
                scrollToBottom(true);
              }}
            />
          </div>
        </div>

        {/* 右侧折叠面板 (Inspector: 底座监控、活跃任务、历史话题、记忆与能力) */}
        <RightTaskPanel
          open={rightPanelOpen}
          onClose={() => updateRightPanelOpen(false)}
          tasks={tasks}
          allBots={allBots}
          activeBot={activeBot}
          liveState={liveState}
          availableModels={availableModels}
          developerMode={showTools}
          conversationId={liveState?.conversationId || entries[0]?.conversationId || null}
          onSelectTask={(task) => {
            openWork(task);
          }}
          schedules={schedules}
          onCreateSchedule={() => {
            setEditingSchedule(null);
            setScheduleModalOpen(true);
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
          topicsPanel={effectiveTopicsPanel}
        />
      </div>

      {/* 跨智能体消息往来弹窗 */}
      {handoffOpen ? (
        <Suspense fallback={<ModalSkeleton label="正在加载工作详情…" />}>
          <BotHandoffDialog
            open={handoffOpen}
            onOpenChange={(next) => {
              // 关掉 = 清 store；DOM 里 hash 的 `work/:id` 部分由 App 的同步 effect 跟着写回去。
              if (!next) closeWork();
            }}
            task={currentHandoffTask}
            fromBot={allBots.find((b) => b.id === currentHandoffTask?.fromBotId) || null}
            toBot={allBots.find((b) => b.id === currentHandoffTask?.toBotId) || null}
            allBots={allBots}
            showTools={showTools}
            showThinking={showThinking}
            onOpenBot={onSelectBot}
          />
        </Suspense>
      ) : null}
      {/* 历史话题详情查看器 */}
      {openTopic ? (
        <Suspense fallback={<ModalSkeleton label="正在加载话题…" />}>
          <TopicHistoryDialog
            open={Boolean(openTopic)}
            onOpenChange={(next) => {
              if (!next) setOpenTopic(null);
            }}
            conversationId={liveState?.conversationId || entries[0]?.conversationId || null}
            topic={openTopic}
            nextTopicId={openTopicNextId}
            allBots={allBots}
            showTools={showTools}
            showThinking={showThinking}
            onSelectBot={onSelectBot}
          />
        </Suspense>
      ) : null}
      {/* 队列消息全文预览弹窗（首屏还债第二轮：点开才下载） */}
      {previewQueueItem ? (
        <Suspense fallback={<ModalSkeleton label="正在加载消息…" />}>
          <TextPreviewDialog
            open
            onOpenChange={(next) => {
              if (!next) setPreviewQueueId(null);
            }}
            title={previewQueueItem.mode === 'steer' ? '干预中消息' : '排队中消息'}
            content={previewQueueItem.text ?? ''}
          />
        </Suspense>
      ) : null}
      {/* Bot 间结构化消息全文弹窗（首屏还债第二轮：点开才下载） */}
      {previewBotMessage ? (
        <Suspense fallback={<ModalSkeleton label="正在加载消息…" />}>
          <MessageDialog
            open
            onOpenChange={(open) => {
              if (!open) setPreviewBotMessage(null);
            }}
            title={describeBotMessageTitle(previewBotMessage, activeBot?.id, botById)}
            content={previewBotMessage.text ?? ''}
            allBots={allBots}
            onSelectBot={onSelectBot}
          />
        </Suspense>
      ) : null}
      {/* 压缩摘要全文弹窗 */}
      {previewCompaction ? (
        <Suspense fallback={<ModalSkeleton label="正在加载压缩摘要…" />}>
          <MessageDialog
            open
            onOpenChange={(open) => {
              if (!open) setPreviewCompaction(null);
            }}
            title="压缩摘要"
            content={previewCompaction.text ?? ''}
            allBots={allBots}
            onSelectBot={onSelectBot}
          />
        </Suspense>
      ) : null}
      {/* 新建 / 编辑定时任务弹窗 */}
      {scheduleModalOpen ? (
        <Suspense fallback={<ModalSkeleton label="正在加载定时任务…" />}>
          <ScheduleTaskModal
            open={scheduleModalOpen}
            onOpenChange={setScheduleModalOpen}
            bot={activeBot}
            editingSchedule={editingSchedule}
            defaultTimezone={defaultTimezone}
            onSave={async (payload, existingId) => {
              await onSaveSchedule?.(payload, existingId);
            }}
          />
        </Suspense>
      ) : null}
      {/* 定时任务历史运行记录与后台日志弹窗 */}
      {runsDialogSchedule ? (
        <Suspense fallback={<ModalSkeleton label="正在加载运行记录…" />}>
          <ScheduleRunsDialog
            open={runsDialogSchedule !== null}
            onOpenChange={(next) => {
              if (!next) setRunsDialogTarget(null);
            }}
            schedule={runsDialogSchedule}
            initialRunId={runsDialogTarget?.runId ?? null}
            allBots={allBots}
            onSelectBot={onSelectBot}
            onRunNow={onRunScheduleNow}
          />
        </Suspense>
      ) : null}
      {/* 开启新话题（重置上下文）二次确认 */}
      <ConfirmDialog
        open={confirmResetOpen}
        onOpenChange={(open) => {
          setConfirmResetOpen(open);
          if (!open) setResetError('');
        }}
        title="开启新话题"
        description={
          <>
            <span className="block mb-2">确定要开启新话题吗？</span>
            <span className="block text-zinc-500">· 当前上下文将被清空，智能体将开始新的对话。</span>
            <span className="block text-zinc-500">· 历史消息仍保存在当前话题中，可随时在左侧查看。</span>
            <span className="block">· 记忆不受影响。</span>
            {resetError && (
              <span role="alert" className="block mt-2 text-red-600 break-words">
                {resetError}
              </span>
            )}
          </>
        }
        confirmText="开启新话题"
        cancelText="取消"
        loading={resetting}
        onConfirm={handleConfirmReset}
      />
      {/* 全部停止（C1-c）：先列清单再确认，与 `stop_all_work` 工具走同一实现 */}
      {activeBot && (
        <StopAllDialog
          open={stopAllOpen}
          onOpenChange={setStopAllOpen}
          botId={activeBot.id}
          botName={activeBot.name}
          botNameById={(id) => botById(id)?.name}
          conversationId={stopAllConversationId}
        />
      )}

      {/* 图片放大预览（首屏还债第二轮：点开图片才下载） */}
      {lightbox ? (
        <Suspense fallback={<ModalSkeleton label="正在加载图片…" />}>
          <ImageLightbox
            images={lightboxImages}
            index={lightbox.index}
            onIndexChange={(nextIndex) => {
              if (nextIndex === null) setLightbox(null);
              else setLightbox((prev) => (prev ? { ...prev, index: nextIndex } : null));
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
};
