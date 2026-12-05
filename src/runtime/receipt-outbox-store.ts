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
import { createLogger } from '../log.js';
import { migrationWatchEligible } from './receipt-lifecycle.js';
import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';
import {
  RECEIPT_RETRY_SUFFIX,
  receiptAttemptRequestId,
  receiptBaseIdOf,
  receiptRetryRequestId,
  reportBatchRequestId,
  reportRequestId,
  scheduledReportRequestId,
  subagentReportRequestId,
} from './work-ids.js';

export type ReceiptKind = 'assignment' | 'subagent' | 'routine_run' | 'batch';
export type ReceiptOutboxStatus = 'pending' | 'delivered' | 'exhausted' | 'waived';

export interface LegacyCopiesPayload {
  readonly orphaned?: true; // 无目标且已过重试期：保留证据，不再自动重试。
  readonly checkLateLanding: boolean;
  readonly copies: readonly string[];
}

export interface ReceiptOutboxRow {
  readonly id: string;
  readonly kind: ReceiptKind;
  readonly conversationId: string | null;
  readonly status: ReceiptOutboxStatus;
  readonly attemptSeq: number;
  readonly activeRequestId: string;
  readonly activeSubmissionId: number | null;
  readonly failureRetries: number;
  /**
   * 「Stop 已经（或马上要）撤掉这一行的活跃提交」的可持久化意图（#512-1）；`null` = 没有。
   *
   * 只表达意图，真值永远读底座：已进转录直接盖章、已经死了按 `stop_recovery` 推进；**巡检读到 `queued` 不得
   * 清掉它**（#518-1，防止 Stop 在写标记之后、abort 之前遇到并发巡检把跨重启证据擦掉），只有 Stop 确认
   * 该项未被撤回或 `advanceReceiptAttempt` / 终态转换落定后才清掉。见 `receipt-outbox.ts` 的 `decideReceiptStep`。
   */
  readonly withdrawnAt: number | null;
  readonly nextCheckAt: number | null;
  readonly createdAt: number;
  readonly deliveredAt: number | null;
  readonly updatedAt: number;
  readonly legacyCopies: LegacyCopiesPayload | null;
  readonly workIds: readonly string[];
}

export interface EnqueueReceiptInput {
  readonly id: string;
  readonly kind: ReceiptKind;
  readonly conversationId: string | null;
  readonly workIds: readonly string[];
  readonly createdAt: number;
  readonly now: number;
}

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

