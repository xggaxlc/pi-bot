import { useCallback, useEffect, useRef } from 'react';
import {
  INITIAL_TRANSCRIPT_STATE,
  TRANSCRIPT_SYNC_ERROR,
  beginTranscriptSwitch,
  loadTranscript,
  nextTranscriptState,
  resetStaleTranscriptWindow,
} from '../lib/transcriptLoad';
import { applyTranscriptLoad } from '../lib/transcriptSync';
import { api } from '../lib/api';
import {
  evictDmConversationId,
  getCachedDmConversationId,
  setCachedDmConversationId,
} from '../lib/dmThreadCache';
import {
  evictCachedTranscript,
  getMemoryCachedTranscript,
  putMemoryCachedTranscript,
} from '../lib/transcriptCache';
import { store } from '../store/state';
import type { LiveStateView, ThreadEntry } from '../types';
import {
  setConversationId,
  setEntries,
  setEntriesCursor,
  setLiveState,
  setTopicSeq,
  setTranscript,
  setTranscriptTruncated,
} from './appStore';

export interface UseConversationLoaderInput {
  activeBotId: string | null;
  conversationId: string | null;
  entries: ThreadEntry[];
  transcriptTruncated: boolean;
  entriesCursor: string | null;
  topicSeq: number | null;
  authRequired: boolean;
}

/**
 * 切 Bot / 首屏的会话转录加载：缓存水合、增量同步、作废会话清理与重试。
 * 从 App.tsx 拆出，行为不变；返回的 ref 继续交给 useAppEvents 做 SSE 协同。
 */
