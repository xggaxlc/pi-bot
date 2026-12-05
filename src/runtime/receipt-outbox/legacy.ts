import type { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../../log.js';
import { cachedPrepare } from '../../util/db.js';
import { migrationWatchEligible } from '../receipt-lifecycle.js';
import { RECEIPT_RETRY_SUFFIX, receiptRetryRequestId, reportBatchRequestId } from '../work-ids.js';
import { receiptIdForWorkItem } from './enqueue.js';
import { loadWorkIdsByReceiptIds, mapReceiptRow, type RawReceiptRow } from './internal.js';
import { createReceiptOutboxSchema } from './schema.js';
import type {
  LegacyCopiesPayload,
  LegacyMigrationResult,
  ReceiptKind,
  ReceiptOutboxRow,
  ReceiptOutboxStatus,
} from './types.js';

/** 已损坏的 JSON 无法解码为副本 ID。只处理当前行，记录标识而不打印原始载荷。 */
export function discardMalformedLegacyCopies(db: DatabaseSync, receiptId: string): void {
  const { changes } = cachedPrepare(
    db,
    'UPDATE receipts SET legacy_copies_json = NULL WHERE id = ? AND legacy_copies_json IS NOT NULL AND NOT json_valid(legacy_copies_json)',
  ).run(receiptId);
  if (changes) createLogger('receipt-outbox').warn(`回执副本标记 JSON 损坏，已清除：receipt=${receiptId}`);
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
