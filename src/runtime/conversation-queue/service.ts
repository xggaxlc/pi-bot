/** 会话队列。计数和互斥留在类上，停止恢复、插队、改写、优先提交分到同目录。 */

import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation } from '@earendil-works/pi-durable';
import type { UserContent } from '../../media/inbound-attachments.js';
import type { BoardTask } from '../../domain/types.js';
import type { BeginEditQueueItemResult, QueuedEditAnchor, ReinsertQueueItemResult } from '../../contracts/thread.js';
import type { QueueEditDraftDoc } from '../../domain/docs.js';
import type { QueuedInput, ConversationQueueDeps, WithdrawPredicate } from './types.js';
import { ConversationMutex } from './mutex.js';
import type { ConversationQueueInternal } from './internal.js';

import {
  isInterrupting as isInterruptingImpl,
  isRecovering as isRecoveringImpl,
  runWithRecovery as runWithRecoveryImpl,
  bumpInterrupt as bumpInterruptImpl,
  bumpRecovery as bumpRecoveryImpl,
  snapshotQueuedInputs as snapshotQueuedInputsImpl,
  withdrawnQueuedItems as withdrawnQueuedItemsImpl,
  abortWithQueueRecovery as abortWithQueueRecoveryImpl,
  requeueWithdrawn as requeueWithdrawnImpl,
  submitRequeued as submitRequeuedImpl,
  queuedUserMessageCount as queuedUserMessageCountImpl,
  noteInterruptedHandoffs as noteInterruptedHandoffsImpl,
} from './recovery.js';
import {
  steerQueueItem as steerQueueItemImpl,
  interruptQueueItem as interruptQueueItemImpl,
  cancelQueueItem as cancelQueueItemImpl,
} from './reorder.js';
import {
  editQueueItem as editQueueItemImpl,
  beginEditQueueItem as beginEditQueueItemImpl,
  releaseStaleQueueEditDraft as releaseStaleQueueEditDraftImpl,
  discardQueueEditDraft as discardQueueEditDraftImpl,
  reinsertQueueItem as reinsertQueueItemImpl,
  insertEditedAtAnchor as insertEditedAtAnchorImpl,
} from './edit.js';
import {
  promoteThenSubmit as promoteThenSubmitImpl,
  promoteExistingSubmission as promoteExistingSubmissionImpl,
  withdrawCurrentInbox as withdrawCurrentInboxImpl,
  requeueWithdrawnTracked as requeueWithdrawnTrackedImpl,
} from './promote.js';

/** 会话队列操作（steer / interrupt / edit / cancel）与 abort 后的队列恢复（D118）。 */
export class ConversationQueue {
  private readonly promoteMutex = new ConversationMutex();

  /**
   * 正在执行 `interruptQueueItem`（abort 旧 run → 重投目标消息）的会话计数。
   * 在 abort 已落盘、目标消息尚未重投进队列的瞬时窗口内，让 `conversationBusy` 保持为真，
   * 防止 `app.work` 的 `settleAssignmentRun` / `runSubagent` 误判会话空闲而提前结束任务。
   */
  private readonly activeInterrupts = new Map<string, number>();

  /** 正在执行「abort → 队列撤回恢复」的会话计数：保护窗口内巡检跳过该会话，防止并发误判 exhausted（D258）。 */
  private readonly activeRecoveries = new Map<string, number>();

  constructor(private readonly deps: ConversationQueueDeps) {}

  isInterrupting(conversationId: string): boolean {
    return isInterruptingImpl.call(this as unknown as ConversationQueueInternal, conversationId);
  }

  isRecovering(conversationId: string): boolean {
    return isRecoveringImpl.call(this as unknown as ConversationQueueInternal, conversationId);
  }

