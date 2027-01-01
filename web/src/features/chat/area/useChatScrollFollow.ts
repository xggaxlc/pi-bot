import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import {
  computeUnreadScrollPlan,
  isStaleBotSwitchFrame,
  maxUnreadEntrySeq,
} from '../../../lib/unreadAnchor';
import { isActiveBotAutoReadAllowed, setActiveBotAutoReadAllowed, store } from '../../../store/state';
import { subscribeStreamContentChanged } from '../../../lib/streamStick';
import type { ThreadEntry } from '../../../types';
import {
  SCROLL_UP_EPSILON_PX,
  useStickToBottomIfFollowing,
  watchStickOnResize,
} from './useChatScrollFollowIntent';
import { useActivityVisibilityGate } from './useActivityVisibilityGate';
import { useUnreadDividerAnchor } from './useUnreadDividerAnchor';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export const FOLLOW_THRESHOLD = 60;

/** 程序化停靠到未读分割线后的极短防误判窗口（防高 DPI 亚像素误差让异步 scroll 误触发看底已读）。 */
const PROGRAMMATIC_ANCHOR_LOCK_MS = 120;

interface ScrollFollowState {
  lastBotId: string | null | undefined;
  lastConversationId: string | null | undefined;
  lastEntries: ThreadEntry[] | null;
  lastUnreadHydrated: boolean;
  following: boolean;
  lastDistance: number;
  /** 上一次程序化贴底后的 `scrollTop`：内容增长只抬高 `scrollHeight`，用户上滚会把它变小。 */
  lastPinnedTop: number | undefined;
  lastMarkdownReady: boolean;
  initialPositioned: boolean;
  awaitingSwitchLoad: boolean;
  pendingAnchorPosition: boolean;
  userInteractedInBot: boolean;
  programmaticAnchorLockUntil: number;
  entries: ThreadEntry[];
  activeBotId: string | null;
  unreadHydrated: boolean;
  transcriptLoading: boolean;
}

function fieldRef<T extends object, K extends keyof T>(
  box: MutableRefObject<T>,
  key: K,
): MutableRefObject<T[K]> {
  return {
    get current() {
      return box.current[key];
    },
    set current(value: T[K]) {
      box.current[key] = value;
    },
  };
}

