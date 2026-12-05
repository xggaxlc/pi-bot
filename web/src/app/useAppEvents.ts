import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { api } from '../lib/api';
import { getAuthState } from '../lib/auth';
import { patchApprovalStatus, upsertApproval, upsertTask } from '../lib/boardUpsert';
import { fetchCollaborationsPage, fetchSubagentsPage } from '../lib/subagentsFetch';
import { attachNotificationClickHandler, dispatchNotification, seedSeenEntries } from '../lib/notifications';
import {
  SSE_CLOSED,
  SSE_HEARTBEAT_STALE_MS,
  evaluateSseRecovery,
  nextClosedRetryDelayMs,
  resolveSseConnectUrl,
  type SseResumeTrigger,
} from '../lib/sseHealth';
import {
  CATCH_UP_MAX_PAGES,
  applyTranscriptFallbackWindow,
  applyTranscriptTopicWindow,
  catchUpPath,
  transcriptWatermark,
} from '../lib/transcriptSync';
import { attachUnreadFeed } from '../lib/unreadFeed';
import { reduceScheduleEvent } from '../store/reducers';
import { actions, applyUnreadRows, store, upsertCollaborationTask, upsertSubagent } from '../store/state';
import type {
  ApprovalRequest,
  BoardTask,
  ExtensionCardEventPayload,
  ExtensionStateEventPayload,
  FollowUpEventPayload,
  LiveStateView,
  ScheduledTask,
  SecretRequestStatus,
  SubagentRun,
  ThreadEntry,
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
} from '../types';
import {
  applyMemoryEvent,
  applySnapshotEntries,
  buildApprovalEventNotification,
  collectActivityNotifications,
  collectEntriesNotifications,
  entriesEquivalent,
  ingestTranscriptEntries,
  mergeLiveState,
  parseEventData,
} from './appEventHelpers';
import {
  bumpSseReconnectSeq,
  patchBotStatus,
  patchExtCardInEntries,
  patchExtState,
  releaseTempMedia,
  setActiveBotId,
  setBotStatuses,
  setEntries,
  setLiveState,
  setMobileMenuOpen,
  setTranscript,
  writeSchedules,
} from './appStore';
import { writeApprovalIncrement, writeTaskIncrement } from './boardSnapshot';
import { TRANSCRIPT_SYNC_ERROR, nextTranscriptState } from '../lib/transcriptLoad';

/**
 * 后台补拉（连接建立后的 catch-up / SSE 重连 / 回到前台）只在屏幕上已经有这个会话的记录时才打提示：
 * 没有记录时整窗 loading 已经是反馈，再叠一条同步提示只会两个 spinner 打架。
 *
 * 返回 generation，settle 时带回去 —— 切走 Bot 之后旧请求的 settle 会被状态机丢掉。
 */
function beginBackgroundSync(conversationId: string): number | null {
  const threads = store.get().threads;
  if (threads.conversationId !== conversationId) return null;
  if (threads.entries.length === 0) return null;
  if (threads.transcript.loading) return null;
  const generation = threads.transcript.syncGeneration;
  setTranscript((prev) => nextTranscriptState(prev, { type: 'sync-start', generation, at: Date.now() }));
  return generation;
}

