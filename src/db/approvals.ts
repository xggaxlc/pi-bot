import type { DatabaseSync } from 'node:sqlite';

/**
 * Retention (D43). Answered approvals are history: they grow forever and are not the source of anything.
 * Pending approvals are *never* trimmed here (they expire at start instead).
 */
export const TERMINAL_APPROVALS = 500;

export interface ApprovalRequest {
  id: string;
  botId: string;
  conversationId: string;
  taskId: string | null;
  tool: string;
  capability: string;
  args: Record<string, unknown>;
  reason: string;
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  createdAt: number;
  decidedAt?: number | null;
  decidedBy?: string | null;
}

export function toApproval(row: Record<string, unknown>): ApprovalRequest {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(String(row.args ?? '{}')) as Record<string, unknown>;
  } catch {
    args = {};
  }
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    conversationId: String(row.conversation_id),
    taskId: row.task_id === null ? null : String(row.task_id),
    tool: String(row.tool),
    capability: String(row.capability),
    args,
    reason: String(row.reason ?? ''),
    status: String(row.status) as ApprovalRequest['status'],
    createdAt: Number(row.created_at),
    decidedAt: row.decided_at === null ? null : Number(row.decided_at),
    decidedBy: row.decided_by === null ? null : String(row.decided_by),
  };
}

export function createApproval(db: DatabaseSync, approval: ApprovalRequest): ApprovalRequest {
  db.prepare(
    `INSERT INTO approvals (id, bot_id, conversation_id, task_id, tool, capability, args, reason, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).run(
    approval.id,
    approval.botId,
    approval.conversationId,
    approval.taskId,
    approval.tool,
    approval.capability,
    JSON.stringify(approval.args),
    approval.reason,
    approval.createdAt,
  );
  return approval;
}

export function decideApproval(
  db: DatabaseSync,
  id: string,
  status: 'allowed' | 'denied' | 'expired',
  by = 'user',
): ApprovalRequest | undefined {
  db.prepare('UPDATE approvals SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = ?').run(
    status,
    Date.now(),
    by,
    id,
    'pending',
  );
  return getApproval(db, id);
}

export function getApproval(db: DatabaseSync, id: string): ApprovalRequest | undefined {
  const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? toApproval(row) : undefined;
}

export function listApprovals(db: DatabaseSync, status?: string): ApprovalRequest[] {
  const rows = status
    ? (db.prepare('SELECT * FROM approvals WHERE status = ? ORDER BY created_at ASC').all(status) as Record<
        string,
        unknown
      >[])
    : (db.prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT 200').all() as Record<string, unknown>[]);
  return rows.map(toApproval);
}

/**
 * Retention (D43): answered approvals are history. `pending` rows are left alone — a pending approval is live
 * work for this process, not a record (leftovers from a previous process were already expired at start).
 * Ordered by `created_at`, not by id: approval ids are opaque strings.
 */
export function pruneTerminalApprovals(db: DatabaseSync, keep = TERMINAL_APPROVALS): number {
  if (keep < 0) return 0;
  const result = db
    .prepare(
      `DELETE FROM approvals WHERE status <> 'pending' AND id NOT IN (
         SELECT id FROM approvals WHERE status <> 'pending' ORDER BY created_at DESC, id DESC LIMIT ?
       )`,
    )
    .run(keep);
  return Number(result.changes ?? 0);
}

/** Approvals left pending by a restart can never be answered: the waiting hook is gone. */
export function expirePendingApprovals(db: DatabaseSync): number {
  const result = db
    .prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending'")
    .run(Date.now());
  return Number(result.changes ?? 0);
}
