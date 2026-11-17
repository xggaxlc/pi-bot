import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { api } from '../lib/api';
import { getAuthState } from '../lib/auth';
import { patchApprovalStatus, upsertApproval, upsertTask } from '../lib/boardUpsert';
import {
  SSE_CLOSED,
  SSE_HEARTBEAT_STALE_MS,
  evaluateSseRecovery,
  nextClosedRetryDelayMs,
  type SseResumeTrigger,
} from '../lib/sseHealth';
import {
  CATCH_UP_MAX_PAGES,
  applyTranscriptEntries,
  catchUpPath,
  transcriptWatermark,
} from '../lib/transcriptSync';
import {
  attachNotificationClickHandler,
  buildActivityNotification,
  buildApprovalNotification,
  buildEntryNotification,
  dispatchNotification,
  markEntryActivitySeen,
  seedSeenEntries,
} from '../lib/notifications';
import { attachUnreadFeed } from '../lib/unreadFeed';
import { TEMP_ID_PREFIX, mergeThreadEntries, normalizeForCompare, reduceScheduleEvent } from '../store/reducers';
import { actions, applyUnreadRows, store, syncSubagentRuns, upsertSubagent } from '../store/state';
import type {
  ApprovalRequest,
  BoardTask,
  LiveStateView,
  ScheduledTask,
  SecretRequestStatus,
  SubagentRun,
  ThreadEntry,
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
} from '../types';
import {
  patchBotStatus,
  releaseTempMedia,
  setActiveBotId,
  setBotStatuses,
  setEntries,
  setLiveState,
  setMobileMenuOpen,
  writeApprovals,
  writeSchedules,
  writeTasks,
} from './appStore';

function mergeLiveState(prev: LiveStateView | null, data: LiveStateView | null | undefined): LiveStateView | null {
  if (!data) return null;
  const backendQueue = data.queue || [];
  const pendingTemps = (prev?.queue || []).filter((q) => {
    if (!q.id.startsWith('temp-queue-')) return false;
    const local = normalizeForCompare(q.text);
    return !backendQueue.some((item) => {
      const remote = normalizeForCompare(item.text);
      return remote === local || remote.startsWith(local);
    });
  });
  return {
    ...data,
    queue: [...backendQueue, ...pendingTemps],
  };
}

function optionIdsEqual(a?: readonly string[], b?: readonly string[]): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function entriesEquivalent(a: readonly ThreadEntry[], b: readonly ThreadEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.id !== right.id ||
      left.seq !== right.seq ||
      left.text !== right.text ||
      left.status !== right.status ||
      left.anchorSeq !== right.anchorSeq ||
      (left.attachments?.length ?? 0) !== (right.attachments?.length ?? 0) ||
      left.answeredWith?.optionId !== right.answeredWith?.optionId ||
      !optionIdsEqual(left.answeredWith?.optionIds, right.answeredWith?.optionIds) ||
      left.answeredWith?.text !== right.answeredWith?.text ||
      left.closedReason !== right.closedReason ||
      left.secretRequest?.status !== right.secretRequest?.status
    ) {
      return false;
    }
  }
  return true;
}

function parseEventData<T>(event: MessageEvent, name: string): T | null {
  try {
    return JSON.parse(event.data) as T;
  } catch (err) {
    console.error(`Error parsing ${name} event:`, err);
    return null;
  }
}

