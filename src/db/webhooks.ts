import type { DatabaseSync } from 'node:sqlite';
import type {
  WebhookEndpointRecord,
  WebhookEventRecord,
  WebhookEventStatus,
} from '../contracts/webhooks.js';
import { cachedPrepare } from '../util/db.js';

export function toWebhookEndpoint(row: Record<string, unknown>): WebhookEndpointRecord {
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    name: String(row.name ?? ''),
    source: String(row.source ?? 'generic'),
    secretHash: String(row.secret_hash ?? ''),
    secretPrefix: String(row.secret_prefix ?? ''),
    enabled: Number(row.enabled ?? 1) !== 0,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastEventAt: row.last_event_at == null ? null : Number(row.last_event_at),
  };
}

function toWebhookEventStatus(raw: unknown): WebhookEventStatus {
  if (raw === 'processing' || raw === 'processed' || raw === 'failed') return raw;
  return 'pending';
}

export function toWebhookEvent(row: Record<string, unknown>): WebhookEventRecord {
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    endpointId: String(row.endpoint_id),
    source: String(row.source ?? 'generic'),
    externalEventId: row.external_event_id == null ? null : String(row.external_event_id),
    eventType: String(row.event_type ?? ''),
    headersJson: String(row.headers_json ?? '{}'),
    payloadJson: String(row.payload_json ?? '{}'),
    status: toWebhookEventStatus(row.status),
    batchId: row.batch_id == null ? null : String(row.batch_id),
    attempts: Number(row.attempts ?? 0),
    createdAt: Number(row.created_at),
    processedAt: row.processed_at == null ? null : Number(row.processed_at),
    error: String(row.error ?? ''),
  };
}

export interface InsertWebhookEndpointInput {
  id: string;
  botId: string;
  name: string;
  source: string;
  secretHash: string;
  secretPrefix: string;
  enabled?: boolean;
  createdAt: number;
}

