import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';
import type { SecretRequestRecord, SecretRequestStatus } from '../contracts/secrets.js';
import { insertAcpPendingWake, type InsertAcpPendingWakeInput } from './acp-pending-wakes.js';

export function toSecretRequest(row: Record<string, unknown>): SecretRequestRecord {
  const resolvedAt =
    row.resolved_at === null || row.resolved_at === undefined ? undefined : Number(row.resolved_at);
  const rawStatus = String(row.status ?? 'pending');
  const status: SecretRequestStatus =
    rawStatus === 'provided' || rawStatus === 'declined' ? rawStatus : 'pending';
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    conversationId: String(row.conversation_id),
    keyName: String(row.key_name),
    label: String(row.label ?? ''),
    reason: String(row.reason ?? ''),
    status,
    createdAt: Number(row.created_at),
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
  };
}

export interface InsertSecretRequestInput {
  id: string;
  botId: string;
  conversationId: string;
  keyName: string;
  label: string;
  reason: string;
  createdAt: number;
}

export function insertSecretRequest(db: DatabaseSync, input: InsertSecretRequestInput): SecretRequestRecord {
  cachedPrepare(
    db,
    `INSERT INTO secret_requests (
       id, bot_id, conversation_id, key_name, label, reason, status, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).run(
    input.id,
    input.botId,
    input.conversationId,
    input.keyName,
    input.label,
    input.reason,
    input.createdAt,
  );
  return {
    id: input.id,
    botId: input.botId,
    conversationId: input.conversationId,
    keyName: input.keyName,
    label: input.label,
    reason: input.reason,
    status: 'pending',
    createdAt: input.createdAt,
  };
}

export function getSecretRequest(db: DatabaseSync, id: string): SecretRequestRecord | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM secret_requests WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? toSecretRequest(row) : undefined;
}

export type ResolveSecretRequestResult =
  | { kind: 'not_found' }
  | { kind: 'conflict'; record: SecretRequestRecord }
  | { kind: 'resolved'; record: SecretRequestRecord };

/**
 * Atomically transitions a `secret_requests` row from `pending` to `provided` or `declined`.
 * Never stores any secret value in SQLite.
 */
export function resolveSecretRequest(
  db: DatabaseSync,
  id: string,
  status: 'provided' | 'declined',
  resolvedAt: number,
  pendingWake?: InsertAcpPendingWakeInput,
): ResolveSecretRequestResult {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = cachedPrepare(db, 'SELECT * FROM secret_requests WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      db.exec('ROLLBACK');
      return { kind: 'not_found' };
    }
    const current = toSecretRequest(row);
    if (current.status !== 'pending') {
      db.exec('ROLLBACK');
      return { kind: 'conflict', record: current };
    }
    const updated = cachedPrepare(
      db,
      "UPDATE secret_requests SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'",
    ).run(status, resolvedAt, id);
    if (Number(updated.changes ?? 0) === 0) {
      const latest = cachedPrepare(db, 'SELECT * FROM secret_requests WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      db.exec('ROLLBACK');
      return latest ? { kind: 'conflict', record: toSecretRequest(latest) } : { kind: 'not_found' };
    }
    if (pendingWake) {
      insertAcpPendingWake(db, pendingWake);
    }
    db.exec('COMMIT');
    return {
      kind: 'resolved',
      record: { ...current, status, resolvedAt },
    };
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw error;
  }
}

export function revertSecretRequestPending(db: DatabaseSync, id: string): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    cachedPrepare(db, "UPDATE secret_requests SET status = 'pending', resolved_at = NULL WHERE id = ?").run(id);
    cachedPrepare(db, "DELETE FROM acp_pending_wakes WHERE source_kind = 'secret_answer' AND source_id = ?").run(id);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw error;
  }
}

export function deleteSecretRequestsForBot(db: DatabaseSync, botId: string, createdBefore?: number): number {
  const result =
    createdBefore === undefined
      ? cachedPrepare(db, 'DELETE FROM secret_requests WHERE bot_id = ?').run(botId)
      : cachedPrepare(db, 'DELETE FROM secret_requests WHERE bot_id = ? AND created_at <= ?').run(botId, createdBefore);
  return Number(result.changes ?? 0);
}

export function hasPendingSecretRequestOnConversation(db: DatabaseSync, conversationId: string, after = -1): boolean {
  const row = cachedPrepare(
    db,
    "SELECT 1 FROM secret_requests WHERE conversation_id = ? AND status = 'pending' AND created_at > ? LIMIT 1",
  ).get(conversationId, after) as Record<string, unknown> | undefined;
  return row !== undefined;
}
