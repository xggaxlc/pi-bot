import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ApprovalRequest, ApprovalRequester } from '../contracts/work.js';
import { cachedPrepare } from '../util/db.js';

export type { ApprovalRequest };

/**
 * Retention (D43). Answered approvals are history: they grow forever and are not the source of anything.
 * Pending approvals are *never* trimmed here (they survive restarts until decided or released).
 */
export const TERMINAL_APPROVALS = 500;

function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item === undefined ? null : item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`).join(',')}}`;
}

/** Deterministic SHA-256 digest of tool arguments for single-use durable approval grants. */
export function hashApprovalArgs(args: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalizeJson(args)).digest('hex');
}

/** `undefined` for older rows and for anything that does not satisfy the generic requester shape. */
function toRequester(raw: unknown): ApprovalRequester | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ApprovalRequester>;
    if (!parsed || typeof parsed !== 'object') return undefined;
    const { source, sourceLabel, name, role } = parsed;
    if (typeof source !== 'string' || !source.trim()) return undefined;
    if (typeof name !== 'string') return undefined;
    if (role !== 'owner' && role !== 'member' && role !== 'external') return undefined;
    if (sourceLabel !== undefined && typeof sourceLabel !== 'string') return undefined;
    return {
      source: source.trim(),
      ...(sourceLabel !== undefined && sourceLabel.trim() ? { sourceLabel: sourceLabel.trim() } : {}),
      name,
      role,
    };
  } catch {
    return undefined;
  }
}

export function toApproval(row: Record<string, unknown>): ApprovalRequest {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(String(row.args ?? '{}')) as Record<string, unknown>;
  } catch {
    args = {};
  }
  const requestedBy = toRequester(row.requested_by);
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    conversationId: String(row.conversation_id),
    taskId: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    callId: row.call_id === null || row.call_id === undefined ? null : String(row.call_id),
    tool: String(row.tool),
    capability: String(row.capability),
    args,
    reason: String(row.reason ?? ''),
    status: String(row.status) as ApprovalRequest['status'],
    remember: Boolean(row.remember),
    createdAt: Number(row.created_at),
    decidedAt: row.decided_at === null || row.decided_at === undefined ? null : Number(row.decided_at),
    decidedBy: row.decided_by === null || row.decided_by === undefined ? null : String(row.decided_by),
    resolvedAt: row.resolved_at === null || row.resolved_at === undefined ? null : Number(row.resolved_at),
    consumedAt: row.consumed_at === null || row.consumed_at === undefined ? null : Number(row.consumed_at),
    ...(requestedBy ? { requestedBy } : {}),
  };
}

