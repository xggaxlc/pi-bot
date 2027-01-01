/**
 * T2: `cachedPrepare` caches the *compiled* statement, not results and not parameters.
 *
 * The one assertion that matters is the first block: the same SQL prepared twice must compile once. Everything
 * else guards the properties that make the cache safe to put on a hot path — parameters still bind per call,
 * results are never stale, the cache dies with its connection, and two connections never share statements.
 *
 * The negative control is at the bottom of the first block: replacing `cachedPrepare` with a plain
 * `db.prepare(db, sql)` call turns the compile counter from 1 to 10 000. (Verified by hand, see the T2 report.)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-cached-prepare-'));
// Throwaway data dir before anything reads `PATHS` (`src/config.ts` refuses to run tests against ~/.pi-bot).
process.env.PI_BOT_DATA = data;

const { openDb, cachedPrepare, cachedStatementCount } = await import('../src/util/db.js');
const { createReceiptOutboxSchema, enqueueReceipt, getReceipt } = await import(
  '../src/runtime/delivery/receipt-outbox-store.js'
);
const { createThreadIndexSchema, threadIndexRow, upsertThreadIndexRows } = await import(
  '../src/db/thread-index.js'
);
const { createWorkItemsSchema } = await import('../src/runtime/work-items-write.js');
const { setWorkItemProgress } = await import('../src/runtime/work-items-mutate.js');

type Db = ReturnType<typeof openDb>;

let fileSeq = 0;
const freshDb = (): Db => openDb(path.join(data, `cached-prepare-${(fileSeq += 1)}.db`));

/**
 * Count `prepare` calls on one connection.
 *
 * `db.prepare` is a prototype method, so an own-property wrapper shadows it for this connection only and every
 * caller — including `cachedPrepare` — goes through the counter.
 */
const countPrepares = (db: Db): { readonly calls: () => number } => {
  const original = db.prepare.bind(db);
  let calls = 0;
  db.prepare = ((sql: string) => {
    calls += 1;
    return original(sql);
  }) as Db['prepare'];
  return { calls: () => calls };
};

// ------------------------------------------------------------------ the claim

test('the same SQL is compiled once, however often it runs', () => {
  const db = freshDb();
  db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, n INTEGER)');
  const counter = countPrepares(db);

  const sql = 'INSERT INTO items (id, n) VALUES (?, ?)';
  for (let i = 0; i < 10_000; i += 1) cachedPrepare(db, sql).run(`i-${i}`, i);

  assert.equal(counter.calls(), 1, 'ten thousand runs, one compile');
  assert.equal(cachedStatementCount(db), 1);
  // …and the rows really landed: the cache must not have skipped the work.
  assert.equal((cachedPrepare(db, 'SELECT COUNT(*) AS n FROM items').get() as { n: number }).n, 10_000);
  db.close();
});

test('a different SQL text compiles its own statement; the first stays cached', () => {
  const db = freshDb();
  db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, n INTEGER)');
  const counter = countPrepares(db);

  const insert = 'INSERT INTO items (id, n) VALUES (?, ?)';
  for (let i = 0; i < 3; i += 1) cachedPrepare(db, insert).run(`i-${i}`, i);
  cachedPrepare(db, 'SELECT n FROM items WHERE id = ?').get('i-1');
  cachedPrepare(db, 'SELECT COUNT(*) AS n FROM items').get();
  for (let i = 3; i < 6; i += 1) cachedPrepare(db, insert).run(`i-${i}`, i);

  assert.equal(counter.calls(), 3, 'three distinct SQL texts, three compiles');
  assert.equal(cachedStatementCount(db), 3);
  db.close();
});

// ------------------------------------------------------------------ parameters and results

test('parameters bind per call: one cached statement serves every value', () => {
  const db = freshDb();
  db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, n INTEGER)');
  const insert = cachedPrepare(db, 'INSERT INTO items (id, n) VALUES (?, ?)');
  const read = cachedPrepare(db, 'SELECT n FROM items WHERE id = ?');

  for (const [id, n] of [['a', 1], ['b', 2], ['c', 3]] as const) {
    insert.run(id, n);
    assert.equal((read.get(id) as { n: number }).n, n, `the value bound for ${id} is the one read back`);
  }
  assert.equal((read.get('a') as { n: number }).n, 1, 'the first binding is untouched by the later ones');
  db.close();
});

test('results are never cached: a write between two reads is visible', () => {
  const db = freshDb();
  db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, n INTEGER)');
  const count = cachedPrepare(db, 'SELECT COUNT(*) AS n FROM items');

  assert.equal((count.get() as { n: number }).n, 0);
  cachedPrepare(db, 'INSERT INTO items (id, n) VALUES (?, ?)').run('a', 1);
  assert.equal((count.get() as { n: number }).n, 1, 'the second read ran again, it did not replay the first');
  cachedPrepare(db, 'DELETE FROM items WHERE id = ?').run('a');
  assert.equal((count.get() as { n: number }).n, 0);
  db.close();
});