export function insertWebhookEndpoint(db: DatabaseSync, input: InsertWebhookEndpointInput): WebhookEndpointRecord {
  const enabled = input.enabled !== false;
  cachedPrepare(db, `INSERT INTO webhook_endpoints (
       id, bot_id, name, source, secret_hash, secret_prefix, enabled, created_at, updated_at, last_event_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    input.id,
    input.botId,
    input.name,
    input.source,
    input.secretHash,
    input.secretPrefix,
    enabled ? 1 : 0,
    input.createdAt,
    input.createdAt,
  );
  return {
    id: input.id,
    botId: input.botId,
    name: input.name,
    source: input.source,
    secretHash: input.secretHash,
    secretPrefix: input.secretPrefix,
    enabled,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    lastEventAt: null,
  };
}

export function getWebhookEndpoint(db: DatabaseSync, id: string): WebhookEndpointRecord | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM webhook_endpoints WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? toWebhookEndpoint(row) : undefined;
}

export function listWebhookEndpoints(db: DatabaseSync, botId?: string): WebhookEndpointRecord[] {
  const rows = (
    botId
      ? cachedPrepare(db, 'SELECT * FROM webhook_endpoints WHERE bot_id = ? ORDER BY created_at DESC').all(botId)
      : cachedPrepare(db, 'SELECT * FROM webhook_endpoints ORDER BY created_at DESC').all()
  ) as Record<string, unknown>[];
  return rows.map(toWebhookEndpoint);
}

export function updateWebhookEndpoint(
  db: DatabaseSync,
  id: string,
  patch: { name?: string; source?: string; enabled?: boolean; updatedAt: number },
): WebhookEndpointRecord | undefined {
  const existing = getWebhookEndpoint(db, id);
  if (!existing) return undefined;
  const next: WebhookEndpointRecord = {
    ...existing,
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.source !== undefined ? { source: patch.source } : {}),
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    updatedAt: patch.updatedAt,
  };
  cachedPrepare(db, 'UPDATE webhook_endpoints SET name = ?, source = ?, enabled = ?, updated_at = ? WHERE id = ?').run(next.name, next.source, next.enabled ? 1 : 0, next.updatedAt, id);
  return next;
}

export function touchWebhookEndpointLastEvent(db: DatabaseSync, id: string, at: number): void {
  cachedPrepare(db, 'UPDATE webhook_endpoints SET last_event_at = ? WHERE id = ?').run(at, id);
}

export function deleteWebhookEndpoint(db: DatabaseSync, id: string): boolean {
  const res = cachedPrepare(db, 'DELETE FROM webhook_endpoints WHERE id = ?').run(id);
  return Number(res.changes ?? 0) > 0;
}

export interface InsertWebhookEventInput {
  id: string;
  botId: string;
  endpointId: string;
  source: string;
  externalEventId: string | null;
  eventType: string;
  headersJson: string;
  payloadJson: string;
  createdAt: number;
}

export type InsertWebhookEventResult =
  | { inserted: true; event: WebhookEventRecord }
  | { inserted: false; duplicate: true };

function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown; errcode?: unknown }).code;
  return code === 'ERR_SQLITE_ERROR' && /unique/i.test(error.message);
}

export function insertWebhookEvent(db: DatabaseSync, input: InsertWebhookEventInput): InsertWebhookEventResult {
  try {
    cachedPrepare(db, `INSERT INTO webhook_events (
         id, bot_id, endpoint_id, source, external_event_id, event_type,
         headers_json, payload_json, status, batch_id, attempts, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, 0, ?)`,
    ).run(
      input.id,
      input.botId,
      input.endpointId,
      input.source,
      input.externalEventId,
      input.eventType,
      input.headersJson,
      input.payloadJson,
      input.createdAt,
    );
  } catch (error) {
    if (input.externalEventId && isUniqueConstraintError(error)) {
      return { inserted: false, duplicate: true };
    }
    throw error;
  }
  return {
    inserted: true,
    event: {
      id: input.id,
      botId: input.botId,
      endpointId: input.endpointId,
      source: input.source,
      externalEventId: input.externalEventId,
      eventType: input.eventType,
      headersJson: input.headersJson,
      payloadJson: input.payloadJson,
      status: 'pending',
      batchId: null,
      attempts: 0,
      createdAt: input.createdAt,
      processedAt: null,
      error: '',
    },
  };
}

export function listWebhookEvents(
  db: DatabaseSync,
  botId: string,
  options: { status?: WebhookEventStatus; limit?: number } = {},
): WebhookEventRecord[] {
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  const rows = (
    options.status
      ? cachedPrepare(db, 'SELECT * FROM webhook_events WHERE bot_id = ? AND status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(botId, options.status, limit)
      : cachedPrepare(db, 'SELECT * FROM webhook_events WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(botId, limit)
  ) as Record<string, unknown>[];
  return rows.map(toWebhookEvent);
}

export function listBotsWithPendingWebhooks(db: DatabaseSync): string[] {
  const rows = cachedPrepare(
    db,
    `SELECT DISTINCT w.bot_id FROM webhook_events w
     WHERE w.status = 'pending'
        OR (
          w.status = 'processing'
          AND NOT EXISTS (
            SELECT 1 FROM acp_pending_wakes p
            WHERE p.source_kind = 'webhook_batch' AND p.source_id = w.batch_id
          )
        )`,
  ).all() as Array<{ bot_id?: string }>;
  return rows.map((row) => String(row.bot_id ?? '')).filter(Boolean);
}

/**
 * Claims the next batch for `botId` atomically.
 * If an interrupted `'processing'` batch already exists for `botId`, returns that batch verbatim (preserving
 * `batchId` so `pi-durable` deduplicates the submission via `requestId` on restart recovery).
 */
export function claimWebhookBatch(
  db: DatabaseSync,
  botId: string,
  newBatchId: string,
  limit = 10,
): { batchId: string; events: WebhookEventRecord[] } | undefined {
  db.exec('BEGIN IMMEDIATE');
  try {
    const existingProcessing = cachedPrepare(
      db,
      `SELECT w.* FROM webhook_events w
       WHERE w.bot_id = ? AND w.status = 'processing'
         AND NOT EXISTS (
           SELECT 1 FROM acp_pending_wakes p
           WHERE p.source_kind = 'webhook_batch' AND p.source_id = w.batch_id
         )
       ORDER BY w.created_at ASC, w.rowid ASC`,
    ).all(botId) as Record<string, unknown>[];
    if (existingProcessing.length > 0) {
      const batchId = String(existingProcessing[0]!.batch_id || newBatchId);
      const batchRows = existingProcessing.filter((row) => String(row.batch_id || newBatchId) === batchId);
      cachedPrepare(db, "UPDATE webhook_events SET batch_id = ?, attempts = attempts + 1 WHERE bot_id = ? AND status = 'processing' AND (batch_id = ? OR batch_id IS NULL)")
        .run(batchId, botId, batchId);
      db.exec('COMMIT');
      return {
        batchId,
        events: batchRows.map((row) => ({ ...toWebhookEvent(row), batchId, attempts: Number(row.attempts ?? 0) + 1 })),
      };
    }

    const pending = cachedPrepare(db, "SELECT * FROM webhook_events WHERE bot_id = ? AND status = 'pending' ORDER BY created_at ASC, rowid ASC LIMIT ?")
      .all(botId, Math.max(1, limit)) as Record<string, unknown>[];
    if (pending.length === 0) {
      db.exec('COMMIT');
      return undefined;
    }

    const stmt = cachedPrepare(db, "UPDATE webhook_events SET status = 'processing', batch_id = ?, attempts = attempts + 1 WHERE id = ? AND status = 'pending'");
    for (const row of pending) {
      stmt.run(newBatchId, String(row.id));
    }
    db.exec('COMMIT');
    return {
      batchId: newBatchId,
      events: pending.map((row) => ({
        ...toWebhookEvent(row),
        status: 'processing' as const,
        batchId: newBatchId,
        attempts: Number(row.attempts ?? 0) + 1,
      })),
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function markWebhookBatchProcessed(db: DatabaseSync, batchId: string, processedAt: number): number {
  const res = cachedPrepare(db, "UPDATE webhook_events SET status = 'processed', processed_at = ?, error = '' WHERE batch_id = ? AND status = 'processing'")
    .run(processedAt, batchId);
  return Number(res.changes ?? 0);
}

export function markWebhookBatchFailed(db: DatabaseSync, batchId: string, error: string, processedAt: number): number {
  const res = cachedPrepare(db, "UPDATE webhook_events SET status = 'failed', processed_at = ?, error = ? WHERE batch_id = ? AND status = 'processing'")
    .run(processedAt, error.slice(0, 1000), batchId);
  return Number(res.changes ?? 0);
}

export function markPendingWebhooksFailedForBot(db: DatabaseSync, botId: string, error: string, at: number): number {
  const res = cachedPrepare(db, "UPDATE webhook_events SET status = 'failed', processed_at = ?, error = ? WHERE bot_id = ? AND status IN ('pending', 'processing')")
    .run(at, error.slice(0, 1000), botId);
  return Number(res.changes ?? 0);
}

export function deleteWebhooksForBot(db: DatabaseSync, botId: string, createdBefore?: number): number {
  if (createdBefore === undefined) {
    const e = cachedPrepare(db, 'DELETE FROM webhook_events WHERE bot_id = ?').run(botId);
    const p = cachedPrepare(db, 'DELETE FROM webhook_endpoints WHERE bot_id = ?').run(botId);
    return Number(e.changes ?? 0) + Number(p.changes ?? 0);
  }
  const e = cachedPrepare(db, 'DELETE FROM webhook_events WHERE bot_id = ? AND created_at < ?').run(botId, createdBefore);
  const p = cachedPrepare(db, 'DELETE FROM webhook_endpoints WHERE bot_id = ? AND created_at < ?').run(botId, createdBefore);
  return Number(e.changes ?? 0) + Number(p.changes ?? 0);
}
