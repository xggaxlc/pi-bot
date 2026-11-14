import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { api } from '../lib/api';
import { patchApprovalStatus, upsertApproval, upsertTask } from '../lib/boardUpsert';
import { orderEntries } from '../lib/entryOrder';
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
import { normalizeForCompare, reduceScheduleEvent } from '../store/reducers';
import { actions, applyUnreadRows, store } from '../store/state';
import type { ApprovalRequest, BoardTask, LiveStateView, ScheduledTask, SecretRequestStatus, ThreadEntry } from '../types';
import {
  releaseTempMedia,
  setActiveBotId,
  setEntries,
  setLiveState,
  setMobileMenuOpen,
  setTranscriptTruncated,
  writeApprovals,
  writeSchedules,
  writeTasks,
} from './appStore';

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
  sseLiveRef: MutableRefObject<string | null>;
  transcriptSeqRef: MutableRefObject<number>;
  loadConversation: (botId: string) => Promise<void>;
  loadBootstrapRef: MutableRefObject<() => Promise<void>>;
  loadTasksAndApprovals: () => Promise<void>;
  refreshUnread: () => Promise<void>;
}

export function useAppEvents({
  conversationId,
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
        return {
          ...threads,
          entries: absorbed.window.entries,
          truncated: Boolean(detail.truncated),
          live: detail.live ?? null,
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

    if (!conversationId) return;

    const url = `/api/events?conversationId=${encodeURIComponent(conversationId)}`;
    const es = new EventSource(url);
    eventSourceRef.current = es;

    es.addEventListener('snapshot', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        if (data && data.conversationId === conversationId) {
          const incoming: ThreadEntry[] = data.entries || [];
          seedSeenEntries(incoming);
          sseLiveRef.current = conversationId;
          setEntries(orderEntries(incoming));
          setTranscriptTruncated(Boolean(data.truncated));
          setLiveState(data.live || null);
        }
      } catch (err) {
        console.error('Error parsing snapshot:', err);
      }
    });

    es.addEventListener('entries', (e: MessageEvent) => {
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
      try {
        const data = JSON.parse(e.data) as LiveStateView;
        sseLiveRef.current = conversationId;
        setLiveState((prev) => {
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
        });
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

    es.addEventListener('task', (e: MessageEvent) => {
      const next = parseEventData<BoardTask>(e, 'task');
      if (next?.id) writeTasks((prev) => upsertTask(prev, next));
    });

    es.addEventListener('approval', (e: MessageEvent) => {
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
      const patch = parseEventData<{ id: string; status: ApprovalRequest['status'] }>(e, 'approval_resolved');
      if (patch?.id) writeApprovals((prev) => patchApprovalStatus(prev, patch));
    });
    es.addEventListener('secret_request_resolved', (e: MessageEvent) => {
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

    es.addEventListener('schedule', (e: MessageEvent) => {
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

    let bootstrapTimer: ReturnType<typeof setTimeout> | undefined;
    es.addEventListener('global', () => {
      if (bootstrapTimer) clearTimeout(bootstrapTimer);
      bootstrapTimer = setTimeout(() => {
        bootstrapTimer = undefined;
        void loadBootstrapRef.current();
      }, 250);
    });

    let sawConnected = false;
    es.addEventListener('connected', () => {
      const first = !sawConnected;
      sawConnected = true;
      void catchUpTranscriptRef.current(conversationId);
      if (first) return;
      void loadBootstrapRef.current();
      void loadTasksAndApprovals();
      void refreshTranscriptRef.current();
    });

    return () => {
      if (bootstrapTimer) clearTimeout(bootstrapTimer);
      es.close();
      eventSourceRef.current = null;
      if (sseLiveRef.current === conversationId) sseLiveRef.current = null;
    };
  }, [conversationId, loadBootstrapRef, loadTasksAndApprovals, refreshUnread, sseLiveRef]);
}