/** 在 `SAVEPOINT` 内跑一段同步数据库操作，支持嵌套进外层事务或 `SAVEPOINT`。 */
function withSavepoint<T>(db: DatabaseSync, name: string, fn: () => T): T {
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

interface RawReceiptRow {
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

function mapReceiptRow(row: RawReceiptRow, workIds: readonly string[]): ReceiptOutboxRow {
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
function loadWorkIdsByReceiptIds(db: DatabaseSync, receiptIds: readonly string[]): Map<string, string[]> {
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

/** 幂等入队一条回执记录与其关联的工作项；可安全嵌套在 `applyWithReceipt` 的 `SAVEPOINT` 中。 */
export function enqueueReceipt(db: DatabaseSync, input: EnqueueReceiptInput): boolean {
  if (input.workIds.length === 0) return false;
  return withSavepoint(db, 'receipt_enqueue', () => {
    const inserted = cachedPrepare(
      db,
      `INSERT INTO receipts (
           id, kind, conversation_id, status, attempt_seq, active_request_id,
           active_submission_id, failure_retries, next_check_at, created_at, delivered_at, updated_at, legacy_copies_json
         ) VALUES (?, ?, ?, 'pending', 0, ?, NULL, 0, NULL, ?, NULL, ?, NULL)
         ON CONFLICT(id) DO NOTHING`,
    ).run(input.id, input.kind, input.conversationId, input.id, input.createdAt, input.now);
    const linkStmt = cachedPrepare(
      db,
      'INSERT INTO receipt_work_items (receipt_id, work_id) VALUES (?, ?) ON CONFLICT(receipt_id, work_id) DO NOTHING',
    );
    for (const workId of input.workIds) {
      linkStmt.run(input.id, workId);
    }
    return Number(inserted.changes ?? 0) > 0;
  });
}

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

export interface DueReceiptsQuery {
  readonly limit?: number;
  readonly after?: { readonly createdAt: number; readonly id: string };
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
      ? db
          .prepare(
            `SELECT *
               FROM receipts
              WHERE status = 'exhausted'
                AND next_check_at IS NOT NULL
              ORDER BY created_at ASC, id ASC
              LIMIT ?`,
          )
          .all(limit)
      : db
          .prepare(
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
      ? db
          .prepare(
            `SELECT *
               FROM receipts
              WHERE status = 'exhausted'
                AND next_check_at IS NOT NULL
                AND next_check_at <= ?
              ORDER BY created_at ASC, id ASC
              LIMIT ?`,
          )
          .all(now, limit)
      : db
          .prepare(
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

/** 已损坏的 JSON 无法解码为副本 ID。只处理当前行，记录标识而不打印原始载荷。 */
export function discardMalformedLegacyCopies(db: DatabaseSync, receiptId: string): void {
  const { changes } = cachedPrepare(
    db,
    'UPDATE receipts SET legacy_copies_json = NULL WHERE id = ? AND legacy_copies_json IS NOT NULL AND NOT json_valid(legacy_copies_json)',
  ).run(receiptId);
  if (changes) createLogger('receipt-outbox').warn(`回执副本标记 JSON 损坏，已清除：receipt=${receiptId}`);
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

/**
 * 启动后一次性检查的回执行：
 * - 仍带 `legacy_copies_json`（升级前旧副本、或近期 `exhausted` 待迟到落地确认）；
 * - 以及**换过 key 的 `pending` 历史批**（`attempt_seq > 0`）：迁移可能直接把 active 定成 `:re`（#512-2），
 *   而首交是否已经进转录只有能读底座的这里才查得到。只补 `pending`：`exhausted` 行继续受 24h / 10 分钟的
 *   有界观察窗口约束（#514），不在这里无限期复活。
 */
export function listLegacyReconcileReceipts(db: DatabaseSync): readonly ReceiptOutboxRow[] {
  const rows = db
    .prepare(
      `SELECT * FROM receipts
        WHERE (legacy_copies_json IS NOT NULL AND (conversation_id IS NOT NULL OR status = 'pending'
               OR CASE WHEN json_valid(legacy_copies_json) THEN json_extract(legacy_copies_json, '$.orphaned') END IS NOT 1))
           OR (status = 'pending' AND attempt_seq > 0)
        ORDER BY created_at ASC, id ASC`,
    )
    .all() as unknown as RawReceiptRow[];
  const ids = rows.map((row) => String(row.id));
  const workMap = loadWorkIdsByReceiptIds(db, ids);
  return rows.map((row) => mapReceiptRow(row, workMap.get(String(row.id)) ?? []));
}

/**
 * 原子盖章送达：同一个 `SAVEPOINT` 内将 `receipts.status` 置为 `'delivered'` 并同步补全所有关联 `work_items.delivered_at`。
 *
 * **不碰 `legacy_copies_json`**（#519-3 / #520）：那一列里躺的是启动对账**没撤回成功**的旧副本 ID，是「这条副本
 * 还可能从底座里落地」的唯一线索。以前这里默认清空、还带一个 `preserveLegacyCopies` 开关让调用方「记得」传 `true`
 * ——默认危险就一定会漏（#520 现场：撤回失败 + 原件被普通巡检正常盖章 → 线索没了 → 重启后那条副本照样落地 →
 * 转录里两条同一回执）。现在改成**只由清理成功路径收缩**：`setLegacyCopies(剩余)` / `clearLegacyCopies()`，
 * 也就是只有「确实把该撤的都撤掉了」的地方才能让这一列变短或消失。
 */
export function markReceiptDelivered(
  db: DatabaseSync,
  receiptId: string,
  at: number,
  options?: { readonly allowFromExhausted?: boolean; readonly now?: number },
): boolean {
  if (!Number.isFinite(at)) throw new Error(`markReceiptDelivered: at 不是有限数（${String(at)}）`);
  const updatedAt = options?.now ?? at;
  const statusFilter = options?.allowFromExhausted ? "('pending', 'exhausted')" : "('pending')";
  return withSavepoint(db, 'receipt_deliver', () => {
    const res = db
      .prepare(
        `UPDATE receipts
            SET status = 'delivered',
                delivered_at = ?,
                next_check_at = NULL,
                withdrawn_at = NULL,
                updated_at = ?
          WHERE id = ?
            AND status IN ${statusFilter}`,
      )
      .run(at, updatedAt, receiptId);
    if (Number(res.changes ?? 0) === 0) return false;
    cachedPrepare(
      db,
      `UPDATE work_items
          SET delivered_at = ?
        WHERE id IN (SELECT work_id FROM receipt_work_items WHERE receipt_id = ?)
          AND delivered_at IS NULL`,
    ).run(at, receiptId);
    return true;
  });
}

/**
 * 记下撤回意图（#512-1）：`active_request_id = ?` 的那条排队提交已经被（或马上要被）Stop 撤掉。
 *
 * 与 `recoverWithdrawn` 的「先撤回、再恢复」是同一个可持久化状态转换的两端：写在这里的意图由巡检在锁内
 * 按底座裁决（已经死了 → 按 `stop_recovery` 无损推进；还在排队 → 保留意图并继续等），所以**提前于 abort 写**
 * 也是安全的——这正是「撤回已落盘、恢复意图未写入就退出」那个窗口的堵口；巡检看到 `queued` 不清标记（#518-1），
 * 只由 `abortWithQueueRecovery` 在确认未被撤回时清掉。
 */
export function markReceiptWithdrawn(db: DatabaseSync, requestId: string, now = Date.now()): boolean {
  const res = db
    .prepare(
      `UPDATE receipts
          SET withdrawn_at = COALESCE(withdrawn_at, ?),
              next_check_at = NULL,
              updated_at = ?
        WHERE active_request_id = ?
          AND status = 'pending'`,
    )
    .run(now, now, requestId);
  return Number(res.changes ?? 0) > 0;
}

/** 撤回没有真的发生（那条排队项活下来了 / 已经落地）：撤掉意图，一切照常。 */
export function clearReceiptWithdrawn(db: DatabaseSync, requestId: string, now = Date.now()): boolean {
  const res = db
    .prepare(
      `UPDATE receipts
          SET withdrawn_at = NULL, updated_at = ?
        WHERE active_request_id = ?
          AND withdrawn_at IS NOT NULL`,
    )
    .run(now, requestId);
  return Number(res.changes ?? 0) > 0;
}

export function markReceiptWaiting(
  db: DatabaseSync,
  receiptId: string,
  nextCheckAt: number,
  submissionId?: number | null,
  now = Date.now(),
): boolean {
  if (!Number.isFinite(nextCheckAt)) throw new Error(`markReceiptWaiting: nextCheckAt 不是有限数（${String(nextCheckAt)}）`);
  const res =
    submissionId === undefined
      ? db
          .prepare(
            `UPDATE receipts
                SET next_check_at = CASE WHEN withdrawn_at IS NOT NULL THEN NULL ELSE ? END,
                    updated_at = ?
              WHERE id = ? AND status = 'pending'`,
          )
          .run(nextCheckAt, now, receiptId)
      : db
          .prepare(
            `UPDATE receipts
                SET next_check_at = CASE WHEN withdrawn_at IS NOT NULL THEN NULL ELSE ? END,
                    active_submission_id = ?,
                    updated_at = ?
              WHERE id = ? AND status = 'pending'`,
          )
          .run(nextCheckAt, submissionId, now, receiptId);
  return Number(res.changes ?? 0) > 0;
}

export function recordReceiptSubmission(
  db: DatabaseSync,
  receiptId: string,
  attemptSeq: number,
  submissionId: number | null,
  conversationId?: string | null,
  now = Date.now(),
): boolean {
  const res =
    conversationId === undefined || conversationId === null
      ? db
          .prepare(
            `UPDATE receipts
                SET active_submission_id = ?, updated_at = ?
              WHERE id = ? AND status = 'pending' AND attempt_seq = ?`,
          )
          .run(submissionId, now, receiptId, attemptSeq)
      : db
          .prepare(
            `UPDATE receipts
                SET active_submission_id = ?,
                    conversation_id = COALESCE(conversation_id, ?),
                    updated_at = ?
              WHERE id = ? AND status = 'pending' AND attempt_seq = ?`,
          )
          .run(submissionId, conversationId, now, receiptId, attemptSeq);
  return Number(res.changes ?? 0) > 0;
}

/**
 * CAS 推进尝试序号与 `active_request_id`（必须先确认前一个活跃提交已死亡且无 entry）。
 */
export function advanceReceiptAttempt(
  db: DatabaseSync,
  input: {
    readonly receiptId: string;
    readonly expectedAttemptSeq: number;
    readonly nextAttemptSeq: number;
    readonly nextRequestId: string;
    readonly incrementFailureRetry: boolean;
    readonly now: number;
  },
): boolean {
  const delta = input.incrementFailureRetry ? 1 : 0;
  const res = db
    .prepare(
      `UPDATE receipts
          SET attempt_seq = ?,
              active_request_id = ?,
              active_submission_id = NULL,
              next_check_at = NULL,
              withdrawn_at = NULL,
              failure_retries = failure_retries + ?,
              updated_at = ?
        WHERE id = ?
          AND status = 'pending'
          AND attempt_seq = ?`,
    )
    .run(
      input.nextAttemptSeq,
      input.nextRequestId,
      delta,
      input.now,
      input.receiptId,
      input.expectedAttemptSeq,
    );
  return Number(res.changes ?? 0) > 0;
}

/** 启动一次性收编：将升级前队列里还在排队的旧 `receipt-copy:` 正式接管为唯一 `active_request_id`。 */
export function adoptLegacyActiveAttempt(
  db: DatabaseSync,
  input: {
    readonly receiptId: string;
    readonly requestId: string;
    readonly submissionId: number | null;
    readonly nextAttemptSeq: number;
    readonly conversationId?: string | null;
    readonly now: number;
  },
): boolean {
  const res = db
    .prepare(
      `UPDATE receipts
          SET active_request_id = ?,
              active_submission_id = ?,
              attempt_seq = ?,
              conversation_id = COALESCE(conversation_id, ?),
              withdrawn_at = CASE WHEN active_request_id = ? THEN withdrawn_at ELSE NULL END,
              updated_at = ?
        WHERE id = ? AND status = 'pending'`,
    )
    .run(
      input.requestId,
      input.submissionId,
      input.nextAttemptSeq,
      input.conversationId ?? null,
      input.requestId,
      input.now,
      input.receiptId,
    );
  return Number(res.changes ?? 0) > 0;
}

export function setLegacyCopies(
  db: DatabaseSync,
  receiptId: string,
  payload: LegacyCopiesPayload,
  now = Date.now(),
): void {
  cachedPrepare(db, 'UPDATE receipts SET legacy_copies_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(payload),
    now,
    receiptId,
  );
}

export function clearLegacyCopies(db: DatabaseSync, receiptId: string, now = Date.now()): void {
  cachedPrepare(db, 'UPDATE receipts SET legacy_copies_json = NULL, updated_at = ? WHERE id = ?').run(
    now,
    receiptId,
  );
}

/**
 * 判死落定（`pending` → `exhausted`）。
 *
 * `options.watchLateLanding` 默认为真：给运行期新判死的行留一个短观察窗口（{@link RECEIPT_LATE_LANDING_WATCH_MS}），
 * `next_check_at` 兼作窗口截止时刻，供巡检在窗口内做**一次** entry 复查（命中就 `allowFromExhausted` 回滚成
 * `delivered`），到点由巡检收窗（置 NULL）并补写唯一一条「没能送到」。
 *
 * 只有「已经确定没有任何地方可以迟到落地」的路径才关窗：`target_missing`（连目标会话都不在，没有底座记录可读）。
 *
 * `withdrawn_at IS NULL` 是 #512-1 的原子护栏：巡检可能在**读过行之后**才遇到 Stop 的撤回意图写入，
 * 那样它手里的快照还写着「没有撤回」。把这条要求写进 `WHERE` 里，判死就无法越过撤回意图落地——
 * CAS 失败 = 这一拍什么都不做，下一拍按 `stop_recovery` 补齐。
 *
 * 两个 `options` 都是给「意图永远兑现不了」与「没撤回成功的副本 ID 不许丢」这两种例外开的口子，默认都不开：
 *
 * - `clearWithdrawnIntent`（#519-1）：撤回意图唯一的出路是「按 `stop_recovery` 重投一次」，而重投必须有目标会话。
 *   `target_missing` 时这条意图永远不可能兑现，`withdrawn_at IS NULL` 的 CAS 于是每次都失败——行永久 `pending`、
 *   标记永不清、每 60 秒重扫一次（生产实测三拍全是 `pending / withdrawn=true / next=NULL`）。这条路把「无意义的
 *   撤回意图」和判死放进同一条 `UPDATE`：要么一起落定，要么都不动（比「先 clear 再判死」少一个仍会被并发 Stop
 *   重新写回的窗口）。除 `target_missing` 外任何路径都不许开它。
 * `legacy_copies_json` 不在这条 `UPDATE` 里（#519-3 / #520）：与 {@link markReceiptDelivered} 同一条纪律——
 * 「没撤回成功的旧副本 ID」只由清理成功路径收缩，判死 / 盖章都不许顺手抹掉（抹掉之后副本一落地就是重复回执）。
 */
export function markReceiptExhausted(
  db: DatabaseSync,
  receiptId: string,
  expectedAttemptSeq: number,
  now = Date.now(),
  options?: { readonly watchLateLanding?: boolean; readonly clearWithdrawnIntent?: boolean },
): boolean {
  const watchUntil = options?.watchLateLanding === false ? null : now + RECEIPT_LATE_LANDING_WATCH_MS;
  const withdrawnGuard = options?.clearWithdrawnIntent === true ? '' : 'AND withdrawn_at IS NULL';
  const res = db
    .prepare(
      `UPDATE receipts
          SET status = 'exhausted',
              next_check_at = ?,
              withdrawn_at = NULL,
              updated_at = ?
        WHERE id = ?
          AND status = 'pending'
          AND attempt_seq = ?
          ${withdrawnGuard}
      `,
    )
    .run(watchUntil, now, receiptId, expectedAttemptSeq);
  return Number(res.changes ?? 0) > 0;
}

/** 置为 `waived`（这条回执不投递）。同样**不碰** `legacy_copies_json`（#520：待清理副本 ID 只由清理成功路径收缩）。 */
export function markReceiptWaived(db: DatabaseSync, receiptId: string, now = Date.now()): boolean {
  const res = db
    .prepare(
      `UPDATE receipts
          SET status = 'waived',
              next_check_at = NULL,
              withdrawn_at = NULL,
              updated_at = ?
        WHERE id = ?
          AND status = 'pending'`,
    )
    .run(now, receiptId);
  return Number(res.changes ?? 0) > 0;
}

/** 按工作项 id 将仍在 `pending` 的回执置为 `waived`（例如定时任务跟进被抑制）。 */
export function waiveReceiptForWork(db: DatabaseSync, workId: string, now = Date.now()): number {
  const res = db
    .prepare(
      `UPDATE receipts
          SET status = 'waived',
              next_check_at = NULL,
              withdrawn_at = NULL,
              updated_at = ?
        WHERE status = 'pending'
          AND id IN (SELECT receipt_id FROM receipt_work_items WHERE work_id = ?)`,
    )
    .run(now, workId);
  return Number(res.changes ?? 0);
}

/** 构造一条工作项对应的逻辑回执 id。 */
export function receiptIdForWorkItem(input: {
  readonly workId: string;
  readonly kind: string;
  readonly resumeRound?: number;
}): string | undefined {
  if (input.kind === 'routine_run') return scheduledReportRequestId(input.workId);
  if (input.kind === 'assignment') return reportRequestId(input.workId, input.resumeRound ?? 0);
  if (input.kind === 'subagent') return subagentReportRequestId(input.workId);
  return undefined;
}

/** 读取升级前遗留 `work_items.meta` 中曾写过的回执键（仅一次性迁移函数使用）。 */
interface LegacyMetaKeys {
  readonly receipt?: 'required' | 'silent' | 'waived' | 'exhausted';
  readonly receiptId?: string;
  readonly receiptAttempts: number;
  readonly nextCheckAt?: number;
  readonly receiptCopies: readonly string[];
}

function parseLegacyMetaKeys(meta: unknown): LegacyMetaKeys {
  if (typeof meta !== 'string' || meta.trim() === '') return { receiptAttempts: 0, receiptCopies: [] };
  try {
    const parsed = JSON.parse(meta) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { receiptAttempts: 0, receiptCopies: [] };
    }
    const receipt = parsed.receipt;
    const validReceipt =
      receipt === 'required' || receipt === 'silent' || receipt === 'waived' || receipt === 'exhausted'
        ? receipt
        : undefined;
    const receiptId = typeof parsed.receipt_id === 'string' && parsed.receipt_id !== '' ? parsed.receipt_id : undefined;
    const attempts =
      typeof parsed.receipt_attempts === 'number' && Number.isFinite(parsed.receipt_attempts)
        ? Math.max(0, Math.trunc(parsed.receipt_attempts))
        : 0;
    const nextCheckAt =
      typeof parsed.next_check_at === 'number' && Number.isFinite(parsed.next_check_at)
        ? parsed.next_check_at
        : undefined;
    const copies = Array.isArray(parsed.receipt_copies)
      ? parsed.receipt_copies.filter((item): item is string => typeof item === 'string' && item !== '')
      : [];
    return {
      ...(validReceipt === undefined ? {} : { receipt: validReceipt }),
      ...(receiptId === undefined ? {} : { receiptId }),
      receiptAttempts: attempts,
      ...(nextCheckAt === undefined ? {} : { nextCheckAt }),
      receiptCopies: copies,
    };
  } catch {
    return { receiptAttempts: 0, receiptCopies: [] };
  }
}

function stripLegacyRetrySuffix(requestId: string): string {
  return requestId.endsWith(RECEIPT_RETRY_SUFFIX) ? requestId.slice(0, -RECEIPT_RETRY_SUFFIX.length) : requestId;
}

export interface LegacyMigrationResult {
  readonly migratedWorkItems: number;
  readonly createdReceipts: number;
  readonly healedMembers: number;
}

/**
 * 一次性把旧版 `work_items.meta.receipt*` 迁入 `receipts` + `receipt_work_items` 并清掉旧 JSON 键（D24 / D258）。
 *
 * - 先只读探测是否命中旧行；0 行时不触发备份也不开写事务（幂等）。
 * - 命中旧行时先调用 `options.beforeWriteBackup()`（由启动闸门用 `VACUUM INTO` 备份），备份成功后才开事务落库。
 * - 自动自愈 #508-2 与 #510-2 历史遗留混态批：只要同批任意成员已有 `delivered_at`，整批落为 `delivered` 并补齐所有成员。
 */
export function migrateLegacyReceiptsToOutbox(
  db: DatabaseSync,
  options: { readonly now?: number; readonly beforeWriteBackup?: () => void } = {},
): LegacyMigrationResult {
  const hasWorkItems = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'work_items'")
    .get();
  if (hasWorkItems === undefined) return { migratedWorkItems: 0, createdReceipts: 0, healedMembers: 0 };

  const probe = db
    .prepare("SELECT 1 FROM work_items WHERE json_extract(meta, '$.receipt') IS NOT NULL LIMIT 1")
    .get();
  if (probe === undefined) return { migratedWorkItems: 0, createdReceipts: 0, healedMembers: 0 };

  createReceiptOutboxSchema(db);
  options.beforeWriteBackup?.();

  const now = options.now ?? Date.now();
  const rows = db
    .prepare(
      `SELECT id, kind, origin_conversation_id, resume_round, created_at, completed_at, delivered_at, meta
         FROM work_items
        WHERE json_extract(meta, '$.receipt') IS NOT NULL
        ORDER BY COALESCE(completed_at, created_at) ASC, id ASC`,
    )
    .all() as unknown as Array<{
    id: unknown;
    kind: unknown;
    origin_conversation_id: unknown;
    resume_round: unknown;
    created_at: unknown;
    completed_at: unknown;
    delivered_at: unknown;
    meta: unknown;
  }>;

  if (rows.length === 0) return { migratedWorkItems: 0, createdReceipts: 0, healedMembers: 0 };

  interface LegacyMember {
    readonly workId: string;
    readonly kind: string;
    readonly originConversationId: string | null;
    readonly createdAt: number;
    readonly completedAt: number | null;
    readonly deliveredAt: number | null;
    readonly keys: LegacyMetaKeys;
  }

  const groups = new Map<string, LegacyMember[]>();
  const allWorkIds: string[] = [];

  for (const row of rows) {
    const workId = String(row.id);
    allWorkIds.push(workId);
    const kind = String(row.kind);
    const origin =
      typeof row.origin_conversation_id === 'string' && row.origin_conversation_id !== ''
        ? row.origin_conversation_id
        : null;
    const resumeRound = typeof row.resume_round === 'number' ? row.resume_round : Number(row.resume_round ?? 0);
    const createdAt = Number(row.created_at ?? now);
    const completedAt =
      row.completed_at !== null && row.completed_at !== undefined && Number.isFinite(Number(row.completed_at))
        ? Number(row.completed_at)
        : null;
    const deliveredAt =
      row.delivered_at !== null && row.delivered_at !== undefined && Number.isFinite(Number(row.delivered_at))
        ? Number(row.delivered_at)
        : null;
    const keys = parseLegacyMetaKeys(row.meta);
    const groupKey =
      keys.receiptId !== undefined
        ? stripLegacyRetrySuffix(keys.receiptId)
        : receiptIdForWorkItem({ workId, kind, resumeRound }) ??
          reportBatchRequestId(origin ?? 'unknown', completedAt ?? createdAt);

    const member: LegacyMember = {
      workId,
      kind,
      originConversationId: origin,
      createdAt,
      completedAt,
      deliveredAt,
      keys,
    };
    const bucket = groups.get(groupKey);
    if (bucket === undefined) groups.set(groupKey, [member]);
    else bucket.push(member);
  }

  let createdReceipts = 0;
  let healedMembers = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    const insertReceiptStmt = db.prepare(
      `INSERT INTO receipts (
         id, kind, conversation_id, status, attempt_seq, active_request_id,
         active_submission_id, failure_retries, next_check_at, created_at, delivered_at, updated_at, legacy_copies_json
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
    );
    const insertLinkStmt = db.prepare(
      'INSERT INTO receipt_work_items (receipt_id, work_id) VALUES (?, ?) ON CONFLICT(receipt_id, work_id) DO NOTHING',
    );
    const healDeliveredStmt = db.prepare(
      'UPDATE work_items SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL',
    );
    const stripMetaStmt = db.prepare(
      `UPDATE work_items
          SET meta = json_remove(
                COALESCE(meta, '{}'),
                '$.receipt',
                '$.receipt_id',
                '$.receipt_attempts',
                '$.next_check_at',
                '$.receipt_copies'
              )
        WHERE id = ?`,
    );

    for (const [groupKey, members] of groups) {
      const states = members.map((m) => m.keys.receipt);
      // 全为 silent：无需进入 Outbox，清掉旧键即可。
      if (states.every((s) => s === 'silent')) continue;

      const isBatch = members.length > 1 || groupKey.startsWith('report-batch:');
      const kind: ReceiptKind = isBatch
        ? 'batch'
        : members[0]!.kind === 'routine_run'
          ? 'routine_run'
          : members[0]!.kind === 'subagent'
            ? 'subagent'
            : 'assignment';
      const conversationId = members.find((m) => m.originConversationId !== null)?.originConversationId ?? null;
      const hasRetry = members.some((m) => m.keys.receiptId?.endsWith(RECEIPT_RETRY_SUFFIX) === true);
      const attemptSeq = hasRetry ? 1 : 0;
      const activeRequestId = hasRetry ? receiptRetryRequestId(groupKey) : groupKey;
      // 旧语义里 `meta.receipt_attempts` 只是「已认领过」（`claimReceipt` 的 0→1 CAS），**不是**失败次数：
      // 把它折进 `failure_retries` 会让升级前在途、已交过一次的回执一上来就满额，丢掉唯一一次 `:re` 重交，
      // 一死就 `exhausted`。「换过 key」这件事由 `attempt_seq` 单独表达，故障重试计数从 0 起。
      const failureRetries = 0;
      const minCreatedAt = Math.min(...members.map((m) => m.completedAt ?? m.createdAt));

      const copies: string[] = [];
      for (const member of members) {
        for (const copy of member.keys.receiptCopies) {
          if (!copies.includes(copy)) copies.push(copy);
        }
      }

      const deliveredAts = members.map((m) => m.deliveredAt).filter((v): v is number => v !== null);
      let status: ReceiptOutboxStatus;
      let deliveredAt: number | null = null;
      let nextCheckAt: number | null = null;
      let checkLateLanding = false;
      if (deliveredAts.length > 0) {
        status = 'delivered';
        deliveredAt = Math.min(...deliveredAts);
      } else if (states.some((s) => s === 'required')) {
        status = 'pending';
        const checks = members.map((m) => m.keys.nextCheckAt).filter((v): v is number => v !== undefined);
        nextCheckAt = checks.length > 0 ? Math.min(...checks) : null;
      } else if (states.some((s) => s === 'exhausted')) {
        status = 'exhausted';
        checkLateLanding = members.some(m => m.keys.receiptId !== undefined) && migrationWatchEligible(minCreatedAt, now);
      } else {
        status = 'waived';
      }
      const legacyCopiesJson = checkLateLanding || copies.length > 0
        ? JSON.stringify({ checkLateLanding, copies } satisfies LegacyCopiesPayload)
        : null;

      const inserted = insertReceiptStmt.run(
        groupKey,
        kind,
        conversationId,
        status,
        attemptSeq,
        activeRequestId,
        failureRetries,
        nextCheckAt,
        minCreatedAt,
        deliveredAt,
        now,
        legacyCopiesJson,
      );
      if (Number(inserted.changes ?? 0) > 0) createdReceipts += 1;

      for (const member of members) {
        insertLinkStmt.run(groupKey, member.workId);
        if (deliveredAt !== null && member.deliveredAt === null) {
          healedMembers += Number(healDeliveredStmt.run(deliveredAt, member.workId).changes ?? 0);
        }
      }
    }

    for (const workId of allWorkIds) {
      stripMetaStmt.run(workId);
    }

    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 连接已断开时保留第一个原始异常。
    }
    throw error;
  }

  return { migratedWorkItems: allWorkIds.length, createdReceipts, healedMembers };
}
