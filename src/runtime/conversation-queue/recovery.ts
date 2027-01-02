/** 停止会话后，把 abort 撤掉、但仍要送达的排队项按原顺序放回（D118）。 */

import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation, SubmissionId } from '@earendil-works/pi-durable';
import type { UserContent } from '../../media/inbound-attachments.js';
import type { BoardTask } from '../../domain/types.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { isHandoffRequest } from '../work-ids.js';
import { ctx } from './shared.js';
import { isEmptyContent } from './types.js';
import type { QueuedInput } from './types.js';
import type { ConversationQueueState } from './internal.js';

export function isInterrupting(state: ConversationQueueState, conversationId: string): boolean {
    return (state.activeInterrupts.get(conversationId) ?? 0) > 0;
  }


export function isRecovering(state: ConversationQueueState, conversationId: string): boolean {
    return (state.activeRecoveries.get(conversationId) ?? 0) > 0;
  }


export async function runWithRecovery<T>(state: ConversationQueueState, conversationId: string, fn: () => Promise<T>): Promise<T> {
    bumpRecovery(state, conversationId, 1);
    try {
      return await fn();
    } finally {
      bumpRecovery(state, conversationId, -1);
    }
  }


export function bumpInterrupt(state: ConversationQueueState, conversationId: string, delta: 1 | -1): void {
    const next = (state.activeInterrupts.get(conversationId) ?? 0) + delta;
    if (next <= 0) state.activeInterrupts.delete(conversationId);
    else state.activeInterrupts.set(conversationId, next);
  }


export function bumpRecovery(state: ConversationQueueState, conversationId: string, delta: 1 | -1): void {
    const next = (state.activeRecoveries.get(conversationId) ?? 0) + delta;
    if (next <= 0) state.activeRecoveries.delete(conversationId);
    else state.activeRecoveries.set(conversationId, next);
  }

/** The queued inputs abort is about to drop, including image parts a text-only copy would lose. */
export async function snapshotQueuedInputs(state: ConversationQueueState, conversationId: string): Promise<QueuedInput[]> {
    const conversation = await state.deps.harness().conversation(conversationIdOf(conversationId), ctx);
    if (!conversation) return [];
    const watch = await conversation.watch(ctx);
    let items: Array<{ id?: number; mode?: string; content?: UserContent; entry?: { kind: string; data?: unknown } }>;
    try {
      const inbox = watch.value.docs['pi.inbox'] as { items?: typeof items } | undefined;
      items = inbox?.items ?? [];
    } finally {
      await watch.stop();
    }
    // The request id lives on the submission, not on the inbox item (an inbox item is `{ id, mode, content,
    // entry }`), so one inspection maps every queued item. Only the caller decides what it means.
    const inspection = await state.deps.harness().inspect(ctx);
    const requestIdOf = new Map(inspection.submissions.map((submission) => [String(submission.id), submission.requestId]));
    return items
      .filter((item) => item && item.content !== undefined && item.id !== undefined)
      .map((item) => ({
        id: String(item.id),
        mode: item.mode === 'steer' ? 'steer' as const : 'followUp' as const,
        content: item.content as UserContent,
        entry: item.entry,
        requestId: requestIdOf.get(String(item.id)),
      }));
  }

/**
 * Which of the snapshotted items the abort actually dropped: `unanswered` with reason `aborted`.
 *
 * Ground truth per item instead of a `live.running` guess, so nothing is replayed twice: an item still `queued`
 * was never withdrawn and must stay where it is.
 */
export async function withdrawnQueuedItems<T extends { id: string }>(state: ConversationQueueState, items: T[]): Promise<T[]> {
    const dropped: T[] = [];
    for (const item of items) {
      // `Harness.submission(id)` hands back an awaitable handle (`Tx` has no by-id read; it only has the
      // request-key lookup). A conversation's inbox is short, so one call per item is fine.
      const handle = await state.deps.harness().submission(Number(item.id) as SubmissionId, ctx);
      const record = await handle?.status(ctx);
      if (record?.type === 'input' && record.status === 'unanswered' && record.reason === 'aborted') dropped.push(item);
    }
    return dropped;
  }

