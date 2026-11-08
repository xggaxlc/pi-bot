import assert from 'node:assert/strict';
import test from 'node:test';

// The sidebar's unread watermark is pure logic in `web/src/lib/unread.ts`; the root test runner can import it
// directly (only type positions mention `Storage`, so nothing needs a DOM). See test/entry-merge.test.ts for the
// same pattern.
const { UNREAD_STORAGE_KEY, UNREAD_COUNT_CAP, readWatermarks, writeWatermarks, markWatermark, unreadCount } =
  await import('../web/src/lib/unread.js');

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
  const stale = activity([...Array.from({ length: UNREAD_COUNT_CAP }, (_, i) => 100 - i)]);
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

test('writeWatermarks swallows a failing setItem (private mode / quota)', () => {
  const store = storage() as unknown as FakeStorage;
  store.throwOnWrite = true;
  assert.doesNotThrow(() => writeWatermarks({ dev: 1 }, store as unknown as Storage));
});

test('writeWatermarks round-trips through readWatermarks', () => {
  const store = storage();
  writeWatermarks({ dev: 7, pm: 0 }, store);
  assert.deepEqual(readWatermarks(store), { dev: 7, pm: 0 });
});

test('both helpers are no-ops without a storage (no window, e.g. the server)', () => {
  // No storage argument and no `window` in the Node test runner: nothing is read, nothing throws.
  assert.deepEqual(readWatermarks(), {});
  assert.doesNotThrow(() => writeWatermarks({ dev: 1 }));
});
