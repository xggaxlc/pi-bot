import type { McpElicitationAction, McpElicitationRequest } from '../../../src/contracts/mcp';
import { removeMcpElicitation, upsertMcpElicitation } from './mcpElicitationStore';
import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { getAuthState, probeAuthRequired } from '../lib/auth';
import { attachNotificationClickHandler, dispatchNotification } from '../lib/notifications';
import {
  SSE_CLOSED,
  SSE_HEARTBEAT_STALE_MS,
  evaluateSseRecovery,
  nextClosedRetryDelayMs,
  resolveSseConnectUrl,
  type SseResumeTrigger,
} from '../lib/sseHealth';
import { fetchCollaborationsPage, fetchSubagentsPage } from '../lib/subagentsFetch';
import { transcriptWatermark } from '../lib/transcriptSync';
import { attachUnreadFeed } from '../lib/unreadFeed';
import { applyUnreadRows, store } from '../store/state';
import {
  bumpSseReconnectSeq,
  setActiveBotId,
  setMobileMenuOpen,
} from './appStore';
import { markSseReconnecting, resetSseConnectionState } from './sseConnectionStore';
import { handleApproval, handleApprovalResolved, handleSubagent, handleTask } from './events/boardHandlers';
import { handleDecisionResolved, handleSecretResolved } from './events/entryHandlers';
import {
  handleActivity,
  handleBotStatus,
  handleConnected,
  handleError,
  handleGlobal,
  handleMemory,
  handleOpen,
  handlePing,
  handleRead,
  handleSchedule,
  handleSwarm,
} from './events/systemHandlers';
import { catchUpTranscript, refreshTranscript as runRefreshTranscript } from './events/transcriptSync';
import { handleBgJob, handleEntries, handleFollowup, handleLive, handleSnapshot } from './events/transcriptHandlers';
import { collectActivityNotifications } from './appEventHelpers';
import type { EventScope, SseCtx, SseLive } from './events/types';

export interface UseAppEventsOptions {
  conversationId: string | null;
  authRequired?: boolean;
  sseLiveRef: MutableRefObject<string | null>;
  transcriptSeqRef: MutableRefObject<number>;
  loadConversation: (botId: string) => Promise<void>;
  loadBootstrapRef: MutableRefObject<() => Promise<void>>;
  loadTasksAndApprovals: () => Promise<void>;
  refreshUnread: () => Promise<void>;
  onSelectBot?: (botId: string) => void;
}

