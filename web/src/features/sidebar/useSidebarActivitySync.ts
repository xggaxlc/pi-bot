import { useEffect, useMemo, useRef, useState } from 'react';
import type { UnreadRow } from '../../lib/unread';
import type { BotConfig, BotGroup } from '../../types';
import {
  buildActivityView,
  readRecentVisits,
  readSidebarViewMode,
  recordRecentVisit,
  writeSidebarViewMode,
  type SidebarViewMode,
} from './sidebarActivity';
import { useActivityNow } from './useActivityNow';

const EMPTY_RECENT_VISITS: Record<string, number> = {};

export interface UseSidebarActivitySyncParams {
  bots: BotConfig[];
  groups: BotGroup[];
  allVisibleBots: BotConfig[];
  activeBotId: string | null;
  isLiveRunning: boolean;
  runningBotIds: Set<string>;
  botStatuses: Record<string, string>;
  unreadByBot: Record<string, number>;
  unreadRows: Record<string, UnreadRow>;
  pendingApprovalsByBotId: Map<string, number>;
  viewModeProp?: SidebarViewMode;
  onChangeViewModeProp?: (mode: SidebarViewMode) => void;
  recentVisitsProp?: Record<string, number>;
  onSelectBot: (botId: string) => void;
}

/**
 * 侧栏视图模式（全部 / 动态）、搜索过滤、最近访问兜底与「待关注」留驻收敛逻辑。
 */
export function useSidebarActivitySync({
  bots,
  groups,
  allVisibleBots,
  activeBotId,
  isLiveRunning,
  runningBotIds,
  botStatuses,
  unreadByBot,
  unreadRows,
  pendingApprovalsByBotId,
  viewModeProp,
  onChangeViewModeProp,
  recentVisitsProp,
  onSelectBot,
}: UseSidebarActivitySyncParams) {
  const [searchQuery, setSearchQuery] = useState('');
  const [internalViewMode, setInternalViewMode] = useState<SidebarViewMode>('all');
  const effectiveViewMode = viewModeProp ?? internalViewMode;
  const [internalRecentVisits, setInternalRecentVisits] = useState<Record<string, number>>(EMPTY_RECENT_VISITS);
  const effectiveRecentVisits = recentVisitsProp ?? internalRecentVisits;
  const [stickyAttentionBotId, setStickyAttentionBotId] = useState<string | null>(null);
  const activityNowMs = useActivityNow(effectiveViewMode === 'activity');
  const prevAttentionIdsRef = useRef<Set<string>>(new Set());
  const prevActiveBotIdRef = useRef<string | null>(activeBotId);
  const prevViewModeRef = useRef<SidebarViewMode>(effectiveViewMode);

  useEffect(() => {
    if (viewModeProp !== undefined || typeof window === 'undefined') return;
    setInternalViewMode(readSidebarViewMode());
  }, [viewModeProp]);

  useEffect(() => {
    if (recentVisitsProp !== undefined || typeof window === 'undefined') return;
    setInternalRecentVisits(readRecentVisits());
  }, [recentVisitsProp]);

  const handleChangeViewMode = (mode: SidebarViewMode) => {
    if (searchQuery) setSearchQuery('');
    if (mode !== 'activity') setStickyAttentionBotId(null);
    if (onChangeViewModeProp) {
      onChangeViewModeProp(mode);
      return;
    }
    setInternalViewMode(mode);
    writeSidebarViewMode(mode);
  };

  const activityView = useMemo(
    () =>
      buildActivityView({
        bots,
        groups,
        activeBotId,
        isLiveRunning,
        runningBotIds,
        botStatuses,
        unreadByBot,
        unreadRows,
        pendingApprovalsByBotId,
        recentVisits: effectiveRecentVisits,
        stickyAttentionBotId,
        nowMs: activityNowMs,
      }),
    [
      bots,
      groups,
      activeBotId,
      isLiveRunning,
      runningBotIds,
      botStatuses,
      unreadByBot,
      unreadRows,
      pendingApprovalsByBotId,
      effectiveRecentVisits,
      stickyAttentionBotId,
      activityNowMs,
    ],
  );

  // 收敛外部切换（⌘K、通知、URL hash、窄轨等）下的搜索态与留驻态，杜绝幽灵留驻。
  useEffect(() => {
    const viewModeChanged = prevViewModeRef.current !== effectiveViewMode;
    const activeBotChanged = prevActiveBotIdRef.current !== activeBotId;
    if (viewModeChanged) {
      setSearchQuery('');
      if (effectiveViewMode !== 'activity') setStickyAttentionBotId(null);
      prevViewModeRef.current = effectiveViewMode;
    }
    if (activeBotChanged) {
      if (effectiveViewMode === 'activity' && activeBotId && prevAttentionIdsRef.current.has(activeBotId)) {
        setStickyAttentionBotId(activeBotId);
      } else {
        setStickyAttentionBotId(null);
      }
      prevActiveBotIdRef.current = activeBotId;
    }
    prevAttentionIdsRef.current = new Set(
      activityView.attention.filter((item) => item.hasRealAttention).map((item) => item.bot.id),
    );
  }, [effectiveViewMode, activeBotId, activityView.attention]);

  const selectBotFromSidebar = (botId: string) => {
    if (recentVisitsProp === undefined) {
      setInternalRecentVisits((prev) => recordRecentVisit(botId, Date.now(), prev));
    }
    if (effectiveViewMode === 'activity' && activityView.attention.some((item) => item.bot.id === botId)) {
      setStickyAttentionBotId(botId);
    } else {
      setStickyAttentionBotId(null);
    }
    onSelectBot(botId);
  };

  const collapsedBots = useMemo(
    () =>
      effectiveViewMode === 'activity'
        ? [...activityView.attention, ...activityView.running, ...activityView.recent].map((item) => item.bot)
        : allVisibleBots,
    [effectiveViewMode, activityView, allVisibleBots],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredBots = useMemo(() => {
    if (!normalizedQuery) return [];
    return bots.filter((bot) => {
      const hay = `${bot.name} ${bot.id} ${bot.title ?? ''}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [bots, normalizedQuery]);

  return {
    searchQuery,
    setSearchQuery,
    effectiveViewMode,
    handleChangeViewMode,
    clearStickyAttention: () => setStickyAttentionBotId(null),
    activityView,
    selectBotFromSidebar,
    collapsedBots,
    normalizedQuery,
    filteredBots,
  };
}
