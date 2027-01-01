import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Worker } from 'node:worker_threads';

// Throwaway data dir before anything reads `PATHS`.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-db-busy-'));
process.env.PI_BOT_DATA = data;

const { BUSY_TIMEOUT_MS, openDb } = await import('../src/util/db.js');
const { BotDb } = await import('../src/db.js');
const { MemoryDb } = await import('../src/memory/db.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

/** `PRAGMA busy_timeout` reports the value under the column name `timeout`, not `busy_timeout`. */
const pragma = (db: { prepare: (sql: string) => { get: () => unknown } }, name: string): Record<string, unknown> =>
  db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>;

test('bot.db and memory.db open with WAL, a 5000ms busy timeout and foreign keys on (M-a)', () => {
  assert.equal(BUSY_TIMEOUT_MS, 5000, 'the default is the number the plan promises');

  const bot = new BotDb(path.join(data, 'bot.db'));
  try {
    assert.equal(String(pragma(bot.db, 'journal_mode').journal_mode), 'wal');
    assert.equal(Number(pragma(bot.db, 'busy_timeout').timeout), 5000);
    assert.equal(Number(pragma(bot.db, 'foreign_keys').foreign_keys), 1);
    assert.equal(Number(pragma(bot.db, 'synchronous').synchronous), 1, 'bot.db stays NORMAL');
  } finally {
    bot.close();
  }

  const memory = new MemoryDb(path.join(data, 'memory.db'));
  try {
    assert.equal(String(pragma(memory.db, 'journal_mode').journal_mode), 'wal');
    assert.equal(Number(pragma(memory.db, 'busy_timeout').timeout), 5000);
    assert.equal(Number(pragma(memory.db, 'foreign_keys').foreign_keys), 1);
    assert.equal(Number(pragma(memory.db, 'synchronous').synchronous), 1, 'memory.db stays NORMAL');
  } finally {
    memory.close();
  }
});

test('the timeout is a parameter: a blocked writer waits for it and then reports SQLITE_BUSY', () => {
  const file = path.join(data, 'busy.db');
  const holder = openDb(file, { busyTimeoutMs: 300 });
  const blocked = openDb(file, { busyTimeoutMs: 300 });
  try {
    holder.exec('CREATE TABLE t (v TEXT)');
    holder.exec('BEGIN IMMEDIATE');
    holder.prepare('INSERT INTO t (v) VALUES (?)').run('first');

    const started = Date.now();
    assert.throws(
      () => blocked.prepare('INSERT INTO t (v) VALUES (?)').run('second'),
      /locked|busy/i,
      'the second writer gives up with SQLITE_BUSY, not with a schema/connection error',
    );
    const waited = Date.now() - started;
    assert.ok(waited >= 250, `waited ${waited}ms: it must actually ride out the timeout, not fail at once`);
    assert.ok(waited < 5000, `waited ${waited}ms: the per-connection override (300ms) is the limit, not the default`);

    holder.exec('COMMIT');
    assert.equal(Number((blocked.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n), 1);
  } finally {
    holder.close();
    blocked.close();
  }
});

test('a writer waits for a lock held by another thread and then succeeds instead of throwing', async () => {
  const file = path.join(data, 'wait.db');
  const holder = openDb(file);
  holder.exec('CREATE TABLE t (v TEXT)');
  holder.exec('BEGIN IMMEDIATE');
  holder.prepare('INSERT INTO t (v) VALUES (?)').run('holder');

  // The write has to come from another thread: `node:sqlite` is synchronous, so a second connection in
  // this thread would freeze the event loop and nothing could ever release the lock.
  const worker = new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData.file);
    db.exec('PRAGMA busy_timeout = 3000');
    parentPort.postMessage({ phase: 'ready' });
    const started = Date.now();
    try {
      db.prepare('INSERT INTO t (v) VALUES (?)').run('worker');
      parentPort.postMessage({ phase: 'done', ok: true, waited: Date.now() - started });
    } catch (error) {
      parentPort.postMessage({ phase: 'done', ok: false, waited: Date.now() - started, error: String(error?.message) });
    } finally {
      db.close();
    }
    `,
    { eval: true, workerData: { file } },
  );

  try {
    const messages: { phase: string; ok?: boolean; waited?: number; error?: string }[] = [];
    const done = new Promise<void>((resolve, reject) => {
      worker.on('message', (message) => {
        messages.push(message);
        if (message.phase === 'done') resolve();
      });
      worker.on('error', reject);
    });

    // Wait until the worker is definitely blocked inside its INSERT, hold the lock a moment longer, then commit.
    while (!messages.some((message) => message.phase === 'ready')) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 300));
    holder.exec('COMMIT');

    await done;
    const result = messages.find((message) => message.phase === 'done')!;
    assert.equal(result.ok, true, `the waiting writer must succeed, got: ${result.error ?? ''}`);
    assert.ok((result.waited ?? 0) >= 200, `waited ${result.waited}ms: it blocked on the lock instead of failing`);
    assert.equal(Number((holder.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n), 2);
  } finally {
    holder.close();
    await worker.terminate();
  }
});

test('synchronous defaults to NORMAL and can be raised to FULL for one connection', () => {
  const normal = openDb(path.join(data, 'sync-normal.db'));
  const explicit = openDb(path.join(data, 'sync-explicit.db'), { synchronous: 'NORMAL' });
  const full = openDb(path.join(data, 'sync-full.db'), { synchronous: 'FULL' });
  try {
    assert.equal(Number(pragma(normal, 'synchronous').synchronous), 1);
    assert.equal(Number(pragma(explicit, 'synchronous').synchronous), 1);
    assert.equal(Number(pragma(full, 'synchronous').synchronous), 2);
  } finally {
    normal.close();
    explicit.close();
    full.close();
  }
  assert.throws(
    () => openDb(path.join(data, 'sync-bad.db'), { synchronous: 'OFF' as 'FULL' }),
    /synchronous/,
  );

  // `revoke()` lives on this connection. Dropping the option turns the DELETE back into NORMAL.
  const sessions = fs.readFileSync(path.join(import.meta.dirname, '../src/runtime/browser-ext/sessions.ts'), 'utf8');
  assert.match(sessions, /openDb\(file,\s*\{\s*synchronous:\s*'FULL'\s*\}\)/);
});

test('a read-only connection reads but cannot write, and leaves journal_mode alone', () => {
  const file = path.join(data, 'readonly.db');
  const writer = openDb(file);
  writer.exec('CREATE TABLE t (v TEXT)');
  writer.prepare('INSERT INTO t (v) VALUES (?)').run('x');

  // The writer stays open on purpose: its `-shm` exists, so a reader needs no write access to the file.
  try {
    for (const readonly of [openDb(file, { readOnly: true }), openDb(`file:${file}?mode=ro`)]) {
      try {
        assert.equal(Number((readonly.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n), 1);
        // Opening a WAL database read-only must not try to (re)set the journal mode: that is a write, and on
        // some filesystems it is exactly what makes a read-only open fail.
        assert.equal(String(pragma(readonly, 'journal_mode').journal_mode), 'wal');
        assert.throws(() => readonly.exec("INSERT INTO t (v) VALUES ('y')"), /readonly/i);
      } finally {
        readonly.close();
      }
    }
    assert.throws(() => openDb(path.join(data, 'missing.db'), { readOnly: true }), /unable to open|cannot open/i);
    assert.equal(fs.existsSync(path.join(data, 'missing.db')), false, 'a read-only open never creates the file');
  } finally {
    writer.close();
  }
});
