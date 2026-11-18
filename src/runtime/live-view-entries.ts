import path from 'node:path';
import type { EntryRecord } from '@earendil-works/pi-durable';
import { ATTACHMENT_NOTE_MARK } from '../attachments.js';
import { BOT_FILE_REMOVED_KIND, parseBotFileRemoved } from '../outbound-files.js';
import { isAttachmentPresent, visibleAttachments } from '../uploads-gc.js';
import type {
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
  WorkDecisionOption,
  WorkDecisionQuestion,
  WorkProgressKind,
} from '../domain/types.js';
import { WORK_PROGRESS_KINDS } from '../domain/types.js';
import { conversationKey } from './ids.js';
import type { SecretRequestView } from '../contracts/secrets.js';
import type {
  PromptPreviewView,
  ThreadAttachment,
  ThreadEntry,
  ThreadNestedCall,
} from '../contracts/thread.js';
import {
  HELD_SHARE,
  HELD_WINDOW_MS,
  MAX_DECODE_SPEED,
  MIN_DECODE_DURATION_MS,
  THINK_PACE,
  type StreamTiming,
} from './stream-timing.js';

/**
 * The runtime wraps a compaction summary in an English sentence and `<summary>` tags. Both are noise in the UI:
 * strip them, keep the markdown body. An empty result falls back to the raw text so nothing ever renders blank.
 */
export function cleanCompactionSummary(raw: string): string {
  const cleaned = raw
    .replace(/^\s*the conversation history before this point was compacted into the following summary:?\s*/i, '')
    .replace(/<\/?summary>/gi, '')
    .trim();
  return cleaned || raw.trim();
}

/**
 * Strips internal system prompt prefixes and attachment guide text injected for the LLM
 * from user messages, so UI and indexes only see the clean text the user actually wrote.
 * If the user only sent attachments with no text, returns empty string `""`.
 *
 * **This is the only place user text is cleaned for display** (W-w)：前端不再自己剥一遍前缀 / 引导语。
 * 末尾那几行 `图片：xxx` / `文件：xxx` 是旧版本写进用户消息里的（`displayMessage` 已经不再追加），
 * 但旧记录仍在库里 —— 裁切跟着这一份走，不要挪回前端（07-spec-web-batch2 §3 第 1 条）。
 */
export function cleanUserMessageText(rawText: string): string {
  if (!rawText) return '';
  let text = rawText
    .replace(/^\[来自系统真实用户本人\](?:（[^）\n]*）)?：\s*/, '')
    .replace(/^<\s*event\b[^>]*kind="user_message"[^>]*>\r?\n?/, '');
  const markIdx = text.indexOf(ATTACHMENT_NOTE_MARK);
  if (markIdx !== -1) {
    text = text.slice(0, markIdx);
  } else {
    const rawGuideIdx = text.indexOf('这些文件已经在磁盘上。');
    if (rawGuideIdx !== -1) {
      text = text.slice(0, rawGuideIdx);
    }
  }
  text = text.replace(/\r?\n?<\s*\/\s*event>\s*$/, '');
  const lines = text.split(/\r?\n/);
  let last = lines.length - 1;
  while (last >= 0) {
    const line = lines[last].trim();
    if (line === '') {
      last -= 1;
      continue;
    }
    if (/^(?:图片|文件)：/.test(line)) {
      last -= 1;
      continue;
    }
    break;
  }
  return lines.slice(0, last + 1).join('\n').trim();
}

/**
 * 侧边栏未读只数「用户真正能看到的 Bot 回复」：有正文的 assistant 输出、跳 Bot 消息、定时任务汇报、
 * Bot 主动投递的文件。
 *
 * 用户自己发的消息、工具调用/结果、只有思考没有正文的轮次、任务卡、上下文重置与压缩摘要都不算 ——
 * 按原始 entry 数计数时，一次工具密集的回答会留下几十条 thinking/tool 记录，未读数直接飘到 30+。
 * 判定放在这里而不是 platform：它和 UI 用的是同一份 `ThreadEntry` 口径（`toThreadEntry`）。
 */
export function countsAsUnread(entry: ThreadEntry | undefined): boolean {
  if (!entry) return false;
  // assistant 必须真的有正文：只有思考或只有 toolCall 的中间轮次不是回复。
  if (entry.role === 'assistant') return entry.text.trim().length > 0;
  // `bot-file` 是 Bot 主动发过来的东西（图 / 文件卡），哪怕没有 caption 也是要看的回复。
  return (
    entry.role === 'bot-message' ||
    entry.role === 'scheduled-report' ||
    entry.role === 'bot-file' ||
    entry.role === 'secret-request'
  );
}

/** 一轮提示词的来源，按它落成的 entry kind 判（与 `QueuedSubmission.origin` 同一组三桶）。 */
export function promptOriginOf(kind: string): 'user' | 'bot' | 'system' {
  if (kind === 'app.chat') return 'user';
  if (kind === 'app.bot-message') return 'bot';
  return 'system';
}

/**
 * 一条 entry → 本轮提示词，`undefined` 表示这条不是某一轮的输入。
 *
 * 只认 `app.*`：`pi.reset` / `pi.compaction` 的 `model` 里也有 user 消息，但那是运行时的簿记（交接语 / 摘要），
 * 不是谁「这一轮说的」。
 */