export function useConversationLoader(input: UseConversationLoaderInput) {
  const { activeBotId, conversationId, entries, transcriptTruncated, entriesCursor, topicSeq, authRequired } = input;
  const sseLiveRef = useRef<string | null>(null);
  const transcriptSeqRef = useRef(0);
  // 只在水合缓存 / 切 Bot 时递增：用来把「切走之后旧请求的 settle」丢掉。
  // 不能跟 `transcriptSeqRef` 合用 —— 后台补拉也会推 `transcriptSeqRef`，拿它当 generation 会把在飞的加载误判过期。
  const transcriptGenerationRef = useRef(0);
  const loadedWindowOwnerRef = useRef<{ botId: string; conversationId: string } | null>(null);

  // 切 Bot 时先清空再拉取，等待期不能挂着上一个 Bot 的对话；命中本地缓存时瞬间恢复当前 Bot 窗口并走增量同步。
  const loadConversation = useCallback(async (botId: string) => {
    const seq = ++transcriptSeqRef.current;
    const generation = ++transcriptGenerationRef.current;
    const isCurrent = () => seq === transcriptSeqRef.current && store.get().session.activeBotId === botId;

    const prevOwner = loadedWindowOwnerRef.current;
    const prevThreads = store.get().threads;
    if (
      prevOwner &&
      prevOwner.botId !== botId &&
      prevThreads.conversationId === prevOwner.conversationId &&
      prevThreads.entries.length > 0
    ) {
      const snapshot = {
        botId: prevOwner.botId,
        conversationId: prevOwner.conversationId,
        entries: prevThreads.entries,
        truncated: prevThreads.truncated,
        entriesCursor: prevThreads.entriesCursor,
        topicSeq: prevThreads.topicSeq,
        updatedAt: Date.now(),
      };
      putMemoryCachedTranscript(snapshot);
    }

    const knownConversationId = getCachedDmConversationId(botId);
    const cachedWindow = knownConversationId
      ? getMemoryCachedTranscript(botId, knownConversationId)
      : null;

    await loadTranscript({
      botId,
      isCurrent,
      knownConversationId,
      cachedWindow,
      listThreads: (id) =>
        api<Array<{ conversationId: string; kind: string; archived?: boolean }>>(
          `/api/threads?botId=${encodeURIComponent(id)}`,
        ),
      ensureThread: (id) => api<{ conversationId: string }>(`/api/bots/${encodeURIComponent(id)}/thread`),
      fetchDetail: (cid, options) => {
        const query =
          options?.sinceSeq && options.sinceSeq > 0 ? `?sinceSeq=${encodeURIComponent(String(options.sinceSeq))}` : '';
        return api<{
          thread?: { conversationId: string; botId?: string; kind?: string; archived?: boolean } | null;
          entries: ThreadEntry[];
          truncated?: boolean;
          delta?: boolean;
          live: LiveStateView;
          entriesCursor?: string | null;
          topicSeq?: number | null;
        }>(`/api/threads/${encodeURIComponent(cid)}${query}`);
      },
      validateFastPathDetail: (detail, targetBotId) =>
        Boolean(detail.thread && detail.thread.kind === 'dm' && !detail.thread.archived && detail.thread.botId === targetBotId),
      onStart: () => {
        loadedWindowOwnerRef.current = null;
        const started = beginTranscriptSwitch(INITIAL_TRANSCRIPT_STATE, generation);
        setTranscript(started.state);
        setEntries(started.entries);
        setTranscriptTruncated(started.truncated);
        setEntriesCursor(started.entriesCursor);
        setTopicSeq(started.topicSeq);
        setLiveState(started.live);
        setConversationId(started.conversationId);
      },
      onHydrateCache: (cached) => {
        loadedWindowOwnerRef.current = { botId: cached.botId, conversationId: cached.conversationId };
        setConversationId(cached.conversationId);
        setEntries(cached.entries);
        setTranscriptTruncated(cached.truncated);
        setEntriesCursor(cached.entriesCursor);
        setTopicSeq(cached.topicSeq);
        // 旧消息上屏，但这次加载还没结束：不是 success，而是「后台同步中」。
        // success 只表示这一次加载真的结束（onLoaded / onError / onIdle），否则 loading 会提前落掉。
        setTranscript((prev) => nextTranscriptState(prev, { type: 'hydrate', generation, at: Date.now() }));
      },
      onSyncSettled: ({ ok }) => {
        // 水合过缓存的那次增量同步结束：成功就收起提示，失败就在原地挂短句 + 重试，已画出的记录不动。
        setTranscript((prev) =>
          nextTranscriptState(prev, {
            type: 'sync-settle',
            generation,
            error: ok ? null : TRANSCRIPT_SYNC_ERROR,
          }),
        );
      },
      onResolvedConversationId: (resolvedBotId, cid) => {
        setCachedDmConversationId(resolvedBotId, cid);
      },
      onStaleConversationId: (staleBotId, cid) => {
        evictDmConversationId(staleBotId);
        evictCachedTranscript(cid);
        if (store.get().threads.conversationId === cid) {
          loadedWindowOwnerRef.current = null;
          // 作废的只是「这次 fast path」：generation 沿用这一次 load 的值（见该函数的注释）。
          const reset = resetStaleTranscriptWindow(generation);
          setTranscript(reset.state);
          setEntries(reset.entries);
          setTranscriptTruncated(reset.truncated);
          setEntriesCursor(reset.entriesCursor);
          setTopicSeq(reset.topicSeq);
          setLiveState(reset.live);
          setConversationId(reset.conversationId);
        }
      },
      onLoaded: (result) => {
        const threads = store.get().threads;
        const window = applyTranscriptLoad(
          {
            entries: threads.entries,
            truncated: threads.truncated,
            live: threads.live,
            entriesCursor: threads.entriesCursor,
            topicSeq: threads.topicSeq,
          },
          result,
          sseLiveRef.current,
          Date.now(),
        );
        loadedWindowOwnerRef.current = { botId, conversationId: result.conversationId };
        setConversationId(result.conversationId);
        setEntries(window.entries);
        setTranscriptTruncated(window.truncated);
        setEntriesCursor(window.entriesCursor ?? null);
        setTopicSeq(window.topicSeq ?? null);
        setLiveState(window.live);
        setTranscript((prev) => nextTranscriptState(prev, { type: 'success', generation }));
        const nextSnapshot = {
          botId,
          conversationId: result.conversationId,
          entries: window.entries,
          truncated: window.truncated,
          entriesCursor: window.entriesCursor ?? null,
          topicSeq: window.topicSeq ?? null,
          updatedAt: Date.now(),
        };
        putMemoryCachedTranscript(nextSnapshot);
      },
      onIdle: () => {
        loadedWindowOwnerRef.current = null;
        setConversationId(null);
        setEntries([]);
        setTranscriptTruncated(false);
        setEntriesCursor(null);
        setTopicSeq(null);
        setLiveState(null);
        setTranscript((prev) => nextTranscriptState(prev, { type: 'success', generation }));
      },
      onError: (message, cause, meta) => {
        if (meta?.hydratedFromCache) {
          // 屏幕上还有旧消息：不整屏报错、不清空，失败由 `onSyncSettled` 写成顶部短句。
          console.warn('Background transcript sync failed; keeping cached window:', cause ?? message);
          return;
        }
        console.error('Failed to load conversation transcript:', cause ?? message);
        loadedWindowOwnerRef.current = null;
        setConversationId(null);
        setEntries([]);
        setTranscriptTruncated(false);
        setEntriesCursor(null);
        setTopicSeq(null);
        setLiveState(null);
        setTranscript((prev) => nextTranscriptState(prev, { type: 'failure', error: message, generation }));
      },
    });
  }, []);

  useEffect(() => {
    const owner = loadedWindowOwnerRef.current;
    if (!owner || !activeBotId || !conversationId) return;
    if (owner.botId !== activeBotId || owner.conversationId !== conversationId) return;
    if (entries.length === 0) return;
    const snapshot = {
      botId: activeBotId,
      conversationId,
      entries,
      truncated: transcriptTruncated,
      entriesCursor,
      topicSeq,
      updatedAt: Date.now(),
    };
    putMemoryCachedTranscript(snapshot);
  }, [activeBotId, conversationId, entries, transcriptTruncated, entriesCursor, topicSeq]);

  useEffect(() => {
    if (!authRequired) return;
    transcriptSeqRef.current += 1;
    transcriptGenerationRef.current += 1;
    loadedWindowOwnerRef.current = null;
    const cleared = beginTranscriptSwitch(INITIAL_TRANSCRIPT_STATE, transcriptGenerationRef.current);
    setTranscript(cleared.state);
    setEntries(cleared.entries);
    setTranscriptTruncated(cleared.truncated);
    setEntriesCursor(cleared.entriesCursor);
    setTopicSeq(cleared.topicSeq);
    setLiveState(cleared.live);
    setConversationId(cleared.conversationId);
  }, [authRequired]);

  useEffect(() => {
    if (!activeBotId) return;
    void loadConversation(activeBotId);
  }, [activeBotId, loadConversation]);

  const handleRetryTranscript = useCallback(() => {
    const botId = store.get().session.activeBotId;
    if (!botId) return;
    void loadConversation(botId);
  }, [loadConversation]);

  return { loadConversation, handleRetryTranscript, sseLiveRef, transcriptSeqRef };
}
