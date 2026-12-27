/**
 * 回执 Outbox 持久化层（D258）：用一等表 `receipts` + `receipt_work_items` 替代分散在 `work_items.meta` 上的五个 JSON 键。
 *
 * 设计约束：
 * 1. **唯一状态真值**：每条逻辑回执在 `receipts` 中只有一行与一个 `status`（`pending`/`delivered`/`exhausted`/`waived`），
 *    结构上消灭 `delivered_at != NULL` 与 `exhausted` 并存的状态分裂（#499 / #506 / #508 / #510-2）。
 * 2. **无 SQLite 参数上限**：批量按 `receipt_id` 查 `receipt_work_items` 一律按 {@link OUTBOX_QUERY_CHUNK_SIZE}（500）分块；
 *    `markReceiptDelivered` 通过子查询联动更新 `work_items.delivered_at`，零 `IN (...)` 变量绑定（#510-1）。
 * 3. **不新增 `idx_work_items_*` 索引**：索引只建在 `receipts` 与 `receipt_work_items` 上，不碰 `work_items` 既有索引命名空间。
 * 4. **一次性历史迁移**：{@link migrateLegacyReceiptsToOutbox} 在检测到 `work_items.meta` 存在旧 `$.receipt` 键时先触发
 *    `VACUUM INTO` 备份（由调用方注入），然后在单一 `BEGIN IMMEDIATE` 事务中归并并清除旧键。
 */
export type {
  DueReceiptsQuery,
  EnqueueReceiptInput,
  LegacyCopiesPayload,
  LegacyMigrationResult,
  ReceiptKind,
  ReceiptOutboxRow,
  ReceiptOutboxStatus,
} from './types.js';
export {
  OUTBOX_QUERY_CHUNK_SIZE,
  RECEIPT_LATE_LANDING_WATCH_MS,
  createReceiptOutboxSchema,
  migrationWatchEligible,
} from './schema.js';
export { enqueueReceipt, receiptIdForWorkItem } from './enqueue.js';
export {
  findReceiptIdByRequestId,
  getReceipt,
  getReceiptForWork,
  listAllPendingReceipts,
  listDueReceipts,
  receiptRequestHistory,
} from './query.js';
export {
  clearReceiptWithdrawn,
  markReceiptDelivered,
  markReceiptExhausted,
  markReceiptWaiting,
  markReceiptWaived,
  markReceiptWithdrawn,
  waiveReceiptForWork,
} from './transitions.js';
export {
  advanceReceiptAttempt,
  adoptLegacyActiveAttempt,
  recordReceiptSubmission,
} from './attempts.js';
export {
  armLateLandingWatch,
  clearLateLandingWatch,
  listExpiredLateLandingReceipts,
  listLateLandingReceipts,
} from './late-landing.js';
export {
  clearLegacyCopies,
  discardMalformedLegacyCopies,
  listLegacyReconcileReceipts,
  migrateLegacyReceiptsToOutbox,
  setLegacyCopies,
} from './legacy.js';
