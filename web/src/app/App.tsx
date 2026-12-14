import { McpElicitationModal } from '../components/McpElicitationModal';
import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Sidebar } from '../features/sidebar/Sidebar';
import { ChatArea } from '../features/chat/ChatArea';
import { CommandPalette } from '../shell/CommandPalette';
import { stoppableCount } from '../lib/stoppableCount';
import {
  INITIAL_TRANSCRIPT_STATE,
  TRANSCRIPT_SYNC_ERROR,
  beginTranscriptSwitch,
  loadTranscript,
  nextTranscriptState,
  resetStaleTranscriptWindow,
} from '../lib/transcriptLoad';
import { applyTranscriptLoad } from '../lib/transcriptSync';
import { TooltipProvider } from '../components/Tooltip';
import { ModalSkeleton } from '../ui/ModalSkeleton';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { PasswordLoginScreen } from '../features/auth/PasswordLoginScreen';
import {
  api,
  copyProjectLink,
  fetchEditorTarget,
  getBotThreadId,
  openEditorUri,
  resolveProjectOpenMode,
  vscodeOpenFailureText,
  vscodeOpenSuccessText,
  VSCODE_OPEN_NOTICE_MS,
} from '../lib/api';
import {
  evictDmConversationId,
  getCachedDmConversationId,
  setCachedDmConversationId,
} from '../lib/dmThreadCache';
import {
  evictCachedTranscript,
  getMemoryCachedTranscript,
  putMemoryCachedTranscript,
} from '../lib/transcriptCache';
import { useAuthState } from '../lib/auth';
import { usePresence, usePresenceValue } from '../lib/usePresence';
import { useHashRoute } from './useHashRoute';
import { useI18n } from '../lib/i18n';
import { store } from '../store/state';
import { useSlice } from '../store/useStore';
import type { SettingsTab } from '../store/route';
import type { BotConfig, LiveStateView, ThreadEntry } from '../types';
import type { ResolvedExtensionCommand } from '../lib/extensionCommands';
import {
  setActiveBotId,
  setConversationId,
  setEntries,
  setFocusSchedulesSeq,
  setLiveState,
  setMobileMenuOpen,
  setSettingsOpen,
  setSettingsTab,
  setEntriesCursor,
  setTopicSeq,
  setTranscript,
  setTranscriptTruncated,
} from './appStore';
import { useAppBootstrap } from './useAppBootstrap';
import { useUnreadAndTasks } from './useUnreadAndTasks';
import { useAppEvents } from './useAppEvents';
import { useThreadActions } from './useThreadActions';
import { useBotActions } from './useBotActions';
import { useScheduleActions } from './useScheduleActions';
import { BootstrapErrorScreen, BootstrapLoadingScreen } from './AppScreens';
import { useAppChromeSlices, useAppSessionSlices } from './useAppSlices';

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