export function promptPreviewOf(
  record: EntryRecord,
): Omit<PromptPreviewView, 'conversationId' | 'empty'> | undefined {
  if (typeof record.kind !== 'string' || !record.kind.startsWith('app.')) return undefined;
  const message = (record.model as ReadonlyArray<{ role?: unknown; content?: unknown }> | undefined)?.[0];
  if (!message || message.role !== 'user') return undefined;
  // 模型正文就是这条 entry 的 `model[0].content`；界面上那份（`record.data.text`）是剥过前缀的另一份真相。
  const promptBody = extractText(message.content);
  if (!promptBody) return undefined;
  return { text: promptBody, at: entryTime(record), seq: Number(record.id), origin: promptOriginOf(record.kind) };
}

/** pi-durable's `CompactionReason`; anything unexpected (a newer runtime) reads as `manual`. */
export function compactionReason(raw: unknown): 'manual' | 'threshold' | 'overflow' {
  return raw === 'threshold' || raw === 'overflow' ? raw : 'manual';
}

/** The prompt-side and output-side fields of pi-ai's `Usage` used by runtime views. */
export type UsageLike = {
  input?: unknown;
  output?: unknown;
  reasoning?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
};

export type AssistantMessageLike = {
  role?: string;
  api?: unknown;
  content?: unknown;
  usage?: UsageLike;
  durationMs?: unknown;
  decodeDurationMs?: unknown;
  ttftMs?: unknown;
  firstTextMs?: unknown;
  firstReasoningMs?: unknown;
  flowMs?: unknown;
  reasoningHidden?: unknown;
  stopReason?: unknown;
};

/** Context actually sent = input + cacheRead + cacheWrite. Missing or non-positive terms count as 0. */
export function promptTokensOf(usage: UsageLike | undefined): number {
  return [usage?.input, usage?.cacheRead, usage?.cacheWrite].reduce<number>(
    (sum, value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? sum + value : sum),
    0,
  );
}

