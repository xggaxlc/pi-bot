import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../../util/db.js';
import { loadWorkIdsByReceiptIds, mapReceiptRow, type RawReceiptRow } from './internal.js';
import { discardMalformedLegacyCopies } from './legacy.js';
import { OUTBOX_QUERY_CHUNK_SIZE, RECEIPT_LATE_LANDING_WATCH_MS } from './schema.js';
import type { DueReceiptsQuery, ReceiptOutboxRow } from './types.js';

/**
 * 观察窗口内仍要复查「是不是迟到落地了」的 `exhausted` 回执（`next_check_at` 非空即仍在窗口内）。
 *
 * 走部分索引 `idx_receipts_late_landing`（`WHERE status = 'exhausted'`），游标分页与 `pending` 扫描同形：
 * 一批评死几百条时也不许饿死排在后面的行。
 */
export function listLateLandingReceipts(
  db: DatabaseSync,
  options: DueReceiptsQuery = {},
): readonly ReceiptOutboxRow[] {
  const limit = options.limit ?? OUTBOX_QUERY_CHUNK_SIZE;
  const rows = (
    options.after === undefined
      ? cachedPrepare(
          db,
            `SELECT *
               FROM receipts
              WHERE status = 'exhausted'
                AND next_check_at IS NOT NULL
              ORDER BY created_at ASC, id ASC
              LIMIT ?`,
          )
          .all(limit)
      : cachedPrepare(
          db,
            `SELECT *
               FROM receipts
              WHERE status = 'exhausted'
                AND next_check_at IS NOT NULL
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

/**
 * 观察窗口已到点、还没收窗的 `exhausted` 回执。收窗 = 清 `next_check_at` + 补写唯一一条「没能送到」，
 * 之后这行彻底退出巡检（不会每分钟再读一次它的底座记录）。
 */
export function listExpiredLateLandingReceipts(
  db: DatabaseSync,
  now: number,
  options: DueReceiptsQuery = {},
): readonly ReceiptOutboxRow[] {
  const limit = options.limit ?? OUTBOX_QUERY_CHUNK_SIZE;
  const rows = (
    options.after === undefined
      ? cachedPrepare(
          db,
            `SELECT *
               FROM receipts
              WHERE status = 'exhausted'
                AND next_check_at IS NOT NULL
                AND next_check_at <= ?
              ORDER BY created_at ASC, id ASC
              LIMIT ?`,
          )
          .all(now, limit)
      : cachedPrepare(
          db,
            `SELECT *
               FROM receipts
              WHERE status = 'exhausted'
                AND next_check_at IS NOT NULL
                AND next_check_at <= ?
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

/**
 * 给一条已经 `exhausted`、还没收窗的行点亮运行期迟到落地观察窗口（#514 的同一套机制，不另起一套）。
 *
 * 启动对账里的历史 `exhausted` 行以前靠 `legacy_copies_json` 做 24h 核对；一旦对账「没查到 entry」就把标记
 * 清掉，那条记录之后再落地就永远补不上章了（#512-2 第 3 点）。改成在这里顺势点亮 `next_check_at`：
 * 窗口内的每一拍都会按完整历史复查一遍，命中就 `allowFromExhausted` 回滚成 `delivered`。
 */
export function armLateLandingWatch(
  db: DatabaseSync,
  receiptId: string,
  now = Date.now(),
  windowMs = RECEIPT_LATE_LANDING_WATCH_MS,
): boolean {
  const res = db
    .prepare(
      `UPDATE receipts
          SET next_check_at = ?, updated_at = ?
        WHERE id = ?
          AND status = 'exhausted'
          AND next_check_at IS NULL`,
    )
    .run(now + windowMs, now, receiptId);
  return Number(res.changes ?? 0) > 0;
}

/** 收窗：清掉 `next_check_at`，这行从此彻底退出巡检扫描（`updated_at` 保留判死时刻，不改）。 */
export function clearLateLandingWatch(db: DatabaseSync, receiptId: string): boolean {
  discardMalformedLegacyCopies(db, receiptId);
  const res = db
    .prepare(
      `UPDATE receipts
          SET next_check_at = NULL,
              legacy_copies_json = CASE
                WHEN json_array_length(legacy_copies_json, '$.copies') > 0
                  THEN json_set(legacy_copies_json, '$.checkLateLanding', json('false'))
                ELSE NULL END
        WHERE id = ?
          AND status = 'exhausted'
          AND next_check_at IS NOT NULL`,
    )
    .run(receiptId);
  return Number(res.changes ?? 0) > 0;
}
