/**
 * Project thread entries for the web client (D264):
 * - drop `thinking` body from list/window/SSE payloads and leave `thinkingChars`;
 * - drop non-dispatch `tool` output (`role === 'tool' && !isDispatch`) and `app.compaction` summary text
 *   from list/window/SSE payloads and leave `textChars`;
 * - keep compact `toolArgs` (<= 2000 chars) inline for immediate display, and omit oversized `toolArgs` leaving
 *   `toolArgsChars` so `/content` can load them on demand.
 *
 * Internal reads (`platform.transcript`, memory, unread scans) keep the full bodies.
 */
import type { ThreadEntry } from '../contracts/thread.js';

const INLINE_TOOL_ARGS_MAX_CHARS = 2000;

function serializedArgsLength(args: Record<string, unknown> | undefined): number {
  if (!args || Object.keys(args).length === 0) return 0;
  try {
    return JSON.stringify(args).length;
  } catch {
    return 0;
  }
}

export function projectClientThreadEntry(entry: ThreadEntry): ThreadEntry {
  const thinking = typeof entry.thinking === 'string' ? entry.thinking.trim() : '';
  const omitThinking = entry.thinking !== undefined;
  const shouldOmitText =
    ((entry.role === 'tool' && !entry.isDispatch) || entry.kind === 'app.compaction') &&
    typeof entry.text === 'string' &&
    entry.text.trim().length > 0;
  const argsChars = serializedArgsLength(entry.toolArgs);
  const shouldOmitToolArgs = argsChars > INLINE_TOOL_ARGS_MAX_CHARS;

  if (!omitThinking && !shouldOmitText && !shouldOmitToolArgs) {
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

  if (shouldOmitToolArgs) {
    next.toolArgsChars = argsChars;
    delete next.toolArgs;
  }

  return next;
}

export function projectClientThreadEntries(entries: readonly ThreadEntry[]): ThreadEntry[] {
  return entries.map(projectClientThreadEntry);
}
