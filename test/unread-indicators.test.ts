import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// The watermark logic is pure, but the counting rule is defined on the same `ThreadEntry` the UI renders, so this
// file also imports `live-view.ts` — and that pulls in `config.ts`, which refuses to boot under `PI_BOT_TEST=1`
// unless `PI_BOT_DATA` is a throwaway directory. Set it before the dynamic imports below.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-unread-'));
process.env.PI_BOT_DATA = dataDir;
import { importWeb } from './helpers/web.js';

// The sidebar's unread watermark is pure logic in `web/src/lib/unread.ts`; the root test runner can import it
// directly (only type positions mention `Storage`, so nothing needs a DOM). See test/entry-merge.test.ts for the
// same pattern.
const { UNREAD_STORAGE_KEY, UNREAD_COUNT_CAP, readWatermarks, writeWatermarks, markWatermark, unreadCount } =
  await importWeb('lib/unread');
const { countsAsUnread, createLiveView } = await import('../src/runtime/live-view.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** 最少够用的 `Storage`：只在内存里，且可以模拟隐私模式 / 配额写失败。 */
class FakeStorage {
  private map = new Map<string, string>();
  throwOnWrite = false;
  throwOnRead = false;

  getItem(key: string): string | null {
    if (this.throwOnRead) throw new Error('SecurityError');
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    if (this.throwOnWrite) throw new Error('QuotaExceededError');
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }

  get length(): number {
    return this.map.size;
  }
}

const storage = (): Storage => new FakeStorage() as unknown as Storage;

/** `recentSeqs` newest first, like `/api/unread` returns them. */
const activity = (seqs: number[]) => ({ latestSeq: seqs[0] ?? 0, recentSeqs: seqs });

// ------------------------------------------------------------------ unreadCount

test('no watermark counts every entry in the window as unread', () => {
  assert.equal(unreadCount(activity([12, 11, 10]), undefined), 3);
});

test('a watermark at the newest seq means nothing is unread', () => {
  assert.equal(unreadCount(activity([12, 11, 10]), 12), 0);
});

test('a watermark in the middle counts only the newer entries', () => {
  assert.equal(unreadCount(activity([12, 11, 10, 9, 8]), 10), 2);
});

test('a newer entry outside the window still yields 1 instead of hiding the badge', () => {
  // The window is 30 entries ending below the watermark, yet the conversation moved past it.
  const stale = activity(Array.from({ length: UNREAD_COUNT_CAP }, (_, i) => 100 - i));
  assert.equal(unreadCount(stale, 100), 0);
  assert.equal(unreadCount({ ...stale, latestSeq: 101 }, 100), 1);
});

test('a full window of unread entries returns the cap, which the UI renders as `30+`', () => {
  const full = activity(Array.from({ length: UNREAD_COUNT_CAP }, (_, i) => 130 - i));
  assert.equal(full.recentSeqs.length, UNREAD_COUNT_CAP);
  assert.equal(unreadCount(full, 0), UNREAD_COUNT_CAP);
});

test('an empty conversation is never unread', () => {
  assert.equal(unreadCount(activity([]), undefined), 0);
});

test('a non-finite watermark degrades to "nothing read" rather than NaN', () => {
  assert.equal(unreadCount(activity([5, 4]), Number.NaN), 2);
});

// -------------------------------------------------------------- markWatermark

test('markWatermark only ever raises the stored seq', () => {
  const store = storage();
  markWatermark('dev', 10, store);
  assert.equal(readWatermarks(store).dev, 10);
  // A stale read (e.g. an older response arriving late) must not resurrect old messages.
  markWatermark('dev', 4, store);
  assert.equal(readWatermarks(store).dev, 10);
  markWatermark('dev', 14, store);
  assert.equal(readWatermarks(store).dev, 14);
});

test('markWatermark keeps other bots untouched and survives a throwing storage', () => {
  const store = storage() as unknown as FakeStorage;
  markWatermark('dev', 3, store as unknown as Storage);
  store.throwOnWrite = true;
  const marks = markWatermark('pm', 8, store as unknown as Storage);
  assert.equal(marks.pm, 8);
  // Write failed silently: what was already stored is unchanged, and nothing threw.
  assert.deepEqual(readWatermarks(store as unknown as Storage), { dev: 3 });
});

// ------------------------------------------------------------ storage helpers

test('readWatermarks returns an empty table for corrupt or unexpected values', () => {
  const cases = ['not json', '[]', '"text"', 'null', '{"dev":"12"}', '{"dev":null}', '{"dev":-4}'];
  for (const raw of cases) {
    const store = storage() as unknown as FakeStorage;
    store.setItem(UNREAD_STORAGE_KEY, raw);
    assert.deepEqual(readWatermarks(store as unknown as Storage), {}, `raw=${raw}`);
  }
});

test('readWatermarks keeps the valid entries of a partially bad table', () => {
  const store = storage() as unknown as FakeStorage;
  store.setItem(UNREAD_STORAGE_KEY, '{"dev":42,"tester":"x","pm":-1}');
  assert.deepEqual(readWatermarks(store as unknown as Storage), { dev: 42 });
});

test('readWatermarks never throws when the storage itself throws', () => {
  const store = storage() as unknown as FakeStorage;
  store.throwOnRead = true;
  assert.deepEqual(readWatermarks(store as unknown as Storage), {});
});

test('writeWatermarks swallows a failing setItem (private mode / quota) and leaves the old table intact', () => {
  const store = storage() as unknown as FakeStorage;
  writeWatermarks({ dev: 7 }, store as unknown as Storage);
  store.throwOnWrite = true;
  // Throws are swallowed...
  writeWatermarks({ dev: 1, pm: 2 }, store as unknown as Storage);
  // ...and that is all: the stored table is what it was before the failed write (no half-written table, no
  // silent wipe — otherwise a quota error would clear the whole sidebar and everything would look unread).
  assert.deepEqual(readWatermarks(store as unknown as Storage), { dev: 7 });
});

test('writeWatermarks round-trips through readWatermarks', () => {
  const store = storage();
  writeWatermarks({ dev: 7, pm: 0 }, store);
  assert.deepEqual(readWatermarks(store), { dev: 7, pm: 0 });
});

test('both helpers are no-ops without a storage (no window, e.g. the server)', () => {
  // No storage argument and no `window` in the Node test runner: nothing is read and the write goes nowhere.
  assert.equal((globalThis as { window?: unknown }).window, undefined, 'premise: no window here');
  assert.deepEqual(readWatermarks(), {});
  // The write must be a real no-op, not "threw after half a job": nothing lands anywhere, so reading back (with
  // the same missing storage, and with a fresh one) still yields an empty table.
  assert.equal(writeWatermarks({ dev: 1 }), undefined, 'a no-op write returns nothing and throws nothing');
  assert.deepEqual(readWatermarks(), {}, 'still nothing to read back');
  assert.deepEqual(readWatermarks(storage()), {}, 'nothing leaked into a storage that appears later');
});

// ------------------------------------------------- which entries count as an unread reply

/** Only the collaborators `toThreadEntry` touches; no store, no model catalog, no network. */
const view = createLiveView({
  store: { getBot: () => undefined },
  models: { contextWindow: () => undefined, defaultModelRef: () => 'none/none' },
  threads: { botIdOf: () => undefined },
  memoryDb: { indexChunk: () => {}, indexChunksBatch: () => {} },
} as unknown as Parameters<typeof createLiveView>[0]);

/** An `entries` row as the harness writes it: `model[0]` is the pi-ai message. */
const recordOf = (message: unknown, kind = 'app.chat', data: Record<string, unknown> = {}) =>
  ({ id: 1, conversationId: 1, kind, model: [message], data }) as never;

const counts = (message: unknown, kind?: string, data?: Record<string, unknown>) =>
  countsAsUnread(view.toThreadEntry(recordOf(message, kind, data)));

test('a real assistant reply counts as unread', () => {
  assert.equal(counts({ role: 'assistant', content: [{ type: 'text', text: '跑完了，结果如下。' }] }), true);
});

test('a thinking-only turn does not count: reasoning is not a reply', () => {
  assert.equal(counts({ role: 'assistant', content: [{ type: 'thinking', thinking: '先看看文件。' }] }), false);
});

test('a reply that also reasoned and called tools still counts exactly once', () => {
  const entry = view.toThreadEntry(
    recordOf({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '先看看文件。' },
        { type: 'toolCall', id: 'c1', name: 'bash', arguments: {} },
        { type: 'thinking', thinking: '改这个文件。' },
        { type: 'text', text: '改好了。' },
      ],
    }),
  );
  assert.equal(countsAsUnread(entry), true);
});

