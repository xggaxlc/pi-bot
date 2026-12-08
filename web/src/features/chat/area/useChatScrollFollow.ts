import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  RESUME_CATCHUP_GRACE_MS,
  USER_IDLE_TIMEOUT_MS,
  type ResumeGraceWindow,
  canAutoMarkRead,
  computeUnreadScrollPlan,
  countUnreadEntries,
  isResumeGraceActive,
  isStaleBotSwitchFrame,
  isTranscriptBehindUnread,
  isUserIdle,
  maxUnreadEntrySeq,
  resolveAwayAnchorSeq,
  resolveConfirmableReadSeq,
  resolveRemoteReadDividerAnchor,
  shouldFreezeAutoScroll,
} from '../../../lib/unreadAnchor';
import {
  isActiveBotAutoReadAllowed,
  markActiveBotRead,
  setActiveBotAutoReadAllowed,
  store,
} from '../../../store/state';
import { subscribeStreamContentChanged } from '../../../lib/streamStick';
import type { ThreadEntry } from '../../../types';

export const FOLLOW_THRESHOLD = 60;

const POINTER_MOVE_THROTTLE_MS = 2_000;
/** 程序化停靠到未读分割线后的极短防误判窗口（防高 DPI 亚像素误差让异步 scroll 误触发看底已读）。 */
const PROGRAMMATIC_ANCHOR_LOCK_MS = 120;

/**
 * 聊天时间线滚动跟随、页内未读锚点与多端活跃度门控状态机。
 *
 * - 永远使用瞬时定位（`behavior: 'auto'`），禁用动画滚动；
 * - 退后台（`visibilityState === 'hidden'`）或挂机闲置（30s 无交互）期间冻结自动贴底与已读水线；
 * - 切入有未读的 Bot 或后台回来有新未读时，停在「以下为未读消息」分割线顶部（超一屏）或一屏内自动看完；
 * - 仅在「页面可见 + 窗口聚焦 + 非挂机 + 视口在底 + 完成初始定位 + 不在唤醒补拉保护窗 + 正文已追上服务端未读」时自动推进共享已读水线。
 *
 * **不吃 `liveState`**（T4）：以前整份 `liveState` 是入参、`partial` / `tools` 还在贴底 effect 的依赖里，
 * 于是每个流式 token 都把调用方 `ChatArea` 拉进重渲染才换得到一次贴底。现在贴底由两条命令式信号驱动
 * （`lib/streamStick.ts` 的「内容已提交」+ `ResizeObserver`，见 `stickToBottomIfFollowing`），
 * 跟手与否和父组件重不重画彻底解耦。
 */
