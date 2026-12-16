/**
 * 终态写与回执 Outbox 原子入队（H4 / D258）。
 *
 * 状态迁移与并发重试已完全迁入 `receipts` + `receipt_work_items` Outbox 表（`receipt-outbox-store.ts` 与
 * `receipt-outbox.ts`）；本模块不再读写 `work_items.meta` 里的五个回执 JSON 键，只负责：
 * 1. 判定终态是否需要回执（{@link receiptForTransition} / {@link receiptForMerge}）；
 * 2. 在同一个 `SAVEPOINT` 内完成 `work_items` 终态写入与 `receipts` 入队（{@link applyWithReceipt}）；
 * 3. `SubmissionRecord` ↔ {@link ReceiptRecord} 适配与分块加载批量回执成员行（{@link loadWorkRowsForReceipt}）。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { SubmissionRecord } from '@earendil-works/pi-durable';
import type { BatchFlushRow } from './delivery-batch-flush.js';
import { isMergeable } from './delivery-batch.js';
import type { ReceiptRecord } from './delivery-confirm.js';
import {
  OUTBOX_QUERY_CHUNK_SIZE,
  type ReceiptKind,
  enqueueReceipt,
  receiptIdForWorkItem,
} from './receipt-outbox-store.js';
import type { ScheduledRunStatus } from '../domain/types.js';
import type { FailureReason } from './turn-limit.js';
import {
  applyWorkStatus,
  type WorkStatusOutcome,
  type WorkStatusTransition,
} from './work-status.js';

export type ReceiptPolicy = 'required' | 'silent';

export function workItemKindOf(db: DatabaseSync, workId: string): string | undefined {
  const row = db.prepare('SELECT kind FROM work_items WHERE id = ?').get(workId) as { kind?: unknown } | undefined;
  return typeof row?.kind === 'string' ? row.kind : undefined;
}

export function originConversationOfWork(db: DatabaseSync, workId: string): string | undefined {
  const row = db.prepare('SELECT origin_conversation_id FROM work_items WHERE id = ?').get(workId) as
    | { origin_conversation_id?: unknown }
    | undefined;
  const origin = row?.origin_conversation_id;
  return typeof origin === 'string' && origin !== '' ? origin : undefined;
}

export function flushRowOf(row: Record<string, unknown>): BatchFlushRow {
  const origin = row.origin_conversation_id;
  const failureReason = typeof row.failure_reason === 'string' ? row.failure_reason : '';
  return {
    workId: String(row.id),
    kind: row.kind === 'subagent' ? 'subagent' : 'assignment',
    status: String(row.status ?? ''),
    ...(failureReason === '' ? {} : { failureReason: failureReason as FailureReason }),
    completedAt: typeof row.completed_at === 'number' ? row.completed_at : Number(row.completed_at),
    ...(typeof origin === 'string' && origin !== '' ? { originConversationId: origin } : {}),
    ownerBotId: String(row.owner_bot_id ?? ''),
    executorBotId: String(row.executor_bot_id ?? ''),
    title: String(row.title ?? ''),
    ...(typeof row.spec === 'string' && row.spec !== '' ? { spec: row.spec } : {}),
    ...(typeof row.created_at === 'number' ? { createdAt: row.created_at } : {}),
    result: String(row.result ?? ''),
    error: String(row.error ?? ''),
    ...(typeof row.turns === 'number' ? { turns: row.turns } : {}),
    resumeRound: typeof row.resume_round === 'number' ? row.resume_round : 0,
  };
}

/** 按 {@link OUTBOX_QUERY_CHUNK_SIZE} 分块从 `work_items` 加载批量回执或单条回执的成员详情。 */
export function loadWorkRowsForReceipt(db: DatabaseSync, workIds: readonly string[]): readonly BatchFlushRow[] {
  if (workIds.length === 0) return [];
  const rows: BatchFlushRow[] = [];
  for (let offset = 0; offset < workIds.length; offset += OUTBOX_QUERY_CHUNK_SIZE) {
    const chunk = workIds.slice(offset, offset + OUTBOX_QUERY_CHUNK_SIZE);
    const marks = chunk.map(() => '?').join(', ');
    const rawRows = db
      .prepare(
        `SELECT id, kind, status, failure_reason, completed_at, origin_conversation_id,
                owner_bot_id, executor_bot_id, title, spec, created_at, result, error, turns, resume_round
           FROM work_items
          WHERE id IN (${marks})
          ORDER BY completed_at ASC, id ASC`,
      )
      .all(...chunk) as unknown as Array<Record<string, unknown>>;
    for (const row of rawRows) {
      rows.push(flushRowOf(row));
    }
  }
  return rows;
}

