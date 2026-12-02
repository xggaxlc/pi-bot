/**
 * Project thread entries for the web client (D264):
 * - drop `thinking` body from list/window/SSE payloads and leave `thinkingChars`;
 * - drop non-dispatch `tool` output (`role === 'tool' && !isDispatch`) and `app.compaction` summary text
 *   from list/window/SSE payloads and leave `textChars`;
 * - keep compact `toolArgs` (<= 2000 chars) inline for immediate display, and omit oversized `toolArgs` leaving
 *   `toolArgsChars` + a compact `toolArgsPreview` (for row labels and one-line summaries) so `/content` can
 *   load full parameters on demand.
 *
 * 参数长度只算一次：`projectClientThreadEntry` 会对同一条 entry 反复投影（列表 / 窗口 / SSE 各一遍），
 * 按 `toolArgs` 对象身份缓存序列化长度，热路径不再重复 `JSON.stringify`（#567 P2）。
 *
 * Internal reads (`platform.transcript`, memory, unread scans) keep the full bodies.
 */
import type { ThreadEntry } from '../contracts/thread.js';
import { serializedToolArgsChars } from './live-view-entry-helpers.js';

const INLINE_TOOL_ARGS_MAX_CHARS = 2000;
const PREVIEW_STRING_MAX_CHARS = 160;
const PREVIEW_MAX_BYTES = 600;

const PREVIEW_SCALAR_KEYS = [
  'machine',
  'workdir',
  'timeout',
  'action',
  'mode',
  'kind',
  'continueId',
  'runId',
  'taskId',
  'id',
  'to',
  'agent',
  'model',
  'scope',
  'enabled',
  'uninstall',
  'path',
  'newPath',
  'pattern',
  'query',
  'url',
  'title',
  'name',
  'reason',
  'offset',
  'limit',
  'command',
  'spec',
  'text',
  'prompt',
  'code',
] as const;

function clipPreviewString(raw: string, key: string): string {
  const source = key === 'code'
    ? (raw.split('\n').map((l) => l.trim()).find(Boolean) ?? '')
    : raw;
  const compact = source.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  return compact.length > PREVIEW_STRING_MAX_CHARS
    ? `${compact.slice(0, PREVIEW_STRING_MAX_CHARS - 1)}…`
    : compact;
}

/** 从超长入参中提取标量摘要，绝不携带完整大文本；保留给前端用于动作细分与单行预览。 */
function buildToolArgsPreview(args: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!args) return undefined;
  const out: Record<string, unknown> = {};
  let approxChars = 2;
  for (const key of PREVIEW_SCALAR_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) continue;
    const raw = args[key];
    let val: string | number | boolean | undefined;
    if (typeof raw === 'string') {
      const clipped = clipPreviewString(raw, key);
      if (clipped) val = clipped;
    } else if (typeof raw === 'number' && Number.isFinite(raw)) {
      val = raw;
    } else if (typeof raw === 'boolean') {
      val = raw;
    }
    if (val === undefined) continue;
    const cost = key.length + String(val).length + 6;
    if (approxChars + cost > PREVIEW_MAX_BYTES && Object.keys(out).length > 0) continue;
    out[key] = val;
    approxChars += cost;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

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
    const preview = buildToolArgsPreview(entry.toolArgs);
    next.toolArgsChars = argsChars;
    if (preview) next.toolArgsPreview = preview;
    else delete next.toolArgsPreview;
    delete next.toolArgs;
    delete next.toolArgsTruncated;
  } else if (unserializableArgs) {
    next.toolArgsTruncated = true;
    delete next.toolArgs;
    delete next.toolArgsChars;
    delete next.toolArgsPreview;
  }

  return next;
}

export function projectClientThreadEntries(entries: readonly ThreadEntry[]): ThreadEntry[] {
  return entries.map(projectClientThreadEntry);
}
