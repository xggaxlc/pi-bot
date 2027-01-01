import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import {
  RESUME_CATCHUP_GRACE_MS,
  USER_IDLE_TIMEOUT_MS,
  type ResumeGraceWindow,
  canAutoMarkRead,
  isResumeGraceActive,
  isTranscriptBehindUnread,
  isUserIdle,
  resolveAwayAnchorSeq,
  resolveConfirmableReadSeq,
  shouldFreezeAutoScroll,
} from '../../../lib/unreadAnchor';
import {
  isActiveBotAutoReadAllowed,
  markActiveBotRead,
  setActiveBotAutoReadAllowed,
  store,
} from '../../../store/state';
import type { ThreadEntry } from '../../../types';
import { isWheelUpInsideContainer } from './useChatScrollFollowIntent';
import type { UnreadDividerAnchorState } from './useUnreadDividerAnchor';

const POINTER_MOVE_THROTTLE_MS = 2_000;

export interface ActivityGateState {
  visible: boolean;
  focused: boolean;
  lastInteractionAt: number;
  lastPointerMoveAt: number;
  idleActive: boolean;
  wasFollowingWhenHidden: boolean;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  resumeGrace: ResumeGraceWindow | null;
  resumeGraceTimer: ReturnType<typeof setTimeout> | undefined;
}

export interface ScrollGateContext {
  following: boolean;
  initialPositioned: boolean;
  pendingAnchorPosition: boolean;
  entries: ThreadEntry[];
  activeBotId: string | null;
  unreadHydrated: boolean;
  transcriptLoading: boolean;
}

export interface UseActivityVisibilityGateParams {
  followThreshold: number;
  scrollContainerRef: RefObject<HTMLDivElement>;
  scrollStateRef: MutableRefObject<ScrollGateContext>;
  anchorRefs: MutableRefObject<UnreadDividerAnchorState>;
  setAnchor: (next: number | null) => void;
  setShowScrollToBottom: (show: boolean) => void;
  detachAutoFollow: () => void;
  positionToDividerOrBottom: (shouldConfirmRead: boolean) => boolean;
  confirmReadRef: MutableRefObject<(forceExplicit?: boolean) => void>;
}

/**
 * 页面可见性、窗口焦点、30s 挂机闲置与唤醒补拉保护窗状态机，统一门控 `setActiveBotAutoReadAllowed`。
 *
 * - 退后台（`hidden`）或挂机闲置（30s 无交互）立即关闭自动已读并记录 away 锚点；
 * - 切回前台时先挂补拉保护窗，避免 `/api/unread` 在 `catchUpTranscript` 落地前提前把未读标掉；
 * - 聊天视图卸载时 fail-closed 关闭自动已读门控。
 */
