import { useCallback } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import { shouldFreezeAutoScroll } from '../../../lib/unreadAnchor';

/** 用户上滚判定容差（px）：高 DPI 下 `scrollTop` 有亚像素误差，1–2px 的抖动不算「我要看历史」。 */
export const SCROLL_UP_EPSILON_PX = 2;

/** `overflow-y` 里真正参与纵向滚动的取值（`overlay` 是旧版 Chromium 的历史值）。 */
const VERTICAL_SCROLL_OVERFLOW_VALUES = new Set(['auto', 'scroll', 'overlay']);

/** `overscroll-behavior-y` 会截断滚动链的取值：滚到边界后不再把滚轮交给外层。 */
const OVERSCROLL_CHAIN_BLOCKING_VALUES = new Set(['contain', 'none']);

/** 目标与主滚动容器之间的一层盒子（按由近到远排列，不含主容器自己）。 */
export interface WheelAncestorBox {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  overflowY: string;
  overscrollBehaviorY: string;
}

export interface WheelUpMainTimelineIntentParams {
  deltaY: number;
  targetInsideContainer: boolean;
  /** 从 `event.target` 往上到主容器之间的各层盒子，由近到远；普通盒子也保留。 */
  boxes: readonly WheelAncestorBox[];
}

function normalizeCssKeyword(value: string): string {
  return value.trim().toLowerCase();
}

function isVerticalScrollBox(box: WheelAncestorBox): boolean {
  return (
    VERTICAL_SCROLL_OVERFLOW_VALUES.has(normalizeCssKeyword(box.overflowY))
    && box.scrollHeight > box.clientHeight + SCROLL_UP_EPSILON_PX
  );
}

/**
 * 这颗向上滚轮是否会让主时间线离开底部 —— 纯函数，便于用数据锁定滚动链语义。
 *
 * 从目标往上逐层看真正的纵向滚动盒：
 * - 还能往上滚：滚轮被它消费，主时间线不会动；
 * - 已在顶部且 `overscroll-behavior-y` 是 `contain` / `none`：滚动链被截断，主时间线也不会动；
 * - 已在顶部且 overscroll 会传给外层：继续往外看，直到主容器；没有其它盒子接住才算主时间线意图。
 *
 * 目标不在任何内层滚动盒里、且落在主容器内时，向上滚轮就是直接滚时间线本身。
 */
export function isWheelUpMainTimelineIntent(params: WheelUpMainTimelineIntentParams): boolean {
  const { deltaY, targetInsideContainer, boxes } = params;
  if (deltaY >= 0 || !targetInsideContainer) return false;
  for (const box of boxes) {
    if (!isVerticalScrollBox(box)) continue;
    if (box.scrollTop > SCROLL_UP_EPSILON_PX) return false;
    if (OVERSCROLL_CHAIN_BLOCKING_VALUES.has(normalizeCssKeyword(box.overscrollBehaviorY))) return false;
    // 已到顶且 overscroll 为 auto：滚轮继续传给外层，看更外面有没有盒子接住。
  }
  return true;
}

function collectAncestorBoxes(target: Node, container: HTMLElement): WheelAncestorBox[] {
  const boxes: WheelAncestorBox[] = [];
  let element: Element | null = target instanceof Element ? target : target.parentElement;
  while (element && element !== container) {
    const style = window.getComputedStyle(element);
    boxes.push({
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      overflowY: style.overflowY,
      overscrollBehaviorY: style.overscrollBehaviorY,
    });
    element = element.parentElement;
  }
  return boxes;
}

/**
 * 滚轮向上且会把主时间线带离底部，才算明确的「我要看历史」意图。
 *
 * 主时间线内部的思考 / 工具面板自己可滚时，滚轮先归面板；面板到顶且 `overscroll-contain` 时
 * 滚动链也不会传到时间线，这两种情况都不能关掉跟底（#771）。侧栏等容器外的滚轮仍然不算。
 */
export function isWheelUpInsideContainer(event: WheelEvent, container: HTMLElement | null): boolean {
  if (event.deltaY >= 0 || !container) return false;
  const target = event.target;
  if (!(target instanceof Node) || !container.contains(target)) return false;
  return isWheelUpMainTimelineIntent({
    deltaY: event.deltaY,
    targetInsideContainer: true,
    boxes: collectAncestorBoxes(target, container),
  });
}

