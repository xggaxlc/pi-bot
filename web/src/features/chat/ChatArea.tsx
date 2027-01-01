import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LightboxImage } from '../dialogs/ImageLightbox';
import type { ScheduledTask } from '../../types';
import { useVisualViewport } from '../../lib/visualViewport';
import { resolveTrailingLiveTurn } from './ChatEntryRow';
import { chatLiveBannerKey, liveControlEqual, narrowChatLiveBanner } from '../../lib/liveBanner';
import { pickCompactionHint } from '../../lib/compactionHint';
import { resolveTranscriptView } from '../../lib/transcriptLoad';
import { MARKDOWN_RUNTIME_LOAD_ERROR, useMarkdownRuntimeState } from '../../lib/markdownRuntime';
import { openWork } from '../../store/state';
import { totalUnread } from '../../lib/unread';
import { useSlice } from '../../store/useStore';
import { InspectorSkeleton } from '../../ui/InspectorSkeleton';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { usePresence, usePresenceValue } from '../../lib/usePresence';
import { useChatScrollFollow } from './area/useChatScrollFollow';
import { useLoadEarlierMessages } from './area/useLoadEarlierMessages';
import { useInspectorPanel } from './area/useInspectorPanel';
import { useChatAreaController } from './area/useChatAreaController';
import { ChatHeaderBar, OtherApprovalsBanner } from './area/ChatHeaderBar';
import { ChatAreaBanners } from './area/ChatAreaBanners';
import { ChatViewport } from './area/ChatViewport';
import { ChatComposerDock } from './area/ChatComposerDock';
import { useQueueEditSession } from './area/useQueueEditSession';
import { ChatAreaModals } from './area/ChatAreaModals';
import type { ChatAreaProps } from './area/chatAreaTypes';
import { useDecisionAnswers } from './useDecisionAnswers';
import { WorkspacePanelDock } from '../../plugins/WorkspacePanelDock';

