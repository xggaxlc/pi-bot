import type { DatabaseSync } from 'node:sqlite';
import { OUTBOX_QUERY_CHUNK_SIZE } from './schema.js';
import type { LegacyCopiesPayload, ReceiptKind, ReceiptOutboxRow, ReceiptOutboxStatus } from './types.js';

/** 在 `SAVEPOINT` 内跑一段同步数据库操作，支持嵌套进外层事务或 `SAVEPOINT`。 */
export function withSavepoint<T>(db: DatabaseSync, name: string, fn: () => T): T {
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
    } catch {
      // 连接已断开时保留第一个原始异常。
    }
    throw error;
  }
}

function parseLegacyCopies(raw: unknown): LegacyCopiesPayload | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw) as { checkLateLanding?: unknown; copies?: unknown; orphaned?: unknown };
    if (!parsed || typeof parsed !== 'object') return null;
    const copies = Array.isArray(parsed.copies)
      ? parsed.copies.filter((item): item is string => typeof item === 'string' && item !== '')
      : [];
    return { checkLateLanding: parsed.checkLateLanding === true, copies, ...(parsed.orphaned === true ? { orphaned: true } : {}) };
  } catch {
    return null;
  }
}

export interface RawReceiptRow {
  id: unknown;
  kind: unknown;
  conversation_id: unknown;
  status: unknown;
  attempt_seq: unknown;
  active_request_id: unknown;
  active_submission_id: unknown;
  failure_retries: unknown;
  withdrawn_at: unknown;
  next_check_at: unknown;
  created_at: unknown;
  delivered_at: unknown;
  updated_at: unknown;
  legacy_copies_json: unknown;
}

export function mapReceiptRow(row: RawReceiptRow, workIds: readonly string[]): ReceiptOutboxRow {
  const conv = row.conversation_id;
  const subId = row.active_submission_id;
  const nextCheck = row.next_check_at;
  const delivered = row.delivered_at;
  const withdrawn = row.withdrawn_at;
  return {
    id: String(row.id),
    kind: String(row.kind) as ReceiptKind,
    conversationId: typeof conv === 'string' && conv !== '' ? conv : null,
    status: String(row.status) as ReceiptOutboxStatus,
    attemptSeq: Number(row.attempt_seq ?? 0),
    activeRequestId: String(row.active_request_id),
    activeSubmissionId: subId === null || subId === undefined ? null : Number(subId),
    failureRetries: Number(row.failure_retries ?? 0),
    withdrawnAt: withdrawn === null || withdrawn === undefined ? null : Number(withdrawn),
    nextCheckAt: nextCheck === null || nextCheck === undefined ? null : Number(nextCheck),
    createdAt: Number(row.created_at),
    deliveredAt: delivered === null || delivered === undefined ? null : Number(delivered),
    updatedAt: Number(row.updated_at),
    legacyCopies: parseLegacyCopies(row.legacy_copies_json),
    workIds,
  };
}

/** 按 `OUTBOX_QUERY_CHUNK_SIZE` 分块批量加载 `receipt_work_items`，避免触及 SQLite 参数上限。 */
export function loadWorkIdsByReceiptIds(db: DatabaseSync, receiptIds: readonly string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (receiptIds.length === 0) return map;
  for (let offset = 0; offset < receiptIds.length; offset += OUTBOX_QUERY_CHUNK_SIZE) {
    const chunk = receiptIds.slice(offset, offset + OUTBOX_QUERY_CHUNK_SIZE);
    const marks = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT receipt_id, work_id
           FROM receipt_work_items
          WHERE receipt_id IN (${marks})
          ORDER BY work_id ASC`,
      )
      .all(...chunk) as unknown as Array<{ receipt_id: unknown; work_id: unknown }>;
    for (const row of rows) {
      const rid = String(row.receipt_id);
      const wid = String(row.work_id);
      const bucket = map.get(rid);
      if (bucket === undefined) map.set(rid, [wid]);
      else bucket.push(wid);
    }
  }
  return map;
}
