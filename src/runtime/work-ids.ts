/**
 * The request ids that tie a board row to its place in a conversation, in one place.
 *
 * These strings are **idempotency keys in the base**: a second submit with the same id returns the first
 * submission (a dead one included), so the prefixes are load-bearing and must never drift (D42 measured it).
 * Nothing else in `src/` may build them: `assign:`/`report:`/`report-copy:` appear only here.
 */

/** Prefix of the hand-off that carries a task's spec into the executor's dm. */
export const ASSIGN_PREFIX = 'assign:';
/** Prefix of the reply that carries a task's result back into the delegator's conversation. */
export const REPORT_PREFIX = 'report:';
/** Prefix of the same reply delivered to the executor's own dm (a symmetric copy, D-reply). */
export const REPORT_COPY_PREFIX = 'report-copy:';
/** Prefix of the spec that moves a task's remaining work into its own background worker (D54). */
export const WORKER_SPEC_PREFIX = 'worker:';
/** Prefix of the spec submitted to a self-run task's background worker. */
export const SELF_EXEC_PREFIX = 'self-exec:';
/** Prefix of the report submitted back to the DM when a self-run task finishes. */
export const SELF_REPORT_PREFIX = 'self-report:';
/**
 * Prefix of a direction change (D55). The suffix is an opaque token, never reused: the base returns the submission it
 * already has for a known request id, so a repeated token would hand back a dead record instead of admitting the text.
 */
export const CHANGE_PREFIX = 'change:';
/**
 * Prefix of the wake-up that tells the executor a background round ended (D57). One per round: the suffix is the
 * round's own submission id, so a replay of the same round cannot wake the executor twice, and two rounds never share
 * a request id.
 */
export const WORKER_DONE_PREFIX = 'workerdone:';
/**
 * Prefix of a message the executor sends into its own worker (D60). The suffix is an opaque token: it exists so the
 * *next* instruction can find this one and withdraw it while it is still queued (same fold as `change:`, D55).
 */
export const WORKER_MESSAGE_PREFIX = 'wmsg:';

/** `assign:<boardTaskId>` — the hand-off submission of a task. */
export const assignRequestId = (taskId: string): string => `${ASSIGN_PREFIX}${taskId}`;
/**
 * Prefix of the hand-off that resumes a work order stopped at its tool-round cap (D146). The suffix is the resume
 * round, so a second round cannot be answered with the first round's submission (D42).
 */
export const TASK_CONTINUE_PREFIX = 'task-continue:';
/**
 * `report:<boardTaskId>` — the result reply into the delegator's conversation.
 *
 * From resume round 1 on the round joins the id (D146): the first round's key is already in the ledger, so a second
 * round that reused it would be deduplicated and the delegator would never see the second receipt.
 */
export const reportRequestId = (taskId: string, round = 0): string =>
  round > 0 ? `${REPORT_PREFIX}${taskId}:${round}` : `${REPORT_PREFIX}${taskId}`;
/** `report-copy:<boardTaskId>` — the symmetric copy of the reply into the executor's dm. */
export const reportCopyRequestId = (taskId: string, round = 0): string =>
  round > 0 ? `${REPORT_COPY_PREFIX}${taskId}:${round}` : `${REPORT_COPY_PREFIX}${taskId}`;
/**
 * Prefix of the display-only note that tells the delegator a work order was cancelled (C1-h, ledger §3.1).
 *
 * The note keeps today's shape (`type:'write'` + `app.note`, no model turn), but today it carries **no** request id:
 * a replay writes a second note. This id is what makes that replay idempotent (D42).
 */
export const REPORT_CANCEL_PREFIX = 'report-cancel:';
/** `report-cancel:<boardTaskId>` — the cancel note into the delegator's conversation. */
export const reportCancelRequestId = (taskId: string): string => `${REPORT_CANCEL_PREFIX}${taskId}`;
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
 * Prefix of the display-only note written when a receipt is given up (ledger §3.2 `exhausted`): the original id is
 * dead, the one `:re` retry is dead too (or 15 minutes passed with no entry). Written once, never retried.
 */