  async runWithRecovery<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    return runWithRecoveryImpl.call(this as unknown as ConversationQueueInternal, conversationId, fn) as Promise<T>;
  }

  private bumpInterrupt(conversationId: string, delta: 1 | -1): void {
    return bumpInterruptImpl.call(this as unknown as ConversationQueueInternal, conversationId, delta);
  }

  private bumpRecovery(conversationId: string, delta: 1 | -1): void {
    return bumpRecoveryImpl.call(this as unknown as ConversationQueueInternal, conversationId, delta);
  }

  async snapshotQueuedInputs(conversationId: string): Promise<QueuedInput[]> {
    return snapshotQueuedInputsImpl.call(this as unknown as ConversationQueueInternal, conversationId);
  }

  async withdrawnQueuedItems<T extends { id: string }>(items: T[]): Promise<T[]> {
    return withdrawnQueuedItemsImpl.call(this as unknown as ConversationQueueInternal, items) as Promise<T[]>;
  }

  async abortWithQueueRecovery(
    conversation: Conversation,
    conversationId: string,
    options: { queued?: QueuedInput[] } = {},
  ): Promise<{ interrupted: BoardTask[]; withdrawn: QueuedInput[] }> {
    return abortWithQueueRecoveryImpl.call(this as unknown as ConversationQueueInternal, conversation, conversationId, options);
  }

  async requeueWithdrawn(
    conversation: Conversation,
    items: QueuedInput[],
    context: Context,
    progress?: { requeuedUserMessages: number; requeueFailed: boolean },
  ): Promise<void> {
    return requeueWithdrawnImpl.call(this as unknown as ConversationQueueInternal, conversation, items, context, progress);
  }

  private async submitRequeued(
    conversation: Conversation,
    item: QueuedInput,
    whenBusy: 'steer' | 'followUp',
    context: Context,
  ): Promise<void> {
    return submitRequeuedImpl.call(this as unknown as ConversationQueueInternal, conversation, item, whenBusy, context);
  }

  async queuedUserMessageCount(conversationId: string): Promise<number> {
    return queuedUserMessageCountImpl.call(this as unknown as ConversationQueueInternal, conversationId);
  }

  async noteInterruptedHandoffs(
    conversation: Conversation,
    interrupted: BoardTask[],
    context: Context,
  ): Promise<void> {
    return noteInterruptedHandoffsImpl.call(this as unknown as ConversationQueueInternal, conversation, interrupted, context);
  }

  async steerQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return steerQueueItemImpl.call(this as unknown as ConversationQueueInternal, conversationId, submissionId);
  }

  async interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return interruptQueueItemImpl.call(this as unknown as ConversationQueueInternal, conversationId, submissionId);
  }

  async editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: { removeImageNames?: string[]; removeImageUrls?: string[]; keepImageUrls?: string[] },
  ): Promise<boolean> {
    return editQueueItemImpl.call(this as unknown as ConversationQueueInternal, conversationId, submissionId, text, options);
  }

  async beginEditQueueItem(
    conversationId: string,
    submissionId: string,
    botId: string,
  ): Promise<BeginEditQueueItemResult> {
    return beginEditQueueItemImpl.call(this as unknown as ConversationQueueInternal, conversationId, submissionId, botId);
  }

  private async releaseStaleQueueEditDraft(
    conversationId: string,
    draft: QueueEditDraftDoc,
  ): Promise<void> {
    return releaseStaleQueueEditDraftImpl.call(this as unknown as ConversationQueueInternal, conversationId, draft);
  }

  async discardQueueEditDraft(conversationId: string): Promise<boolean> {
    return discardQueueEditDraftImpl.call(this as unknown as ConversationQueueInternal, conversationId);
  }

  async reinsertQueueItem(
    conversation: Conversation,
    conversationId: string,
    draft: {
      content: UserContent;
      entry: JsonValue;
      mode: 'steer' | 'followUp';
    },
    options: {
      anchor?: QueuedEditAnchor;
      onlyIfBusy?: boolean;
    } = {},
  ): Promise<ReinsertQueueItemResult> {
    return reinsertQueueItemImpl.call(this as unknown as ConversationQueueInternal, conversation, conversationId, draft, options);
  }

  private async insertEditedAtAnchor(
    conversation: Conversation,
    conversationId: string,
    draft: {
      content: UserContent;
      entry: JsonValue;
      mode: 'steer' | 'followUp';
    },
    options: {
      anchor?: QueuedEditAnchor;
      onlyIfBusy?: boolean;
    } = {},
  ): Promise<ReinsertQueueItemResult> {
    return insertEditedAtAnchorImpl.call(this as unknown as ConversationQueueInternal, conversation, conversationId, draft, options);
  }

  async cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return cancelQueueItemImpl.call(this as unknown as ConversationQueueInternal, conversationId, submissionId);
  }

  async promoteThenSubmit(
    conversation: Conversation,
    conversationId: string,
    submitPriority: () => Promise<void>,
    options: { shouldWithdraw?: WithdrawPredicate } = {},
  ): Promise<void> {
    return promoteThenSubmitImpl.call(this as unknown as ConversationQueueInternal, conversation, conversationId, submitPriority, options);
  }

  async promoteExistingSubmission(
    conversation: Conversation,
    conversationId: string,
    submissionId: string,
    options: { shouldWithdraw?: WithdrawPredicate } = {},
  ): Promise<void> {
    return promoteExistingSubmissionImpl.call(this as unknown as ConversationQueueInternal, conversation, conversationId, submissionId, options);
  }

  private async withdrawCurrentInbox(conversation: Conversation, conversationId: string, items: QueuedInput[]): Promise<QueuedInput[]> {
    return withdrawCurrentInboxImpl.call(this as unknown as ConversationQueueInternal, conversation, conversationId, items);
  }

  private async requeueWithdrawnTracked(
    conversation: Conversation,
    items: QueuedInput[],
    context: Context,
  ): Promise<void> {
    return requeueWithdrawnTrackedImpl.call(this as unknown as ConversationQueueInternal, conversation, items, context);
  }
}
