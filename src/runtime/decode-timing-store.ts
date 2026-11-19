import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Models,
} from '@earendil-works/pi-ai';
import { computeFlowMs } from './stream-burst.js';
import {
  MIN_DECODE_DURATION_MS,
  isSummaryReasoningApi,
  type AssistantMessageLike,
  type FlowMark,
  type StreamTiming,
} from './stream-usage.js';

const MAX_FINGERPRINTS = 512;
const FLOW_MOST = 1 << 16;
const FIRST_MOST_BYTES = 8 << 20;

function fingerprintOf(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const msg = message as {
    provider?: unknown;
    model?: unknown;
    timestamp?: unknown;
    durationMs?: unknown;
    responseId?: unknown;
    usage?: { output?: unknown };
  };
  if (typeof msg.timestamp !== 'number' || !Number.isFinite(msg.timestamp)) return undefined;
  const output = msg.usage?.output;
  if (typeof output !== 'number' || !Number.isFinite(output)) return undefined;
  const provider = typeof msg.provider === 'string' ? msg.provider : '';
  const model = typeof msg.model === 'string' ? msg.model : '';
  const durationMs =
    typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs) ? String(msg.durationMs) : '';
  const responseId = typeof msg.responseId === 'string' ? msg.responseId : '';
  return `${provider}\0${model}\0${msg.timestamp}\0${durationMs}\0${output}\0${responseId}`;
}

function inFlightKeyOf(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const msg = message as {
    provider?: unknown;
    model?: unknown;
    timestamp?: unknown;
  };
  if (typeof msg.timestamp !== 'number' || !Number.isFinite(msg.timestamp) || msg.timestamp <= 0) return undefined;
  const provider = typeof msg.provider === 'string' ? msg.provider : '';
  const model = typeof msg.model === 'string' ? msg.model : '';
  if (!provider && !model) return undefined;
  return `${provider}\0${model}\0${msg.timestamp}`;
}

function normalizeTiming(input: number | StreamTiming): StreamTiming | undefined {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return undefined;
    return { decodeDurationMs: Math.round(input) };
  }
  if (!input || typeof input !== 'object') return undefined;
  const out: StreamTiming = {};
  if (typeof input.ttftMs === 'number' && Number.isFinite(input.ttftMs) && input.ttftMs > 0) {
    out.ttftMs = Math.round(input.ttftMs);
  }
  if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
    out.durationMs = Math.round(input.durationMs);
  }
  if (
    typeof input.decodeDurationMs === 'number' &&
    Number.isFinite(input.decodeDurationMs) &&
    input.decodeDurationMs >= 0
  ) {
    out.decodeDurationMs = Math.round(input.decodeDurationMs);
  }
  if (typeof input.firstTextMs === 'number' && Number.isFinite(input.firstTextMs) && input.firstTextMs > 0) {
    out.firstTextMs = Math.round(input.firstTextMs);
  }
  if (
    typeof input.firstReasoningMs === 'number' &&
    Number.isFinite(input.firstReasoningMs) &&
    input.firstReasoningMs > 0
  ) {
    out.firstReasoningMs = Math.round(input.firstReasoningMs);
  }
  if (typeof input.flowMs === 'number' && Number.isFinite(input.flowMs) && input.flowMs > 0) {
    out.flowMs = Math.round(input.flowMs);
  }
  if (input.reasoningHidden === true) {
    out.reasoningHidden = true;
  }
  return out;
}

/**
 * Process-local store mapping completed `AssistantMessage` objects (and their JSON-cloned copies
 * persisted in `pi-durable` entries) to measured stream timing (`ttftMs`, `decodeDurationMs`, `firstTextMs`,
 * `firstReasoningMs`, `flowMs`, `reasoningHidden`).
 *
 * Kept out of `AssistantMessage` itself so provider replay adapters (`pi-messages` etc.) never see
 * undeclared custom fields on transcript messages.
 */
export class DecodeTimingStore {
  private readonly byMessage = new WeakMap<object, StreamTiming>();
  private readonly byFingerprint = new Map<string, StreamTiming>();
  private readonly byInFlightKey = new Map<string, StreamTiming>();

  record(message: AssistantMessage | AssistantMessageLike | object, timing: number | StreamTiming): void {
    if (!message || typeof message !== 'object') return;
    const normalized = normalizeTiming(timing);
    if (!normalized) return;
    if (normalized.decodeDurationMs === undefined && normalized.ttftMs === undefined) return;

