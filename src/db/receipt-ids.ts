/**
 * 回执（receipt outbox）相关 request id 构造器与字面前缀。
 *
 * 从 `src/runtime/work-ids.ts` 移来：这些字符串是底座里的**幂等键**（同 id 第二次提交拿回第一次提交，死的也算），
 * 前缀是承重的、永不漂移（D42）；`src/db/receipt-outbox/` 存储层直接依赖本文件，不得反向依赖 `src/runtime/`。
 * `src/runtime/work-ids.ts` 原样 re-export，既有导入面不变。
 */

/** Prefix of the reply that carries a task's result back into the delegator's conversation. */
export const REPORT_PREFIX = 'report:';
/**
 * `report:<boardTaskId>` — the result reply into the delegator's conversation.
 *
 * From resume round 1 on the round joins the id (D146): the first round's key is already in the ledger, so a second
 * round that reused it would be deduplicated and the delegator would never see the second receipt.
 */
export const reportRequestId = (taskId: string, round = 0): string =>
  round > 0 ? `${REPORT_PREFIX}${taskId}:${round}` : `${REPORT_PREFIX}${taskId}`;
/**
 * Prefix of the merged receipt that carries several finished work orders of one window in one input (ledger §3.3).
 *
 * The suffix is the bucket's `originConversationId` and `openedAt` — never a random token: a process that dies
 * between `submit()` and the ledger write replays the **same** id, so the base hands back the first submission
 * instead of admitting the batch twice (D42).
 */
export const REPORT_BATCH_PREFIX = 'report-batch:';
/** `report-batch:<originConversationId>:<openedAt>` — one merged receipt, one window. */
export const reportBatchRequestId = (originConversationId: string, openedAt: number): string =>
  `${REPORT_BATCH_PREFIX}${originConversationId}:${openedAt}`;
/**
 * Prefix of a scheduled run's report card — a display-only `write` into the owning bot's dm (S-a / D151).
 *
 * Not in the merge bucket (§2.3): a routine run delivers straight to its owner, one card per run. The id is
 * deterministic so a replay (restart, sweep retry) hands back the first submission instead of a second card (D42).
 */
export const SCHED_REPORT_PREFIX = 'sched-report:';
/** `sched-report:<runId>` — one run's card in the owning bot's dm. */
export const scheduledReportRequestId = (runId: string): string => `${SCHED_REPORT_PREFIX}${runId}`;
/** Prefix of the follow-up that carries a subagent's result back to its parent. */
export const SUBAGENT_REPORT_PREFIX = 'subagent-report:';
/** `subagent-report:<runId>` — the result follow-up into the parent conversation. */
export const subagentReportRequestId = (runId: string): string => `${SUBAGENT_REPORT_PREFIX}${runId}`;

/**
 * The one retry suffix a receipt's first retry takes (ledger §3.1).
 *
 * A dead request id stays dead: the base answers it with the first submission, a withdrawn one included, so the
 * next attempt needs a **new** key (D42). Attempt 0 uses the logical receipt id itself, attempt 1 uses `:re`, and
 * attempts >= 2 use `:a<k>` (monotonically increasing, never colliding with `:<round>` or `:<openedAt>`).
 */
export const RECEIPT_RETRY_SUFFIX = ':re';
/** `report:<…>:re` / `report-cancel:<id>:re` / `report-batch:<…>:re` — attempt 1 of a dead receipt. */
export const receiptRetryRequestId = (requestId: string): string => `${requestId}${RECEIPT_RETRY_SUFFIX}`;

const ATTEMPT_SUFFIX_RE = /:a([2-9]\d*|1\d+)$/;

/**
 * Derive the deterministic request id for a receipt's `attemptSeq`-th submission:
 * - `0` → `baseId` (original id)
 * - `1` → `${baseId}:re` (keeps `:re` for the first retry)
 * - `>= 2` → `${baseId}:a${attemptSeq}` (monotonic sequence for repeated stop/recovery or retries)
 */
export function receiptAttemptRequestId(baseId: string, attemptSeq: number): string {
  if (!Number.isInteger(attemptSeq) || attemptSeq <= 0) return baseId;
  if (attemptSeq === 1) return receiptRetryRequestId(baseId);
  return `${baseId}:a${attemptSeq}`;
}

/** Strip `:re` or `:a<k>` (`k >= 2`) from an attempt request id to recover the logical receipt id. */
export function receiptBaseIdOf(requestId: string): string {
  if (requestId.endsWith(RECEIPT_RETRY_SUFFIX)) {
    return requestId.slice(0, -RECEIPT_RETRY_SUFFIX.length);
  }
  const match = ATTEMPT_SUFFIX_RE.exec(requestId);
  return match ? requestId.slice(0, match.index) : requestId;
}
