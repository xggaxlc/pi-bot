import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Models,
} from '@earendil-works/pi-ai';
import type { AssistantMessageLike } from './live-view-entries.js';

const MAX_FINGERPRINTS = 512;

/**
 * Events that indicate the model has moved past prefill / TTFT and started emitting output
 * (reasoning, visible text, or tool-call arguments). `start` is intentionally excluded because it
 * fires as soon as HTTP headers / response creation arrive, before any token is generated.
 */
const OUTPUT_START_EVENTS = new Set<AssistantMessageEvent['type']>([
  'thinking_start',
  'thinking_delta',
  'thinking_end',
  'text_start',
  'text_delta',
  'text_end',
  'toolcall_start',
  'toolcall_delta',
  'toolcall_end',
]);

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

/**
 * Process-local store mapping completed `AssistantMessage` objects (and their JSON-cloned copies
 * persisted in `pi-durable` entries) to measured decode duration in milliseconds (first output
 * event -> `done`).
 *
 * Kept out of `AssistantMessage` itself so provider replay adapters (`pi-messages` etc.) never see
 * undeclared custom fields on transcript messages.
 */
export class DecodeTimingStore {
  private readonly byMessage = new WeakMap<object, number>();
  private readonly byFingerprint = new Map<string, number>();

  record(message: AssistantMessage | AssistantMessageLike | object, decodeDurationMs: number): void {
    if (!message || typeof message !== 'object') return;
    if (typeof decodeDurationMs !== 'number' || !Number.isFinite(decodeDurationMs) || decodeDurationMs < 0) return;
    const rounded = Math.round(decodeDurationMs);
    this.byMessage.set(message, rounded);

    const fp = fingerprintOf(message);
    if (!fp) return;
    this.byFingerprint.delete(fp);
    this.byFingerprint.set(fp, rounded);
    if (this.byFingerprint.size > MAX_FINGERPRINTS) {
      const oldest = this.byFingerprint.keys().next().value;
      if (oldest !== undefined) this.byFingerprint.delete(oldest);
    }
  }

  get(message: unknown): number | undefined {
    if (!message || typeof message !== 'object') return undefined;
    const direct = this.byMessage.get(message);
    if (direct !== undefined) return direct;

    const fp = fingerprintOf(message);
    if (!fp) return undefined;
    const hit = this.byFingerprint.get(fp);
    if (hit === undefined) return undefined;
    // Refresh LRU order on read.
    this.byFingerprint.delete(fp);
    this.byFingerprint.set(fp, hit);
    return hit;
  }
}

/**
 * Observe a streaming assistant response without mutating `source` or downstream event payloads.
 * Measures monotonic decode duration from the first output event to `done`, clamping against
 * `message.durationMs` when present, and forwards every event to the returned stream.
 */
export function observeDecodeStream(
  source: AssistantMessageEventStream,
  store: DecodeTimingStore,
): AssistantMessageEventStream {
  const target = createAssistantMessageEventStream();
  let firstOutputAt: number | undefined;
  let terminalMessage: AssistantMessage | undefined;

  void (async () => {
    try {
      for await (const event of source) {
        if (firstOutputAt === undefined && OUTPUT_START_EVENTS.has(event.type)) {
          firstOutputAt = performance.now();
        }
        if (event.type === 'done') {
          terminalMessage = event.message;
          if (firstOutputAt !== undefined) {
            const rawDecodeMs = Math.max(0, Math.round(performance.now() - firstOutputAt));
            const totalMs = event.message.durationMs;
            const decodeMs =
              typeof totalMs === 'number' && Number.isFinite(totalMs) && totalMs >= 0
                ? Math.min(rawDecodeMs, Math.round(totalMs))
                : rawDecodeMs;
            store.record(event.message, decodeMs);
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
 * decode-duration observation into `store`. Proxies are memoized per `(models, store)` pair so hot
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