    this.byMessage.set(message, normalized);

    const inFlightKey = inFlightKeyOf(message);
    if (inFlightKey && normalized.ttftMs !== undefined) {
      this.byInFlightKey.delete(inFlightKey);
      this.byInFlightKey.set(inFlightKey, normalized);
      if (this.byInFlightKey.size > MAX_FINGERPRINTS) {
        const oldest = this.byInFlightKey.keys().next().value;
        if (oldest !== undefined) this.byInFlightKey.delete(oldest);
      }
    }

    const fp = fingerprintOf(message);
    if (!fp) return;
    this.byFingerprint.delete(fp);
    this.byFingerprint.set(fp, normalized);
    if (this.byFingerprint.size > MAX_FINGERPRINTS) {
      const oldest = this.byFingerprint.keys().next().value;
      if (oldest !== undefined) this.byFingerprint.delete(oldest);
    }
  }

  recordInFlight(message: unknown, ttftMs: number): void {
    if (!message || typeof message !== 'object') return;
    if (typeof ttftMs !== 'number' || !Number.isFinite(ttftMs) || ttftMs <= 0) return;
    const entry: StreamTiming = { ttftMs: Math.round(ttftMs) };
    this.byMessage.set(message, entry);
    const inFlightKey = inFlightKeyOf(message);
    if (!inFlightKey) return;
    this.byInFlightKey.delete(inFlightKey);
    this.byInFlightKey.set(inFlightKey, entry);
    if (this.byInFlightKey.size > MAX_FINGERPRINTS) {
      const oldest = this.byInFlightKey.keys().next().value;
      if (oldest !== undefined) this.byInFlightKey.delete(oldest);
    }
  }

  getTiming(message: unknown): StreamTiming | undefined {
    if (!message || typeof message !== 'object') return undefined;
    const direct = this.byMessage.get(message);
    if (direct !== undefined) return direct;

    const fp = fingerprintOf(message);
    if (fp) {
      const hit = this.byFingerprint.get(fp);
      if (hit !== undefined) {
        this.byFingerprint.delete(fp);
        this.byFingerprint.set(fp, hit);
        return hit;
      }
    }

    // Only resolve in-flight TTFT when `usage.output` is not finalized yet (0 / absent).
    // Once a message has finalized `usage.output > 0`, it must match by `byMessage` or `byFingerprint`
    // so evicted completed fingerprints are not resurrected by `byInFlightKey`.
    const output = (message as { usage?: { output?: unknown } }).usage?.output;
    if (typeof output === 'number' && output > 0) return undefined;

    const inFlightKey = inFlightKeyOf(message);
    if (inFlightKey) {
      const hit = this.byInFlightKey.get(inFlightKey);
      if (hit !== undefined) {
        this.byInFlightKey.delete(inFlightKey);
        this.byInFlightKey.set(inFlightKey, hit);
        return hit;
      }
    }
    return undefined;
  }

  get(message: unknown): number | undefined {
    return this.getTiming(message)?.decodeDurationMs;
  }

  getTtft(message: unknown): number | undefined {
    return this.getTiming(message)?.ttftMs;
  }
}

function isRedactedThinkingAt(event: AssistantMessageEvent): boolean {
  if (event.type !== 'thinking_start' && event.type !== 'thinking_delta' && event.type !== 'thinking_end') {
    return false;
  }
  const block = event.partial?.content?.[event.contentIndex] as { redacted?: unknown } | undefined;
  return block?.redacted === true;
}

/**
 * Observe a streaming assistant response without mutating `source` or downstream event payloads.
 * Measures TTFT (`ttftMs`), first visible answer text (`firstTextMs`), paced visible reasoning start
 * (`firstReasoningMs`), byte flow (`flowMs`), and decode duration (`decodeDurationMs`), then records
 * them in `store` when `done` arrives.
 */
