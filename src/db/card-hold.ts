import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';

/**
 * 查询会话上最早一条未处理的交互式卡片时间戳（决策卡 / 密钥请求 / 审批请求）。
 * 只统计 `created_at > after` 的记录；三表均无符合条件的记录时返回 `undefined`。
 */
export function earliestPendingInteractiveAt(
  db: DatabaseSync,
  conversationId: string,
  after = -1,
): number | undefined {
  const decisionRow = cachedPrepare(
    db,
    `SELECT MIN(created_at) AS min_at FROM work_decisions
     WHERE parent_conversation_id = ? AND work_id LIKE 'dm:%' AND answered_at IS NULL AND closed_reason = '' AND created_at > ?`,
  ).get(conversationId, after) as { min_at?: unknown } | undefined;
  const secretRow = cachedPrepare(
    db,
    "SELECT MIN(created_at) AS min_at FROM secret_requests WHERE conversation_id = ? AND status = 'pending' AND created_at > ?",
  ).get(conversationId, after) as { min_at?: unknown } | undefined;
  const approvalRow = cachedPrepare(
    db,
    "SELECT MIN(created_at) AS min_at FROM approvals WHERE conversation_id = ? AND status = 'pending' AND created_at > ?",
  ).get(conversationId, after) as { min_at?: unknown } | undefined;
  const candidates = [decisionRow?.min_at, secretRow?.min_at, approvalRow?.min_at]
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  return candidates.length > 0 ? Math.min(...candidates) : undefined;
}

/** 读取会话上次释放卡片暂缓的时间戳；无记录时返回 `-1`。 */
export function cardHoldReleasedAt(db: DatabaseSync, conversationId: string): number {
  const row = cachedPrepare(db, 'SELECT released_at FROM card_hold_releases WHERE conversation_id = ?').get(conversationId);
  return Number(row?.released_at ?? -1);
}

/** 单调推进会话的卡片暂缓释放时间戳。 */
export function markCardHoldReleased(db: DatabaseSync, conversationId: string, at: number): void {
  cachedPrepare(
    db,
    `INSERT INTO card_hold_releases (conversation_id, released_at) VALUES (?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET released_at = max(released_at, excluded.released_at)`,
  ).run(conversationId, at);
}
