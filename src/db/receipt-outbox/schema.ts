import type { DatabaseSync } from 'node:sqlite';

/** 批量 `IN (...)` 查询分块大小，远低于 SQLite 32,766 参数上限（#510-1）。 */
export const OUTBOX_QUERY_CHUNK_SIZE = 500;

/**
 * **运行期**判死（`exhausted`）之后保留的「迟到落地」观察窗口（10 分钟）。
 *
 * 迁移期的 24 小时窗口（{@link migrationWatchEligible}）解决的是**跨天**场景：升级前判死的行可能第二天开机
 * 才补上一次核对。#511 重构把这个窗口只留在迁移路径上，运行期新判死的行一 `exhausted` 就彻底退出扫描——
 * 而「判死十几秒之后那条记录才进转录」恰恰是 #499 的现场，一旦发生就是不可纠正的假失败（「回执没能送到」的
 * 提示与真实送达的回执同时在时间线里）。
 *
 * 为什么是 10 分钟：运行期的迟到落地只有一种成因——**同一会话生命周期内的读 / 写可见性竞态**（底座提交已经
 * 成功但巡检那一拍读到的是「没有 / 已死」，或旧 attempt 的记录晚一拍才落进转录），时间尺度是秒级。巡检一拍
 * 60 秒，10 分钟给 10 拍、约 600 倍余量，足够覆盖；再长只是把「没能送到」的提示往后拖（note 只在收窗时才写，见
 * `receipt-outbox.ts` 的 `sweepLateLandingOnce`），而 24 小时那种「隔夜复查」在运行期没有对应成因。
 */
export const RECEIPT_LATE_LANDING_WATCH_MS = 10 * 60_000;

/** 迁移期的 24 小时观察窗（#511）：升级前判死的行可能第二天开机才补上一次核对。 */
const LEGACY_WATCH_MS = 24 * 60 * 60_000;

/** `createdAt` 落在这个 24 小时迁移观察窗内才允许按 `migration_watch` 继续观察。 */
export function migrationWatchEligible(createdAt: number, now: number): boolean {
  return createdAt + LEGACY_WATCH_MS >= now;
}

const RECEIPTS_DDL = `
  CREATE TABLE IF NOT EXISTS receipts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('assignment', 'subagent', 'routine_run', 'batch')),
    conversation_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'exhausted', 'waived')),
    attempt_seq INTEGER NOT NULL DEFAULT 0,
    active_request_id TEXT NOT NULL,
    active_submission_id INTEGER,
    failure_retries INTEGER NOT NULL DEFAULT 0,
    withdrawn_at INTEGER,
    next_check_at INTEGER,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    updated_at INTEGER NOT NULL,
    legacy_copies_json TEXT
  )`;

const RECEIPT_WORK_ITEMS_DDL = `
  CREATE TABLE IF NOT EXISTS receipt_work_items (
    receipt_id TEXT NOT NULL,
    work_id TEXT NOT NULL,
    PRIMARY KEY (receipt_id, work_id)
  )`;

const OUTBOX_INDEXES: readonly string[] = [
  "CREATE INDEX IF NOT EXISTS idx_receipts_pending ON receipts(status, next_check_at) WHERE status = 'pending'",
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_active_req ON receipts(active_request_id)',
  // 迟到落地观察窗口：`exhausted` 行的 `next_check_at` 兼作「窗口截止时刻」，到点由 sweep 收窗（置回 NULL）。
  "CREATE INDEX IF NOT EXISTS idx_receipts_late_landing ON receipts(next_check_at) WHERE status = 'exhausted'",
  'CREATE INDEX IF NOT EXISTS idx_receipt_work_items_work ON receipt_work_items(work_id)',
];

/** 幂等建表与建索引。可在 `migrateBotDb`、`bootWorkItems` 与单元测试夹具中安全重复调用。 */
export function createReceiptOutboxSchema(db: DatabaseSync): void {
  db.exec(RECEIPTS_DDL);
  db.exec(RECEIPT_WORK_ITEMS_DDL);
  ensureReceiptWithdrawnColumn(db);
  for (const sql of OUTBOX_INDEXES) db.exec(sql);
}

/**
 * 旧 `receipts` 表补 `withdrawn_at` 列（#512-1）。
 *
 * 为什么不靠「内存里的恢复窗口」：`isConversationRecovering` 只是一个进程内计数，Stop 把排队提交撤掉之后、
 * 恢复意图（`recoverWithdrawn`）跑起来之前进程退出，重启后的巡检只看得到「一条死了的提交 + 早已超过 15 分钟」，
 * 于是判死并彻底退出扫描——恢复再也不会看它第二眼，回执就这么丢了。这一列把「撤回意图」落库，重启后
 * 巡检能把它认成 `stop_recovery`。
 */
function ensureReceiptWithdrawnColumn(db: DatabaseSync): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(receipts)').all() as { name: unknown }[]).map((column) => String(column.name)),
  );
  if (columns.has('withdrawn_at')) return;
  db.exec('ALTER TABLE receipts ADD COLUMN withdrawn_at INTEGER');
}
