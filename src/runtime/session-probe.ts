import type { Context } from '@earendil-works/chord/context';
import type { Conversation, Cursor, EntryId, EntryRecord, SettledSubmissionRecord } from '@earendil-works/pi-durable';
import { createLogger } from '../log.js';
import type { PluginServices } from './services.js';

const log = createLogger('session-probe');

/** Entry ids are global and monotonic, so a page window is an ID range. */
type EntryPage = { readonly items: readonly EntryRecord[]; readonly next?: Cursor };

/** `Conversation.entries()`: fork-aware raw history, including what a reset or compaction hid. */
export type ReadEntries = (
  query: { readonly minEntryId?: EntryId; readonly maxEntryId?: EntryId; readonly order?: 'ascending' | 'descending' },
  cursor: Cursor | undefined,
) => Promise<EntryPage>;

/** `Conversation.entries()` page size, and a cap so a session cannot page forever. */
export const ENTRY_PAGE = 100;
const MAX_PAGES = 20;

type WaitableSubmission = {
  wait: (ctx: Context) => Promise<SettledSubmissionRecord>;
  abort: (ctx: Context) => Promise<string>;
};

/**
 * Wait for a submission to settle up to `waitMs`, aborting it if the timer fires first.
 * Callers supply the already-computed wait window (`timeoutMs` for assignments, `startedAt`-relative for subagents).
 */
export async function waitSubmissionBounded(
  submission: WaitableSubmission,
  runtime: { setTimer: (fn: () => void, ms: number) => () => void },
  ctx: Context,
  waitMs: number,
): Promise<{ timedOut: boolean; settled?: SettledSubmissionRecord }> {
  let settled: SettledSubmissionRecord | undefined;
  const timedOut = await new Promise<boolean>((resolve) => {
    const disarm = runtime.setTimer(() => resolve(true), waitMs);
    submission
      .wait(ctx)
      .then((record) => {
        settled = record;
        disarm();
        resolve(false);
      })
      .catch(() => {
        disarm();
        resolve(false);
      });
  });
  if (!timedOut) return { timedOut: false, settled };
  const outcome = await submission.abort(ctx);
  if (outcome === 'settled') {
    settled = await submission.wait(ctx);
    return { timedOut: false, settled };
  }
  return { timedOut: true, settled };
}

/**
 * 等工单这一提交结算；传了 `startedAt` 就按墙钟剩余算（下限 1ms），没传则等整窗。
 */
export async function waitBoundedOfWorkOrder(
  submission: WaitableSubmission,
  runtime: { setTimer: (fn: () => void, ms: number) => () => void; now?: () => number },
  ctx: Context,
  timeoutMs: number,
  startedAt?: number,
  /**
   * 算剩余墙钟用的时钟：必须与写 `startedAt` 的是同一个（`app.work` 传 `deps.now`）。
   * 不传才退到 `runtime.now()` / `Date.now()`。
   */
  now?: () => number,
): Promise<{ timedOut: boolean; settled?: SettledSubmissionRecord }> {
  const nowMs = now
    ? now()
    : typeof runtime.now === 'function'
      ? runtime.now()
      : Date.now();
  const remaining =
    typeof startedAt === 'number' && Number.isFinite(startedAt)
      ? Math.max(1, timeoutMs - (nowMs - startedAt))
      : timeoutMs;
  return waitSubmissionBounded(submission, runtime, ctx, remaining);
}

/** Default work-order alias kept for callers/tests importing `waitBounded` from `session-probe.js`. */
export const waitBounded = waitBoundedOfWorkOrder;

/**
 * 等分身这一提交结算，墙钟从 `startedAt` 算（下限 1ms）。
 */
export async function waitBoundedOfSubagent(
  submission: WaitableSubmission,
  runtime: { setTimer: (fn: () => void, ms: number) => () => void; now?: () => number },
  ctx: Context,
  startedAt: number,
  timeoutMs: number,
  /** 与写 `startedAt` 同一个时钟（`app.work` 传 `deps.now`）；不传才退到 `runtime.now()` / `Date.now()`。 */
  now?: () => number,
): Promise<{ timedOut: boolean; settled?: SettledSubmissionRecord }> {
  const nowMs = now ? now() : (runtime.now?.() ?? Date.now());
  const remaining = Math.max(1, timeoutMs - (nowMs - startedAt));
  return waitSubmissionBounded(submission, runtime, ctx, remaining);
}

/**
 * Whether a conversation still has a live run or queued steer/followUp (D131).
 * A missing probe or lookup error is treated as idle so draining cannot wedge indefinitely.
 */
export async function sessionBusy(
  services: Pick<PluginServices, 'conversationBusy'>,
  conversationId: string,
): Promise<boolean> {
  if (!services.conversationBusy) return false;
  try {
    return await services.conversationBusy(conversationId);
  } catch (error) {
    log.warn(`reading whether ${conversationId} is busy failed`, error);
    return false;
  }
}

/** Read the last non-empty assistant text from a conversation by ID. */
export async function readSessionAnswer(
  services: Pick<PluginServices, 'conversationById'>,
  conversationId: string,
  ctx: Context,
): Promise<string> {
  const conversation = await services.conversationById(conversationId);
  if (!conversation) return '';
  return sessionAnswer((query, cursor) => conversation.entries(query, ENTRY_PAGE, cursor, ctx));
}

/**
 * Read the last provider error recorded in a conversation by ID.
 * A failed lookup returns `''` so a missing nicety never turns a named failure back into a fault.
 */
