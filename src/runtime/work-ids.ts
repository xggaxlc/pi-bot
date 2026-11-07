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
/**
 * Prefix of a direction change (D55). The suffix is the spec version, never a reused slot: the base returns the
 * submission it already has for a known request id, so a repeated number would hand back a dead record instead of
 * admitting the new text.
 */
export const CHANGE_PREFIX = 'change:';

/** `assign:<boardTaskId>` — the hand-off submission of a task. */
export const assignRequestId = (taskId: string): string => `${ASSIGN_PREFIX}${taskId}`;
/** `report:<boardTaskId>` — the result reply into the delegator's conversation. */
export const reportRequestId = (taskId: string): string => `${REPORT_PREFIX}${taskId}`;
/** `report-copy:<boardTaskId>` — the symmetric copy of the reply into the executor's dm. */
export const reportCopyRequestId = (taskId: string): string => `${REPORT_COPY_PREFIX}${taskId}`;
/** `worker:<boardTaskId>` — the spec handed to a task's background worker. Both ends look it up by this id. */
export const workerSpecRequestId = (taskId: string): string => `${WORKER_SPEC_PREFIX}${taskId}`;
/** `change:<boardTaskId>:<version>` — one direction change; the version is the task's `specVersion`. */
export const changeRequestId = (taskId: string, version: number): string => `${CHANGE_PREFIX}${taskId}:${version}`;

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
