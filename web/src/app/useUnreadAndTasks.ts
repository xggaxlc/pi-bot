import { useCallback, useEffect, useMemo } from 'react';
import { api } from '../lib/api';
import type { UnreadRow } from '../lib/unread';
import { applyUnreadRows, hydrateUnread, markActiveBotRead } from '../store/state';
import type { BoardTask, BotConfig, ScheduledTask } from '../types';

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

  /** 整拉一次 `/api/unread`。只有「SSE 连上」会调它（首屏一次，之后每次重连一次）。 */
  const refreshUnread = useCallback(async () => {
    try {
      const data = await api<{ bots: UnreadRow[] }>('/api/unread');
      applyUnreadRows(data?.bots ?? [], { replaceAll: true });
    } catch (err) {
      console.error('Failed to load unread badges:', err);
    }
  }, []);

  // 已读水线在 `localStorage`：首屏读回内存一次，早于第一次 `refreshUnread()`。
  useEffect(() => {
    hydrateUnread();
  }, []);

  // 切 Bot / 会话就绪：立刻把该 Bot 的水线推到它当前的最新 seq 并清零徽标。
  useEffect(() => {
    if (!activeBotId || !conversationId) return;
    markActiveBotRead();
  }, [activeBotId, conversationId]);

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