export { describeBotMessageTitle } from './area/chatTitles';
export type { ChatAreaProps } from './area/chatAreaTypes';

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

  const rightPanelPresence = usePresence(rightPanelOpenRaw, 170);
  const rightPanelOpen = rightPanelPresence.present;

  const currentHandoffTask = useSlice((state) => state.ui.work);
  const unreadTotal = useSlice((state) => totalUnread(state.unread.byBotId, state.session.activeBotId));
  const activeReadMark = useSlice((state) => (activeBot?.id ? state.unread.marks[activeBot.id] : undefined));
  const activeBotUnreadCount = useSlice((state) => (activeBot?.id ? (state.unread.byBotId[activeBot.id] ?? 0) : 0));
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

  const queueEdit = useQueueEditSession({
    activeBot,
    activeConversationId,
    liveState,
    onBeginEditQueue,
    onClearQueueEditDraft,
    onReinsertQueue,
    onSendMessage: ctrl.handleSendMessage,
  });
  const replyPresence = usePresenceValue(queueEdit.reply, 120);
  const scrollToBottomPresence = usePresence(scroll.showScrollToBottom, 130);

  const [historyTarget, setHistoryTarget] = useState<{ conversationId: string; entryId: string } | null>(null);
  useEffect(() => {
    setHistoryTarget(null);
  }, [activeConversationId]);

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

  const handleOpenLightboxFromQueue = useCallback(
    (images: LightboxImage[], index: number) => ctrl.setLightbox({ images, index }),
    [ctrl.setLightbox],
  );
  const handlePreviewQueueItem = useCallback(
    (queueItem: { id: string }) => ctrl.setPreviewQueueId(queueItem.id),
    [ctrl.setPreviewQueueId],
  );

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
          onToggleRightPanel={() => updateRightPanelOpen(!rightPanelOpenRaw)}
        />

        <OtherApprovalsBanner
          otherPendingApprovals={otherPendingApprovals}
          allBots={allBots}
          onSelectBot={onSelectBot}
        />

        <div className="relative flex-1 min-w-0 min-h-0 flex flex-col">
          <ChatAreaBanners
            activeConversationId={activeConversationId}
            liveState={liveState}
            showSyncError={transcriptView.kind === 'chat'}
            transcriptSyncError={transcriptSyncError}
            onRetryTranscript={retryTranscriptView}
            onUpdateTodos={onUpdateTodos}
            onCancelFollowUp={onCancelFollowUp}
          />

          <ChatViewport
            scrollContainerRef={scroll.scrollContainerRef}
            messagesEndRef={scroll.messagesEndRef}
            onScroll={handleChatScroll}
            transcriptView={transcriptView}
            onRetryTranscript={retryTranscriptView}
            activeBot={activeBot}
            activeConversationId={activeConversationId}
            allBots={allBots}
            entries={entries}
            tasks={tasks}
            schedules={schedules}
            approvals={approvals}
            listLiveState={listLiveState}
            liveStateProp={liveStateProp}
            running={Boolean(liveState?.running)}
            waitingForUser={liveState?.waitingForUser}
            blockingCompaction={blockingCompaction}
            liveTurnTail={liveTurnTail}
            transcriptTruncated={transcriptTruncated}
            earlierStatus={earlier.earlierStatus}
            onLoadEarlier={earlier.loadEarlier}
            unreadAnchorSeq={scroll.unreadAnchorSeq}
            showThinking={showThinking}
            showTools={showTools}
            scrollToBottomPresent={scrollToBottomPresence.present}
            scrollToBottomVisible={scrollToBottomPresence.visible}
            unreadCount={scroll.unreadCount}
            onScrollToBottomClick={scroll.handleScrollToBottomClick}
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
            onReply={queueEdit.handleReply}
            onLocateReply={handleLocateReply}
          />
        </div>

        <ChatComposerDock
          activeBot={activeBot}
          activeConversationId={activeConversationId}
          allBots={allBots}
          availableModels={availableModels}
          liveState={liveState}
          queueExpanded={ctrl.queueExpanded}
          onQueueExpandedChange={ctrl.setQueueExpanded}
          canSteerQueue={canSteerQueue}
          onSteerQueue={onSteerQueue}
          onInterruptQueue={onInterruptQueue}
          onCancelQueue={onCancelQueue}
          onBeginEditQueue={onBeginEditQueue}
          onStartEditQueue={queueEdit.handleStartEditQueue}
          onEditQueue={onEditQueue}
          onOpenLightbox={handleOpenLightboxFromQueue}
          onPreviewQueueItem={handlePreviewQueueItem}
          activeEditSession={queueEdit.activeEditSession}
          cancellingQueueEdit={queueEdit.cancellingQueueEdit}
          queueEditError={queueEdit.queueEditError}
          queueEditRestored={queueEdit.queueEditRestored}
          onCancelQueueEdit={() => void queueEdit.handleCancelQueueEdit()}
          onDismissQueueEditError={() => queueEdit.setQueueEditError(null)}
          onDismissQueueEditNotice={() => queueEdit.setQueueEditRestored(false)}
          reply={queueEdit.reply}
          replyPresencePresent={replyPresence.present}
          replyPresenceVisible={replyPresence.visible}
          replyPresenceValue={replyPresence.value}
          onLocateReply={handleLocateReply}
          onClearReply={queueEdit.handleClearReply}
          onUpdateBot={onUpdateBot}
          onSendMessage={queueEdit.handleSendReply}
          composerInputRef={queueEdit.composerInputRef}
          inputBarHandleRef={queueEdit.inputBarHandleRef}
          onAbort={ctrl.handleAbort}
          onOpenProviders={onOpenProviders}
          onOpenSettings={onOpenSettings}
          onBeforeSend={scroll.snapToBottomForSend}
          onSlashNewTopic={activeBot ? ({ consume }) => ctrl.openConfirmReset(consume) : undefined}
          onSlashStopAll={activeBot && ctrl.stoppableCount > 0 ? ({ consume }) => ctrl.openStopAll(consume) : undefined}
          onSlashSchedule={activeBot ? openSchedulesInspector : undefined}
        />
      </div>

      {/* 插件工作区并排分栏（通用可扩展面板位，随插件动态挂载与卸载） */}
      <WorkspacePanelDock activeBot={activeBot} conversationId={activeConversationId} />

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
          queueEdit.activeEditSession && queueEdit.queueEditIdleOpen
            ? {
                open: true,
                previewText: queueEdit.activeEditSession.original.text,
                attachmentCount: queueEdit.activeEditSession.original.attachments?.length ?? 0,
                hasSavedDraft: queueEdit.activeEditSession.hasSavedDraft,
              }
            : null
        }
        onQueueEditIdleOpenChange={queueEdit.setQueueEditIdleOpen}
        onQueueEditIdleKeep={queueEdit.handleQueueEditIdleKeep}
        onQueueEditIdleDiscard={queueEdit.handleQueueEditIdleDiscard}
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
