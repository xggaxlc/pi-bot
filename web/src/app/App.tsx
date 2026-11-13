import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Sidebar } from '../features/sidebar/Sidebar';
import { ChatArea } from '../features/chat/ChatArea';
import { CommandPalette } from '../shell/CommandPalette';
import { stoppableCount } from '../lib/stoppableCount';
import {
  beginTranscriptSwitch,
  loadTranscript,
  nextTranscriptState,
} from '../lib/transcriptLoad';
import { applyTranscriptLoad } from '../lib/transcriptSync';
import { TooltipProvider } from '../components/Tooltip';
import { ModalSkeleton } from '../ui/ModalSkeleton';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { api } from '../lib/api';
import { useHashRoute } from './useHashRoute';
import { store } from '../store/state';
import { useSlice } from '../store/useStore';
import type { BotConfig, LiveStateView, ThreadEntry } from '../types';
import {
  setActiveBotId,
  setConversationId,
  setEntries,
  setFocusSchedulesSeq,
  setLiveState,
  setMobileMenuOpen,
  setSettingsOpen,
  setSettingsTab,
  setTranscript,
  setTranscriptTruncated,
} from './appStore';
import { useAppBootstrap } from './useAppBootstrap';
import { useUnreadAndTasks } from './useUnreadAndTasks';
import { useAppEvents } from './useAppEvents';
import { useThreadActions } from './useThreadActions';
import { useBotActions } from './useBotActions';
import { useScheduleActions } from './useScheduleActions';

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

