import type { DatabaseSync } from 'node:sqlite';

export function createWebhooksSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'generic',
      events_json TEXT NOT NULL DEFAULT '[]',
      secret_hash TEXT NOT NULL,
      secret_prefix TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_event_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_bot ON webhook_endpoints(bot_id, created_at);

    CREATE TABLE IF NOT EXISTS webhook_events (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      endpoint_id TEXT NOT NULL,
      source TEXT NOT NULL,
      external_event_id TEXT,
      event_type TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      headers_json TEXT NOT NULL DEFAULT '{}',
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      batch_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      processed_at INTEGER,
      error TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_events_dedup
      ON webhook_events(bot_id, source, external_event_id)
      WHERE external_event_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_webhook_events_pending
      ON webhook_events(bot_id, status, created_at);

    CREATE TABLE IF NOT EXISTS webhook_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}
