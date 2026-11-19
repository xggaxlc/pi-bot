import type { EntryRecord } from '@earendil-works/pi-durable';
import {
  HELD_SHARE,
  HELD_WINDOW_MS,
  MAX_DECODE_SPEED,
  MIN_BUFFERED_FALLBACK_TOKENS,
  MIN_DECODE_DURATION_MS,
  THINK_PACE,
  effectiveOutputTokens,
  reasoningTokensOf,
  type AssistantMessageLike,
  type DecodeTimingResolver,
  type FlowMark,
  type StreamTiming,
} from './stream-usage.js';

/**
 * Compute `flowMs` from `fromMs`: the time the middle 80% (from 10% to 90%) of content bytes took,
 * scaled by `10 / 8` (matching `yetone/magpie`'s `firstToken.flowMs`).
 */
export function computeFlowMs(
  marks: readonly FlowMark[],
  totalSum: number,
  overflow: boolean,
  fromMs: number,
  windowMs?: number,
): number {
  if (fromMs <= 0 || marks.length === 0 || overflow) return 0;
  let base = 0;
  let marksFromCount = 0;
  for (const m of marks) {
    if (m.at >= fromMs) {
      marksFromCount += 1;
    } else {
      base = m.sum;
    }
  }
  const total = totalSum - base;
  if (total <= 0 || marksFromCount === 0) return 0;
  // A single-event stream under `HELD_WINDOW_MS` (e.g. a compact synthetic test stream) has no multi-chunk
  // spread to measure; over `>= HELD_WINDOW_MS`, a single chunk followed by a >=1s stall is a burst (`1ms`).
  if (marksFromCount === 1) {
    return typeof windowMs === 'number' && windowMs >= HELD_WINDOW_MS ? 1 : 0;
  }

  const atShare = (share: number): number => {
    for (const m of marks) {
      if ((m.sum - base) * 100 >= total * share && m.at >= fromMs) {
        return m.at;
      }
    }
    return marks[marks.length - 1]!.at;
  };
  const span = atShare(90) - atShare(10);
  return Math.max(1, Math.floor((span * 10) / 8));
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
