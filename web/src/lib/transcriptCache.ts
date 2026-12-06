/**
 * 聊天窗口会话内内存 LRU 缓存（最近 8 个会话）：
 *
 * 切 Bot 时先瞬间渲染内存窗口，同时携带 `sinceSeq` 只向服务端拉取增量；
 * 不落盘到 IndexedDB / localStorage，锁定工作区或退出登录时立即清空。
 */
import type { ThreadEntry } from '../types';
import { onAuthRequired } from './auth';
import { clearProcessRangeCache, evictProcessRangeCacheForConversation } from './processRangeCache';

export const TRANSCRIPT_CACHE_MEMORY_LIMIT = 8;
export const TRANSCRIPT_CACHE_MEMORY_MAX_ENTRIES = 500;
const TEMP_ID_PREFIX = 'temp-';

export interface CachedTranscriptWindow {
  botId: string;
  conversationId: string;
  entries: ThreadEntry[];
  truncated: boolean;
  entriesCursor: string | null;
  topicSeq: number | null;
  updatedAt: number;
}

/**
 * 缓存只保存已落库的真实条目，剔除乐观占位气泡（`temp-` / `MAX_SAFE_INTEGER`）。
 * 不从数组头部静默裁切，以免破坏与 `entriesCursor` / `truncated` 的边界对齐（否则翻更早消息会丢段）。
 */
export function sanitizeEntriesForCache(entries: readonly ThreadEntry[]): ThreadEntry[] {
  return entries.filter(
    (entry) =>
      typeof entry.id === 'string' &&
      !entry.id.startsWith(TEMP_ID_PREFIX) &&
      typeof entry.seq === 'number' &&
      Number.isFinite(entry.seq) &&
      entry.seq < Number.MAX_SAFE_INTEGER,
  );
}

const memoryLru = new Map<string, CachedTranscriptWindow>();

export function getMemoryCachedTranscript(
  botId: string | null | undefined,
  conversationId: string | null | undefined,
): CachedTranscriptWindow | null {
  if (!botId || !conversationId) return null;
  const hit = memoryLru.get(conversationId);
  if (!hit || hit.botId !== botId || hit.entries.length === 0) return null;
  // 刷新 LRU 位置
  memoryLru.delete(conversationId);
  memoryLru.set(conversationId, hit);
  return hit;
}

export function putMemoryCachedTranscript(window: CachedTranscriptWindow): void {
  if (!window.botId || !window.conversationId) return;
  const sanitized = sanitizeEntriesForCache(window.entries);
  if (sanitized.length === 0) {
    memoryLru.delete(window.conversationId);
    return;
  }
  if (sanitized.length > TRANSCRIPT_CACHE_MEMORY_MAX_ENTRIES) {
    // 超过上限时不裁切头部写回，保留先前与 entriesCursor/truncated 对齐的快照。
    return;
  }
  const normalized: CachedTranscriptWindow = {
    botId: window.botId,
    conversationId: window.conversationId,
    entries: sanitized,
    truncated: Boolean(window.truncated),
    entriesCursor: window.entriesCursor ?? null,
    topicSeq: typeof window.topicSeq === 'number' ? window.topicSeq : null,
    updatedAt: window.updatedAt || Date.now(),
  };
  memoryLru.delete(window.conversationId);
  memoryLru.set(window.conversationId, normalized);
  while (memoryLru.size > TRANSCRIPT_CACHE_MEMORY_LIMIT) {
    const oldestKey = memoryLru.keys().next().value;
    if (oldestKey === undefined) break;
    memoryLru.delete(oldestKey);
  }
}

export function clearTranscriptMemoryCache(): void {
  memoryLru.clear();
  clearProcessRangeCache();
}

// 锁屏 / 退出登录时清空（由本模块注册，`lib/auth` 不反向 import 这里 —— 依赖方向只留「缓存 → auth」）。
onAuthRequired(clearTranscriptMemoryCache);

export function evictCachedTranscript(conversationId: string | null | undefined): void {
  if (!conversationId) return;
  memoryLru.delete(conversationId);
  evictProcessRangeCacheForConversation(conversationId);
}
