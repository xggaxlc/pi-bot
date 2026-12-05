import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { ensureDir } from '../config.js';
import { createLogger } from '../log.js';

const log = createLogger('db');

/**
 * Default `PRAGMA busy_timeout` (M-a, `docs/archive/refactor/02-memory.md` §4).
 *
 * SQLite defaults to **0**: a second writer gets `SQLITE_BUSY` the instant the lock is held, so a CLI
 * reader, a `doctor` run or a second process simply loses. 5s is long enough to ride out a slow
 * migration or checkpoint on a small file and short enough that a real deadlock still surfaces.
 */
export const BUSY_TIMEOUT_MS = 5000;

/**
 * `PRAGMA cache_size`, in KiB, negative so it is a **size** and not a page count (SQLite's positive form means
 * pages, and the meaning of a page count changes with `page_size`). −16000 = 16 MiB, against SQLite's default 2 MB.
 * Measured on this repo's own hot paths, the default is the difference between a scan that hits the page cache and
 * one that keeps re-reading evicted pages.
 */
const CACHE_SIZE_KIB = -16_000;

/**
 * `PRAGMA synchronous = NORMAL` (1), set on every connection here.
 *
 * SQLite's default is `FULL` (2), which in WAL mode fsyncs on **every commit**. `NORMAL` skips those and only syncs
 * at checkpoint time. What that costs, precisely: a **process** crash loses nothing committed (the WAL is still on
 * the filesystem); an **OS crash or power loss** may lose recently committed transactions, but the database itself
 * stays consistent — no half-written row, no corrupt index. WAL + `NORMAL` is the pairing SQLite's own docs
 * recommend for exactly this reason.
 *
 * This is the one setting in `openDb` that trades durability for throughput, so it is named rather than inlined.
 * The default stays `NORMAL`. A connection that must survive a power cut passes `{ synchronous: 'FULL' }` —
 * `browser-sessions` does, because `revoke()` is a DELETE and a dropped commit makes a logged-out owner valid
 * again. It is per connection, not per statement: `bot.db` stays `NORMAL` (audit and approval rows share the hot
 * connection, and FULL there would fsync every chat write). A caller that needs those rows durable opens its own
 * connection with `FULL` instead of flipping this default.
 */
const SYNCHRONOUS_NORMAL = 1;
const SYNCHRONOUS_FULL = 2;

export interface OpenDbOptions {
  /**
   * Open the file read-only (`SQLITE_OPEN_READONLY`). A read-only connection cannot migrate and must not
   * touch the journal mode, so `openDb` leaves `journal_mode` alone; writes fail with
   * `attempt to write a readonly database`. A `file:...?mode=ro` URI is treated the same way.
   */
  readOnly?: boolean;
  /** Override `PRAGMA busy_timeout`, in milliseconds. Tests pass a smaller value to fail fast. */
  busyTimeoutMs?: number;
  /**
   * `PRAGMA synchronous`. Default `NORMAL` (see `SYNCHRONOUS_NORMAL`). `FULL` fsyncs every commit so a power
   * cut cannot drop it; use it for a connection whose lost commit is a security bug, not for the hot database.
   */
  synchronous?: 'NORMAL' | 'FULL';
}

/** A URI filename that already asks SQLite for a read-only connection: `file:/x.db?mode=ro`. */
function isReadOnlyUri(file: string): boolean {
  return /^file:/i.test(file) && /[?&]mode=ro(&|$)/i.test(file);
}

/**
 * The **only** place a SQLite file is opened (`bot.db`, `memory.db`, and anything added later).
 *
 * Five per-connection settings decide whether two connections to one file can coexist, and how much work the
 * hot paths do per row:
 *
 *   - `journal_mode = WAL`: a reader never blocks the writer (and the writer never blocks a reader).
 *     Persistent — it is a property of the file once set — so it is set on write connections only.
 *   - `busy_timeout`: a blocked writer *waits* for the lock instead of throwing `SQLITE_BUSY` at once.
 *   - `foreign_keys = ON`: SQLite defaults it **off**, per connection, so every connection turns it on.
 *   - `temp_store = MEMORY`: sorts and temp b-trees (the retention `ROW_NUMBER()` scan, FTS index builds)
 *     stay in RAM instead of spilling to a temp file and reading it back.
 *   - `cache_size = -16000` (16 MiB, see `CACHE_SIZE_KIB`): SQLite's default of 2 MiB makes a full scan of
 *     `chunks` / `work_items` re-read pages it just evicted.
 *
 * `synchronous` is the one setting here that trades durability for throughput — see `SYNCHRONOUS_NORMAL`.
 * Pass `options.synchronous: 'FULL'` for the power-loss guarantee; the default is `NORMAL`. `runtime.db` is
 * deliberately not ours: pi-durable owns that file and opens it itself.
 */
