import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { createAssistantMessageEventStream, type AssistantMessage, type Models } from '@earendil-works/pi-ai';
import type { EntryRecord } from '@earendil-works/pi-durable';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-stream-timing-'));
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_TEST = '1';

const {
  createLiveView,
  effectiveOutputTokens,
  lastEntryTokensPerSecond,
  tokensPerSecondOf,
} = await import('../src/runtime/live-view.js');
const { DecodeTimingStore, observeDecodeStream, wrapModelsWithDecodeTiming } = await import(
  '../src/runtime/stream-timing.js'
);

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    usage: {
      input: 65_000,
      output: 100,
      cacheRead: 62_000,
      cacheWrite: 0,
      totalTokens: 65_100,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
    ...overrides,
  };
}

function entryOf(message: unknown, id = 1): EntryRecord {
  return {
    id,
    conversationId: 1,
    kind: 'app.chat',
    model: [message],
    data: {},
  } as unknown as EntryRecord;
}

test('observeDecodeStream excludes TTFT/prefill wait before first output event and survives JSON cloning', async () => {
  const store = new DecodeTimingStore();
  const source = createAssistantMessageEventStream();
  const observed = observeDecodeStream(source, store);

  const partial = makeAssistantMessage({ content: [] });
  const final = makeAssistantMessage({
    content: [{ type: 'text', text: 'hello world' }],
    usage: {
      input: 2000,
      output: 120,
      cacheRead: 65_000,
      cacheWrite: 0,
      totalTokens: 67_120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });

  // 1. Emit `start` immediately, then wait 140ms to simulate prefill/TTFT.
  source.push({ type: 'start', partial });
  await sleep(140);

  // 2. First output block starts -> wait 90ms for token decode -> finish.
  source.push({ type: 'text_start', contentIndex: 0, partial });
  source.push({ type: 'text_delta', contentIndex: 0, delta: 'hello world', partial });
  await sleep(90);
  source.push({ type: 'done', reason: 'stop', message: final });
  source.end(final);

  const seenTypes: string[] = [];
  for await (const event of observed) {
    seenTypes.push(event.type);
  }
  const result = await observed.result();

  assert.deepEqual(seenTypes, ['start', 'text_start', 'text_delta', 'done']);
  assert.equal(result, final);
  assert.ok(typeof final.durationMs === 'number' && final.durationMs >= 200, `expected total durationMs >= 200, got ${final.durationMs}`);

  const decodeMs = store.get(final);
  assert.ok(decodeMs !== undefined, 'decode duration must be recorded');
  assert.ok(decodeMs >= 70 && decodeMs < final.durationMs - 60, `expected decodeMs (${decodeMs}) to exclude TTFT (${final.durationMs})`);

  // Simulate pi-durable copyJson() persistence cloning `final` into `entry.model[0]`.
  const cloned = JSON.parse(JSON.stringify(final)) as AssistantMessage;
  assert.notEqual(cloned, final);
  assert.equal((cloned as unknown as Record<string, unknown>).decodeDurationMs, undefined, 'must not mutate AssistantMessage');
  assert.equal(store.get(cloned), decodeMs, 'fingerprint lookup must resolve cloned persisted messages');

  const tpsFromDecode = tokensPerSecondOf(cloned, (msg) => store.get(msg));
  const tpsFromTotal = tokensPerSecondOf(cloned);
  assert.ok(tpsFromDecode !== undefined && tpsFromTotal !== undefined);
  assert.ok(tpsFromDecode > tpsFromTotal * 1.5, `decode TPS (${tpsFromDecode}) should exceed TTFT-diluted TPS (${tpsFromTotal})`);
});

test('observeDecodeStream starts decode timer on thinking_start even when encrypted reasoning emits no deltas', async () => {
  const store = new DecodeTimingStore();
  const source = createAssistantMessageEventStream();
  const observed = observeDecodeStream(source, store);

  const partial = makeAssistantMessage({ content: [] });
  const final = makeAssistantMessage({
    content: [{ type: 'thinking', thinking: '', redacted: true }, { type: 'text', text: 'answer' }],
    usage: {
      input: 1000,
      output: 90,
      reasoning: 70,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1090,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });

  source.push({ type: 'start', partial });
  await sleep(120); // TTFT
  source.push({ type: 'thinking_start', contentIndex: 0, partial });
  await sleep(90); // silent/encrypted reasoning decode
  source.push({ type: 'thinking_end', contentIndex: 0, content: '', partial });
  source.push({ type: 'text_start', contentIndex: 1, partial });
  source.push({ type: 'text_delta', contentIndex: 1, delta: 'answer', partial });
  source.push({ type: 'done', reason: 'stop', message: final });

  await observed.result();
  const decodeMs = store.get(final);
  assert.ok(decodeMs !== undefined && decodeMs >= 70 && decodeMs < (final.durationMs ?? 0) - 50);
});

test('observeDecodeStream starts decode timer on toolcall_start for tool-only turns', async () => {
  const store = new DecodeTimingStore();
  const source = createAssistantMessageEventStream();
  const observed = observeDecodeStream(source, store);

  const partial = makeAssistantMessage({ content: [] });
  const final = makeAssistantMessage({
    stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }],
    usage: {
      input: 1000,
      output: 60,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1060,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });

  source.push({ type: 'start', partial });
  await sleep(120);
  source.push({ type: 'toolcall_start', contentIndex: 0, partial });
  await sleep(85);
  source.push({ type: 'toolcall_delta', contentIndex: 0, delta: '{"command":"ls"}', partial });
  source.push({ type: 'done', reason: 'toolUse', message: final });

  await observed.result();
  const decodeMs = store.get(final);
  assert.ok(decodeMs !== undefined && decodeMs >= 65 && decodeMs < (final.durationMs ?? 0) - 50);
});

test('wrapModelsWithDecodeTiming preserves #private methods, memoizes per instance, and propagates sync errors', async () => {
  class FakeModels {
    #tag = 'ok-private';

    getTag(): string {
      return this.#tag;
    }

    streamSimple() {
      const s = createAssistantMessageEventStream();
      const msg = makeAssistantMessage({ durationMs: 500 });
      queueMicrotask(async () => {
        s.push({ type: 'start', partial: msg });
        await sleep(70);
        s.push({ type: 'text_start', contentIndex: 0, partial: msg });
        await sleep(70);
        s.push({ type: 'done', reason: 'stop', message: msg });
      });
      return s;
    }

    stream() {
      throw new Error('missing auth');
    }
  }

  const store = new DecodeTimingStore();
  const runtime1 = new FakeModels();
  const runtime2 = new FakeModels();

  const wrapped1a = wrapModelsWithDecodeTiming(runtime1 as unknown as Models, store);
  const wrapped1b = wrapModelsWithDecodeTiming(runtime1 as unknown as Models, store);
  const wrapped2 = wrapModelsWithDecodeTiming(runtime2 as unknown as Models, store);

  assert.equal(wrapped1a, wrapped1b, 'proxy should be memoized per (models, store)');
  assert.notEqual(wrapped1a, wrapped2, 'reloaded Models instance must receive a fresh proxy');
  assert.equal((wrapped1a as unknown as FakeModels).getTag(), 'ok-private');
  assert.throws(() => wrapped1a.stream({} as never, { messages: [] }), /missing auth/);

  const stream = wrapped1a.streamSimple({} as never, { messages: [] });
  const msg = await stream.result();
  const decodeMs = store.get(msg);
  assert.ok(decodeMs !== undefined && decodeMs >= 50 && decodeMs < 150, `expected decodeMs ~70, got ${decodeMs}`);
});

test('effectiveOutputTokens avoids double-counting reasoning when already included, and recovers broken proxies', () => {
  assert.equal(effectiveOutputTokens({ output: 200, reasoning: 120 }), 200);
  assert.equal(effectiveOutputTokens({ output: 120, reasoning: 120 }), 120);
  assert.equal(effectiveOutputTokens({ output: 50, reasoning: 150 }), 200);
  assert.equal(effectiveOutputTokens({ output: 0, reasoning: 80 }), 80);
  assert.equal(effectiveOutputTokens({ output: 0, reasoning: 0 }), 0);

  assert.equal(
    tokensPerSecondOf({ usage: { output: 200, reasoning: 120 }, decodeDurationMs: 2000, durationMs: 5000 }),
    100,
  );
  assert.equal(
    tokensPerSecondOf({ usage: { output: 50, reasoning: 150 }, decodeDurationMs: 2000, durationMs: 5000 }),
    100,
  );
});

test('tokensPerSecondOf handles buffered bursts, tiny replies, errors, aborts, and liveFrom fallback', () => {
  // Buffered single-chunk large response (< 50ms decode, >= 30 tokens): fall back to durationMs.
  assert.equal(
    tokensPerSecondOf({ usage: { output: 120 }, decodeDurationMs: 4, durationMs: 1200 }),
    100,
  );

  // Tiny reply (< 50ms decode, < 30 tokens): rejected so jitter or TTFT doesn't skew TPS.
  assert.equal(
    tokensPerSecondOf({ usage: { output: 8 }, decodeDurationMs: 10, durationMs: 1500 }),
    undefined,
  );

  // Zero duration boundaries: durationMs: 0 and decodeDurationMs: 0 must return undefined (not 0 or Infinity).
  assert.equal(
    tokensPerSecondOf({ usage: { output: 50 }, durationMs: 0 }),
    undefined,
  );
  assert.equal(
    tokensPerSecondOf({ usage: { output: 50 }, decodeDurationMs: 0 }),
    undefined,
  );

  // Error and abort stopReasons never produce TPS.
  assert.equal(
    tokensPerSecondOf({ stopReason: 'error', usage: { output: 120 }, decodeDurationMs: 1000, durationMs: 2000 }),
    undefined,
  );
  assert.equal(
    tokensPerSecondOf({ stopReason: 'aborted', usage: { output: 120 }, decodeDurationMs: 1000, durationMs: 2000 }),
    undefined,
  );

  // Integration with DecodeTimingStore + createLiveView:
  // Turn 1 had substantive measurable decode; Turn 2 was a tiny 8-token confirmation (< 50ms decode).
  // liveFrom keeps Turn 1's 100 tok/s instead of jumping or dropping to TTFT-dominated speed.
  const store = new DecodeTimingStore();
  const turn1 = makeAssistantMessage({
    timestamp: 1_700_000_001_000,
    durationMs: 6000,
    usage: {
      input: 5000,
      output: 300,
      cacheRead: 4000,
      cacheWrite: 0,
      totalTokens: 9300,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const turn2 = makeAssistantMessage({
    timestamp: 1_700_000_010_000,
    durationMs: 1800,
    usage: {
      input: 5300,
      output: 8,
      cacheRead: 4200,
      cacheWrite: 0,
      totalTokens: 9508,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  store.record(turn1, 3000);
  store.record(turn2, 12);

  const persistedTurn1 = JSON.parse(JSON.stringify(turn1)) as AssistantMessage;
  const persistedTurn2 = JSON.parse(JSON.stringify(turn2)) as AssistantMessage;
  const entries = [entryOf(persistedTurn1, 1), entryOf(persistedTurn2, 2)];

  assert.equal(lastEntryTokensPerSecond(entries, (msg) => store.get(msg)), 100);

  const view = createLiveView({
    store: { getBot: () => undefined },
    models: { contextWindow: () => undefined, defaultModelRef: () => undefined },
    threads: { botIdOf: () => undefined },
    memoryDb: { indexChunk: () => {} },
    decisionOf: () => undefined,
    decodeTiming: (msg) => store.get(msg),
  } as unknown as Parameters<typeof createLiveView>[0]);

  const live = view.liveFrom({
    conversation: { id: 77 },
    entries,
    docs: {},
  } as unknown as Parameters<typeof view.liveFrom>[0]);

  assert.equal(live.tokensPerSecond, 100);
});

test('DecodeTimingStore bounds fingerprint cache to 512 entries via LRU eviction', () => {
  const store = new DecodeTimingStore();
  const first = makeAssistantMessage({ timestamp: 1_700_000_000_000, durationMs: 500 });
  store.record(first, 250);

  for (let i = 1; i <= 520; i += 1) {
    store.record(makeAssistantMessage({ timestamp: 1_700_000_000_000 + i, durationMs: 500 }), 100 + i);
  }

  // Exact object reference still resolves from WeakMap, while evicted fingerprint clone returns undefined.
  assert.equal(store.get(first), 250);
  const firstClone = JSON.parse(JSON.stringify(first)) as AssistantMessage;
  assert.equal(store.get(firstClone), undefined);

  const recentClone = JSON.parse(
    JSON.stringify(makeAssistantMessage({ timestamp: 1_700_000_000_520, durationMs: 500 })),
  ) as AssistantMessage;
  assert.equal(store.get(recentClone), 620);
});

test("tokensPerSecondOf strictly rejects zero and negative duration boundaries", () => {
  // durationMs <= 0 without decode duration returns undefined, never 0 or Infinity.
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, durationMs: 0 }), undefined);
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, durationMs: -1 }), undefined);

  // decodeDurationMs <= 0 returns undefined, never 0 or Infinity.
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, decodeDurationMs: 0 }), undefined);
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, decodeDurationMs: -1 }), undefined);

  // Both decodeDurationMs and durationMs <= 0 return undefined.
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, decodeDurationMs: 0, durationMs: 0 }), undefined);
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, decodeDurationMs: 0, durationMs: -10 }), undefined);
});

test("observeDecodeStream clamps decode duration against total durationMs upper bound", async () => {
  const store = new DecodeTimingStore();
  const source = createAssistantMessageEventStream();
  const observed = observeDecodeStream(source, store);

  const partial = makeAssistantMessage({ content: [] });
  // total durationMs is reported as 60ms, while measured stream decode wait is 140ms.
  const final = makeAssistantMessage({
    durationMs: 60,
    usage: {
      input: 1000,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1050,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });

  source.push({ type: "start", partial });
  source.push({ type: "text_start", contentIndex: 0, partial });
  source.push({ type: "text_delta", contentIndex: 0, delta: "hello", partial });
  await sleep(140);
  source.push({ type: "done", reason: "stop", message: final });
  source.end(final);

  for await (const _ of observed) {
    // drain stream
  }
  const decodeMs = store.get(final);
  assert.equal(decodeMs, 60, "decode duration must be clamped by total durationMs upper bound");
});
