import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BoardTask,
  BotConfig,
  LiveStateView,
  MessageReply,
  ScheduledTask,
  SendMode,
  SubagentRun,
  ThreadAttachment,
  ThreadEntry,
  Topic,
} from '../../../types';
import type { LightboxImage } from '../../dialogs/ImageLightbox';
import { api } from '../../../lib/api';
import { subagentAsTask } from '../handoff/handoffDescribe';
import { openWork } from '../../../store/state';
import { stoppableCount as countStoppableWork } from '../../../lib/stoppableCount';
import { resolveNextTopicId } from '../../../lib/topicBoundary';
import { isActiveSwarmStatus, useSwarmSelector, type SwarmState } from '../../../store/swarmStore';
import type { TopicsPanelData } from '../../sidebar/TopicList';
import { t as translate } from '../../../lib/i18n';
import { reportActionError } from '../../../app/actionNoticeStore';

export function hasActiveSwarmForResetState(s: SwarmState, conversationId?: string | null): boolean {
  if (!conversationId) return false;
  const list = s.byConversation[conversationId];
  if (list?.some((sw) => isActiveSwarmStatus(sw.status))) return true;
  return (s.paginationByConversation[conversationId]?.counts.active ?? 0) > 0;
}

export function canCancelSwarmForResetState(s: SwarmState, conversationId?: string | null): boolean {
  if (!conversationId) return false;
  const list = s.byConversation[conversationId];
  if (list?.some((sw) => sw.status === 'active' || sw.status === 'paused')) return true;
  const loadedActiveCount = list ? list.reduce((acc, sw) => acc + (isActiveSwarmStatus(sw.status) ? 1 : 0), 0) : 0;
  return (s.paginationByConversation[conversationId]?.counts.active ?? 0) > loadedActiveCount;
}

export interface UseChatAreaControllerParams {
  activeBot: BotConfig | null;
  allBots: BotConfig[];
  conversationId?: string | null;
  entries: ThreadEntry[];
  liveState: LiveStateView | null;
  tasks: BoardTask[];
  schedules: ScheduledTask[];
  topicsPanel?: TopicsPanelData;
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
  snapToBottomForSend: () => void;
  detailScheduleId?: string | null;
  setRunsDialogTarget: (target: { scheduleId: string; runId?: string | null } | null) => void;
  runsDialogTarget: { scheduleId: string; runId?: string | null } | null;
  openResetSeq?: number;
  openStopAllSeq?: number;
}

/**
 * 封装 `ChatArea` 的弹窗开关、工单/话题打开动作、重置/中止/发送回调与派生指标，
 * 让 `ChatArea.tsx` 保持轻量级布局外壳。
 */