/** Cache-read tokens from usage (`usage.cacheRead`), defaulting to 0 when absent or non-finite. */
export function cacheReadTokensOf(usage: UsageLike | undefined): number {
  const value = usage?.cacheRead;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Cache hit ratio `cacheRead / (input + cacheRead + cacheWrite)` in `[0, 1]`.
 * Returns `undefined` when total prompt tokens <= 0 (no prompt usage reported yet).
 */
export function cacheHitRatioOf(usage: UsageLike | undefined): number | undefined {
  const total = promptTokensOf(usage);
  if (total <= 0) return undefined;
  const cacheRead = cacheReadTokensOf(usage);
  return Math.min(1, Math.max(0, cacheRead / total));
}

export {
  HELD_SHARE,
  HELD_WINDOW_MS,
  MAX_DECODE_SPEED,
  MIN_DECODE_DURATION_MS,
  THINK_PACE,
  type StreamTiming,
};
export const MIN_BUFFERED_FALLBACK_TOKENS = 30;

export type DecodeTimingResolver = (message: AssistantMessageLike) => number | StreamTiming | undefined;

/**
 * Total output tokens reported for generation speed. Standard pi-ai adapters already include `usage.reasoning`
 * inside `usage.output`; only when a non-compliant proxy reports `reasoning > output` (mathematically impossible
 * for a subset) is `reasoning` added so reasoning tokens are not dropped.
 */
export function effectiveOutputTokens(usage: UsageLike | undefined): number {
  const output =
    typeof usage?.output === 'number' && Number.isFinite(usage.output) && usage.output > 0 ? usage.output : 0;
  const reasoning =
    typeof usage?.reasoning === 'number' && Number.isFinite(usage.reasoning) && usage.reasoning > 0
      ? usage.reasoning
      : 0;
  if (reasoning > 0 && output < reasoning) {
    return output + reasoning;
  }
  return output;
}

/** Reasoning tokens from `usage.reasoning`, defaulting to 0 when absent or non-positive. */
export function reasoningTokensOf(usage: UsageLike | undefined): number {
  const reasoning = usage?.reasoning;
  return typeof reasoning === 'number' && Number.isFinite(reasoning) && reasoning > 0 ? Math.floor(reasoning) : 0;
}

/**
 * Decode window in ms for `out` tokens over total duration `ms` starting at `startMs` (`ms - startMs`).
 * Returns `0` when untimed, empty, shorter than `MIN_DECODE_DURATION_MS` (100ms), or faster than
 * `MAX_DECODE_SPEED` (10,000 tok/s) — matching `yetone/magpie`'s `DecodeWindow`.
 */
export function decodeWindowOf(out: number, ms: number, startMs: number): number {
  const w = ms - startMs;
  if (out <= 0 || startMs <= 0 || w < MIN_DECODE_DURATION_MS || out * 1000 > MAX_DECODE_SPEED * w) {
    return 0;
  }
  return w;
}

/**
 * Resolve the measurable token count and decode window `(tokens, decodeDurationMs)` for a streamed reply,
 * following `yetone/magpie`'s `DecodeOf` (`internal/usage/usage.go`):
 * - Replies with reasoning (`reasoning > 0`) and answer text (`firstTextMs > 0`) time only the answer
 *   (`output - reasoning` over `ms - firstTextMs`), so hidden/encrypted reasoning tokens generated before
 *   the answer never inflate TPS (e.g. 2000 reasoning + 200 answer in 1.5s is 133 tok/s, not 1,467 tok/s).
 * - Replies with reasoning and no answer text (e.g. tool-call-only turns) are timed only when reasoning was
 *   paced and visible (`firstReasoningMs >= ttftMs && flowMs > 0 && !reasoningHidden`).
 * - Replies released in a burst (`flowMs * 4 < w`, or `w < 1000 && start > 4 * w`, or answer > 20x reasoning pace)
 *   return `undefined` so buffered bursts do not overwrite valid TPS measurements.
 */
export function decodeOf(input: {
  output: number;
  reasoning?: number;
  durationMs?: number;
  ttftMs?: number;
  firstTextMs?: number;
  flowMs?: number;
  firstReasoningMs?: number;
  reasoningHidden?: boolean;
}): { tokens: number; decodeDurationMs: number } | undefined {
  const outTotal = typeof input.output === 'number' && Number.isFinite(input.output) ? Math.floor(input.output) : 0;
  const reasoning =
    typeof input.reasoning === 'number' && Number.isFinite(input.reasoning) && input.reasoning > 0
      ? Math.floor(input.reasoning)
      : 0;
  const ms =
    typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs > 0
      ? Math.round(input.durationMs)
      : 0;
  const ttft =
    typeof input.ttftMs === 'number' && Number.isFinite(input.ttftMs) && input.ttftMs > 0
      ? Math.round(input.ttftMs)
      : 0;
  const firstText =
    typeof input.firstTextMs === 'number' && Number.isFinite(input.firstTextMs) && input.firstTextMs > 0
      ? Math.round(input.firstTextMs)
      : 0;
  const flow =
    typeof input.flowMs === 'number' && Number.isFinite(input.flowMs) && input.flowMs > 0
      ? Math.round(input.flowMs)
      : 0;
  const firstReasoning =
    typeof input.firstReasoningMs === 'number' && Number.isFinite(input.firstReasoningMs) && input.firstReasoningMs > 0
      ? Math.round(input.firstReasoningMs)
      : 0;
  const reasoningHidden = input.reasoningHidden === true;

  if (reasoningHidden && firstText <= 0) {
    return undefined;
  }
  // When reasoning was hidden/redacted/summary-only and the provider omitted `usage.reasoning` (`reasoning === 0`),
  // `outTotal` mixes unknown hidden reasoning tokens with answer tokens — only paced visible reasoning can be timed without a split.
  if (reasoningHidden && reasoning <= 0 && firstReasoning <= 0) {
    return undefined;
  }

  let out = outTotal;
  let start = ttft;
  if (reasoning > 0) {
    if (firstText > 0) {
      out = outTotal - reasoning;
      start = firstText;
    } else if (firstReasoning >= ttft && flow > 0 && reasoning <= outTotal) {
      start = firstReasoning;
    } else {
      return undefined;
    }
  }
  if (ttft <= 0 || start <= 0) {
    return undefined;
  }
  const w = decodeWindowOf(out, ms, start);
  if (w <= 0) {
    return undefined;
  }
  if (flow > 0 && flow * HELD_SHARE < w) {
    return undefined;
  }
  if (w < HELD_WINDOW_MS && start > HELD_SHARE * w) {
    return undefined;
  }
  if (reasoning > 0 && firstText > 0 && out * (firstText - ttft) > THINK_PACE * reasoning * w) {
    return undefined;
  }
  return { tokens: out, decodeDurationMs: w };
}

function resolveStreamTiming(
  message: AssistantMessageLike,
  resolveDecodeTiming?: DecodeTimingResolver,
): { timing?: StreamTiming; explicitDecodeMs?: number; fromResolver: boolean } {
  const inlineDecode =
    typeof message.decodeDurationMs === 'number' && Number.isFinite(message.decodeDurationMs)
      ? message.decodeDurationMs
      : undefined;
  const inlineTtft =
    typeof message.ttftMs === 'number' && Number.isFinite(message.ttftMs) && message.ttftMs > 0
      ? message.ttftMs
      : undefined;

  if (inlineTtft !== undefined) {
    return {
      fromResolver: true,
      timing: {
        ttftMs: inlineTtft,
        ...(typeof message.durationMs === 'number' && Number.isFinite(message.durationMs)
          ? { durationMs: message.durationMs }
          : {}),
        ...(inlineDecode !== undefined && inlineDecode >= 0 ? { decodeDurationMs: inlineDecode } : {}),
        ...(typeof message.firstTextMs === 'number' && Number.isFinite(message.firstTextMs) && message.firstTextMs > 0
          ? { firstTextMs: message.firstTextMs }
          : {}),
        ...(typeof message.firstReasoningMs === 'number' &&
        Number.isFinite(message.firstReasoningMs) &&
        message.firstReasoningMs > 0
          ? { firstReasoningMs: message.firstReasoningMs }
          : {}),
        ...(typeof message.flowMs === 'number' && Number.isFinite(message.flowMs) && message.flowMs > 0
          ? { flowMs: message.flowMs }
          : {}),
        ...(message.reasoningHidden === true ? { reasoningHidden: true } : {}),
      },
    };
  }

  if (inlineDecode !== undefined) {
    return { explicitDecodeMs: inlineDecode, fromResolver: false };
  }

  const resolved = resolveDecodeTiming?.(message);
  if (typeof resolved === 'number' && Number.isFinite(resolved)) {
    return { explicitDecodeMs: resolved, fromResolver: true };
  }
  if (resolved && typeof resolved === 'object') {
    return { timing: resolved, explicitDecodeMs: resolved.decodeDurationMs, fromResolver: true };
  }
  return { fromResolver: false };
}

/**
 * Time to first token (ms) for an assistant message, when measured from a stream (`ttftMs`).
 * Returns `undefined` for untimed, errored, or aborted responses.
 */
export function ttftMsOf(
  message: AssistantMessageLike | undefined,
  resolveDecodeTiming?: DecodeTimingResolver,
): number | undefined {
  if (!message) return undefined;
  if (message.stopReason === 'error' || message.stopReason === 'aborted') return undefined;
  const inlineTtft = message.ttftMs;
  if (typeof inlineTtft === 'number' && Number.isFinite(inlineTtft) && inlineTtft > 0) {
    return Math.round(inlineTtft);
  }
  const resolved = resolveDecodeTiming?.(message);
  if (resolved && typeof resolved === 'object' && typeof resolved.ttftMs === 'number' && resolved.ttftMs > 0) {
    return Math.round(resolved.ttftMs);
  }
  return undefined;
}

/**
 * Output generation speed in tokens/s, rounded to 1 decimal place.
 *
 * When full stream timing (`ttftMs`, `firstTextMs`, `flowMs`, etc.) is recorded, uses `decodeOf`
 * (aligned with `yetone/magpie`'s `DecodeOf`) so reasoning tokens and buffered bursts never inflate TPS.
 * When only an explicit `decodeDurationMs` or legacy `durationMs` is present, enforces `MIN_DECODE_DURATION_MS`
 * (100ms) and `MAX_DECODE_SPEED` (10,000 tok/s).
 */
export function tokensPerSecondOf(
  message: AssistantMessageLike | undefined,
  resolveDecodeTiming?: DecodeTimingResolver,
): number | undefined {
  if (!message) return undefined;
  if (message.stopReason === 'error' || message.stopReason === 'aborted') return undefined;

  const output = effectiveOutputTokens(message.usage);
  if (output <= 0) return undefined;
  const reasoning = reasoningTokensOf(message.usage);

  const rawTotalDurationMs =
    typeof message.durationMs === 'number' && Number.isFinite(message.durationMs) && message.durationMs > 0
      ? message.durationMs
      : undefined;

  const { timing, explicitDecodeMs } = resolveStreamTiming(message, resolveDecodeTiming);

  // 1. Full stream timing (recorded by `observeDecodeStream` or inline `ttftMs` fields):
  if (timing && timing.ttftMs !== undefined && timing.ttftMs > 0) {
    const durationMs =
      timing.durationMs !== undefined && timing.durationMs > 0
        ? timing.durationMs
        : rawTotalDurationMs !== undefined
          ? rawTotalDurationMs
          : timing.decodeDurationMs !== undefined
            ? timing.ttftMs + timing.decodeDurationMs
            : undefined;
    const decoded = decodeOf({
      output,
      reasoning,
      durationMs,
      ttftMs: timing.ttftMs,
      firstTextMs: timing.firstTextMs,
      flowMs: timing.flowMs,
      firstReasoningMs: timing.firstReasoningMs,
      reasoningHidden: timing.reasoningHidden,
    });
    if (!decoded) return undefined;
    const tps = (decoded.tokens * 1000) / decoded.decodeDurationMs;
    if (!Number.isFinite(tps) || tps <= 0 || tps > MAX_DECODE_SPEED) return undefined;
    return Math.round(tps * 10) / 10;
  }

  // 2. Explicit `decodeDurationMs` (unit tests or direct decode duration override):
  if (explicitDecodeMs !== undefined) {
    if (explicitDecodeMs <= 0) return undefined;
    let effectiveDurationMs: number | undefined;
    if (explicitDecodeMs >= MIN_DECODE_DURATION_MS) {
      effectiveDurationMs = explicitDecodeMs;
    } else if (
      output >= MIN_BUFFERED_FALLBACK_TOKENS &&
      rawTotalDurationMs !== undefined &&
      rawTotalDurationMs >= MIN_DECODE_DURATION_MS
    ) {
      effectiveDurationMs = rawTotalDurationMs;
    } else {
      return undefined;
    }
    const tps = (output * 1000) / effectiveDurationMs;
    if (!Number.isFinite(tps) || tps <= 0 || tps > MAX_DECODE_SPEED) return undefined;
    return Math.round(tps * 10) / 10;
  }

  // 3. Untimed legacy/persisted message (only `message.durationMs` available):
  if (rawTotalDurationMs === undefined || rawTotalDurationMs < MIN_DECODE_DURATION_MS) return undefined;
  const tps = (output * 1000) / rawTotalDurationMs;
  if (!Number.isFinite(tps) || tps <= 0 || tps > MAX_DECODE_SPEED) return undefined;
  return Math.round(tps * 10) / 10;
}

/**
 * Usage of the newest answered assistant message with reported prompt tokens among `entries` (oldest → newest).
 * Skips `pi.compaction` and `pi.reset` markers, `error`/`aborted` failures, and empty zero-token placeholder usages.
 */
export function lastEntryUsage(entries: readonly EntryRecord[]): UsageLike | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const record = entries[i];
    if (record.kind === 'pi.compaction' || record.kind === 'pi.reset') continue;
    const models = (record.model ?? []) as readonly AssistantMessageLike[];
    for (let j = models.length - 1; j >= 0; j -= 1) {
      const message = models[j];
      if (message?.role !== 'assistant' || !message.usage) continue;
      if (message.stopReason === 'error' || message.stopReason === 'aborted') continue;
      if (promptTokensOf(message.usage) <= 0) continue;
      return message.usage;
    }
  }
  return undefined;
}

