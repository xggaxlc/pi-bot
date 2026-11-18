import { useCallback, useEffect, useRef, useState } from 'react';
import type { LiveStateView, ThreadEntry } from '../../../types';

export const FOLLOW_THRESHOLD = 60;

/**
 * 聊天时间线自动跟随到底部的滚动状态机。
 *
 * 永远使用瞬时贴底（`behavior: 'auto'`），彻底禁用平滑滚动动画；
 * 用户上滑后停止自动跟随并累计未读提示，点「回到底部」或主动发消息后恢复跟随。
 */
export function useChatScrollFollow(params: {
  entries: ThreadEntry[];
  liveState: LiveStateView | null;
  activeBotId: string | null | undefined;
  markdownReady: boolean;
}) {
  const { entries, liveState, activeBotId, markdownReady } = params;
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const lastBotIdRef = useRef<string | null | undefined>(undefined);
  const lastEntriesRef = useRef<ThreadEntry[] | null>(null);
  const followingRef = useRef(true);
  const lastDistanceRef = useRef(Number.POSITIVE_INFINITY);
  const lastMarkdownReadyRef = useRef(markdownReady);

  const scrollToBottom = useCallback(() => {
    followingRef.current = true;
    setShowScrollToBottom(false);
    setUnreadCount(0);
    const container = scrollContainerRef.current;
    if (!container) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
      return;
    }
    container.scrollTo({ top: container.scrollHeight, behavior: 'auto' });
  }, []);

  const handleScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
    const prevDistance = lastDistanceRef.current;
    lastDistanceRef.current = distance;

    if (distance < FOLLOW_THRESHOLD) {
      followingRef.current = true;
      setShowScrollToBottom(false);
      setUnreadCount(0);
      return;
    }
    if (distance > prevDistance) {
      followingRef.current = false;
      setShowScrollToBottom(true);
    }
  }, []);

  const handleScrollToBottomClick = useCallback(() => {
    scrollToBottom();
  }, [scrollToBottom]);

  const snapToBottomForSend = useCallback(() => {
    scrollToBottom();
  }, [scrollToBottom]);

  useEffect(() => {
    const botId = activeBotId ?? null;
    const firstMount = lastBotIdRef.current === undefined;
    const botChanged = lastBotIdRef.current !== botId;
    const entriesChanged = lastEntriesRef.current !== entries;
    lastBotIdRef.current = botId;
    lastEntriesRef.current = entries;
    // 库刚到 = 列表刚刚一次性挂载（之前一直是加载骨架）：和首次挂载一样瞬时贴底，不等下一次 entries 变化。
    const markdownJustReady = markdownReady && !lastMarkdownReadyRef.current;
    lastMarkdownReadyRef.current = markdownReady;

    if (firstMount || botChanged || (markdownJustReady && followingRef.current)) {
      scrollToBottom();
      return;
    }

    if (!followingRef.current) {
      if (entriesChanged) setUnreadCount((n) => n + 1);
      return;
    }

    scrollToBottom();
  }, [entries, liveState?.partial, liveState?.running, liveState?.tools, scrollToBottom, activeBotId, markdownReady]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!liveState?.running || !container) return;

    // 输入框换行会缩小消息视口，即使这帧没有流式更新也要保持贴底。
    const observer = new ResizeObserver(() => {
      if (followingRef.current) scrollToBottom();
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [liveState?.running, scrollToBottom]);

  return {
    messagesEndRef,
    scrollContainerRef,
    showScrollToBottom,
    unreadCount,
    handleScroll,
    handleScrollToBottomClick,
    snapToBottomForSend,
  };
}
