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
import {
  isProcessThreadEntry,
  type ProcessGroupToolSample,
  type ThreadEntry,
} from '../contracts/thread.js';
import { serializedToolArgsChars } from './live-view-entry-helpers.js';

export const PROCESS_FOLD_MIN_ENTRIES = 4;
const PROCESS_TOOL_SAMPLE_CAP = 16;

const TOOL_ARTIFACT_ROLES: Readonly<Record<string, ThreadEntry['role']>> = {
  send_file: 'bot-file',
  report_to_user: 'work-progress',
  request_secret: 'secret-request',
};

const ROUTINE_SCHEDULE_FIELDS = [
  'title',
  'prompt',
  'kind',
  'cronExpr',
  'every',
  'at',
  'timezone',
  'deleteAfterRun',
  'context',
  'deliver',
] as const;

function strPreviewArg(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  return typeof val === 'string' ? val.trim() : '';
}

/**
 * 从入参中只保留 `getToolLabel` 细化标签所需的极小标量字段（其余参数全部丢弃），
 * 确保 `process-summary.toolSamples` 每项几十字节即可准确展示中文标签。
 */
export function extractContextualToolPreview(
  toolName: string,
  args?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!args) return undefined;
  switch (toolName) {
    case 'spawn_subagent': {
      const continueId = strPreviewArg(args, 'continueId');
      return continueId ? { continueId: continueId.slice(0, 64) } : undefined;
    }
    case 'memory':
    case 'todo_update':
    case 'platform': {
      const action = strPreviewArg(args, 'action');
      return action ? { action } : undefined;
    }
    case 'memory_files': {
      const command = strPreviewArg(args, 'command');
      return command ? { command } : undefined;
    }
    case 'message_task': {
      const mode = strPreviewArg(args, 'mode');
      return mode ? { mode } : undefined;
    }
    case 'report_to_user': {
      const kind = strPreviewArg(args, 'kind');
      return kind ? { kind } : undefined;
    }
    case 'ext_manage': {
      if (args.uninstall === true) return { uninstall: true };
      if (args.enabled === true || args.enabled === false) return { enabled: args.enabled };
      if (args.config !== undefined) return { config: true };
      return undefined;
    }
    case 'routine_update': {
      if (typeof args.enabled !== 'boolean') return undefined;
      const hasOther = ROUTINE_SCHEDULE_FIELDS.some((k) => args[k] !== undefined);
      return hasOther ? undefined : { enabled: args.enabled };
    }
    default:
      return undefined;
  }
}

/**
 * 与前端 `computeProcessGroupDurationMs` 同口径：合并并行重叠 `[startedAt, startedAt + durationMs]` 区间，
 * 累加无 `startedAt` 的耗时。
 */
export function computeProcessSummaryDurationMs(entries: readonly ThreadEntry[]): number | undefined {
  const intervals: Array<[number, number]> = [];
  let unplacedMs = 0;
  let hasAny = false;

  for (const entry of entries) {
    const rawDuration =
      entry.role === 'tool'
        ? (entry.durationMs ?? entry.telemetry?.durationMs)
        : entry.role === 'assistant'
          ? entry.telemetry?.durationMs
          : undefined;
    if (typeof rawDuration !== 'number' || !Number.isFinite(rawDuration) || rawDuration < 0) continue;
    hasAny = true;
    const startedAt = entry.startedAt;
    if (typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0) {
      intervals.push([startedAt, startedAt + rawDuration]);
    } else {
      unplacedMs += rawDuration;
    }
  }

  if (!hasAny) return undefined;

  let mergedMs = 0;
  if (intervals.length > 0) {
    intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let [curStart, curEnd] = intervals[0]!;
    for (let i = 1; i < intervals.length; i += 1) {
      const [nextStart, nextEnd] = intervals[i]!;
      if (nextStart <= curEnd) {
        if (nextEnd > curEnd) curEnd = nextEnd;
      } else {
        mergedMs += curEnd - curStart;
        curStart = nextStart;
        curEnd = nextEnd;
      }
    }
    mergedMs += curEnd - curStart;
  }

  return Math.round(mergedMs + unplacedMs);
}

