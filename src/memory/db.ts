import type { DatabaseSync } from 'node:sqlite';
import { PATHS } from '../config.js';
import { createLogger } from '../log.js';
import { cachedPrepare, openDb, type OpenDbOptions } from '../util/db.js';
import type { MemoryEvent, MemoryScope } from './store.js';

const log = createLogger('memory-db');

/** Retention (D43): a conversation keeps this many of its newest chunks; older ones are derived data. */
export const CHUNKS_PER_CONVERSATION = 2000;
const RECALL_SEED_HEAD_PREFIX = 'recall_seed_head:';

/** One row of the recall index. `ts` is the **indexing** time, not the entry's own timestamp. */
export interface IndexChunkInput {
  conversationId: string;
  entryId: string;
  botId: string;
  kind: string;
  ts: number;
  text: string;
}

/**
 * The memory index lives in its own SQLite file, separate from pi-durable's `runtime.db` (which the
 * Harness owns exclusively) and from `bot.db` (task board, approvals). It can be deleted and rebuilt
 * from the Markdown files and the conversation transcripts at any time.
 */
export class MemoryDb {
  readonly db: DatabaseSync;
  private pendingChunksRebuild = false;

  constructor(file: string = PATHS.memoryDb, options: OpenDbOptions = {}) {
    this.db = openDb(file, options);
    this.migrate();
  }

