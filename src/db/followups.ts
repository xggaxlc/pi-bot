import type { DatabaseSync } from 'node:sqlite';
import type { FollowUpRecord, FollowUpStatus } from '../contracts/followup.js';
import { cachedPrepare } from '../util/db.js';

function toFollowUpStatus(raw: unknown): FollowUpStatus {
  if (raw === 'fired' || raw === 'cancelled' || raw === 'failed') return raw;
  return 'pending';
}

export function toFollowUp(row: Record<string, unknown>): FollowUpRecord {
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    conversationId: String(row.conversation_id),
    reason: String(row.reason ?? ''),
    fireAt: Number(row.fire_at),
    status: toFollowUpStatus(row.status),
    runtimeTaskId: row.runtime_task_id == null ? null : String(row.runtime_task_id),
    createdAt: Number(row.created_at),
    firedAt: row.fired_at == null ? null : Number(row.fired_at),
    cancelledAt: row.cancelled_at == null ? null : Number(row.cancelled_at),
    error: String(row.error ?? ''),
  };
}

export interface InsertFollowUpInput {
  id: string;
  botId: string;
  conversationId: string;
  reason: string;
  fireAt: number;
  createdAt: number;
}

export function insertFollowUp(db: DatabaseSync, input: InsertFollowUpInput): FollowUpRecord {
  cachedPrepare(db, `INSERT INTO follow_ups (
       id, bot_id, conversation_id, reason, fire_at, status, runtime_task_id, created_at) VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?)`,
  ).run(input.id, input.botId, input.conversationId, input.reason, input.fireAt, input.createdAt);
  return {
    id: input.id,
    botId: input.botId,
    conversationId: input.conversationId,
    reason: input.reason,
    fireAt: input.fireAt,
    status: 'pending',
    runtimeTaskId: null,
    createdAt: input.createdAt,
    firedAt: null,
    cancelledAt: null,
    error: '',
  };
}

export function getFollowUp(db: DatabaseSync, id: string): FollowUpRecord | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM follow_ups WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? toFollowUp(row) : undefined;
}

export function listFollowUps(
  db: DatabaseSync,
  options: {
    conversationId?: string;
    botId?: string;
    status?: FollowUpStatus;
    limit?: number;
    offset?: number;
  } = {},
): FollowUpRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (options.conversationId) {
    clauses.push('conversation_id = ?');
    params.push(options.conversationId);
  }
  if (options.botId) {
    clauses.push('bot_id = ?');
    params.push(options.botId);
  }
  if (options.status) {
    clauses.push('status = ?');
    params.push(options.status);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  const offset =
    typeof options.offset === 'number' && Number.isFinite(options.offset) && options.offset > 0
      ? Math.trunc(options.offset)
      : 0;
  const rows = (
    offset > 0
      ? db
          .prepare(`SELECT * FROM follow_ups ${where} ORDER BY fire_at ASC, created_at ASC, id ASC LIMIT ? OFFSET ?`)
          .all(...params, limit, offset)
      : db
          .prepare(`SELECT * FROM follow_ups ${where} ORDER BY fire_at ASC, created_at ASC, id ASC LIMIT ?`)
          .all(...params, limit)
  ) as Record<string, unknown>[];
  return rows.map(toFollowUp);
}

export function setFollowUpRuntimeTaskId(
  db: DatabaseSync,
  id: string,
  runtimeTaskId: string | null,
  options: { claimOnly?: boolean } = {},
): boolean {
  const sql = options.claimOnly
    ? "UPDATE follow_ups SET runtime_task_id = ? WHERE id = ? AND status = 'pending' AND (runtime_task_id IS NULL OR runtime_task_id = '')"
    : 'UPDATE follow_ups SET runtime_task_id = ? WHERE id = ?';
  const res = cachedPrepare(db, sql).run(runtimeTaskId, id);
  return Number(res.changes ?? 0) > 0;
}

/** Atomically transitions a pending follow-up to `fired`. Returns true if this call claimed the transition. */
export function markFollowUpFired(db: DatabaseSync, id: string, firedAt: number): boolean {
  const res = cachedPrepare(db, "UPDATE follow_ups SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'pending'")
    .run(firedAt, id);
  return Number(res.changes ?? 0) > 0;
}

/** Atomically transitions a pending follow-up to `cancelled`. */
export function markFollowUpCancelled(db: DatabaseSync, id: string, cancelledAt: number): boolean {
  const res = cachedPrepare(db, "UPDATE follow_ups SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status = 'pending'")
    .run(cancelledAt, id);
  return Number(res.changes ?? 0) > 0;
}

/** Atomically transitions a pending follow-up to `failed`. */
export function markFollowUpFailed(db: DatabaseSync, id: string, error: string, at: number): boolean {
  const res = cachedPrepare(db, "UPDATE follow_ups SET status = 'failed', fired_at = ?, error = ? WHERE id = ? AND status = 'pending'")
    .run(at, error.slice(0, 1000), id);
  return Number(res.changes ?? 0) > 0;
}

/** Cancels all pending follow-ups for one conversation and returns the cancelled rows (with `runtimeTaskId`). */
export function cancelPendingFollowUpsForConversation(
  db: DatabaseSync,
  conversationId: string,
  cancelledAt: number,
): FollowUpRecord[] {
  db.exec('BEGIN IMMEDIATE');
  try {
    const pending = cachedPrepare(db, "SELECT * FROM follow_ups WHERE conversation_id = ? AND status = 'pending'")
      .all(conversationId) as Record<string, unknown>[];
    if (pending.length === 0) {
      db.exec('COMMIT');
      return [];
    }
    cachedPrepare(db, "UPDATE follow_ups SET status = 'cancelled', cancelled_at = ? WHERE conversation_id = ? AND status = 'pending'",).run(cancelledAt, conversationId);
    db.exec('COMMIT');
    return pending.map((row) => ({
      ...toFollowUp(row),
      status: 'cancelled' as const,
      cancelledAt,
    }));
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function deleteFollowUpsForBot(db: DatabaseSync, botId: string, createdBefore?: number): number {
  const res =
    createdBefore === undefined
      ? cachedPrepare(db, 'DELETE FROM follow_ups WHERE bot_id = ?').run(botId)
      : cachedPrepare(db, 'DELETE FROM follow_ups WHERE bot_id = ? AND created_at < ?').run(botId, createdBefore);
  return Number(res.changes ?? 0);
}
