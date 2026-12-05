import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { EntryRecord } from '@earendil-works/pi-durable';

// Physical isolation: `config.ts` is read at module load and refuses to boot under `PI_BOT_TEST=1` unless
// `PI_BOT_DATA` is a throwaway absolute path — so it must be set before any business module is imported.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-thinking-'));
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_TEST = '1';

const { createLiveView } = await import('../src/runtime/live-view.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Only the collaborators `toThreadEntry` / `liveFrom` touch; no store, no model catalog, no network. */
const view = createLiveView({
  store: { getBot: () => undefined },
  models: { contextWindow: () => undefined, defaultModelRef: () => 'none/none' },
  threads: { botIdOf: () => undefined },
  memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
} as unknown as Parameters<typeof createLiveView>[0]);

/** An `entries` row as the harness writes it: `model[0]` is the pi-ai message. */
const recordOf = (message: unknown): EntryRecord =>
  ({
    id: 1,
    conversationId: 1,
    kind: 'app.chat',
    model: [message],
    data: {},
  }) as unknown as EntryRecord;

const conversationView = (docs: Record<string, unknown>): Parameters<typeof view.liveFrom>[0] =>
  ({ conversation: { id: 1 }, entries: [], docs }) as unknown as Parameters<typeof view.liveFrom>[0];

test('structured thinking blocks land on ThreadEntry.thinking, never in text or on the wire signatures', () => {
  const entry = view.toThreadEntry(
    recordOf({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '先看看目录结构。', thinkingSignature: 'opaque-sig-1' },
        { type: 'text', text: '目录是这样的。' },
      ],
    }),
  );
  assert.ok(entry);
  assert.equal(entry.thinking, '先看看目录结构。');
  assert.equal(entry.text, '目录是这样的。');
  // The signature is a provider payload (for redacted blocks it *is* the reasoning), so it must not leak.
  assert.ok(!JSON.stringify(entry).includes('opaque-sig-1'));
});

test('an assistant turn with thinking but no text survives toThreadEntry', () => {
  const entry = view.toThreadEntry(
    recordOf({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '需要先跑一下测试。' },
        { type: 'toolCall', id: 'call-1', name: 'bash', arguments: {} },
      ],
    }),
  );
  assert.ok(entry, 'thinking-only turn must not be dropped: the UI has nothing to render otherwise');
  assert.equal(entry.role, 'assistant');
  assert.equal(entry.text, '');
  assert.equal(entry.thinking, '需要先跑一下测试。');
});

test('a tool-only assistant turn without reasoning is still dropped (visibility unchanged)', () => {
  const entry = view.toThreadEntry(
    recordOf({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: {} }],
    }),
  );
  assert.equal(entry, undefined);
});

test('redacted thinking is skipped and carries no text', () => {
  const entry = view.toThreadEntry(
    recordOf({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'encrypted-payload', thinkingSignature: 'enc', redacted: true },
        { type: 'text', text: '好的。' },
      ],
    }),
  );
  assert.ok(entry);
  assert.equal(entry.thinking, undefined);
  assert.equal(entry.text, '好的。');
  assert.ok(!JSON.stringify(entry).includes('encrypted-payload'));
  assert.ok(!JSON.stringify(entry).includes('"enc"'));
});

test('multiple thinking blocks are joined in order, and thinking stays out of text', () => {
  const entry = view.toThreadEntry(
    recordOf({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '第一步' },
        { type: 'text', text: '正文' },
        { type: 'thinking', thinking: '第二步' },
      ],
    }),
  );
  assert.ok(entry);
  assert.equal(entry.thinking, '第一步\n\n第二步');
  assert.equal(entry.text, '正文');
});

test('blank thinking is omitted rather than sent as an empty field', () => {
  const entry = view.toThreadEntry(
    recordOf({ role: 'assistant', content: [{ type: 'thinking', thinking: '   ' }, { type: 'text', text: '好' }] }),
  );
  assert.ok(entry);
  // `undefined` never reaches the client: the field is dropped by JSON serialisation.
  assert.equal(entry.thinking, undefined);
});

test('liveFrom exposes the in-flight reasoning as partialThinking', () => {
  const state = view.liveFrom(
    conversationView({
      'pi.live': {
        run: {},
        generation: {
          message: {
            content: [
              { type: 'thinking', thinking: '正在推理…', thinkingSignature: 'sig' },
              { type: 'thinking', thinking: '不该出现', thinkingSignature: 'enc', redacted: true },
            ],
          },
        },
      },
    }),
  );
  assert.equal(state.partialThinking, '正在推理…');
  assert.equal(state.partial, '');
  assert.ok(!JSON.stringify(state).includes('"sig"'));
});

test('liveFrom reports no partialThinking when the generation is not reasoning', () => {
  const state = view.liveFrom(
    conversationView({ 'pi.live': { run: {}, generation: { message: { content: [{ type: 'text', text: '嗯' }] } } } }),
  );
  assert.equal(state.partial, '嗯');
  assert.equal(state.partialThinking, '');
});

test('liveFrom projects cacheReadTokens, cacheHitRatio, and tokensPerSecond from the newest assistant entry', () => {
  const state = view.liveFrom({
    conversation: { id: 99 },
    entries: [
      recordOf({
        role: 'assistant',
        content: [{ type: 'text', text: '完成' }],
        usage: { input: 2000, output: 180, cacheRead: 8000, cacheWrite: 0 },
        durationMs: 4000,
      }),
    ],
    docs: {},
  } as unknown as Parameters<typeof view.liveFrom>[0]);

  assert.equal(state.contextTokens, 10_000);
  assert.equal(state.cacheReadTokens, 8000);
  assert.equal(state.cacheHitRatio, 0.8);
  assert.equal(state.tokensPerSecond, 45);
});