export function useAppEvents({
  conversationId,
  authRequired = false,
  sseLiveRef,
  transcriptSeqRef,
  loadConversation,
  loadBootstrapRef,
  loadTasksAndApprovals,
  refreshUnread,
  onSelectBot,
}: UseAppEventsOptions): void {
  const eventSourceRef = useRef<EventSource | null>(null);


  const refreshTranscript = useCallback(
    () => runRefreshTranscript({ loadConversation, transcriptSeqRef }),
    [loadConversation, transcriptSeqRef],
  );

  const catchUpTranscriptRef = useRef(catchUpTranscript);
  useEffect(() => {
    catchUpTranscriptRef.current = catchUpTranscript;
  }, [catchUpTranscript]);

  const refreshTranscriptRef = useRef(refreshTranscript);
  useEffect(() => {
    refreshTranscriptRef.current = refreshTranscript;
  }, [refreshTranscript]);

  const onSelectBotRef = useRef(onSelectBot);
  useEffect(() => {
    onSelectBotRef.current = onSelectBot;
  }, [onSelectBot]);

  useEffect(() => {
    return attachNotificationClickHandler(({ botId }) => {
      if (!botId) return;
      if (onSelectBotRef.current) {
        onSelectBotRef.current(botId);
        return;
      }
      setActiveBotId(botId);
      setMobileMenuOpen(false);
    });
  }, []);

  useEffect(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    if (!conversationId || authRequired) {
      if (authRequired) resetSseConnectionState();
      return;
    }

    const url = `/api/events?conversationId=${encodeURIComponent(conversationId)}`;

    const live: SseLive = {
      disposed: false,
      currentEs: null,
      retryAttempt: 0,
      bootstrapTimer: undefined,
    };
    let lastActivityAt = Date.now();
    let lastConnectAttemptAt = 0;
    let hiddenAt: number | null =
      typeof document !== 'undefined' && document.visibilityState === 'hidden' ? Date.now() : null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;

    const clearRetryTimer = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };

    const clearHeartbeatTimer = () => {
      if (heartbeatTimer) {
        clearTimeout(heartbeatTimer);
        heartbeatTimer = undefined;
      }
    };

    const isPageVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

    const armHeartbeatWatchdog = (delayMs = SSE_HEARTBEAT_STALE_MS) => {
      clearHeartbeatTimer();
      if (live.disposed || !isPageVisible()) return;
      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = undefined;
        handleResume('watchdog');
      }, Math.max(0, delayMs));
    };

    const touchActivity = () => {
      lastActivityAt = Date.now();
      armHeartbeatWatchdog(SSE_HEARTBEAT_STALE_MS);
    };

    let authProbeInFlight = false;
    const probeAuthOnSseError = () => {
      if (live.disposed || authProbeInFlight || getAuthState().required) return;
      authProbeInFlight = true;
      void probeAuthRequired()
        .then((required) => {
          if (!required || live.disposed) return;
          resetSseConnectionState();
          clearRetryTimer();
          clearHeartbeatTimer();
          if (live.currentEs) {
            live.currentEs.close();
            live.currentEs = null;
          }
          eventSourceRef.current = null;
        })
        .finally(() => {
          authProbeInFlight = false;
        });
    };

    const scheduleClosedRetry = () => {
      if (live.disposed || retryTimer || !isPageVisible() || getAuthState().required) return;
      probeAuthOnSseError();
      const delay = nextClosedRetryDelayMs(live.retryAttempt);
      live.retryAttempt += 1;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (live.disposed || !isPageVisible() || getAuthState().required) return;
        connect(true);
      }, delay);
    };

    const refreshActiveSubagents = async () => {
      const state = store.get();
      const botId = state.session.activeBotId;
      // 只要有活跃 Bot 即允许重连刷新；折叠态即使首拉失败（runsByBotId 尚为 undefined）也在此重试自愈，不再直接 return
      if (!botId) return;
      await fetchSubagentsPage(botId, {
        // `connected` 之后的补拉必须拿到初始化窗口结束后的快照：窗口里发起的在途请求可能错过
        // 被丢弃的 `subagent` 帧（#649），命中它时另发一次真实请求而不是复用旧结果。
        requirePostInitSnapshot: true,
        shouldSkipSync: () => live.disposed || store.get().session.activeBotId !== botId || getAuthState().required,
      });
    };

    const refreshActiveCollaborations = async () => {
      const state = store.get();
      const botId = state.session.activeBotId;
      if (!botId) return;
      await fetchCollaborationsPage(botId, {
        shouldSkipSync: () => live.disposed || store.get().session.activeBotId !== botId || getAuthState().required,
      });
    };

    const handleResume = (trigger: SseResumeTrigger, persisted?: boolean) => {
      if (live.disposed) return;
      const now = Date.now();
      const action = evaluateSseRecovery({
        readyState: live.currentEs?.readyState ?? SSE_CLOSED,
        lastActivityAt,
        lastConnectAttemptAt,
        hiddenAt,
        now,
        visible: isPageVisible(),
        trigger,
        persisted,
        authRequired: getAuthState().required,
      });
      if (action === 'reconnect') {
        connect(true);
        return;
      }
      if (action === 'sync') {
        hiddenAt = null;
        armHeartbeatWatchdog(SSE_HEARTBEAT_STALE_MS - (now - lastActivityAt));
        const hasLocalWindow =
          store.get().threads.conversationId === conversationId &&
          transcriptWatermark(store.get().threads.entries) > 0;
        if (hasLocalWindow) {
          void catchUpTranscriptRef.current(conversationId);
        } else {
          void refreshTranscriptRef.current();
        }
        void refreshUnread();
        void loadTasksAndApprovals();
        void refreshActiveSubagents();
        bumpSseReconnectSeq();
        return;
      }
      if (isPageVisible() && !getAuthState().required) {
        if (trigger === 'visibility') hiddenAt = null;
        if (!live.currentEs || live.currentEs.readyState === SSE_CLOSED) {
          scheduleClosedRetry();
        } else if (!heartbeatTimer) {
          armHeartbeatWatchdog(Math.max(1_000, SSE_HEARTBEAT_STALE_MS - (now - lastActivityAt)));
        }
      }
    };

    const ctx: SseCtx = {
      live,
      conversationId,
      sseLiveRef,
      eventSourceRef,
      catchUpTranscriptRef,
      loadBootstrapRef,
      loadTasksAndApprovals,
      refreshActiveSubagents,
      refreshActiveCollaborations,
      touchActivity,
      scheduleClosedRetry,
      clearRetryTimer,
      clearHeartbeatTimer,
    };

    const connect = (isReconnect: boolean) => {
      if (live.disposed || getAuthState().required) return;
      if (isReconnect) markSseReconnecting();
      clearRetryTimer();
      if (live.currentEs) {
        live.currentEs.close();
        live.currentEs = null;
      }

      const now = Date.now();
      lastConnectAttemptAt = now;
      lastActivityAt = now;
      hiddenAt = typeof document !== 'undefined' && document.visibilityState === 'hidden' ? now : null;

      const threadsState = store.get().threads;
      const connectUrl = resolveSseConnectUrl({
        baseUrl: url,
        conversationId,
        isReconnect,
        storeConversationId: threadsState.conversationId,
        entries: threadsState.entries,
      });
      const es = new EventSource(connectUrl);
      live.currentEs = es;
      eventSourceRef.current = es;
      armHeartbeatWatchdog(SSE_HEARTBEAT_STALE_MS);

      const scope: EventScope = { es, isReconnect, sawConnected: false };
      es.addEventListener('open', (event) => {
        handleOpen(event, ctx, scope);
      });
      es.addEventListener('ping', (event) => {
        handlePing(event, ctx, scope);
      });
      es.addEventListener('snapshot', (event: MessageEvent) => {
        handleSnapshot(event, ctx, scope);
      });
      es.addEventListener('entries', (event: MessageEvent) => {
        handleEntries(event, ctx, scope);
      });
      es.addEventListener('live', (event: MessageEvent) => {
        handleLive(event, ctx, scope);
      });
      es.addEventListener('followup', (event: MessageEvent) => {
        handleFollowup(event, ctx, scope);
      });
      es.addEventListener('bg_job', (event: MessageEvent) => {
        handleBgJob(event, ctx, scope);
      });
      attachUnreadFeed(es, {
        pull: refreshUnread,
        apply: (rows, replaceAll) => applyUnreadRows(rows, { replaceAll }),
        onActivity: (rows, reason) => {
          for (const payload of collectActivityNotifications(rows, reason)) {
            void dispatchNotification(payload);
          }
        },
      });
      es.addEventListener('activity', (event) => {
        handleActivity(event, ctx, scope);
      });
      es.addEventListener('read', (event) => {
        handleRead(event, ctx, scope);
      });
      es.addEventListener('task', (event: MessageEvent) => {
        handleTask(event, ctx, scope);
      });
      es.addEventListener('subagent', (event: MessageEvent) => {
        handleSubagent(event, ctx, scope);
      });
      es.addEventListener('approval', (event: MessageEvent) => {
        handleApproval(event, ctx, scope);
      });
      es.addEventListener('approval_resolved', (event: MessageEvent) => {
        handleApprovalResolved(event, ctx, scope);
      });
      es.addEventListener('mcp_elicitation', (event: MessageEvent) => {
        try {
          const data = JSON.parse(event.data) as McpElicitationRequest;
          upsertMcpElicitation(data);
        } catch {
          // ignore malformed payload
        }
      });
      es.addEventListener('mcp_elicitation_resolved', (event: MessageEvent) => {
        try {
          const data = JSON.parse(event.data) as { id: string; action: McpElicitationAction };
          removeMcpElicitation(data.id);
        } catch {
          // ignore malformed payload
        }
      });
      es.addEventListener('secret_request_resolved', (event: MessageEvent) => {
        handleSecretResolved(event, ctx, scope);
      });
      es.addEventListener('decision_resolved', (event: MessageEvent) => {
        handleDecisionResolved(event, ctx, scope);
      });
      es.addEventListener('schedule', (event: MessageEvent) => {
        handleSchedule(event, ctx, scope);
      });
      es.addEventListener('bot_status', (event: MessageEvent) => {
        handleBotStatus(event, ctx, scope);
      });
      es.addEventListener('memory', (event: MessageEvent) => {
        handleMemory(event, ctx, scope);
      });
      es.addEventListener('swarm', (event: MessageEvent) => {
        handleSwarm(event, ctx, scope);
      });
      es.addEventListener('global', (event) => {
        handleGlobal(event, ctx, scope);
      });
      es.addEventListener('connected', (event: MessageEvent) => {
        handleConnected(event, ctx, scope);
      });
      es.addEventListener('error', (event) => {
        handleError(event, ctx, scope);
      });
    };

    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.visibilityState === 'hidden') {
        if (hiddenAt === null) hiddenAt = Date.now();
        clearHeartbeatTimer();
        return;
      }
      if (document.visibilityState === 'visible') {
        handleResume('visibility');
      }
    };

    const onPageShow = (event: PageTransitionEvent) => {
      handleResume('pageshow', event.persisted);
    };

    const onOnline = () => {
      handleResume('online');
    };

    const onFocus = () => {
      handleResume('focus');
    };

    connect(false);

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pageshow', onPageShow);
      window.addEventListener('online', onOnline);
      window.addEventListener('focus', onFocus);
    }

    return () => {
      live.disposed = true;
      if (live.bootstrapTimer) clearTimeout(live.bootstrapTimer);
      clearRetryTimer();
      clearHeartbeatTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('pageshow', onPageShow);
        window.removeEventListener('online', onOnline);
        window.removeEventListener('focus', onFocus);
      }
      if (live.currentEs) {
        live.currentEs.close();
        live.currentEs = null;
      }
      eventSourceRef.current = null;
      if (sseLiveRef.current === conversationId) sseLiveRef.current = null;
    };
  }, [authRequired, conversationId, loadBootstrapRef, loadTasksAndApprovals, refreshUnread, sseLiveRef]);
}
