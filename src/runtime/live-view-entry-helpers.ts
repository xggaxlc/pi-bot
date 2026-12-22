import type {
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
  WorkDecisionOption,
  WorkDecisionQuestion,
  WorkProgressKind,
} from '../domain/types.js';
import { WORK_PROGRESS_KINDS } from '../domain/types.js';
import type { EntryTelemetry, ExtCardView, UiBlock } from '../contracts/extensions.js';
import type { SecretRequestView } from '../contracts/secrets.js';
import type { ThreadEntry, ThreadNestedCall } from '../contracts/thread.js';
import {
  cacheHitRatioOf,
  cacheReadTokensOf,
  effectiveOutputTokens,
  promptTokensOf,
  tokensPerSecondOf,
  ttftMsOf,
  type AssistantMessageLike,
  type DecodeTimingResolver,
} from './stream-timing.js';
import { MAX_DECODE_SPEED, MIN_DECODE_DURATION_MS } from './stream-usage.js';

const LIVE_TOOL_ARG_MAX_CHARS = 4000;

export interface ExtractedToolCall {
  callId: string;
  name: string;
  args?: Record<string, unknown>;
}

/**
 * Extract `toolCall` blocks from an assistant message `content` array (`AssistantMessage.content`).
 * Only retains plain non-empty objects as `args`.
 */
export function extractAssistantToolCalls(content: unknown): ExtractedToolCall[] {
  if (!Array.isArray(content)) return [];
  const calls: ExtractedToolCall[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const item = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
    if (item.type !== 'toolCall' || typeof item.id !== 'string' || !item.id) continue;
    const rawArgs = item.arguments;
    const args =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) && Object.keys(rawArgs).length > 0
        ? (rawArgs as Record<string, unknown>)
        : undefined;
    calls.push({
      callId: item.id,
      name: typeof item.name === 'string' ? item.name : '',
      ...(args ? { args } : {}),
    });
  }
  return calls;
}

/**
 * 裁剪一次实时预览参数时的「是否裁过」标记。**提示语绝不能塞进参数值里**：前端会把参数当原文展示与复制，
 * 内嵌的「…（共 N 字符）」会被用户当成真实输入复制走（reviewer #567 P2）。截断只靠 `truncated` 标记 + `chars`
 * 数字告诉前端「这不是完整值，去 `/content` 补」。
 */
interface TrimState {
  truncated: boolean;
}

