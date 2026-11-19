import type { EntryRecord } from '@earendil-works/pi-durable';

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

/**
 * Measured stream timing metadata for one assistant response.
 */
export interface StreamTiming {
  /** Milliseconds from stream start to the first content event (`text_delta`, `thinking_delta`, `toolcall_start`, `toolcall_delta`). */
  ttftMs?: number;
  /** Total stream duration in milliseconds from stream start to `done`, clamped against `message.durationMs` when present. */
  durationMs?: number;
  /** Raw decode duration (`durationMs - ttftMs`) or explicit decode duration override in milliseconds. */
  decodeDurationMs?: number;
  /** Milliseconds from stream start to the first visible answer text (or post-reasoning content after a preamble). */
  firstTextMs?: number;
  /** Milliseconds from stream start to the start of paced visible reasoning (`>= 100ms`), when applicable. */
  firstReasoningMs?: number;
  /** Milliseconds the middle 80% of content bytes took from the decode start, scaled by `10 / 8`. */
  flowMs?: number;
  /** True when the response had hidden/redacted reasoning, summary-only reasoning, or uncounted reasoning tokens. */
  reasoningHidden?: boolean;
}

export interface FlowMark {
  at: number;
  sum: number;
}

export type DecodeTimingResolver = (message: AssistantMessageLike) => number | StreamTiming | undefined;

export const MIN_BUFFERED_FALLBACK_TOKENS = 30;

/**
 * Decode speed bounds and burst-detection thresholds, aligned with `yetone/magpie` (`internal/usage/usage.go`):
 * - `MIN_DECODE_DURATION_MS = 100`: windows shorter than 100ms cannot reliably measure streaming generation speed.
 * - `MAX_DECODE_SPEED = 10_000`: > 10,000 tok/s indicates a buffered burst (e.g. a whole tool call emitted at once).
 * - `HELD_SHARE = 4`: a window whose middle-80% byte flow took < 1/4 of the window, or a sub-1s window after a wait > 4x longer, was held back and released in a burst.
 * - `THINK_PACE = 20`: an answer whose apparent token rate exceeds 20x the preceding reasoning rate arrived in a burst.
 * - `HELD_WINDOW_MS = 1000`: short decode window threshold for post-wait burst rejection.
 */
export const MIN_DECODE_DURATION_MS = 100;
export const MAX_DECODE_SPEED = 10_000;
export const HELD_SHARE = 4;
export const THINK_PACE = 20;
export const HELD_WINDOW_MS = 1_000;

/**
 * Protocols whose reasoning events are either encrypted or post-hoc summaries (OpenAI Responses, Gemini),
 * rather than full token-by-token reasoning streams. Tool-only turns on these protocols cannot be timed from
 * reasoning events.
 */
const SUMMARY_REASONING_APIS = new Set<string>([
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
  'google-generative-ai',
  'google-vertex',
]);

export function isSummaryReasoningApi(api: unknown): boolean {
  return typeof api === 'string' && SUMMARY_REASONING_APIS.has(api);
}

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
 * Prompt tokens of the newest assistant message in `entries` — **the same number the UI's context ring shows**:
 * provider-reported `input + cacheRead + cacheWrite`, i.e. system prompt, tool schemas and every message. `undefined`
 * when the conversation has no assistant response yet (nothing to read, not "zero tokens").
 */
export function contextTokensOfEntries(entries: readonly EntryRecord[]): number | undefined {
  const total = promptTokensOf(lastEntryUsage(entries));
  return total > 0 ? total : undefined;
}