export function useActivityVisibilityGate(params: UseActivityVisibilityGateParams) {
  const {
    followThreshold,
    scrollContainerRef,
    scrollStateRef,
    anchorRefs,
    setAnchor,
    setShowScrollToBottom,
    detachAutoFollow,
    positionToDividerOrBottom,
    confirmReadRef,
  } = params;

  const gateRefs = useRef<ActivityGateState>({
    visible: typeof document === 'undefined' ? true : document.visibilityState === 'visible',
    focused: typeof document === 'undefined' ? true : typeof document.hasFocus === 'function' ? document.hasFocus() : true,
    lastInteractionAt: Date.now(),
    lastPointerMoveAt: 0,
    idleActive: false,
    wasFollowingWhenHidden: true,
    idleTimer: undefined,
    resumeGrace: null,
    resumeGraceTimer: undefined,
  });

  const clearResumeGrace = useCallback(() => {
    gateRefs.current.resumeGrace = null;
    if (gateRefs.current.resumeGraceTimer) {
      clearTimeout(gateRefs.current.resumeGraceTimer);
      gateRefs.current.resumeGraceTimer = undefined;
    }
  }, []);

  const syncAutoReadGate = useCallback((): boolean => {
    const now = Date.now();
    const s = scrollStateRef.current;
    const g = gateRefs.current;
    const botId = s.activeBotId;
    const serverLatestSeq = botId ? (store.get().unread.rows[botId]?.latestSeq ?? 0) : 0;
    const transcriptLagging = isTranscriptBehindUnread(s.entries, serverLatestSeq, s.transcriptLoading);
    const graceActive = isResumeGraceActive(g.resumeGrace, now, { transcriptLagging });
    if (!graceActive && g.resumeGrace) {
      clearResumeGrace();
    }
    const allowed =
      s.unreadHydrated &&
      canAutoMarkRead({
        visible: g.visible,
        focused: g.focused,
        lastInteractionAt: g.lastInteractionAt,
        now,
        atBottom: s.following,
        initialized: s.initialPositioned,
        resumeGraceActive: graceActive,
        transcriptLagging,
      });
    setActiveBotAutoReadAllowed(allowed);
    return allowed;
  }, [clearResumeGrace, scrollStateRef]);

  const armIdleTimer = useCallback(() => {
    const g = gateRefs.current;
    if (g.idleTimer) {
      clearTimeout(g.idleTimer);
      g.idleTimer = undefined;
    }
    if (typeof window === 'undefined' || !g.visible) return;
    g.idleTimer = setTimeout(() => {
      g.idleTimer = undefined;
      g.idleActive = true;
      const wasAutoReadAllowed = isActiveBotAutoReadAllowed();
      setActiveBotAutoReadAllowed(false);
      const a = anchorRefs.current;
      if (a.awayAnchorSeq === null && a.unreadAnchorSeq === null) {
        const botId = scrollStateRef.current.activeBotId;
        const currentMark = botId ? store.get().unread.marks[botId] : undefined;
        a.awayAnchorSeq = resolveAwayAnchorSeq({
          currentMark,
          prevMaxUnreadSeq: a.lastMaxUnreadSeq,
          autoReadAllowed: wasAutoReadAllowed,
        });
      }
    }, USER_IDLE_TIMEOUT_MS);
  }, [anchorRefs, scrollStateRef]);

  const confirmReadIfAllowed = useCallback(
    (forceExplicit = false) => {
      const s = scrollStateRef.current;
      const g = gateRefs.current;
      const botId = s.activeBotId;
      if (!botId) return;
      const serverLatestSeq = store.get().unread.rows[botId]?.latestSeq ?? 0;
      const confirmableSeq = resolveConfirmableReadSeq(s.entries, serverLatestSeq);
      if (forceExplicit) {
        g.idleActive = false;
        g.lastInteractionAt = Date.now();
        armIdleTimer();
        if (confirmableSeq > 0) {
          const confirmed = markActiveBotRead(confirmableSeq);
          if (typeof confirmed === 'number') {
            anchorRefs.current.lastSelfConfirmedMark = Math.max(anchorRefs.current.lastSelfConfirmedMark, confirmed);
          }
        }
        syncAutoReadGate();
        return;
      }
      if (syncAutoReadGate() && confirmableSeq > 0) {
        const confirmed = markActiveBotRead(confirmableSeq);
        if (typeof confirmed === 'number') {
          anchorRefs.current.lastSelfConfirmedMark = Math.max(anchorRefs.current.lastSelfConfirmedMark, confirmed);
        }
      }
    },
    [anchorRefs, armIdleTimer, scrollStateRef, syncAutoReadGate],
  );
  confirmReadRef.current = confirmReadIfAllowed;

  const armResumeGrace = useCallback(
    (anchorSeq: number, allowAutoPosition: boolean) => {
      clearResumeGrace();
      const g = gateRefs.current;
      g.resumeGrace = {
        anchorSeq,
        until: Date.now() + RESUME_CATCHUP_GRACE_MS,
        allowAutoPosition,
      };
      setActiveBotAutoReadAllowed(false);
      if (typeof window === 'undefined') return;
      g.resumeGraceTimer = setTimeout(() => {
        g.resumeGraceTimer = undefined;
        const s = scrollStateRef.current;
        const botId = s.activeBotId;
        const serverLatestSeq = botId ? (store.get().unread.rows[botId]?.latestSeq ?? 0) : 0;
        if (isTranscriptBehindUnread(s.entries, serverLatestSeq, s.transcriptLoading)) {
          // 正文补拉尚未追上服务端最新未读序号：保留保护窗直到 entries 补拉落地（#467）。
          return;
        }
        g.resumeGrace = null;
        if (g.visible && s.following && s.initialPositioned) {
          confirmReadRef.current(false);
        }
      }, RESUME_CATCHUP_GRACE_MS);
    },
    [clearResumeGrace, confirmReadRef, scrollStateRef],
  );

  // 页面可见性、窗口焦点与真人交互活跃度监听（多端防乱核心）。
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const g = gateRefs.current;

    g.visible = document.visibilityState === 'visible';
    g.focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
    g.idleActive = false;
    g.lastInteractionAt = Date.now();
    armIdleTimer();

    const handleUserActivity = () => {
      const now = Date.now();
      const wasIdle = g.idleActive || isUserIdle(g.lastInteractionAt, now);
      g.idleActive = false;
      g.lastInteractionAt = now;
      armIdleTimer();

      if (!g.visible || !scrollStateRef.current.initialPositioned) return;
      const container = scrollContainerRef.current;
      const distance = container ? container.scrollHeight - container.scrollTop - container.clientHeight : 0;

      if (wasIdle) {
        if (distance >= followThreshold) {
          scrollStateRef.current.following = false;
          setShowScrollToBottom(true);
          setActiveBotAutoReadAllowed(false);
          return;
        }
        anchorRefs.current.awayAnchorSeq = null;
        if (scrollStateRef.current.following) {
          confirmReadRef.current(false);
        }
        return;
      }

      if (scrollStateRef.current.following && distance < followThreshold) {
        anchorRefs.current.awayAnchorSeq = null;
        if (g.focused && !isActiveBotAutoReadAllowed()) {
          confirmReadRef.current(false);
        }
      }
    };

    const onPointerMove = () => {
      const now = Date.now();
      if (now - g.lastPointerMoveAt < POINTER_MOVE_THROTTLE_MS) return;
      g.lastPointerMoveAt = now;
      handleUserActivity();
    };

    // 滚轮向上是明确的「我要看历史」意图：单次 |deltaY| 达到阈值才立即脱离跟底，不等 scroll 事件与流式贴底抢时序；
    // 轻拨（|deltaY| < followThreshold）交给随后的 scroll 事件按实际距离判定，避免把轻微上拨误判成翻历史。
    const onWheelIntent = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) < followThreshold) return;
      if (isWheelUpInsideContainer(event, scrollContainerRef.current)) detachAutoFollow();
    };

    const onFocus = () => {
      g.focused = true;
      handleUserActivity();
    };

    const onBlur = () => {
      g.focused = false;
      setActiveBotAutoReadAllowed(false);
    };

    const onVisibilityChange = () => {
      const state = scrollStateRef.current;
      const a = anchorRefs.current;
      if (document.visibilityState === 'hidden') {
        g.visible = false;
        g.wasFollowingWhenHidden = state.following;
        if (g.idleTimer) {
          clearTimeout(g.idleTimer);
          g.idleTimer = undefined;
        }
        const wasAutoReadAllowed = isActiveBotAutoReadAllowed();
        clearResumeGrace();
        setActiveBotAutoReadAllowed(false);
        if (a.unreadAnchorSeq === null && a.awayAnchorSeq === null) {
          const botId = state.activeBotId;
          const currentMark = botId ? store.get().unread.marks[botId] : undefined;
          a.awayAnchorSeq = resolveAwayAnchorSeq({
            currentMark,
            prevMaxUnreadSeq: a.lastMaxUnreadSeq,
            autoReadAllowed: wasAutoReadAllowed,
          });
        }
        return;
      }

      g.visible = true;
      g.focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
      g.idleActive = false;
      g.lastInteractionAt = Date.now();
      armIdleTimer();

      const botId = state.activeBotId;
      const currentMark = botId ? store.get().unread.marks[botId] : undefined;
      const awayAnchor = a.awayAnchorSeq;
      const effectiveAnchor =
        awayAnchor !== null
          ? Math.max(awayAnchor, currentMark ?? 0)
          : typeof currentMark === 'number'
            ? currentMark
            : null;
      a.awayAnchorSeq = null;

      const allowAutoPosition = g.wasFollowingWhenHidden;
      const maxSeq = a.lastMaxUnreadSeq;

      // 另一端已把全部未读看完：清掉后台期间挂出的过期红线，不重复打扰。
      if (typeof currentMark === 'number' && currentMark >= maxSeq && a.unreadAnchorSeq !== null) {
        setAnchor(null);
      }

      if (effectiveAnchor !== null) {
        // 无论是否已收到后台消息，先挂补拉保护窗：禁止 `/api/unread` 在 `catchUpTranscript` 到达前提前标已读。
        armResumeGrace(effectiveAnchor, allowAutoPosition);
      }

      if (effectiveAnchor !== null && maxSeq > effectiveAnchor) {
        if (!allowAutoPosition) {
          // 离开前用户正在上滑翻看历史：只补挂未读分割线，绝不抢滚动条回底部。
          if (a.unreadAnchorSeq === null) {
            setAnchor(effectiveAnchor);
          }
          return;
        }
        // 离开前在底部且后台 SSE 已送达新回复：立刻按分割线定位并结束补拉窗。
        clearResumeGrace();
        if (a.unreadAnchorSeq === effectiveAnchor) {
          positionToDividerOrBottom(true);
        } else {
          state.pendingAnchorPosition = true;
          setAnchor(effectiveAnchor);
        }
        return;
      }

      // 暂无落库新消息（可能在流式输出中或等待 `catchUpTranscript`）：超一屏则脱离跟底，绝不抢底。
      const container = scrollContainerRef.current;
      if (container) {
        const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
        if (distance >= followThreshold) {
          state.following = false;
          setShowScrollToBottom(true);
          setActiveBotAutoReadAllowed(false);
        }
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pointerdown', handleUserActivity, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('keydown', handleUserActivity);
    window.addEventListener('wheel', handleUserActivity, { passive: true });
    window.addEventListener('wheel', onWheelIntent, { passive: true });
    window.addEventListener('touchstart', handleUserActivity, { passive: true });

    return () => {
      if (g.idleTimer) {
        clearTimeout(g.idleTimer);
        g.idleTimer = undefined;
      }
      clearResumeGrace();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pointerdown', handleUserActivity);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('keydown', handleUserActivity);
      window.removeEventListener('wheel', handleUserActivity);
      window.removeEventListener('wheel', onWheelIntent);
      window.removeEventListener('touchstart', handleUserActivity);
      // fail-closed：聊天视图卸载后不允许其它后台路径误把当前 Bot 标为已读。
      setActiveBotAutoReadAllowed(false);
    };
  }, [
    anchorRefs,
    armIdleTimer,
    armResumeGrace,
    clearResumeGrace,
    confirmReadRef,
    detachAutoFollow,
    followThreshold,
    positionToDividerOrBottom,
    scrollContainerRef,
    scrollStateRef,
    setAnchor,
    setShowScrollToBottom,
  ]);

  const handleResumeGraceOnEntries = useCallback(
    (botId: string | null, entries: ThreadEntry[], entriesChanged: boolean, currentMaxUnreadSeq: number, transcriptLoading: boolean): boolean => {
      const grace = gateRefs.current.resumeGrace;
      if (!grace) return false;
      const serverLatestSeq = botId ? (store.get().unread.rows[botId]?.latestSeq ?? 0) : 0;
      const transcriptLagging = isTranscriptBehindUnread(entries, serverLatestSeq, transcriptLoading);
      if (!isResumeGraceActive(grace, Date.now(), { transcriptLagging })) {
        clearResumeGrace();
        return false;
      }
      if (!entriesChanged || currentMaxUnreadSeq <= grace.anchorSeq) return false;
      const currentMark = botId ? store.get().unread.marks[botId] : undefined;
      const effectiveAnchor = Math.max(grace.anchorSeq, currentMark ?? 0);
      const allowAutoPosition = grace.allowAutoPosition;
      clearResumeGrace();
      if (currentMaxUnreadSeq <= effectiveAnchor) return false;
      const s = scrollStateRef.current;
      const a = anchorRefs.current;
      s.following = false;
      setShowScrollToBottom(true);
      setActiveBotAutoReadAllowed(false);
      if (!allowAutoPosition) {
        if (a.unreadAnchorSeq === null) setAnchor(effectiveAnchor);
        return true;
      }
      if (a.unreadAnchorSeq === effectiveAnchor) {
        positionToDividerOrBottom(true);
      } else {
        s.pendingAnchorPosition = true;
        setAnchor(effectiveAnchor);
      }
      return true;
    },
    [anchorRefs, clearResumeGrace, positionToDividerOrBottom, scrollStateRef, setAnchor, setShowScrollToBottom],
  );

  const handleFreezeAutoScroll = useCallback(
    (botId: string | null, entriesChanged: boolean, prevMaxUnreadSeq: number, currentMaxUnreadSeq: number): boolean => {
      const g = gateRefs.current;
      if (!shouldFreezeAutoScroll({ visible: g.visible, lastInteractionAt: g.lastInteractionAt, now: Date.now() })) {
        return false;
      }
      const wasAutoReadAllowed = isActiveBotAutoReadAllowed();
      setActiveBotAutoReadAllowed(false);
      const a = anchorRefs.current;
      if (a.awayAnchorSeq === null) {
        const currentMark = botId ? store.get().unread.marks[botId] : undefined;
        a.awayAnchorSeq = resolveAwayAnchorSeq({ currentMark, prevMaxUnreadSeq, autoReadAllowed: wasAutoReadAllowed });
      }
      if (entriesChanged && currentMaxUnreadSeq > a.awayAnchorSeq && a.unreadAnchorSeq === null) {
        setAnchor(a.awayAnchorSeq);
      }
      const container = scrollContainerRef.current;
      if (container && container.scrollHeight - container.scrollTop - container.clientHeight >= followThreshold) {
        scrollStateRef.current.following = false;
        setShowScrollToBottom(true);
      }
      return true;
    },
    [anchorRefs, followThreshold, scrollContainerRef, scrollStateRef, setAnchor, setShowScrollToBottom],
  );

  return {
    gateRefs,
    clearResumeGrace,
    syncAutoReadGate,
    armIdleTimer,
    confirmReadIfAllowed,
    armResumeGrace,
    handleResumeGraceOnEntries,
    handleFreezeAutoScroll,
  };
}
