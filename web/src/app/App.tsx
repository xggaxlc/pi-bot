import { McpElicitationModal } from '../components/McpElicitationModal';
import { SwarmOverlay } from '../features/swarm/SwarmOverlay';
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { Sidebar } from '../features/sidebar/Sidebar';
import {
  buildActivityView,
  pruneRecentVisits,
  readRecentVisits,
  readSidebarViewMode,
  recordRecentVisit,
  writeSidebarViewMode,
  type SidebarViewMode,
} from '../features/sidebar/sidebarActivity';
import { countPendingApprovals } from '../features/sidebar/sidebarHelpers';
import { ChatArea } from '../features/chat/ChatArea';
import { CommandPalette } from '../shell/CommandPalette';
import { stoppableCount } from '../lib/stoppableCount';
import { TooltipProvider } from '../components/Tooltip';
import { ModalSkeleton } from '../ui/ModalSkeleton';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { PasswordLoginScreen } from '../features/auth/PasswordLoginScreen';
import {
  copyProjectLink,
  fetchEditorTarget,
  getBotThreadId,
  openEditorUri,
  resolveProjectOpenMode,
  vscodeOpenFailureText,
  vscodeOpenSuccessText,
  VSCODE_OPEN_NOTICE_MS,
} from '../lib/api';
import { useAuthState } from '../lib/auth';
import { toggleRightPanelOpenShared, useRightPanelOpen } from '../features/chat/area/useInspectorPanel';
import { usePresence, usePresenceValue } from '../lib/usePresence';
import { useHashRoute } from './useHashRoute';
import { useI18n } from '../lib/i18n';
import { markBotsRead, store } from '../store/state';
import { useSlice } from '../store/useStore';
import type { SettingsTab } from '../store/route';
import type { BotConfig } from '../types';
import {
  setActiveBotId,
  setFocusSchedulesSeq,
  setMobileMenuOpen,
  setSettingsOpen,
  setSettingsTab,
} from './appStore';
import { useAppBootstrap } from './useAppBootstrap';
import { useConversationLoader } from './useConversationLoader';
import { useUnreadAndTasks } from './useUnreadAndTasks';
import { useAppEvents } from './useAppEvents';
import { useThreadActions } from './useThreadActions';
import { useBotActions } from './useBotActions';
import { useScheduleActions } from './useScheduleActions';
import { BootstrapErrorScreen, BootstrapLoadingScreen } from './AppScreens';
import { AppActionNotice } from './AppActionNotice';
import { useBootSplashGate } from './bootSplash';
import { useAppChromeSlices, useAppSessionSlices } from './useAppSlices';
import { ListSlot, useKernelPluginClients } from '../plugins';

/*
 * 拆包：重的弹窗按需加载（W-b，07-web-perf F3）。
 * 1. `React.lazy` 只在第一次真正渲染时才去下载 chunk，所以每个懒弹窗都在 `open` 时才挂载。
 * 2. 每次挂载都包一层 `<Suspense fallback={<ModalSkeleton ... />}>`。
 * 3. 骨架外面再包一层 `<ErrorBoundary>`（D221）：chunk 404 / 断网时 `import()` 的 rejection 会从
 *    `React.lazy` 里抛出来，**没有边界就一路冒到根、整页白**。边界只管这一个挂载点，失败时只把这块
 *    换成可读的错误卡片，页面其余部分照常可用。
 */
