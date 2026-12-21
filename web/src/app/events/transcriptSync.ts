import { api } from '../../lib/api';
import { seedSeenEntries } from '../../lib/notifications';
import { TRANSCRIPT_SYNC_ERROR, nextTranscriptState } from '../../lib/transcriptLoad';
import {
  CATCH_UP_MAX_PAGES,
  applyTranscriptFallbackWindow,
  applyTranscriptTopicWindow,
  catchUpPath,
  transcriptWatermark,
} from '../../lib/transcriptSync';
import { actions, store } from '../../store/state';
import type { LiveStateView, ThreadEntry } from '../../types';
import { entriesEquivalent, mergeLiveState } from '../appEventHelpers';
import { releaseTempMedia, setTranscript } from '../appStore';

/**
 * 后台补拉（连接建立后的 catch-up / SSE 重连 / 回到前台）只在屏幕上已经有这个会话的记录时才打提示：
 * 没有记录时整窗 loading 已经是反馈，再叠一条同步提示只会两个 spinner 打架。
 *
 * 返回 generation，settle 时带回去 —— 切走 Bot 之后旧请求的 settle 会被状态机丢掉。
 */
function beginBackgroundSync(conversationId: string): number | null {
  const threads = store.get().threads;
  if (threads.conversationId !== conversationId) return null;
  if (threads.entries.length === 0) return null;
  if (threads.transcript.loading) return null;
  const generation = threads.transcript.syncGeneration;
  setTranscript((prev) => nextTranscriptState(prev, { type: 'sync-start', generation, at: Date.now() }));
  return generation;
}

function settleBackgroundSync(generation: number | null, failed: boolean): void {
  if (generation === null) return;
  setTranscript((prev) =>
    nextTranscriptState(prev, {
      type: 'sync-settle',
      generation,
      error: failed ? TRANSCRIPT_SYNC_ERROR : null,
    }),
  );
}

export const catchUpTranscript = async (cid: string): Promise<void> => {
    const botId = store.get().session.activeBotId;
    if (!botId) return;
    let path = catchUpPath(cid, transcriptWatermark(store.get().threads.entries));
    const sync = beginBackgroundSync(cid);
    let syncFailed = false;
    try {
      let exhaustedMaxPages = false;
      let lastCursor: string | null = null;
      for (let page = 0; page < CATCH_UP_MAX_PAGES; page += 1) {
        const result = await api<{ entries: ThreadEntry[]; prevCursor?: string | null }>(path);
        if (store.get().threads.conversationId !== cid || store.get().session.activeBotId !== botId) return;
        const incoming = result?.entries ?? [];
        if (incoming.length > 0) {
          seedSeenEntries(incoming);
          // 在 action 里对最新 current 再裁一次：await 之后窗口可能已被 snapshot 裁过，
          // 不得把基于过期 threads 算好的 absorbed 整份写回去。也不要把本地 topicSeq 伪装成 incoming。
          actions.threads((current) => {
            if (current.conversationId !== cid) return current;
            const absorbed = applyTranscriptTopicWindow(current, { entries: incoming }, Date.now());
            for (const item of absorbed.dropped) releaseTempMedia(item);
            return {
              ...current,
              entries: absorbed.window.entries,
              truncated: absorbed.window.truncated,
              // 换话题后 window.entriesCursor 会是 null，不得用 ?? 把旧游标顶回去（与 snapshot / refresh 一致）。
              entriesCursor: absorbed.window.entriesCursor ?? null,
              topicSeq: absorbed.window.topicSeq ?? current.topicSeq,
            };
          });
        }
        const nextCursor = result?.prevCursor ?? null;
        // 本页即使全是隐藏内部记录（incoming.length === 0），只要还有 prevCursor 就必须继续向后翻页，不能提前中止补拉。
        if (!nextCursor || nextCursor === lastCursor) return;
        lastCursor = nextCursor;
        if (page === CATCH_UP_MAX_PAGES - 1) {
          exhaustedMaxPages = true;
          break;
        }
        path = catchUpPath(cid, 0, nextCursor);
      }
      if (exhaustedMaxPages) {
        const detail = await api<{
          entries: ThreadEntry[];
          truncated?: boolean;
          live?: LiveStateView | null;
          entriesCursor?: string | null;
          topicSeq?: number | null;
        }>(`/api/threads/${encodeURIComponent(cid)}`);
        if (store.get().threads.conversationId !== cid || store.get().session.activeBotId !== botId) return;
        const fallbackEntries = detail?.entries ?? [];
        seedSeenEntries(fallbackEntries);
        actions.threads((current) => {
          if (current.conversationId !== cid) return current;
          const absorbed = applyTranscriptFallbackWindow(
            current,
            {
              entries: fallbackEntries,
              truncated: Boolean(detail?.truncated),
              entriesCursor: detail?.entriesCursor ?? null,
              topicSeq: detail?.topicSeq,
            },
            Date.now(),
          );
          for (const item of absorbed.dropped) releaseTempMedia(item);
          if (absorbed.stale) return current;
          const nextEntries = entriesEquivalent(current.entries, absorbed.window.entries)
            ? current.entries
            : absorbed.window.entries;
          return {
            ...current,
            entries: nextEntries,
            truncated: absorbed.window.truncated,
            entriesCursor: absorbed.window.entriesCursor ?? null,
            topicSeq: absorbed.window.topicSeq ?? current.topicSeq,
            live: mergeLiveState(current.live, detail?.live ?? null),
          };
        });
      }
    } catch (err) {
      syncFailed = true;
      console.error('Failed to catch up the transcript after connect:', err);
    } finally {
      // 中途 `return`（切了会话 / 没有下一页）也要把提示收掉，不能把 syncing 卡死。
      settleBackgroundSync(sync, syncFailed);
    }
};

