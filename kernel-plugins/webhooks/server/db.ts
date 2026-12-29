import type { DatabaseSync } from 'node:sqlite';
import type {
  WebhookEndpointRecord,
  WebhookEventRecord,
  WebhookEventStatus,
} from '../shared/types.js';

export function webhookSecretKey(endpointId: string): string {
  return `ep.${endpointId}`;
}

function parseEventsJson(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function toEndpoint(row: Record<string, unknown>): WebhookEndpointRecord {
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    name: String(row.name ?? ''),
    source: String(row.source ?? 'generic'),
    events: parseEventsJson(row.events_json),
    secretHash: String(row.secret_hash),
    secretPrefix: String(row.secret_prefix ?? ''),
    enabled: Number(row.enabled ?? 1) !== 0,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastEventAt: row.last_event_at === null || row.last_event_at === undefined ? null : Number(row.last_event_at),
  };
}

function toEvent(row: Record<string, unknown>): WebhookEventRecord {
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    endpointId: String(row.endpoint_id),
    source: String(row.source ?? 'generic'),
    externalEventId: row.external_event_id === null || row.external_event_id === undefined ? null : String(row.external_event_id),
    eventType: String(row.event_type ?? ''),
    summary: String(row.summary ?? ''),
    headersJson: String(row.headers_json ?? '{}'),
    payloadJson: String(row.payload_json ?? '{}'),
    status: String(row.status ?? 'pending') as WebhookEventStatus,
    batchId: row.batch_id === null || row.batch_id === undefined ? null : String(row.batch_id),
    attempts: Number(row.attempts ?? 0),
    createdAt: Number(row.created_at),
    processedAt: row.processed_at === null || row.processed_at === undefined ? null : Number(row.processed_at),
    error: String(row.error ?? ''),
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === 'ERR_SQLITE_ERROR' && /unique/i.test(error.message);
}

export interface InsertWebhookEndpointInput {
  id: string;
  botId: string;
  name: string;
  source: string;
  events: string[];
  secretHash: string;
  secretPrefix: string;
  enabled?: boolean;
  createdAt: number;
  updatedAt?: number;
}

