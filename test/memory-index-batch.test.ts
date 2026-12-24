import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-index-batch-'));
// Throwaway data dir before anything reads `PATHS` (`src/config.ts` refuses to run tests against ~/.pi-bot).
process.env.PI_BOT_DATA = data;

const { MemoryDb } = await import('../src/memory/db.js');
const { createLiveView } = await import('../src/runtime/live-view.js');

type IndexChunk = Parameters<InstanceType<typeof MemoryDb>['indexChunk']>[0];

const chunk = (entryId: number, text: string, conversationId = '1'): IndexChunk => ({
  conversationId,
  entryId: String(entryId),
  botId: 'bot-1',
  kind: 'user',
  ts: 1_000 + entryId,
  text,
});

const withDb = (fn: (db: InstanceType<typeof MemoryDb>) => void): void => {
  const dir = fs.mkdtempSync(path.join(data, 'db-'));
  const db = new MemoryDb(path.join(dir, 'memory.db'));
  try {
    fn(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

test('indexChunksBatch writes a whole batch in ONE transaction: a row that fails rolls the earlier ones back', () => {
  withDb((db) => {
    // The third row cannot be *bound* (an object is not an SQLite value), so `run()` throws **inside** the
    // transaction — after rows 1 and 2 have already been inserted by the same transaction. This is the negative
    // control for the batched write path: with one transaction per row (the shape `indexChunk` had before this
    // change) rows 1 and 2 are already committed, the rollback never happens, and the assertion below fails.
    assert.throws(() =>
      db.indexChunksBatch([chunk(1, 'first row'), chunk(2, 'second row'), { ...chunk(3, 'boom'), botId: {} as never }]),
    );
    assert.deepEqual([...db.indexedEntries('1')], [], 'a failed batch must leave no half-written rows');
  });
});

test('indexChunksBatch skips blank text and duplicates per row, and trims what it writes', () => {
  withDb((db) => {
    db.indexChunk(chunk(1, 'already indexed'));

    db.indexChunksBatch([
      chunk(1, 'already indexed'), // duplicate of a row already in `chunks`
      chunk(2, '   '), // blank: never indexable, but the rest of the batch still is
      chunk(3, 'third'),
      chunk(3, 'third again'), // duplicate inside the batch itself
      chunk(4, '  padded  '),
    ]);

    assert.deepEqual([...db.indexedEntries('1')].sort(), ['1', '3', '4']);
    // The FTS row is written by hand from the same value, so a mismatch here would make a hit point at other text.
    assert.deepEqual(
      db.searchChunks('padded', ['bot-1'], 5).map((hit) => hit.text),
      ['padded'],
    );
  });
});

test('drainIndexQueue writes queued chunks through indexChunksBatch, not row by row', () => {
  const dir = fs.mkdtempSync(path.join(data, 'drain-'));
  const db = new MemoryDb(path.join(dir, 'memory.db'));
  try {
    let batches = 0;
    let batchedRows = 0;
    let singleRows = 0;
    const live = createLiveView({
      store: {} as never,
      models: {} as never,
      threads: { botIdOf: () => 'bot-1' },
      memoryDb: {
        indexChunk: () => {
          singleRows += 1;
        },
        indexChunksBatch: (chunks) => {
          batches += 1;
          batchedRows += chunks.length;
          db.indexChunksBatch(chunks);
        },
      },
      decisionOf: () => undefined,
    });

    for (let i = 1; i <= 120; i += 1) live.pushIndexChunk(chunk(i, `batched row ${i}`));
    assert.equal(live.drainIndexQueue(), 120);

    assert.equal(db.indexedEntries('1').size, 120, 'every queued chunk still reaches chunks');
    assert.equal(singleRows, 0, 'a batch that succeeds must not fall back to one transaction per row');
    assert.ok(batchedRows >= 120, `the drain must use the batch API (batched ${batchedRows} rows)`);
    // 120 rows at 25 per batch (the first slice row is written alone by design) — well under one-per-row.
    assert.ok(batches <= 10, `expected a handful of transactions, got ${batches}`);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failing batch is retried row by row, so one bad chunk does not take the rest with it', () => {
  const dir = fs.mkdtempSync(path.join(data, 'retry-'));
  const db = new MemoryDb(path.join(dir, 'memory.db'));
  try {
    let rejectPoison = true;
    let singleRows = 0;
    const live = createLiveView({
      store: {} as never,
      models: {} as never,
      threads: { botIdOf: () => 'bot-1' },
      memoryDb: {
        indexChunk: (input) => {
          singleRows += 1;
          db.indexChunk(input);
        },
        indexChunksBatch: (chunks) => {
          if (rejectPoison && chunks.some((input) => input.text.includes('poison'))) throw new Error('boom');
          db.indexChunksBatch(chunks);
        },
      },
      decisionOf: () => undefined,
    });
    rejectPoison = true;

    live.pushIndexChunk(chunk(1, 'good one'));
    live.pushIndexChunk(chunk(2, 'poison row'));
    live.pushIndexChunk(chunk(3, 'good two'));
    live.drainIndexQueue();

    assert.ok(singleRows > 0, 'the failed batch must be retried one row at a time');
    assert.deepEqual([...db.indexedEntries('1')].sort(), ['1', '2', '3'], 'the healthy rows still land');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the queue is consumed by a cursor, not shift(): a partial drain leaves the array in place', () => {
  const dir = fs.mkdtempSync(path.join(data, 'cursor-'));
  const db = new MemoryDb(path.join(dir, 'memory.db'));
  try {
    const live = createLiveView({
      store: {} as never,
      models: {} as never,
      threads: { botIdOf: () => 'bot-1' },
      memoryDb: db,
      decisionOf: () => undefined,
    });

    for (let i = 1; i <= 200; i += 1) live.pushIndexChunk(chunk(i, `cursor row ${i}`));
    const queued = live.indexQueueStats().pending;
    assert.equal(queued, 200);

    // One row out of 200: `shift()` would drop the array to 199 immediately, the cursor leaves it untouched until
    // the consumed half makes a compact worth its O(n) cost.
    assert.equal(live.drainIndexQueue({ maxItems: 1 }), 1);
    assert.equal(live.indexQueueStats().pending, 199, 'pending counts what the cursor has not consumed');
    assert.equal(live.memoryIndexQueue.length, 200, 'consuming is a cursor move, not a re-allocation per row');

    assert.equal(live.drainIndexQueue(), 199);
    assert.equal(live.indexQueueStats().pending, 0);
    assert.equal(live.memoryIndexQueue.length, 0, 'a fully drained queue is compacted back to empty');
    assert.equal(db.indexedEntries('1').size, 200);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the cap drops the oldest PENDING chunks (never the consumed prefix) and keeps the array bounded', () => {
  const dir = fs.mkdtempSync(path.join(data, 'cap-'));
  const db = new MemoryDb(path.join(dir, 'memory.db'));
  try {
    const live = createLiveView({
      store: {} as never,
      models: {} as never,
      threads: { botIdOf: () => 'bot-1' },
      memoryDb: db,
      decisionOf: () => undefined,
    });

    const cap = live.indexQueueStats().max;
    // Half-consumed queue first: the cursor must not be mistaken for the oldest pending chunk.
    for (let i = 1; i <= 100; i += 1) live.pushIndexChunk(chunk(i, `prefix row ${i}`));
    live.drainIndexQueue({ maxItems: 60 });
    assert.equal(live.indexQueueStats().pending, 40);

    const overflow = 300;
    for (let i = 101; i <= cap + overflow; i += 1) live.pushIndexChunk(chunk(i, `flood row ${i}`));

    const stats = live.indexQueueStats();
    assert.equal(stats.pending, cap, 'the cap bounds pending chunks, not array slots');
    assert.equal(stats.dropped, 40 + (cap + overflow - 100) - cap, 'the consumed prefix is not counted as dropped');
    // Newest kept: the freshest messages survive a flood.
    assert.equal(live.memoryIndexQueue.at(-1)?.entryId, String(cap + overflow));
    assert.ok(
      live.memoryIndexQueue.length <= cap + cap / 2,
      `the array must not grow past the cap by more than the compaction slack (length ${live.memoryIndexQueue.length})`,
    );

    live.drainIndexQueue();
    assert.equal(live.indexQueueStats().pending, 0);
    assert.equal(live.memoryIndexQueue.length, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('openDb leaves every SQLite connection on the measured hot-path PRAGMAs', async () => {
  const { openDb } = await import('../src/util/db.js');
  const dir = fs.mkdtempSync(path.join(data, 'pragma-'));
  const file = path.join(dir, 'pragma.db');
  const read = (db: ReturnType<typeof openDb>, name: string): unknown =>
    Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];
  try {
    const db = openDb(file);
    try {
      /****************************************
       * synchronous = 1 (NORMAL). SQLite's default is 2 (FULL) — see `SYNCHRONOUS_NORMAL` in `src/util/db.ts` for
       * exactly which guarantee is traded away.
       ****************************************/
      assert.equal(Number(read(db, 'synchronous')), 1);
      assert.equal(Number(read(db, 'temp_store')), 2, 'temp_store = MEMORY (2), not the 0 FILE default');
      assert.equal(Number(read(db, 'cache_size')), -16_000, '16 MiB page cache, not the -2000 (2 MiB) default');
      assert.equal(Number(read(db, 'mmap_size')), 0, 'mmap stays off until it is measured');
    } finally {
      db.close();
    }

    // Read-only connections take the same per-connection settings; only the journal mode is left alone there.
    const ro = openDb(file, { readOnly: true });
    try {
      assert.equal(Number(read(ro, 'synchronous')), 1);
      assert.equal(Number(read(ro, 'temp_store')), 2);
      assert.equal(Number(read(ro, 'cache_size')), -16_000);
    } finally {
      ro.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('searchChunks escapes SQLite LIKE wildcards (%, _, \\)', () => {
  withDb((db) => {
    db.indexChunksBatch([
      chunk(1, 'cpu reached 100% today'),
      chunk(2, 'buffer size 1000 bytes'),
      chunk(3, 'flag foo_bar enabled'),
      chunk(4, 'token fooxbar enabled'),
      chunk(5, 'path a\\b saved'),
      chunk(6, 'string ab saved'),
    ]);

    assert.deepEqual(
      db.searchChunks('100%', ['bot-1'], 10).map((hit) => hit.entryId),
      ['1'],
    );
    assert.deepEqual(
      db.searchChunks('foo_bar', ['bot-1'], 10).map((hit) => hit.entryId),
      ['3'],
    );
    assert.deepEqual(
      db.searchChunks('a\\b', ['bot-1'], 10).map((hit) => hit.entryId),
      ['5'],
    );
  });
});

test('recall backfill helpers: oldest indexed entry id, watermark reset, one-time marker', () => {
  withDb((db) => {
    // Entry ids 9 and 10: numeric MIN(CAST(entry_id AS INTEGER)) is 9, lexical MIN would be '10'.
    db.indexChunksBatch([chunk(9, 'alpha nine'), chunk(10, 'alpha ten')]);
    assert.equal(db.minIndexedEntryId('1'), 9, 'oldest indexed entry id is numeric, not lexical');
    assert.equal(db.minIndexedEntryId('missing'), undefined, 'a conversation with no chunks has no oldest id');

    db.setRecallSeedHead('1', 10);
    assert.equal(db.recallSeedHead('1'), 10);
    db.resetRecallSeedHead('1');
    assert.equal(db.recallSeedHead('1'), undefined, 'reset drops the watermark so the seed rescans from entry 1');
    assert.deepEqual([...db.indexedEntries('1')].sort(), ['10', '9'], 'chunks are not touched by a watermark reset');

    assert.equal(db.recallBackfillDone(), false);
    db.markRecallBackfillDone();
    assert.equal(db.recallBackfillDone(), true, 'the one-time marker persists in index_state');
  });
});