/**
 * 聊天时间线滚动跟随、页内未读锚点与多端活跃度门控状态机。
 *
 * - 永远使用瞬时定位（`behavior: 'auto'`），禁用动画滚动；
 * - 退后台（`visibilityState === 'hidden'`）或挂机闲置（30s 无交互）期间冻结自动贴底与已读水线；
 * - 切入有未读的 Bot 或后台回来有新未读时，停在「以下为未读消息」分割线顶部（超一屏）或一屏内自动看完；
 * - 仅在「页面可见 + 窗口聚焦 + 非挂机 + 视口在底 + 完成初始定位 + 不在唤醒补拉保护窗 + 正文已追上服务端未读」时自动推进共享已读水线。
 *
 * **不吃 `liveState`**（T4）：贴底由命令式信号（`lib/streamStick.ts` + `ResizeObserver`）驱动，与父组件重画彻底解耦。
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
    entries, activeBotId, conversationId = null, markdownReady,
    transcriptLoading = false, unreadHydrated = false, activeReadMark, activeBotUnreadCount = 0,
  } = params;

  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const confirmReadRef = useRef<(forceExplicit?: boolean) => void>(() => {});
  const scrollRefs = useRef<ScrollFollowState>({
    lastBotId: undefined, lastConversationId: undefined, lastEntries: null, lastUnreadHydrated: unreadHydrated,
    following: true, lastDistance: Number.POSITIVE_INFINITY, lastPinnedTop: undefined, lastMarkdownReady: markdownReady,
    initialPositioned: false, awaitingSwitchLoad: false, pendingAnchorPosition: false, userInteractedInBot: false,
    programmaticAnchorLockUntil: 0, entries, activeBotId: activeBotId ?? null, unreadHydrated, transcriptLoading,
  });

  scrollRefs.current.entries = entries;
  scrollRefs.current.activeBotId = activeBotId ?? null;
  scrollRefs.current.unreadHydrated = unreadHydrated;
  scrollRefs.current.transcriptLoading = transcriptLoading;

  const anchor = useUnreadDividerAnchor({ entries, activeReadMark, activeBotUnreadCount });
  const { unreadAnchorSeq, anchorRefs, setAnchor, clearLocalAnchors, captureScrollUpAnchor, resetForBotSwitch, unreadCount, hasPendingUnreadDelta } = anchor;

  const scrollToBottom = useCallback(() => {
    scrollRefs.current.following = true;
    setShowScrollToBottom(false);
    const container = scrollContainerRef.current;
    if (!container) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
      return;
    }
    container.scrollTo({ top: container.scrollHeight, behavior: 'auto' });
    scrollRefs.current.lastDistance = 0;
    scrollRefs.current.lastPinnedTop = container.scrollTop;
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
        scrollRefs.current.following = false;
        setShowScrollToBottom(true);
        setActiveBotAutoReadAllowed(false);
        scrollRefs.current.lastPinnedTop = undefined;
        scrollRefs.current.programmaticAnchorLockUntil = Date.now() + PROGRAMMATIC_ANCHOR_LOCK_MS;
        container.scrollTo({ top: plan.targetTop, behavior: 'auto' });
        scrollRefs.current.lastDistance = container.scrollHeight - container.scrollTop - container.clientHeight;
        return true;
      }
      // 一屏内即可完整看完未读：自然贴底（保留分割线不卸载，避免高度跳动）并按门控确认已读。
      scrollToBottom();
      if (shouldConfirmRead) {
        confirmReadRef.current(false);
      }
      return true;
    },
    [scrollToBottom],
  );

  const detachAutoFollow = useCallback(() => {
    scrollRefs.current.userInteractedInBot = true;
    scrollRefs.current.following = false;
    setShowScrollToBottom(true);
    setActiveBotAutoReadAllowed(false);
    captureScrollUpAnchor();
  }, [captureScrollUpAnchor]);

  const gate = useActivityVisibilityGate({
    followThreshold: FOLLOW_THRESHOLD,
    scrollContainerRef,
    scrollStateRef: scrollRefs,
    anchorRefs,
    setAnchor,
    setShowScrollToBottom,
    detachAutoFollow,
    positionToDividerOrBottom,
    confirmReadRef,
  });
  const { gateRefs, clearResumeGrace, confirmReadIfAllowed, handleResumeGraceOnEntries, handleFreezeAutoScroll } = gate;

  const handleScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    const s = scrollRefs.current;
    if (!container) return;
    if (!s.initialPositioned || s.awaitingSwitchLoad || s.transcriptLoading) return;
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
    const prevDistance = s.lastDistance;
    s.lastDistance = distance;

    if (Date.now() < s.programmaticAnchorLockUntil) {
      return;
    }

    // 用户开始手动滚动阅读：禁止后续唤醒补拉窗口突然把视口拉回分割线顶部。
    if (gateRefs.current.resumeGrace && Math.abs(distance - prevDistance) > 2) {
      gateRefs.current.resumeGrace = { ...gateRefs.current.resumeGrace, allowAutoPosition: false };
    }

    if (distance < FOLLOW_THRESHOLD) {
      // 仍在阈值内：保持跟随、不显示回到底部。轻拨滚轮留下的位移交给这里按实际距离判定。
      const wasFollowing = s.following;
      s.following = true;
      setShowScrollToBottom(false);
      clearLocalAnchors();
      if (!wasFollowing || s.lastPinnedTop === undefined || container.scrollTop > s.lastPinnedTop) {
        s.lastPinnedTop = container.scrollTop;
      }
      if (!wasFollowing) {
        clearResumeGrace();
      }
      if (gateRefs.current.visible && s.initialPositioned) {
        // 只有从脱离态主动滚回底部才视为显式交互确认；原本就贴底的程序化滚动仍受门控约束。
        confirmReadIfAllowed(!wasFollowing);
      }
      return;
    }
    if (distance > prevDistance) {
      const pinnedTop = s.lastPinnedTop;
      if (s.following && pinnedTop !== undefined && container.scrollTop >= pinnedTop - SCROLL_UP_EPSILON_PX) {
        return;
      }
      // 已离开阈值且仍在继续远离底部：此时才脱离跟随并显示回到底部。
      s.userInteractedInBot = true;
      s.following = false;
      setShowScrollToBottom(true);
      setActiveBotAutoReadAllowed(false);
      captureScrollUpAnchor();
    }
  }, [captureScrollUpAnchor, clearLocalAnchors, clearResumeGrace, confirmReadIfAllowed, gateRefs]);

  const handleScrollToBottomClick = useCallback(() => {
    scrollRefs.current.userInteractedInBot = true;
    clearLocalAnchors();
    clearResumeGrace();
    scrollToBottom();
    confirmReadIfAllowed(true);
  }, [clearLocalAnchors, clearResumeGrace, confirmReadIfAllowed, scrollToBottom]);

  const snapToBottomForSend = useCallback(() => {
    scrollRefs.current.userInteractedInBot = true;
    clearLocalAnchors();
    clearResumeGrace();
    setAnchor(null);
    scrollToBottom();
    confirmReadIfAllowed(true);
  }, [clearLocalAnchors, clearResumeGrace, confirmReadIfAllowed, scrollToBottom, setAnchor]);

  useIsomorphicLayoutEffect(() => {
    const s = scrollRefs.current;
    const a = anchorRefs.current;
    const g = gateRefs.current;
    const botId = activeBotId ?? null;
    const firstMount = s.lastBotId === undefined;
    const botChanged = s.lastBotId !== botId;
    const prevConversationId = s.lastConversationId;
    const entriesChanged = s.lastEntries !== entries;
    const prevMaxUnreadSeq = a.lastMaxUnreadSeq;
    const currentMaxUnreadSeq = entriesChanged ? maxUnreadEntrySeq(entries) : prevMaxUnreadSeq;
    const unreadJustHydrated = unreadHydrated && !s.lastUnreadHydrated;

    s.lastBotId = botId;
    s.lastConversationId = conversationId;
    s.lastEntries = entries;
    a.lastMaxUnreadSeq = currentMaxUnreadSeq;
    s.lastUnreadHydrated = unreadHydrated;

    // 库刚到 = 列表刚刚一次性挂载（之前一直是加载骨架）：按未读锚点或瞬时贴底，不等下一次 entries 变化。
    const markdownJustReady = markdownReady && !s.lastMarkdownReady;
    s.lastMarkdownReady = markdownReady;

    if (firstMount || botChanged) {
      setActiveBotAutoReadAllowed(false);
      s.initialPositioned = false;
      s.pendingAnchorPosition = false;
      s.userInteractedInBot = false;
      g.wasFollowingWhenHidden = true;
      s.lastPinnedTop = undefined;
      s.lastDistance = Number.POSITIVE_INFINITY;
      clearResumeGrace();
      s.following = true;
      setShowScrollToBottom(false);

      const enteredMark = botId ? store.get().unread.marks[botId] : undefined;
      const nextAnchor = typeof enteredMark === 'number' && Number.isFinite(enteredMark) ? enteredMark : null;
      const anchorChanged = resetForBotSwitch(nextAnchor);

      // 切 Bot 首帧子组件 effect 早于父组件 `loadConversation`：包含从空/报错 Bot（`conversationId === null`）切出的场景。
      const stalePrevBot = isStaleBotSwitchFrame({
        botChanged,
        botId,
        transcriptLoading,
        conversationId,
        prevConversationId,
        entriesChanged,
      });
      s.awaitingSwitchLoad = stalePrevBot;
      if (stalePrevBot || transcriptLoading || !markdownReady || anchorChanged) {
        return;
      }
    }

    if (transcriptLoading) {
      s.awaitingSwitchLoad = false;
      s.initialPositioned = false;
      s.lastPinnedTop = undefined;
      s.lastDistance = Number.POSITIVE_INFINITY;
      setActiveBotAutoReadAllowed(false);
      return;
    }

    if (s.awaitingSwitchLoad) {
      if (conversationId === prevConversationId && !entriesChanged) {
        return;
      }
      s.awaitingSwitchLoad = false;
    }

    if ((botId && !conversationId) || !markdownReady) {
      return;
    }

    if (!s.initialPositioned) {
      // 冷启动在 `!markdownReady` 或 `transcriptLoading` 期间水合到的服务端水线，在这里补读一次避免丢锚。
      const latestMark = botId ? store.get().unread.marks[botId] : undefined;
      if (
        typeof latestMark === 'number' &&
        Number.isFinite(latestMark) &&
        latestMark !== a.unreadAnchorSeq &&
        currentMaxUnreadSeq > latestMark
      ) {
        setAnchor(latestMark);
        return;
      }
      s.initialPositioned = true;
      if (positionToDividerOrBottom(true)) {
        return;
      }
      const waitingUnreadDelta =
        a.unreadAnchorSeq !== null &&
        (store.get().unread.rows[botId ?? '']?.latestSeq ?? 0) > a.unreadAnchorSeq &&
        hasPendingUnreadDelta(botId, entries);
      if (waitingUnreadDelta) {
        s.pendingAnchorPosition = true;
      } else {
        setAnchor(null);
      }
      scrollToBottom();
      confirmReadIfAllowed(false);
      return;
    }

    // 冷启动无本地缓存：首次 `/api/unread` 水合晚于首帧定位到达时，在此（主 effect 门卫之后）安全校准一次。
    if (unreadJustHydrated && botId) {
      const serverMark = store.get().unread.marks[botId];
      if (
        !s.userInteractedInBot &&
        typeof serverMark === 'number' &&
        Number.isFinite(serverMark) &&
        currentMaxUnreadSeq > serverMark
      ) {
        if (a.unreadAnchorSeq === serverMark) {
          positionToDividerOrBottom(true);
        } else {
          s.pendingAnchorPosition = true;
          setAnchor(serverMark);
        }
        return;
      }
      if (s.following) {
        confirmReadIfAllowed(false);
      }
    }

    if (s.pendingAnchorPosition) {
      if (s.userInteractedInBot) {
        s.pendingAnchorPosition = false;
      } else if (positionToDividerOrBottom(true)) {
        s.pendingAnchorPosition = false;
        return;
      } else if (!hasPendingUnreadDelta(botId, entries)) {
        s.pendingAnchorPosition = false;
      }
    }

    if (handleResumeGraceOnEntries(botId, entries, entriesChanged, currentMaxUnreadSeq, transcriptLoading)) {
      return;
    }

    if (handleFreezeAutoScroll(botId, entriesChanged, prevMaxUnreadSeq, currentMaxUnreadSeq)) {
      return;
    }

    if (!s.following) {
      setActiveBotAutoReadAllowed(false);
      if (entriesChanged && currentMaxUnreadSeq > prevMaxUnreadSeq && a.unreadAnchorSeq === null) {
        const currentMark = botId ? store.get().unread.marks[botId] : undefined;
        const anchorBase = a.scrollUpAnchorSeq ?? currentMark ?? prevMaxUnreadSeq;
        if (currentMaxUnreadSeq > anchorBase) {
          setAnchor(anchorBase);
        }
      }
      return;
    }

    if (markdownJustReady || s.following) {
      scrollToBottom();
      if (entriesChanged || markdownJustReady || !isActiveBotAutoReadAllowed()) {
        confirmReadIfAllowed(false);
      }
    }
  }, [entries, scrollToBottom, positionToDividerOrBottom, confirmReadIfAllowed, clearResumeGrace, handleResumeGraceOnEntries, handleFreezeAutoScroll, setAnchor, resetForBotSwitch, hasPendingUnreadDelta, anchorRefs, gateRefs, transcriptLoading, conversationId, unreadHydrated, unreadAnchorSeq, activeBotId, markdownReady]);

  const intentRefs = useMemo(
    () => ({
      followingRef: fieldRef(scrollRefs, 'following'), initialPositionedRef: fieldRef(scrollRefs, 'initialPositioned'),
      awaitingSwitchLoadRef: fieldRef(scrollRefs, 'awaitingSwitchLoad'), transcriptLoadingRef: fieldRef(scrollRefs, 'transcriptLoading'),
      visibleRef: fieldRef(gateRefs, 'visible'), lastInteractionAtRef: fieldRef(gateRefs, 'lastInteractionAt'),
      lastDistanceRef: fieldRef(scrollRefs, 'lastDistance'), lastPinnedTopRef: fieldRef(scrollRefs, 'lastPinnedTop'),
      scrollUpAnchorSeqRef: fieldRef(anchorRefs, 'scrollUpAnchorSeq'), unreadAnchorSeqRef: fieldRef(anchorRefs, 'unreadAnchorSeq'),
      lastMaxUnreadSeqRef: fieldRef(anchorRefs, 'lastMaxUnreadSeq'),
    }),
    [anchorRefs, gateRefs],
  );

  /** 跟手贴底的冻结窗口与上滚意图判定见 `useChatScrollFollowIntent`（T4 / #767）。 */
  const stickToBottomIfFollowing = useStickToBottomIfFollowing({
    ...intentRefs,
    scrollContainerRef,
    followThreshold: FOLLOW_THRESHOLD,
    detachAutoFollow,
    scrollToBottom,
  });

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const unsubscribe = subscribeStreamContentChanged(() => stickToBottomIfFollowing());
    const stopWatchingResize = watchStickOnResize(scrollContainerRef, stickToBottomIfFollowing);
    return () => {
      unsubscribe();
      stopWatchingResize();
    };
  }, [stickToBottomIfFollowing]);

  const canAutoLoadEarlier = useCallback(
    () =>
      scrollRefs.current.initialPositioned &&
      !scrollRefs.current.awaitingSwitchLoad &&
      !scrollRefs.current.transcriptLoading &&
      Date.now() >= scrollRefs.current.programmaticAnchorLockUntil,
    [],
  );

  return {
    messagesEndRef, scrollContainerRef, showScrollToBottom, unreadCount, unreadAnchorSeq,
    handleScroll, handleScrollToBottomClick, snapToBottomForSend, detachAutoFollow, canAutoLoadEarlier,
  };
}