test('a user message never counts as unread', () => {
  assert.equal(counts({ role: 'user', content: [{ type: 'text', text: '帮我看看' }] }), false);
});

test('tool results and tool-only assistant turns do not count', () => {
  assert.equal(counts({ role: 'toolResult', toolName: 'bash', content: [{ type: 'text', text: 'ok' }] }), false);
  assert.equal(
    counts({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] }),
    false,
  );
});

test('a cross-bot message counts, a task card does not', () => {
  assert.equal(
    counts({ role: 'user', content: [] }, 'app.bot-message', {
      from: 'pm',
      to: 'dev-2',
      text: '任务：修一下',
      direction: 'request',
    }),
    true,
  );
  assert.equal(
    counts({ role: 'user', content: [] }, 'app.task-card', { taskId: 't1', to: 'dev-2', title: '修一下', status: 'running' }),
    false,
  );
});

test('a scheduled-task report counts', () => {
  assert.equal(
    counts({ role: 'assistant', content: [] }, 'app.scheduled-report', {
      scheduleId: 's1',
      runId: 'r1',
      title: '巡检',
      status: 'completed',
      text: '一切正常',
    }),
    true,
  );
});

test('context resets and compaction summaries do not count', () => {
  const reset = { id: 1, conversationId: 1, kind: 'pi.reset', model: [{ role: 'user', content: [] }], data: {} };
  assert.equal(countsAsUnread(view.toThreadEntry(reset as never)), false);
  const compaction = { id: 2, conversationId: 1, kind: 'pi.compaction', model: [{ role: 'user', content: [] }], data: {} };
  assert.equal(countsAsUnread(view.toThreadEntry(compaction as never)), false);
});

test('a tool-heavy answer adds exactly one unread instead of one per entry', () => {
  const messages = [
    { role: 'assistant', content: [{ type: 'thinking', thinking: '想' }, { type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] },
    { role: 'toolResult', toolName: 'bash', content: [{ type: 'text', text: 'out' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '再想' }, { type: 'toolCall', id: 'c2', name: 'bash', arguments: {} }] },
    { role: 'toolResult', toolName: 'bash', content: [{ type: 'text', text: 'out2' }] },
    { role: 'assistant', content: [{ type: 'text', text: '完成了。' }] },
  ];
  const counted = messages.filter((message) => countsAsUnread(view.toThreadEntry(recordOf(message))));
  assert.equal(counted.length, 1);
});