function trimLiveArgValue(value: unknown, state: TrimState, depth = 0): unknown {
  if (typeof value === 'string') {
    if (value.length <= LIVE_TOOL_ARG_MAX_CHARS) return value;
    state.truncated = true;
    return value.slice(0, LIVE_TOOL_ARG_MAX_CHARS);
  }
  if (depth >= 3 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    if (value.length > 50) state.truncated = true;
    return value.slice(0, 50).map((item) => trimLiveArgValue(item, state, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = trimLiveArgValue(v, state, depth + 1);
  }
  return out;
}

export interface SanitizedLiveToolArgs {
  /** 预览参数（可能被裁剪，裁剪与否看 `truncated`）。空参数时省略。 */
  args?: Record<string, unknown>;
  /** 这份预览被裁剪过：调用方必须把它标记给前端，前端不得当完整值展示/复制。 */
  truncated: boolean;
  /** 完整参数的序列化长度（字符），供前端提示「共 N 字符」；无法序列化时为 0。 */
  chars: number;
}

/** 序列化长度：`JSON.stringify` 失败（循环引用等）返回 0，调用方按「不知道长度」处理。 */
export function serializedToolArgsChars(args: Record<string, unknown> | undefined): number {
  if (!args || Object.keys(args).length === 0) return 0;
  try {
    const json = JSON.stringify(args);
    return typeof json === 'string' ? json.length : 0;
  } catch {
    return 0;
  }
}

export function sanitizeLiveToolArgs(
  args: Record<string, unknown> | undefined,
): SanitizedLiveToolArgs {
  if (!args || Object.keys(args).length === 0) return { truncated: false, chars: 0 };
  const chars = serializedToolArgsChars(args);
  const state: TrimState = { truncated: false };
  const trimmed = trimLiveArgValue(args, state, 0) as Record<string, unknown>;
  return { args: trimmed, truncated: state.truncated, chars };
}

export interface ToolCallArgsCacheStats {
  /** 当前占用的字节数（按序列化长度估）。 */
  bytes: number;
  conversations: number;
  calls: number;
  /** 因为单条太大 / 无法计量而没有进缓存的次数。 */
  skipped: number;
}

export interface ToolCallArgsCache {
  remember(conversationId: string, calls: ReadonlyArray<{ callId: string; args?: Record<string, unknown> }>): void;
  get(conversationId: string, callId: string): Record<string, unknown> | undefined;
  stats(): ToolCallArgsCacheStats;
}

export interface ToolCallArgsCacheOptions {
  /** 整份缓存的字节预算，默认 32MB。 */
  maxBytes?: number;
  /** 单条上限，默认 2MB：超过就不缓存，避免一条超大参数把整份缓存冲掉。 */
  maxEntryBytes?: number;
  /** 计量函数，默认 `JSON.stringify(...).length`；单测可注入。 */
  measure?: (args: Record<string, unknown>) => number;
}

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024;

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * `toolCallId` -> `ToolCall.arguments` 的进程级缓存（实时视图给运行中的工具补参数用）。
 *
 * 三条边界，改的时候别退回去（reviewer #567 P2）：
 * 1. **字节预算**：只按「会话数 × 条数」限流的话，400 条 × 500 会话的超大参数照样能把内存打满；
 * 2. **真 LRU**：`get` 命中要刷新顺序，`remember` 也要刷新会话，否则热会话会被冷会话挤掉；
 * 3. **单条降级**：一条参数超过 `maxEntryBytes`（默认 2MB）就不进缓存——宁可这次实时预览没有参数
 *    （前端会提示可按需补拉），也不让一条巨参数把整份缓存清空。
 */
export function createToolCallArgsCache(
  maxConversations = 500,
  maxCallsPerConversation = 400,
  options: ToolCallArgsCacheOptions = {},
): ToolCallArgsCache {
  const maxBytes = positiveOr(options.maxBytes, DEFAULT_MAX_BYTES);
  const maxEntryBytes = positiveOr(options.maxEntryBytes, DEFAULT_MAX_ENTRY_BYTES);
  const measure = options.measure ?? serializedToolArgsChars;
  // 同一次转录读出来的 args 对象会被反复 warm：按对象身份记长度，避免每次重新 stringify。
  const measured = new WeakMap<object, number>();
  const bytesOf = (args: Record<string, unknown>): number => {
    const hit = measured.get(args);
    if (hit !== undefined) return hit;
    const value = measure(args);
    const normalized = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    measured.set(args, normalized);
    return normalized;
  };

  const byConversation = new Map<string, Map<string, { args: Record<string, unknown>; bytes: number }>>();
  let totalBytes = 0;
  let skipped = 0;

  const dropCall = (conversationId: string, callId: string): boolean => {
    const entries = byConversation.get(conversationId);
    const hit = entries?.get(callId);
    if (!entries || !hit) return false;
    entries.delete(callId);
    totalBytes -= hit.bytes;
    if (entries.size === 0) byConversation.delete(conversationId);
    return true;
  };

  /** 淘汰最旧（LRU 队首）会话里最旧的一条。 */
  const evictOldestCall = (): boolean => {
    for (const [conversationId, entries] of byConversation) {
      const oldestCallId = entries.keys().next().value;
      if (oldestCallId === undefined) {
        byConversation.delete(conversationId);
        continue;
      }
      return dropCall(conversationId, oldestCallId);
    }
    return false;
  };

  const touchConversation = (conversationId: string): Map<string, { args: Record<string, unknown>; bytes: number }> => {
    const existing = byConversation.get(conversationId);
    if (existing) {
      byConversation.delete(conversationId);
      byConversation.set(conversationId, existing);
      return existing;
    }
    const fresh = new Map<string, { args: Record<string, unknown>; bytes: number }>();
    byConversation.set(conversationId, fresh);
    return fresh;
  };

  return {
    remember(conversationId, calls) {
      let entries: Map<string, { args: Record<string, unknown>; bytes: number }> | undefined;
      for (const call of calls) {
        if (!call.callId || !call.args || Object.keys(call.args).length === 0) continue;
        const bytes = bytesOf(call.args);
        if (bytes <= 0 || bytes > maxEntryBytes || bytes > maxBytes) {
          skipped += 1;
          // 以前缓过同 id 的旧值就一并清掉，避免「小值残留 + 大值不缓存」两条路给出不同答案。
          if (dropCall(conversationId, call.callId)) entries = byConversation.get(conversationId);
          continue;
        }
        entries = entries ?? touchConversation(conversationId);
        const previous = entries.get(call.callId);
        if (previous) {
          entries.delete(call.callId);
          totalBytes -= previous.bytes;
        }
        entries.set(call.callId, { args: call.args, bytes });
        totalBytes += bytes;
        while (entries.size > maxCallsPerConversation) {
          const oldestCallId = entries.keys().next().value;
          if (oldestCallId === undefined) break;
          const dropped = entries.get(oldestCallId);
          entries.delete(oldestCallId);
          if (dropped) totalBytes -= dropped.bytes;
        }
      }
      while (byConversation.size > maxConversations || totalBytes > maxBytes) {
        if (!evictOldestCall()) break;
      }
    },

    get(conversationId, callId) {
      if (!callId) return undefined;
      const entries = byConversation.get(conversationId);
      const hit = entries?.get(callId);
      if (!entries || !hit) return undefined;
      // 命中即刷新：会话与条目都挪到队尾，热数据不会被冷数据先淘汰。
      byConversation.delete(conversationId);
      byConversation.set(conversationId, entries);
      entries.delete(callId);
      entries.set(callId, hit);
      return hit.args;
    },

    stats() {
      let calls = 0;
      for (const entries of byConversation.values()) calls += entries.size;
      return { bytes: totalBytes, conversations: byConversation.size, calls, skipped };
    },
  };
}

export interface EntryBase {
  id: string;
  conversationId: string;
  kind: string;
  ts: number;
  seq: number;
  taskId: string | undefined;
}

export function formatExtCardEntry(
  base: EntryBase,
  rawData: unknown,
  extCardOf?: (cardId: string) => ExtCardView | undefined,
): ThreadEntry | undefined {
  const data = (rawData ?? {}) as {
    cardId?: unknown;
    extId?: unknown;
    title?: unknown;
    blocks?: unknown;
    closeOnUserMessage?: unknown;
    at?: unknown;
  };
  const cardId = typeof data.cardId === 'string' && data.cardId.trim() ? data.cardId.trim() : base.id;
  const projected = extCardOf?.(cardId);
  if (projected) {
    return {
      ...base,
      role: 'ext-card',
      text: projected.title || projected.resolvedText || '',
      extCard: projected,
    };
  }
  const extId = typeof data.extId === 'string' ? data.extId : '';
  const blocks = Array.isArray(data.blocks) ? (data.blocks as UiBlock[]) : [];
  if (!extId && blocks.length === 0) return undefined;
  const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : undefined;
  const fallback: ExtCardView = {
    cardId,
    extId,
    conversationId: base.conversationId,
    ...(title ? { title } : {}),
    status: 'closed',
    blocks,
    ...(data.closeOnUserMessage === true ? { closeOnUserMessage: true } : {}),
    closedReason: 'extension_unavailable',
    updatedAt: typeof data.at === 'number' ? data.at : base.ts,
  };
  return {
    ...base,
    role: 'ext-card',
    text: title || '',
    extCard: fallback,
  };
}

export function extractEntryTelemetry(
  message: AssistantMessageLike & { content?: unknown; model?: unknown; provider?: unknown },
  persisted?: Pick<EntryTelemetry, 'ttftMs' | 'tokensPerSecond' | 'durationMs' | 'thinkingDurationMs' | 'toolCallCount'>,
  decodeTiming?: DecodeTimingResolver,
): EntryTelemetry | undefined {
  const out: EntryTelemetry = {};
  const usage = message.usage;
  if (usage) {
    const inputTokens = promptTokensOf(usage);
    if (inputTokens > 0) out.inputTokens = inputTokens;
    const outputTokens = effectiveOutputTokens(usage);
    if (outputTokens > 0) out.outputTokens = outputTokens;
    const cacheReadTokens = cacheReadTokensOf(usage);
    if (cacheReadTokens > 0) out.cacheReadTokens = cacheReadTokens;
    const cacheHitRatio = cacheHitRatioOf(usage);
    if (cacheHitRatio !== undefined) out.cacheHitRatio = cacheHitRatio;
  }

  const ttftMs = ttftMsOf(message, decodeTiming) ?? persisted?.ttftMs;
  if (typeof ttftMs === 'number' && Number.isFinite(ttftMs) && ttftMs > 0) {
    out.ttftMs = Math.round(ttftMs);
  }
  const tokensPerSecond = tokensPerSecondOf(message, decodeTiming) ?? persisted?.tokensPerSecond;
  if (typeof tokensPerSecond === 'number' && Number.isFinite(tokensPerSecond) && tokensPerSecond > 0) {
    out.tokensPerSecond = Math.round(tokensPerSecond * 10) / 10;
  }
  const resolvedTiming = decodeTiming?.(message);
  const timingDurationMs =
    resolvedTiming && typeof resolvedTiming === 'object' && typeof resolvedTiming.durationMs === 'number'
      ? resolvedTiming.durationMs
      : undefined;
  const durationMs =
    typeof message.durationMs === 'number' && Number.isFinite(message.durationMs) && message.durationMs > 0
      ? message.durationMs
      : typeof timingDurationMs === 'number' && Number.isFinite(timingDurationMs) && timingDurationMs > 0
        ? timingDurationMs
        : persisted?.durationMs;
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    out.durationMs = Math.round(durationMs);
  }
  const hasThinkingBlock =
    Array.isArray(message.content) &&
    (message.content as Array<{ type?: unknown; thinking?: unknown }>).some(
      (b) => b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim().length > 0,
    );
  const firstTextMs =
    resolvedTiming && typeof resolvedTiming === 'object' && typeof resolvedTiming.firstTextMs === 'number'
      ? resolvedTiming.firstTextMs
      : undefined;
  const rawThinkingDurationMs =
    hasThinkingBlock && typeof firstTextMs === 'number' && Number.isFinite(firstTextMs) && firstTextMs > 0
      ? firstTextMs
      : persisted?.thinkingDurationMs;
  if (
    typeof rawThinkingDurationMs === 'number' &&
    Number.isFinite(rawThinkingDurationMs) &&
    rawThinkingDurationMs > 0
  ) {
    out.thinkingDurationMs =
      out.durationMs !== undefined ? Math.min(Math.round(rawThinkingDurationMs), out.durationMs) : Math.round(rawThinkingDurationMs);
  }
  if (typeof message.model === 'string' && message.model.trim()) {
    out.model = message.model.trim();
  }
  if (typeof message.provider === 'string' && message.provider.trim()) {
    out.provider = message.provider.trim();
  }
  if (Array.isArray(message.content)) {
    const count = (message.content as Array<{ type?: unknown }>).filter((b) => b?.type === 'toolCall').length;
    if (count > 0) out.toolCallCount = count;
  }
  if (out.toolCallCount === undefined && typeof persisted?.toolCallCount === 'number' && persisted.toolCallCount > 0) {
    out.toolCallCount = persisted.toolCallCount;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export function projectDecisionOptions(raw: unknown): WorkDecisionOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return (raw as Array<{ id?: unknown; label?: unknown; description?: unknown; recommended?: unknown }>)
    .filter((option) => option && typeof option.id === 'string' && typeof option.label === 'string')
    .map((option) => {
      const description = typeof option.description === 'string' ? option.description.trim() : '';
      return {
        id: String(option.id),
        label: String(option.label),
        ...(description ? { description } : {}),
        ...(option.recommended === true ? { recommended: true as const } : {}),
      };
    });
}

export function projectDecisionQuestions(raw: unknown): WorkDecisionQuestion[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const questions = (
    raw as Array<{
      id?: unknown;
      prompt?: unknown;
      options?: unknown;
      multiSelect?: unknown;
      allowCustom?: unknown;
    }>
  )
    .filter((q) => q && typeof q.id === 'string' && typeof q.prompt === 'string')
    .map((q) => ({
      id: String(q.id),
      prompt: String(q.prompt),
      options: projectDecisionOptions(q.options) ?? [],
      ...(q.multiSelect === true ? { multiSelect: true } : {}),
      ...(q.allowCustom === true ? { allowCustom: true } : {}),
    }));
  return questions.length > 0 ? questions : undefined;
}

export function formatWorkProgressEntry(
  base: EntryBase,
  rawData: unknown,
  decisionOf: (progressId: string) => { answeredWith?: WorkDecisionAnswer; closedReason?: WorkDecisionClosedReason } | undefined,
): ThreadEntry {
  const data = (rawData ?? {}) as {
    workId?: unknown;
    kind?: unknown;
    text?: unknown;
    truncated?: unknown;
    options?: unknown;
    allowCustom?: unknown;
    multiSelect?: unknown;
    questions?: unknown;
  };
  const progressKind = WORK_PROGRESS_KINDS.includes(data.kind as WorkProgressKind)
    ? (data.kind as WorkProgressKind)
    : undefined;
  const options = projectDecisionOptions(data.options);
  const questions = projectDecisionQuestions(data.questions);
  // The card's answer / closed state is a projection: the entry itself can never change.
  const decision = progressKind === 'decision' ? decisionOf(base.id) : undefined;
  return {
    ...base,
    role: 'work-progress',
    text: typeof data.text === 'string' ? data.text : '',
    // 缺省 = 没截断（老 entry 里没有这个字段），只有真正的 `true` 才算数。
    truncated: data.truncated === true ? true : undefined,
    workId: typeof data.workId === 'string' && data.workId ? data.workId : undefined,
    progressKind,
    options,
    allowCustom: data.allowCustom === true ? true : undefined,
    multiSelect: data.multiSelect === true ? true : undefined,
    ...(questions ? { questions } : {}),
    answeredWith: decision?.answeredWith,
    closedReason: decision?.closedReason,
  };
}

export function formatSecretRequestEntry(
  base: EntryBase,
  rawData: unknown,
  secretRequestOf?: (requestId: string) => SecretRequestView | undefined,
): ThreadEntry {
  const data = (rawData ?? {}) as {
    keyName?: unknown;
    label?: unknown;
    reason?: unknown;
    at?: unknown;
    envId?: unknown;
    envName?: unknown;
  };
  const projected = secretRequestOf?.(base.id);
  const keyName = projected?.keyName ?? (typeof data.keyName === 'string' ? data.keyName : '');
  const label = projected?.label ?? (typeof data.label === 'string' ? data.label : '');
  const reason = projected?.reason ?? (typeof data.reason === 'string' ? data.reason : '');
  const createdAt = projected?.createdAt ?? (typeof data.at === 'number' ? data.at : base.ts);
  // 注入目标（远程机器 id / 显示名）只存在 entry data 里，DB 不建列：卡片是创建时的快照，
  // 环境后来改名或删掉，历史卡片仍显示当时的目标。`projected` 自己带了就以它为准。
  const dataEnvId = typeof data.envId === 'string' && data.envId ? data.envId : undefined;
  const dataEnvName = typeof data.envName === 'string' && data.envName ? data.envName : undefined;
  const envId = projected?.envId ?? dataEnvId;
  const envName = projected?.envName ?? dataEnvName;
  const target = {
    ...(envId !== undefined ? { envId } : {}),
    ...(envName !== undefined ? { envName } : {}),
  };
  return {
    ...base,
    role: 'secret-request',
    text: label || keyName,
    secretRequest: projected
      ? { ...projected, ...target }
      : {
          id: base.id,
          keyName,
          label,
          reason,
          status: 'pending',
          createdAt,
          ...target,
        },
  };
}

export function formatToolResultEntry(
  base: EntryBase,
  message: { role: string; content?: unknown; toolName?: string; toolCallId?: unknown },
  dispatchToolName: string,
  extractText: (content: unknown) => string,
  resolveToolArgs?: (callId: string) => Record<string, unknown> | undefined,
): ThreadEntry {
  // A tool result carries its own verdict (`isError`, pi-ai `ToolResultMessage`), so the UI never has to
  // guess "failed" from the absence of something else (see D44).
  const result = message as {
    isError?: boolean;
    durationMs?: unknown;
    timestamp?: unknown;
    details?: { taskId?: unknown; to?: unknown; title?: unknown; calls?: unknown } | null;
  };
  const details = result.details ?? {};
  const toolCallId = typeof message.toolCallId === 'string' ? message.toolCallId : '';
  const rawToolArgs = toolCallId ? resolveToolArgs?.(toolCallId) : undefined;
  const toolArgs = rawToolArgs && Object.keys(rawToolArgs).length > 0 ? rawToolArgs : undefined;
  // `base.taskId` is `byTaskId`: the task that *ran* this call, not the task it dispatched. A hand-off id
  // comes from the tool's own `details` (set by `assign_task`), so a tool entry takes it from there only.
  const taskId = typeof details.taskId === 'string' && details.taskId ? details.taskId : undefined;
  const to = typeof details.to === 'string' && details.to ? details.to : undefined;
  const title = typeof details.title === 'string' && details.title ? details.title : undefined;
  const durationMs =
    typeof result.durationMs === 'number' && Number.isFinite(result.durationMs) && result.durationMs >= 0
      ? Math.round(result.durationMs)
      : undefined;
  const startedAt =
    durationMs !== undefined &&
    typeof result.timestamp === 'number' &&
    Number.isFinite(result.timestamp) &&
    result.timestamp > 0 &&
    result.timestamp <= Date.now() + 24 * 60 * 60 * 1000
      ? Math.max(1, Math.round(result.timestamp - durationMs))
      : undefined;
  const nestedCalls: ThreadNestedCall[] | undefined = Array.isArray(details.calls)
    ? details.calls
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as { id?: unknown }).id === 'number' &&
            typeof (item as { name?: unknown }).name === 'string',
        )
        .map((item) => {
          const rawStatus = item.status;
          const status: ThreadNestedCall['status'] =
            rawStatus === 'running' || rawStatus === 'ok' || rawStatus === 'error' || rawStatus === 'cancelled'
              ? rawStatus
              : 'ok';
          return {
            id: item.id as number,
            name: item.name as string,
            args: typeof item.args === 'string' ? item.args : '',
            status,
            ...(typeof item.durationMs === 'number' && Number.isFinite(item.durationMs)
              ? { durationMs: item.durationMs }
              : {}),
            ...(typeof item.error === 'string' && item.error ? { error: item.error } : {}),
          };
        })
    : undefined;
  return {
    ...base,
    role: 'tool',
    toolName: message.toolName ?? 'tool',
    ...(toolArgs ? { toolArgs } : {}),
    // 结构化判定，紧挨着写入点：前端只读这个布尔，不解析工具名 / 正文（W-w）。
    isDispatch: message.toolName === dispatchToolName,
    text: extractText(message.content).slice(0, 4000),
    failed: result.isError === true,
    taskId,
    to,
    title,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(nestedCalls && nestedCalls.length > 0 ? { nestedCalls } : {}),
  };
}