export interface UseAppEventsOptions {
  conversationId: string | null;
  authRequired?: boolean;
  sseLiveRef: MutableRefObject<string | null>;
  transcriptSeqRef: MutableRefObject<number>;
  loadConversation: (botId: string) => Promise<void>;
  loadBootstrapRef: MutableRefObject<() => Promise<void>>;
  loadTasksAndApprovals: () => Promise<void>;
  refreshUnread: () => Promise<void>;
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
}: UseAppEventsOptions): void {
  const eventSourceRef = useRef<EventSource | null>(null);

  const refreshTranscript = useCallback(async () => {
    const state = store.get();
    const botId = state.session.activeBotId;
    const cid = state.threads.conversationId;
    if (!botId) return;
    if (!cid) {
      await loadConversation(botId);
      return;
    }
    const seq = ++transcriptSeqRef.current;
    const isCurrent = () => seq === transcriptSeqRef.current && store.get().session.activeBotId === botId;
    try {
      const detail = await api<{ entries: ThreadEntry[]; truncated?: boolean; live: LiveStateView }>(
        `/api/threads/${encodeURIComponent(cid)}`,
      );
      if (!isCurrent()) return;
      seedSeenEntries(detail.entries ?? []);
      actions.threads((threads) => {
        const absorbed = applyTranscriptEntries(threads, detail.entries ?? [], Date.now());
        for (const item of absorbed.dropped) releaseTempMedia(item);
        const nextEntries = entriesEquivalent(threads.entries, absorbed.window.entries)
          ? threads.entries
          : absorbed.window.entries;
        return {
          ...threads,
          entries: nextEntries,
          truncated: Boolean(detail.truncated),
          live: mergeLiveState(threads.live, detail.live ?? null),
        };
      });
    } catch (err) {
      console.error('Failed to refresh transcript after reconnect:', err);
    }
  }, [loadConversation, transcriptSeqRef]);

  const catchUpTranscript = useCallback(async (cid: string) => {
    const botId = store.get().session.activeBotId;
    if (!botId) return;
    let path = catchUpPath(cid, transcriptWatermark(store.get().threads.entries));
    try {
      for (let page = 0; page < CATCH_UP_MAX_PAGES; page += 1) {
        const result = await api<{ entries: ThreadEntry[]; prevCursor?: string | null }>(path);
        if (store.get().threads.conversationId !== cid || store.get().session.activeBotId !== botId) return;
        const incoming = result?.entries ?? [];
        if (incoming.length > 0) {
          seedSeenEntries(incoming);
          const absorbed = applyTranscriptEntries(store.get().threads, incoming, Date.now());
          for (const item of absorbed.dropped) releaseTempMedia(item);
          setEntries(absorbed.window.entries);
        }
        if (!result?.prevCursor || incoming.length === 0) return;
        path = catchUpPath(cid, 0, result.prevCursor);
      }
    } catch (err) {
      console.error('Failed to catch up the transcript after connect:', err);
    }
  }, []);

  const catchUpTranscriptRef = useRef(catchUpTranscript);
  useEffect(() => {
    catchUpTranscriptRef.current = catchUpTranscript;
  }, [catchUpTranscript]);

  const refreshTranscriptRef = useRef(refreshTranscript);
  useEffect(() => {
    refreshTranscriptRef.current = refreshTranscript;
  }, [refreshTranscript]);

  useEffect(() => {
    return attachNotificationClickHandler(({ botId }) => {
      if (botId) {
        setActiveBotId(botId);
        setMobileMenuOpen(false);
      }
    });
  }, []);

  useEffect(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    if (!conversationId || authRequired) return;

    const url = `/api/events?conversationId=${encodeURIComponent(conversationId)}`;
    let disposed = false;
    let currentEs: EventSource | null = null;
    let lastActivityAt = Date.now();
    let lastConnectAttemptAt = 0;
    let hiddenAt: number | null =
      typeof document !== 'undefined' && document.visibilityState === 'hidden' ? Date.now() : null;
    let retryAttempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
    let bootstrapTimer: ReturnType<typeof setTimeout> | undefined;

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
      if (disposed || !isPageVisible()) return;
      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = undefined;
        handleResume('watchdog');
      }, Math.max(0, delayMs));
    };

    const touchActivity = () => {
      lastActivityAt = Date.now();
      armHeartbeatWatchdog(SSE_HEARTBEAT_STALE_MS);
    };

    const scheduleClosedRetry = () => {
      if (disposed || retryTimer || !isPageVisible() || getAuthState().required) return;
      const delay = nextClosedRetryDelayMs(retryAttempt);
      retryAttempt += 1;
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        if (disposed || !isPageVisible() || getAuthState().required) return;
        connect(true);
      }, delay);
    };

    const refreshActiveSubagents = async () => {
      const state = store.get();
      const botId = state.session.activeBotId;
      // 只要有活跃 Bot 即允许重连刷新；折叠态即使首拉失败（runsByBotId 尚为 undefined）也在此重试自愈，不再直接 return
      if (!botId) return;
      const startedAt = Date.now();
      try {
        const list = await api<SubagentRun[]>(`/api/subagents?botId=${encodeURIComponent(botId)}`);
        if (disposed || store.get().session.activeBotId !== botId) return;
        syncSubagentRuns(botId, Array.isArray(list) ? list : [], startedAt);
      } catch {
        // 瞬时重连同步失败时保留已有缓存 / SSE 状态
      }
    };

    const handleResume = (trigger: SseResumeTrigger, persisted?: boolean) => {
      if (disposed) return;
      const now = Date.now();
      const action = evaluateSseRecovery({
        readyState: currentEs?.readyState ?? SSE_CLOSED,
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
        void catchUpTranscriptRef.current(conversationId);
        void refreshTranscriptRef.current();
        void refreshUnread();
        void loadTasksAndApprovals();
        void refreshActiveSubagents();
        return;
      }
      if (isPageVisible() && !getAuthState().required) {
        if (trigger === 'visibility') hiddenAt = null;
        if (!currentEs || currentEs.readyState === SSE_CLOSED) {
          scheduleClosedRetry();
        } else if (!heartbeatTimer) {
          armHeartbeatWatchdog(Math.max(1_000, SSE_HEARTBEAT_STALE_MS - (now - lastActivityAt)));
        }
      }
    };

    const connect = (isReconnect: boolean) => {
      if (disposed || getAuthState().required) return;
      clearRetryTimer();
      if (currentEs) {
        currentEs.close();
        currentEs = null;
      }

      const now = Date.now();
      lastConnectAttemptAt = now;
      lastActivityAt = now;
      hiddenAt = typeof document !== 'undefined' && document.visibilityState === 'hidden' ? now : null;

      const es = new EventSource(url);
      currentEs = es;
      eventSourceRef.current = es;
      armHeartbeatWatchdog(SSE_HEARTBEAT_STALE_MS);

      es.addEventListener('open', () => {
        if (disposed || currentEs !== es) return;
        retryAttempt = 0;
        clearRetryTimer();
        touchActivity();
      });

      es.addEventListener('ping', () => {
        if (disposed || currentEs !== es) return;
        touchActivity();
      });

      es.addEventListener('snapshot', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        try {
          const data = JSON.parse(e.data);
          if (data && data.conversationId === conversationId) {
            const incoming: ThreadEntry[] = data.entries || [];
            seedSeenEntries(incoming);
            sseLiveRef.current = conversationId;
            actions.threads((threads) => {
              const pendingTemps = threads.entries.filter((item) => item.id.startsWith(TEMP_ID_PREFIX));
              const absorbed = mergeThreadEntries(pendingTemps, incoming, Date.now());
              for (const item of absorbed.dropped) releaseTempMedia(item);
              const nextEntries = entriesEquivalent(threads.entries, absorbed.entries)
                ? threads.entries
                : absorbed.entries;
              return {
                ...threads,
                entries: nextEntries,
                truncated: Boolean(data.truncated),
                live: mergeLiveState(threads.live, data.live || null),
              };
            });
          }
        } catch (err) {
          console.error('Error parsing snapshot:', err);
        }
      });

      es.addEventListener('entries', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        try {
          const data = JSON.parse(e.data);
          if (data && data.conversationId === conversationId) {
            const incoming: ThreadEntry[] = data.entries || [];
            if (incoming.length === 0) return;

            sseLiveRef.current = conversationId;
            const absorbed = applyTranscriptEntries(store.get().threads, incoming, Date.now());
            for (const item of absorbed.dropped) releaseTempMedia(item);
            setEntries(absorbed.window.entries);

            const state = store.get();
            const visibilityState = typeof document !== 'undefined' ? document.visibilityState : 'visible';
            const unreadRowBotId = Object.values(state.unread.rows).find(
              (row) => row.conversationId === conversationId,
            )?.botId;
            const entryBotId = state.session.activeBotId ?? unreadRowBotId ?? null;
            const botName = entryBotId
              ? state.session.bots.find((bot) => bot.id === entryBotId)?.name
              : undefined;
            for (const entry of incoming) {
              markEntryActivitySeen(entry.conversationId, entry.seq);
              const payload = buildEntryNotification(entry, {
                botId: entryBotId,
                botName,
                activeConversationId: state.threads.conversationId,
                visibilityState,
              });
              if (payload) void dispatchNotification(payload);
            }
          }
        } catch (err) {
          console.error('Error parsing entries event:', err);
        }
      });

      es.addEventListener('live', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        try {
          const data = JSON.parse(e.data) as LiveStateView;
          sseLiveRef.current = conversationId;
          setLiveState((prev) => mergeLiveState(prev, data));
        } catch (err) {
          console.error('Error parsing live event:', err);
        }
      });

      attachUnreadFeed(es, {
        pull: refreshUnread,
        apply: (rows, replaceAll) => applyUnreadRows(rows, { replaceAll }),
        onActivity: (rows, reason) => {
          const state = store.get();
          for (const row of rows) {
            const prevLatestSeq = state.unread.rows[row.botId]?.latestSeq;
            const botName = state.session.bots.find((bot) => bot.id === row.botId)?.name;
            const payload = buildActivityNotification(row, {
              reason,
              prevLatestSeq,
              botName,
              activeBotId: state.session.activeBotId,
              activeConversationId: state.threads.conversationId,
            });
            if (payload) void dispatchNotification(payload);
          }
        },
      });
      es.addEventListener('activity', () => {
        if (disposed || currentEs !== es) return;
        touchActivity();
      });
      es.addEventListener('read', () => {
        if (disposed || currentEs !== es) return;
        touchActivity();
      });

      es.addEventListener('task', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const next = parseEventData<BoardTask>(e, 'task');
        if (next?.id) writeTasks((prev) => upsertTask(prev, next));
      });

      es.addEventListener('subagent', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const next = parseEventData<SubagentRun>(e, 'subagent');
        if (next?.id && next.botId) upsertSubagent(next);
      });

      es.addEventListener('approval', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const next = parseEventData<ApprovalRequest>(e, 'approval');
        if (next?.id) {
          writeApprovals((prev) => upsertApproval(prev, next));
          const state = store.get();
          const botName = state.session.bots.find((bot) => bot.id === next.botId)?.name;
          const payload = buildApprovalNotification(next, {
            botName,
            activeBotId: state.session.activeBotId,
            visibilityState: typeof document !== 'undefined' ? document.visibilityState : 'visible',
          });
          if (payload) void dispatchNotification(payload);
        }
      });

      es.addEventListener('approval_resolved', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const patch = parseEventData<{ id: string; status: ApprovalRequest['status'] }>(e, 'approval_resolved');
        if (patch?.id) writeApprovals((prev) => patchApprovalStatus(prev, patch));
      });
      es.addEventListener('secret_request_resolved', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const patch = parseEventData<{ id: string; conversationId: string; status: SecretRequestStatus; resolvedAt?: number }>(
          e,
          'secret_request_resolved',
        );
        if (!patch?.id || patch.conversationId !== conversationId) return;
        setEntries((prev) =>
          prev.map((entry) =>
            entry.role === 'secret-request' && entry.secretRequest?.id === patch.id
              ? {
                  ...entry,
                  secretRequest: {
                    ...entry.secretRequest,
                    status: patch.status,
                    resolvedAt: patch.resolvedAt ?? entry.secretRequest.resolvedAt,
                  },
                }
              : entry,
          ),
        );
      });

      es.addEventListener('decision_resolved', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const patch = parseEventData<{
          conversationId: string;
          workId: string;
          progressId: string;
          answer?: WorkDecisionAnswer;
          closedReason?: WorkDecisionClosedReason;
        }>(e, 'decision_resolved');
        // 两种事件共用一个名字（D238）：点选回答带 `answer`，用户直接发文字消息只带 `closedReason`。
        if (!patch?.progressId || patch.conversationId !== conversationId) return;
        if (!patch.answer && !patch.closedReason) return;
        setEntries((prev) =>
          prev.map((entry) =>
            entry.id === patch.progressId && entry.role === 'work-progress' && entry.progressKind === 'decision'
              ? {
                  ...entry,
                  ...(patch.answer ? { answeredWith: patch.answer } : {}),
                  ...(patch.closedReason ? { closedReason: patch.closedReason } : {}),
                }
              : entry,
          ),
        );
      });

      es.addEventListener('schedule', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        try {
          const data = JSON.parse(e.data) as {
            botId?: string;
            schedule?: ScheduledTask;
            deletedId?: string;
          };
          writeSchedules((prev) => reduceScheduleEvent(prev, data));
        } catch (err) {
          console.error('Error parsing schedule event:', err);
        }
      });

      es.addEventListener('bot_status', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const patch = parseEventData<{ botId?: string; status?: string }>(e, 'bot_status');
        if (patch?.botId && typeof patch.status === 'string') {
          patchBotStatus(patch.botId, patch.status);
        }
      });

      es.addEventListener('global', () => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        if (bootstrapTimer) clearTimeout(bootstrapTimer);
        bootstrapTimer = setTimeout(() => {
          bootstrapTimer = undefined;
          void loadBootstrapRef.current();
        }, 250);
      });

      let sawConnected = false;
      es.addEventListener('connected', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        retryAttempt = 0;
        clearRetryTimer();
        const first = !sawConnected;
        sawConnected = true;
        void catchUpTranscriptRef.current(conversationId);
        if (typeof e.data === 'string' && e.data.trim().startsWith('{')) {
          try {
            const payload = JSON.parse(e.data) as { statuses?: Record<string, string> };
            if (payload?.statuses && typeof payload.statuses === 'object') {
              setBotStatuses(payload.statuses);
            }
          } catch {
            /* ignore non-JSON test payloads */
          }
        }
        if (first && isReconnect) {
          void loadBootstrapRef.current();
          void loadTasksAndApprovals();
          void refreshActiveSubagents();
        }
        if (first) return;
        void loadBootstrapRef.current();
        void loadTasksAndApprovals();
        void refreshActiveSubagents();
        void refreshTranscriptRef.current();
      });

      es.addEventListener('error', () => {
        if (disposed || currentEs !== es) return;
        if (es.readyState === SSE_CLOSED) {
          clearHeartbeatTimer();
          scheduleClosedRetry();
        }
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
      disposed = true;
      if (bootstrapTimer) clearTimeout(bootstrapTimer);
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
      if (currentEs) {
        currentEs.close();
        currentEs = null;
      }
      eventSourceRef.current = null;
      if (sseLiveRef.current === conversationId) sseLiveRef.current = null;
    };
  }, [authRequired, conversationId, loadBootstrapRef, loadTasksAndApprovals, refreshUnread, sseLiveRef]);
}