export async function refreshTranscript(input: {
  loadConversation: (botId: string) => Promise<void>;
  transcriptSeqRef: { current: number };
}): Promise<void> {
  const { loadConversation, transcriptSeqRef } = input;
    const state = store.get();
    const botId = state.session.activeBotId;
    const cid = state.threads.conversationId;
    if (!botId) return;
    if (!cid) {
      // 没有会话 id：转去整窗加载，那条路自己带 loading 骨架，不要再叠一条同步提示。
      await loadConversation(botId);
      return;
    }
    const seq = ++transcriptSeqRef.current;
    const isCurrent = () =>
      seq === transcriptSeqRef.current &&
      store.get().session.activeBotId === botId &&
      store.get().threads.conversationId === cid;
    const sync = beginBackgroundSync(cid);
    let syncFailed = false;
    try {
      const detail = await api<{
        entries: ThreadEntry[];
        truncated?: boolean;
        live: LiveStateView;
        entriesCursor?: string | null;
        topicSeq?: number | null;
      }>(`/api/threads/${encodeURIComponent(cid)}`);
      if (!isCurrent()) return;
      seedSeenEntries(detail.entries ?? []);
      actions.threads((threads) => {
        if (threads.conversationId !== cid) return threads;
        const absorbed = applyTranscriptTopicWindow(threads, {
          entries: detail.entries ?? [],
          truncated: Boolean(detail.truncated),
          entriesCursor: detail.entriesCursor ?? null,
          topicSeq: detail.topicSeq,
        }, Date.now());
        for (const item of absorbed.dropped) releaseTempMedia(item);
        const nextEntries = entriesEquivalent(threads.entries, absorbed.window.entries)
          ? threads.entries
          : absorbed.window.entries;
        return {
          ...threads,
          entries: nextEntries,
          truncated: absorbed.window.truncated,
          entriesCursor: absorbed.window.entriesCursor ?? null,
          topicSeq: absorbed.window.topicSeq ?? null,
          live: mergeLiveState(threads.live, detail.live ?? null),
        };
      });
    } catch (err) {
      syncFailed = true;
      console.error('Failed to refresh transcript after reconnect:', err);
    } finally {
      settleBackgroundSync(sync, syncFailed);
    }
}
