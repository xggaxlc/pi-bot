import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';

export type FeishuOutboxStatus = 'sending' | 'sent' | 'failed' | 'unknown';

export interface FeishuOutboxRecord {
  botId: string;
  requestId: string;
  chatId: string;
  epoch: number;
  status: FeishuOutboxStatus;
  text: string;
  imageName: string;
  partsSent: number;
  error: string;
  createdAt: number;
}

const OUTBOX_STATUSES: readonly string[] = ['sending', 'sent', 'failed', 'unknown'];

function toOutbox(row: Record<string, unknown>): FeishuOutboxRecord {
  const status = String(row.status);
  return {
    botId: String(row.bot_id),
    requestId: String(row.request_id),
    chatId: String(row.chat_id),
    epoch: Number(row.epoch ?? 0),
    status: (OUTBOX_STATUSES.includes(status) ? status : 'unknown') as FeishuOutboxStatus,
    text: String(row.text ?? ''),
    imageName: String(row.image_name ?? ''),
    partsSent: Number(row.parts_sent ?? 0),
    error: String(row.error ?? ''),
    createdAt: Number(row.created_at ?? 0),
  };
}

function inTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getFeishuOutbox(db: DatabaseSync, botId: string, requestId: string): FeishuOutboxRecord | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM feishu_outbox WHERE bot_id = ? AND request_id = ?').get(botId, requestId);
  return row ? toOutbox(row) : undefined;
}

export function countRecentFeishuOutbox(db: DatabaseSync, botId: string, createdAfter: number): number {
  const row = cachedPrepare(
    db,
    'SELECT COUNT(*) AS count FROM feishu_outbox WHERE bot_id = ? AND created_at > ?',
  ).get(botId, createdAfter);
  return Number(row?.count ?? 0);
}

export type FeishuOutboxClaimResult =
  | { kind: 'claimed' }
  | { kind: 'duplicate'; row: FeishuOutboxRecord }
  | { kind: 'rate_limited' };

/**
 * Atomically checks de-duplication and the per-bot rate limit, then inserts a `sending` row before any network call.
 */
export function claimFeishuOutbox(
  db: DatabaseSync,
  input: {
    botId: string;
    requestId: string;
    chatId: string;
    epoch: number;
    text: string;
    imageName: string;
    now: number;
    windowMs: number;
    maxPerWindow: number;
  },
): FeishuOutboxClaimResult {
  return inTransaction(db, () => {
    const existing = getFeishuOutbox(db, input.botId, input.requestId);
    if (existing) return { kind: 'duplicate', row: existing };
    if (countRecentFeishuOutbox(db, input.botId, input.now - input.windowMs) >= input.maxPerWindow) {
      return { kind: 'rate_limited' };
    }
    cachedPrepare(
      db,
      `INSERT INTO feishu_outbox (bot_id, request_id, chat_id, epoch, status, text, image_name, parts_sent, error, created_at)
       VALUES (?, ?, ?, ?, 'sending', ?, ?, 0, '', ?)`,
    ).run(input.botId, input.requestId, input.chatId, input.epoch, input.text, input.imageName, input.now);
    return { kind: 'claimed' };
  });
}

/**
 * Updates an in-flight outbox row only while it is still `sending`, so a late write never overwrites a row that was
 * already settled or marked `unknown` on boot.
 */
export function updateFeishuOutbox(
  db: DatabaseSync,
  key: { botId: string; requestId: string },
  patch: Partial<{ status: FeishuOutboxStatus; partsSent: number; error: string }>,
): boolean {
  const sets: string[] = [];
  const values: Array<string | number> = [];
  if (patch.status !== undefined) {
    sets.push('status = ?');
    values.push(patch.status);
  }
  if (patch.partsSent !== undefined) {
    sets.push('parts_sent = ?');
    values.push(patch.partsSent);
  }
  if (patch.error !== undefined) {
    sets.push('error = ?');
    values.push(String(patch.error).slice(0, 300));
  }
  if (sets.length === 0) return false;
  const sql = `UPDATE feishu_outbox SET ${sets.join(', ')} WHERE bot_id = ? AND request_id = ? AND status = 'sending'`;
  return Number(cachedPrepare(db, sql).run(...values, key.botId, key.requestId).changes) === 1;
}