export interface StickToBottomIfFollowingParams {
  followingRef: MutableRefObject<boolean>;
  initialPositionedRef: MutableRefObject<boolean>;
  awaitingSwitchLoadRef: MutableRefObject<boolean>;
  transcriptLoadingRef: MutableRefObject<boolean>;
  scrollContainerRef: RefObject<HTMLDivElement>;
  visibleRef: MutableRefObject<boolean>;
  lastInteractionAtRef: MutableRefObject<number>;
  lastDistanceRef: MutableRefObject<number>;
  lastPinnedTopRef: MutableRefObject<number | undefined>;
  scrollUpAnchorSeqRef: MutableRefObject<number | null>;
  unreadAnchorSeqRef: MutableRefObject<number | null>;
  lastMaxUnreadSeqRef: MutableRefObject<number>;
  followThreshold: number;
  detachAutoFollow: () => void;
  scrollToBottom: () => void;
}

/**
 * 跟手贴底（T4）：**命令式**驱动，不靠父组件重渲染。
 *
 * 只有「跟底态 + 不在冻结窗口」才动滚动条 —— 用户手动上翻（`followingRef === false`）后绝不把人拉回底部；
 * 回到底部（`handleScroll` 里 `distance < FOLLOW_THRESHOLD`）后跟随自然恢复，不需要额外状态。
 *
 * 流式内容增长只抬高 `scrollHeight`，不动 `scrollTop`；`scrollTop` 比上次程序化贴底位置小，只可能是用户上滚。
 * 此时必须立刻放弃跟随，否则每个 token 的贴底都会把人拉回底部，滚轮看起来完全失效（#767）。
 */
export function useStickToBottomIfFollowing(params: StickToBottomIfFollowingParams): () => void {
  const {
    followingRef,
    initialPositionedRef,
    awaitingSwitchLoadRef,
    transcriptLoadingRef,
    scrollContainerRef,
    visibleRef,
    lastInteractionAtRef,
    lastDistanceRef,
    lastPinnedTopRef,
    scrollUpAnchorSeqRef,
    unreadAnchorSeqRef,
    lastMaxUnreadSeqRef,
    followThreshold,
    detachAutoFollow,
    scrollToBottom,
  } = params;

  const stickToBottomIfFollowing = useCallback(() => {
    if (!followingRef.current) return;
    if (!initialPositionedRef.current || awaitingSwitchLoadRef.current || transcriptLoadingRef.current) return;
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
      if (distance > followThreshold && container.scrollTop < pinnedTop - SCROLL_UP_EPSILON_PX) {
        lastDistanceRef.current = distance;
        detachAutoFollow();
        return;
      }
    }
    scrollToBottom();
  }, [
    awaitingSwitchLoadRef,
    detachAutoFollow,
    followingRef,
    followThreshold,
    initialPositionedRef,
    lastDistanceRef,
    lastInteractionAtRef,
    lastMaxUnreadSeqRef,
    lastPinnedTopRef,
    scrollContainerRef,
    scrollToBottom,
    scrollUpAnchorSeqRef,
    transcriptLoadingRef,
    unreadAnchorSeqRef,
    visibleRef,
  ]);

  return stickToBottomIfFollowing;
}

/**
 * 流式内容长高的 `ResizeObserver` 兜底（与 `subscribeStreamContentChanged` 互补）：
 * 视口变（键盘弹出、输入框换行压小消息区）、以及 markdown 解析 / 图片解码这类**提交之后**才发生的
 * 异步高度变化，只有它能收到。
 *
 * 观察目标（内容容器）会在加载态 / 错误态 / 聊天态之间换对象：换过就跟着换，别让后面所有高度变化都漏掉。
 * 返回清理函数；调用方保证只在浏览器环境里调用。
 */
export function watchStickOnResize(
  scrollContainerRef: RefObject<HTMLDivElement>,
  stickToBottomIfFollowing: () => void,
): () => void {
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
    observer?.disconnect();
    if (raf) window.cancelAnimationFrame(raf);
  };
}
