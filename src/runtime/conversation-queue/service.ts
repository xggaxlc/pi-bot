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
import type { ConversationQueueState } from './internal.js';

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

/** 会话队列操作（steer / interrupt / edit / cancel）与 abort 后的队列恢复（D118）。搬出的实现函数经显式 {@link ConversationQueueState} 取得依赖与计数。 */
export class ConversationQueue {
  private readonly state: ConversationQueueState;

  constructor(deps: ConversationQueueDeps) {
    this.state = {
      promoteMutex: this.promoteMutex,
      activeInterrupts: this.activeInterrupts,
      activeRecoveries: this.activeRecoveries,
      deps,
    };
  }

  private readonly promoteMutex = new ConversationMutex();

  /**
   * 正在执行 `interruptQueueItem`（abort 旧 run → 重投目标消息）的会话计数。
   * 在 abort 已落盘、目标消息尚未重投进队列的瞬时窗口内，让 `conversationBusy` 保持为真，
   * 防止 `app.work` 的 `settleAssignmentRun` / `runSubagent` 误判会话空闲而提前结束任务。
   */
  private readonly activeInterrupts = new Map<string, number>();

  /** 正在执行「abort → 队列撤回恢复」的会话计数：保护窗口内巡检跳过该会话，防止并发误判 exhausted（D258）。 */
  private readonly activeRecoveries = new Map<string, number>();

  isInterrupting(conversationId: string): boolean {
    return isInterruptingImpl(this.state, conversationId);
  }

  isRecovering(conversationId: string): boolean {
    return isRecoveringImpl(this.state, conversationId);
  }

  async runWithRecovery<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    return runWithRecoveryImpl(this.state, conversationId, fn) as Promise<T>;
  }

  private bumpInterrupt(conversationId: string, delta: 1 | -1): void {
    return bumpInterruptImpl(this.state, conversationId, delta);
  }

  private bumpRecovery(conversationId: string, delta: 1 | -1): void {
    return bumpRecoveryImpl(this.state, conversationId, delta);
  }

  async snapshotQueuedInputs(conversationId: string): Promise<QueuedInput[]> {
    return snapshotQueuedInputsImpl(this.state, conversationId);
  }

  async withdrawnQueuedItems<T extends { id: string }>(items: T[]): Promise<T[]> {
    return withdrawnQueuedItemsImpl(this.state, items) as Promise<T[]>;
  }

  async abortWithQueueRecovery(
    conversation: Conversation,
    conversationId: string,
    options: { queued?: QueuedInput[] } = {},
  ): Promise<{ interrupted: BoardTask[]; withdrawn: QueuedInput[] }> {
    return abortWithQueueRecoveryImpl(this.state, conversation, conversationId, options);
  }

  async requeueWithdrawn(
    conversation: Conversation,
    items: QueuedInput[],
    context: Context,
    progress?: { requeuedUserMessages: number; requeueFailed: boolean },
  ): Promise<void> {
    return requeueWithdrawnImpl(this.state, conversation, items, context, progress);
  }

  private async submitRequeued(
    conversation: Conversation,
    item: QueuedInput,
    whenBusy: 'steer' | 'followUp',
    context: Context,
  ): Promise<void> {
    return submitRequeuedImpl(this.state, conversation, item, whenBusy, context);
  }

  async queuedUserMessageCount(conversationId: string): Promise<number> {
    return queuedUserMessageCountImpl(this.state, conversationId);
  }

  async noteInterruptedHandoffs(
    conversation: Conversation,
    interrupted: BoardTask[],
    context: Context,
  ): Promise<void> {
    return noteInterruptedHandoffsImpl(this.state, conversation, interrupted, context);
  }

  async steerQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return steerQueueItemImpl(this.state, conversationId, submissionId);
  }

  async interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return interruptQueueItemImpl(this.state, conversationId, submissionId);
  }

  async editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: { removeImageNames?: string[]; removeImageUrls?: string[]; keepImageUrls?: string[] },
  ): Promise<boolean> {
    return editQueueItemImpl(this.state, conversationId, submissionId, text, options);
  }

  async beginEditQueueItem(
    conversationId: string,
    submissionId: string,
    botId: string,
  ): Promise<BeginEditQueueItemResult> {
    return beginEditQueueItemImpl(this.state, conversationId, submissionId, botId);
  }

  private async releaseStaleQueueEditDraft(
    conversationId: string,
    draft: QueueEditDraftDoc,
  ): Promise<void> {
    return releaseStaleQueueEditDraftImpl(this.state, conversationId, draft);
  }

  async discardQueueEditDraft(conversationId: string): Promise<boolean> {
    return discardQueueEditDraftImpl(this.state, conversationId);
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
    return reinsertQueueItemImpl(this.state, conversation, conversationId, draft, options);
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
    return insertEditedAtAnchorImpl(this.state, conversation, conversationId, draft, options);
  }

  async cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return cancelQueueItemImpl(this.state, conversationId, submissionId);
  }

  async promoteThenSubmit(
    conversation: Conversation,
    conversationId: string,
    submitPriority: () => Promise<void>,
    options: { shouldWithdraw?: WithdrawPredicate } = {},
  ): Promise<void> {
    return promoteThenSubmitImpl(this.state, conversation, conversationId, submitPriority, options);
  }

  async promoteExistingSubmission(
    conversation: Conversation,
    conversationId: string,
    submissionId: string,
    options: { shouldWithdraw?: WithdrawPredicate } = {},
  ): Promise<void> {
    return promoteExistingSubmissionImpl(this.state, conversation, conversationId, submissionId, options);
  }

  private async withdrawCurrentInbox(conversation: Conversation, conversationId: string, items: QueuedInput[]): Promise<QueuedInput[]> {
    return withdrawCurrentInboxImpl(this.state, conversation, conversationId, items);
  }

  private async requeueWithdrawnTracked(
    conversation: Conversation,
    items: QueuedInput[],
    context: Context,
  ): Promise<void> {
    return requeueWithdrawnTrackedImpl(this.state, conversation, items, context);
  }
}