export const REPORT_EXHAUSTED_PREFIX = 'report-exhausted:';
/** `report-exhausted:<workId>` — the display-only "we stopped trying" note. */
export const reportExhaustedRequestId = (workId: string): string => `${REPORT_EXHAUSTED_PREFIX}${workId}`;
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
/** Whether this id is already the `:re` attempt (`attempt_seq === 1`). */
export function isReceiptRetryRequest(requestId: string): boolean {
  return requestId.endsWith(RECEIPT_RETRY_SUFFIX);
}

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

/** Whether `requestId` belongs to a receipt managed by `ReceiptOutbox` (excluding `report-copy:` / `report-cancel:` / `report-exhausted:`). */
export function isManagedReceiptRequestId(requestId: string | undefined): boolean {
  if (requestId === undefined) return false;
  return (
    requestId.startsWith(REPORT_PREFIX) ||
    requestId.startsWith(SUBAGENT_REPORT_PREFIX) ||
    requestId.startsWith(REPORT_BATCH_PREFIX) ||
    requestId.startsWith(SCHED_REPORT_PREFIX)
  );
}
/**
 * `task-continue:<boardTaskId>:<round>` — the `type:'continue'` submission that resumes a task stopped at its
 * tool-round cap (D146). Round 0 is the first resume, i.e. `resume_round` after the claim increments it.
 *
 * Deliberately **not** in `isHandoffRequest()`: a continue is not a spec hand-off, so an interrupt must not put it
 * back and `WorkService.markInterrupted` must not close the row over it.
 */
export const taskContinueRequestId = (taskId: string, round: number): string =>
  `${TASK_CONTINUE_PREFIX}${taskId}:${round}`;
/**
 * Prefix of the single automatic continuation sent when a task ends with neither text nor tool calls.
 * Deliberately not under `assign:` so interrupts never replay it as a task hand-off.
 */
export const TASK_EMPTY_CONTINUE_PREFIX = 'task-empty-continue:';
export const taskEmptyContinueRequestId = (taskId: string, round: number): string =>
  `${TASK_EMPTY_CONTINUE_PREFIX}${taskId}:${round}`;
/**
 * How many times one task may move its work into the background (D54). It is also the number of round spec ids that
 * can exist per (task, worker conversation), which is what makes an audit of a task's rounds bounded (D112).
 */
export const MAX_BACKGROUND_ROUNDS = 5;
/** `worker:<boardTaskId>:` — every round of one task, the prefix an audit tells its own rounds apart by (D112). */
export const workerSpecPrefix = (taskId: string): string => `${WORKER_SPEC_PREFIX}${taskId}:`;
/**
 * `worker:<boardTaskId>:<round>` — the spec handed to a task's background worker for one round.
 *
 * The round is part of the id because a request id is an idempotency key: a second round that reused it would be
 * answered with the first round's submission and never admitted (D42). Round 1 is the first `continue_in_background`.
 */
export const workerSpecRequestId = (taskId: string, round: number): string =>
  `${workerSpecPrefix(taskId)}${round}`;
/** `self-exec:<boardTaskId>` — the spec submitted to a self-run task's background worker. */
export const selfExecRequestId = (taskId: string): string => `${SELF_EXEC_PREFIX}${taskId}`;
/** `self-report:<boardTaskId>` — the result report delivered back to the DM for a self-run task. */
export const selfReportRequestId = (taskId: string): string => `${SELF_REPORT_PREFIX}${taskId}`;
/** `change:<boardTaskId>:<token>` — one direction change. The token is opaque and never shown to a model. */
export const changeRequestId = (taskId: string, token: string): string => `${CHANGE_PREFIX}${taskId}:${token}`;
/** `wmsg:<boardTaskId>:<token>` — one instruction to the task's own worker. The token is opaque and never shown. */
export const workerMessageRequestId = (taskId: string, token: string): string =>
  `${WORKER_MESSAGE_PREFIX}${taskId}:${token}`;
/** `workerdone:<workerConversationId>:<round>` — the wake-up for one finished background round (D57). */
export const workerDoneRequestId = (workerConversationId: string, round: string): string =>
  `${WORKER_DONE_PREFIX}${workerConversationId}:${round}`;

