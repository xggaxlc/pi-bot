import type { ThreadEntry } from '../types';

/** 进程内展开的过程组明细内存 LRU 缓存（D281，锁屏/登出/切换清理时随 transcriptCache 同步清空）。 */
export const PROCESS_RANGE_CACHE_LIMIT = 64;

export interface CachedProcessRange {
  entries: ThreadEntry[];
  hasMore: boolean;
  nextFromSeq: number | null;
}

const rangeCache = new Map<string, CachedProcessRange>();

export function processRangeCacheKey(conversationId: string, startSeq: number, endSeq: number): string {
  return `${conversationId}\u0000${startSeq}\u0000${endSeq}`;
}

export function getCachedProcessRange(
  conversationId: string,
  startSeq: number,
  endSeq: number,
): CachedProcessRange | null {
  const key = processRangeCacheKey(conversationId, startSeq, endSeq);
  const hit = rangeCache.get(key);
  if (!hit) return null;
  rangeCache.delete(key);
  rangeCache.set(key, hit);
  return hit;
}

export function setCachedProcessRange(
  conversationId: string,
  startSeq: number,
  endSeq: number,
  value: CachedProcessRange,
): void {
  const key = processRangeCacheKey(conversationId, startSeq, endSeq);
  rangeCache.delete(key);
  rangeCache.set(key, value);
  while (rangeCache.size > PROCESS_RANGE_CACHE_LIMIT) {
    const oldest = rangeCache.keys().next().value;
    if (oldest === undefined) break;
    rangeCache.delete(oldest);
  }
}

export function evictProcessRangeCacheForConversation(conversationId: string | null | undefined): void {
  if (!conversationId) return;
  const prefix = `${conversationId}\u0000`;
  for (const key of Array.from(rangeCache.keys())) {
    if (key.startsWith(prefix)) rangeCache.delete(key);
  }
}

export function clearProcessRangeCache(): void {
  rangeCache.clear();
}
