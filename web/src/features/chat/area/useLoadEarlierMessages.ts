import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { api } from '../../../lib/api';
import { applyEarlierTranscriptPage, earlierPath } from '../../../lib/transcriptSync';
import { useSlice } from '../../../store/useStore';
import { store } from '../../../store/state';
import { setEntries, setEntriesCursor, setTopicSeq, setTranscriptTruncated } from '../../../app/appStore';
import type { ThreadEntry } from '../../../types';

/** 距顶部这么近时触发「加载更早」（D264）。不单独做按钮。 */
export const EARLIER_SCROLL_THRESHOLD = 80;

export type EarlierStatus = 'loading' | 'exhausted' | null;

/**
 * 主聊天窗往上滚动加载当前话题更早的消息。
 *
 * 停在 `pi.reset`（服务端 `withinTopic=1`）。「没有更早的消息了」只在至少走过一次更早页、
 * 或这一页已经把游标走完之后出现，短话题刚打开不会顶一条提示。
 */
export function useLoadEarlierMessages(scrollContainerRef: RefObject<HTMLDivElement | null>): {
  earlierStatus: EarlierStatus;
  onScrollMaybeLoad: () => void;
} {
  const conversationId = useSlice((state) => state.threads.conversationId);
  const _entriesCursor = useSlice((state) => state.threads.entriesCursor);
  const [loading, setLoading] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const loadingRef = useRef(false);
  const preserveRef = useRef<{ height: number; top: number } | null>(null);

  useEffect(() => {
    setExhausted(false);
  }, [conversationId]);

  const entries = useSlice((state) => state.threads.entries);
  useLayoutEffect(() => {
    const pending = preserveRef.current;
    if (!pending) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    preserveRef.current = null;
    const delta = container.scrollHeight - pending.height;
    if (delta !== 0) container.scrollTop = pending.top + delta;
  }, [entries, scrollContainerRef]);

  const loadEarlier = useCallback(async () => {
    const threads = store.get().threads;
    const cid = threads.conversationId;
    const cursor = threads.entriesCursor;
    const requestedTopicSeq = threads.topicSeq;
    if (!cid || !cursor || loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    const container = scrollContainerRef.current;
    if (container) {
      preserveRef.current = { height: container.scrollHeight, top: container.scrollTop };
    }
    try {
      const result = await api<{ entries?: ThreadEntry[]; nextCursor?: string | null; topicSeq?: number | null }>(
        earlierPath(cid, cursor),
      );
      const latest = store.get().threads;
      if (latest.conversationId !== cid) return;
      const next = applyEarlierTranscriptPage(
        {
          entries: latest.entries,
          entriesCursor: latest.entriesCursor,
          topicSeq: latest.topicSeq,
          truncated: latest.truncated,
        },
        result ?? {},
        { requestedTopicSeq },
      );
      // 话题已换或这一页属于旧话题：整份丢掉，也不改滚动位置。
      if (next.entries === latest.entries && next.entriesCursor === latest.entriesCursor) {
        preserveRef.current = null;
        return;
      }
      setEntries(next.entries);
      setEntriesCursor(next.entriesCursor);
      setTopicSeq(next.topicSeq);
      setTranscriptTruncated(next.truncated);
      if (!next.entriesCursor) setExhausted(true);
    } catch (err) {
      console.error('Failed to load earlier messages:', err);
      preserveRef.current = null;
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [scrollContainerRef]);

  const onScrollMaybeLoad = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    if (container.scrollTop > EARLIER_SCROLL_THRESHOLD) return;
    if (!store.get().threads.entriesCursor) return;
    void loadEarlier();
  }, [loadEarlier, scrollContainerRef]);

  const earlierStatus: EarlierStatus = loading ? 'loading' : exhausted ? 'exhausted' : null;
  return { earlierStatus, onScrollMaybeLoad };
}