/** Extract telemetry fields from an `app.acp-reply` entry payload. */
export function extractAcpReplyTelemetry(data: Record<string, unknown>): EntryTelemetry | undefined {
  const durationMs =
    typeof data.durationMs === 'number' && Number.isFinite(data.durationMs) && data.durationMs >= 0
      ? data.durationMs
      : undefined;
  const ttftMs =
    typeof data.ttftMs === 'number' && Number.isFinite(data.ttftMs) && data.ttftMs >= 0
      ? data.ttftMs
      : undefined;
  const toolCallCount =
    typeof data.toolCallCount === 'number' && Number.isFinite(data.toolCallCount) && data.toolCallCount >= 0
      ? data.toolCallCount
      : undefined;
  const rawUsage =
    data.usage && typeof data.usage === 'object' && !Array.isArray(data.usage)
      ? (data.usage as { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown })
      : undefined;
  const acpUsage = rawUsage
    ? {
        input: typeof rawUsage.input === 'number' && Number.isFinite(rawUsage.input) ? Math.max(0, rawUsage.input) : 0,
        output: typeof rawUsage.output === 'number' && Number.isFinite(rawUsage.output) ? Math.max(0, rawUsage.output) : 0,
        cacheRead: typeof rawUsage.cacheRead === 'number' && Number.isFinite(rawUsage.cacheRead) ? Math.max(0, rawUsage.cacheRead) : 0,
        cacheWrite: typeof rawUsage.cacheWrite === 'number' && Number.isFinite(rawUsage.cacheWrite) ? Math.max(0, rawUsage.cacheWrite) : 0,
      }
    : undefined;
  const inputTokens = acpUsage ? promptTokensOf(acpUsage) : 0;
  const outputTokens = acpUsage ? effectiveOutputTokens(acpUsage) : 0;
  const cacheReadTokens = acpUsage ? cacheReadTokensOf(acpUsage) : 0;
  const cacheHitRatio = acpUsage ? cacheHitRatioOf(acpUsage) : undefined;
  const decodeMs =
    durationMs !== undefined && ttftMs !== undefined && durationMs > ttftMs
      ? durationMs - ttftMs
      : durationMs;
  const rawTps =
    outputTokens > 0 && decodeMs !== undefined && decodeMs >= MIN_DECODE_DURATION_MS
      ? outputTokens / (decodeMs / 1000)
      : undefined;
  const tokensPerSecond =
    rawTps !== undefined && Number.isFinite(rawTps) && rawTps > 0 && rawTps <= MAX_DECODE_SPEED
      ? Math.round(rawTps * 10) / 10
      : undefined;
  const model = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : undefined;
  const provider =
    typeof data.agentId === 'string' && data.agentId.trim() ? `acp:${data.agentId.trim()}` : undefined;
  const hasTelemetry =
    durationMs !== undefined ||
    ttftMs !== undefined ||
    toolCallCount !== undefined ||
    inputTokens > 0 ||
    outputTokens > 0 ||
    cacheReadTokens > 0 ||
    cacheHitRatio !== undefined ||
    tokensPerSecond !== undefined;
  if (!hasTelemetry) return undefined;
  return {
    ...(inputTokens > 0 ? { inputTokens } : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheHitRatio !== undefined ? { cacheHitRatio } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
    ...(toolCallCount !== undefined ? { toolCallCount } : {}),
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
  };
}