/**
 * Prefix of a scheduled run's report card — a display-only `write` into the owning bot's dm (S-a / D151).
 *
 * Not in the merge bucket (§2.3): a routine run delivers straight to its owner, one card per run. The id is
 * deterministic so a replay (restart, sweep retry) hands back the first submission instead of a second card (D42).
 */
export const SCHED_REPORT_PREFIX = 'sched-report:';
/** `sched-report:<runId>` — one run's card in the owning bot's dm. */
export const scheduledReportRequestId = (runId: string): string => `${SCHED_REPORT_PREFIX}${runId}`;
/**
 * Prefix of the wake-up `input` that tells the owning bot a scheduled run finished (S-a). One per run, same id on
 * every retry: a second wake-up would start a second model turn over the same card.
 */
export const SCHED_NOTIFY_PREFIX = 'sched-notify:';
/** `sched-notify:<runId>` — one run's wake-up in the owning bot's dm. */
export const scheduledWakeRequestId = (runId: string): string => `${SCHED_NOTIFY_PREFIX}${runId}`;

/** Prefix of the spec submitted into a private subagent session (D131). */
export const SUBAGENT_SPEC_PREFIX = 'subagent:';
/** Prefix of the follow-up that carries a subagent's result back to its parent. */
export const SUBAGENT_REPORT_PREFIX = 'subagent-report:';
/** `subagent:<runId>` — the spec of one private subagent. */
export const subagentSpecRequestId = (runId: string): string => `${SUBAGENT_SPEC_PREFIX}${runId}`;
/** `subagent-report:<runId>` — the result follow-up into the parent conversation. */
export const subagentReportRequestId = (runId: string): string => `${SUBAGENT_REPORT_PREFIX}${runId}`;

/**
 * Prefix of an interjection into a live subagent session (D149). The suffix is an opaque token, never reused: the
 * base returns the submission it already has for a known request id, so reusing one would hand back a dead record
 * instead of admitting the text (D42).
 *
 * Deliberately **not** in `isHandoffRequest()`: an interjection is not a spec hand-off, so an interrupt must not put
 * it back.
 */
export const SUBAGENT_STEER_PREFIX = 'subagent-steer:';
/** `subagent-steer:<runId>:<token>` — one interjection into a live subagent session. */
export const subagentSteerRequestId = (runId: string, token: string): string =>
  `${SUBAGENT_STEER_PREFIX}${runId}:${token}`;
/**
 * Prefix of the single automatic continuation sent when a subagent ends with neither text nor tool calls.
 * Deliberately not under `assign:` so interrupts never replay it as a task hand-off.
 */
export const SUBAGENT_EMPTY_CONTINUE_PREFIX = 'subagent-empty-continue:';
export const subagentEmptyContinueRequestId = (runId: string): string =>
  `${SUBAGENT_EMPTY_CONTINUE_PREFIX}${runId}`;

/** `followup:<followUpId>` — deterministic wake input for a one-shot session follow-up timer. */
export const FOLLOWUP_WAKE_PREFIX = 'followup:';
export const followUpWakeRequestId = (followUpId: string): string => `${FOLLOWUP_WAKE_PREFIX}${followUpId}`;

/** `webhook-batch:<batchId>` — deterministic wake input for one drained webhook inbox batch. */
export const WEBHOOK_BATCH_PREFIX = 'webhook-batch:';
export const webhookBatchRequestId = (batchId: string): string => `${WEBHOOK_BATCH_PREFIX}${batchId}`;

/** `bg-job-done:<jobId>` — deterministic wake input for a finished managed background shell job. */
export const BG_JOB_DONE_PREFIX = 'bg-job-done:';
export const bgJobDoneRequestId = (jobId: string): string => `${BG_JOB_DONE_PREFIX}${jobId}`;

/**
 * A task hand-off is the only queued input an interrupt must **not** put back: the work itself is closed by
 * `WorkService.markInterrupted`, so replaying it would run the target bot with nobody collecting the result.
 *
 * The discriminator is the request id, not the entry kind: `app.bot-message` is also how a task's reply, a
 * `message_task` instruction and a `send_message` arrive, and those must still be delivered (D42).
 */
export function isHandoffRequest(requestId: string | undefined): boolean {
  return requestId !== undefined && requestId.startsWith(ASSIGN_PREFIX);
}
