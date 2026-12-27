import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../../util/db.js';
import { reportRequestId, scheduledReportRequestId, subagentReportRequestId } from '../receipt-ids.js';
import { withSavepoint } from './internal.js';
import type { EnqueueReceiptInput } from './types.js';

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
