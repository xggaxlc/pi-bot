import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';
import type { Decision } from '../domain/security.js';

/**
 * Retention (D43). `audit` is an append-only log: it grows forever and is not the source of anything.
 */
export const AUDIT_ROWS = 2000;

export interface AuditEntry {
  id: number;
  ts: number;
  botId: string;
  conversationId: string | null;
  taskId: string | null;
  tool: string;
  capability: string;
  decision: string;
  detail: string;
}

export interface SkillEventInput {
  botId: string;
  name: string;
  op: 'save' | 'promote';
  overwrite: boolean;
  conversationId?: string | null;
  summary: string;
}

export interface SkillEventEntry {
  id: number;
  ts: number;
  name: string;
  op: string;
  overwrite: number;
  conversationId: string | null;
  summary: string;
}

export interface AuditInput {
  botId: string;
  conversationId?: string | null;
  taskId?: string | null;
  tool: string;
  capability: string;
  decision: Decision | 'allowed' | 'denied' | 'expired';
  detail?: string;
}

/**
 * One line per `skill_save` (K-d) or `skill_promote` (op `promote`, D219). `summary` is a sentence about the save — never the body, never a
 * helper's bytes: this is a log, not a backup.
 */
export function recordSkillEvent(db: DatabaseSync, entry: SkillEventInput): void {
  cachedPrepare(
    db,
    'INSERT INTO skill_events (ts, bot_id, name, op, overwrite, conversation_id, summary) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    Date.now(),
    entry.botId,
    entry.name,
    entry.op,
    entry.overwrite ? 1 : 0,
    entry.conversationId ?? null,
    entry.summary.slice(0, 200),
  );
}

/** Newest first, for tests and the audit view; no production path reads it yet. */
export function listSkillEvents(db: DatabaseSync, botId: string, limit = 20): SkillEventEntry[] {
  const rows = cachedPrepare(db, 'SELECT * FROM skill_events WHERE bot_id = ? ORDER BY id DESC LIMIT ?').all(
    botId,
    limit,
  ) as Record<string, unknown>[];
  return rows.map((row) => ({
    id: Number(row.id),
    ts: Number(row.ts),
    name: String(row.name),
    op: String(row.op),
    overwrite: Number(row.overwrite),
    conversationId: row.conversation_id === null ? null : String(row.conversation_id),
    summary: String(row.summary),
  }));
}

export function audit(db: DatabaseSync, entry: AuditInput): void {
  cachedPrepare(
    db,
    'INSERT INTO audit (ts, bot_id, conversation_id, task_id, tool, capability, decision, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    Date.now(),
    entry.botId,
    entry.conversationId ?? null,
    entry.taskId ?? null,
    entry.tool,
    entry.capability,
    entry.decision,
    entry.detail ?? '',
  );
}

/**
 * Retention (D43): keep the newest `keep` audit rows. Ordered by `id`, not by `ts`: `id` is the AUTOINCREMENT
 * primary key, so it is monotonic even when two rows share a millisecond.
 */
export function pruneAudit(db: DatabaseSync, keep = AUDIT_ROWS): number {
  if (keep < 0) return 0;
  // `OFFSET keep` (0-based) is the (keep+1)-th newest row: the first one that does **not** survive. Delete it and
  // everything older, leaving exactly `keep` rows. Fewer rows than `keep` yields no boundary, and `id <= NULL`
  // matches nothing.
  const boundary = cachedPrepare(db, 'SELECT id FROM audit ORDER BY id DESC LIMIT 1 OFFSET ?').get(keep) as
    | { id: number }
    | undefined;
  if (!boundary) return 0;
  const result = cachedPrepare(db, 'DELETE FROM audit WHERE id <= ?').run(boundary.id);
  return Number(result.changes ?? 0);
}

export function listAudit(db: DatabaseSync, limit = 200): AuditEntry[] {
  const rows = cachedPrepare(db, 'SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[];
  return rows.map((row) => ({
    id: Number(row.id),
    ts: Number(row.ts),
    botId: String(row.bot_id),
    conversationId: row.conversation_id === null ? null : String(row.conversation_id),
    taskId: row.task_id === null ? null : String(row.task_id),
    tool: String(row.tool),
    capability: String(row.capability),
    decision: String(row.decision),
    detail: String(row.detail),
  }));
}
