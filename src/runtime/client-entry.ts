/**
 * Project thread entries for the web client (D264):
 * - drop `thinking` body from list/window/SSE payloads and leave `thinkingChars`;
 * - drop non-dispatch `tool` output (`role === 'tool' && !isDispatch`) and `app.compaction` summary text
 *   from list/window/SSE payloads and leave `textChars`;
 * - keep compact `toolArgs` (<= 2000 chars) inline for immediate display, and omit oversized `toolArgs` leaving
 *   `toolArgsChars` so `/content` can load them on demand.
 *
 * 参数长度只算一次：`projectClientThreadEntry` 会对同一条 entry 反复投影（列表 / 窗口 / SSE 各一遍），
 * 按 `toolArgs` 对象身份缓存序列化长度，热路径不再重复 `JSON.stringify`（#567 P2）。
 *
 * Internal reads (`platform.transcript`, memory, unread scans) keep the full bodies.
 */
import type { ThreadEntry } from '../contracts/thread.js';
import { serializedToolArgsChars } from './live-view-entry-helpers.js';

const INLINE_TOOL_ARGS_MAX_CHARS = 2000;

const argsLengthCache = new WeakMap<object, number>();

function serializedArgsLength(args: Record<string, unknown> | undefined): number {
  if (!args || Object.keys(args).length === 0) return 0;
  const cached = argsLengthCache.get(args);
  if (cached !== undefined) return cached;
  const length = serializedToolArgsChars(args);
  argsLengthCache.set(args, length);
  return length;
}

export function projectClientThreadEntry(entry: ThreadEntry): ThreadEntry {
  const thinking = typeof entry.thinking === 'string' ? entry.thinking.trim() : '';
  const omitThinking = entry.thinking !== undefined;
  const shouldOmitText =
    ((entry.role === 'tool' && !entry.isDispatch) || entry.kind === 'app.compaction') &&
    typeof entry.text === 'string' &&
    entry.text.trim().length > 0;
  const argsChars = serializedArgsLength(entry.toolArgs);
  // 0 = 有参数但序列化失败（循环引用等）：值发不出去，但仍要让前端知道「这条可以按需补拉」，
  // 否则前端会把它当成「没有参数」静默留空（#567 P2）。
  const unserializableArgs = Boolean(entry.toolArgs) && argsChars === 0;
  const shouldOmitToolArgs = argsChars > INLINE_TOOL_ARGS_MAX_CHARS;

  if (!omitThinking && !shouldOmitText && !shouldOmitToolArgs && !unserializableArgs) {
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
    delete next.toolArgsTruncated;
  } else if (unserializableArgs) {
    next.toolArgsTruncated = true;
    delete next.toolArgs;
    delete next.toolArgsChars;
  }

  return next;
}

export function projectClientThreadEntries(entries: readonly ThreadEntry[]): ThreadEntry[] {
  return entries.map(projectClientThreadEntry);
}