export function observeDecodeStream(
  source: AssistantMessageEventStream,
  store: DecodeTimingStore,
): AssistantMessageEventStream {
  const target = createAssistantMessageEventStream();
  const startedAt = performance.now();
  let firstContentAt: number | undefined;
  let firstContentMs: number | undefined;
  let firstTextMs: number | undefined;
  let firstReasoningMs: number | undefined;
  let lastReasoningMs: number | undefined;
  let sawReasoning = false;
  let hiddenReasoning = false;
  let currentThinkingHasDelta = false;
  let reasonedAfterText = false;
  let flow: FlowMark[] = [];
  let flowSum = 0;
  let flowOverflow = false;
  let terminalMessage: AssistantMessage | undefined;

  const markFlow = (atMs: number, bytes: number) => {
    if (flowOverflow) return;
    const weight = Math.max(1, bytes);
    flowSum += weight;
    if (flowSum > FIRST_MOST_BYTES) {
      flowOverflow = true;
      flow = [];
      return;
    }
    const last = flow[flow.length - 1];
    if (last && last.at === atMs) {
      last.sum = flowSum;
      return;
    }
    if (flow.length >= FLOW_MOST) {
      flowOverflow = true;
      flow = [];
      return;
    }
    flow.push({ at: atMs, sum: flowSum });
  };

  const ensureFirstContent = (now: number, elapsedMs: number, partial: AssistantMessage) => {
    if (firstContentMs === undefined) {
      firstContentAt = now;
      firstContentMs = elapsedMs;
      store.recordInFlight(partial, elapsedMs);
    }
  };

  void (async () => {
    try {
      for await (const event of source) {
        const now = performance.now();
        const elapsedMs = Math.max(1, Math.round(now - startedAt));

        if (event.type === 'thinking_start') {
          sawReasoning = true;
          currentThinkingHasDelta = false;
          if (isRedactedThinkingAt(event)) {
            hiddenReasoning = true;
          }
          if (firstTextMs !== undefined) {
            reasonedAfterText = true;
            lastReasoningMs = elapsedMs;
          }
        } else if (event.type === 'thinking_delta') {
          sawReasoning = true;
          if (isRedactedThinkingAt(event)) {
            hiddenReasoning = true;
          }
          if (event.delta.length > 0) {
            currentThinkingHasDelta = true;
            if (firstTextMs !== undefined) {
              reasonedAfterText = true;
              lastReasoningMs = elapsedMs;
              markFlow(elapsedMs, Buffer.byteLength(event.delta, 'utf8'));
            } else {
              if (firstReasoningMs === undefined) {
                firstReasoningMs = elapsedMs;
              }
              lastReasoningMs = elapsedMs;
              ensureFirstContent(now, elapsedMs, event.partial);
              markFlow(elapsedMs, Buffer.byteLength(event.delta, 'utf8'));
            }
          }
        } else if (event.type === 'thinking_end') {
          sawReasoning = true;
          if (isRedactedThinkingAt(event) || !currentThinkingHasDelta) {
            hiddenReasoning = true;
          }
          if (firstTextMs !== undefined) {
            reasonedAfterText = true;
            lastReasoningMs = elapsedMs;
          }
        } else if (event.type === 'text_delta') {
          if (event.delta.length > 0) {
            ensureFirstContent(now, elapsedMs, event.partial);
            markFlow(elapsedMs, Buffer.byteLength(event.delta, 'utf8'));
            if (firstTextMs === undefined || reasonedAfterText) {
              firstTextMs = elapsedMs;
              reasonedAfterText = false;
            }
          }
        } else if (event.type === 'text_end') {
          if (firstTextMs === undefined && event.content.length > 0) {
            ensureFirstContent(now, elapsedMs, event.partial);
            markFlow(elapsedMs, Buffer.byteLength(event.content, 'utf8'));
            firstTextMs = elapsedMs;
            reasonedAfterText = false;
          }
        } else if (event.type === 'toolcall_start') {
          ensureFirstContent(now, elapsedMs, event.partial);
          if (firstTextMs !== undefined && reasonedAfterText) {
            firstTextMs = elapsedMs;
            reasonedAfterText = false;
          }
        } else if (event.type === 'toolcall_delta') {
          if (event.delta.length > 0) {
            ensureFirstContent(now, elapsedMs, event.partial);
            markFlow(elapsedMs, Buffer.byteLength(event.delta, 'utf8'));
            if (firstTextMs !== undefined && reasonedAfterText) {
              firstTextMs = elapsedMs;
              reasonedAfterText = false;
            }
          }
        } else if (event.type === 'done') {
          terminalMessage = event.message;
          for (const block of event.message.content ?? []) {
            if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'thinking') {
              sawReasoning = true;
              if ((block as { redacted?: unknown }).redacted === true) {
                hiddenReasoning = true;
              }
            }
          }
          if (firstContentMs !== undefined && firstContentAt !== undefined) {
            const rawDecodeMs = Math.max(0, Math.round(now - firstContentAt));
            const reportedTotalMs = event.message.durationMs;
            const decodeDurationMs =
              typeof reportedTotalMs === 'number' && Number.isFinite(reportedTotalMs) && reportedTotalMs >= 0
                ? Math.min(rawDecodeMs, Math.round(reportedTotalMs))
                : rawDecodeMs;
            const ttftMs =
              typeof reportedTotalMs === 'number' && Number.isFinite(reportedTotalMs) && reportedTotalMs > 0
                ? Math.max(1, Math.min(firstContentMs, Math.round(reportedTotalMs)))
                : firstContentMs;
            const durationMs =
              typeof reportedTotalMs === 'number' &&
              Number.isFinite(reportedTotalMs) &&
              reportedTotalMs >= ttftMs + decodeDurationMs
                ? Math.round(reportedTotalMs)
                : ttftMs + decodeDurationMs;

            const rawReasoning = event.message.usage?.reasoning;
            const reasoningTokens =
              typeof rawReasoning === 'number' && Number.isFinite(rawReasoning) && rawReasoning > 0
                ? Math.floor(rawReasoning)
                : 0;
            const summaryProtocol = isSummaryReasoningApi(event.message.api);
            const pacedFirstReasoningMs =
              !hiddenReasoning &&
              !flowOverflow &&
              !summaryProtocol &&
              firstReasoningMs !== undefined &&
              firstReasoningMs === firstContentMs &&
              lastReasoningMs !== undefined &&
              lastReasoningMs - firstReasoningMs >= MIN_DECODE_DURATION_MS
                ? firstReasoningMs
                : undefined;
            const reasoningHidden =
              hiddenReasoning || (sawReasoning && (reasoningTokens <= 0 || summaryProtocol));

            const effectiveFirstTextMs =
              firstTextMs !== undefined && firstTextMs > 0 ? Math.min(firstTextMs, durationMs) : undefined;
            const flowStartMs =
              reasoningTokens > 0 && effectiveFirstTextMs !== undefined ? effectiveFirstTextMs : firstContentMs;
            const flowWindowMs =
              reasoningTokens > 0 && effectiveFirstTextMs !== undefined
                ? Math.max(0, durationMs - effectiveFirstTextMs)
                : decodeDurationMs;
            const flowMs = computeFlowMs(flow, flowSum, flowOverflow, flowStartMs, flowWindowMs);

            store.record(event.message, {
              ttftMs,
              durationMs,
              decodeDurationMs,
              ...(effectiveFirstTextMs !== undefined ? { firstTextMs: effectiveFirstTextMs } : {}),
              ...(pacedFirstReasoningMs !== undefined ? { firstReasoningMs: pacedFirstReasoningMs } : {}),
              ...(flowMs > 0 ? { flowMs } : {}),
              ...(reasoningHidden ? { reasoningHidden: true } : {}),
            });
          }
        } else if (event.type === 'error') {
          terminalMessage = event.error;
        }
        target.push(event);
      }
    } catch {
      // Source stream ended with an unexpected error; terminate the forwarded stream cleanly.
    } finally {
      target.end(terminalMessage);
    }
  })();

  return target;
}

const wrappedModelsCache = new WeakMap<object, WeakMap<DecodeTimingStore, Models>>();

/**
 * Return a proxy around `models` whose `stream` and `streamSimple` wrap returned event streams with
 * decode-duration and TTFT observation into `store`. Proxies are memoized per `(models, store)` pair so hot
 * catalog reads don't re-allocate and `models.reload()` seamlessly gets a fresh proxy.
 */
export function wrapModelsWithDecodeTiming<T extends Models>(models: T, store: DecodeTimingStore): T {
  let byStore = wrappedModelsCache.get(models);
  if (!byStore) {
    byStore = new WeakMap<DecodeTimingStore, Models>();
    wrappedModelsCache.set(models, byStore);
  }
  const cached = byStore.get(store);
  if (cached) return cached as T;

  const proxy = new Proxy(models, {
    get(target, prop, receiver) {
      if (prop === 'stream' || prop === 'streamSimple') {
        const original = Reflect.get(target, prop, target) as (...args: unknown[]) => AssistantMessageEventStream;
        return (...args: unknown[]) => observeDecodeStream(original.apply(target, args), store);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  byStore.set(store, proxy);
  return proxy;
}