export default function App() {
  const bots = useSlice((state) => state.session.bots);
  // 只有 `bots` 与粗粒度 `isLiveRunning` 留在 App 里：这两条订阅各被一条接线守卫按源码钉住
  // （`test/web-transfer-import.test.ts` / `test/web-render-isolation.test.ts`），搬走等于让守卫失效。
  const {
    groups, availableModels, botStatuses, activeBotId, systemVersion, compaction, globalSettingsValues,
    templates, extensions, acpAgents, conversationId, topics, topicsTruncated, topicsLoading,
    topicsError, topicsCursor, topicsTotal, topicsLoadingMore, topicsQuery, entries,
    transcriptTruncated, entriesCursor, topicSeq, transcript,
  } = useAppSessionSlices();
  const isLiveRunning = useSlice((state) => Boolean(state.threads.live?.running && !state.threads.live.waitingForUser));
  const {
    liveConversationId, mobileMenuOpen, focusSchedulesSeq, settingsPresence, settingsOpen,
    tasks, schedules, defaultTimezone, approvals, unreadByBot,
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
  const [toggleDesktopSeq, setToggleDesktopSeq] = useState(0);
  const [extCommandRequest, setExtCommandRequest] = useState<{ seq: number; command: ResolvedExtensionCommand } | null>(null);

  const sseLiveRef = useRef<string | null>(null);
  const transcriptSeqRef = useRef(0);
  // 只在水合缓存 / 切 Bot 时递增：用来把「切走之后旧请求的 settle」丢掉。
  // 不能跟 `transcriptSeqRef` 合用 —— 后台补拉也会推 `transcriptSeqRef`，拿它当 generation 会把在飞的加载误判过期。
  const transcriptGenerationRef = useRef(0);
  const loadedWindowOwnerRef = useRef<{ botId: string; conversationId: string } | null>(null);

  const activeBot = bots.find((b) => b.id === activeBotId) || null;
  const auth = useAuthState();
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
  const { refreshUnread, unreadHydrated, runningBotIds, activeShowThinking, activeShowTools } = useUnreadAndTasks({
    activeBot,
    globalSettingsValues,
    tasks,
    schedules,
  });
  // 切 Bot 时先清空再拉取，等待期不能挂着上一个 Bot 的对话；命中本地缓存时瞬间恢复当前 Bot 窗口并走增量同步。
  const loadConversation = useCallback(async (botId: string) => {
    const seq = ++transcriptSeqRef.current;
    const generation = ++transcriptGenerationRef.current;
    const isCurrent = () => seq === transcriptSeqRef.current && store.get().session.activeBotId === botId;

    const prevOwner = loadedWindowOwnerRef.current;
    const prevThreads = store.get().threads;
    if (
      prevOwner &&
      prevOwner.botId !== botId &&
      prevThreads.conversationId === prevOwner.conversationId &&
      prevThreads.entries.length > 0
    ) {
      const snapshot = {
        botId: prevOwner.botId,
        conversationId: prevOwner.conversationId,
        entries: prevThreads.entries,
        truncated: prevThreads.truncated,
        entriesCursor: prevThreads.entriesCursor,
        topicSeq: prevThreads.topicSeq,
        updatedAt: Date.now(),
      };
      putMemoryCachedTranscript(snapshot);
    }

    const knownConversationId = getCachedDmConversationId(botId);
    const cachedWindow = knownConversationId
      ? getMemoryCachedTranscript(botId, knownConversationId)
      : null;

    await loadTranscript({
      botId,
      isCurrent,
      knownConversationId,
      cachedWindow,
      listThreads: (id) =>
        api<Array<{ conversationId: string; kind: string; archived?: boolean }>>(
          `/api/threads?botId=${encodeURIComponent(id)}`,
        ),
      ensureThread: (id) => api<{ conversationId: string }>(`/api/bots/${encodeURIComponent(id)}/thread`),
      fetchDetail: (cid, options) => {
        const query =
          options?.sinceSeq && options.sinceSeq > 0 ? `?sinceSeq=${encodeURIComponent(String(options.sinceSeq))}` : '';
        return api<{
          thread?: { conversationId: string; botId?: string; kind?: string; archived?: boolean } | null;
          entries: ThreadEntry[];
          truncated?: boolean;
          delta?: boolean;
          live: LiveStateView;
          entriesCursor?: string | null;
          topicSeq?: number | null;
        }>(`/api/threads/${encodeURIComponent(cid)}${query}`);
      },
      validateFastPathDetail: (detail, targetBotId) =>
        Boolean(detail.thread && detail.thread.kind === 'dm' && !detail.thread.archived && detail.thread.botId === targetBotId),
      onStart: () => {
        loadedWindowOwnerRef.current = null;
        const started = beginTranscriptSwitch(INITIAL_TRANSCRIPT_STATE, generation);
        setTranscript(started.state);
        setEntries(started.entries);
        setTranscriptTruncated(started.truncated);
        setEntriesCursor(started.entriesCursor);
        setTopicSeq(started.topicSeq);
        setLiveState(started.live);
        setConversationId(started.conversationId);
      },
      onHydrateCache: (cached) => {
        loadedWindowOwnerRef.current = { botId: cached.botId, conversationId: cached.conversationId };
        setConversationId(cached.conversationId);
        setEntries(cached.entries);
        setTranscriptTruncated(cached.truncated);
        setEntriesCursor(cached.entriesCursor);
        setTopicSeq(cached.topicSeq);
        // 旧消息上屏，但这次加载还没结束：不是 success，而是「后台同步中」。
        // success 只表示这一次加载真的结束（onLoaded / onError / onIdle），否则 loading 会提前落掉。
        setTranscript((prev) => nextTranscriptState(prev, { type: 'hydrate', generation, at: Date.now() }));
      },
      onSyncSettled: ({ ok }) => {
        // 水合过缓存的那次增量同步结束：成功就收起提示，失败就在原地挂短句 + 重试，已画出的记录不动。
        setTranscript((prev) =>
          nextTranscriptState(prev, {
            type: 'sync-settle',
            generation,
            error: ok ? null : TRANSCRIPT_SYNC_ERROR,
          }),
        );
      },
      onResolvedConversationId: (resolvedBotId, cid) => {
        setCachedDmConversationId(resolvedBotId, cid);
      },
      onStaleConversationId: (staleBotId, cid) => {
        evictDmConversationId(staleBotId);
        evictCachedTranscript(cid);
        if (store.get().threads.conversationId === cid) {
          loadedWindowOwnerRef.current = null;
          // 作废的只是「这次 fast path」：generation 沿用这一次 load 的值（见该函数的注释）。
          const reset = resetStaleTranscriptWindow(generation);
          setTranscript(reset.state);
          setEntries(reset.entries);
          setTranscriptTruncated(reset.truncated);
          setEntriesCursor(reset.entriesCursor);
          setTopicSeq(reset.topicSeq);
          setLiveState(reset.live);
          setConversationId(reset.conversationId);
        }
      },
      onLoaded: (result) => {
        const threads = store.get().threads;
        const window = applyTranscriptLoad(
          {
            entries: threads.entries,
            truncated: threads.truncated,
            live: threads.live,
            entriesCursor: threads.entriesCursor,
            topicSeq: threads.topicSeq,
          },
          result,
          sseLiveRef.current,
          Date.now(),
        );
        loadedWindowOwnerRef.current = { botId, conversationId: result.conversationId };
        setConversationId(result.conversationId);
        setEntries(window.entries);
        setTranscriptTruncated(window.truncated);
        setEntriesCursor(window.entriesCursor ?? null);
        setTopicSeq(window.topicSeq ?? null);
        setLiveState(window.live);
        setTranscript((prev) => nextTranscriptState(prev, { type: 'success', generation }));
        const nextSnapshot = {
          botId,
          conversationId: result.conversationId,
          entries: window.entries,
          truncated: window.truncated,
          entriesCursor: window.entriesCursor ?? null,
          topicSeq: window.topicSeq ?? null,
          updatedAt: Date.now(),
        };
        putMemoryCachedTranscript(nextSnapshot);
      },
      onIdle: () => {
        loadedWindowOwnerRef.current = null;
        setConversationId(null);
        setEntries([]);
        setTranscriptTruncated(false);
        setEntriesCursor(null);
        setTopicSeq(null);
        setLiveState(null);
        setTranscript((prev) => nextTranscriptState(prev, { type: 'success', generation }));
      },
      onError: (message, cause, meta) => {
        if (meta?.hydratedFromCache) {
          // 屏幕上还有旧消息：不整屏报错、不清空，失败由 `onSyncSettled` 写成顶部短句。
          console.warn('Background transcript sync failed; keeping cached window:', cause ?? message);
          return;
        }
        console.error('Failed to load conversation transcript:', cause ?? message);
        loadedWindowOwnerRef.current = null;
        setConversationId(null);
        setEntries([]);
        setTranscriptTruncated(false);
        setEntriesCursor(null);
        setTopicSeq(null);
        setLiveState(null);
        setTranscript((prev) => nextTranscriptState(prev, { type: 'failure', error: message, generation }));
      },
    });
  }, []);

  useEffect(() => {
    const owner = loadedWindowOwnerRef.current;
    if (!owner || !activeBotId || !conversationId) return;
    if (owner.botId !== activeBotId || owner.conversationId !== conversationId) return;
    if (entries.length === 0) return;
    const snapshot = {
      botId: activeBotId,
      conversationId,
      entries,
      truncated: transcriptTruncated,
      entriesCursor,
      topicSeq,
      updatedAt: Date.now(),
    };
    putMemoryCachedTranscript(snapshot);
  }, [activeBotId, conversationId, entries, transcriptTruncated, entriesCursor, topicSeq]);

  useEffect(() => {
    if (!auth.required) return;
    transcriptSeqRef.current += 1;
    transcriptGenerationRef.current += 1;
    loadedWindowOwnerRef.current = null;
    const cleared = beginTranscriptSwitch(INITIAL_TRANSCRIPT_STATE, transcriptGenerationRef.current);
    setTranscript(cleared.state);
    setEntries(cleared.entries);
    setTranscriptTruncated(cleared.truncated);
    setEntriesCursor(cleared.entriesCursor);
    setTopicSeq(cleared.topicSeq);
    setLiveState(cleared.live);
    setConversationId(cleared.conversationId);
  }, [auth.required]);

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
    authRequired: auth.required,
    sseLiveRef,
    transcriptSeqRef,
    loadConversation,
    loadBootstrapRef,
    loadTasksAndApprovals,
    refreshUnread,
  });

  const handleCreatedFromTemplate = useCallback(() => setCreateBotTemplateId(null), []);
  const handleSelectBot = useCallback((botId: string) => {
    setActiveBotId(botId);
    setMobileMenuOpen(false);
  }, []);
  const handleCloseMobile = useCallback(() => setMobileMenuOpen(false), []);
  const handleOpenMobileMenu = useCallback(() => setMobileMenuOpen(true), []);
  const handleOpenSchedulesForBot = useCallback((botId: string) => {
    setActiveBotId(botId);
    setFocusSchedulesSeq((n) => n + 1);
  }, []);
  const handleOpenSettings = useCallback((tab?: SettingsTab) => {
    setSettingsTab(tab ?? 'general');
  }, []);
  const handleOpenProviders = useCallback(() => setSettingsTab('providers'), []);
  const handleOpenCommandPalette = useCallback(() => setCommandPaletteOpen(true), []);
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
          approvals={approvals}
          schedules={schedules}
          mobileOpen={mobileMenuOpen}
          onCloseMobile={handleCloseMobile}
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
          toggleDesktopSeq={toggleDesktopSeq}
          extCommandRequest={extCommandRequest}
          approvals={approvals}
          showThinking={activeShowThinking}
          showTools={activeShowTools}
          onOpenMobileMenu={handleOpenMobileMenu}
          onSendMessage={threadActions.handleSendMessage}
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
          extensions={extensions}
          onSelectBot={(botId) => {
            setActiveBotId(botId);
            setMobileMenuOpen(false);
          }}
          onOpenSettings={(tab) => setSettingsTab(tab ?? 'general')}
          onNewTopic={activeBot ? () => setNewTopicSeq((n) => n + 1) : undefined}
          onStopAll={activeBot && activeStoppableCount > 0 ? () => setStopAllSeq((n) => n + 1) : undefined}
          onToggleDesktop={() => setToggleDesktopSeq((n) => n + 1)}
          onCreateBot={() => setCreateBotOpen(true)}
          onCreateGroup={() => setCreateGroupOpen(true)}
          onRunExtensionCommand={
            activeBot
              ? (command) => setExtCommandRequest((prev) => ({ seq: (prev?.seq ?? 0) + 1, command }))
              : undefined
          }
          onOpenInVscode={handleOpenInVscode}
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
        <McpElicitationModal />
      </div>
    </TooltipProvider>
  );
}
