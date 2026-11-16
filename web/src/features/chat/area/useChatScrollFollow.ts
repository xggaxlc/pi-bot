import { useCallback, useEffect, useRef, useState } from 'react';
import type { LiveStateView, ThreadEntry } from '../../../types';

const FOLLOW_THRESHOLD = 60;

export interface ShouldScrollInstantParams {
  firstMount?: boolean;
  botChanged?: boolean;
  pendingInstant?: boolean;
  markdownJustReady?: boolean;
  following?: boolean;
}

/**
 * 决定当前帧滚动到底部时是否使用瞬时贴底（`behavior: 'auto'` / instant）。
 *
 * 场景：
 * 1. 首次挂载（`firstMount: true`）或切 Bot（`botChanged: true`）：瞬时贴底（并重置跟随）；
 * 2. markdown 刚就绪且当前处于跟随状态（`markdownJustReady: true, following: true`）：瞬时贴底；
 * 3. 切 Bot / 挂载后首批消息异步到达时（`pendingInstant: true, following: true`）：瞬时贴底；
 * 4. 正常聊天新消息 / 生成中追加（`following: true`，无上述标记）：平滑跟随（`smooth`）；
 * 5. 用户上滑脱离跟随（`following: false`）：非切 Bot / 挂载场景下不瞬时滚动（外部也不滚动）。
 */
export function shouldScrollInstant(params: ShouldScrollInstantParams): boolean {
  const {
    firstMount = false,
    botChanged = false,
    pendingInstant = false,
    markdownJustReady = false,
    following = true,
  } = params;

  if (firstMount || botChanged) {
    return true;
  }
  if (!following) {
    return false;
  }
  return Boolean(pendingInstant || markdownJustReady);
}

/**
 * 聊天时间线自动跟随到底部的滚动状态机。
 *
 * 切 Bot、首次挂载、markdown 运行时刚就绪时瞬时贴底；用户上滑后停止自动跟随并累计未读提示，
 * 点「回到底部」或主动发消息后恢复跟随。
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
  const pendingInstantRef = useRef(true);
  const lastEntriesRef = useRef<ThreadEntry[] | null>(null);
  const followingRef = useRef(true);
  const lastDistanceRef = useRef(Number.POSITIVE_INFINITY);
  const lastMarkdownReadyRef = useRef(markdownReady);

  const scrollToBottom = useCallback((instant = false) => {
    followingRef.current = true;
    setShowScrollToBottom(false);
    setUnreadCount(0);
    const container = scrollContainerRef.current;
    if (!container) {
      messagesEndRef.current?.scrollIntoView({ behavior: instant ? 'auto' : 'smooth' });
      return;
    }
    container.scrollTo({ top: container.scrollHeight, behavior: instant ? 'auto' : 'smooth' });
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
    pendingInstantRef.current = false;
    scrollToBottom(true);
  }, [scrollToBottom]);

  const snapToBottomForSend = useCallback(() => {
    pendingInstantRef.current = false;
    scrollToBottom(true);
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

    if (firstMount || botChanged) {
      pendingInstantRef.current = true;
    }

    const instant = shouldScrollInstant({
      firstMount,
      botChanged,
      pendingInstant: pendingInstantRef.current,
      markdownJustReady,
      following: followingRef.current,
    });

    if (firstMount || botChanged || (markdownJustReady && followingRef.current)) {
      scrollToBottom(true);
      if (entries.length > 0 || Boolean(liveState?.running || liveState?.partial)) {
        pendingInstantRef.current = false;
      }
      return;
    }

    if (!followingRef.current) {
      if (entriesChanged) setUnreadCount((n) => n + 1);
      return;
    }

    scrollToBottom(instant);

    if (pendingInstantRef.current && (entries.length > 0 || Boolean(liveState?.running || liveState?.partial))) {
      pendingInstantRef.current = false;
    }
  }, [entries, liveState?.partial, liveState?.running, liveState?.tools, activeBotId, markdownReady]);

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