export async function readSessionProviderError(
  conversationById: ((conversationId: string) => Promise<Conversation | undefined>) | undefined,
  conversationId: string,
  ctx: Context,
): Promise<string> {
  if (!conversationById) return '';
  try {
    const conversation = await conversationById(conversationId);
    if (!conversation) return '';
    return await sessionProviderError((query, cursor) => conversation.entries(query, ENTRY_PAGE, cursor, ctx));
  } catch (error) {
    log.warn(`reading the provider error of ${conversationId} failed`, error);
    return '';
  }
}

/**
 * The last assistant text in a session.
 *
 * A work-order or subagent session contains only that item, so the last assistant text is the delivery — including
 * text written after a `message_task` steer. `read` is `undefined` when the session cannot be resolved.
 */
export async function sessionAnswer(read: ReadEntries | undefined): Promise<string> {
  if (!read) return '';
  let cursor: Cursor | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const chunk = await read({ order: 'descending' }, cursor);
    for (const record of chunk.items) {
      const text = lastAssistantText(record.model ?? []);
      if (text.trim()) return text;
    }
    cursor = chunk.next;
    if (!cursor) break;
  }
  return '';
}

/**
 * The last provider error recorded in a session: the newest assistant message with `stopReason: 'error'`.
 *
 * `model_error` already carries the text in `settled.detail`; this covers the case where the run settled for another
 * reason but the session still holds the provider's words (a restart after a 429, say).
 */
export async function sessionProviderError(read: ReadEntries | undefined): Promise<string> {
  if (!read) return '';
  let cursor: Cursor | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const chunk = await read({ order: 'descending' }, cursor);
    for (const record of chunk.items) {
      const messages = (record.model ?? []) as readonly { role?: string; stopReason?: string; errorMessage?: string }[];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (message.role !== 'assistant' || message.stopReason !== 'error') continue;
        if (typeof message.errorMessage === 'string' && message.errorMessage.trim()) {
          return message.errorMessage.trim();
        }
      }
    }
    cursor = chunk.next;
    if (!cursor) break;
  }
  return '';
}

/**
 * Read the first non-empty trimmed assistant text from a single-turn worker session (routine run or watch check):
 * check the settlement's `answerId` entry first, then fall back to scanning ascending from the start.
 */
export async function readFirstAssistantAnswer(
  readExact: (entryId: EntryId) => Promise<readonly EntryRecord[]>,
  readAscending: (limit: number) => Promise<readonly EntryRecord[]>,
  answerId: EntryId | undefined,
  limit = 200,
): Promise<string> {
  if (answerId !== undefined) {
    const exact = await readExact(answerId);
    const exactText = lastAssistantText(exact[0]?.model ?? []);
    if (exactText.trim()) return exactText.trim();
  }
  const all = await readAscending(limit);
  for (const record of all) {
    const candidate = lastAssistantText(record.model ?? []);
    if (candidate.trim()) return candidate.trim();
  }
  return '';
}

/**
 * The answer this submission got, read from raw history.
 *
 * Kept for callers that still have a single submission's answer entry. A work-order session uses
 * `sessionAnswer` instead: a later steer lives in a different submission, and the delivery is the last
 * assistant text in the session.
 */
export async function answerFrom(
  settled: SettledSubmissionRecord,
  taskId: string,
  read: ReadEntries | undefined,
): Promise<string> {
  if (settled.status !== 'done' || !read) return '';

  if (settled.answer !== undefined) {
    const exact = await read({ minEntryId: settled.answer, maxEntryId: settled.answer }, undefined);
    const exactText = lastAssistantText(exact.items[0]?.model ?? []);
    if (exactText.trim()) return exactText;
  }

  let cursor: Cursor | undefined;
  let ownTaskId: EntryRecord['byTaskId'] | undefined;
  let answer = '';
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const chunk = await read({ minEntryId: settled.entry, order: 'ascending' }, cursor);
    for (const record of chunk.items) {
      const data = record.kind === 'app.bot-message'
        ? (record.data as { taskId?: string; direction?: string } | undefined)
        : undefined;
      if (data?.direction === 'request' && data.taskId === taskId) ownTaskId ??= record.byTaskId;
      if (endsInterval(record, taskId, ownTaskId)) return answer;
      const text = lastAssistantText(record.model ?? []);
      if (text.trim()) answer = text;
    }
    cursor = chunk.next;
    if (!cursor) break;
  }
  return answer;
}

/** Whether this entry belongs to someone else's turn, which ends the interval we may read from. */
function endsInterval(record: EntryRecord, taskId: string, ownTaskId: EntryRecord['byTaskId'] | undefined): boolean {
  if (record.kind === 'app.chat') return true;
  if (record.kind !== 'app.bot-message') return false;
  const data = record.data as { taskId?: string; direction?: string } | undefined;
  if (data?.direction !== 'request') return false;
  if (data.taskId !== undefined) return data.taskId !== taskId;
  return ownTaskId !== undefined && record.byTaskId !== undefined && record.byTaskId !== ownTaskId;
}

/** The last assistant text in a context, which is the worker's answer. */
export function lastAssistantText(messages: readonly { role: string; content?: unknown }[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== 'assistant') continue;
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const text = content
        .filter((part): part is { type: string; text: string } => typeof part === 'object' && part !== null && 'text' in part)
        .map((part) => part.text)
        .join('');
      if (text.trim()) return text;
    }
  }
  return '';
}