export default function App() {
  const bots = useSlice((state) => state.session.bots);
  const groups = useSlice((state) => state.session.groups);
  const availableModels = useSlice((state) => state.session.models);
  const botStatuses = useSlice((state) => state.session.statuses);
  const activeBotId = useSlice((state) => state.session.activeBotId);
  const systemVersion = useSlice((state) => state.session.version);
  const compaction = useSlice((state) => state.session.compaction);
  const globalSettingsValues = useSlice((state) => state.session.globalSettings);
  const templates = useSlice((state) => state.session.templates);
  const conversationId = useSlice((state) => state.threads.conversationId);
  const topics = useSlice((state) => state.threads.topics);
  const topicsTruncated = useSlice((state) => state.threads.topicsTruncated);
  const topicsLoading = useSlice((state) => state.threads.topicsLoading);
  const topicsError = useSlice((state) => state.threads.topicsError);
  const entries = useSlice((state) => state.threads.entries);
  const transcriptTruncated = useSlice((state) => state.threads.truncated);
  const transcript = useSlice((state) => state.threads.transcript);
  const liveState = useSlice((state) => state.threads.live);
  const mobileMenuOpen = useSlice((state) => state.ui.mobileMenuOpen);
  const focusSchedulesSeq = useSlice((state) => state.ui.focusSchedulesSeq);
  const settingsTab = useSlice((state) => state.ui.settingsTab);
  const settingsOpen = settingsTab !== null;
  const tasks = useSlice((state) => state.board.tasks);
  const schedules = useSlice((state) => state.board.schedules);
  const defaultTimezone = useSlice((state) => state.board.defaultTimezone);
  const approvals = useSlice((state) => state.approvals.rows);
  const unreadByBot = useSlice((state) => state.unread.byBotId);

  useHashRoute();

  const [editingBot, setEditingBot] = useState<BotConfig | null>(null);
  const [createBotOpen, setCreateBotOpen] = useState(false);
  const [createBotTemplateId, setCreateBotTemplateId] = useState<string | null>(null);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [cloningBot, setCloningBot] = useState<BotConfig | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [newTopicSeq, setNewTopicSeq] = useState(0);
  const [stopAllSeq, setStopAllSeq] = useState(0);

  const sseLiveRef = useRef<string | null>(null);
  const transcriptSeqRef = useRef(0);

  const activeBot = bots.find((b) => b.id === activeBotId) || null;
  const { loadBootstrap, loadBootstrapRef, loadTasksAndApprovals, loadTopics } = useAppBootstrap(conversationId);
  const { refreshUnread, runningBotIds, activeShowThinking, activeShowTools } = useUnreadAndTasks({
    activeBotId,
    conversationId,
    activeBot,
    globalSettingsValues,
    tasks,
    schedules,
  });

  // 切 Bot 时先清空再拉取，等待期不能挂着上一个 Bot 的对话；失败时进入 error 状态供重试。
  const loadConversation = useCallback(async (botId: string) => {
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
        const started = beginTranscriptSwitch();
        setTranscript(started.state);
        setEntries(started.entries);
        setTranscriptTruncated(started.truncated);
        setLiveState(started.live);
        setConversationId(started.conversationId);
      },
      onLoaded: (result) => {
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

  const handleRetryTranscript = useCallback(() => {
    const botId = store.get().session.activeBotId;
    if (!botId) return;
    void loadConversation(botId);
  }, [loadConversation]);

  useAppEvents({
    conversationId,
    sseLiveRef,
    transcriptSeqRef,
    loadConversation,
    loadBootstrapRef,
    loadTasksAndApprovals,
    refreshUnread,
  });

  const threadActions = useThreadActions({ activeBotId, conversationId, liveState, loadTopics });
  const botActions = useBotActions({
    bots,
    activeBotId,
    loadBootstrap,
    onCreatedFromTemplate: () => setCreateBotTemplateId(null),
  });
  const scheduleActions = useScheduleActions();

  const activeConversationId = liveState?.conversationId || entries[0]?.conversationId || '';
  const activeStoppableCount = activeBot
    ? stoppableCount({
        botId: activeBot.id,
        conversationId: activeConversationId,
        tasks,
        turn: Boolean(liveState?.running),
      })
    : 0;

  return (
    <TooltipProvider delayDuration={120} skipDelayDuration={300}>
      <div className="flex h-full h-[100dvh] w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)] font-sans relative">
        <Sidebar
          version={systemVersion}
          bots={bots}
          groups={groups}
          activeBotId={activeBotId}
          onToggleBotPin={botActions.handleToggleBotPin}
          onToggleGroupPin={botActions.handleToggleGroupPin}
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
            setSettingsTab(tab ?? 'general');
          }}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
          onCreateBot={() => setCreateBotOpen(true)}
          onCreateGroup={() => setCreateGroupOpen(true)}
          onMoveBot={botActions.handleMoveBot}
          onEditBot={(bot) => setEditingBot(bot)}
          onCloneBot={(bot) => setCloningBot(bot)}
          onDeleteBot={botActions.handleDeleteBot}
          onDeleteGroup={botActions.handleDeleteGroup}
          onRenameGroup={botActions.handleRenameGroup}
        />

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
          openResetSeq={newTopicSeq}
          openStopAllSeq={stopAllSeq}
          approvals={approvals}
          showThinking={activeShowThinking}
          showTools={activeShowTools}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          onSendMessage={threadActions.handleSendMessage}
          onResetThread={threadActions.handleResetThread}
          onAbortThread={threadActions.handleAbortThread}
          onSelectBot={(botId) => {
            setActiveBotId(botId);
            setMobileMenuOpen(false);
          }}
          onUpdateBot={botActions.handleUpdateBot}
          onSaveSchedule={scheduleActions.handleSaveSchedule}
          onToggleScheduleEnabled={scheduleActions.handleToggleScheduleEnabled}
          onRunScheduleNow={scheduleActions.handleRunScheduleNow}
          onCancelScheduleRun={scheduleActions.handleCancelScheduleRun}
          onDeleteSchedule={scheduleActions.handleDeleteSchedule}
          onSteerQueue={threadActions.handleSteerQueue}
          onInterruptQueue={threadActions.handleInterruptQueue}
          onCancelQueue={threadActions.handleCancelQueue}
          onEditQueue={threadActions.handleEditQueue}
          onDecideApproval={threadActions.handleDecideApproval}
          onOpenProviders={() => setSettingsTab('providers')}
          onOpenSettings={(tab) => setSettingsTab(tab ?? 'general')}
          onOpenCommandPalette={() => setCommandPaletteOpen(true)}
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
          <ErrorBoundary title="设置模块加载异常">
            <Suspense fallback={<ModalSkeleton label="正在加载设置…" />}>
              <SettingsModal
                open={settingsOpen}
                onOpenChange={setSettingsOpen}
                initialTab={settingsTab ?? 'general'}
                onTabChange={setSettingsTab}
                activeBot={activeBot}
                allBots={bots}
                availableModels={availableModels}
                compaction={compaction}
                onSaveCompaction={threadActions.handleSaveCompaction}
                onUpdateBot={botActions.handleUpdateBot}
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
          <ErrorBoundary title="Bot 设置模块加载异常">
            <Suspense fallback={<ModalSkeleton label="正在加载 Bot 设置…" />}>
              <EditBotModal
                bot={editingBot}
                open={Boolean(editingBot)}
                onOpenChange={(open) => {
                  if (!open) setEditingBot(null);
                }}
                onSaved={loadBootstrap}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}

        {createBotOpen ? (
          <ErrorBoundary title="新建 Bot 模块加载异常">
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
                onCreate={botActions.handleCreateBot}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}

        {createGroupOpen ? (
          <ErrorBoundary title="分组信息模块加载异常">
            <Suspense fallback={<ModalSkeleton label="正在加载分组信息…" />}>
              <GroupNameModal
                open={createGroupOpen}
                onOpenChange={setCreateGroupOpen}
                mode="create"
                onSubmit={botActions.handleCreateGroup}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}

        {cloningBot ? (
          <ErrorBoundary title="克隆模块加载异常">
            <Suspense fallback={<ModalSkeleton label="正在加载克隆…" />}>
              <CloneBotModal
                open={Boolean(cloningBot)}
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
          onSelectBot={(botId) => {
            setActiveBotId(botId);
            setMobileMenuOpen(false);
          }}
          onOpenSettings={(tab) => setSettingsTab(tab ?? 'general')}
          onNewTopic={activeBot ? () => setNewTopicSeq((n) => n + 1) : undefined}
          onStopAll={activeBot && activeStoppableCount > 0 ? () => setStopAllSeq((n) => n + 1) : undefined}
          onCreateBot={() => setCreateBotOpen(true)}
          onCreateGroup={() => setCreateGroupOpen(true)}
        />
      </div>
    </TooltipProvider>
  );
}
