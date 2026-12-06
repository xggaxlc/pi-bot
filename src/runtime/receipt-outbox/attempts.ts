import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../../util/db.js';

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
      ? cachedPrepare(
          db,
          `UPDATE receipts
                SET active_submission_id = ?, updated_at = ?
              WHERE id = ? AND status = 'pending' AND attempt_seq = ?`,
        ).run(submissionId, now, receiptId, attemptSeq)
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
