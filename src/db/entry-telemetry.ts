import type { DatabaseSync } from 'node:sqlite';
import type { EntryTelemetry } from '../contracts/thread.js';
import { cachedPrepare, openDb } from '../util/db.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Retention window for per-message telemetry rows (`entry_telemetry`). */
export const ENTRY_TELEMETRY_RETENTION_DAYS = 30;

export type PersistedTelemetryFields = Pick<
  EntryTelemetry,
  'ttftMs' | 'tokensPerSecond' | 'durationMs' | 'thinkingDurationMs' | 'toolCallCount'
>;

export interface RecordEntryTelemetryInput extends PersistedTelemetryFields {
  entryId: string;
  conversationId: string;
  now?: number;
}

/**
 * Dedicated SQLite store for per-message runtime telemetry (`${PATHS.data}/entry-telemetry.db`).
 *
 * Replaces the `entry_telemetry` table previously housed inside legacy v1 `extensions.db`
 * without altering `bot.db`. Legacy telemetry rows are intentionally not migrated.
 */
export class EntryTelemetryDb {
  readonly db: DatabaseSync;

  constructor(readonly file: string) {
    this.db = openDb(file);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entry_telemetry (
        entry_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        ttft_ms REAL,
        tokens_per_second REAL,
        duration_ms REAL,
        thinking_duration_ms REAL,
        tool_call_count INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entry_telemetry_conv ON entry_telemetry (conversation_id);
      CREATE INDEX IF NOT EXISTS idx_entry_telemetry_created_at ON entry_telemetry (created_at);
    `);
  }

  close(): void {
    this.db.close();
  }

  record(input: RecordEntryTelemetryInput): void {
    const now = input.now ?? Date.now();
    cachedPrepare(
      this.db,
      `INSERT INTO entry_telemetry (entry_id, conversation_id, ttft_ms, tokens_per_second, duration_ms, thinking_duration_ms, tool_call_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(entry_id) DO UPDATE SET
         ttft_ms = COALESCE(excluded.ttft_ms, entry_telemetry.ttft_ms),
         tokens_per_second = COALESCE(excluded.tokens_per_second, entry_telemetry.tokens_per_second),
         duration_ms = COALESCE(excluded.duration_ms, entry_telemetry.duration_ms),
         thinking_duration_ms = COALESCE(excluded.thinking_duration_ms, entry_telemetry.thinking_duration_ms),
         tool_call_count = COALESCE(excluded.tool_call_count, entry_telemetry.tool_call_count)`,
    ).run(
      input.entryId,
      input.conversationId,
      typeof input.ttftMs === 'number' && Number.isFinite(input.ttftMs) ? input.ttftMs : null,
      typeof input.tokensPerSecond === 'number' && Number.isFinite(input.tokensPerSecond) ? input.tokensPerSecond : null,
      typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) ? input.durationMs : null,
      typeof input.thinkingDurationMs === 'number' && Number.isFinite(input.thinkingDurationMs)
        ? input.thinkingDurationMs
        : null,
      typeof input.toolCallCount === 'number' && Number.isFinite(input.toolCallCount) ? input.toolCallCount : null,
      now,
    );
  }

  get(entryId: string): PersistedTelemetryFields | undefined {
    const row = cachedPrepare(
      this.db,
      'SELECT ttft_ms, tokens_per_second, duration_ms, thinking_duration_ms, tool_call_count FROM entry_telemetry WHERE entry_id = ?',
    ).get(entryId) as
      | {
          ttft_ms: number | null;
          tokens_per_second: number | null;
          duration_ms: number | null;
          thinking_duration_ms: number | null;
          tool_call_count: number | null;
        }
      | undefined;
    if (!row) return undefined;
    const out: PersistedTelemetryFields = {};
    if (typeof row.ttft_ms === 'number') out.ttftMs = row.ttft_ms;
    if (typeof row.tokens_per_second === 'number') out.tokensPerSecond = row.tokens_per_second;
    if (typeof row.duration_ms === 'number') out.durationMs = row.duration_ms;
    if (typeof row.thinking_duration_ms === 'number') out.thinkingDurationMs = row.thinking_duration_ms;
    if (typeof row.tool_call_count === 'number') out.toolCallCount = row.tool_call_count;
    return out;
  }

  clearConversation(conversationId: string): void {
    cachedPrepare(this.db, 'DELETE FROM entry_telemetry WHERE conversation_id = ?').run(conversationId);
  }

  deleteForConversations(conversationIds: readonly string[]): void {
    for (const conversationId of conversationIds) {
      this.clearConversation(conversationId);
    }
  }

  pruneRetention(options: { now?: number; retentionDays?: number } = {}): { telemetry: number } {
    const now = options.now ?? Date.now();
    const cutoff = now - (options.retentionDays ?? ENTRY_TELEMETRY_RETENTION_DAYS) * DAY_MS;
    const telemetry = cachedPrepare(this.db, 'DELETE FROM entry_telemetry WHERE created_at < ?').run(cutoff);
    return { telemetry: Number(telemetry.changes) };
  }
}