export function openDb(file: string, options: OpenDbOptions = {}): DatabaseSync {
  const readOnly = options.readOnly === true || isReadOnlyUri(file);
  const busyTimeoutMs = options.busyTimeoutMs ?? BUSY_TIMEOUT_MS;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new Error(`openDb: busyTimeoutMs must be a non-negative integer, got ${String(busyTimeoutMs)}`);
  }
  const synchronous = options.synchronous ?? 'NORMAL';
  const synchronousFlag = synchronous === 'NORMAL' ? SYNCHRONOUS_NORMAL : synchronous === 'FULL' ? SYNCHRONOUS_FULL : undefined;
  if (synchronousFlag === undefined) {
    throw new Error(`openDb: synchronous must be 'NORMAL' or 'FULL', got ${String(synchronous)}`);
  }

  // Never create a directory for a read-only or URI open: the file is expected to exist already.
  if (!readOnly && !/^file:/i.test(file)) ensureDir(path.dirname(file));

  const db = new DatabaseSync(file, { readOnly });
  try {
    // All per connection, so a read-only one gets them too: it still has to wait for a writer, and its temp
    // b-trees belong in memory just as much as a writer's.
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(`PRAGMA synchronous = ${synchronousFlag}`);
    db.exec('PRAGMA temp_store = MEMORY');
    db.exec(`PRAGMA cache_size = ${CACHE_SIZE_KIB}`);
    if (!readOnly) {
      const row = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: string } | undefined;
      const applied = String(row?.journal_mode ?? '').toLowerCase();
      // A filesystem without WAL support (some network mounts) keeps its old journal mode instead of
      // throwing. That is degraded but workable, so it warns — a failed start would be worse.
      if (applied !== 'wal') log.warn(`journal_mode = WAL not applied to ${file} (journal_mode is ${applied || 'unknown'})`);
    }
    return db;
  } catch (error) {
    try {
      db.close();
    } catch (closeError) {
      log.warn(`close after a failed open of ${file} failed`, closeError);
    }
    throw error;
  }
}

/**
 * Compiled statements per connection, keyed by SQL text.
 *
 * `node:sqlite` has no connection-level statement cache: every `db.prepare(sql)` parses and plans the SQL again.
 * On the hot tables (`work_items`, `receipts`, `thread_index`, `chunks`) the same few statements are prepared on
 * every call — measured on this machine, 10 000 × prepare+run costs about twice as long as 10 000 × run on a
 * statement prepared once (see the T2 report), and the statement object is immutable between calls.
 *
 * Scope rules:
 *
 * - **Only the compiled statement is cached, never a result.** Parameters are bound per call, exactly as before;
 *   `.run()` / `.get()` / `.all()` behave as they always did.
 * - **Scoped to the connection.** The key is the `DatabaseSync` object itself, so a closed connection's statements
 *   are dropped with it (`close()` finalizes every statement; a cached one would then throw "statement has been
 *   finalized"). `WeakMap` also means this cache never keeps a database alive.
 * - **Not a prepared-statement pool.** SQLite statements are re-entrant per connection, and `node:sqlite` is a
 *   synchronous API, so one statement object per (connection, SQL) is safe: nothing can re-enter a statement while
 *   it is mid-step on the single JS thread.
 *
 * A statement can outlive a schema change (SQLite re-prepares on the next step when the schema cookie moved), which
 * is why DDL does not need to invalidate this cache.
 */
const statementCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/**
 * `db.prepare(sql)`, reusing the compiled statement for repeat calls. See `statementCache` for the scope rules.
 *
 * Use it on paths that run the same SQL over and over (list queries, per-row writes in a loop, point reads on a
 * hot table). Ad-hoc SQL that is built per call (`SELECT ... ${where.join(' AND ')}`) gains nothing — the SQL text
 * differs every time, so each variant would just take a slot in the map.
 */
export function cachedPrepare(db: DatabaseSync, sql: string): StatementSync {
  let statements = statementCache.get(db);
  if (!statements) {
    statements = new Map();
    statementCache.set(db, statements);
  }
  const cached = statements.get(sql);
  if (cached) return cached;
  const prepared = db.prepare(sql);
  statements.set(sql, prepared);
  return prepared;
}

/** How many statements are cached for this connection (tests assert the cache is doing its job). */
export function cachedStatementCount(db: DatabaseSync): number {
  return statementCache.get(db)?.size ?? 0;
}
