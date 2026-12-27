/** 不拆掉当前会话，把优先提交插到已在队内的优先答案之后（D259）。 */

import type { Context } from '@earendil-works/chord/context';
import type { Conversation, SubmissionId } from '@earendil-works/pi-durable';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { isHandoffRequest } from '../work-ids.js';
import { ctx, log } from './shared.js';
import { isEmptyContent, isPriorityAnswerItem } from './types.js';
import type { QueuedInput, WithdrawPredicate } from './types.js';
import type { ConversationQueueState } from './internal.js';
import { runWithRecovery, snapshotQueuedInputs, submitRequeued, withdrawnQueuedItems } from './recovery.js';

/**
 * D259：在会话仍被卡片 hold 住时，先撤掉当前 inbox 里需要让路的 followUp，提交优先 input，再按原序放回。
 * 底座按 submission id 顺序 place，所以必须重交，不能只调换数组位置。
 * 已在队内的优先答案默认不撤（后答不得把先答整队撤一遍导致颠倒）。
 * 不走 `abortWithQueueRecovery`：那会 `conversation.abort()` 拆掉 hold，还会 `releaseApprovals`。
 */
export async function promoteThenSubmit(
  state: ConversationQueueState,
  conversation: Conversation,
  conversationId: string,
  submitPriority: () => Promise<void>,
  options: { shouldWithdraw?: WithdrawPredicate } = {},
): Promise<void> {
    await state.promoteMutex.run(conversationId, async () => {
      const queued = await snapshotQueuedInputs(state, conversationId);
      const shouldWithdraw = options.shouldWithdraw ?? ((item) => !isPriorityAnswerItem(item));
      const toWithdraw = queued.filter((item) => shouldWithdraw(item) && !isHandoffRequest(item.requestId));
      const leftover = toWithdraw.length > 0 ? await withdrawCurrentInbox(state, conversation, conversationId, toWithdraw) : [];
      let submitError: unknown;
      try {
        await submitPriority();
      } catch (error) {
        submitError = error;
      }
      try {
        await requeueWithdrawnTracked(state, conversation, leftover, ctx);
      } catch (requeueError) {
        if (submitError === undefined) submitError = requeueError;
        else log.warn(`requeue after promote failed in ${conversationId}`, requeueError);
      }
      if (submitError !== undefined) throw submitError;
    });
  }

/**
 * D259 / D239：把已经在 inbox 里的那条提交提到「已在队内的优先答案」之后、旧队列之前。
 * 若它已经在目标位置，不撤队。
 */
export async function promoteExistingSubmission(
  state: ConversationQueueState,
  conversation: Conversation,
  conversationId: string,
  submissionId: string,
  options: { shouldWithdraw?: WithdrawPredicate } = {},
): Promise<void> {
    await state.promoteMutex.run(conversationId, async () => {
      const queued = await snapshotQueuedInputs(state, conversationId);
      const priority = queued.find((item) => String(item.id) === String(submissionId));
      if (!priority) return;
      const shouldWithdraw = options.shouldWithdraw ?? ((item) => !isPriorityAnswerItem(item));
      const keep = queued.filter((item) => String(item.id) !== String(submissionId) && !shouldWithdraw(item));
      const desiredIndex = keep.length;
      const currentIndex = queued.findIndex((item) => String(item.id) === String(submissionId));
      if (currentIndex === desiredIndex) return;
      // The user message is already accepted. Leave its submission intact; only older background items need new ids.
      const toWithdraw = queued.filter(
        (item) => String(item.id) !== String(submissionId) && shouldWithdraw(item) && !isHandoffRequest(item.requestId),
      );
      const leftover = toWithdraw.length > 0 ? await withdrawCurrentInbox(state, conversation, conversationId, toWithdraw) : [];
      let submitError: unknown;
      try {
        await requeueWithdrawnTracked(state, conversation, leftover, ctx);
      } catch (error) {
        submitError = error;
        try {
          await requeueWithdrawnTracked(state, conversation, leftover, ctx);
        } catch (requeueError) {
          log.warn(`requeue after promote failed in ${conversationId}`, requeueError);
        }
      }
      if (submitError !== undefined) throw submitError;
    });
  }

/**
 * 只 abort 指定的 inbox 条目，不 abort 整个会话。
 * 带 requestId 的条目在 abort 前写撤回意图、abort 后对未被真正撤回的条目清掉意图（D258 / #512-1）。
 * 整段包在 `runWithRecovery` 里，避免巡检在崩溃窗口把回执判死。
 */
export async function withdrawCurrentInbox(
  state: ConversationQueueState,
  conversation: Conversation,
  conversationId: string,
  items: QueuedInput[],
): Promise<QueuedInput[]> {
    if (items.length === 0) return [];
    return runWithRecovery(state, conversationId, async () => {
      const cid = conversationIdOf(conversationId);
      for (const item of items) {
        if (item.requestId !== undefined && item.requestId !== '') state.deps.markWithdrawnReceipt?.(item.requestId);
      }
      let abortError: unknown;
      try {
        for (const item of items) {
          const numericId = Number(item.id);
          if (!Number.isSafeInteger(numericId) || numericId <= 0) continue;
          await state.deps.harness().abortSubmission(numericId as SubmissionId, ctx, cid);
        }
      } catch (error) {
        abortError = error;
      }
      const withdrawn = await withdrawnQueuedItems(state, items);
      for (const item of items) {
        if (item.requestId === undefined || item.requestId === '') continue;
        if (withdrawn.includes(item)) continue;
        state.deps.clearWithdrawnReceipt?.(item.requestId);
      }
      if (abortError !== undefined) {
        try {
          await requeueWithdrawnTracked(state, conversation, withdrawn, ctx);
        } catch (error) {
          log.warn(`requeue after partial withdrawal failed in ${conversationId}`, error);
        }
        throw abortError;
      }
      return withdrawn;
    });
  }

/**
 * 按序重交；每成功一条就从 `items` 里去掉，失败时调用方仍拿得到还没放回的条目。
 */
export async function requeueWithdrawnTracked(
  state: ConversationQueueState,
  conversation: Conversation,
  items: QueuedInput[],
  context: Context,
): Promise<void> {
    while (items.length > 0) {
      const item = items[0]!;
      if (isHandoffRequest(item.requestId) || isEmptyContent(item.content)) {
        items.shift();
        continue;
      }
      await submitRequeued(state, conversation, item, item.mode, context);
      items.shift();
    }
  }
