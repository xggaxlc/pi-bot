import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PATHS, ensureDir } from '../config.js';
import { createLogger } from '../log.js';
import type { MemoryEvent, MemoryScope } from './store.js';

const log = createLogger('memory-db');

/**
 * The memory index lives in its own SQLite file, separate from pi-durable's `runtime.db` (which the
 * Harness owns exclusively) and from `bot.db` (task board, approvals). It can be deleted and rebuilt
 * from the Markdown files and the conversation transcripts at any time.
 */
export class MemoryDb {
  readonly db: DatabaseSync;

  constructor(file: string = PATHS.memoryDb) {
    ensureDir(path.dirname(file));
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.migrate();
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
        conversation_id TEXT
      );
      CREATE INDEX IF NOT EXISTS memory_events_owner ON memory_events(scope, owner);

      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        bot_id TEXT NOT NULL DEFAULT '',
        team_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        ts INTEGER NOT NULL,
        text TEXT NOT NULL,
        UNIQUE (conversation_id, entry_id)
      );
      CREATE INDEX IF NOT EXISTS chunks_scope ON chunks(bot_id, team_id);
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
  }

  // ----------------------------------------------------------- memory files
  /**
   * Mirror one memory file into the index. The FTS table has `content=memory_docs`, so a changed
   * row is removed with FTS5's `'delete'` command (a plain DELETE corrupts the index) and the new
   * text inserted afterwards.
   */
  upsertMemoryDoc(input: { scope: MemoryScope; owner: string; path: string; text: string }): number {
    const existing = this.db
      .prepare('SELECT rowid AS rid, rev, text FROM memory_docs WHERE scope = ? AND owner = ? AND path = ?')
      .get(input.scope, input.owner, input.path) as { rid: number; rev: number; text: string } | undefined;
    const rev = (existing?.rev ?? 0) + 1;

    this.db
      .prepare(
        `INSERT INTO memory_docs (scope, owner, path, rev, text, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope, owner, path) DO UPDATE SET rev=excluded.rev, text=excluded.text, updated_at=excluded.updated_at`,
      )
      .run(input.scope, input.owner, input.path, rev, input.text, Date.now());

    if (existing) {
      this.db
        .prepare("INSERT INTO memory_docs_fts (memory_docs_fts, rowid, text) VALUES ('delete', ?, ?)")
        .run(existing.rid, existing.text);
    }
    const row = this.db
      .prepare('SELECT rowid AS rid FROM memory_docs WHERE scope = ? AND owner = ? AND path = ?')
      .get(input.scope, input.owner, input.path) as { rid: number } | undefined;
    if (row) this.db.prepare('INSERT INTO memory_docs_fts (rowid, text) VALUES (?, ?)').run(row.rid, input.text);
    return rev;
  }

  /** Rebuild both FTS indexes from their content tables (used after a bulk reindex). */
  rebuildIndexes(): void {
    // FTS5's external-content `rebuild` command; the two statements are literal, never assembled.
    this.db.exec("INSERT INTO memory_docs_fts(memory_docs_fts) VALUES('rebuild')");
    this.db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')");
  }

  docRev(scope: MemoryScope, owner: string, file: string): number {
    const row = this.db
      .prepare('SELECT rev FROM memory_docs WHERE scope = ? AND owner = ? AND path = ?')
      .get(scope, owner, file) as { rev: number } | undefined;
    return row?.rev ?? 0;
  }

  searchDocs(query: string, owners: { scope: string; owner: string }[], limit: number): { path: string; text: string; scope: string }[] {
    const results: { path: string; text: string; scope: string }[] = [];
    for (const { scope, owner } of owners) {
      let rows: { path: string; text: string }[] = [];
      try {
        rows = this.db
          .prepare(
            `SELECT d.path AS path, d.text AS text FROM memory_docs_fts f
             JOIN memory_docs d ON d.rowid = f.rowid
             WHERE memory_docs_fts MATCH ? AND d.scope = ? AND d.owner = ? LIMIT ?`,
          )
          .all(query, scope, owner, limit) as { path: string; text: string }[];
      } catch {
        // The trigram tokenizer cannot match fewer than three characters; fall back to LIKE.
        rows = this.db
          .prepare('SELECT path, text FROM memory_docs WHERE scope = ? AND owner = ? AND text LIKE ? LIMIT ?')
          .all(scope, owner, `%${query}%`, limit) as { path: string; text: string }[];
      }
      for (const row of rows) results.push({ ...row, scope });
    }
    return results.slice(0, limit);
  }

  // ---------------------------------------------------------------- events
  recordEvent(event: Omit<MemoryEvent, 'id' | 'ts'>): void {
    this.db
      .prepare(
        'INSERT INTO memory_events (ts, scope, owner, op, before, after, actor, source, conversation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
      );
  }

  events(scope: MemoryScope, owner: string, limit = 50): MemoryEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM memory_events WHERE scope = ? AND owner = ? ORDER BY id DESC LIMIT ?')
      .all(scope, owner, limit) as Record<string, unknown>[];
    return rows.map((row) => ({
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
    }));
  }

  event(id: number): MemoryEvent | undefined {
    const row = this.db.prepare('SELECT * FROM memory_events WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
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
    };
  }

  // ----------------------------------------------------------- recall index
  /** Idempotent: the same (conversation, entry) pair is indexed once. */
  indexChunk(chunk: {
    conversationId: string;
    entryId: string;
    botId: string;
    teamId: string;
    kind: string;
    ts: number;
    text: string;
  }): void {
    const text = chunk.text.trim();
    if (text.length < 3) return;
    const existing = this.db
      .prepare('SELECT id FROM chunks WHERE conversation_id = ? AND entry_id = ?')
      .get(chunk.conversationId, chunk.entryId) as { id: number } | undefined;
    if (existing) return;
    this.db
      .prepare('INSERT INTO chunks (conversation_id, entry_id, bot_id, team_id, kind, ts, text) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(chunk.conversationId, chunk.entryId, chunk.botId, chunk.teamId, chunk.kind, chunk.ts, text);
    this.db.prepare('INSERT INTO chunks_fts (rowid, text) SELECT id, text FROM chunks WHERE id = last_insert_rowid()').run();
  }

  searchChunks(query: string, scopes: string[], limit: number): { text: string; ts: number; conversationId: string }[] {
    const results: { text: string; ts: number; conversationId: string }[] = [];
    for (const scope of scopes) {
      let rows: { text: string; ts: number; conversation_id: string }[] = [];
      try {
        rows = this.db
          .prepare(
            `SELECT c.text AS text, c.ts AS ts, c.conversation_id AS conversation_id FROM chunks_fts f
             JOIN chunks c ON c.id = f.rowid
             WHERE chunks_fts MATCH ? AND (c.bot_id = ? OR c.team_id = ?) LIMIT ?`,
          )
          .all(query, scope, scope, limit) as { text: string; ts: number; conversation_id: string }[];
      } catch {
        rows = this.db
          .prepare('SELECT text, ts, conversation_id FROM chunks WHERE (bot_id = ? OR team_id = ?) AND text LIKE ? LIMIT ?')
          .all(scope, scope, `%${query}%`, limit) as { text: string; ts: number; conversation_id: string }[];
      }
      for (const row of rows) {
        results.push({ text: String(row.text), ts: Number(row.ts), conversationId: String(row.conversation_id) });
      }
    }
    return results;
  }

  indexedEntries(conversationId: string): Set<string> {
    const rows = this.db.prepare('SELECT entry_id FROM chunks WHERE conversation_id = ?').all(conversationId) as {
      entry_id: string;
    }[];
    return new Set(rows.map((row) => String(row.entry_id)));
  }

  forgetConversation(conversationId: string): void {
    const rows = this.db
      .prepare('SELECT id, text FROM chunks WHERE conversation_id = ?')
      .all(conversationId) as { id: number; text: string }[];
    for (const row of rows) {
      this.db.prepare("INSERT INTO chunks_fts (chunks_fts, rowid, text) VALUES ('delete', ?, ?)").run(row.id, row.text);
    }
    this.db.prepare('DELETE FROM chunks WHERE conversation_id = ?').run(conversationId);
  }

  state(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM index_state WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  setState(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO index_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }
}
