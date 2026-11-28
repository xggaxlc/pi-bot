import type { ThreadEntry } from '../types';

/**
 * Whether a chat entry has a thinking card to show (D264).
 *
 * List / window / SSE projections omit the thinking body and send `thinkingChars` instead.
 * Live `partialThinking` and already-fetched bodies still use `thinking`. Either one counts.
 */
export function entryHasThinking(entry: Pick<ThreadEntry, 'thinking' | 'thinkingChars'>): boolean {
  if (typeof entry.thinking === 'string' && entry.thinking.trim().length > 0) return true;
  return typeof entry.thinkingChars === 'number' && Number.isFinite(entry.thinkingChars) && entry.thinkingChars > 0;
}

export function thinkingPath(conversationId: string, entryId: string): string {
  return `/api/threads/${encodeURIComponent(conversationId)}/entries/${encodeURIComponent(entryId)}/thinking`;
}