export function insertWebhookEndpoint(db: DatabaseSync, input: InsertWebhookEndpointInput): WebhookEndpointRecord {
  const enabled = input.enabled !== false;
  const updatedAt = input.updatedAt ?? input.createdAt;
  const events = [...new Set(input.events.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  db.prepare(
    `INSERT INTO webhook_endpoints (
       id, bot_id, name, source, events_json, secret_hash, secret_prefix, enabled, created_at, updated_at, last_event_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    input.id,
    input.botId,
    input.name,
    input.source,
    JSON.stringify(events),
    input.secretHash,
    input.secretPrefix,
    enabled ? 1 : 0,
    input.createdAt,
    updatedAt,
  );
  return {
    id: input.id,
    botId: input.botId,
    name: input.name,
    source: input.source,
    events,
    secretHash: input.secretHash,
    secretPrefix: input.secretPrefix,
    enabled,
    createdAt: input.createdAt,
    updatedAt,
    lastEventAt: null,
  };
}

export function getWebhookEndpoint(db: DatabaseSync, id: string): WebhookEndpointRecord | undefined {
  const row = db.prepare('SELECT * FROM webhook_endpoints WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? toEndpoint(row) : undefined;
}

export function listWebhookEndpoints(db: DatabaseSync, botId?: string): WebhookEndpointRecord[] {
  const rows = (
    botId !== undefined
      ? db.prepare('SELECT * FROM webhook_endpoints WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC').all(botId)
      : db.prepare('SELECT * FROM webhook_endpoints ORDER BY created_at DESC, rowid DESC').all()
  ) as Record<string, unknown>[];
  return rows.map(toEndpoint);
}

export function updateWebhookEndpoint(
  db: DatabaseSync,
  id: string,
  patch: { name?: string; source?: string; events?: string[]; enabled?: boolean; updatedAt: number },
): WebhookEndpointRecord | undefined {
  const existing = getWebhookEndpoint(db, id);
  if (!existing) return undefined;
  const events = patch.events !== undefined
    ? [...new Set(patch.events.map((e) => e.trim().toLowerCase()).filter(Boolean))]
    : existing.events;
  const next: WebhookEndpointRecord = {
    ...existing,
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.source !== undefined ? { source: patch.source } : {}),
    events,
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    updatedAt: patch.updatedAt,
  };
  db.prepare(
    'UPDATE webhook_endpoints SET name = ?, source = ?, events_json = ?, enabled = ?, updated_at = ? WHERE id = ?',
  ).run(next.name, next.source, JSON.stringify(next.events), next.enabled ? 1 : 0, next.updatedAt, id);
  return next;
}

export function updateWebhookEndpointSecret(
  db: DatabaseSync,
  id: string,
  patch: { secretHash: string; secretPrefix: string; updatedAt: number },
): WebhookEndpointRecord | undefined {
  const existing = getWebhookEndpoint(db, id);
  if (!existing) return undefined;
  db.prepare(
    'UPDATE webhook_endpoints SET secret_hash = ?, secret_prefix = ?, updated_at = ? WHERE id = ?',
  ).run(patch.secretHash, patch.secretPrefix, patch.updatedAt, id);
  return {
    ...existing,
    secretHash: patch.secretHash,
    secretPrefix: patch.secretPrefix,
    updatedAt: patch.updatedAt,
  };
}

export function touchWebhookEndpointLastEvent(db: DatabaseSync, id: string, at: number): void {
  db.prepare('UPDATE webhook_endpoints SET last_event_at = ? WHERE id = ?').run(at, id);
}

export function deleteWebhookEndpoint(db: DatabaseSync, id: string): boolean {
  const res = db.prepare('DELETE FROM webhook_endpoints WHERE id = ?').run(id);
  return Number(res.changes ?? 0) > 0;
}

export interface InsertWebhookEventInput {
  id: string;
  botId: string;
  endpointId: string;
  source: string;
  externalEventId: string | null;
  eventType: string;
  summary: string;
  headersJson: string;
  payloadJson: string;
  createdAt: number;
}

export type InsertWebhookEventResult =
  | { inserted: true; event: WebhookEventRecord }
  | { inserted: false; duplicate: true };

export function insertWebhookEvent(db: DatabaseSync, input: InsertWebhookEventInput): InsertWebhookEventResult {
  try {
    db.prepare(
      `INSERT INTO webhook_events (
         id, bot_id, endpoint_id, source, external_event_id, event_type, summary,
         headers_json, payload_json, status, batch_id, attempts, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, 0, ?)`,
    ).run(
      input.id,
      input.botId,
      input.endpointId,
      input.source,
      input.externalEventId,
      input.eventType,
      input.summary,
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
      summary: input.summary,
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
      ? db
          .prepare('SELECT * FROM webhook_events WHERE bot_id = ? AND status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(botId, options.status, limit)
      : db
          .prepare('SELECT * FROM webhook_events WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(botId, limit)
  ) as Record<string, unknown>[];
  return rows.map(toEvent);
}

export function listBotsWithPendingWebhooks(
  db: DatabaseSync,
  hasActiveWake: (batchId: string) => boolean,
): string[] {
  const pendingRows = db
    .prepare("SELECT DISTINCT bot_id FROM webhook_events WHERE status = 'pending'")
    .all() as Array<{ bot_id?: string }>;
  const processingRows = db
    .prepare("SELECT DISTINCT bot_id, batch_id FROM webhook_events WHERE status = 'processing'")
    .all() as Array<{ bot_id?: string; batch_id?: string | null }>;
  const bots = new Set<string>();
  for (const row of pendingRows) {
    const id = String(row.bot_id ?? '').trim();
    if (id) bots.add(id);
  }
  for (const row of processingRows) {
    const botId = String(row.bot_id ?? '').trim();
    const batchId = row.batch_id ? String(row.batch_id) : '';
    if (botId && (!batchId || !hasActiveWake(batchId))) {
      bots.add(botId);
    }
  }
  return [...bots];
}

export function claimWebhookBatch(
  db: DatabaseSync,
  botId: string,
  newBatchId: string,
  limit = 10,
): { batchId: string; events: WebhookEventRecord[] } | undefined {
  db.exec('BEGIN IMMEDIATE');
  try {
    const inflight = db
      .prepare("SELECT * FROM webhook_events WHERE bot_id = ? AND status = 'processing' ORDER BY created_at ASC, rowid ASC")
      .all(botId) as Record<string, unknown>[];
    if (inflight.length > 0) {
      const existingBatchId = String(inflight[0]!.batch_id || newBatchId);
      const batchRows = inflight.filter((row) => String(row.batch_id || '') === existingBatchId);
      if (batchRows.some((row) => !row.batch_id)) {
        db.prepare("UPDATE webhook_events SET batch_id = ? WHERE bot_id = ? AND status = 'processing' AND batch_id IS NULL").run(
          existingBatchId,
          botId,
        );
      }
      db.exec('COMMIT');
      return { batchId: existingBatchId, events: batchRows.map(toEvent) };
    }

    const pending = db
      .prepare("SELECT * FROM webhook_events WHERE bot_id = ? AND status = 'pending' ORDER BY created_at ASC, rowid ASC LIMIT ?")
      .all(botId, Math.max(1, limit)) as Record<string, unknown>[];
    if (pending.length === 0) {
      db.exec('COMMIT');
      return undefined;
    }

    const stmt = db.prepare(
      "UPDATE webhook_events SET status = 'processing', batch_id = ?, attempts = attempts + 1 WHERE id = ?",
    );
    for (const row of pending) {
      stmt.run(newBatchId, String(row.id));
    }
    db.exec('COMMIT');
    return {
      batchId: newBatchId,
      events: pending.map((row) => ({
        ...toEvent(row),
        status: 'processing' as const,
        batchId: newBatchId,
        attempts: Number(row.attempts ?? 0) + 1,
      })),
    };
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw error;
  }
}

export function botIdOfWebhookBatch(db: DatabaseSync, batchId: string): string | undefined {
  const row = db
    .prepare('SELECT bot_id FROM webhook_events WHERE batch_id = ? LIMIT 1')
    .get(batchId) as { bot_id?: string } | undefined;
  return row?.bot_id ? String(row.bot_id) : undefined;
}

export function hasProcessingBatch(db: DatabaseSync, batchId: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM webhook_events WHERE batch_id = ? AND status = 'processing' LIMIT 1")
    .get(batchId);
  return row !== undefined;
}

export function markWebhookBatchProcessed(db: DatabaseSync, batchId: string, processedAt: number): number {
  const res = db
    .prepare("UPDATE webhook_events SET status = 'processed', processed_at = ?, error = '' WHERE batch_id = ? AND status = 'processing'")
    .run(processedAt, batchId);
  return Number(res.changes ?? 0);
}

export function markWebhookBatchFailed(db: DatabaseSync, batchId: string, error: string, processedAt: number): number {
  const res = db
    .prepare("UPDATE webhook_events SET status = 'failed', processed_at = ?, error = ? WHERE batch_id = ? AND status = 'processing'")
    .run(processedAt, error.slice(0, 1000), batchId);
  return Number(res.changes ?? 0);
}

export function requeueWebhookBatch(db: DatabaseSync, batchId: string): number {
  const res = db
    .prepare("UPDATE webhook_events SET status = 'pending', batch_id = NULL WHERE batch_id = ? AND status = 'processing'")
    .run(batchId);
  return Number(res.changes ?? 0);
}

export function markPendingWebhooksFailedForBot(db: DatabaseSync, botId: string, error: string, at: number): number {
  const res = db
    .prepare("UPDATE webhook_events SET status = 'failed', processed_at = ?, error = ? WHERE bot_id = ? AND status IN ('pending', 'processing')")
    .run(at, error.slice(0, 1000), botId);
  return Number(res.changes ?? 0);
}

export function deleteWebhooksForBot(db: DatabaseSync, botId: string): number {
  const ev = db.prepare('DELETE FROM webhook_events WHERE bot_id = ?').run(botId);
  const ep = db.prepare('DELETE FROM webhook_endpoints WHERE bot_id = ?').run(botId);
  return Number(ev.changes ?? 0) + Number(ep.changes ?? 0);
}

export function pruneOldWebhookEvents(db: DatabaseSync, olderThanMs: number): number {
  const res = db
    .prepare("DELETE FROM webhook_events WHERE status IN ('processed', 'failed') AND created_at < ?")
    .run(olderThanMs);
  return Number(res.changes ?? 0);
}
