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
  cacheHitRatioOf,
  createLiveView,
  decodeOf,
   decodeWindowOf,
  effectiveOutputTokens,
  lastEntryTokensPerSecond,
  lastEntryTtftMs,
  lastEntryUsage,
  tokensPerSecondOf,
  ttftMsOf,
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

test('observeDecodeStream records TTFT and decode duration, excludes prefill wait, and survives JSON cloning', async () => {
  const store = new DecodeTimingStore();
  const source = createAssistantMessageEventStream();
  const observed = observeDecodeStream(source, store);

  const partial = makeAssistantMessage({
    content: [],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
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

  // 2. First output block starts -> stream deltas across ~130ms -> finish.
  source.push({ type: 'text_start', contentIndex: 0, partial });
  source.push({ type: 'text_delta', contentIndex: 0, delta: 'hello ', partial });
  // In-flight TTFT must be published while the stream is still open: checked here, before `done` is pushed,
  // so a passing assertion cannot come from the completed message's timing (fingerprint would collide).
  await sleep(20);
  const inFlightCloned = JSON.parse(JSON.stringify(partial)) as AssistantMessage;
  const inFlightTtft = ttftMsOf(inFlightCloned, (msg) => store.getTiming(msg));
  assert.ok(inFlightTtft !== undefined && inFlightTtft >= 100, `expected in-flight ttft >= 100ms, got ${inFlightTtft}`);
  assert.equal(store.getTiming(inFlightCloned)?.decodeDurationMs, undefined, 'in-flight timing carries TTFT only');
  await sleep(45);
  source.push({ type: 'text_delta', contentIndex: 0, delta: 'world!', partial });
  await sleep(65);
  source.push({ type: 'done', reason: 'stop', message: final });
  source.end(final);

  const seenTypes: string[] = [];
  for await (const event of observed) {
    seenTypes.push(event.type);
  }
  const result = await observed.result();

  assert.deepEqual(seenTypes, ['start', 'text_start', 'text_delta', 'text_delta', 'done']);
  assert.equal(result, final);
  assert.ok(
    typeof final.durationMs === 'number' && final.durationMs >= 240,
    `expected total durationMs >= 240, got ${final.durationMs}`,
  );

  const decodeMs = store.get(final);
  const ttftMs = store.getTtft(final);
  assert.ok(decodeMs !== undefined, 'decode duration must be recorded');
  assert.ok(ttftMs !== undefined && ttftMs >= 110, `expected ttftMs >= 110, got ${ttftMs}`);
  assert.ok(
    decodeMs >= 100 && decodeMs < final.durationMs - 80,
    `expected decodeMs (${decodeMs}) to exclude TTFT (${final.durationMs})`,
  );

  // Simulate pi-durable copyJson() persistence cloning `final` into `entry.model[0]`.
  const cloned = JSON.parse(JSON.stringify(final)) as AssistantMessage;
  assert.notEqual(cloned, final);
  assert.equal((cloned as unknown as Record<string, unknown>).decodeDurationMs, undefined, 'must not mutate AssistantMessage');
  assert.equal(store.get(cloned), decodeMs, 'fingerprint lookup must resolve cloned persisted messages');
  assert.equal(store.getTtft(cloned), ttftMs, 'fingerprint lookup must resolve cloned TTFT');

  const tpsFromDecode = tokensPerSecondOf(cloned, (msg) => store.getTiming(msg));
  const tpsFromTotal = tokensPerSecondOf(cloned);
  assert.ok(tpsFromDecode !== undefined && tpsFromTotal !== undefined);
  assert.ok(
    tpsFromDecode > tpsFromTotal * 1.5,
    `decode TPS (${tpsFromDecode}) should exceed TTFT-diluted TPS (${tpsFromTotal})`,
  );
});

test('decodeOf and tokensPerSecondOf time reasoning replies by their answer (output - reasoning from firstTextMs), never 1467 tok/s', () => {
  // Exact scenarios from yetone/team-gateway TestReasoningReplyTimedByItsAnswer:
  // 1. A turn of 2000 hidden reasoning tokens before first content at 14s and a 200-token answer over the 1.5s after:
  //    200 tokens in 1.5s = 133.3 tok/s (NOT 2200 tokens in 1.5s = 1466.7 tok/s).
  assert.deepEqual(
    decodeOf({
      output: 2200,
      reasoning: 2000,
      durationMs: 15_500,
      ttftMs: 14_000,
      firstTextMs: 14_000,
    }),
    { tokens: 200, decodeDurationMs: 1500 },
  );
  assert.equal(
    tokensPerSecondOf({
      usage: { output: 2200, reasoning: 2000 },
      durationMs: 15_500,
      ttftMs: 14_000,
      firstTextMs: 14_000,
    }),
    133.3,
  );

  // 2. A reasoning summary 10ms before the answer text: still 200 tokens over 1.5s = 133.3 tok/s.
  assert.deepEqual(
    decodeOf({
      output: 2200,
      reasoning: 2000,
      durationMs: 15_500,
      ttftMs: 13_990,
      firstTextMs: 14_000,
    }),
    { tokens: 200, decodeDurationMs: 1500 },
  );

  // 3. Reasoning followed by tool calls only (no firstTextMs, no paced visible reasoning): tells no speed.
  assert.equal(
    decodeOf({
      output: 1500,
      reasoning: 1400,
      durationMs: 9000,
      ttftMs: 8000,
      firstTextMs: 0,
    }),
    undefined,
  );
  assert.equal(
    tokensPerSecondOf({
      usage: { output: 1500, reasoning: 1400 },
      durationMs: 9000,
      ttftMs: 8000,
    }),
    undefined,
  );

  // 4. Visible paced reasoning on a chat/anthropic stream with tool calls only: times all output from firstReasoningMs.
  assert.deepEqual(
    decodeOf({
      output: 1500,
      reasoning: 1400,
      durationMs: 15_000,
      ttftMs: 1000,
      firstReasoningMs: 1000,
      flowMs: 12_000,
    }),
    { tokens: 1500, decodeDurationMs: 14_000 },
  );
  assert.equal(
    tokensPerSecondOf({
      usage: { output: 1500, reasoning: 1400 },
      durationMs: 15_000,
      ttftMs: 1000,
      firstReasoningMs: 1000,
      flowMs: 12_000,
    }),
    107.1,
  );

  // 5. Redacted/hidden reasoning with no separate reasoning count and no answer text: tells no speed.
  assert.equal(
    decodeOf({
      output: 120,
      reasoning: 0,
      durationMs: 9000,
      ttftMs: 1000,
      flowMs: 7000,
      reasoningHidden: true,
    }),
    undefined,
  );
});

test('observeDecodeStream handles preamble -> reasoning -> tool call and paced visible reasoning vs hidden reasoning', async () => {
  // A: Codex turn that wrote a preamble, reasoned in silence, then emitted a tool call:
  // firstTextMs moves to the post-reasoning tool call so the reasoning pause is not in the decode window.
  const storeA = new DecodeTimingStore();
  const sourceA = createAssistantMessageEventStream();
  const observedA = observeDecodeStream(sourceA, storeA);
  const partialA = makeAssistantMessage({ api: 'openai-responses', content: [] });
  const finalA = makeAssistantMessage({
    api: 'openai-responses',
    stopReason: 'toolUse',
    content: [
      { type: 'text', text: 'Checking tests' },
      { type: 'thinking', thinking: '' },
      { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'npm test' } },
    ],
    usage: {
      input: 4000,
      output: 500,
      reasoning: 380,
      cacheRead: 3000,
      cacheWrite: 0,
      totalTokens: 4500,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });

  sourceA.push({ type: 'start', partial: partialA });
  await sleep(60);
  sourceA.push({ type: 'text_start', contentIndex: 0, partial: partialA });
  sourceA.push({ type: 'text_delta', contentIndex: 0, delta: 'Checking tests', partial: partialA });
  sourceA.push({ type: 'text_end', contentIndex: 0, content: 'Checking tests', partial: partialA });
  sourceA.push({ type: 'thinking_start', contentIndex: 1, partial: partialA });
  await sleep(160); // thinking pause after preamble
  sourceA.push({ type: 'thinking_end', contentIndex: 1, content: '', partial: partialA });
  sourceA.push({ type: 'toolcall_start', contentIndex: 2, partial: partialA });
  sourceA.push({ type: 'toolcall_delta', contentIndex: 2, delta: '{"command":', partial: partialA });
  await sleep(60);
  sourceA.push({ type: 'toolcall_delta', contentIndex: 2, delta: '"npm test"}', partial: partialA });
  await sleep(60);
  sourceA.push({ type: 'done', reason: 'toolUse', message: finalA });
  sourceA.end(finalA);

  await observedA.result();
  const timingA = storeA.getTiming(finalA);
  assert.ok(timingA !== undefined);
  assert.ok(timingA.ttftMs !== undefined && timingA.ttftMs < 130, `expected early TTFT from preamble, got ${timingA.ttftMs}`);
  assert.ok(
    timingA.firstTextMs !== undefined && timingA.firstTextMs >= (timingA.ttftMs ?? 0) + 120,
    `expected firstTextMs (${timingA.firstTextMs}) to advance past reasoning pause (${timingA.ttftMs})`,
  );
  const tpsA = tokensPerSecondOf(finalA, (msg) => storeA.getTiming(msg));
  assert.ok(tpsA !== undefined && tpsA >= 500 && tpsA <= 1500, `expected post-reasoning tool TPS ~1000, got ${tpsA}`);

  // B: Visible paced reasoning on anthropic-messages for a tool-only turn -> timed from firstReasoningMs.
  const storeB = new DecodeTimingStore();
  const sourceB = createAssistantMessageEventStream();
  const observedB = observeDecodeStream(sourceB, storeB);
  const partialB = makeAssistantMessage({ api: 'anthropic-messages', content: [] });
  const finalB = makeAssistantMessage({
    api: 'anthropic-messages',
    stopReason: 'toolUse',
    content: [
      { type: 'thinking', thinking: 'step 1 step 2' },
      { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } },
    ],
    usage: {
      input: 1000,
      output: 120,
      reasoning: 100,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });

  sourceB.push({ type: 'start', partial: partialB });
  await sleep(60);
  sourceB.push({ type: 'thinking_start', contentIndex: 0, partial: partialB });
  sourceB.push({ type: 'thinking_delta', contentIndex: 0, delta: 'step 1 ', partial: partialB });
  await sleep(110);
  sourceB.push({ type: 'thinking_delta', contentIndex: 0, delta: 'step 2', partial: partialB });
  sourceB.push({ type: 'thinking_end', contentIndex: 0, content: 'step 1 step 2', partial: partialB });
  sourceB.push({ type: 'toolcall_start', contentIndex: 1, partial: partialB });
  sourceB.push({ type: 'toolcall_delta', contentIndex: 1, delta: '{"command":"ls"}', partial: partialB });
  await sleep(20);
  sourceB.push({ type: 'done', reason: 'toolUse', message: finalB });
  sourceB.end(finalB);

  await observedB.result();
  const timingB = storeB.getTiming(finalB);
  assert.ok(timingB?.firstReasoningMs !== undefined && timingB.firstReasoningMs > 0);
  assert.equal(timingB?.reasoningHidden, undefined);
  const tpsB = tokensPerSecondOf(finalB, (msg) => storeB.getTiming(msg));
  assert.ok(tpsB !== undefined && tpsB > 0, `expected visible paced reasoning tool turn to report TPS, got ${tpsB}`);
});

test('observeDecodeStream starts decode timer on toolcall_start for tool-only turns without reasoning', async () => {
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
  source.push({ type: 'toolcall_delta', contentIndex: 0, delta: '{"command":', partial });
  await sleep(60);
  source.push({ type: 'toolcall_delta', contentIndex: 0, delta: '"ls"}', partial });
  await sleep(60);
  source.push({ type: 'done', reason: 'toolUse', message: final });
  source.end(final);

  await observed.result();
  const decodeMs = store.get(final);
  assert.ok(decodeMs !== undefined && decodeMs >= 100 && decodeMs < (final.durationMs ?? 0) - 60);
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
        s.push({ type: 'text_delta', contentIndex: 0, delta: 'ok', partial: msg });
        await sleep(110);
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
  assert.ok(decodeMs !== undefined && decodeMs >= 90 && decodeMs < 200, `expected decodeMs ~110, got ${decodeMs}`);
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

test('decodeWindowOf and decodeOf reject single-chunk bursts, held bursts, and post-wait short windows (yetone/team-gateway parity)', () => {
  // 1. DecodeWindow edges (yetone/team-gateway TestBurstTellsNoSpeed):
  assert.equal(decodeWindowOf(8264, 24_360, 24_359), 0); // 1ms Gemini functionCall burst
  assert.equal(decodeWindowOf(8264, 24_360, 24_360), 0); // 0ms
  assert.equal(decodeWindowOf(3, 1050, 1000), 0); // 50ms < 100ms MinDecodeMs
  assert.equal(decodeWindowOf(8264, 1500, 1000), 0); // 500ms, 16,528 tok/s > 10,000 MaxDecodeSpeed
  assert.equal(decodeWindowOf(100, 3000, 1000), 2000); // 50 tok/s
  assert.equal(decodeWindowOf(1000, 1100, 1000), 100); // 10,000 tok/s over 100ms boundary
  assert.equal(decodeWindowOf(0, 3000, 1000), 0); // 0 output tokens
  assert.equal(decodeWindowOf(100, 3000, 0), 0); // not streamed (ttft = 0)

  // 2. Kimi Code held burst rows (yetone/team-gateway TestJohnsRowsTellNoSpeed):
  // 550 tokens (22 reasoning) in 16s from first content at 5.2s, flow 236ms:
  assert.equal(
    decodeOf({ output: 550, reasoning: 22, durationMs: 16_000, ttftMs: 5200, firstTextMs: 5400, flowMs: 236 }),
    undefined,
  );
  assert.equal(
    decodeOf({ output: 550, reasoning: 22, durationMs: 16_000, ttftMs: 5200, firstTextMs: 15_764, flowMs: 236 }),
    undefined,
  );
  assert.equal(
    decodeOf({ output: 395, reasoning: 0, durationMs: 19_000, ttftMs: 5200, firstTextMs: 0, flowMs: 196 }),
    undefined,
  );

  // 3. Short window (< 1000ms) after a wait > 4x longer (yetone/team-gateway TestShortWindowAfterLongWaitTellsNoSpeed):
  // 392 tokens 255ms after an 8.2s first token (would read 1,537 tok/s): rejected!
  assert.equal(
    decodeOf({ output: 392, durationMs: 8455, ttftMs: 8200, firstTextMs: 8200, flowMs: 230 }),
    undefined,
  );
  // Fast vendor with a short wait (500 tokens in 250ms after 300ms TTFT): kept!
  assert.deepEqual(
    decodeOf({ output: 500, durationMs: 550, ttftMs: 300, flowMs: 250 }),
    { tokens: 500, decodeDurationMs: 250 },
  );
  // Boundary: wait of 4x window (3996 <= 4 * 999) still tells; 1ms more (3997 > 4 * 999) does not.
  assert.deepEqual(
    decodeOf({ output: 200, durationMs: 4995, ttftMs: 3996, flowMs: 999 }),
    { tokens: 200, decodeDurationMs: 999 },
  );
  assert.equal(
    decodeOf({ output: 200, durationMs: 4996, ttftMs: 3997, flowMs: 999 }),
    undefined,
  );
  // A window >= 1s after a long wait is still timed.
  assert.deepEqual(
    decodeOf({ output: 100, durationMs: 9200, ttftMs: 8200, flowMs: 1000 }),
    { tokens: 100, decodeDurationMs: 1000 },
  );
});

test('tokensPerSecondOf and liveFrom preserve previous TPS on burst/tiny turns while updating ttftMs', () => {
  // Buffered single-chunk large response with explicit decodeDurationMs (< 100ms, >= 30 tokens): fall back to durationMs.
  assert.equal(
    tokensPerSecondOf({ usage: { output: 120 }, decodeDurationMs: 4, durationMs: 1200 }),
    100,
  );

  // Tiny reply (< 100ms decode, < 30 tokens): rejected so jitter or TTFT doesn't skew TPS.
  assert.equal(
    tokensPerSecondOf({ usage: { output: 8 }, decodeDurationMs: 10, durationMs: 1500 }),
    undefined,
  );

  // Zero duration boundaries: durationMs: 0 and decodeDurationMs: 0 must return undefined (not 0 or Infinity).
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, durationMs: 0 }), undefined);
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, decodeDurationMs: 0 }), undefined);

  // Error and abort stopReasons never produce TPS or TTFT.
  assert.equal(
    tokensPerSecondOf({ stopReason: 'error', usage: { output: 120 }, decodeDurationMs: 1000, durationMs: 2000 }),
    undefined,
  );
  assert.equal(
    tokensPerSecondOf({ stopReason: 'aborted', usage: { output: 120 }, decodeDurationMs: 1000, durationMs: 2000 }),
    undefined,
  );
  assert.equal(ttftMsOf({ stopReason: 'error', ttftMs: 500 }), undefined);
  assert.equal(ttftMsOf({ stopReason: 'aborted', ttftMs: 500 }), undefined);

  // Integration with DecodeTimingStore + createLiveView:
  // Turn 1 had substantive measurable decode (300 tokens in 3000ms after 800ms TTFT = 100 tok/s);
  // Turn 2 was a Gemini 8264-token tool call burst (1ms decode after 2400ms TTFT):
  // liveFrom keeps Turn 1's 100 tok/s while updating ttftMs to Turn 2's 2400ms!
  const store = new DecodeTimingStore();
  const turn1 = makeAssistantMessage({
    timestamp: 1_700_000_001_000,
    durationMs: 3800,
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
    durationMs: 2401,
    usage: {
      input: 5300,
      output: 8264,
      cacheRead: 4200,
      cacheWrite: 0,
      totalTokens: 17_764,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  store.record(turn1, { ttftMs: 800, durationMs: 3800, decodeDurationMs: 3000, firstTextMs: 800, flowMs: 2800 });
  store.record(turn2, { ttftMs: 2400, durationMs: 2401, decodeDurationMs: 1 });

  const persistedTurn1 = JSON.parse(JSON.stringify(turn1)) as AssistantMessage;
  const persistedTurn2 = JSON.parse(JSON.stringify(turn2)) as AssistantMessage;
  const entries = [entryOf(persistedTurn1, 1), entryOf(persistedTurn2, 2)];

  assert.equal(lastEntryTokensPerSecond(entries, (msg) => store.getTiming(msg)), 100);
  assert.equal(lastEntryTtftMs(entries, (msg) => store.getTiming(msg)), 2400);

  const view = createLiveView({
    store: { getBot: () => undefined },
    models: { contextWindow: () => undefined, defaultModelRef: () => undefined },
    threads: { botIdOf: () => undefined },
    memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
    decisionOf: () => undefined,
    decodeTiming: (msg) => store.getTiming(msg),
  } as unknown as Parameters<typeof createLiveView>[0]);

  const live = view.liveFrom({
    conversation: { id: 77 },
    entries,
    docs: {},
  } as unknown as Parameters<typeof view.liveFrom>[0]);

  assert.equal(live.tokensPerSecond, 100);
  assert.equal(live.ttftMs, 2400);
});

test('lastEntryUsage and liveFrom skip errored/aborted/empty-usage entries and pending partial usage', () => {
  const goodTurn = makeAssistantMessage({
    usage: {
      input: 2000,
      output: 150,
      cacheRead: 18_000,
      cacheWrite: 0,
      totalTokens: 20_150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const failedTurn = makeAssistantMessage({
    stopReason: 'error',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const abortedTurnWithPartialUsage = makeAssistantMessage({
    stopReason: 'aborted',
    usage: {
      input: 500,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 500,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });

  const entries = [entryOf(goodTurn, 1), entryOf(failedTurn, 2), entryOf(abortedTurnWithPartialUsage, 3)];
  const usage = lastEntryUsage(entries);
  assert.equal(cacheHitRatioOf(usage), 0.9);

  const view = createLiveView({
    store: { getBot: () => undefined },
    models: { contextWindow: () => undefined, defaultModelRef: () => undefined },
    threads: { botIdOf: () => undefined },
    memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
    decisionOf: () => undefined,
  } as unknown as Parameters<typeof createLiveView>[0]);

  // While an Anthropic stream is in-flight (`stopReason: 'pending'`), its message_start partial usage
  // (where cacheRead has not arrived in message_delta yet) must not overwrite the last completed turn's 90% cache hit.
  const live = view.liveFrom({
    conversation: { id: 88 },
    entries,
    docs: {
      'pi.live': {
        run: { turns: 1 },
        generation: {
          message: {
            role: 'assistant',
            stopReason: 'pending',
            content: [{ type: 'text', text: '...' }],
            usage: { input: 20_000, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        },
      },
    },
  } as unknown as Parameters<typeof view.liveFrom>[0]);

  assert.equal(live.contextTokens, 20_000);
  assert.equal(live.cacheReadTokens, 18_000);
  assert.equal(live.cacheHitRatio, 0.9);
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

test('tokensPerSecondOf strictly rejects zero and negative duration boundaries', () => {
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, durationMs: 0 }), undefined);
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, durationMs: -1 }), undefined);
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, decodeDurationMs: 0 }), undefined);
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, decodeDurationMs: -1 }), undefined);
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, decodeDurationMs: 0, durationMs: 0 }), undefined);
  assert.equal(tokensPerSecondOf({ usage: { output: 50 }, decodeDurationMs: 0, durationMs: -10 }), undefined);
});

test('observeDecodeStream clamps decode duration against total durationMs upper bound', async () => {
  const store = new DecodeTimingStore();
  const source = createAssistantMessageEventStream();
  const observed = observeDecodeStream(source, store);

  const partial = makeAssistantMessage({ content: [] });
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

  source.push({ type: 'start', partial });
  source.push({ type: 'text_start', contentIndex: 0, partial });
  source.push({ type: 'text_delta', contentIndex: 0, delta: 'hello', partial });
  await sleep(140);
  source.push({ type: 'done', reason: 'stop', message: final });
  source.end(final);

  for await (const _ of observed) {
    // drain stream
  }
  const decodeMs = store.get(final);
  assert.equal(decodeMs, 60, 'decode duration must be clamped by total durationMs upper bound');
});
