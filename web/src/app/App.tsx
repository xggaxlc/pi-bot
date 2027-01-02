import { useCallback, useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { McpElicitationModal } from '../components/McpElicitationModal';
import { SwarmOverlay } from '../features/swarm/SwarmOverlay';
import { Sidebar } from '../features/sidebar/Sidebar';
import { findNextAttentionBot } from '../features/sidebar/sidebarActivity';
import { countPendingApprovals } from '../features/sidebar/sidebarHelpers';
import { useSidebarShellState } from '../features/sidebar/useSidebarShellState';
import { ChatArea } from '../features/chat/ChatArea';
import { CommandPalette } from '../shell/CommandPalette';
import { stoppableCount } from '../lib/stoppableCount';
import { TooltipProvider } from '../components/Tooltip';
import { PasswordLoginScreen } from '../features/auth/PasswordLoginScreen';
import {
  copyProjectLink,
  fetchEditorTarget,
  openEditorUri,
  resolveProjectOpenMode,
  vscodeOpenFailureText,
  vscodeOpenSuccessText,
  VSCODE_OPEN_NOTICE_MS,
} from '../lib/api';
import { useAuthState } from '../lib/auth';
import { toggleRightPanelOpenShared, useRightPanelOpen } from '../features/chat/area/useInspectorPanel';
import { TOAST_EXIT_MS, usePresenceValue } from '../lib/usePresence';
import { useHashRoute } from './useHashRoute';
import { useI18n } from '../lib/i18n';
import { markBotsRead, store } from '../store/state';
import { useSlice } from '../store/useStore';
import type { SettingsTab } from '../store/route';
import { setActiveBotId, setFocusSchedulesSeq, setMobileMenuOpen, setSettingsTab } from './appStore';
import { useAppBootstrap } from './useAppBootstrap';
import { useConversationLoader } from './useConversationLoader';
import { useUnreadAndTasks } from './useUnreadAndTasks';
import { useAppEvents } from './useAppEvents';
import { useThreadActions } from './useThreadActions';
import { useBotActions } from './useBotActions';
import { useScheduleActions } from './useScheduleActions';
import { useAppModals } from './useAppModals';
import { AppModalsHost } from './AppModalsHost';
import { BootstrapErrorScreen, BootstrapLoadingScreen } from './AppScreens';
import { AppActionNotice } from './AppActionNotice';
import { useBootSplashGate } from './bootSplash';
import { useAppChromeSlices, useAppSessionSlices } from './useAppSlices';
import { KernelPluginStaleHostNotice, ListSlot, useKernelPluginClients } from '../plugins';

export default function App(): React.ReactElement {
  const bots = useSlice((state) => state.session.bots);
  // 只有 `bots` 与粗粒度 `isLiveRunning` 留在 App 里：这两条订阅各被一条接线守卫按源码钉住
  // （`test/web-transfer-import.test.ts` / `test/web-render-isolation.test.ts`），搬走等于让守卫失效。
  const {
    groups, availableModels, botStatuses, activeBotId, systemVersion, globalSettingsValues,
    templates, acpAgents, conversationId, topics, topicsTruncated, topicsLoading,
    topicsError, topicsCursor, topicsTotal, topicsLoadingMore, topicsQuery, entries,
    transcriptTruncated, entriesCursor, topicSeq, transcript,
  } = useAppSessionSlices();
  const isLiveRunning = useSlice((state) => Boolean(state.threads.live?.running && !state.threads.live.waitingForUser));
  const {
    liveConversationId, mobileMenuOpen, focusSchedulesSeq, settingsPresence, settingsOpen,
    tasks, schedules, defaultTimezone, approvals, unreadByBot, unreadRows,
  } = useAppChromeSlices();
  const { t } = useI18n();
  useHashRoute();

  const botIds = useMemo(() => bots.map((b) => b.id), [bots]);
  const sidebarShell = useSidebarShellState(botIds);
  const { handleRecordRecentVisit } = sidebarShell;
  const rightPanelOpen = useRightPanelOpen();
  const [vscodeOpenNoticeState, setVscodeOpenNotice] = useState<{ tone: 'error' | 'info'; text: string } | null>(null);
  const vscodeOpenNoticePresence = usePresenceValue(vscodeOpenNoticeState, TOAST_EXIT_MS);
  const vscodeOpenNotice = vscodeOpenNoticePresence.value;

  const activeBot = bots.find((b) => b.id === activeBotId) || null;
  const activeConversationId = conversationId || liveConversationId || entries[0]?.conversationId || '';
  const auth = useAuthState();

  const modals = useAppModals({ activeBotId, activeConversationId, conversationId });

  const { loadConversation, handleRetryTranscript, sseLiveRef, transcriptSeqRef } = useConversationLoader({
    activeBotId, conversationId, entries, transcriptTruncated, entriesCursor, topicSeq, authRequired: auth.required,
  });

  const {
    loadBootstrap, loadBootstrapRef, loadTasksAndApprovals, loadTopics, loadMoreTopics,
    searchTopics, ensureTopicsLoaded, refreshTopicsIfLoaded, topicsLoaded, bootstrapping, bootstrapError,
  } = useAppBootstrap(conversationId);
  useKernelPluginClients({ enabled: !auth.required });
  useBootSplashGate({ bootstrapping, authRequired: auth.required, bootstrapError, hasBots: bots.length > 0 });
  const { refreshUnread, unreadHydrated, runningBotIds, activeShowThinking, activeShowTools } = useUnreadAndTasks({
    activeBot, globalSettingsValues, tasks, schedules,
  });

  const handleSelectBot = useCallback((botId: string) => {
    handleRecordRecentVisit(botId);
    setActiveBotId(botId);
    setMobileMenuOpen(false);
  }, [handleRecordRecentVisit]);

  useAppEvents({
    conversationId,
    authRequired: auth.required,
    sseLiveRef,
    transcriptSeqRef,
    loadConversation,
    loadBootstrapRef,
    loadTasksAndApprovals,
    refreshUnread,
    onSelectBot: handleSelectBot,
  });

  const handleCloseMobile = useCallback(() => setMobileMenuOpen(false), []);
  const handleOpenMobileMenu = useCallback(() => setMobileMenuOpen(true), []);
  const handleOpenSchedulesForBot = useCallback((botId: string) => {
    handleRecordRecentVisit(botId);
    setActiveBotId(botId);
    setFocusSchedulesSeq((n) => n + 1);
  }, [handleRecordRecentVisit]);
  const handleOpenSettings = useCallback((tab?: SettingsTab) => {
    setSettingsTab(tab ?? 'general');
  }, []);
  const handleOpenProviders = useCallback(() => setSettingsTab('providers'), []);
  const handleToggleInspector = useCallback(() => toggleRightPanelOpenShared(), []);
  const handleReloadTopics = useCallback(() => { void loadTopics(); }, [loadTopics]);
  const handleLoadMoreTopics = useCallback(() => { void loadMoreTopics(); }, [loadMoreTopics]);
  const handleNoopOpenTopic = useCallback(() => {}, []);
  const handleOpenTopics = useCallback(() => { ensureTopicsLoaded(); }, [ensureTopicsLoaded]);
  const handleMarkAllRead = useCallback((ids: string[]) => markBotsRead(ids), []);

  /**
   * 命令面板「在 VS Code 中打开当前工作区」：与工作台「工作区」区共用 `GET /api/editor/target`。
   */
  const handleOpenInVscode = useCallback(() => {
    const current = store.get();
    const botId = current.session.activeBotId;
    if (!botId) return;
    void fetchEditorTarget({ botId, conversationId: current.threads.conversationId })
      .then((target) => {
        const width = typeof window !== 'undefined' ? window.innerWidth : undefined;
        const touch = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches === true;
        if (resolveProjectOpenMode({ touch, width }) === 'copy') {
          return copyProjectLink(target.vscodeUri).then((ok) => {
            setVscodeOpenNotice({ tone: ok ? 'info' : 'error', text: ok ? t('app.vscode.copiedLink') : t('app.vscode.copyFailed') });
          });
        }
        const opened = openEditorUri(target.vscodeUri);
        setVscodeOpenNotice({
          tone: opened ? 'info' : 'error',
          text: opened ? vscodeOpenSuccessText(target.pathSource) : t('app.vscode.blockedProtocol'),
        });
        return undefined;
      })
      .catch((error: unknown) => {
        setVscodeOpenNotice({ tone: 'error', text: vscodeOpenFailureText(error) });
      });
  }, []);

  useEffect(() => {
    if (!vscodeOpenNotice) return undefined;
    const timer = setTimeout(() => setVscodeOpenNotice(null), VSCODE_OPEN_NOTICE_MS[vscodeOpenNotice.tone]);
    return () => clearTimeout(timer);
  }, [vscodeOpenNotice]);

  const topicsPanel = useMemo(
    () => ({
      topics,
      truncated: topicsTruncated,
      loading: topicsLoading,
      loaded: topicsLoaded,
      error: topicsError,
      total: topicsTotal,
      hasMore: topicsCursor !== null,
      loadingMore: topicsLoadingMore,
      query: topicsQuery,
      onOpen: handleOpenTopics,
      onReload: handleReloadTopics,
      onLoadMore: handleLoadMoreTopics,
      onSearch: searchTopics,
      onOpenTopic: handleNoopOpenTopic,
    }),
    [
      topics, topicsTruncated, topicsLoading, topicsLoaded, topicsError, topicsTotal,
      topicsCursor, topicsLoadingMore, topicsQuery, handleOpenTopics, handleReloadTopics,
      handleLoadMoreTopics, searchTopics, handleNoopOpenTopic,
    ],
  );

  const threadActions = useThreadActions({ activeBotId, conversationId, loadTopics: refreshTopicsIfLoaded });
  const handleSendMessageWithVisit = useCallback(
    async (...args: Parameters<typeof threadActions.handleSendMessage>) => {
      await threadActions.handleSendMessage(...args);
      if (activeBotId) handleRecordRecentVisit(activeBotId);
    },
    [activeBotId, handleRecordRecentVisit, threadActions.handleSendMessage],
  );

  const nextAttentionBot = useMemo(() => {
    const found = findNextAttentionBot({
      bots, activeBotId, botStatuses, unreadByBot, unreadRows,
      pendingApprovalsByBotId: countPendingApprovals(approvals),
    });
    return found ? { id: found.id, name: found.name } : null;
  }, [bots, activeBotId, botStatuses, unreadByBot, unreadRows, approvals]);

  const handleJumpToNextAttention = useCallback(() => {
    if (!nextAttentionBot) return;
    handleRecordRecentVisit(nextAttentionBot.id);
    setActiveBotId(nextAttentionBot.id);
    setMobileMenuOpen(false);
  }, [nextAttentionBot, handleRecordRecentVisit]);

  const botActions = useBotActions({ loadBootstrap, onCreatedFromTemplate: modals.handleCreatedFromTemplate });
  const scheduleActions = useScheduleActions();

  const activeStoppableCount = activeBot
    ? stoppableCount({ botId: activeBot.id, conversationId: activeConversationId, tasks, turn: isLiveRunning })
    : 0;

  if (auth.required) {
    return (
      <PasswordLoginScreen
        onAuthenticated={async () => {
          await loadBootstrap();
          await loadTasksAndApprovals();
          await refreshUnread();
          const currentBotId = store.get().session.activeBotId;
          if (currentBotId) await loadConversation(currentBotId);
        }}
      />
    );
  }
  if (bootstrapping) return <BootstrapLoadingScreen />;
  if (bootstrapError && bots.length === 0) {
    return <BootstrapErrorScreen error={bootstrapError} onRetry={() => void loadBootstrap()} />;
  }

  return (
    <TooltipProvider delayDuration={120} skipDelayDuration={300}>
      <div className="flex h-full h-[100dvh] w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)] font-sans relative">
        <Sidebar
          version={systemVersion}
          bots={bots}
          groups={groups}
          activeBotId={activeBotId}
          onToggleBotPin={botActions.handleToggleBotPin}
          onToggleBotLocked={botActions.handleToggleBotLocked}
          onToggleGroupPin={botActions.handleToggleGroupPin}
          botStatuses={botStatuses}
          runningBotIds={runningBotIds}
          isLiveRunning={isLiveRunning}
          unreadByBot={unreadByBot}
          unreadRows={unreadRows}
          viewMode={sidebarShell.sidebarViewMode}
          onChangeViewMode={sidebarShell.handleChangeSidebarViewMode}
          recentVisits={sidebarShell.recentVisits}
          onMarkAllRead={handleMarkAllRead}
          approvals={approvals}
          schedules={schedules}
          mobileOpen={mobileMenuOpen}
          onCloseMobile={handleCloseMobile}
          desktopCollapsed={sidebarShell.sidebarDesktopCollapsed}
          onToggleDesktopCollapse={sidebarShell.handleToggleDesktopSidebar}
          onSelectBot={handleSelectBot}
          onOpenSchedulesForBot={handleOpenSchedulesForBot}
          onOpenSettings={handleOpenSettings}
          onOpenCommandPalette={modals.handleOpenCommandPalette}
          onCreateBot={modals.handleCreateBotOpen}
          onCreateGroup={modals.handleCreateGroupOpen}
          onMoveBot={botActions.handleMoveBot}
          onReorderBots={botActions.handleReorderBots}
          onReorderGroups={botActions.handleReorderGroups}
          onEditBot={modals.handleEditBot}
          onCloneBot={modals.handleCloneBot}
          onDeleteBot={botActions.handleDeleteBot}
          onDeleteGroup={botActions.handleDeleteGroup}
          onRenameGroup={botActions.handleRenameGroup}
        />

        <ChatArea
          activeBot={activeBot}
          conversationId={conversationId}
          allBots={bots}
          availableModels={availableModels}
          entries={entries}
          transcriptTruncated={transcriptTruncated}
          transcriptLoading={transcript.loading}
          transcriptError={transcript.error}
          transcriptSyncing={transcript.syncing}
          transcriptSyncStartedAt={transcript.syncStartedAt}
          transcriptSyncError={transcript.syncError}
          unreadHydrated={unreadHydrated}
          onRetryTranscript={handleRetryTranscript}
          tasks={tasks}
          schedules={schedules}
          defaultTimezone={defaultTimezone}
          focusSchedulesSeq={focusSchedulesSeq}
          openResetSeq={modals.newTopicSeq}
          openStopAllSeq={modals.stopAllSeq}
          approvals={approvals}
          showThinking={activeShowThinking}
          showTools={activeShowTools}
          onOpenMobileMenu={handleOpenMobileMenu}
          onSendMessage={handleSendMessageWithVisit}
          onResetThread={threadActions.handleResetThread}
          onAbortThread={threadActions.handleAbortThread}
          onSelectBot={handleSelectBot}
          onUpdateBot={botActions.handleUpdateBot}
          onSaveSchedule={scheduleActions.handleSaveSchedule}
          onToggleScheduleEnabled={scheduleActions.handleToggleScheduleEnabled}
          onRunScheduleNow={scheduleActions.handleRunScheduleNow}
          onCancelScheduleRun={scheduleActions.handleCancelScheduleRun}
          onDeleteSchedule={scheduleActions.handleDeleteSchedule}
          onSteerQueue={threadActions.handleSteerQueue}
          onInterruptQueue={threadActions.handleInterruptQueue}
          onCancelQueue={threadActions.handleCancelQueue}
          onBeginEditQueue={threadActions.handleBeginEditQueue}
          onClearQueueEditDraft={threadActions.handleClearQueueEditDraft}
          onReinsertQueue={threadActions.handleReinsertQueue}
          onEditQueue={threadActions.handleEditQueue}
          onDecideApproval={threadActions.handleDecideApproval}
          onUpdateTodos={threadActions.handleUpdateTodos}
          onCancelFollowUp={threadActions.handleCancelFollowUp}
          onOpenProviders={handleOpenProviders}
          onOpenSettings={handleOpenSettings}
          onOpenCommandPalette={modals.handleOpenCommandPalette}
          topicsPanel={topicsPanel}
        />

        <AppModalsHost
          modals={modals}
          settingsOpen={settingsOpen}
          settingsVisible={settingsPresence.visible}
          settingsInitialTab={settingsPresence.value ?? 'general'}
          activeBot={activeBot}
          bots={bots}
          groups={groups}
          templates={templates}
          acpAgents={acpAgents}
          onReloadBootstrap={loadBootstrap}
          onCreateBot={botActions.handleCreateBot}
          onCreateGroup={botActions.handleCreateGroup}
          onCloneBot={botActions.handleCloneBot}
        />

        <CommandPalette
          open={modals.commandPaletteOpen}
          onOpenChange={modals.setCommandPaletteOpen}
          bots={bots}
          activeBotId={activeBotId}
          onSelectBot={handleSelectBot}
          onOpenSettings={(tab) => setSettingsTab(tab ?? 'general')}
          onNewTopic={activeBot ? () => modals.setNewTopicSeq((n) => n + 1) : undefined}
          onStopAll={activeBot && activeStoppableCount > 0 ? () => modals.setStopAllSeq((n) => n + 1) : undefined}
          onCreateBot={() => modals.setCreateBotOpen(true)}
          onCreateGroup={() => modals.setCreateGroupOpen(true)}
          onOpenInVscode={handleOpenInVscode}
          onToggleSidebar={sidebarShell.handleToggleSidebar}
          sidebarOpen={sidebarShell.isMobileViewport ? mobileMenuOpen : !sidebarShell.sidebarDesktopCollapsed}
          sidebarViewMode={sidebarShell.sidebarViewMode}
          onToggleSidebarViewMode={sidebarShell.handleToggleSidebarViewMode}
          nextAttentionBot={nextAttentionBot}
          onJumpToNextAttention={handleJumpToNextAttention}
          onToggleInspector={settingsOpen ? undefined : handleToggleInspector}
          inspectorOpen={rightPanelOpen}
        />

        {/* 命令面板「在 VS Code 中打开」的就近提示：成功 1.5s / 失败 6s，固定底部、不进布局，层级低于命令面板与弹窗（z-50） */}
        {vscodeOpenNotice ? (
          <div
            role={vscodeOpenNotice.tone === 'error' ? 'alert' : 'status'}
            data-ui={vscodeOpenNotice.tone === 'error' ? 'vscode-open-error' : 'vscode-open-info'}
            data-tone={vscodeOpenNotice.tone}
            className={`fixed bottom-[calc(1rem+env(safe-area-inset-bottom,0px))] left-1/2 z-40 flex max-w-[min(92vw,30rem)] -translate-x-1/2 items-center gap-2 rounded-[var(--radius-md)] border bg-[var(--bg-elevated)] px-3 py-2 text-xs shadow-[var(--shadow-lg)] ${
              vscodeOpenNoticePresence.visible ? 'animate-toast-in' : 'animate-toast-out pointer-events-none'
            } ${
              vscodeOpenNotice.tone === 'error'
                ? 'border-rose-500/30 text-rose-700 dark:text-rose-300'
                : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
            }`}
          >
            <span className="min-w-0 flex-1 break-words">{vscodeOpenNotice.text}</span>
            <button
              type="button"
              aria-label={t('app.notice.close')}
              onClick={() => setVscodeOpenNotice(null)}
              className="shrink-0 rounded p-0.5 hover:bg-[var(--bg-hover)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}
        <AppActionNotice stacked={Boolean(vscodeOpenNotice)} />
        <KernelPluginStaleHostNotice variant="floating" />
        <McpElicitationModal />
        <SwarmOverlay conversationId={conversationId} availableModels={availableModels} />
        <ListSlot name="chat.overlay" botId={activeBot?.id} slotProps={{ activeBot, conversationId }} />
      </div>
    </TooltipProvider>
  );
}
