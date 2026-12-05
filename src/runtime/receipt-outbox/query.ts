import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../../util/db.js';
import { receiptAttemptRequestId, receiptBaseIdOf } from '../work-ids.js';
import { loadWorkIdsByReceiptIds, mapReceiptRow, type RawReceiptRow } from './internal.js';
import { OUTBOX_QUERY_CHUNK_SIZE } from './schema.js';
import type { DueReceiptsQuery, ReceiptOutboxRow } from './types.js';

export function getReceipt(db: DatabaseSync, receiptId: string): ReceiptOutboxRow | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM receipts WHERE id = ?').get(receiptId) as RawReceiptRow | undefined;
  if (row === undefined) return undefined;
  const workIds = (
    cachedPrepare(
      db,
      'SELECT work_id FROM receipt_work_items WHERE receipt_id = ? ORDER BY work_id ASC',
    ).all(receiptId) as unknown as Array<{ work_id: unknown }>
  ).map((item) => String(item.work_id));
  return mapReceiptRow(row, workIds);
}

/** 按工作项 id 查其对应的回执行（优先返回仍在 `pending` 且最新创建的那一条）。 */
export function getReceiptForWork(db: DatabaseSync, workId: string): ReceiptOutboxRow | undefined {
  const row = cachedPrepare(
    db,
    `SELECT r.*
         FROM receipts r
         JOIN receipt_work_items w ON w.receipt_id = r.id
        WHERE w.work_id = ?
        ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END, r.created_at DESC, r.rowid DESC
        LIMIT 1`,
  ).get(workId) as RawReceiptRow | undefined;
  if (row === undefined) return undefined;
  const receiptId = String(row.id);
  const workIds = (
    cachedPrepare(
      db,
      'SELECT work_id FROM receipt_work_items WHERE receipt_id = ? ORDER BY work_id ASC',
    ).all(receiptId) as unknown as Array<{ work_id: unknown }>
  ).map((item) => String(item.work_id));
  return mapReceiptRow(row, workIds);
}

/**
 * 通过排队提交携带的 `requestId` 精确反查所属的逻辑回执 id：
 * 先走唯一索引 `active_request_id = ?`（含升级收编来的旧 `receipt-copy:`），再剥去 `:re` / `:a<k>` 回查 `id = ?`。
 */
export function findReceiptIdByRequestId(db: DatabaseSync, requestId: string): string | undefined {
  const byActive = cachedPrepare(db, 'SELECT id FROM receipts WHERE active_request_id = ?').get(requestId) as
    | { id?: unknown }
    | undefined;
  if (typeof byActive?.id === 'string' && byActive.id !== '') return byActive.id;
  const baseId = receiptBaseIdOf(requestId);
  const byId = cachedPrepare(db, 'SELECT id FROM receipts WHERE id = ?').get(baseId) as
    | { id?: unknown }
    | undefined;
  return typeof byId?.id === 'string' && byId.id !== '' ? byId.id : undefined;
}

/**
 * 一条回执**完整历史**里所有可能已经落地的提交 id，按 attempt 顺序（首交 = 逻辑 id，其后 `:re` / `:a<k>`，
 * 最后是升级收编来的旧 `receipt-copy:`）。启动对账必须按这个顺序看全（#512-2）：只看 `active_request_id`
 * 会在「原请求已经进了转录、账本上的 active 却已经是 `:re`」时漏认，于是照样补投 `:re` —— 重复送达。
 */
export function receiptRequestHistory(row: ReceiptOutboxRow): readonly string[] {
  const ids: string[] = [row.id];
  const push = (id: string) => {
    if (id !== '' && !ids.includes(id)) ids.push(id);
  };
  for (let seq = 1; seq <= row.attemptSeq; seq += 1) push(receiptAttemptRequestId(row.id, seq));
  push(row.activeRequestId);
  for (const copyId of row.legacyCopies?.copies ?? []) push(copyId);
  return ids;
}

/** 查询到期待巡检的 `pending` 回执（走部分索引，支持游标分页）。 */
export function listDueReceipts(
  db: DatabaseSync,
  now: number,
  options: DueReceiptsQuery = {},
): readonly ReceiptOutboxRow[] {
  const limit = options.limit ?? OUTBOX_QUERY_CHUNK_SIZE;
  const rows = (
    options.after === undefined
      ? db
          .prepare(
            `SELECT *
               FROM receipts
              WHERE status = 'pending'
                AND (next_check_at IS NULL OR next_check_at <= ?)
              ORDER BY created_at ASC, id ASC
              LIMIT ?`,
          )
          .all(now, limit)
      : db
          .prepare(
            `SELECT *
               FROM receipts
              WHERE status = 'pending'
                AND (next_check_at IS NULL OR next_check_at <= ?)
                AND (created_at > ? OR (created_at = ? AND id > ?))
              ORDER BY created_at ASC, id ASC
              LIMIT ?`,
          )
          .all(now, options.after.createdAt, options.after.createdAt, options.after.id, limit)
  ) as unknown as RawReceiptRow[];
  const ids = rows.map((row) => String(row.id));
  const workMap = loadWorkIdsByReceiptIds(db, ids);
  return rows.map((row) => mapReceiptRow(row, workMap.get(String(row.id)) ?? []));
}

/** 列出全部 `pending` 回执（忽略 `next_check_at`，供强制清仓与测试调用）。 */
export function listAllPendingReceipts(
  db: DatabaseSync,
  options: DueReceiptsQuery = {},
): readonly ReceiptOutboxRow[] {
  const limit = options.limit ?? OUTBOX_QUERY_CHUNK_SIZE;
  const rows = (
    options.after === undefined
      ? db
          .prepare(
            `SELECT *
               FROM receipts
              WHERE status = 'pending'
              ORDER BY created_at ASC, id ASC
              LIMIT ?`,
          )
          .all(limit)
      : db
          .prepare(
            `SELECT *
               FROM receipts
              WHERE status = 'pending'
                AND (created_at > ? OR (created_at = ? AND id > ?))
              ORDER BY created_at ASC, id ASC
              LIMIT ?`,
          )
          .all(options.after.createdAt, options.after.createdAt, options.after.id, limit)
  ) as unknown as RawReceiptRow[];
  const ids = rows.map((row) => String(row.id));
  const workMap = loadWorkIdsByReceiptIds(db, ids);
  return rows.map((row) => mapReceiptRow(row, workMap.get(String(row.id)) ?? []));
}