  private inTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Keep the original error if SQLite already closed/aborted the transaction.
        }
      }
      throw error;
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch (error) {
      log.warn('close failed', error);
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_docs (
        scope TEXT NOT NULL,
        owner TEXT NOT NULL,
        path TEXT NOT NULL,
        rev INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, owner, path)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_docs_fts USING fts5(
        text,
        content='memory_docs',
        content_rowid='rowid',
        tokenize='trigram'
      );

      CREATE TABLE IF NOT EXISTS memory_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        scope TEXT NOT NULL,
        owner TEXT NOT NULL,
        op TEXT NOT NULL,
        before TEXT NOT NULL DEFAULT '',
        after TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        conversation_id TEXT,
        target TEXT,
        undoes_event_id INTEGER
      );
      CREATE INDEX IF NOT EXISTS memory_events_owner ON memory_events(scope, owner);

      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        bot_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        ts INTEGER NOT NULL,
        text TEXT NOT NULL,
        UNIQUE (conversation_id, entry_id)
      );
      CREATE INDEX IF NOT EXISTS chunks_scope ON chunks(bot_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        text,
        content='chunks',
        content_rowid='rowid',
        tokenize='trigram'
      );

      CREATE TABLE IF NOT EXISTS index_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    // `team` scope is gone (DECISIONS D22): the recall index no longer needs a team column, and the
    // proposal queue has no meaning without team memory. Both are dropped, not kept empty.
    this.db.exec('DROP TABLE IF EXISTS memory_proposals');
    try {
      const columns = this.db.prepare('PRAGMA table_info(chunks)').all() as { name: string }[];
      if (columns.some((column) => column.name === 'team_id')) {
        // Index first, then the column: a failure in between only warns, the index is rebuilt next start.
        this.db.exec('DROP INDEX IF EXISTS chunks_scope');
        this.db.exec('ALTER TABLE chunks DROP COLUMN team_id');
        this.db.exec('CREATE INDEX IF NOT EXISTS chunks_scope ON chunks(bot_id)');
        this.pendingChunksRebuild = true;
        log.info('dropped chunks.team_id');
      }
    } catch (error) {
      log.warn('drop team_id failed', error);
    }
    try {
      const eventColumns = this.db.prepare('PRAGMA table_info(memory_events)').all() as { name: string }[];
      if (!eventColumns.some((column) => column.name === 'target')) {
        this.db.exec('ALTER TABLE memory_events ADD COLUMN target TEXT');
        log.info('added memory_events.target');
      }
      if (!eventColumns.some((column) => column.name === 'undoes_event_id')) {
        this.db.exec('ALTER TABLE memory_events ADD COLUMN undoes_event_id INTEGER');
        log.info('added memory_events.undoes_event_id');
      }
    } catch (error) {
      log.warn('migrate memory_events columns failed', error);
    }
  }

  // ----------------------------------------------------------- memory files
  /**
   * Mirror one memory file into the index. The FTS table has `content=memory_docs`, so a changed
   * row is removed with FTS5's `'delete'` command (a plain DELETE corrupts the index) and the new
   * text inserted afterwards. Content and FTS writes commit atomically so a crash never drifts them.
   */
  upsertMemoryDoc(
    input: { scope: MemoryScope; owner: string; path: string; text: string },
    options?: { skipIfUnchanged?: boolean },
  ): number {
    return this.inTransaction(() => {
      const existing = cachedPrepare(
        this.db,
        'SELECT rowid AS rid, rev, text FROM memory_docs WHERE scope = ? AND owner = ? AND path = ?',
      ).get(input.scope, input.owner, input.path) as { rid: number; rev: number; text: string } | undefined;
      if (options?.skipIfUnchanged && existing && existing.text === input.text) {
        return existing.rev;
      }
      const rev = (existing?.rev ?? 0) + 1;

      cachedPrepare(
        this.db,
        `INSERT INTO memory_docs (scope, owner, path, rev, text, updated_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope, owner, path) DO UPDATE SET rev=excluded.rev, text=excluded.text, updated_at=excluded.updated_at`,
      ).run(input.scope, input.owner, input.path, rev, input.text, Date.now());

      if (existing) {
        cachedPrepare(
          this.db,
          "INSERT INTO memory_docs_fts (memory_docs_fts, rowid, text) VALUES ('delete', ?, ?)",
        ).run(existing.rid, existing.text);
      }
      const row = cachedPrepare(
        this.db,
        'SELECT rowid AS rid FROM memory_docs WHERE scope = ? AND owner = ? AND path = ?',
      ).get(input.scope, input.owner, input.path) as { rid: number } | undefined;
      if (row) {
        cachedPrepare(this.db, 'INSERT INTO memory_docs_fts (rowid, text) VALUES (?, ?)').run(row.rid, input.text);
      }
      return rev;
    });
  }

  /** Remove one deleted memory file from both `memory_docs_fts` and `memory_docs`. */
  deleteMemoryDoc(input: { scope: MemoryScope; owner: string; path: string }): void {
    this.inTransaction(() => {
      const existing = cachedPrepare(
        this.db,
        'SELECT rowid AS rid, text FROM memory_docs WHERE scope = ? AND owner = ? AND path = ?',
      ).get(input.scope, input.owner, input.path) as { rid: number; text: string } | undefined;
      if (!existing) return;
      cachedPrepare(
        this.db,
        "INSERT INTO memory_docs_fts (memory_docs_fts, rowid, text) VALUES ('delete', ?, ?)",
      ).run(existing.rid, existing.text);
      cachedPrepare(this.db, 'DELETE FROM memory_docs WHERE scope = ? AND owner = ? AND path = ?').run(
        input.scope,
        input.owner,
        input.path,
      );
    });
  }

  /**
   * Check whether an external-content FTS5 index has drifted from its content table.
   *
   * Note: `SELECT COUNT(*) FROM <fts_table>` reads the external content table directly, NOT the FTS index,
   * so we must inspect the FTS5 `_docsize` shadow table (`id` = indexed rowid) instead.
   */
  private isFtsOutOfSync(which: 'memory_docs' | 'chunks'): boolean {
    if (which === 'chunks' && this.pendingChunksRebuild) return true;
    const sql =
      which === 'memory_docs'
        ? {
            contentStats: 'SELECT COUNT(*) AS n, COALESCE(MIN(rowid), 0) AS minId, COALESCE(MAX(rowid), 0) AS maxId FROM memory_docs',
            ftsStats: 'SELECT COUNT(*) AS n, COALESCE(MIN(id), 0) AS minId, COALESCE(MAX(id), 0) AS maxId FROM memory_docs_fts_docsize',
            missingFromFts: 'SELECT 1 FROM memory_docs d WHERE NOT EXISTS (SELECT 1 FROM memory_docs_fts_docsize f WHERE f.id = d.rowid) LIMIT 1',
            phantomInFts: 'SELECT 1 FROM memory_docs_fts_docsize f WHERE NOT EXISTS (SELECT 1 FROM memory_docs d WHERE d.rowid = f.id) LIMIT 1',
          }
        : {
            contentStats: 'SELECT COUNT(*) AS n, COALESCE(MIN(id), 0) AS minId, COALESCE(MAX(id), 0) AS maxId FROM chunks',
            ftsStats: 'SELECT COUNT(*) AS n, COALESCE(MIN(id), 0) AS minId, COALESCE(MAX(id), 0) AS maxId FROM chunks_fts_docsize',
            missingFromFts: 'SELECT 1 FROM chunks c WHERE NOT EXISTS (SELECT 1 FROM chunks_fts_docsize f WHERE f.id = c.id) LIMIT 1',
            phantomInFts: 'SELECT 1 FROM chunks_fts_docsize f WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.id = f.id) LIMIT 1',
          };
    try {
      const content = this.db.prepare(sql.contentStats).get() as { n: number; minId: number; maxId: number };
      const fts = this.db.prepare(sql.ftsStats).get() as { n: number; minId: number; maxId: number };
      if (content.n !== fts.n || content.minId !== fts.minId || content.maxId !== fts.maxId) return true;
      if (content.n === 0) return false;
      return Boolean(this.db.prepare(sql.missingFromFts).get() || this.db.prepare(sql.phantomInFts).get());
    } catch {
      return true;
    }
  }

  /** Rebuild both FTS indexes unconditionally from their content tables. */
  rebuildIndexes(): void {
    // FTS5's external-content `rebuild` command; the two statements are literal, never assembled.
    this.db.exec("INSERT INTO memory_docs_fts(memory_docs_fts) VALUES('rebuild')");
    this.db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')");
    this.pendingChunksRebuild = false;
  }

  /** Rebuild each FTS index only when its `_docsize` shadow table has drifted from its content table (or after migration). */
  rebuildIndexesIfNeeded(): { memoryDocs: boolean; chunks: boolean } {
    let memoryDocs = false;
    let chunks = false;
    if (this.isFtsOutOfSync('memory_docs')) {
      this.db.exec("INSERT INTO memory_docs_fts(memory_docs_fts) VALUES('rebuild')");
      memoryDocs = true;
    }
    if (this.isFtsOutOfSync('chunks')) {
      this.db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')");
      this.pendingChunksRebuild = false;
      chunks = true;
    }
    if (memoryDocs || chunks) {
      log.info(`rebuilt FTS index(es): memory_docs=${memoryDocs}, chunks=${chunks}`);
    }
    return { memoryDocs, chunks };
  }

  docRev(scope: MemoryScope, owner: string, file: string): number {
    const row = cachedPrepare(
      this.db,
      'SELECT rev FROM memory_docs WHERE scope = ? AND owner = ? AND path = ?',
    ).get(scope, owner, file) as { rev: number } | undefined;
    return row?.rev ?? 0;
  }

  /** `since` (epoch ms) filters on the doc's last write, so "what changed recently" is answerable. */
  searchDocs(
    query: string,
    owners: { scope: string; owner: string }[],
    limit: number,
    since?: number,
  ): { path: string; text: string; scope: string }[] {
    const results: { path: string; text: string; scope: string }[] = [];
    for (const { scope, owner } of owners) {
      let rows: { path: string; text: string }[] = [];
      const floor = since ?? 0;
      try {
        rows = cachedPrepare(
          this.db,
          `SELECT d.path AS path, d.text AS text FROM memory_docs_fts f
             JOIN memory_docs d ON d.rowid = f.rowid
             WHERE memory_docs_fts MATCH ? AND d.scope = ? AND d.owner = ? AND d.updated_at >= ? LIMIT ?`,
        ).all(query, scope, owner, floor, limit) as { path: string; text: string }[];
      } catch {
        // The trigram tokenizer cannot match fewer than three characters; fall back to LIKE.
        rows = cachedPrepare(
          this.db,
          "SELECT path, text FROM memory_docs WHERE scope = ? AND owner = ? AND text LIKE ? ESCAPE '\\' AND updated_at >= ? LIMIT ?",
        ).all(scope, owner, `%${escapeLikePattern(query)}%`, floor, limit) as { path: string; text: string }[];
      }
      if (rows.length === 0) rows = this.likeDocs(query, scope, owner, floor, limit);
      for (const row of rows) results.push({ ...row, scope });
    }
    return results.slice(0, limit);
  }

  /**
   * LIKE fallback for the trigram tokenizer (design §7.3): a query token shorter than three
   * characters makes `MATCH` return no rows rather than throw, so "登录" would silently find
   * nothing. Up to three whitespace-separated tokens are AND-ed; SQL stays literal and parameterized.
   */
  private likeDocs(query: string, scope: string, owner: string, floor: number, limit: number): { path: string; text: string }[] {
    const [first, second, third] = likeTokens(query);
    return cachedPrepare(
      this.db,
      `SELECT path, text FROM memory_docs
         WHERE scope = ? AND owner = ? AND updated_at >= ?
           AND text LIKE ? ESCAPE '\\' AND text LIKE ? ESCAPE '\\' AND text LIKE ? ESCAPE '\\'
         LIMIT ?`,
    ).all(scope, owner, floor, first, second, third, limit) as { path: string; text: string }[];
  }

  // ---------------------------------------------------------------- events
  recordEvent(event: Omit<MemoryEvent, 'id' | 'ts'>): void {
    cachedPrepare(
      this.db,
      'INSERT INTO memory_events (ts, scope, owner, op, before, after, actor, source, conversation_id, target, undoes_event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
      .run(
        Date.now(),
        event.scope,
        event.owner,
        event.op,
        event.before,
        event.after,
        event.actor,
        event.source,
        event.conversationId ?? null,
        event.target ?? null,
        event.undoesEventId ?? null,
      );
  }

  events(scope: MemoryScope, owner: string, limit = 50): MemoryEvent[] {
    const rows = cachedPrepare(
      this.db,
      'SELECT * FROM memory_events WHERE scope = ? AND owner = ? ORDER BY id DESC LIMIT ?',
    ).all(scope, owner, limit) as Record<string, unknown>[];
    return rows.map(rowToMemoryEvent);
  }

  /** Recent mutation/undo events only (excludes read-only `search` audit rows so undo guards cannot be flushed). */
  writeEvents(scope: MemoryScope, owner: string, limit = 500): MemoryEvent[] {
    const rows = cachedPrepare(
      this.db,
      "SELECT * FROM memory_events WHERE scope = ? AND owner = ? AND op != 'search' ORDER BY id DESC LIMIT ?",
    ).all(scope, owner, limit) as Record<string, unknown>[];
    return rows.map(rowToMemoryEvent);
  }

  /** All mutation/undo events starting from `minId` (inclusive), ordered oldest-first for ledger replay. */
  writeEventsSince(scope: MemoryScope, owner: string, minId: number): MemoryEvent[] {
    const rows = cachedPrepare(
      this.db,
      "SELECT * FROM memory_events WHERE scope = ? AND owner = ? AND op != 'search' AND id >= ? ORDER BY id ASC",
    ).all(scope, owner, minId) as Record<string, unknown>[];
    return rows.map(rowToMemoryEvent);
  }

  event(id: number): MemoryEvent | undefined {
    const row = cachedPrepare(this.db, 'SELECT * FROM memory_events WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToMemoryEvent(row) : undefined;
  }

  // ----------------------------------------------------------- recall index
  /**
   * Idempotent: the same (conversation, entry) pair is indexed once. A single-row convenience wrapper —
   * `indexChunksBatch` is the real write path, so there is one place (and one transaction shape) to reason about.
   */
  indexChunk(chunk: IndexChunkInput): void {
    this.indexChunksBatch([chunk]);
  }

  /**
   * Index many chunks in **one** transaction.
   *
   * `chunks` + `chunks_fts` are written by hand (external-content FTS, no triggers), so every row costs two
   * statements; wrapping each row in its own `BEGIN IMMEDIATE`/`COMMIT` was the expensive part of a cold reindex
   * (one fsync per row instead of one per batch). Blank text is skipped per row, not for the whole batch: a page
   * from the transcript can legitimately contain both. Duplicates — within the batch or already in `chunks` — are
   * skipped too, which is what makes replaying entries idempotent.
   */
  indexChunksBatch(chunks: readonly IndexChunkInput[]): void {
    // Only **blank** text is unindexable. A 1–2 character message (「好」「收到」「可以」) is a real message and
    // must stay searchable; the old `length < 3` gate silently dropped exactly the most common Chinese replies.
    const rows = chunks
      .map((chunk) => ({ chunk, text: chunk.text.trim() }))
      .filter((row) => row.text.length > 0);
    if (rows.length === 0) return;
    this.inTransaction(() => {
      const existing = cachedPrepare(this.db, 'SELECT id FROM chunks WHERE conversation_id = ? AND entry_id = ?');
      const insertChunk = cachedPrepare(
        this.db,
        'INSERT INTO chunks (conversation_id, entry_id, bot_id, kind, ts, text) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertIndex = cachedPrepare(this.db, 'INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)');
      for (const { chunk, text } of rows) {
        if (existing.get(chunk.conversationId, chunk.entryId)) continue;
        const result = insertChunk.run(chunk.conversationId, chunk.entryId, chunk.botId, chunk.kind, chunk.ts, text);
        insertIndex.run(result.lastInsertRowid, text);
      }
    });
  }

  /**
   * Fill in `chunks.bot_id = ''` rows from a `conversationId → botId` mapping (B1). Chunks written before the
   * bot was known were indexed without one and `searchChunks` filters by `bot_id`, so they were unsearchable.
   * Idempotent: with no empty row it does nothing. A conversation the mapping does not know (deleted thread)
   * keeps its empty id and is counted as unresolved.
   */
  backfillMissingBotIds(resolve: (conversationId: string) => string | undefined): { updated: number; unresolved: number } {
    const rows = cachedPrepare(
      this.db,
      "SELECT DISTINCT conversation_id AS conversationId FROM chunks WHERE bot_id = ''",
    ).all() as { conversationId: string }[];
    const update = cachedPrepare(this.db, "UPDATE chunks SET bot_id = ? WHERE conversation_id = ? AND bot_id = ''");
    let updated = 0;
    let unresolved = 0;
    for (const row of rows) {
      const botId = resolve(row.conversationId);
      if (!botId) {
        unresolved += 1;
        continue;
      }
      update.run(botId, row.conversationId);
      updated += 1;
    }
    return { updated, unresolved };
  }

  /**
   * Conversation hits. `entryId` rides along so a hit can be expanded by `session_read` (M-b): the
   * `c<conversationId>#e<entryId>` locator in the hit line is exactly these two columns.
   */
  searchChunks(
    query: string,
    scopes: string[],
    limit: number,
    since?: number,
  ): { text: string; ts: number; conversationId: string; entryId: string }[] {
    const results: { text: string; ts: number; conversationId: string; entryId: string }[] = [];
    for (const scope of scopes) {
      let rows: { text: string; ts: number; conversation_id: string; entry_id: string }[] = [];
      const floor = since ?? 0;
      try {
        rows = cachedPrepare(
          this.db,
          `SELECT c.text AS text, c.ts AS ts, c.conversation_id AS conversation_id, c.entry_id AS entry_id FROM chunks_fts f
             JOIN chunks c ON c.id = f.rowid
             WHERE chunks_fts MATCH ? AND c.bot_id = ? AND c.ts >= ? LIMIT ?`,
        ).all(query, scope, floor, limit) as { text: string; ts: number; conversation_id: string; entry_id: string }[];
      } catch {
        rows = cachedPrepare(
          this.db,
          "SELECT text, ts, conversation_id, entry_id FROM chunks WHERE bot_id = ? AND text LIKE ? ESCAPE '\\' AND ts >= ? LIMIT ?",
        ).all(scope, `%${escapeLikePattern(query)}%`, floor, limit) as {
          text: string;
          ts: number;
          conversation_id: string;
          entry_id: string;
        }[];
      }
      if (rows.length === 0) rows = this.likeChunks(query, scope, floor, limit);
      for (const row of rows) {
        results.push({
          text: String(row.text),
          ts: Number(row.ts),
          conversationId: String(row.conversation_id),
          entryId: String(row.entry_id),
        });
      }
    }
    return results;
  }

  /** The chunks counterpart of `likeDocs()`; see there for why this fallback exists. */
  private likeChunks(
    query: string,
    scope: string,
    floor: number,
    limit: number,
  ): { text: string; ts: number; conversation_id: string; entry_id: string }[] {
    const [first, second, third] = likeTokens(query);
    return cachedPrepare(
      this.db,
      `SELECT text, ts, conversation_id, entry_id FROM chunks
         WHERE bot_id = ? AND ts >= ?
           AND text LIKE ? ESCAPE '\\' AND text LIKE ? ESCAPE '\\' AND text LIKE ? ESCAPE '\\'
         LIMIT ?`,
    ).all(scope, floor, first, second, third, limit) as {
      text: string;
      ts: number;
      conversation_id: string;
      entry_id: string;
    }[];
  }

  indexedEntries(conversationId: string): Set<string> {
    const rows = cachedPrepare(
      this.db,
      'SELECT entry_id FROM chunks WHERE conversation_id = ?',
    ).all(conversationId) as {
      entry_id: string;
    }[];
    return new Set(rows.map((row) => String(row.entry_id)));
  }

  /**
   * Retention (D43): keep only the newest `keepPerConversation` chunks **of each conversation**.
   *
   * Ordered by `entry_id`, never by `ts`: `ts` is the *indexing* time, so reindexing an old conversation would
   * stamp it as new and time-based trimming would delete entries that are actually recent. `entry_id` is the
   * durable entry id as text (numeric), so the cast orders it numerically rather than lexically ('9' < '10').
   *
   * `chunks_fts` is external-content with **no triggers** (writes are manual — see `indexChunk`), so every row
   * removed from `chunks` has to be deleted from the index too. Forget that and the index keeps a rowid the
   * content table no longer has: a search then **matches a chunk that does not exist**.
   *
   * `INSERT INTO chunks_fts(chunks_fts) VALUES('integrity-check')` does **not** catch that — measured against a
   * deliberately dirty index (main table 0 rows, one phantom `match()` hit) it still reports ok. So a self-test
   * has to assert `match()` returns 0 for the deleted text; the integrity check cannot stand in for it.
   */
  pruneChunks(keepPerConversation = CHUNKS_PER_CONVERSATION): { removed: number; conversations: number } {
    if (keepPerConversation < 1) return { removed: 0, conversations: 0 };
    return this.inTransaction(() => {
      const victims = cachedPrepare(
        this.db,
        `SELECT id, text, conversation_id AS conversationId FROM (
           SELECT id, text, conversation_id,
                  ROW_NUMBER() OVER (
                    PARTITION BY conversation_id
                    ORDER BY CAST(entry_id AS INTEGER) DESC, entry_id DESC
                  ) AS rank
           FROM chunks
         ) WHERE rank > ?`,
      ).all(keepPerConversation) as { id: number; text: string; conversationId: string }[];
      if (victims.length === 0) return { removed: 0, conversations: 0 };
      this.dropChunkRows(victims);
      return { removed: victims.length, conversations: new Set(victims.map((row) => row.conversationId)).size };
    });
  }

  /**
   * The one place chunks are removed. `chunks_fts` is external-content without triggers, so a delete that forgets
   * the index row leaves a phantom hit behind (see `pruneChunks`). Every caller goes through here — adding a
   * "delete one conversation" path later cannot forget the index or the `recall_seed_head` watermark.
   */
  private dropChunkRows(rows: readonly { id: number; text: string }[]): void {
    if (rows.length === 0) return;
    const dropIndex = cachedPrepare(
      this.db,
      "INSERT INTO chunks_fts (chunks_fts, rowid, text) VALUES ('delete', ?, ?)",
    );
    const dropRow = cachedPrepare(this.db, 'DELETE FROM chunks WHERE id = ?');
    for (const row of rows) {
      dropIndex.run(row.id, row.text);
      dropRow.run(row.id);
    }
  }

  /** Remove every chunk of a conversation (plus its watermark and index rows); used when a thread is forgotten. */
  private dropConversationChunks(conversationId: string): void {
    this.dropChunkRows(
      cachedPrepare(this.db, 'SELECT id, text FROM chunks WHERE conversation_id = ?').all(conversationId) as {
        id: number;
        text: string;
      }[],
    );
    cachedPrepare(this.db, 'DELETE FROM index_state WHERE key = ?').run(`${RECALL_SEED_HEAD_PREFIX}${conversationId}`);
  }

  /**
   * How many of this bot's conversations sit at the retention cap (D43): their older chunks were pruned, so a
   * miss there may be a **window** miss rather than "nothing was ever said" (D47). Approximate by design — a
   * conversation that reached the cap without ever being pruned counts too; the hint it triggers is a caveat,
   * not a claim.
   */
  conversationsAtChunkLimit(botId: string, keep = CHUNKS_PER_CONVERSATION): number {
    const row = cachedPrepare(
      this.db,
        `SELECT COUNT(*) AS n FROM (
           SELECT conversation_id FROM chunks WHERE bot_id = ? GROUP BY conversation_id HAVING COUNT(*) >= ?
         )`,
    ).get(botId, keep) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  forgetConversation(conversationId: string): void {
    this.inTransaction(() => {
      this.dropConversationChunks(conversationId);
    });
  }

  /** Highest entry id already confirmed seeded in `chunks` for a conversation (`index_state`). */
  recallSeedHead(conversationId: string): number | undefined {
    const raw = this.state(`${RECALL_SEED_HEAD_PREFIX}${conversationId}`);
    if (raw === undefined) return undefined;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
  }

  /** Record that entries up to `entryId` are confirmed present in `chunks`. */
  setRecallSeedHead(conversationId: string, entryId: number): void {
    if (!Number.isSafeInteger(entryId) || entryId < 0) return;
    this.setState(`${RECALL_SEED_HEAD_PREFIX}${conversationId}`, String(entryId));
  }

  state(key: string): string | undefined {
    const row = cachedPrepare(this.db, 'SELECT value FROM index_state WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setState(key: string, value: string): void {
    cachedPrepare(
      this.db,
      'INSERT INTO index_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, value);
  }
}

/**
 * Up to three LIKE patterns, AND-ed by the caller. Extra tokens are ignored on purpose: the SQL is
 * literal so nothing is assembled from user input, and three tokens already narrow a personal
 * memory well below the noise floor.
 */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function rowToMemoryEvent(row: Record<string, unknown>): MemoryEvent {
  return {
    id: Number(row.id),
    ts: Number(row.ts),
    scope: String(row.scope) as MemoryScope,
    owner: String(row.owner),
    op: String(row.op),
    before: String(row.before),
    after: String(row.after),
    actor: String(row.actor),
    source: String(row.source),
    conversationId: row.conversation_id === null ? null : String(row.conversation_id),
    target: row.target === null || row.target === undefined ? null : String(row.target),
    undoesEventId: row.undoes_event_id === null || row.undoes_event_id === undefined ? null : Number(row.undoes_event_id),
  };
}

function likeTokens(query: string): [string, string, string] {
  const tokens = query
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .slice(0, 3);
  const pattern = (token: string | undefined): string => (token ? `%${escapeLikePattern(token)}%` : '%');
  return [pattern(tokens[0]), pattern(tokens[1]), pattern(tokens[2])];
}