function settleBackgroundSync(generation: number | null, failed: boolean): void {
  if (generation === null) return;
  setTranscript((prev) =>
    nextTranscriptState(prev, {
      type: 'sync-settle',
      generation,
      error: failed ? TRANSCRIPT_SYNC_ERROR : null,
    }),
  );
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
      // 没有会话 id：转去整窗加载，那条路自己带 loading 骨架，不要再叠一条同步提示。
      await loadConversation(botId);
      return;
    }
    const seq = ++transcriptSeqRef.current;
    const isCurrent = () => seq === transcriptSeqRef.current && store.get().session.activeBotId === botId;
    const sync = beginBackgroundSync(cid);
    let syncFailed = false;
    try {
      const detail = await api<{
        entries: ThreadEntry[];
        truncated?: boolean;
        live: LiveStateView;
        entriesCursor?: string | null;
        topicSeq?: number | null;
      }>(`/api/threads/${encodeURIComponent(cid)}`);
      if (!isCurrent()) return;
      seedSeenEntries(detail.entries ?? []);
      actions.threads((threads) => {
        const absorbed = applyTranscriptTopicWindow(threads, {
          entries: detail.entries ?? [],
          truncated: Boolean(detail.truncated),
          entriesCursor: detail.entriesCursor ?? null,
          topicSeq: detail.topicSeq,
        }, Date.now());
        for (const item of absorbed.dropped) releaseTempMedia(item);
        const nextEntries = entriesEquivalent(threads.entries, absorbed.window.entries)
          ? threads.entries
          : absorbed.window.entries;
        return {
          ...threads,
          entries: nextEntries,
          truncated: absorbed.window.truncated,
          entriesCursor: absorbed.window.entriesCursor ?? null,
          topicSeq: absorbed.window.topicSeq ?? null,
          live: mergeLiveState(threads.live, detail.live ?? null),
        };
      });
    } catch (err) {
      syncFailed = true;
      console.error('Failed to refresh transcript after reconnect:', err);
    } finally {
      settleBackgroundSync(sync, syncFailed);
    }
  }, [loadConversation, transcriptSeqRef]);

  const catchUpTranscript = useCallback(async (cid: string) => {
    const botId = store.get().session.activeBotId;
    if (!botId) return;
    let path = catchUpPath(cid, transcriptWatermark(store.get().threads.entries));
    const sync = beginBackgroundSync(cid);
    let syncFailed = false;
    try {
      let exhaustedMaxPages = false;
      let lastCursor: string | null = null;
      for (let page = 0; page < CATCH_UP_MAX_PAGES; page += 1) {
        const result = await api<{ entries: ThreadEntry[]; prevCursor?: string | null }>(path);
        if (store.get().threads.conversationId !== cid || store.get().session.activeBotId !== botId) return;
        const incoming = result?.entries ?? [];
        if (incoming.length > 0) {
          seedSeenEntries(incoming);
          // 在 action 里对最新 current 再裁一次：await 之后窗口可能已被 snapshot 裁过，
          // 不得把基于过期 threads 算好的 absorbed 整份写回去。也不要把本地 topicSeq 伪装成 incoming。
          actions.threads((current) => {
            if (current.conversationId !== cid) return current;
            const absorbed = applyTranscriptTopicWindow(current, { entries: incoming }, Date.now());
            for (const item of absorbed.dropped) releaseTempMedia(item);
            return {
              ...current,
              entries: absorbed.window.entries,
              truncated: absorbed.window.truncated,
              // 换话题后 window.entriesCursor 会是 null，不得用 ?? 把旧游标顶回去（与 snapshot / refresh 一致）。
              entriesCursor: absorbed.window.entriesCursor ?? null,
              topicSeq: absorbed.window.topicSeq ?? current.topicSeq,
            };
          });
        }
        const nextCursor = result?.prevCursor ?? null;
        // 本页即使全是隐藏内部记录（incoming.length === 0），只要还有 prevCursor 就必须继续向后翻页，不能提前中止补拉。
        if (!nextCursor || nextCursor === lastCursor) return;
        lastCursor = nextCursor;
        if (page === CATCH_UP_MAX_PAGES - 1) {
          exhaustedMaxPages = true;
          break;
        }
        path = catchUpPath(cid, 0, nextCursor);
      }
      if (exhaustedMaxPages) {
        const detail = await api<{
          entries: ThreadEntry[];
          truncated?: boolean;
          live?: LiveStateView | null;
          entriesCursor?: string | null;
          topicSeq?: number | null;
        }>(`/api/threads/${encodeURIComponent(cid)}`);
        if (store.get().threads.conversationId !== cid || store.get().session.activeBotId !== botId) return;
        const fallbackEntries = detail?.entries ?? [];
        seedSeenEntries(fallbackEntries);
        actions.threads((current) => {
          if (current.conversationId !== cid) return current;
          const absorbed = applyTranscriptFallbackWindow(
            current,
            {
              entries: fallbackEntries,
              truncated: Boolean(detail?.truncated),
              entriesCursor: detail?.entriesCursor ?? null,
              topicSeq: detail?.topicSeq,
            },
            Date.now(),
          );
          for (const item of absorbed.dropped) releaseTempMedia(item);
          if (absorbed.stale) return current;
          const nextEntries = entriesEquivalent(current.entries, absorbed.window.entries)
            ? current.entries
            : absorbed.window.entries;
          return {
            ...current,
            entries: nextEntries,
            truncated: absorbed.window.truncated,
            entriesCursor: absorbed.window.entriesCursor ?? null,
            topicSeq: absorbed.window.topicSeq ?? current.topicSeq,
            live: mergeLiveState(current.live, detail?.live ?? null),
          };
        });
      }
    } catch (err) {
      syncFailed = true;
      console.error('Failed to catch up the transcript after connect:', err);
    } finally {
      // 中途 `return`（切了会话 / 没有下一页）也要把提示收掉，不能把 syncing 卡死。
      settleBackgroundSync(sync, syncFailed);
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
      await fetchSubagentsPage(botId, {
        shouldSkipSync: () => disposed || store.get().session.activeBotId !== botId || getAuthState().required,
      });
    };

    const refreshActiveCollaborations = async () => {
      const state = store.get();
      const botId = state.session.activeBotId;
      if (!botId) return;
      await fetchCollaborationsPage(botId, {
        shouldSkipSync: () => disposed || store.get().session.activeBotId !== botId || getAuthState().required,
      });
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

      const threadsState = store.get().threads;
      const connectUrl = resolveSseConnectUrl({
        baseUrl: url,
        conversationId,
        isReconnect,
        storeConversationId: threadsState.conversationId,
        entries: threadsState.entries,
      });
      const es = new EventSource(connectUrl);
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
            applySnapshotEntries(incoming, Boolean(data.truncated), data.live, {
              entriesCursor: data.entriesCursor,
              topicSeq: data.topicSeq,
              ...(data.delta !== undefined ? { delta: Boolean(data.delta) } : {}),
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
            ingestTranscriptEntries(incoming);
            for (const payload of collectEntriesNotifications(incoming, conversationId)) {
              void dispatchNotification(payload);
            }
          }
        } catch (err) {
          console.error('Error parsing entries event:', err);
        }
      });

      es.addEventListener('live', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const data = parseEventData<LiveStateView>(e, 'live');
        if (!data) return;
        sseLiveRef.current = conversationId;
        setLiveState((prev) => mergeLiveState(prev, data));
      });

      es.addEventListener('followup', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const data = parseEventData<FollowUpEventPayload>(e, 'followup');
        if (!data || data.conversationId !== conversationId) return;
        const nextFollowUps = Array.isArray(data.followUps) && data.followUps.length > 0 ? data.followUps : undefined;
        setLiveState((prev) => {
          if (!prev) {
            if (!nextFollowUps) return prev;
            return {
              conversationId: data.conversationId,
              running: false,
              partial: '',
              tools: [],
              followUps: nextFollowUps,
            };
          }
          if (prev.conversationId && prev.conversationId !== data.conversationId) return prev;
          return {
            ...prev,
            followUps: nextFollowUps,
          };
        });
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
        if (next?.id) {
          // 走记账入口（`boardSnapshot.ts`）：看板快照在途期间被 SSE 改过的行，快照落地时要重放回来（#657）。
          writeTaskIncrement(next.id, (prev) => upsertTask(prev, next));
          upsertCollaborationTask(next);
        }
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
          writeApprovalIncrement(next.id, (prev) => upsertApproval(prev, next));
          const payload = buildApprovalEventNotification(next);
          if (payload) void dispatchNotification(payload);
        }
      });

      es.addEventListener('approval_resolved', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const patch = parseEventData<{ id: string; status: ApprovalRequest['status'] }>(e, 'approval_resolved');
        if (patch?.id) writeApprovalIncrement(patch.id, (prev) => patchApprovalStatus(prev, patch));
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
        // 两种事件共用一个名字（D239）：点选回答带 `answer`，用户直接发文字消息只带 `closedReason`。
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

      es.addEventListener('ext_card', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const payload = parseEventData<ExtensionCardEventPayload>(e, 'ext_card');
        if (!payload?.card?.cardId || payload.card.conversationId !== conversationId) return;
        patchExtCardInEntries(payload.card);
      });

      es.addEventListener('ext_state', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const payload = parseEventData<ExtensionStateEventPayload>(e, 'ext_state');
        if (!payload?.extId || !payload.scopeType || !payload.scopeId || !payload.key) return;
        patchExtState(
          payload.extId,
          payload.scopeType,
          payload.scopeId,
          payload.key,
          payload.value,
          payload.updatedAt,
        );
      });

      es.addEventListener('schedule', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const data = parseEventData<{
          botId?: string;
          schedule?: ScheduledTask;
          deletedId?: string;
        }>(e, 'schedule');
        if (data) writeSchedules((prev) => reduceScheduleEvent(prev, data));
      });

      es.addEventListener('bot_status', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        const patch = parseEventData<{ botId?: string; status?: string }>(e, 'bot_status');
        if (patch?.botId && typeof patch.status === 'string') {
          patchBotStatus(patch.botId, patch.status);
        }
      });

      // 记忆落盘（模型用 `memory` 工具、整理记忆、UI 保存、撤销都会发一条）：只记账不取数，
      // 打开着「记忆与能力」卡片的那块自己防抖重取一次（`CapabilitiesSection`）。
      // 帧 → 计数器的判断在 `applyMemoryEvent`（`./appEventHelpers`），这里只接一行：那条逻辑必须能被
      // 行为断言（喂真事件体 / 喂坏帧），埋在监听闭包里就只能靠源码 grep 假装测过。
      es.addEventListener('memory', (e: MessageEvent) => {
        if (disposed || currentEs !== es) return;
        touchActivity();
        applyMemoryEvent(e.data);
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
        // 看板状态（审批 / 工单 / 分身 / 协作）每一条 `connected` 都要对一遍，**首连不例外**（#649）。
        //
        // 首连原先在这里早退（`if (first) return;`），把这件事交给挂载期 `useAppBootstrap` 那一发
        // `/api/tasks` + `/api/approvals`。但服务端 `/api/events` 的初始化窗口会丢 `task` / `approval` /
        // `subagent` 帧（`initializing` 期间只缓冲 ext_card / ext_state / followup / memory），而挂载那一发
        // 必然早于窗口结束 —— 「首屏拉到之后、connected 之前」新建的审批、工单、分身两头都没兜住，
        // 卡片要等到下一次重连或用户手动刷新才出现。
        //
        // 分身 / 协作两条走 `fetchDeduplicated`：挂载期那次请求还在飞时不会真的多打一发。
        void loadTasksAndApprovals();
        void refreshActiveSubagents();
        void refreshActiveCollaborations();
        // `bootstrap` 不是看板状态，初始化窗口也不影响它（窗口丢的是 `task` / `approval` / `subagent`）：
        // 只有重连才需要重拉一遍。首连不算重连，别凭空多打一轮 `/api/bootstrap`。
        // 浏览器对同一条 EventSource URL 的自动重连：只补增量，不再整窗 refreshTranscript（D264）。
        if (!first || isReconnect) {
          bumpSseReconnectSeq();
          void loadBootstrapRef.current();
        }
      });

      es.addEventListener('error', () => {
        if (disposed || currentEs !== es) return;
        // 立刻关掉这条 EventSource：浏览器原生重连会复用首次 URL（可能不带、或带着过期的 sinceSeq）。
        // 改由应用侧 scheduleClosedRetry → connect(true) 用当前水位重建（D264）。
        clearHeartbeatTimer();
        es.close();
        if (currentEs === es) currentEs = null;
        if (eventSourceRef.current === es) eventSourceRef.current = null;
        scheduleClosedRetry();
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
