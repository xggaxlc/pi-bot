/** 排队项的提前、插队与取消：改执行顺序或撤出一条，不改写内容。 */

import { InboxDoc } from '@earendil-works/pi-durable';
import type { SubmissionId } from '@earendil-works/pi-durable';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { ctx } from './shared.js';
import type { ConversationQueueState } from './internal.js';
import { abortWithQueueRecovery, bumpInterrupt, noteInterruptedHandoffs, requeueWithdrawn, runWithRecovery, snapshotQueuedInputs, submitRequeued } from './recovery.js';

export async function steerQueueItem(state: ConversationQueueState, conversationId: string, submissionId: string): Promise<boolean> {
    const cid = conversationIdOf(conversationId);
    return (
      (await state.deps.harness().commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, cid);
        const item = inbox.items.find((i: any) => String(i.id) === String(submissionId));
        if (item && 'mode' in item) {
          item.mode = 'steer';
          return true;
        }
        return false;
      }, ctx)) ?? false
    );
  }

/**
 * Interrupt the current in-flight run and move this queued item to be executed immediately,
 * keeping all other queued inputs in their original order behind it.
 */
export async function interruptQueueItem(state: ConversationQueueState, conversationId: string, submissionId: string): Promise<boolean> {
    const cid = conversationIdOf(conversationId);
    const conversation = await state.deps.harness().conversation(cid, ctx);
    if (!conversation) return false;

    const queued = await snapshotQueuedInputs(state, conversationId);
    const target = queued.find((item) => String(item.id) === String(submissionId));
    if (!target) return false;

    // Same abort + recovery as every other stop path (D118): the queue snapshot above is reused so the target
    // is found in the same id space that gets withdrawn.
    bumpInterrupt(state, conversationId, 1);
    try {
      return await runWithRecovery(state, conversationId, async () => {
        const { interrupted, withdrawn } = await abortWithQueueRecovery(state, conversation, conversationId, { queued });

        const targetWithdrawn = withdrawn.find((item) => String(item.id) === String(submissionId));
        if (!targetWithdrawn) {
          // Target was not withdrawn (e.g. already placed or completed): put the others back where they were.
          await requeueWithdrawn(state, conversation, withdrawn, ctx);
          await noteInterruptedHandoffs(state, conversation, interrupted, ctx);
          return false;
        }

        // Submit target item first so it executes immediately as a followUp
        await submitRequeued(state, conversation, targetWithdrawn, 'followUp', ctx);

        // Replay remaining withdrawn items behind the target
        await requeueWithdrawn(
          state,
          conversation,
          withdrawn.filter((item) => String(item.id) !== String(submissionId)),
          ctx,
        );

        await noteInterruptedHandoffs(state, conversation, interrupted, ctx);
        return true;
      });
    } finally {
      bumpInterrupt(state, conversationId, -1);
    }
  }


export async function cancelQueueItem(state: ConversationQueueState, conversationId: string, submissionId: string): Promise<boolean> {
    const cid = conversationIdOf(conversationId);
    const numericId = Number(submissionId);
    if (Number.isSafeInteger(numericId) && numericId > 0) {
      // 真实 submission 先走 abortSubmission：同事务结算为 unanswered 并从 InboxDoc 移出；
      // 若已被放置或结算，拒绝假成功；仅测试夹具直接写 InboxDoc 时才回退下面的 splice。
      const outcome = await state.deps.harness().abortSubmission(numericId as SubmissionId, ctx, cid);
      if (outcome === 'aborted') return true;
      if (outcome === 'already_placed' || outcome === 'settled') return false;
    }
    return (
      (await state.deps.harness().commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, cid);
        const idx = inbox.items.findIndex((i: any) => String(i.id) === String(submissionId));
        if (idx >= 0) {
          inbox.items.splice(idx, 1);
          return true;
        }
        return false;
      }, ctx)) ?? false
    );
  }