/**
 * Time to first token (ms) of the newest streamed assistant message among `entries` (oldest → newest).
 */
export function lastEntryTtftMs(
  entries: readonly EntryRecord[],
  resolveDecodeTiming?: DecodeTimingResolver,
): number | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const record = entries[i];
    if (record.kind === 'pi.compaction' || record.kind === 'pi.reset') continue;
    const models = (record.model ?? []) as readonly AssistantMessageLike[];
    for (let j = models.length - 1; j >= 0; j -= 1) {
      const message = models[j];
      if (message?.role !== 'assistant') continue;
      const ttft = ttftMsOf(message, resolveDecodeTiming);
      if (ttft !== undefined) return ttft;
    }
  }
  return undefined;
}

/**
 * Generation speed (tokens/s) of the newest measurable timed assistant message among `entries` (oldest → newest).
 */
export function lastEntryTokensPerSecond(
  entries: readonly EntryRecord[],
  resolveDecodeTiming?: DecodeTimingResolver,
): number | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const record = entries[i];
    if (record.kind === 'pi.compaction' || record.kind === 'pi.reset') continue;
    const models = (record.model ?? []) as readonly AssistantMessageLike[];
    for (let j = models.length - 1; j >= 0; j -= 1) {
      const message = models[j];
      if (message?.role !== 'assistant') continue;
      const tps = tokensPerSecondOf(message, resolveDecodeTiming);
      if (tps !== undefined) return tps;
    }
  }
  return undefined;
}

