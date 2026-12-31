import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';

export type BuiltinAcpWakeSourceKind = 'followup' | 'secret_answer' | 'bg_job';
export type AcpWakeSourceKind = string;

export interface AcpPendingWakeRecord {
  id: number;
  botId: string;
  conversationId: string;
  requestId: string;
  sourceKind: AcpWakeSourceKind;
  sourceId: string;
  sessionKind: string;
  modelPrompt: string;
  displayText: string;
  entryKind: string;
  entryDataJson: string;
  createdAt: number;
  lastError: string;
}

export interface InsertAcpPendingWakeInput {
  botId: string;
  conversationId: string;
  requestId: string;
  sourceKind: AcpWakeSourceKind;
  sourceId: string;
  sessionKind: string;
  modelPrompt: string;
  displayText: string;
  entryKind: string;
  entryDataJson: string;
  createdAt: number;
}

function toWakeSourceKind(raw: unknown): AcpWakeSourceKind {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  return '';
}

function toAcpPendingWake(row: Record<string, unknown>): AcpPendingWakeRecord {
  return {
    id: Number(row.id),
    botId: String(row.bot_id),
    conversationId: String(row.conversation_id),
    requestId: String(row.request_id),
    sourceKind: toWakeSourceKind(row.source_kind),
    sourceId: String(row.source_id),
    sessionKind: String(row.session_kind || 'dm'),
    modelPrompt: String(row.model_prompt ?? ''),
    displayText: String(row.display_text ?? ''),
    entryKind: String(row.entry_kind ?? ''),
    entryDataJson: String(row.entry_data_json ?? '{}'),
    createdAt: Number(row.created_at),
    lastError: String(row.last_error ?? ''),
  };
}

/**
 * Pure additive table storing accepted-but-not-yet-written ACP system wakes (webhooks, follow-ups,
 * secret answers) so process restarts recover them once and never lose or duplicate wakes (#979).
 * Secret answers store only the redacted notification text and metadata — never secret plaintext.
 */
export function createAcpPendingWakesSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS acp_pending_wakes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bot_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      session_kind TEXT NOT NULL DEFAULT 'dm',
      model_prompt TEXT NOT NULL,
      display_text TEXT NOT NULL,
      entry_kind TEXT NOT NULL,
      entry_data_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_error TEXT NOT NULL DEFAULT '',
      UNIQUE(conversation_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_acp_pending_wakes_order ON acp_pending_wakes(created_at, id);
    CREATE INDEX IF NOT EXISTS idx_acp_pending_wakes_bot ON acp_pending_wakes(bot_id);
    CREATE INDEX IF NOT EXISTS idx_acp_pending_wakes_source ON acp_pending_wakes(source_kind, source_id);
  `);
}

export function insertAcpPendingWake(db: DatabaseSync, input: InsertAcpPendingWakeInput): boolean {
  const res = cachedPrepare(
    db,
    `INSERT OR IGNORE INTO acp_pending_wakes (
       bot_id, conversation_id, request_id, source_kind, source_id, session_kind,
       model_prompt, display_text, entry_kind, entry_data_json, created_at, last_error
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')`,
  ).run(
    input.botId,
    input.conversationId,
    input.requestId,
    input.sourceKind,
    input.sourceId,
    input.sessionKind,
    input.modelPrompt,
    input.displayText,
    input.entryKind,
    input.entryDataJson,
    input.createdAt,
  );
  return Number(res.changes ?? 0) > 0;
}

export function listAcpPendingWakes(db: DatabaseSync): AcpPendingWakeRecord[] {
  const rows = cachedPrepare(
    db,
    'SELECT * FROM acp_pending_wakes ORDER BY created_at ASC, id ASC',
  ).all() as Record<string, unknown>[];
  return rows.map(toAcpPendingWake);
}

export function hasAcpPendingWake(
  db: DatabaseSync,
  sourceKind: AcpWakeSourceKind,
  sourceId: string,
): boolean {
  const row = cachedPrepare(
    db,
    'SELECT 1 FROM acp_pending_wakes WHERE source_kind = ? AND source_id = ? LIMIT 1',
  ).get(sourceKind, sourceId);
  return row !== undefined;
}

export function deleteAcpPendingWakeBySource(
  db: DatabaseSync,
  sourceKind: AcpWakeSourceKind,
  sourceId: string,
): number {
  const res = cachedPrepare(
    db,
    'DELETE FROM acp_pending_wakes WHERE source_kind = ? AND source_id = ?',
  ).run(sourceKind, sourceId);
  return Number(res.changes ?? 0);
}

export function deleteAcpPendingWakesForBot(
  db: DatabaseSync,
  botId: string,
  createdBefore?: number,
): number {
  const res =
    createdBefore === undefined
      ? cachedPrepare(db, 'DELETE FROM acp_pending_wakes WHERE bot_id = ?').run(botId)
      : cachedPrepare(db, 'DELETE FROM acp_pending_wakes WHERE bot_id = ? AND created_at < ?').run(
          botId,
          createdBefore,
        );
  return Number(res.changes ?? 0);
}

