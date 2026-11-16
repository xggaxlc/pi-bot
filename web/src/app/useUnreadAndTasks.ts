import { useCallback, useEffect, useMemo, useRef } from 'react';
import { api, markBotRead } from '../lib/api';
import { pendingReadSyncs, type UnreadRow } from '../lib/unread';
import {
  applyReadWatermark,
  applyUnreadRows,
  getServerReadMarks,
  hydrateUnread,
  markActiveBotRead,
  pruneUnreadBots,
  recordServerReadMark,
  store,
} from '../store/state';
import type { BoardTask, BotConfig, ScheduledTask } from '../types';

const READ_SYNC_DEBOUNCE_MS = 200;

export function computeRunningBotIds(
  tasks: readonly BoardTask[],
  schedules: readonly ScheduledTask[],
): Set<string> {
  const ids = new Set(tasks.filter((t) => t.status === 'running').map((t) => t.toBotId));
  for (const s of schedules) {
    if (s.runningRunId) ids.add(s.botId);
  }
  return ids;
}

export function resolveBotDisplayFlag(
  activeBot: BotConfig | null,
  globalSettingsValues: Record<string, unknown>,
  key: 'ui.showThinking' | 'ui.showTools',
  fallback: boolean,
): boolean {
  const botOverride = activeBot?.overrides?.[key];
  if (typeof botOverride === 'boolean') return botOverride;
  const globalVal = globalSettingsValues[key];
  if (typeof globalVal === 'boolean') return globalVal;
  return fallback;
}

export function useUnreadAndTasks(params: {
  activeBotId: string | null;
  conversationId: string | null;
  activeBot: BotConfig | null;
  globalSettingsValues: Record<string, unknown>;
  tasks: readonly BoardTask[];
  schedules: readonly ScheduledTask[];
}) {
  const { activeBotId, conversationId, activeBot, globalSettingsValues, tasks, schedules } = params;

  const hydratedFromServerRef = useRef(false);
  const pendingTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const inFlightSeqRef = useRef<Map<string, number>>(new Map());

  const flushBotRead = useCallback(async (botId: string, targetSeq: number) => {
    const confirmed = getServerReadMarks()[botId];
    if (typeof confirmed === 'number' && confirmed >= targetSeq) return;
    if ((inFlightSeqRef.current.get(botId) ?? -1) >= targetSeq) return;
    inFlightSeqRef.current.set(botId, targetSeq);
    try {
      const res = await markBotRead(botId, targetSeq);
      recordServerReadMark(botId, res.readSeq);
      const localSeq = store.get().unread.marks[botId];
      if (typeof localSeq === 'number' && res.readSeq > localSeq) {
        applyReadWatermark(botId, res.readSeq);
      } else if (typeof localSeq === 'number' && localSeq > res.readSeq) {
        // User read newer messages while the previous POST was in flight; sync the newer watermark.
        const timer = setTimeout(() => {
          pendingTimersRef.current.delete(botId);
          void flushBotRead(botId, localSeq);
        }, READ_SYNC_DEBOUNCE_MS);
        const prevTimer = pendingTimersRef.current.get(botId);
        if (prevTimer) clearTimeout(prevTimer);
        pendingTimersRef.current.set(botId, timer);
      }
    } catch (err) {
      const isNotFound =
        (err as { status?: number })?.status === 404 ||
        (err instanceof Error && (err.message.includes("404") || err.message.includes("不存在")));
      if (isNotFound) {
        // 服务端确认 Bot 不存在：永久标记此 botId 避免无限重试刷屏，并清理本地缓存与 store
        inFlightSeqRef.current.set(botId, Number.POSITIVE_INFINITY);
        const validBots = store.get().session.bots.map((b) => b.id).filter((id) => id !== botId);
        pruneUnreadBots(validBots);
      } else if (inFlightSeqRef.current.get(botId) === targetSeq) {
        inFlightSeqRef.current.delete(botId);
      }
      console.warn('Failed to persist read watermark:', err);
    }
  }, []);

  const scheduleBotRead = useCallback(
    (botId: string, seq: number) => {
      const prevTimer = pendingTimersRef.current.get(botId);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        pendingTimersRef.current.delete(botId);
        void flushBotRead(botId, seq);
      }, READ_SYNC_DEBOUNCE_MS);
      pendingTimersRef.current.set(botId, timer);
    },
    [flushBotRead],
  );

  const syncPendingMarks = useCallback(() => {
    if (!hydratedFromServerRef.current) return;
    const { marks, rows } = store.get().unread;
    const serverMarks = getServerReadMarks();
    const currentBots = store.get().session.bots;
    const validBotIds = currentBots.length > 0 ? currentBots.map((b) => b.id) : undefined;
    for (const target of pendingReadSyncs(marks, serverMarks, rows, validBotIds)) {
      if (target.seq > (inFlightSeqRef.current.get(target.botId) ?? -1)) {
        scheduleBotRead(target.botId, target.seq);
      }
    }
  }, [scheduleBotRead]);

  /** 整拉一次 `/api/unread`。只有「SSE 连上」会调它（首屏一次，之后每次重连一次）。 */
  const refreshUnread = useCallback(async () => {
    try {
      const data = await api<{ bots: UnreadRow[] }>('/api/unread');
      const currentBots = store.get().session.bots;
      const validBotIds = currentBots.length > 0 ? new Set(currentBots.map((b) => b.id)) : null;
      const filteredBots = validBotIds ? (data?.bots ?? []).filter((r) => validBotIds.has(r.botId)) : (data?.bots ?? []);
      applyUnreadRows(filteredBots, { replaceAll: true });
      hydratedFromServerRef.current = true;
      syncPendingMarks();
    } catch (err) {
      console.error('Failed to load unread badges:', err);
    }
  }, [syncPendingMarks]);

  // 首屏先读回本地缓存水线（避免 `/api/unread` 到达前闪烁），再由 `refreshUnread` 以服务端真值校准。
  useEffect(() => {
    hydrateUnread();
  }, []);

  // 监听水线推进（如当前活跃 Bot 收到新回复时 `foldUnread` 自动推进水线）：防抖补推到服务端。
  useEffect(() => {
    let lastMarks = store.get().unread.marks;
    return store.subscribe(() => {
      const nextMarks = store.get().unread.marks;
      if (nextMarks === lastMarks) return;
      lastMarks = nextMarks;
      syncPendingMarks();
    });
  }, [syncPendingMarks]);

  // 组件卸载时清理防抖定时器。
  useEffect(() => {
    const timers = pendingTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // 切 Bot / 会话就绪：立刻乐观清零徽标，并将新水线持久化到服务端。
  useEffect(() => {
    if (!activeBotId || !conversationId) return;
    markActiveBotRead();
    syncPendingMarks();
  }, [activeBotId, conversationId, syncPendingMarks]);

  const runningBotIds = useMemo(() => computeRunningBotIds(tasks, schedules), [tasks, schedules]);

  const activeShowThinking = useMemo(
    () => resolveBotDisplayFlag(activeBot, globalSettingsValues, 'ui.showThinking', true),
    [activeBot, globalSettingsValues],
  );

  const activeShowTools = useMemo(
    () => resolveBotDisplayFlag(activeBot, globalSettingsValues, 'ui.showTools', false),
    [activeBot, globalSettingsValues],
  );

  return {
    refreshUnread,
    runningBotIds,
    activeShowThinking,
    activeShowTools,
  };
}
