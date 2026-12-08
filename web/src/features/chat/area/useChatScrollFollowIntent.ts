import { useCallback } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import { shouldFreezeAutoScroll } from '../../../lib/unreadAnchor';

/** 用户上滚判定容差（px）：高 DPI 下 `scrollTop` 有亚像素误差，1–2px 的抖动不算「我要看历史」。 */
const SCROLL_UP_EPSILON_PX = 2;

/**
 * 滚轮向上且落在聊天滚动容器内，才算明确的「我要看历史」意图。
 *
 * 只认容器内的滚轮：侧栏、代码块横向滚动等其它可滚区域的向上滚轮不应让时间线脱离跟底。
 */
export function isWheelUpInsideContainer(event: WheelEvent, container: HTMLElement | null): boolean {
  if (event.deltaY >= 0 || !container) return false;
  const target = event.target;
  return target instanceof Node && container.contains(target);
}

export interface StickToBottomIfFollowingParams {
  followingRef: MutableRefObject<boolean>;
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
    detachAutoFollow,
    followingRef,
    followThreshold,
    lastDistanceRef,
    lastInteractionAtRef,
    lastMaxUnreadSeqRef,
    lastPinnedTopRef,
    scrollContainerRef,
    scrollToBottom,
    scrollUpAnchorSeqRef,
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