/**
 * Stop the conversation and put back everything the abort dropped that still has to arrive (D118).
 *
 * `Conversation.abort()` withdraws **every** queued input, not just the running round, so an abort that only
 * calls it silently eats queued messages — a finished task's reply, a `message_task` instruction, a
 * `send_message`, the user's own text. Both abort entry points (`sendUserMessage` interrupt mode and the stop
 * button's `abortThread`) go through here, and each replays the result with `requeueWithdrawn`. A queued
 * hand-off is the one exception: it is closed by `markInterruptedHandoffs` (D42), never replayed as text.
 *
 * Nothing is dropped when the conversation is idle: a stop button pressed on an idle dm must not withdraw
 * whatever the queue happens to hold.
 *
 * @returns `withdrawn` in queue order, so the caller decides what goes back first (the interrupting text does).
 */
export async function abortWithQueueRecovery(
  state: ConversationQueueState,
  conversation: Conversation,
  conversationId: string,
  options: { queued?: QueuedInput[] } = {},
): Promise<{ interrupted: BoardTask[]; withdrawn: QueuedInput[] }> {
    const live = await state.deps.liveState(conversationId);
    // Snapshot whatever is queued; which items were actually dropped is read back after the abort, per item.
    const queued = options.queued ?? (await snapshotQueuedInputs(state, conversationId));
    // 撤回意图先落库（#512-1），**在 abort 之前**（仅当会话正在跑、确实将调 `abort()` 时）：`isConversationRecovering`
    // 只是进程内计数，Stop 撤掉排队提交之后、恢复意图（`recoverWithdrawn`）跑起来之前进程退出，重启的巡检就只看得到
    // 「一条死提交 + 早已超时」，于是判死并彻底退出扫描——回执就此永久丢失。提前写不会误重交：账本只把这一列当
    // **意图**，真值永远读底座。
    if (live.running) {
      for (const item of queued) {
        if (item.requestId !== undefined && item.requestId !== '') state.deps.markWithdrawnReceipt?.(item.requestId);
      }
    }
    // Which hand-offs are only *queued* has to be recorded before the abort: afterwards a withdrawn queued
    // hand-off and an aborted in-flight one both read `unanswered` / `aborted`.
    const pendingHandoffs = await state.deps.queuedHandoffs(conversationId);
    const stopping = live.running ? conversation.abort(ctx) : Promise.resolve(undefined);
    // Deferred approvals persist while idle too, so aborting releases any pending prompts for this conversation.
    state.deps.releaseApprovals(conversationId);
    const abortResult = await stopping;
    const interrupted = await state.deps.markInterruptedHandoffs(pendingHandoffs);
    let withdrawn: QueuedInput[];
    if (live.running && abortResult && Array.isArray(abortResult.withdrawn)) {
      const targetCid = conversationIdOf(conversationId);
      const queuedById = new Map(queued.map((item) => [String(item.id), item]));
      const ownWithdrawn = abortResult.withdrawn.filter(
        (item) => item && item.conversationId === targetCid && item.content !== undefined && item.id !== undefined,
      );
      withdrawn = [];
      for (const item of ownWithdrawn) {
        const id = String(item.id);
        const snap = queuedById.get(id);
        let requestId = snap?.requestId;
        if (!snap) {
          // Arrived between snapshotQueuedInputs() and conversation.abort(): resolve requestId and record intent.
          const handle = await state.deps.harness().submission(item.id, ctx);
          const record = await handle?.status(ctx);
          requestId = record?.requestId;
          if (requestId !== undefined && requestId !== '') state.deps.markWithdrawnReceipt?.(requestId);
        }
        withdrawn.push({
          id,
          mode: item.mode === 'steer' ? 'steer' : 'followUp',
          content: item.content as UserContent,
          entry: item.entry,
          requestId,
        });
      }
    } else {
      withdrawn = await withdrawnQueuedItems(state, queued);
    }
    // 没被真正撤掉的（这一瞬间已经跑起来 / 已经落地）：意图作废，一切照常。
    const withdrawnIds = new Set(withdrawn.map((item) => item.id));
    for (const item of queued) {
      if (item.requestId === undefined || item.requestId === '') continue;
      if (withdrawnIds.has(item.id)) continue;
      state.deps.clearWithdrawnReceipt?.(item.requestId);
    }
    return { interrupted, withdrawn };
  }

