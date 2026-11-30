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

function trimLiveArgValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    if (value.length <= LIVE_TOOL_ARG_MAX_CHARS) return value;
    return `${value.slice(0, LIVE_TOOL_ARG_MAX_CHARS)}…（共 ${value.length} 字符，完成后可在详情查看全文）`;
  }
  if (depth >= 3 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => trimLiveArgValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = trimLiveArgValue(v, depth + 1);
  }
  return out;
}

export function sanitizeLiveToolArgs(
  args: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!args || Object.keys(args).length === 0) return undefined;
  return trimLiveArgValue(args, 0) as Record<string, unknown>;
}

export interface ToolCallArgsCache {
  remember(conversationId: string, calls: ReadonlyArray<{ callId: string; args?: Record<string, unknown> }>): void;
  get(conversationId: string, callId: string): Record<string, unknown> | undefined;
}

/** Bounded per-conversation cache mapping `toolCallId` -> `ToolCall.arguments`. */
export function createToolCallArgsCache(
  maxConversations = 500,
  maxCallsPerConversation = 400,
): ToolCallArgsCache {
  const byConversation = new Map<string, Map<string, Record<string, unknown>>>();

  return {
    remember(conversationId, calls) {
      let entries = byConversation.get(conversationId);
      for (const call of calls) {
        if (!call.callId || !call.args || Object.keys(call.args).length === 0) continue;
        if (!entries) {
          entries = new Map();
          byConversation.set(conversationId, entries);
          if (byConversation.size > maxConversations) {
            const oldestKey = byConversation.keys().next().value;
            if (oldestKey !== undefined) byConversation.delete(oldestKey);
          }
        }
        entries.delete(call.callId);
        entries.set(call.callId, call.args);
        while (entries.size > maxCallsPerConversation) {
          const oldestCallId = entries.keys().next().value;
          if (oldestCallId === undefined) break;
          entries.delete(oldestCallId);
        }
      }
    },

    get(conversationId, callId) {
      if (!callId) return undefined;
      return byConversation.get(conversationId)?.get(callId);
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
  const data = (rawData ?? {}) as { keyName?: unknown; label?: unknown; reason?: unknown; at?: unknown };
  const projected = secretRequestOf?.(base.id);
  const keyName = projected?.keyName ?? (typeof data.keyName === 'string' ? data.keyName : '');
  const label = projected?.label ?? (typeof data.label === 'string' ? data.label : '');
  const reason = projected?.reason ?? (typeof data.reason === 'string' ? data.reason : '');
  const createdAt = projected?.createdAt ?? (typeof data.at === 'number' ? data.at : base.ts);
  return {
    ...base,
    role: 'secret-request',
    text: label || keyName,
    secretRequest: projected ?? {
      id: base.id,
      keyName,
      label,
      reason,
      status: 'pending',
      createdAt,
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