export function recordAcpPendingWakeError(
  db: DatabaseSync,
  conversationId: string,
  requestId: string,
  error: string,
): void {
  cachedPrepare(
    db,
    'UPDATE acp_pending_wakes SET last_error = ? WHERE conversation_id = ? AND request_id = ?',
  ).run(error.slice(0, 1000), conversationId, requestId);
}

export function isAcpPendingWakeSourceActionable(
  db: DatabaseSync,
  sourceKind: AcpWakeSourceKind,
  sourceId: string,
  onExternal?: (sourceKind: string, sourceId: string) => boolean,
): boolean {
  if (sourceKind === 'followup') {
    return (
      cachedPrepare(
        db,
        "SELECT 1 FROM follow_ups WHERE id = ? AND status = 'pending' LIMIT 1",
      ).get(sourceId) !== undefined
    );
  }
  if (sourceKind === 'secret_answer') {
    return (
      cachedPrepare(
        db,
        "SELECT 1 FROM secret_requests WHERE id = ? AND status IN ('provided', 'declined') LIMIT 1",
      ).get(sourceId) !== undefined
    );
  }
  if (sourceKind === 'bg_job') {
    return (
      cachedPrepare(
        db,
        "SELECT 1 FROM background_jobs WHERE id = ? AND notify_on_exit = 1 AND status NOT IN ('running', 'cancelled') AND (daemon = 0 OR status IN ('failed', 'timeout')) AND notified_at IS NULL LIMIT 1",
      ).get(sourceId) !== undefined
    );
  }
  if (onExternal && onExternal(sourceKind, sourceId)) return true;
  return false;
}

/**
 * Atomically promotes the source row to its delivered terminal state (`processed` / `fired`) and
 * removes the pending wake record so `claimWebhookBatch` / `reconcileFollowUps` never see a gap.
 */
export function completeAcpPendingWake(
  db: DatabaseSync,
  input: {
    conversationId: string;
    requestId: string;
    sourceKind: AcpWakeSourceKind;
    sourceId: string;
    at: number;
  },
  onExternalComplete?: (sourceKind: string, sourceId: string, at: number) => boolean | void,
): boolean {
  db.exec('BEGIN IMMEDIATE');
  try {
    let changed = false;
    if (input.sourceKind === 'followup') {
      const res = cachedPrepare(
        db,
        "UPDATE follow_ups SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'pending'",
      ).run(input.at, input.sourceId);
      changed = Number(res.changes ?? 0) > 0;
    } else if (input.sourceKind === 'bg_job') {
      const res = cachedPrepare(
        db,
        'UPDATE background_jobs SET notified_at = ? WHERE id = ? AND notified_at IS NULL',
      ).run(input.at, input.sourceId);
      changed = Number(res.changes ?? 0) > 0;
    } else if (input.sourceKind !== 'secret_answer') {
      const handled = onExternalComplete?.(input.sourceKind, input.sourceId, input.at);
      if (typeof handled === 'boolean') changed = handled;
    }
    cachedPrepare(
      db,
      'DELETE FROM acp_pending_wakes WHERE conversation_id = ? AND request_id = ?',
    ).run(input.conversationId, input.requestId);
    db.exec('COMMIT');
    return changed;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw error;
  }
}

/**
 * Atomically transitions an undelivered wake's source row to `failed` or `cancelled` and deletes
 * the pending wake record so it cannot resurrect on the next restart.
 */
export function settleCancelledOrFailedAcpPendingWake(
  db: DatabaseSync,
  input: {
    conversationId: string;
    requestId: string;
    sourceKind: AcpWakeSourceKind;
    sourceId: string;
    reason: string;
    at: number;
    disposition: 'cancel' | 'fail';
  },
  onExternalSettle?: (
    sourceKind: string,
    sourceId: string,
    disposition: 'cancel' | 'fail',
    at: number,
  ) => boolean | void,
): boolean {
  db.exec('BEGIN IMMEDIATE');
  try {
    let changed = false;
    if (input.sourceKind === 'followup') {
      if (input.disposition === 'cancel') {
        const res = cachedPrepare(
          db,
          "UPDATE follow_ups SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status = 'pending'",
        ).run(input.at, input.sourceId);
        changed = Number(res.changes ?? 0) > 0;
      } else {
        const res = cachedPrepare(
          db,
          "UPDATE follow_ups SET status = 'failed', fired_at = ?, error = ? WHERE id = ? AND status = 'pending'",
        ).run(input.at, input.reason.slice(0, 1000), input.sourceId);
        changed = Number(res.changes ?? 0) > 0;
      }
    } else if (input.sourceKind === 'bg_job') {
      const res = cachedPrepare(
        db,
        'UPDATE background_jobs SET notified_at = ? WHERE id = ? AND notified_at IS NULL',
      ).run(input.at, input.sourceId);
      changed = Number(res.changes ?? 0) > 0;
    } else if (input.sourceKind !== 'secret_answer') {
      const handled = onExternalSettle?.(input.sourceKind, input.sourceId, input.disposition, input.at);
      if (typeof handled === 'boolean') changed = handled;
    }
    cachedPrepare(
      db,
      'DELETE FROM acp_pending_wakes WHERE conversation_id = ? AND request_id = ?',
    ).run(input.conversationId, input.requestId);
    db.exec('COMMIT');
    return changed;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw error;
  }
}