/**
 * `routine_run` 的回执取舍：静默（D122 / D220：`notify: false`，或没调收尾工具且正文为空）= `silent`，其余 `required`。
 */
export function receiptForTransition(
  change: WorkStatusTransition,
  kind: string | undefined,
  delivers: (status: ScheduledRunStatus, result: string, notify?: boolean) => boolean,
): ReceiptPolicy | undefined {
  if (kind !== 'routine_run') return undefined;
  const result = change.result ?? '';
  return delivers(change.to as ScheduledRunStatus, result, change.notify) ? 'required' : 'silent';
}

/**
 * 统一判断一条终态迁移是否需要进入回执 Outbox。
 */
export function receiptForMerge(
  change: WorkStatusTransition,
  kind: string | undefined,
  delivers: (status: ScheduledRunStatus, result: string, notify?: boolean) => boolean,
): ReceiptPolicy | undefined {
  const routine = receiptForTransition(change, kind, delivers);
  if (routine !== undefined) return routine;
  if (kind === undefined) return undefined;
  return isMergeable({ kind, status: change.to, failureReason: change.failureReason }) ? 'required' : undefined;
}

/**
 * 终态写 + 回执 Outbox 原子入队（同一个 `SAVEPOINT`，可安全嵌套进外层事务）。
 */
export function applyWithReceipt(
  db: DatabaseSync,
  change: WorkStatusTransition,
  receipt: ReceiptPolicy | undefined,
): WorkStatusOutcome {
  const savepoint = 'work_receipt_write';
  db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const outcome = applyWorkStatus(db, change);
    if (outcome.applied && receipt === 'required' && outcome.row) {
      const kind = outcome.row.kind;
      const resumeRound = outcome.row.resume_round ?? 0;
      const receiptId = receiptIdForWorkItem({
        workId: outcome.row.id,
        kind,
        resumeRound,
      });
      if (receiptId !== undefined && (kind === 'assignment' || kind === 'subagent' || kind === 'routine_run')) {
        const origin = outcome.row.origin_conversation_id;
        // 外部 MCP 派的工单没有派单方会话：终态只写执行方主对话的卡片，不进出站回执账本。
        const externalAssignment = kind === 'assignment' && (typeof origin !== 'string' || origin === '');
        if (!externalAssignment) enqueueReceipt(db, {
          id: receiptId,
          kind: kind as ReceiptKind,
          conversationId: typeof origin === 'string' && origin !== '' ? origin : null,
          workIds: [outcome.row.id],
          createdAt: outcome.row.completed_at ?? outcome.row.created_at,
          now: change.now,
        });
      }
    }
    db.exec(`RELEASE ${savepoint}`);
    return outcome;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${savepoint}`);
      db.exec(`RELEASE ${savepoint}`);
    } catch {
      // 连接已经死了：往上抛的必须是第一个错。
    }
    throw error;
  }
}

/**
 * `pi-durable` 的提交记录 → H1 的 {@link ReceiptRecord}。
 */
export function toReceiptRecord(record: SubmissionRecord | undefined): ReceiptRecord | undefined {
  if (record === undefined) return undefined;
  if (record.type !== 'input' && record.type !== 'write') return undefined;
  return {
    type: record.type,
    status: record.status,
    ...(record.entry === undefined ? {} : { entry: record.entry }),
    ...('reason' in record && typeof record.reason === 'string' ? { reason: record.reason } : {}),
    ...(typeof record.id === 'number' ? { submissionId: record.id } : {}),
  };
}

export interface DeliveryLedgerWiring {
  readonly db: DatabaseSync;
  readonly receiptOf: (change: WorkStatusTransition, kind: string | undefined) => ReceiptPolicy | undefined;
}

export interface DeliveryLedger {
  readonly apply: (change: WorkStatusTransition) => WorkStatusOutcome;
}

export function createDeliveryLedger(wiring: DeliveryLedgerWiring): DeliveryLedger {
  return {
    apply: (change) =>
      applyWithReceipt(wiring.db, change, wiring.receiptOf(change, workItemKindOf(wiring.db, change.workId))),
  };
}
