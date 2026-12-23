import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { api } from '../../../lib/api';
import { applyEarlierTranscriptPage, earlierPath } from '../../../lib/transcriptSync';
import { useSlice } from '../../../store/useStore';
import { store } from '../../../store/state';
import { setEntries, setEntriesCursor, setTopicSeq, setTranscriptTruncated } from '../../../app/appStore';
import type { ThreadEntry } from '../../../types';

/** 距顶部这么近时触发「加载更早」（D264）。 */
export const EARLIER_SCROLL_THRESHOLD = 80;

export type EarlierStatus = 'loading' | 'exhausted' | 'more' | null;

/**
 * 主聊天窗往上滚动加载当前话题更早的消息。
 *
 * 停在 `pi.reset`（服务端 `withinTopic=1`）。「没有更早的消息了」只在至少走过一次更早页、
 * 或这一页已经把游标走完之后出现，短话题刚打开不会顶一条提示。
 * 当首屏因折叠/隐藏不足一屏而无滚动条但仍有 `entriesCursor` 时，提供 `'more'` 状态让用户可点击触发。
 */
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function useLoadEarlierMessages(
  scrollContainerRef: RefObject<HTMLDivElement | null>,
  options?: { onBeforeLoadEarlier?: () => void; canAutoLoadEarlier?: () => boolean },
): {
  earlierStatus: EarlierStatus;
  onScrollMaybeLoad: () => void;
  loadEarlier: () => Promise<void>;
} {
  const conversationId = useSlice((state) => state.threads.conversationId);
  const entriesCursor = useSlice((state) => state.threads.entriesCursor);
  const topicSeq = useSlice((state) => state.threads.topicSeq);
  const [loading, setLoading] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const loadingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const preserveRef = useRef<{
    height: number;
    top: number;
    conversationId: string;
    topicSeq: number | null;
  } | null>(null);
  const onBeforeLoadRef = useRef(options?.onBeforeLoadEarlier);
  onBeforeLoadRef.current = options?.onBeforeLoadEarlier;
  const canAutoLoadEarlierRef = useRef(options?.canAutoLoadEarlier);
  canAutoLoadEarlierRef.current = options?.canAutoLoadEarlier;

  useIsomorphicLayoutEffect(() => {
    preserveRef.current = null;
  }, [conversationId, topicSeq]);

  useEffect(() => {
    requestSeqRef.current += 1;
    loadingRef.current = false;
    setLoading(false);
    setExhausted(false);
    preserveRef.current = null;
  }, [conversationId, topicSeq]);

  const entries = useSlice((state) => state.threads.entries);
  useIsomorphicLayoutEffect(() => {
    const pending = preserveRef.current;
    if (!pending) return;
    if (pending.conversationId !== conversationId || pending.topicSeq !== topicSeq) {
      preserveRef.current = null;
      return;
    }
    const container = scrollContainerRef.current;
    if (!container) return;
    preserveRef.current = null;
    const delta = container.scrollHeight - pending.height;
    if (delta !== 0) container.scrollTop = pending.top + delta;
  }, [entries, conversationId, topicSeq, scrollContainerRef]);

  const loadEarlier = useCallback(async () => {
    const threads = store.get().threads;
    const cid = threads.conversationId;
    const cursor = threads.entriesCursor;
    const requestedTopicSeq = threads.topicSeq;
    if (!cid || !cursor || loadingRef.current) return;
    const reqSeq = ++requestSeqRef.current;
    loadingRef.current = true;
    setLoading(true);
    onBeforeLoadRef.current?.();
    try {
      const result = await api<{ entries?: ThreadEntry[]; nextCursor?: string | null; topicSeq?: number | null }>(
        earlierPath(cid, cursor),
      );
      if (reqSeq !== requestSeqRef.current) return;
      const latest = store.get().threads;
      if (latest.conversationId !== cid) {
        preserveRef.current = null;
        return;
      }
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
      // 紧贴落盘前采样当前滚动高度与位置，避免在途 SSE 条目提前消费 preserveRef 或拉回旧 scrollTop。
      const container = scrollContainerRef.current;
      preserveRef.current = container
        ? { height: container.scrollHeight, top: container.scrollTop, conversationId: cid, topicSeq: next.topicSeq }
        : null;
      setEntries(next.entries);
      setEntriesCursor(next.entriesCursor);
      setTopicSeq(next.topicSeq);
      setTranscriptTruncated(next.truncated);
      if (!next.entriesCursor) setExhausted(true);
    } catch (err) {
      if (reqSeq !== requestSeqRef.current) return;
      console.error('Failed to load earlier messages:', err);
      preserveRef.current = null;
    } finally {
      if (reqSeq === requestSeqRef.current) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [scrollContainerRef]);

  const onScrollMaybeLoad = useCallback(() => {
    if (loadingRef.current) return;
    if (canAutoLoadEarlierRef.current && !canAutoLoadEarlierRef.current()) return;
    const threads = store.get().threads;
    if (threads.transcript.loading || !threads.entriesCursor) return;
    const container = scrollContainerRef.current;
    if (!container || container.scrollTop > EARLIER_SCROLL_THRESHOLD) return;
    void loadEarlier();
  }, [loadEarlier, scrollContainerRef]);

  const earlierStatus: EarlierStatus = loading
    ? 'loading'
    : entriesCursor
      ? 'more'
      : exhausted
        ? 'exhausted'
        : null;
  return { earlierStatus, onScrollMaybeLoad, loadEarlier };
}