/**
 * Prompt tokens of the newest assistant message in `entries` — **the same number the UI's context ring shows**:
 * provider-reported `input + cacheRead + cacheWrite`, i.e. system prompt, tool schemas and every message. `undefined`
 * when the conversation has no assistant response yet (nothing to read, not "zero tokens").
 */
export function contextTokensOfEntries(entries: readonly EntryRecord[]): number | undefined {
  const total = promptTokensOf(lastEntryUsage(entries));
  return total > 0 ? total : undefined;
}

/** Cap for the per-conversation "attachment was deleted" map: this is a cache, not state. */
const HIDDEN_CACHE_MAX = 512;

/**
 * Time of an entry: what the writer put in `data.at`, else unknown (`0`).
 *
 * There is no clock in the storage layer (`entries` has id/head/commit_seq/record), and a process-local
 * map would restamp every old entry on restart. So a missing `at` stays missing: callers show nothing
 * rather than a wrong date, and order by `seq` (the entry id) instead.
 */
export function entryTime(record: EntryRecord): number {
  const at = (record.data as { at?: unknown } | undefined)?.at;
  // Reject non-numbers, epochs before 1970 and anything far in the future: a bogus `at` is worse than none.
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return 0;
  if (at > Date.now() + 24 * 60 * 60 * 1000) return 0;
  return at;
}

/**
 * `conversationId → entryId → removed attachment indices`, learned from `app.bot-file-removed` tombstones (D115).
 * It is a cache of what the transcript says, never the source of truth: a cold process simply has not seen a
 * tombstone yet, and the file being gone is the other half of the rule.
 */
export function createAttachmentTombstoneCache() {
  const hiddenAttachments = new Map<string, Map<string, Set<number>>>();

  const markAttachmentHidden = (conversationId: string, entryId: string, index: number): void => {
    if (!conversationId || !entryId || !Number.isSafeInteger(index) || index < 0) return;
    let entries = hiddenAttachments.get(conversationId);
    if (!entries) {
      entries = new Map<string, Set<number>>();
      if (hiddenAttachments.size >= HIDDEN_CACHE_MAX) {
        const oldest = hiddenAttachments.keys().next().value;
        if (oldest !== undefined) hiddenAttachments.delete(oldest);
      }
      hiddenAttachments.set(conversationId, entries);
    }
    const indices = entries.get(entryId) ?? new Set<number>();
    indices.add(index);
    entries.set(entryId, indices);
  };

  const isAttachmentHidden = (conversationId: string, entryId: string, index: number): boolean => {
    return hiddenAttachments.get(conversationId)?.get(entryId)?.has(index) === true;
  };

  /**
   * Learn every deletion a batch carries **before** the batch is mapped (D115).
   *
   * A tombstone is appended after the entry it removes, so a cold process that maps entries in display order
   * filters nothing: the delivery is drawn before its tombstone is read, and only the *next* read hides it —
   * which is exactly what a restart produces (the file is still on disk when another message references it).
   * Reads therefore call this first: same pass, just in the order the facts are needed.
   */
  const warmAttachmentTombstones = (records: readonly EntryRecord[]): void => {
    for (const record of records) {
      if (record.kind !== BOT_FILE_REMOVED_KIND) continue;
      const removed = parseBotFileRemoved(record.data);
      if (removed) {
        markAttachmentHidden(conversationKey(record.conversationId), removed.targetEntryId, removed.index);
      }
    }
  };

  /**
   * What a reader is allowed to see of one entry's attachments:
   *
   * 1. indices a tombstone removed are dropped first — by **original** index, so a later attachment never
   *    shifts into the deleted slot;
   * 2. then anything whose file is no longer on disk (expired by the GC, or deleted). A URL this app does not
   *    own is never dropped: unknown is not the same as gone.
   */
  const attachmentsFor = (
    conversationId: string,
    entryId: string,
    raw: unknown,
  ): ThreadAttachment[] | undefined => {
    if (!Array.isArray(raw) || raw.length === 0) return undefined;
    const hidden = hiddenAttachments.get(conversationId)?.get(entryId);
    const kept = (raw as ThreadAttachment[]).filter(
      (attachment, index) => !(hidden?.has(index) === true) && isAttachmentPresent(attachment),
    );
    return kept.length > 0 ? kept : undefined;
  };

  return {
    hiddenAttachments,
    markAttachmentHidden,
    isAttachmentHidden,
    warmAttachmentTombstones,
    attachmentsFor,
  };
}

