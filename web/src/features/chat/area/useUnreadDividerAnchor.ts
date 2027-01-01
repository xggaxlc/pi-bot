import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  countUnreadEntries,
  isTranscriptBehindUnread,
  resolveAwayAnchorSeq,
  resolveRemoteReadDividerAnchor,
} from '../../../lib/unreadAnchor';
import { store } from '../../../store/state';
import type { ThreadEntry } from '../../../types';

export interface UnreadDividerAnchorState {
  unreadAnchorSeq: number | null;
  awayAnchorSeq: number | null;
  scrollUpAnchorSeq: number | null;
  lastMaxUnreadSeq: number;
  lastSelfConfirmedMark: number;
}

export interface UseUnreadDividerAnchorParams {
  entries: ThreadEntry[];
  activeReadMark?: number;
  activeBotUnreadCount: number;
}

/**
 * 页内未读分割线锚点状态机（与滚动位置 / 活跃度监听解耦）：
 *
 * - 维护「当前展示的未读锚点」「退后台/挂机捕获的 away 锚点」「上滑时捕获的 scrollUp 锚点」
 * - 当另一台设备通过 SSE `read` 推进已读水线时，清除或前移本端残留分割线（不抢滚动条）
 * - 提供 `unreadCount` 计数与 `hasPendingUnreadDelta` 判断
 */
export function useUnreadDividerAnchor(params: UseUnreadDividerAnchorParams) {
  const { entries, activeReadMark, activeBotUnreadCount } = params;
  const [unreadAnchorSeq, setUnreadAnchorSeq] = useState<number | null>(null);
  const anchorRefs = useRef<UnreadDividerAnchorState>({
    unreadAnchorSeq: null,
    awayAnchorSeq: null,
    scrollUpAnchorSeq: null,
    lastMaxUnreadSeq: 0,
    lastSelfConfirmedMark: 0,
  });

  const setAnchor = useCallback((next: number | null) => {
    anchorRefs.current.unreadAnchorSeq = next;
    setUnreadAnchorSeq((prev) => (prev === next ? prev : next));
  }, []);

  const clearLocalAnchors = useCallback(() => {
    anchorRefs.current.scrollUpAnchorSeq = null;
    anchorRefs.current.awayAnchorSeq = null;
  }, []);

  const captureAwayAnchor = useCallback((botId: string | null, autoReadAllowed: boolean, usePrevMax = false) => {
    if (anchorRefs.current.awayAnchorSeq !== null) return;
    if (!usePrevMax && anchorRefs.current.unreadAnchorSeq !== null) return;
    const currentMark = botId ? store.get().unread.marks[botId] : undefined;
    anchorRefs.current.awayAnchorSeq = resolveAwayAnchorSeq({
      currentMark,
      prevMaxUnreadSeq: anchorRefs.current.lastMaxUnreadSeq,
      autoReadAllowed,
    });
  }, []);

  const captureScrollUpAnchor = useCallback(() => {
    if (anchorRefs.current.scrollUpAnchorSeq === null && anchorRefs.current.unreadAnchorSeq === null) {
      anchorRefs.current.scrollUpAnchorSeq = anchorRefs.current.lastMaxUnreadSeq;
    }
  }, []);

  const resetForBotSwitch = useCallback(
    (nextAnchor: number | null): boolean => {
      anchorRefs.current.awayAnchorSeq = null;
      anchorRefs.current.scrollUpAnchorSeq = null;
      anchorRefs.current.lastSelfConfirmedMark = 0;
      const anchorChanged = nextAnchor !== anchorRefs.current.unreadAnchorSeq;
      setAnchor(nextAnchor);
      return anchorChanged;
    },
    [setAnchor],
  );

  // 另一台设备通过 SSE `read` 推进已读水线时，清除或前移本端残留的未读分割线（不抢滚动条）。
  useEffect(() => {
    const nextAnchor = resolveRemoteReadDividerAnchor({
      currentAnchorSeq: anchorRefs.current.unreadAnchorSeq,
      activeReadMark,
      lastSelfConfirmedMark: anchorRefs.current.lastSelfConfirmedMark,
      maxUnreadSeq: anchorRefs.current.lastMaxUnreadSeq,
    });
    if (nextAnchor !== anchorRefs.current.unreadAnchorSeq) {
      setAnchor(nextAnchor);
    }
  }, [activeReadMark, setAnchor]);

  const unreadCount = useMemo(
    () => countUnreadEntries(entries, activeReadMark, activeBotUnreadCount),
    [entries, activeReadMark, activeBotUnreadCount],
  );

  const hasPendingUnreadDelta = useCallback(
    (botId: string | null, list: ThreadEntry[]) =>
      isTranscriptBehindUnread(list, botId ? (store.get().unread.rows[botId]?.latestSeq ?? 0) : 0, false),
    [],
  );

  return {
    unreadAnchorSeq,
    anchorRefs,
    setAnchor,
    clearLocalAnchors,
    captureAwayAnchor,
    captureScrollUpAnchor,
    resetForBotSwitch,
    unreadCount,
    hasPendingUnreadDelta,
  };
}