test('a cached statement still sees DDL: the schema change is picked up, not cached', () => {
  const db = freshDb();
  db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, n INTEGER)');
  const read = cachedPrepare(db, 'SELECT n FROM items');
  assert.deepEqual(read.all(), []);
  db.exec('ALTER TABLE items ADD COLUMN label TEXT');
  cachedPrepare(db, "INSERT INTO items (id, n, label) VALUES (?, ?, 'x')").run('a', 1);
  assert.deepEqual(read.all().map((row) => ({ ...(row as object) })), [{ n: 1 }]);
  db.close();
});

// ------------------------------------------------------------------ lifetime

test('the cache dies with its connection: a new connection compiles again', () => {
  const file = path.join(data, 'lifetime.db');
  const first = openDb(file);
  first.exec('CREATE TABLE items (id TEXT PRIMARY KEY, n INTEGER)');
  cachedPrepare(first, 'SELECT COUNT(*) AS n FROM items').get();
  assert.equal(cachedStatementCount(first), 1);
  first.close();

  // A WeakMap keyed by the connection object: the closed one's entries are unreachable, so the new connection
  // starts empty and its statements are compiled against *its* schema, not the old one's.
  const second = openDb(file);
  const counter = countPrepares(second);
  cachedPrepare(second, 'SELECT COUNT(*) AS n FROM items').get();
  assert.equal(counter.calls(), 1, 'a fresh connection has nothing cached');
  second.close();
});

test('two connections to one file never share a statement', () => {
  const file = path.join(data, 'shared.db');
  const a = openDb(file);
  a.exec('CREATE TABLE items (id TEXT PRIMARY KEY, n INTEGER)');
  a.close();
  const b = openDb(file);
  const c = openDb(file, { readOnly: true });

  cachedPrepare(b, 'SELECT COUNT(*) AS n FROM items').get();
  cachedPrepare(c, 'SELECT COUNT(*) AS n FROM items').get();
  assert.equal(cachedStatementCount(b), 1);
  assert.equal(cachedStatementCount(c), 1, 'each connection keeps its own map');

  // Closing one leaves the other usable — a shared map would have handed out a finalized statement here.
  b.close();
  assert.equal((cachedPrepare(c, 'SELECT COUNT(*) AS n FROM items').get() as { n: number }).n, 0);
  c.close();
});

// ------------------------------------------------------------------ the switched hot paths

test('work_items: a repeated point read compiles once across the whole run', () => {
  const db = freshDb();
  createWorkItemsSchema(db);
  const counter = countPrepares(db);

  db.exec(
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, status, title, created_at, updated_at)
     VALUES ('w1', 'assignment', 'bot-1', 'bot-1', 'queued', 't', 1, 1)`,
  );
  for (let i = 0; i < 100; i += 1) {
    // `setWorkItemProgress` is the per-report write on the hottest `work_items` path.
    assert.equal(setWorkItemProgress(db, 'w1', `p${i}`, i), true);
  }
  assert.equal(counter.calls(), 1, 'one SQL text, one compile, hundred writes');
  db.close();
});

test('receipts: getReceipt reuses its two statements', () => {
  const db = freshDb();
  createReceiptOutboxSchema(db);
  enqueueReceipt(db, {
    id: 'r1',
    kind: 'assignment',
    conversationId: 'c1',
    workIds: ['w1'],
    createdAt: 1,
    now: 1,
  });
  const counter = countPrepares(db);

  for (let i = 0; i < 100; i += 1) {
    const row = getReceipt(db, 'r1');
    assert.equal(row?.id, 'r1');
    assert.deepEqual(row?.workIds, ['w1'], 'the links are read every time, not memoized');
  }
  assert.equal(counter.calls(), 2, 'SELECT * FROM receipts + the work-id join, two compiles for hundred reads');
  db.close();
});

test('thread_index: the point read and the upsert are each compiled once', () => {
  const db = freshDb();
  createThreadIndexSchema(db);
  const counter = countPrepares(db);

  for (let i = 0; i < 100; i += 1) {
    upsertThreadIndexRows(db, [
      {
        conversationId: `c${i}`,
        botId: 'bot-1',
        kind: 'dm',
        taskId: '',
        title: `t${i}`,
        depth: 0,
        createdAt: i,
        archived: false,
      },
    ]);
    assert.equal(threadIndexRow(db, `c${i}`)?.title, `t${i}`);
  }
  assert.equal(counter.calls(), 2, 'upsert + point read; two compiles for hundred rounds');
  db.close();
});

fs.rmSync(data, { recursive: true, force: true });
