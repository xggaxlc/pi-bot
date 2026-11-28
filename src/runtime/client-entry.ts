/**
 * Project thread entries for the web client (D264): drop the thinking body from list/window/SSE
 * payloads and leave a length marker so the UI can still show the card and fetch the body on expand.
 *
 * Internal reads (`platform.transcript`, memory, unread scans) keep the full `thinking` field.
 */
import type { ThreadEntry } from '../contracts/thread.js';

export function projectClientThreadEntry(entry: ThreadEntry): ThreadEntry {
  const thinking = typeof entry.thinking === 'string' ? entry.thinking.trim() : '';
  if (!thinking) {
    if (entry.thinking === undefined) return entry;
    const next = { ...entry };
    delete next.thinking;
    return next;
  }
  const next: ThreadEntry = { ...entry, thinkingChars: thinking.length };
  delete next.thinking;
  return next;
}

export function projectClientThreadEntries(entries: readonly ThreadEntry[]): ThreadEntry[] {
  return entries.map(projectClientThreadEntry);
}