const SettingsModal = lazy(() => import('../features/settings/SettingsModal').then((m) => ({ default: m.SettingsModal })));
const EditBotModal = lazy(() => import('../components/EditBotModal').then((m) => ({ default: m.EditBotModal })));
const CreateBotModal = lazy(() => import('../components/CreateBotModal').then((m) => ({ default: m.CreateBotModal })));
const CloneBotModal = lazy(() => import('../components/CloneBotModal').then((m) => ({ default: m.CloneBotModal })));
const GroupNameModal = lazy(() => import('../components/GroupNameModal').then((m) => ({ default: m.GroupNameModal })));
const MemoryManagerModal = lazy(() =>
  import('../features/dialogs/MemoryManagerModal').then((m) => ({ default: m.MemoryManagerModal })),
);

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

  const [editingBotState, setEditingBot] = useState<BotConfig | null>(null);
  const editingBotPresence = usePresenceValue(editingBotState, 160);
  const editingBot = editingBotPresence.value;
  const [memoryModalTargetState, setMemoryModalTarget] = useState<{ bot: BotConfig; conversationId: string } | null>(null);
  const memoryModalPresence = usePresenceValue(memoryModalTargetState, 160);
  const memoryModalTarget = memoryModalPresence.value;
  const [memoryRefreshSeq, setMemoryRefreshSeq] = useState(0);
  const [createBotRequested, setCreateBotOpen] = useState(false);
  const createBotPresence = usePresence(createBotRequested, 160);
  const createBotOpen = createBotPresence.present;
  const [createBotTemplateId, setCreateBotTemplateId] = useState<string | null>(null);
  const [createGroupRequested, setCreateGroupOpen] = useState(false);
  const createGroupPresence = usePresence(createGroupRequested, 160);
  const createGroupOpen = createGroupPresence.present;
  const [cloningBotState, setCloningBot] = useState<BotConfig | null>(null);
  const cloningBotPresence = usePresenceValue(cloningBotState, 160);
  const cloningBot = cloningBotPresence.value;
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  /**
   * 命令面板「在 VS Code 中打开当前工作区」的结果提示（仓库里没有全局 toast 基础设施，这里用底部一条，不进布局）：
   * `error` 红条 `role="alert"` 留 6s（6s 自动消失，可手动关）；`info` 中性色 `role="status"` 留 1.5s ——
   * **不弹浏览器原生弹窗**，也不改顶栏布局。文案里的目录来源与工作台「工作区」区同源（`lib/api/editor.ts`）。
   */
  const [vscodeOpenNoticeState, setVscodeOpenNotice] = useState<{ tone: 'error' | 'info'; text: string } | null>(null);
  const vscodeOpenNoticePresence = usePresenceValue(vscodeOpenNoticeState, 130);
  const vscodeOpenNotice = vscodeOpenNoticePresence.value;
  const [newTopicSeq, setNewTopicSeq] = useState(0);
  const [stopAllSeq, setStopAllSeq] = useState(0);
  const [sidebarDesktopCollapsed, setSidebarDesktopCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem('pibot:sidebar-collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [sidebarViewMode, setSidebarViewMode] = useState<SidebarViewMode>(() =>
    typeof window !== 'undefined' ? readSidebarViewMode() : 'all',
  );
  const [recentVisits, setRecentVisits] = useState<Record<string, number>>(() =>
    typeof window !== 'undefined' ? readRecentVisits() : {},
  );
  const rightPanelOpen = useRightPanelOpen();
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false,
  );

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const syncViewport = () => setIsMobileViewport(window.innerWidth < 768);
    syncViewport();
    window.addEventListener('resize', syncViewport);
    return () => window.removeEventListener('resize', syncViewport);
  }, []);

  const activeBot = bots.find((b) => b.id === activeBotId) || null;
  const auth = useAuthState();

  const { loadConversation, handleRetryTranscript, sseLiveRef, transcriptSeqRef } = useConversationLoader({
    activeBotId,
    conversationId,
    entries,
    transcriptTruncated,
    entriesCursor,
    topicSeq,
    authRequired: auth.required,
  });

  const {
    loadBootstrap,
    loadBootstrapRef,
    loadTasksAndApprovals,
    loadTopics,
    loadMoreTopics,
    searchTopics,
    ensureTopicsLoaded,
    refreshTopicsIfLoaded,
    topicsLoaded,
    bootstrapping,
    bootstrapError,
  } = useAppBootstrap(conversationId);
  // Pre-fetch client plugins in parallel with /api/bootstrap once authenticated (never waits for bootstrap roundtrip).
  useKernelPluginClients({ enabled: !auth.required });
  useBootSplashGate({ bootstrapping, authRequired: auth.required, bootstrapError, hasBots: bots.length > 0 });
  const { refreshUnread, unreadHydrated, runningBotIds, activeShowThinking, activeShowTools } = useUnreadAndTasks({
    activeBot,
    globalSettingsValues,
    tasks,
    schedules,
  });

  useAppEvents({
    conversationId,
    authRequired: auth.required,
    sseLiveRef,
    transcriptSeqRef,
    loadConversation,
    loadBootstrapRef,
    loadTasksAndApprovals,
    refreshUnread,
  });

  useEffect(() => {
    if (bots.length === 0) return;
    setRecentVisits((prev) => pruneRecentVisits(bots.map((b) => b.id), prev));
  }, [bots]);

  const handleRecordRecentVisit = useCallback((botId: string) => {
    setRecentVisits((prev) => recordRecentVisit(botId, Date.now(), prev));
  }, []);

  const handleChangeSidebarViewMode = useCallback((mode: SidebarViewMode) => {
    setSidebarViewMode(mode);
    writeSidebarViewMode(mode);
  }, []);

  const handleToggleSidebarViewMode = useCallback(() => {
    setSidebarViewMode((prev) => {
      const next: SidebarViewMode = prev === 'activity' ? 'all' : 'activity';
      writeSidebarViewMode(next);
      return next;
    });
  }, []);

  const handleMarkAllRead = useCallback((botIds: string[]) => {
    markBotsRead(botIds);
  }, []);

  const handleCreatedFromTemplate = useCallback(() => setCreateBotTemplateId(null), []);
  const handleSelectBot = useCallback((botId: string) => {
    handleRecordRecentVisit(botId);
    setActiveBotId(botId);
    setMobileMenuOpen(false);
  }, [handleRecordRecentVisit]);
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
  const handleOpenCommandPalette = useCallback(() => setCommandPaletteOpen(true), []);
  const handleToggleDesktopSidebar = useCallback(() => {
    setSidebarDesktopCollapsed((prev) => {
      const next = !prev;
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem('pibot:sidebar-collapsed', next ? '1' : '0');
        } catch {
          // Ignore storage errors
        }
      }
      return next;
    });
  }, []);
  const handleToggleSidebar = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      setMobileMenuOpen(!store.get().ui.mobileMenuOpen);
      return;
    }
    handleToggleDesktopSidebar();
  }, [handleToggleDesktopSidebar]);
  const handleToggleInspector = useCallback(() => {
    toggleRightPanelOpenShared();
  }, []);
  const handleCreateBotOpen = useCallback(() => setCreateBotOpen(true), []);
  const handleCreateGroupOpen = useCallback(() => setCreateGroupOpen(true), []);
  const handleEditBot = useCallback((bot: BotConfig) => setEditingBot(bot), []);
  const handleCloneBot = useCallback((bot: BotConfig) => setCloningBot(bot), []);
  const handleReloadTopics = useCallback(() => {
    void loadTopics();
  }, [loadTopics]);
  const handleLoadMoreTopics = useCallback(() => {
    void loadMoreTopics();
  }, [loadMoreTopics]);

  /**
   * 命令面板「在 VS Code 中打开当前工作区」：与工作台「工作区」区共用同一个接口（`GET /api/editor/target`），
   * 拿到 `vscodeUri` 后直接交给浏览器（`window.location.href`，不开新标签）。
   * 失败走底部那条 `role="alert"`，不弹浏览器原生弹窗。
   */
  const handleOpenInVscode = useCallback(() => {
    const current = store.get();
    const botId = current.session.activeBotId;
    if (!botId) return;
    void fetchEditorTarget({ botId, conversationId: current.threads.conversationId })
      .then((target) => {
        // 手机 / 触摸屏 / 窄屏：`vscode://` 打不开，改复制链接（与工作台「工作区」区同一个判定）。
        const width = typeof window !== 'undefined' ? window.innerWidth : undefined;
        const touch =
          typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches === true;
        if (resolveProjectOpenMode({ touch, width }) === 'copy') {
          return copyProjectLink(target.vscodeUri).then((ok) => {
            setVscodeOpenNotice({
              tone: ok ? 'info' : 'error',
              text: ok ? t('app.vscode.copiedLink') : t('app.vscode.copyFailed'),
            });
          });
        }
        // 跳转成功才说「已打开」：协议不对（`openEditorUri` 的 scheme 守门）就不报好。
        const opened = openEditorUri(target.vscodeUri);
        setVscodeOpenNotice({
          tone: opened ? 'info' : 'error',
          text: opened
            ? vscodeOpenSuccessText(target.pathSource)
            : t('app.vscode.blockedProtocol'),
        });
        return undefined;
      })
      .catch((error: unknown) => {
        // 404 与工作台空态说同一句话（判定与文案都在 `classifyProjectLoadError`）。
        setVscodeOpenNotice({ tone: 'error', text: vscodeOpenFailureText(error) });
      });
  }, []);

  // 底部提示自灭：失败 6s（够看清原因），成功 1.5s（只是确认一下）。用户可以提前关。
  useEffect(() => {
    if (!vscodeOpenNotice) return undefined;
    const timer = setTimeout(() => setVscodeOpenNotice(null), VSCODE_OPEN_NOTICE_MS[vscodeOpenNotice.tone]);
    return () => clearTimeout(timer);
  }, [vscodeOpenNotice]);
  const handleNoopOpenTopic = useCallback(() => {}, []);
  const handleOpenTopics = useCallback(() => {
    ensureTopicsLoaded();
  }, [ensureTopicsLoaded]);

  const topicsPanel = useMemo(
    () => ({
      topics,
      truncated: topicsTruncated,
      loading: topicsLoading,
      loaded: topicsLoaded,
      error: topicsError,
      // 角标用服务端扫到的真实总数；`hasMore` 只看游标，不再拿本地条数猜还有没有下一页。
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
      topics,
      topicsTruncated,
      topicsLoading,
      topicsLoaded,
      topicsError,
      topicsTotal,
      topicsCursor,
      topicsLoadingMore,
      topicsQuery,
      handleOpenTopics,
      handleReloadTopics,
      handleLoadMoreTopics,
      searchTopics,
      handleNoopOpenTopic,
    ],
  );

  const threadActions = useThreadActions({ activeBotId, conversationId, loadTopics: refreshTopicsIfLoaded });
  const handleSendMessageWithVisit = useCallback(
    (...args: Parameters<typeof threadActions.handleSendMessage>) => {
      if (activeBotId) handleRecordRecentVisit(activeBotId);
      return threadActions.handleSendMessage(...args);
    },
    [activeBotId, handleRecordRecentVisit, threadActions.handleSendMessage],
  );
  const nextAttentionBot = useMemo(() => {
    const view = buildActivityView({
      bots,
      groups,
      activeBotId,
      isLiveRunning,
      runningBotIds,
      botStatuses,
      unreadByBot,
      unreadRows,
      pendingApprovalsByBotId: countPendingApprovals(approvals),
      recentVisits,
      stickyAttentionBotId: null,
    });
    return view.nextAttentionBot ? { id: view.nextAttentionBot.id, name: view.nextAttentionBot.name } : null;
  }, [bots, groups, activeBotId, isLiveRunning, runningBotIds, botStatuses, unreadByBot, unreadRows, approvals, recentVisits]);
  const handleJumpToNextAttention = useCallback(() => {
    if (!nextAttentionBot) return;
    handleRecordRecentVisit(nextAttentionBot.id);
    setActiveBotId(nextAttentionBot.id);
    setMobileMenuOpen(false);
  }, [nextAttentionBot, handleRecordRecentVisit]);
  const botActions = useBotActions({
    loadBootstrap,
    onCreatedFromTemplate: handleCreatedFromTemplate,
  });
  const scheduleActions = useScheduleActions();

  const activeConversationId = conversationId || liveConversationId || entries[0]?.conversationId || '';
  const handleOpenBotMemory = useCallback(
    async (bot: BotConfig) => {
      const currentCid = bot.id === activeBotId ? activeConversationId || conversationId : '';
      const resolvedCid = currentCid || (await getBotThreadId(bot.id)).conversationId;
      setMemoryModalTarget({ bot, conversationId: resolvedCid });
    },
    [activeBotId, activeConversationId, conversationId],
  );
  const activeStoppableCount = activeBot
    ? stoppableCount({
        botId: activeBot.id,
        conversationId: activeConversationId,
        tasks,
        turn: isLiveRunning,
      })
    : 0;

  if (auth.required) {
    return (
      <PasswordLoginScreen
        onAuthenticated={async () => {
          await loadBootstrap();
          await loadTasksAndApprovals();
          await refreshUnread();
          const currentBotId = store.get().session.activeBotId;
          if (currentBotId) {
            await loadConversation(currentBotId);
          }
        }}
      />
    );
  }

  if (bootstrapping) {
    return <BootstrapLoadingScreen />;
  }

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
          viewMode={sidebarViewMode}
          onChangeViewMode={handleChangeSidebarViewMode}
          recentVisits={recentVisits}
          onMarkAllRead={handleMarkAllRead}
          approvals={approvals}
          schedules={schedules}
          mobileOpen={mobileMenuOpen}
          onCloseMobile={handleCloseMobile}
          desktopCollapsed={sidebarDesktopCollapsed}
          onToggleDesktopCollapse={handleToggleDesktopSidebar}
          onSelectBot={handleSelectBot}
          onOpenSchedulesForBot={handleOpenSchedulesForBot}
          onOpenSettings={handleOpenSettings}
          onOpenCommandPalette={handleOpenCommandPalette}
          onCreateBot={handleCreateBotOpen}
          onCreateGroup={handleCreateGroupOpen}
          onMoveBot={botActions.handleMoveBot}
          onReorderBots={botActions.handleReorderBots}
          onReorderGroups={botActions.handleReorderGroups}
          onEditBot={handleEditBot}
          onCloneBot={handleCloneBot}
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
          openResetSeq={newTopicSeq}
          openStopAllSeq={stopAllSeq}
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
          onOpenCommandPalette={handleOpenCommandPalette}
          topicsPanel={topicsPanel}
        />

        {settingsOpen ? (
          <ErrorBoundary title="dialogs.eb.settings">
            <Suspense fallback={<ModalSkeleton label={t('app.loading.settings')} />}>
              <SettingsModal
                open={settingsPresence.visible}
                onOpenChange={setSettingsOpen}
                initialTab={settingsPresence.value ?? 'general'}
                onTabChange={setSettingsTab}
                activeBot={activeBot}
                allBots={bots}
                templates={templates}
                onTemplatesChanged={loadBootstrap}
                onProvidersChanged={loadBootstrap}
                onUseTemplate={(template) => {
                  setSettingsTab(null);
                  setCreateBotTemplateId(template.id);
                  setCreateBotOpen(true);
                }}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}

        {editingBot ? (
          <ErrorBoundary title="dialogs.eb.botSettings">
            <Suspense fallback={<ModalSkeleton label={t('app.loading.botSettings')} />}>
              <EditBotModal
                bot={editingBot}
                open={editingBotPresence.visible}
                onOpenChange={(open) => {
                  if (!open) setEditingBot(null);
                }}
                onSaved={loadBootstrap}
                onOpenMemory={handleOpenBotMemory}
                memoryRefreshSeq={memoryRefreshSeq}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}

        {memoryModalTarget ? (
          <ErrorBoundary title="dialogs.eb.memory">
            <Suspense fallback={<ModalSkeleton label={t('app.loading.memory')} />}>
              <MemoryManagerModal
                open={memoryModalPresence.visible}
                onOpenChange={(open) => {
                  if (!open) setMemoryModalTarget(null);
                }}
                activeBot={memoryModalTarget.bot}
                conversationId={memoryModalTarget.conversationId}
                onChanged={() => setMemoryRefreshSeq((n) => n + 1)}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}

        {createBotOpen ? (
          <ErrorBoundary title="dialogs.eb.createBot">
            <Suspense fallback={<ModalSkeleton label={t('app.loading.createBot')} />}>
              <CreateBotModal
                open={createBotPresence.visible}
                onOpenChange={(next) => {
                  setCreateBotOpen(next);
                  if (!next) setCreateBotTemplateId(null);
                }}
                groups={groups}
                templates={templates}
                acpAgents={acpAgents}
                initialTemplateId={createBotTemplateId}
                onCreate={botActions.handleCreateBot}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}

        {createGroupOpen ? (
          <ErrorBoundary title="dialogs.eb.group">
            <Suspense fallback={<ModalSkeleton label={t('app.loading.group')} />}>
              <GroupNameModal
                open={createGroupPresence.visible}
                onOpenChange={setCreateGroupOpen}
                mode="create"
                onSubmit={botActions.handleCreateGroup}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}

        {cloningBot ? (
          <ErrorBoundary title="dialogs.eb.clone">
            <Suspense fallback={<ModalSkeleton label={t('app.loading.clone')} />}>
              <CloneBotModal
                open={cloningBotPresence.visible}
                onOpenChange={(open) => {
                  if (!open) setCloningBot(null);
                }}
                bot={cloningBot}
                onClone={botActions.handleCloneBot}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}

        <CommandPalette
          open={commandPaletteOpen}
          onOpenChange={setCommandPaletteOpen}
          bots={bots}
          activeBotId={activeBotId}
          onSelectBot={handleSelectBot}
          onOpenSettings={(tab) => setSettingsTab(tab ?? 'general')}
          onNewTopic={activeBot ? () => setNewTopicSeq((n) => n + 1) : undefined}
          onStopAll={activeBot && activeStoppableCount > 0 ? () => setStopAllSeq((n) => n + 1) : undefined}
          onCreateBot={() => setCreateBotOpen(true)}
          onCreateGroup={() => setCreateGroupOpen(true)}
          onOpenInVscode={handleOpenInVscode}
          onToggleSidebar={handleToggleSidebar}
          sidebarOpen={isMobileViewport ? mobileMenuOpen : !sidebarDesktopCollapsed}
          sidebarViewMode={sidebarViewMode}
          onToggleSidebarViewMode={handleToggleSidebarViewMode}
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
        <McpElicitationModal />
        <SwarmOverlay conversationId={conversationId} availableModels={availableModels} />
        <ListSlot name="chat.overlay" botId={activeBot?.id} slotProps={{ activeBot, conversationId }} />
      </div>
    </TooltipProvider>
  );
}