export function createApproval(db: DatabaseSync, approval: ApprovalRequest): ApprovalRequest {
  const argsHash = hashApprovalArgs(approval.args);
  cachedPrepare(db, `INSERT INTO approvals (
       id, bot_id, conversation_id, task_id, call_id, tool, capability, args, args_hash, reason,
       status, remember, created_at, decided_at, decided_by, resolved_at, consumed_at, requested_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    approval.id,
    approval.botId,
    approval.conversationId,
    approval.taskId,
    approval.callId ?? null,
    approval.tool,
    approval.capability,
    JSON.stringify(approval.args),
    argsHash,
    approval.reason,
    approval.remember ? 1 : 0,
    approval.createdAt,
    approval.decidedAt ?? null,
    approval.decidedBy ?? null,
    approval.resolvedAt ?? null,
    approval.consumedAt ?? null,
    approval.requestedBy ? JSON.stringify(approval.requestedBy) : null,
  );
  return approval;
}

export function findPendingApprovalByCall(
  db: DatabaseSync,
  conversationId: string,
  callId: string,
): ApprovalRequest | undefined {
  if (!callId) return undefined;
  const row = cachedPrepare(db, "SELECT * FROM approvals WHERE conversation_id = ? AND call_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1")
    .get(conversationId, callId) as Record<string, unknown> | undefined;
  return row ? toApproval(row) : undefined;
}

export function decideApproval(
  db: DatabaseSync,
  id: string,
  status: 'allowed' | 'denied' | 'expired',
  by = 'user',
): ApprovalRequest | undefined {
  const now = Date.now();
  cachedPrepare(db, 'UPDATE approvals SET status = ?, decided_at = ?, decided_by = ?, resolved_at = ? WHERE id = ? AND status = ?').run(status, now, by, now, id, 'pending');
  return getApproval(db, id);
}

export type ClaimApprovalResult =
  | { kind: 'not_found' }
  | { kind: 'already_same'; approval: ApprovalRequest }
  | { kind: 'conflict'; approval: ApprovalRequest }
  | { kind: 'claimed'; approval: ApprovalRequest };

/**
 * Atomically claim a pending approval decision (`allow` | `always` | `deny`).
 * Duplicate identical decisions return `already_same` (idempotent 200); conflicting or expired
 * rows return `conflict` (409).
 */
export function claimApprovalDecision(
  db: DatabaseSync,
  id: string,
  input: { status: 'allowed' | 'denied'; remember: boolean; by: string; now?: number },
): ClaimApprovalResult {
  const now = input.now ?? Date.now();
  const nextStatus = input.status;
  const remember = input.remember;
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = cachedPrepare(db, 'SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) {
      db.exec('ROLLBACK');
      return { kind: 'not_found' };
    }
    const existing = toApproval(row);
    if (existing.status !== 'pending') {
      const same =
        existing.decidedBy !== 'released' &&
        existing.status === nextStatus &&
        (nextStatus === 'denied' || Boolean(existing.remember) === remember);
      db.exec('COMMIT');
      return { kind: same ? 'already_same' : 'conflict', approval: existing };
    }
    cachedPrepare(db, `UPDATE approvals
       SET status = ?, remember = ?, decided_at = ?, decided_by = ?, resolved_at = ?
       WHERE id = ? AND status = 'pending'`).run(nextStatus, remember ? 1 : 0, now, input.by, now, id);
    const updatedRow = cachedPrepare(db, 'SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, unknown>;
    db.exec('COMMIT');
    return { kind: 'claimed', approval: toApproval(updatedRow) };
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Transaction already closed.
    }
    throw error;
  }
}

export function revertApprovalPending(db: DatabaseSync, id: string): void {
  cachedPrepare(db, `UPDATE approvals
     SET status = 'pending', remember = 0, decided_at = NULL, decided_by = NULL, resolved_at = NULL, notified_at = NULL
     WHERE id = ? AND consumed_at IS NULL`).run(id);
}

/**
 * Consume one matching unused single-use grant (`status = 'allowed'` and `consumed_at IS NULL`)
 * for `(botId, conversationId, tool, capability, args)` inside a write lock.
 */
export function consumeApprovalGrant(
  db: DatabaseSync,
  input: {
    botId: string;
    conversationId: string;
    tool: string;
    capability: string;
    args: Record<string, unknown>;
    now?: number;
  },
): ApprovalRequest | undefined {
  const now = input.now ?? Date.now();
  const argsHash = hashApprovalArgs(input.args);
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = cachedPrepare(db, `SELECT * FROM approvals
         WHERE bot_id = ? AND conversation_id = ? AND tool = ? AND capability = ? AND args_hash = ?
           AND status = 'allowed' AND consumed_at IS NULL
         ORDER BY COALESCE(resolved_at, decided_at, created_at) DESC, created_at DESC
         LIMIT 1`,
      )
      .get(input.botId, input.conversationId, input.tool, input.capability, argsHash) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      db.exec('ROLLBACK');
      return undefined;
    }
    const id = String(row.id);
    const res = cachedPrepare(db, "UPDATE approvals SET consumed_at = ? WHERE id = ? AND status = 'allowed' AND consumed_at IS NULL")
      .run(now, id);
    if (Number(res.changes ?? 0) !== 1) {
      db.exec('ROLLBACK');
      return undefined;
    }
    const updated = cachedPrepare(db, 'SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, unknown>;
    db.exec('COMMIT');
    return toApproval(updated);
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Transaction already closed.
    }
    throw error;
  }
}

/**
 * If no `pending` approvals remain in `conversationId`, atomically mark and return all
 * un-notified resolved approvals in that conversation so they can be delivered in one resume input.
 */
export function claimResolvedBatchForNotification(
  db: DatabaseSync,
  conversationId: string,
  now = Date.now(),
): ApprovalRequest[] {
  db.exec('BEGIN IMMEDIATE');
  try {
    const pending = cachedPrepare(db, "SELECT COUNT(*) AS count FROM approvals WHERE conversation_id = ? AND status = 'pending'")
      .get(conversationId) as { count?: unknown } | undefined;
    if (Number(pending?.count ?? 0) > 0) {
      db.exec('COMMIT');
      return [];
    }
    const rows = cachedPrepare(db, `SELECT * FROM approvals
         WHERE conversation_id = ?
           AND status IN ('allowed', 'denied')
           AND notified_at IS NULL
           AND COALESCE(decided_by, '') <> 'released'
         ORDER BY created_at ASC, id ASC`,
      )
      .all(conversationId) as Record<string, unknown>[];
    if (rows.length === 0) {
      db.exec('COMMIT');
      return [];
    }
    const stmt = cachedPrepare(db, 'UPDATE approvals SET notified_at = ? WHERE id = ? AND notified_at IS NULL');
    for (const row of rows) {
      stmt.run(now, String(row.id));
    }
    db.exec('COMMIT');
    return rows.map(toApproval);
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Transaction already closed.
    }
    throw error;
  }
}

export function markApprovalSignaled(
  db: DatabaseSync,
  id: string,
  now = Date.now(),
  consumed = false,
): void {
  if (consumed) {
    cachedPrepare(db, 'UPDATE approvals SET notified_at = COALESCE(notified_at, ?), consumed_at = COALESCE(consumed_at, ?) WHERE id = ?',
    ).run(now, now, id);
    return;
  }
  cachedPrepare(db, 'UPDATE approvals SET notified_at = COALESCE(notified_at, ?) WHERE id = ?').run(now, id);
}

export function unmarkApprovalsNotified(db: DatabaseSync, ids: string[]): void {
  if (ids.length === 0) return;
  const stmt = cachedPrepare(db, 'UPDATE approvals SET notified_at = NULL WHERE id = ?');
  for (const id of ids) {
    stmt.run(id);
  }
}

/**
 * Release all pending approvals (and invalidate unused grants) for a stopped/aborted/deleted conversation
 * without waking the conversation.
 */
export function releasePendingApprovalsForConversation(
  db: DatabaseSync,
  conversationId: string,
  now = Date.now(),
): ApprovalRequest[] {
  db.exec('BEGIN IMMEDIATE');
  try {
    const pendingRows = cachedPrepare(db, "SELECT id FROM approvals WHERE conversation_id = ? AND status = 'pending'")
      .all(conversationId) as Array<{ id: unknown }>;
    cachedPrepare(db, `UPDATE approvals
       SET status = 'denied', decided_at = ?, decided_by = 'released', resolved_at = ?
       WHERE conversation_id = ? AND status = 'pending'`).run(now, now, conversationId);
    cachedPrepare(db, `UPDATE approvals
       SET consumed_at = ?
       WHERE conversation_id = ? AND status = 'allowed' AND consumed_at IS NULL`).run(now, conversationId);
    const released: ApprovalRequest[] = [];
    for (const row of pendingRows) {
      const updated = cachedPrepare(db, 'SELECT * FROM approvals WHERE id = ?').get(String(row.id)) as
        | Record<string, unknown>
        | undefined;
      if (updated) released.push(toApproval(updated));
    }
    db.exec('COMMIT');
    return released;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Transaction already closed.
    }
    throw error;
  }
}

export function hasPendingApprovalsForConversation(db: DatabaseSync, conversationId: string, after = -1): boolean {
  const row = cachedPrepare(db, "SELECT 1 FROM approvals WHERE conversation_id = ? AND status = 'pending' AND created_at > ? LIMIT 1")
    .get(conversationId, after) as Record<string, unknown> | undefined;
  return row !== undefined;
}

export function getApproval(db: DatabaseSync, id: string): ApprovalRequest | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? toApproval(row) : undefined;
}

export function listApprovals(db: DatabaseSync, status?: string): ApprovalRequest[] {
  const rows = status
    ? (cachedPrepare(db, 'SELECT * FROM approvals WHERE status = ? ORDER BY created_at ASC').all(status) as Record<
        string,
        unknown
      >[])
    : (cachedPrepare(db, 'SELECT * FROM approvals ORDER BY created_at DESC LIMIT 200').all() as Record<string, unknown>[]);
  return rows.map(toApproval);
}

/**
 * Retention (D43): answered approvals are history. `pending` rows are left alone — a pending approval is live
 * work that survives restarts until decided or released.
 * Ordered by `created_at`, not by id: approval ids are opaque strings.
 */
export function pruneTerminalApprovals(db: DatabaseSync, keep = TERMINAL_APPROVALS): number {
  if (keep < 0) return 0;
  const result = cachedPrepare(db, `DELETE FROM approvals WHERE status <> 'pending' AND id NOT IN (
         SELECT id FROM approvals WHERE status <> 'pending' ORDER BY created_at DESC, id DESC LIMIT ?)`,
    )
    .run(keep);
  return Number(result.changes ?? 0);
}

/** Legacy helper kept for explicit expiration callers; startup no longer expires pending approvals. */
export function expirePendingApprovals(db: DatabaseSync): number {
  const now = Date.now();
  const result = cachedPrepare(db, "UPDATE approvals SET status = 'expired', decided_at = ?, resolved_at = ? WHERE status = 'pending'")
    .run(now, now);
  return Number(result.changes ?? 0);
}
