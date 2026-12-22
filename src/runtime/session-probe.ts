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

/** 订阅会话活动：调用 `onActivity`，返回取消订阅函数。 */
export type ActivitySubscription = (onActivity: () => void) => () => void;

/**
 * Wait for a submission to settle with an **idle** timeout: any activity signal pushes the deadline
 * forward, and the wait only times out after `idleTimeoutMs` with no activity at all.
 *
 * Without `subscribeActivity` it degrades to a plain wait for `idleTimeoutMs` (same as
 * `waitSubmissionBounded`). On timeout the submission is aborted exactly as before; if it settled
 * meanwhile the settlement is returned instead. `ctx.abortSignal` ends the wait (and drops the
 * activity subscription) immediately without aborting the submission — the caller handles the
 * cancelled path.
 */
export async function waitSubmissionIdleBounded(
  submission: WaitableSubmission,
  runtime: { setTimer: (fn: () => void, ms: number) => () => void },
  ctx: Context,
  idleTimeoutMs: number,
  options: { readonly now: () => number; readonly subscribeActivity?: ActivitySubscription },
): Promise<{ timedOut: boolean; settled?: SettledSubmissionRecord }> {
  const { now, subscribeActivity } = options;
  const signal = ctx.abortSignal;
  if (signal?.aborted) return { timedOut: false };

  let settled: SettledSubmissionRecord | undefined;
  let lastActivityAt = now();
  let disarmTimer: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let finished = false;

  const outcome = await new Promise<{ timedOut: boolean; settled?: SettledSubmissionRecord }>((resolve) => {
    const cleanup = () => {
      if (disarmTimer) {
        const disarm = disarmTimer;
        disarmTimer = undefined;
        disarm();
      }
      if (unsubscribe) {
        const off = unsubscribe;
        unsubscribe = undefined;
        off();
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (timedOut: boolean) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve({ timedOut, settled });
    };
    const onAbort = () => finish(false);
    const arm = () => {
      if (finished) return;
      const remaining = idleTimeoutMs - Math.max(0, now() - lastActivityAt);
      if (remaining <= 0) {
        finish(true);
        return;
      }
      disarmTimer = runtime.setTimer(() => {
        disarmTimer = undefined;
        // 到点复查：期间有活动就按新的 lastActivityAt 重新武装，连续无活动满窗才判超时。
        arm();
      }, remaining);
    };

    if (subscribeActivity) {
      try {
        unsubscribe = subscribeActivity(() => {
          lastActivityAt = now();
        });
      } catch (error) {
        log.warn('subscribing swarm turn activity failed', error);
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      finish(false);
      return;
    }
    arm();
    submission
      .wait(ctx)
      .then((record) => {
        settled = record;
        finish(false);
      })
      .catch(() => finish(false));
  });

  if (!outcome.timedOut) return outcome;
  const abortOutcome = await submission.abort(ctx);
  if (abortOutcome === 'settled') {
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

/**
 * Read the last non-empty assistant text from a conversation by ID.
 *
 * `after` 是本轮的下界（见 {@link sessionAnswer} 与 {@link readSessionTailEntryId}）。
 */
export async function readSessionAnswer(
  services: Pick<PluginServices, 'conversationById'>,
  conversationId: string,
  ctx: Context,
  after?: EntryId,
): Promise<string> {
  const conversation = await services.conversationById(conversationId);
  if (!conversation) return '';
  return sessionAnswer((query, cursor) => conversation.entries(query, ENTRY_PAGE, cursor, ctx), after);
}

/**
 * Read the last provider error recorded in a conversation by ID.
 * A failed lookup returns `''` so a missing nicety never turns a named failure back into a fault.
 *
 * `after` 是本轮的下界（见 {@link sessionProviderError} 与 {@link readSessionTailEntryId}）。
 */
export async function readSessionProviderError(
  conversationById: ((conversationId: string) => Promise<Conversation | undefined>) | undefined,
  conversationId: string,
  ctx: Context,
  after?: EntryId,
): Promise<string> {
  if (!conversationById) return '';
  try {
    const conversation = await conversationById(conversationId);
    if (!conversation) return '';
    return await sessionProviderError((query, cursor) => conversation.entries(query, ENTRY_PAGE, cursor, ctx), after);
  } catch (error) {
    log.warn(`reading the provider error of ${conversationId} failed`, error);
    return '';
  }
}

/**
 * 本轮提交之前会话的最后一条 entry（读不到 / 空会话 = `undefined`）。
 *
 * 用来给「只属于本轮」的会话读划下界（{@link readSessionProviderError} 的 `after`）：entry id 单调递增，
 * 所以比它旧的条目全是上一轮。为什么不能只靠消息判边界：续跑轮用的是 `type:'continue'`，**不写 user
 * 消息**，光看消息分不出第 0 轮和第 1 轮（D263）。
 */
export async function readSessionTailEntryId(
  conversationById: ((conversationId: string) => Promise<Conversation | undefined>) | undefined,
  conversationId: string,
  ctx: Context,
): Promise<EntryId | undefined> {
  if (!conversationById) return undefined;
  try {
    const conversation = await conversationById(conversationId);
    if (!conversation) return undefined;
    const page = await conversation.entries({ order: 'descending' }, 1, undefined, ctx);
    return page.items[0]?.id;
  } catch (error) {
    log.warn(`reading the tail entry of ${conversationId} failed`, error);
    return undefined;
  }
}

/**
 * The last assistant text in a session.
 *
 * A work-order or subagent session contains only that item, so the last assistant text is the delivery — including
 * text written after a `message_task` steer. `read` is `undefined` when the session cannot be resolved.
 */
export async function sessionAnswer(read: ReadEntries | undefined, after?: EntryId): Promise<string> {
  if (!read) return '';
  let cursor: Cursor | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const chunk = await read({ order: 'descending' }, cursor);
    for (const record of chunk.items) {
      // 倒序：这条已经比本轮下界旧了，后面的只会更旧（与 sessionProviderError 同一边界口径）。
      if (after !== undefined && record.id <= after) return '';
      if (isAbortedOrCancelledEntry(record)) return '';
      const text = entryAssistantText(record);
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
 *
 * **只认本轮**（PR #543 评审 P1-2）：D263 之后 `provider_error` 能被续跑，而第 0 轮的 `stopReason:'error'` 助手
 * 消息会永久留在会话里。不设边界的话，第 1 轮因其它原因结算时会把它翻出来、把这一轮误判成 `provider_error`，
 * 还把上一条 429 原文展示给用户。两条边界（先到哪条算哪条）：
 *
 * 1. `after`：本轮提交前会话的最后一条 entry（{@link readSessionTailEntryId}）。entry id 单调，比它旧的一律
 *    不看——`type:'continue'` 不写 user 消息，只能这么划（这是主判据）；
 * 2. 倒序遇到第一条 `stopReason` 不是 `error` 的助手消息就停：它比任何更旧的回错都新，说明它之后的轮次已经
 *    往前跑了（`after` 读不到时的第二道闸，比如会话刚被创建 / 读失败）。
 */
export async function sessionProviderError(read: ReadEntries | undefined, after?: EntryId): Promise<string> {
  if (!read) return '';
  let cursor: Cursor | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const chunk = await read({ order: 'descending' }, cursor);
    for (const record of chunk.items) {
      // 倒序：这条已经比本轮下界旧了，后面的只会更旧。
      if (after !== undefined && record.id <= after) return '';
      if (record.kind === 'app.acp-reply') {
        const data = (record.data ?? {}) as { error?: unknown };
        if (typeof data.error === 'string' && data.error.trim()) {
          return data.error.trim();
        }
        return '';
      }
      const messages = (record.model ?? []) as readonly { role?: string; stopReason?: string; errorMessage?: string }[];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (message.role !== 'assistant') continue;
        if (message.stopReason !== 'error') return '';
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
    const exactRecord = exact[0];
    if (exactRecord) {
      if (isAbortedOrCancelledEntry(exactRecord)) return '';
      const exactText = entryAssistantText(exactRecord);
      if (exactText.trim()) return exactText.trim();
    }
  }
  const all = await readAscending(limit);
  for (const record of all) {
    const candidate = entryAssistantText(record);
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

/** 该条目的最新助手结果是否已被中止 / 取消（遇到时直接返回空，不再向更旧条目回落）。 */
function isAbortedOrCancelledEntry(record: EntryRecord): boolean {
  if (record.kind === 'app.acp-reply') {
    const data = (record.data ?? {}) as { stopReason?: unknown };
    return data.stopReason === 'cancelled';
  }
  const messages = (record.model ?? []) as readonly { role?: string; stopReason?: unknown }[];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== 'assistant') continue;
    return message.stopReason === 'aborted';
  }
  return false;
}

/** 从一条 entry 读取助手正文，兼容原生 `pi.assistant` 与 `app.acp-reply`。 */
export function entryAssistantText(record: EntryRecord): string {
  if (record.kind === 'app.acp-reply') {
    const data = (record.data ?? {}) as { text?: unknown; error?: unknown; stopReason?: unknown };
    if (typeof data.error === 'string' && data.error.trim()) return '';
    if (data.stopReason === 'cancelled') return '';
    return typeof data.text === 'string' ? data.text : '';
  }
  return lastAssistantText(record.model ?? []);
}

/** The last assistant text in a context, which is the worker's answer. */
export function lastAssistantText(
  messages: readonly { role: string; content?: unknown; stopReason?: unknown }[],
): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== 'assistant') continue;
    if (message.stopReason === 'aborted') return '';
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