export function useChatAreaController({
  activeBot,
  allBots,
  conversationId = null,
  entries,
  liveState,
  tasks,
  schedules,
  topicsPanel,
  onSendMessage,
  onResetThread,
  onAbortThread,
  snapToBottomForSend,
  detailScheduleId = null,
  setRunsDialogTarget,
  runsDialogTarget,
  openResetSeq = 0,
  openStopAllSeq = 0,
}: UseChatAreaControllerParams) {
  const [previewQueueId, setPreviewQueueId] = useState<string | null>(null);
  const [queueExpanded, setQueueExpanded] = useState(false);
  const [lightbox, setLightbox] = useState<{ entryId?: string; images?: LightboxImage[]; index: number } | null>(null);
  const [previewBotMessage, setPreviewBotMessage] = useState<ThreadEntry | null>(null);
  const [previewCompaction, setPreviewCompaction] = useState<ThreadEntry | null>(null);
  const [dismissedCompactionError, setDismissedCompactionError] = useState<string | null>(null);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [resetSwarmAction, setResetSwarmAction] = useState<'pause' | 'cancel'>('pause');
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState('');
  const hasActiveSwarmForReset = useSwarmSelector((s) => hasActiveSwarmForResetState(s, conversationId));
  const canCancelSwarmForReset = useSwarmSelector((s) => canCancelSwarmForResetState(s, conversationId));
  const [stopAllOpen, setStopAllOpen] = useState(false);
  const [openTopic, setOpenTopic] = useState<Topic | null>(null);
  const pendingSlashNewTopicRef = useRef<(() => void) | null>(null);
  const pendingSlashStopAllRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    pendingSlashNewTopicRef.current = null;
    pendingSlashStopAllRef.current = null;
  }, [activeBot?.id]);

  const openConfirmReset = useCallback((consume?: () => void) => {
    pendingSlashNewTopicRef.current = consume ?? null;
    setConfirmResetOpen(true);
  }, []);

  const handleConfirmResetOpenChange = useCallback((open: boolean) => {
    if (!open) pendingSlashNewTopicRef.current = null;
    setConfirmResetOpen(open);
  }, []);

  const openStopAll = useCallback((consume?: () => void) => {
    pendingSlashStopAllRef.current = consume ?? null;
    setStopAllOpen(true);
  }, []);

  const handleStopAllOpenChange = useCallback((open: boolean) => {
    if (!open) pendingSlashStopAllRef.current = null;
    setStopAllOpen(open);
  }, []);

  const handleStopAllStopped = useCallback(() => {
    const consume = pendingSlashStopAllRef.current;
    pendingSlashStopAllRef.current = null;
    consume?.();
  }, []);

  const openTopicNextId = resolveNextTopicId(openTopic, topicsPanel?.topics);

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

  const handleSendMessage = useCallback(async (
    text: string,
    mode?: SendMode,
    files?: File[],
    reply?: MessageReply,
    stagedUploads?: string[],
    existingAttachments?: ThreadAttachment[],
  ) => {
    snapToBottomForSend();
    await onSendMessage(text, mode, files, reply, stagedUploads, existingAttachments);
  }, [onSendMessage, snapToBottomForSend]);

  const handleAbort = useCallback(async () => {
    if (onAbortThread) {
      await onAbortThread();
      return;
    }
    const cid = liveState?.conversationId || entries[0]?.conversationId;
    if (cid) {
      await api(`/api/threads/${encodeURIComponent(cid)}/abort`, { method: 'POST' }).catch((err) => {
        console.error('Abort thread failed:', err);
        reportActionError(translate('app.action.abortFailed'), err);
      });
    }
  }, [onAbortThread, liveState?.conversationId, entries]);

  const handleConfirmReset = useCallback(async () => {
    if (resetting) return;
    setResetting(true);
    setResetError('');
    try {
      await onResetThread(canCancelSwarmForReset && resetSwarmAction === 'cancel' ? { swarmAction: 'cancel' } : undefined);
      const consume = pendingSlashNewTopicRef.current;
      pendingSlashNewTopicRef.current = null;
      consume?.();
    } catch (err) {
      setResetError(translate('chat.controller.resetFailed', { error: err instanceof Error ? err.message : String(err) }));
      throw err;
    } finally {
      setResetting(false);
    }
  }, [canCancelSwarmForReset, onResetThread, resetSwarmAction, resetting]);

  const botById = useCallback((id?: string) => (id ? allBots.find((b) => b.id === id) : undefined), [allBots]);

  const stopAllConversationId = liveState?.conversationId || entries[0]?.conversationId || '';
  const stoppableCount = useMemo(
    () =>
      activeBot
        ? countStoppableWork({
            botId: activeBot.id,
            conversationId: stopAllConversationId,
            tasks,
            turn: Boolean(liveState?.running && !liveState.waitingForUser),
          })
        : 0,
    [activeBot, stopAllConversationId, tasks, liveState?.running, liveState?.waitingForUser],
  );

  const lastResetSeqRef = useRef(openResetSeq);
  useEffect(() => {
    if (openResetSeq > lastResetSeqRef.current && activeBot) {
      setResetSwarmAction('pause');
      pendingSlashNewTopicRef.current = null;
      setConfirmResetOpen(true);
    }
    lastResetSeqRef.current = openResetSeq;
  }, [openResetSeq, activeBot]);

  const lastStopAllSeqRef = useRef(openStopAllSeq);
  useEffect(() => {
    if (openStopAllSeq > lastStopAllSeqRef.current && activeBot && stoppableCount > 0) {
      pendingSlashStopAllRef.current = null;
      setStopAllOpen(true);
    }
    lastStopAllSeqRef.current = openStopAllSeq;
  }, [openStopAllSeq, activeBot, stoppableCount]);

  // 行级 memo 要求越过行边界的回调身份稳定，tasks 通过 ref 读。
  const tasksRef = useRef(tasks);
  useEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);

  const findTaskForEntry = useCallback((entry: ThreadEntry) => {
    if (!entry.taskId) return null;
    return tasksRef.current.find((t) => t.id === entry.taskId) ?? null;
  }, []);

  const handleOpenHandoff = useCallback((entry: ThreadEntry, targetBot?: BotConfig) => {
    const task = findTaskForEntry(entry);
    if (task) {
      openWork(task);
      return;
    }
    const fromBotId = entry.from ?? '';
    const toBotId = entry.to ?? targetBot?.id ?? '';
    const isRecord = (fromBotId === '' && toBotId === '') || fromBotId === toBotId;
    // 找不到真实任务记录：用固定的 `handoff` 占位只携带正文，由弹窗按“记录回退”渲染，
    // 不显示任务状态 / 耗时 / 结论这些编造信息。`status` 仅用于让占位任务不再触发轮询。
    openWork({
      id: 'handoff',
      title: entry.title ?? (isRecord ? translate('chat.controller.workRecord') : translate('chat.controller.collabHandoff')),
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
      progress: '',
      error: '',
      createdAt: entry.ts,
      updatedAt: entry.ts,
      completedAt: null,
    });
  }, [findTaskForEntry]);

  /**
   * 分身卡片的「打开详情」：先按 runId 取真实 run，再开同一个执行控制台。
   *
   * 分身回执的 entry 上没有 spec / result（正文才带结论），所以不能走 `handleOpenHandoff` 那条按 entry 合成
   * 任务的路——那正是「执行目标：等待执行启动 / 兜底结论 / 耗时 0 秒」的来源。检查器「历史分身」读的是
   * `GET /api/subagents`，这里读同一个接口的单条，弹窗内容两边一致。
   * 取不到（404 / 网络错）就退回交接弹窗：至少让用户看到回执正文，而不是一个假的空结论。
   */
  const handleOpenSubagent = useCallback(
    (runId: string, entry: ThreadEntry) => {
      void api<SubagentRun>(`/api/subagents/${encodeURIComponent(runId)}`)
        .then((run) => {
          if (run && run.id) {
            openWork(subagentAsTask(run));
            return;
          }
          handleOpenHandoff(entry);
        })
        .catch(() => handleOpenHandoff(entry));
    },
    [handleOpenHandoff],
  );

  const handleSelectTask = useCallback((task: BoardTask) => openWork(task), []);
  const handleOpenRunsDialog = useCallback((scheduleId: string, runId?: string | null) => {
    setRunsDialogTarget({ scheduleId, runId });
  }, [setRunsDialogTarget]);
  const handleOpenLightbox = useCallback(
    (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => setLightbox(options),
    [],
  );
  const handleOpenBotMessage = useCallback((entry: ThreadEntry) => setPreviewBotMessage(entry), []);
  const handleOpenCompaction = useCallback((entry: ThreadEntry) => setPreviewCompaction(entry), []);
  const handleDismissCompactionError = useCallback((err: string) => setDismissedCompactionError(err), []);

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
  const detailSchedule = detailScheduleId
    ? schedules.find((s) => s.id === detailScheduleId) ?? null
    : null;

  return {
    setPreviewQueueId,
    queueExpanded,
    setQueueExpanded,
    lightbox,
    setLightbox,
    lightboxImages,
    previewQueueItem,
    previewBotMessage,
    setPreviewBotMessage,
    previewCompaction,
    setPreviewCompaction,
    dismissedCompactionError,
    confirmResetOpen,
    setConfirmResetOpen,
    openConfirmReset,
    handleConfirmResetOpenChange,
    hasActiveSwarmForReset,
    canCancelSwarmForReset,
    resetSwarmAction,
    setResetSwarmAction,
    resetting,
    resetError,
    setResetError,
    stopAllOpen,
    setStopAllOpen,
    openStopAll,
    handleStopAllOpenChange,
    handleStopAllStopped,
    openTopic,
    setOpenTopic,
    openTopicNextId,
    effectiveTopicsPanel,
    handleSendMessage,
    handleAbort,
    handleConfirmReset,
    botById,
    stopAllConversationId,
    stoppableCount,
    handleOpenHandoff,
    handleOpenSubagent,
    handleSelectTask,
    handleOpenRunsDialog,
    handleOpenLightbox,
    handleOpenBotMessage,
    handleOpenCompaction,
    handleDismissCompactionError,
    turns,
    maxTurns,
    turnBudgetTight,
    contextTokens,
    contextWindow,
    enabledBotSchedulesCount,
    runningBotSchedulesCount,
    runsDialogSchedule,
    detailSchedule,
  };
}
