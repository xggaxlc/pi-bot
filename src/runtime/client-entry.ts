/**
 * Project thread entries for the web client (D264):
 * - drop `thinking` body from list/window/SSE payloads and leave `thinkingChars`;
 * - drop non-dispatch `tool` output (`role === 'tool' && !isDispatch`) and `app.compaction` summary text
 *   from list/window/SSE payloads and leave `textChars`.
 *
 * Internal reads (`platform.transcript`, memory, unread scans) keep the full bodies.
 */
import type { ThreadEntry } from '../contracts/thread.js';

export function projectClientThreadEntry(entry: ThreadEntry): ThreadEntry {
  const thinking = typeof entry.thinking === 'string' ? entry.thinking.trim() : '';
  const omitThinking = entry.thinking !== undefined;
  const shouldOmitText =
    ((entry.role === 'tool' && !entry.isDispatch) || entry.kind === 'app.compaction') &&
    typeof entry.text === 'string' &&
    entry.text.trim().length > 0;

  if (!omitThinking && !shouldOmitText) {
    return entry;
  }

  const next: ThreadEntry = { ...entry };
  if (thinking) {
    next.thinkingChars = thinking.length;
    delete next.thinking;
  } else if (omitThinking) {
    delete next.thinking;
  }

  if (shouldOmitText) {
    next.textChars = entry.text.trim().length;
    next.text = '';
  }

  return next;
}

export function projectClientThreadEntries(entries: readonly ThreadEntry[]): ThreadEntry[] {
  return entries.map(projectClientThreadEntry);
}