/**
 * Put withdrawn queued inputs back in the order given, keeping images, mode and the entry that carries their
 * author/text. Hand-offs are skipped by design: their board row already says "撤回，任务未执行" (D42).
 *
 * A queued **receipt copy** goes back under an id derived from the receipt (`receipt-copy:<workId>:<token>`, #502)
 * and that id is registered on the receipt's ledger row: the sweep can then tell "a copy is still queued, wait"
 * from "the receipt is dead, give up and clear the copies". The receipt's own id cannot be reused — see
 * {@link QueuedReceiptCopyPorts}.
 *
 * `progress` (停全部) counts how many user messages made it back and whether one of them failed halfway: the
 * withdrawn list only exists in memory, so the caller has to be told rather than left guessing (§4). Without it
 * the behaviour is unchanged — an error propagates, as it always did.
 */
export async function requeueWithdrawn(
  state: ConversationQueueState,
  conversation: Conversation,
  items: QueuedInput[],
  context: Context,
  progress?: { requeuedUserMessages: number; requeueFailed: boolean },
): Promise<void> {
    for (const item of items) {
      if (isHandoffRequest(item.requestId)) continue;
      // 审批恢复（`app.approval-resume`）在这里**无条件**丢掉，包括「用户已经批准、但这一轮还来不及消费」的那条。
      // `abortWithQueueRecovery` 先调 `releaseApprovals`（未决审批置 `denied`、`status='allowed' AND consumed_at
      // IS NULL` 的 grant 一并置已消费）再 `abort()`，所以重放它等于拿被吊销的授权去叫醒一个刚被停下的会话。
      // 取舍：用户按了停止就是要停，宁可下次遇到同样的调用重新弹一次审批，也不在停止之后悄悄补跑一条他自己
      // 叫停的工具调用；授权行本身没有遗留（`releaseApprovals` 已经把它们消费掉），所以这里不需要额外清理。
      if (item.entry?.kind === 'app.approval-resume') continue;
      if (isEmptyContent(item.content)) continue;
      await submitRequeued(state, conversation, item, item.mode, context);
      if (progress && (item.entry?.kind ?? 'app.chat') === 'app.chat') progress.requeuedUserMessages += 1;
    }
  }

/**
 * 把一条被撤掉的排队项放回队列。若该项是 Outbox 管理的回执提交，交由 `recoverWithdrawnReceipt` 原子推进并重交（D258）；
 * 否则按原 mode/content 放回队列。
 */
export async function submitRequeued(
  state: ConversationQueueState,
  conversation: Conversation,
  item: QueuedInput,
  whenBusy: 'steer' | 'followUp',
  context: Context,
): Promise<void> {
    if (item.requestId && state.deps.recoverWithdrawnReceipt) {
      const outcome = await state.deps.recoverWithdrawnReceipt(item.requestId);
      if (outcome === 'handled') return;
    }
    await conversation.submit(
      {
        type: 'input',
        content: item.content,
        whenBusy,
        entry: {
          kind: item.entry?.kind ?? 'app.chat',
          data: (item.entry?.data ?? { author: 'user' }) as JsonValue,
        },
      },
      context,
    );
  }

/** Queued `app.chat` inputs — the user's own messages. Hand-offs, replies and `message_task` are not counted. */
export async function queuedUserMessageCount(state: ConversationQueueState, conversationId: string): Promise<number> {
    const queued = await snapshotQueuedInputs(state, conversationId);
    return queued.filter((item) => (item.entry?.kind ?? 'app.chat') === 'app.chat').length;
  }

/**
 * Say in the conversation itself that an abort dropped queued hand-offs — visible where the user is looking,
 * and to the model on its next turn. An interrupt must never remove work silently.
 */
export async function noteInterruptedHandoffs(
  state: ConversationQueueState,
  conversation: Conversation,
  interrupted: BoardTask[],
  context: Context,
): Promise<void> {
    if (interrupted.length === 0) return;
    await conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'app.note',
          data: {
            text: `用户打断：${interrupted.length} 个排队中的派发已被撤回，任务未执行（需要的话请重新派发）：${interrupted
              .map((task) => `#${task.id}「${task.title}」`)
              .join('、')}`,
            level: 'warn',
            at: Date.now(),
          },
        },
      },
      context,
    );
  }