function buildProcessSummaryEntry(run: readonly ThreadEntry[]): ThreadEntry {
  let startSeq = run[0]!.seq;
  let endSeq = run[0]!.seq;
  let firstTs = 0;
  let thinkingCount = 0;
  let toolCount = 0;
  let failedCount = 0;
  const seenSamples = new Set<string>();
  const toolSamples: ProcessGroupToolSample[] = [];

  for (const entry of run) {
    if (entry.seq < startSeq) startSeq = entry.seq;
    if (entry.seq > endSeq) endSeq = entry.seq;
    if (firstTs === 0 && entry.ts > 0) firstTs = entry.ts;
    if (entry.role === 'assistant') {
      thinkingCount += 1;
    } else if (entry.role === 'tool') {
      toolCount += 1;
      if (entry.failed || (entry as { isError?: boolean }).isError === true) failedCount += 1;
      const toolName = (entry.toolName ?? '').trim();
      if (toolName && toolSamples.length < PROCESS_TOOL_SAMPLE_CAP) {
        const preview = extractContextualToolPreview(toolName, entry.toolArgs ?? entry.toolArgsPreview);
        const sampleKey = `${toolName}\u0000${preview ? JSON.stringify(preview) : ''}`;
        if (!seenSamples.has(sampleKey)) {
          seenSamples.add(sampleKey);
          toolSamples.push(preview ? { toolName, toolArgsPreview: preview } : { toolName });
        }
      }
    }
  }

  const durationMs = computeProcessSummaryDurationMs(run);
  return {
    id: `pg:${startSeq}-${endSeq}`,
    conversationId: run[0]!.conversationId,
    kind: 'app.process-summary',
    role: 'process-summary',
    text: '',
    ts: firstTs,
    seq: endSeq,
    processSummary: {
      startSeq,
      endSeq,
      thinkingCount,
      toolCount,
      failedCount,
      ...(durationMs !== undefined ? { durationMs } : {}),
      toolSamples,
    },
  };
}

/**
 * 将客户端列表中连续的中间过程条目（长度 >= `minRunLength`）折叠为轻量 `process-summary` 摘要，
 * 展开时再通过区间接口按需补拉（D281）。紧邻 `bot-file`/`work-progress`/`secret-request` 的对应工具结果
 * 保持不折入新组，确保前端 `alignSendFileEntries` 可将其对齐到产物前合并。
 */
export function foldClientProcessEntries(
  entries: readonly ThreadEntry[],
  options?: { minRunLength?: number },
): ThreadEntry[] {
  const minRunLength = options?.minRunLength ?? PROCESS_FOLD_MIN_ENTRIES;
  if (entries.length < minRunLength) return entries.slice();

  const out: ThreadEntry[] = [];
  let run: ThreadEntry[] = [];

  const flushRun = () => {
    if (run.length === 0) return;
    if (run.length >= minRunLength) {
      out.push(buildProcessSummaryEntry(run));
    } else {
      out.push(...run);
    }
    run = [];
  };

  for (const entry of entries) {
    if (isProcessThreadEntry(entry)) {
      if (run.length === 0 && entry.role === 'tool' && !entry.failed && entry.toolName) {
        const targetRole = TOOL_ARTIFACT_ROLES[entry.toolName];
        const prev = out[out.length - 1];
        if (targetRole && prev?.role === targetRole) {
          out.push(entry);
          continue;
        }
      }
      if (run.length > 0 && run[0]!.conversationId !== entry.conversationId) {
        flushRun();
      }
      run.push(entry);
    } else {
      flushRun();
      out.push(entry);
    }
  }

  flushRun();
  return out;
}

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

export function projectClientThreadEntries(
  entries: readonly ThreadEntry[],
  options?: { foldProcess?: boolean },
): ThreadEntry[] {
  if (!options?.foldProcess) {
    return entries.map(projectClientThreadEntry);
  }
  return foldClientProcessEntries(entries).map((entry) =>
    entry.role === 'process-summary' ? entry : projectClientThreadEntry(entry),
  );
}