export function useChatScrollFollow(params: {
  entries: ThreadEntry[];
  activeBotId: string | null | undefined;
  conversationId?: string | null;
  markdownReady: boolean;
  transcriptLoading?: boolean;
  unreadHydrated?: boolean;
  activeReadMark?: number;
  activeBotUnreadCount?: number;
}) {
  const {
    entries,
    activeBotId,
    conversationId = null,
    markdownReady,
    transcriptLoading = false,
    unreadHydrated = false,
    activeReadMark,
    activeBotUnreadCount = 0,
  } = params;

  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [unreadAnchorSeq, setUnreadAnchorSeq] = useState<number | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const lastBotIdRef = useRef<string | null | undefined>(undefined);
  const lastConversationIdRef = useRef<string | null | undefined>(undefined);
  const lastEntriesRef = useRef<ThreadEntry[] | null>(null);
  const lastMaxUnreadSeqRef = useRef(0);
  const lastUnreadHydratedRef = useRef(unreadHydrated);
  const followingRef = useRef(true);
  const lastDistanceRef = useRef(Number.POSITIVE_INFINITY);
  /** 上一次程序化贴底后的 `scrollTop`：内容增长只抬高 `scrollHeight`，用户上滚会把它变小。 */
  const lastPinnedTopRef = useRef<number | undefined>(undefined);
  const lastMarkdownReadyRef = useRef(markdownReady);

  const initialPositionedRef = useRef(false);
  const awaitingSwitchLoadRef = useRef(false);
  const pendingAnchorPositionRef = useRef(false);
  const userInteractedInBotRef = useRef(false);
  const wasFollowingWhenHiddenRef = useRef(true);
  const idleActiveRef = useRef(false);
  const programmaticAnchorLockUntilRef = useRef(0);
  const lastSelfConfirmedMarkRef = useRef(0);

  const unreadAnchorSeqRef = useRef<number | null>(null);
  const awayAnchorSeqRef = useRef<number | null>(null);
  const scrollUpAnchorSeqRef = useRef<number | null>(null);
  const resumeGraceRef = useRef<ResumeGraceWindow | null>(null);

  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const activeBotIdRef = useRef<string | null>(activeBotId ?? null);
  activeBotIdRef.current = activeBotId ?? null;
  const unreadHydratedRef = useRef(unreadHydrated);
  unreadHydratedRef.current = unreadHydrated;
  const transcriptLoadingRef = useRef(transcriptLoading);
  transcriptLoadingRef.current = transcriptLoading;

  const visibleRef = useRef(typeof document === 'undefined' ? true : document.visibilityState === 'visible');
  const focusedRef = useRef(
    typeof document === 'undefined'
      ? true
      : typeof document.hasFocus === 'function'
        ? document.hasFocus()
        : true,
  );
  const lastInteractionAtRef = useRef(Date.now());
  const lastPointerMoveAtRef = useRef(0);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resumeGraceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const setAnchor = useCallback((next: number | null) => {
    unreadAnchorSeqRef.current = next;
    setUnreadAnchorSeq((prev) => (prev === next ? prev : next));
  }, []);

  const clearResumeGrace = useCallback(() => {
    resumeGraceRef.current = null;
    if (resumeGraceTimerRef.current) {
      clearTimeout(resumeGraceTimerRef.current);
      resumeGraceTimerRef.current = undefined;
    }
  }, []);

  const syncAutoReadGate = useCallback((): boolean => {
    const now = Date.now();
    const botId = activeBotIdRef.current;
    const serverLatestSeq = botId ? (store.get().unread.rows[botId]?.latestSeq ?? 0) : 0;
    const transcriptLagging = isTranscriptBehindUnread(
      entriesRef.current,
      serverLatestSeq,
      transcriptLoadingRef.current,
    );
    const graceActive = isResumeGraceActive(resumeGraceRef.current, now, { transcriptLagging });
    if (!graceActive && resumeGraceRef.current) {
      clearResumeGrace();
    }
    const allowed =
      unreadHydratedRef.current &&
      canAutoMarkRead({
        visible: visibleRef.current,
        focused: focusedRef.current,
        lastInteractionAt: lastInteractionAtRef.current,
        now,
        atBottom: followingRef.current,
        initialized: initialPositionedRef.current,
        resumeGraceActive: graceActive,
        transcriptLagging,
      });
    setActiveBotAutoReadAllowed(allowed);
    return allowed;
  }, [clearResumeGrace]);

  const armIdleTimer = useCallback(() => {
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = undefined;
    }
    if (typeof window === 'undefined' || !visibleRef.current) return;
    idleTimerRef.current = setTimeout(() => {
      idleTimerRef.current = undefined;
      idleActiveRef.current = true;
      const wasAutoReadAllowed = isActiveBotAutoReadAllowed();
      setActiveBotAutoReadAllowed(false);
      if (awayAnchorSeqRef.current === null && unreadAnchorSeqRef.current === null) {
        const botId = activeBotIdRef.current;
        const currentMark = botId ? store.get().unread.marks[botId] : undefined;
        awayAnchorSeqRef.current = resolveAwayAnchorSeq({
          currentMark,
          prevMaxUnreadSeq: lastMaxUnreadSeqRef.current,
          autoReadAllowed: wasAutoReadAllowed,
        });
      }
    }, USER_IDLE_TIMEOUT_MS);
  }, []);

  const confirmReadIfAllowed = useCallback(
    (forceExplicit = false) => {
      const botId = activeBotIdRef.current;
      if (!botId) return;
      const serverLatestSeq = store.get().unread.rows[botId]?.latestSeq ?? 0;
      const confirmableSeq = resolveConfirmableReadSeq(entriesRef.current, serverLatestSeq);
      if (forceExplicit) {
        idleActiveRef.current = false;
        lastInteractionAtRef.current = Date.now();
        armIdleTimer();
        if (confirmableSeq > 0) {
          const confirmed = markActiveBotRead(confirmableSeq);
          if (typeof confirmed === 'number') {
            lastSelfConfirmedMarkRef.current = Math.max(lastSelfConfirmedMarkRef.current, confirmed);
          }
        }
        syncAutoReadGate();
        return;
      }
      if (syncAutoReadGate() && confirmableSeq > 0) {
        const confirmed = markActiveBotRead(confirmableSeq);
        if (typeof confirmed === 'number') {
          lastSelfConfirmedMarkRef.current = Math.max(lastSelfConfirmedMarkRef.current, confirmed);
        }
      }
    },
    [armIdleTimer, syncAutoReadGate],
  );

  const armResumeGrace = useCallback(
    (anchorSeq: number, allowAutoPosition: boolean) => {
      clearResumeGrace();
      resumeGraceRef.current = {
        anchorSeq,
        until: Date.now() + RESUME_CATCHUP_GRACE_MS,
        allowAutoPosition,
      };
      setActiveBotAutoReadAllowed(false);
      if (typeof window === 'undefined') return;
      resumeGraceTimerRef.current = setTimeout(() => {
        resumeGraceTimerRef.current = undefined;
        const botId = activeBotIdRef.current;
        const serverLatestSeq = botId ? (store.get().unread.rows[botId]?.latestSeq ?? 0) : 0;
        if (isTranscriptBehindUnread(entriesRef.current, serverLatestSeq, transcriptLoadingRef.current)) {
          // 正文补拉尚未追上服务端最新未读序号：保留保护窗直到 entries 补拉落地（#467）。
          return;
        }
        resumeGraceRef.current = null;
        if (visibleRef.current && followingRef.current && initialPositionedRef.current) {
          confirmReadIfAllowed(false);
        }
      }, RESUME_CATCHUP_GRACE_MS);
    },
    [clearResumeGrace, confirmReadIfAllowed],
  );

  const scrollToBottom = useCallback(() => {
    followingRef.current = true;
    setShowScrollToBottom(false);
    const container = scrollContainerRef.current;
    if (!container) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
      return;
    }
    container.scrollTo({ top: container.scrollHeight, behavior: 'auto' });
    lastDistanceRef.current = 0;
    lastPinnedTopRef.current = container.scrollTop;
  }, []);

  const positionToDividerOrBottom = useCallback(
    (shouldConfirmRead: boolean): boolean => {
      const container = scrollContainerRef.current;
      if (!container) return false;
      const divider = container.querySelector<HTMLElement>('[data-unread-divider="true"]');
      if (!divider) return false;
      const containerRect = container.getBoundingClientRect();
      const dividerRect = divider.getBoundingClientRect();
      const dividerOffsetTop = dividerRect.top - containerRect.top + container.scrollTop;
      const plan = computeUnreadScrollPlan({
        dividerOffsetTop,
        scrollHeight: container.scrollHeight,
        clientHeight: container.clientHeight,
        followThreshold: FOLLOW_THRESHOLD,
      });
      if (plan.mode === 'anchor') {
        followingRef.current = false;
        setShowScrollToBottom(true);
        setActiveBotAutoReadAllowed(false);
        programmaticAnchorLockUntilRef.current = Date.now() + PROGRAMMATIC_ANCHOR_LOCK_MS;
        container.scrollTo({ top: plan.targetTop, behavior: 'auto' });
        lastDistanceRef.current = container.scrollHeight - container.scrollTop - container.clientHeight;
        return true;
      }
      // 一屏内即可完整看完未读：自然贴底（保留分割线不卸载，避免高度跳动）并按门控确认已读。
      scrollToBottom();
      if (shouldConfirmRead) {
        confirmReadIfAllowed(false);
      }
      return true;
    },
    [confirmReadIfAllowed, scrollToBottom],
  );

  const handleScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
    const prevDistance = lastDistanceRef.current;
    lastDistanceRef.current = distance;

    if (Date.now() < programmaticAnchorLockUntilRef.current) {
      return;
    }

    // 用户开始手动滚动阅读：禁止后续唤醒补拉窗口突然把视口拉回分割线顶部。
    if (resumeGraceRef.current && Math.abs(distance - prevDistance) > 2) {
      resumeGraceRef.current = { ...resumeGraceRef.current, allowAutoPosition: false };
    }

    if (distance < FOLLOW_THRESHOLD) {
      if (distance > prevDistance) {
        // 本次滚动是远离底部：哪怕还没超过阈值，也先脱离；否则流式贴底会在下一个 token 把这点位移吃掉。
        userInteractedInBotRef.current = true;
        followingRef.current = false;
        setShowScrollToBottom(true);
        setActiveBotAutoReadAllowed(false);
        if (scrollUpAnchorSeqRef.current === null && unreadAnchorSeqRef.current === null) {
          scrollUpAnchorSeqRef.current = lastMaxUnreadSeqRef.current;
        }
        return;
      }
      const wasFollowing = followingRef.current;
      followingRef.current = true;
      setShowScrollToBottom(false);
      scrollUpAnchorSeqRef.current = null;
      awayAnchorSeqRef.current = null;
      if (!wasFollowing) {
        clearResumeGrace();
      }
      if (visibleRef.current && initialPositionedRef.current) {
        // 只有从脱离态主动滚回底部才视为显式交互确认；原本就贴底的程序化滚动仍受门控约束。
        confirmReadIfAllowed(!wasFollowing);
      }
      return;
    }
    if (distance > prevDistance) {
      userInteractedInBotRef.current = true;
      followingRef.current = false;
      setShowScrollToBottom(true);
      setActiveBotAutoReadAllowed(false);
      if (scrollUpAnchorSeqRef.current === null && unreadAnchorSeqRef.current === null) {
        scrollUpAnchorSeqRef.current = lastMaxUnreadSeqRef.current;
      }
    }
  }, [clearResumeGrace, confirmReadIfAllowed]);

  const handleScrollToBottomClick = useCallback(() => {
    userInteractedInBotRef.current = true;
    scrollUpAnchorSeqRef.current = null;
    awayAnchorSeqRef.current = null;
    clearResumeGrace();
    scrollToBottom();
    confirmReadIfAllowed(true);
  }, [clearResumeGrace, confirmReadIfAllowed, scrollToBottom]);

  const snapToBottomForSend = useCallback(() => {
    userInteractedInBotRef.current = true;
    scrollUpAnchorSeqRef.current = null;
    awayAnchorSeqRef.current = null;
    clearResumeGrace();
    setAnchor(null);
    scrollToBottom();
    confirmReadIfAllowed(true);
  }, [clearResumeGrace, confirmReadIfAllowed, scrollToBottom, setAnchor]);

  const detachAutoFollow = useCallback(() => {
    userInteractedInBotRef.current = true;
    followingRef.current = false;
    setShowScrollToBottom(true);
    setActiveBotAutoReadAllowed(false);
    if (scrollUpAnchorSeqRef.current === null && unreadAnchorSeqRef.current === null) {
      scrollUpAnchorSeqRef.current = lastMaxUnreadSeqRef.current;
    }
  }, []);

  // 另一台设备通过 SSE `read` 推进已读水线时，清除或前移本端残留的未读分割线（不抢滚动条）。
  useEffect(() => {
    const nextAnchor = resolveRemoteReadDividerAnchor({
      currentAnchorSeq: unreadAnchorSeqRef.current,
      activeReadMark,
      lastSelfConfirmedMark: lastSelfConfirmedMarkRef.current,
      maxUnreadSeq: lastMaxUnreadSeqRef.current,
    });
    if (nextAnchor !== unreadAnchorSeqRef.current) {
      setAnchor(nextAnchor);
    }
  }, [activeReadMark, setAnchor]);

  // 页面可见性、窗口焦点与真人交互活跃度监听（多端防乱核心）。
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;

    visibleRef.current = document.visibilityState === 'visible';
    focusedRef.current = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
    idleActiveRef.current = false;
    lastInteractionAtRef.current = Date.now();
    armIdleTimer();

    const handleUserActivity = () => {
      const now = Date.now();
      const wasIdle = idleActiveRef.current || isUserIdle(lastInteractionAtRef.current, now);
      idleActiveRef.current = false;
      lastInteractionAtRef.current = now;
      armIdleTimer();

      if (!visibleRef.current || !initialPositionedRef.current) return;
      const container = scrollContainerRef.current;
      const distance = container ? container.scrollHeight - container.scrollTop - container.clientHeight : 0;

      if (wasIdle) {
        if (distance >= FOLLOW_THRESHOLD) {
          followingRef.current = false;
          setShowScrollToBottom(true);
          setActiveBotAutoReadAllowed(false);
          return;
        }
        awayAnchorSeqRef.current = null;
        if (followingRef.current) {
          confirmReadIfAllowed(false);
        }
        return;
      }

      if (followingRef.current && distance < FOLLOW_THRESHOLD) {
        awayAnchorSeqRef.current = null;
        if (focusedRef.current && !isActiveBotAutoReadAllowed()) {
          confirmReadIfAllowed(false);
        }
      }
    };

    const onPointerMove = () => {
      const now = Date.now();
      if (now - lastPointerMoveAtRef.current < POINTER_MOVE_THROTTLE_MS) return;
      lastPointerMoveAtRef.current = now;
      handleUserActivity();
    };

    // 滚轮向上是明确的「我要看历史」意图：立即脱离跟底，不等 scroll 事件与流式贴底抢时序。
    const onWheelIntent = (event: WheelEvent) => {
      if (event.deltaY >= 0) return;
      const container = scrollContainerRef.current;
      const target = event.target;
      if (!container || !(target instanceof Node) || !container.contains(target)) return;
      detachAutoFollow();
    };

    const onFocus = () => {
      focusedRef.current = true;
      handleUserActivity();
    };

    const onBlur = () => {
      focusedRef.current = false;
      setActiveBotAutoReadAllowed(false);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        visibleRef.current = false;
        wasFollowingWhenHiddenRef.current = followingRef.current;
        if (idleTimerRef.current) {
          clearTimeout(idleTimerRef.current);
          idleTimerRef.current = undefined;
        }
        const wasAutoReadAllowed = isActiveBotAutoReadAllowed();
        clearResumeGrace();
        setActiveBotAutoReadAllowed(false);
        if (unreadAnchorSeqRef.current === null && awayAnchorSeqRef.current === null) {
          const botId = activeBotIdRef.current;
          const currentMark = botId ? store.get().unread.marks[botId] : undefined;
          awayAnchorSeqRef.current = resolveAwayAnchorSeq({
            currentMark,
            prevMaxUnreadSeq: lastMaxUnreadSeqRef.current,
            autoReadAllowed: wasAutoReadAllowed,
          });
        }
        return;
      }

      visibleRef.current = true;
      focusedRef.current = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
      idleActiveRef.current = false;
      lastInteractionAtRef.current = Date.now();
      armIdleTimer();

      const botId = activeBotIdRef.current;
      const currentMark = botId ? store.get().unread.marks[botId] : undefined;
      const awayAnchor = awayAnchorSeqRef.current;
      const effectiveAnchor =
        awayAnchor !== null
          ? Math.max(awayAnchor, currentMark ?? 0)
          : typeof currentMark === 'number'
            ? currentMark
            : null;
      awayAnchorSeqRef.current = null;

      const allowAutoPosition = wasFollowingWhenHiddenRef.current;
      const maxSeq = lastMaxUnreadSeqRef.current;

      // 另一端已把全部未读看完：清掉后台期间挂出的过期红线，不重复打扰。
      if (typeof currentMark === 'number' && currentMark >= maxSeq && unreadAnchorSeqRef.current !== null) {
        setAnchor(null);
      }

      if (effectiveAnchor !== null) {
        // 无论是否已收到后台消息，先挂补拉保护窗：禁止 `/api/unread` 在 `catchUpTranscript` 到达前提前标已读。
        armResumeGrace(effectiveAnchor, allowAutoPosition);
      }

      if (effectiveAnchor !== null && maxSeq > effectiveAnchor) {
        if (!allowAutoPosition) {
          // 离开前用户正在上滑翻看历史：只补挂未读分割线，绝不抢滚动条回底部。
          if (unreadAnchorSeqRef.current === null) {
            setAnchor(effectiveAnchor);
          }
          return;
        }
        // 离开前在底部且后台 SSE 已送达新回复：立刻按分割线定位并结束补拉窗。
        clearResumeGrace();
        if (unreadAnchorSeqRef.current === effectiveAnchor) {
          positionToDividerOrBottom(true);
        } else {
          pendingAnchorPositionRef.current = true;
          setAnchor(effectiveAnchor);
        }
        return;
      }

      // 暂无落库新消息（可能在流式输出中或等待 `catchUpTranscript`）：超一屏则脱离跟底，绝不抢底。
      const container = scrollContainerRef.current;
      if (container) {
        const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
        if (distance >= FOLLOW_THRESHOLD) {
          followingRef.current = false;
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
      if (idleTimerRef.current) {
        clearTimeout(idleTimerRef.current);
        idleTimerRef.current = undefined;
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
  }, [armIdleTimer, armResumeGrace, clearResumeGrace, confirmReadIfAllowed, detachAutoFollow, positionToDividerOrBottom, setAnchor]);

  useEffect(() => {
    const botId = activeBotId ?? null;
    const firstMount = lastBotIdRef.current === undefined;
    const botChanged = lastBotIdRef.current !== botId;
    const prevConversationId = lastConversationIdRef.current;
    const entriesChanged = lastEntriesRef.current !== entries;
    const prevMaxUnreadSeq = lastMaxUnreadSeqRef.current;
    const currentMaxUnreadSeq = entriesChanged ? maxUnreadEntrySeq(entries) : prevMaxUnreadSeq;
    const unreadJustHydrated = unreadHydrated && !lastUnreadHydratedRef.current;

    lastBotIdRef.current = botId;
    lastConversationIdRef.current = conversationId;
    lastEntriesRef.current = entries;
    lastMaxUnreadSeqRef.current = currentMaxUnreadSeq;
    lastUnreadHydratedRef.current = unreadHydrated;

    // 库刚到 = 列表刚刚一次性挂载（之前一直是加载骨架）：按未读锚点或瞬时贴底，不等下一次 entries 变化。
    const markdownJustReady = markdownReady && !lastMarkdownReadyRef.current;
    lastMarkdownReadyRef.current = markdownReady;

    if (firstMount || botChanged) {
      setActiveBotAutoReadAllowed(false);
      initialPositionedRef.current = false;
      pendingAnchorPositionRef.current = false;
      awayAnchorSeqRef.current = null;
      scrollUpAnchorSeqRef.current = null;
      userInteractedInBotRef.current = false;
      wasFollowingWhenHiddenRef.current = true;
      lastSelfConfirmedMarkRef.current = 0;
      clearResumeGrace();
      followingRef.current = true;
      setShowScrollToBottom(false);

      const enteredMark = botId ? store.get().unread.marks[botId] : undefined;
      const nextAnchor = typeof enteredMark === 'number' && Number.isFinite(enteredMark) ? enteredMark : null;
      const anchorChanged = nextAnchor !== unreadAnchorSeqRef.current;
      setAnchor(nextAnchor);

      // 切 Bot 首帧子组件 effect 早于父组件 `loadConversation`：包含从空/报错 Bot（`conversationId === null`）切出的场景。
      const stalePrevBot = isStaleBotSwitchFrame({
        botChanged,
        botId,
        transcriptLoading,
        conversationId,
        prevConversationId,
        entriesChanged,
      });
      awaitingSwitchLoadRef.current = stalePrevBot;
      if (stalePrevBot || transcriptLoading || !markdownReady || anchorChanged) {
        return;
      }
    }

    if (transcriptLoading) {
      awaitingSwitchLoadRef.current = false;
      initialPositionedRef.current = false;
      setActiveBotAutoReadAllowed(false);
      return;
    }

    if (awaitingSwitchLoadRef.current) {
      if (conversationId === prevConversationId && !entriesChanged) {
        return;
      }
      awaitingSwitchLoadRef.current = false;
    }

    if ((botId && !conversationId) || !markdownReady) {
      return;
    }

    if (!initialPositionedRef.current) {
      // 冷启动在 `!markdownReady` 或 `transcriptLoading` 期间水合到的服务端水线，在这里补读一次避免丢锚。
      const latestMark = botId ? store.get().unread.marks[botId] : undefined;
      if (
        typeof latestMark === 'number' &&
        Number.isFinite(latestMark) &&
        latestMark !== unreadAnchorSeqRef.current &&
        currentMaxUnreadSeq > latestMark
      ) {
        setAnchor(latestMark);
        return;
      }
      initialPositionedRef.current = true;
      if (positionToDividerOrBottom(true)) {
        return;
      }
      setAnchor(null);
      scrollToBottom();
      confirmReadIfAllowed(false);
      return;
    }

    // 冷启动无本地缓存：首次 `/api/unread` 水合晚于首帧定位到达时，在此（主 effect 门卫之后）安全校准一次。
    if (unreadJustHydrated && botId) {
      const serverMark = store.get().unread.marks[botId];
      if (
        !userInteractedInBotRef.current &&
        typeof serverMark === 'number' &&
        Number.isFinite(serverMark) &&
        currentMaxUnreadSeq > serverMark
      ) {
        if (unreadAnchorSeqRef.current === serverMark) {
          positionToDividerOrBottom(true);
        } else {
          pendingAnchorPositionRef.current = true;
          setAnchor(serverMark);
        }
        return;
      }
      if (followingRef.current) {
        confirmReadIfAllowed(false);
      }
    }

    if (pendingAnchorPositionRef.current) {
      pendingAnchorPositionRef.current = false;
      if (positionToDividerOrBottom(true)) {
        return;
      }
    }

    const grace = resumeGraceRef.current;
    if (grace) {
      const serverLatestSeq = botId ? (store.get().unread.rows[botId]?.latestSeq ?? 0) : 0;
      const transcriptLagging = isTranscriptBehindUnread(entries, serverLatestSeq, transcriptLoading);
      if (!isResumeGraceActive(grace, Date.now(), { transcriptLagging })) {
        clearResumeGrace();
      } else if (entriesChanged && currentMaxUnreadSeq > grace.anchorSeq) {
        const currentMark = botId ? store.get().unread.marks[botId] : undefined;
        const effectiveAnchor = Math.max(grace.anchorSeq, currentMark ?? 0);
        const allowAutoPosition = grace.allowAutoPosition;
        clearResumeGrace();
        if (currentMaxUnreadSeq > effectiveAnchor) {
          followingRef.current = false;
          setShowScrollToBottom(true);
          setActiveBotAutoReadAllowed(false);
          if (!allowAutoPosition) {
            if (unreadAnchorSeqRef.current === null) {
              setAnchor(effectiveAnchor);
            }
            return;
          }
          if (unreadAnchorSeqRef.current === effectiveAnchor) {
            positionToDividerOrBottom(true);
          } else {
            pendingAnchorPositionRef.current = true;
            setAnchor(effectiveAnchor);
          }
          return;
        }
      }
    }

    if (
      shouldFreezeAutoScroll({
        visible: visibleRef.current,
        lastInteractionAt: lastInteractionAtRef.current,
        now: Date.now(),
      })
    ) {
      const wasAutoReadAllowed = isActiveBotAutoReadAllowed();
      setActiveBotAutoReadAllowed(false);
      if (awayAnchorSeqRef.current === null) {
        const currentMark = botId ? store.get().unread.marks[botId] : undefined;
        awayAnchorSeqRef.current = resolveAwayAnchorSeq({
          currentMark,
          prevMaxUnreadSeq,
          autoReadAllowed: wasAutoReadAllowed,
        });
      }
      if (entriesChanged && currentMaxUnreadSeq > awayAnchorSeqRef.current && unreadAnchorSeqRef.current === null) {
        setAnchor(awayAnchorSeqRef.current);
      }
      const container = scrollContainerRef.current;
      if (container) {
        const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
        if (distance >= FOLLOW_THRESHOLD) {
          followingRef.current = false;
          setShowScrollToBottom(true);
        }
      }
      return;
    }

    if (!followingRef.current) {
      setActiveBotAutoReadAllowed(false);
      if (entriesChanged && currentMaxUnreadSeq > prevMaxUnreadSeq && unreadAnchorSeqRef.current === null) {
        const currentMark = botId ? store.get().unread.marks[botId] : undefined;
        const anchorBase = scrollUpAnchorSeqRef.current ?? currentMark ?? prevMaxUnreadSeq;
        if (currentMaxUnreadSeq > anchorBase) {
          setAnchor(anchorBase);
        }
      }
      return;
    }

    if (markdownJustReady || followingRef.current) {
      scrollToBottom();
      // 流式 token 期间避免每次 partial 都重扫 entries 与分配整张 unread 表（token 帧现在连这个 effect 都进不来，
      // 见文件头；这条判断留在这里是因为 `entries` / 库就绪 / 门控仍会在同一轮里一起变）。
      if (entriesChanged || markdownJustReady || !isActiveBotAutoReadAllowed()) {
        confirmReadIfAllowed(false);
      }
    }
  }, [entries, scrollToBottom, positionToDividerOrBottom, confirmReadIfAllowed, clearResumeGrace, setAnchor, transcriptLoading, conversationId, unreadHydrated, unreadAnchorSeq, activeBotId, markdownReady]);

  /**
   * 跟手贴底（T4）：**命令式**驱动，不靠父组件重渲染。
   *
   * 只有「跟底态 + 不在冻结窗口」才动滚动条 —— 用户手动上翻（`followingRef === false`）后绝不把人拉回底部；
   * 回到底部（`handleScroll` 里 `distance < FOLLOW_THRESHOLD`）后跟随自然恢复，不需要额外状态。
   */
  const stickToBottomIfFollowing = useCallback(() => {
    if (!followingRef.current) return;
    if (
      shouldFreezeAutoScroll({
        visible: visibleRef.current,
        lastInteractionAt: lastInteractionAtRef.current,
        now: Date.now(),
      })
    ) {
      return;
    }
    const container = scrollContainerRef.current;
    const pinnedTop = lastPinnedTopRef.current;
    if (container && pinnedTop !== undefined) {
      const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
      // 流式内容增长只抬高 `scrollHeight`，不动 `scrollTop`；`scrollTop` 比上次贴底位置小，只可能是用户上滚。
      // 此时必须立刻放弃跟随，否则每个 token 的贴底都会把人拉回底部，滚轮看起来完全失效。
      if (distance > FOLLOW_THRESHOLD && container.scrollTop < pinnedTop - 2) {
        followingRef.current = false;
        lastDistanceRef.current = distance;
        setShowScrollToBottom(true);
        setActiveBotAutoReadAllowed(false);
        if (scrollUpAnchorSeqRef.current === null && unreadAnchorSeqRef.current === null) {
          scrollUpAnchorSeqRef.current = lastMaxUnreadSeqRef.current;
        }
        return;
      }
    }
    scrollToBottom();
  }, [scrollToBottom]);

  /**
   * 流式内容长高的两条信号（都不会把 `ChatArea` 拉进渲染）：
   *
   * 1. {@link subscribeStreamContentChanged}：`LiveStreamBubble` 在 `useLayoutEffect` 里发的 ——
   *    **本帧绘制之前**，所以滚动条在用户看到那一帧时就已经到底了，没有「先露一截再跳」。
   * 2. `ResizeObserver`：与上面互补的兜底。视口变（键盘弹出、输入框换行压小消息区）、以及
   *    markdown 解析 / 图片解码这类**提交之后**才发生的异步高度变化，只有它能收到。
   */
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const unsubscribe = subscribeStreamContentChanged(() => stickToBottomIfFollowing());
    let lastScroll = scrollContainerRef.current?.scrollHeight ?? -1;
    let lastClient = scrollContainerRef.current?.clientHeight ?? -1;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const container = scrollContainerRef.current;
      if (!container) return;
      if (container.scrollHeight === lastScroll && container.clientHeight === lastClient) return;
      lastScroll = container.scrollHeight;
      lastClient = container.clientHeight;
      stickToBottomIfFollowing();
    };
    const schedule = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(measure);
    };
    // 观察目标（内容容器）会在加载态 / 错误态 / 聊天态之间换对象：换过就跟着换，别让后面所有高度变化都漏掉。
    let observed: Element | null = null;
    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            const content = scrollContainerRef.current?.firstElementChild;
            if (content && content !== observed) {
              if (observed) observer?.unobserve(observed);
              observed = content;
              observer?.observe(content);
            }
            schedule();
          });
    const container = scrollContainerRef.current;
    if (observer && container) {
      observer.observe(container);
      observed = container.firstElementChild;
      if (observed) observer.observe(observed);
    }
    return () => {
      unsubscribe();
      observer?.disconnect();
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [stickToBottomIfFollowing]);

  const unreadCount = useMemo(
    () => countUnreadEntries(entries, activeReadMark, activeBotUnreadCount),
    [entries, activeReadMark, activeBotUnreadCount],
  );

  return {
    messagesEndRef,
    scrollContainerRef,
    showScrollToBottom,
    unreadCount,
    unreadAnchorSeq,
    handleScroll,
    handleScrollToBottomClick,
    snapToBottomForSend,
    detachAutoFollow,
  };
}