export interface FormatThreadEntryDeps {
  attachmentsFor(conversationId: string, entryId: string, raw: unknown): ThreadAttachment[] | undefined;
  markAttachmentHidden(conversationId: string, entryId: string, index: number): void;
  decisionOf(progressId: string): { answeredWith?: WorkDecisionAnswer; closedReason?: WorkDecisionClosedReason } | undefined;
  secretRequestOf?(requestId: string): SecretRequestView | undefined;
  dispatchToolName: string;
}

function projectDecisionOptions(raw: unknown): WorkDecisionOption[] | undefined {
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

function projectDecisionQuestions(raw: unknown): WorkDecisionQuestion[] | undefined {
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

export function formatThreadEntry(record: EntryRecord, deps: FormatThreadEntryDeps): ThreadEntry | undefined {
  const id = String(record.id);
  const base = {
    id,
    conversationId: conversationKey(record.conversationId),
    kind: record.kind,
    ts: entryTime(record),
    seq: Number(record.id),
    taskId: record.byTaskId ? String(record.byTaskId) : undefined,
  };

  if (record.kind === 'app.bot-file') {
    // Display-only delivery (`send_file`): no model message, so it must be read from `data` before the
    // "no model → nothing to render" bail-out below. The attachment list is what the UI draws.
    const data = (record.data ?? {}) as { text?: string; attachments?: unknown };
    const conversationId = base.conversationId;
    const attachments = deps.attachmentsFor(conversationId, id, data.attachments);
    const text = typeof data.text === 'string' ? data.text : '';
    // Everything it carried is gone (deleted, or expired by the GC) and there is no caption left: the bubble
    // would be empty, so the whole delivery stops showing instead of leaving a blank card behind (D116).
    if (!attachments && !text.trim()) return undefined;
    return { ...base, role: 'bot-file', text, attachments };
  }
  if (record.kind === BOT_FILE_REMOVED_KIND) {
    // Not a message: it records that one attachment of an earlier delivery was deleted by the user. Reading it
    // here (instead of pre-scanning every conversation) is what makes the filter self-warming — every tail read
    // teaches the view which attachments are gone.
    const removed = parseBotFileRemoved(record.data);
    if (removed) deps.markAttachmentHidden(base.conversationId, removed.targetEntryId, removed.index);
    return undefined;
  }
  if (record.kind === 'app.note') {
    const data = (record.data ?? {}) as { text?: string };
    return { ...base, role: 'note', text: data.text ?? '' };
  }
  if (record.kind === 'app.work-progress') {
    // `report_to_user` (C1-d / D148): a display-only progress entry, written into the conversation the user is
    // meant to read (their dm, or the delegator's chat for work done elsewhere). It has no `model`, so it must be
    // read here — before the "no model → nothing to render" bail-out further down.
    const data = (record.data ?? {}) as {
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
    const decision = progressKind === 'decision' ? deps.decisionOf(id) : undefined;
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
  if (
    record.kind === 'app.work-answer' ||
    record.kind === 'app.secret-answer' ||
    record.kind === 'app.approval-resume'
  ) {
    // Internal resume inputs (decision cards / secret requests / deferred approvals) are recorded in the
    // transcript for the model, not rendered as user chat bubbles.
    return undefined;
  }
  if (record.kind === 'app.secret-request') {
    const data = (record.data ?? {}) as { keyName?: unknown; label?: unknown; reason?: unknown; at?: unknown };
    const projected = deps.secretRequestOf?.(id);
    const keyName = projected?.keyName ?? (typeof data.keyName === 'string' ? data.keyName : '');
    const label = projected?.label ?? (typeof data.label === 'string' ? data.label : '');
    const reason = projected?.reason ?? (typeof data.reason === 'string' ? data.reason : '');
    const createdAt = projected?.createdAt ?? (typeof data.at === 'number' ? data.at : base.ts);
    return {
      ...base,
      role: 'secret-request',
      text: label || keyName,
      secretRequest: projected ?? {
        id,
        keyName,
        label,
        reason,
        status: 'pending',
        createdAt,
      },
    };
  }
  // Structured hand-offs: the model reads the `pi.user` message of the same entry, the UI reads
  // these fields instead of guessing the peer from the text (see toThreadEntry in web).
  if (record.kind === 'app.bot-message') {
    const data = (record.data ?? {}) as {
      from?: string;
      to?: string;
      text?: string;
      direction?: string;
      taskId?: string;
      notice?: string;
      roundStatus?: string;
    };
    // The work a message belongs to is named by **the writer** (`data.taskId`), never by `byTaskId`: the latter
    // is the runtime task that happened to *run* the call, so a plain `send_message` sent from inside a turn
    // inherited it, the timeline grouped the message under an id that names no work, and a phantom card appeared
    // (D189). Every writer of a real bot-message — hand-off request, receipt, subagent notice — sets `data.taskId`.
    const taskId = typeof data.taskId === 'string' && data.taskId ? data.taskId : undefined;
    const direction = data.direction === 'reply' ? 'reply' : data.direction === 'request' ? 'request' : undefined;
    return {
      ...base,
      role: 'bot-message',
      text: data.text ?? '',
      from: data.from,
      to: data.to,
      direction,
      taskId,
      // A hand-off is the only bot-message that *creates* work: a request that names the task it dispatches.
      handoff: direction === 'request' && taskId !== undefined ? true : undefined,
      // Structured classification for the platform's own wake-up notices (D123): the transcript renderer must never
      // have to match 「[任务 #x 后台一轮结束]」 to know what it is looking at. `work-batch` is the merged-receipt
      // window (D172 / D222) — it has to survive this whitelist or the row renders as 「已发消息给 <自己>」.
      notice:
        data.notice === 'worker-round' || data.notice === 'subagent-done' || data.notice === 'work-batch'
          ? data.notice
          : undefined,
      roundStatus:
        data.roundStatus === 'done' || data.roundStatus === 'unanswered' || data.roundStatus === 'cancelled'
          ? data.roundStatus
          : undefined,
    };
  }
  if (record.kind === 'app.task-card') {
    const data = (record.data ?? {}) as {
      taskId?: string;
      to?: string;
      from?: string;
      title?: string;
      status?: string;
      direction?: string;
      phase?: string;
      summary?: string;
    };
    return {
      ...base,
      role: 'task-card',
      text: data.title ?? '',
      title: typeof data.title === 'string' ? data.title : '',
      taskId: data.taskId ?? base.taskId,
      to: data.to,
      from: data.from,
      status: data.status,
      cardDirection: data.direction === 'inbound' || data.direction === 'outbound' ? data.direction : undefined,
      phase: typeof data.phase === 'string' ? data.phase : undefined,
      summary: typeof data.summary === 'string' ? data.summary : undefined,
    };
  }
  if (record.kind === 'app.scheduled-report') {
    const data = (record.data ?? {}) as {
      scheduleId?: string;
      runId?: string;
      title?: string;
      scheduleSummary?: string;
      status?: string;
      trigger?: string;
      workerConversationId?: string;
      text?: string;
      error?: string;
      deliver?: string;
      runAt?: unknown;
      wake?: unknown;
    };
    // 叫醒那条 input 的 entry 不是用户可见的东西（S-a / D151）：它只带着 `wake: true`，正文是内部提示词。
    // 赶在下面 `if (!message)` 之前丢掉——否则它会被画成一张空卡片（回滚后的旧前端也只会同样丢一格）。
    if (data.wake === true) return undefined;
    return {
      ...base,
      role: 'scheduled-report',
      text: data.text ?? '',
      title: data.title,
      scheduleId: data.scheduleId,
      runId: data.runId,
      scheduleSummary: data.scheduleSummary,
      status: data.status,
      trigger: data.trigger === 'manual' ? 'manual' : 'scheduled',
      workerConversationId: data.workerConversationId || undefined,
      deliver:
        data.deliver === 'card' || data.deliver === 'wake' || data.deliver === 'if_needed' ? data.deliver : undefined,
      runAt: typeof data.runAt === 'number' && Number.isFinite(data.runAt) ? data.runAt : undefined,
      error: data.error || undefined,
    };
  }
  if (record.kind === 'app.followup-wake') {
    const data = (record.data ?? {}) as { summary?: unknown; reason?: unknown; wake?: unknown };
    const summary =
      typeof data.summary === 'string' && data.summary.trim()
        ? data.summary.trim()
        : typeof data.reason === 'string' && data.reason.trim()
          ? `跟进提醒：${data.reason.trim()}`
          : '';
    if (summary) return { ...base, role: 'note', text: summary };
    if (data.wake === true) return undefined;
    return undefined;
  }
  if (record.kind === 'app.webhook-event') {
    const data = (record.data ?? {}) as { summary?: unknown; count?: unknown };
    const summary =
      typeof data.summary === 'string' && data.summary.trim()
        ? data.summary.trim()
        : `收到 ${typeof data.count === 'number' ? data.count : 1} 条 Webhook 事件`;
    return { ...base, role: 'note', text: summary };
  }
  if (record.kind === 'pi.compaction') {
    // A compaction summary is bookkeeping, not something the user said, so it must not render as a user
    // bubble (it used to, with tens of thousands of characters of raw markdown). The UI shows a hairline
    // that opens the summary on demand; the body stays out of the transcript.
    const summary = cleanCompactionSummary(extractText(record.model?.[0]?.content));
    // `head` is the first entry the compaction kept, and `seq` is the entry id, so the boundary costs no lookup.
    const anchorSeq = record.head !== undefined ? Number(record.head) : undefined;
    return { ...base, role: 'divider', kind: 'app.compaction', text: summary, anchorSeq };
  }
  if (record.kind === 'pi.reset') {
    // A reset starts a new context; the handoff text, when there is one, rides in its user message.
    const handoff = extractText(record.model?.[0]?.content).trim();
    return { ...base, role: 'divider', text: handoff ? `上下文已重置：${handoff}` : '上下文已重置' };
  }
  const message = record.model?.[0] as { role: string; content?: unknown; toolName?: string } | undefined;
  if (!message) return undefined;
  if (message.role === 'user') {
    const data = (record.data ?? {}) as { text?: string; attachments?: unknown };
    // User uploads live in the same directory and expire the same way, so they are filtered by the same rule
    // (the model side is untouched: `data.attachments` is what the UI reads, `model` is what the model saw).
    const attachments = deps.attachmentsFor(base.conversationId, id, data.attachments);
    const rawText = typeof data.text === 'string' ? data.text : extractText(message.content);
    const text = cleanUserMessageText(rawText);
    return { ...base, role: 'user', text, attachments };
  }
  if (message.role === 'assistant') {
    const text = extractText(message.content);
    const thinking = extractThinking(message.content);
    const anyMsg = message as { errorMessage?: unknown; stopReason?: unknown };
    const data = (record.data ?? {}) as { error?: unknown };
    const dataError = typeof data.error === 'string' ? data.error.trim() : '';
    const errorMessage =
      typeof anyMsg.errorMessage === 'string' && anyMsg.errorMessage.trim()
        ? anyMsg.errorMessage.trim()
        : dataError || undefined;
    const isError = anyMsg.stopReason === 'error' || Boolean(errorMessage);

    if (isError) {
      return {
        ...base,
        role: 'assistant',
        text: text.trim() || `[调用失败: ${errorMessage || '模型调用异常'}]`,
        error: errorMessage || '模型调用异常',
      };
    }

    // A turn that only reasoned and then called a tool still carries that reasoning. Dropping it here used to
    // make the whole entry disappear from the transcript, so the reasoning had nowhere to render.
    if (!text.trim() && !thinking) return undefined;
    // D220：只有空白的正文按「没有正文」交出去（`''`）。否则前端判「有字」就画一个空气泡——定时叫醒之后
    // 主对话什么都没说（只想了一下）时，时间线上留下的就是那个空泡。思考照常带着，由开关决定画不画。
    return { ...base, role: 'assistant', text: text.trim() ? text : '', thinking: thinking || undefined };
  }
  if (message.role === 'toolResult') {
    // A tool result carries its own verdict (`isError`, pi-ai `ToolResultMessage`), so the UI never has to
    // guess "failed" from the absence of something else (see D44).
    const result = message as {
      isError?: boolean;
      details?: { taskId?: unknown; to?: unknown; title?: unknown; calls?: unknown } | null;
    };
    const details = result.details ?? {};
    // `base.taskId` is `byTaskId`: the task that *ran* this call, not the task it dispatched. A hand-off id
    // comes from the tool's own `details` (set by `assign_task`), so a tool entry takes it from there only.
    const taskId = typeof details.taskId === 'string' && details.taskId ? details.taskId : undefined;
    const to = typeof details.to === 'string' && details.to ? details.to : undefined;
    const title = typeof details.title === 'string' && details.title ? details.title : undefined;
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
      // 结构化判定，紧挨着写入点：前端只读这个布尔，不解析工具名 / 正文（W-w）。
      isDispatch: message.toolName === deps.dispatchToolName,
      text: extractText(message.content).slice(0, 4000),
      failed: result.isError === true,
      taskId,
      to,
      title,
      ...(nestedCalls && nestedCalls.length > 0 ? { nestedCalls } : {}),
    };
  }
  return undefined;
}

export function queuedText(item: { content?: unknown; entry?: { data?: { text?: unknown } } }): string {
  const shown = item.entry?.data?.text;
  if (typeof shown === 'string') return cleanUserMessageText(shown);
  const full = extractText(item.content);
  return cleanUserMessageText(full);
}

/** One listing line `modelContent` appends per saved attachment: `- 图片 name（mime，size）：path`. */
export const QUEUED_FILE_LINE = /^-\s*(图片|文件)\s+(.+?)（([^，]+)，([^）]+)）：(.+)$/;

/** Basename only, same rule as `resolveUpload`: no separators, no `.`/`..`, nothing escaping the uploads dir. */
export function storedNameOf(filePath: string): string | undefined {
  const name = path.basename(filePath.trim());
  if (!name || name === '.' || name.includes('/') || name.includes('\\') || name.includes('..')) return undefined;
  return name;
}

/**
 * Text parts only. `extractText` renders image parts as `[image]`, which would be glued onto the last listed
 * path when the content carries the inline base64 parts.
 */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return extractText(content);
  return content
    .map((part) =>
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : '',
    )
    .join('');
}

/**
 * Thumbnails of a queued input's images. The paths are read back out of the attachment note in the full model
 * content (`queuedText` is truncated for display and has no paths); the inline base64 parts are never forwarded,
 * because the queue travels over SSE.
 */
export function queuedAttachments(botId: string, item: { content?: unknown }): ThreadAttachment[] | undefined {
  if (!botId) return undefined;
  const full = contentText(item.content);
  const at = full.indexOf(ATTACHMENT_NOTE_MARK);
  if (at < 0) return undefined;
  const found: ThreadAttachment[] = [];
  for (const line of full.slice(at).split('\n')) {
    const match = QUEUED_FILE_LINE.exec(line.trim());
    if (!match || match[1] !== '图片') continue;
    const storedName = storedNameOf(match[5] ?? '');
    if (!storedName) continue;
    found.push({
      name: (match[2] ?? '').trim() || storedName,
      kind: 'image',
      url: `/api/bots/${encodeURIComponent(botId)}/uploads/${encodeURIComponent(storedName)}`,
    });
  }
  // A queued thumbnail whose file the GC took away must not render as a broken image.
  return visibleAttachments(found);
}

/**
 * The model's structured reasoning: every `type: 'thinking'` part that was not redacted, in order, joined with a
 * blank line so two blocks do not run together. Signatures are never passed on (see `ThreadEntry.thinking`).
 * `''` when there is nothing to show — the caller then omits the field instead of sending an empty one.
 */
export function extractThinking(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (part): part is { type?: unknown; thinking?: unknown; redacted?: unknown } =>
        typeof part === 'object' && part !== null,
    )
    .filter((part) => part.type === 'thinking' && part.redacted !== true && typeof part.thinking === 'string')
    .map((part) => (part.thinking as string).trim())
    .filter((text) => text.length > 0)
    .join('\n\n');
}

export function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!content) return '';
  if (typeof content === 'object' && !Array.isArray(content)) {
    if ('text' in content && typeof content.text === 'string') {
      return content.text;
    }
    return '';
  }
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: string; text?: string } => typeof part === 'object' && part !== null)
    .map((part) => (part.type === 'text' ? (part.text ?? '') : part.type === 'image' ? '[image]' : ''))
    .join('');
}
