/** 类方法搬出之后的内部视图，不从入口导出。 */

import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation } from '@earendil-works/pi-durable';
import type { UserContent } from '../../media/inbound-attachments.js';
import type { BoardTask } from '../../domain/types.js';
import type { BeginEditQueueItemResult, QueuedEditAnchor, ReinsertQueueItemResult } from '../../contracts/thread.js';
import type { QueueEditDraftDoc } from '../../domain/docs.js';
import type { QueuedInput, ConversationQueueDeps, WithdrawPredicate } from './types.js';
import { ConversationMutex } from './mutex.js';

/**
 * ConversationQueue 搬出类体之后的内部视图。实现函数仍以实例为 `this` 运行。
 * 不从入口再导出。
 */
export interface ConversationQueueInternal {
  readonly promoteMutex: ConversationMutex;
  readonly activeInterrupts: Map<string, number>;
  readonly activeRecoveries: Map<string, number>;
  readonly deps: ConversationQueueDeps;
  isInterrupting(conversationId: string): boolean;
  isRecovering(conversationId: string): boolean;
  runWithRecovery<T>(conversationId: string, fn: () => Promise<T>): Promise<T>;
  bumpInterrupt(conversationId: string, delta: 1 | -1): void;
  bumpRecovery(conversationId: string, delta: 1 | -1): void;
  snapshotQueuedInputs(conversationId: string): Promise<QueuedInput[]>;
  withdrawnQueuedItems<T extends { id: string }>(items: T[]): Promise<T[]>;
  abortWithQueueRecovery(
    conversation: Conversation,
    conversationId: string,
    options?: { queued?: QueuedInput[] },
  ): Promise<{ interrupted: BoardTask[]; withdrawn: QueuedInput[] }>;
  requeueWithdrawn(
    conversation: Conversation,
    items: QueuedInput[],
    context: Context,
    progress?: { requeuedUserMessages: number; requeueFailed: boolean },
  ): Promise<void>;
  submitRequeued(
    conversation: Conversation,
    item: QueuedInput,
    whenBusy: 'steer' | 'followUp',
    context: Context,
  ): Promise<void>;
  queuedUserMessageCount(conversationId: string): Promise<number>;
  noteInterruptedHandoffs(
    conversation: Conversation,
    interrupted: BoardTask[],
    context: Context,
  ): Promise<void>;
  steerQueueItem(conversationId: string, submissionId: string): Promise<boolean>;
  interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean>;
  editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: { removeImageNames?: string[]; removeImageUrls?: string[]; keepImageUrls?: string[] },
  ): Promise<boolean>;
  beginEditQueueItem(
    conversationId: string,
    submissionId: string,
    botId: string,
  ): Promise<BeginEditQueueItemResult>;
  releaseStaleQueueEditDraft(
    conversationId: string,
    draft: QueueEditDraftDoc,
  ): Promise<void>;
  discardQueueEditDraft(conversationId: string): Promise<boolean>;
  reinsertQueueItem(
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
    },
  ): Promise<ReinsertQueueItemResult>;
  insertEditedAtAnchor(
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
    },
  ): Promise<ReinsertQueueItemResult>;
  cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean>;
  promoteThenSubmit(
    conversation: Conversation,
    conversationId: string,
    submitPriority: () => Promise<void>,
    options?: { shouldWithdraw?: WithdrawPredicate },
  ): Promise<void>;
  promoteExistingSubmission(
    conversation: Conversation,
    conversationId: string,
    submissionId: string,
    options?: { shouldWithdraw?: WithdrawPredicate },
  ): Promise<void>;
  withdrawCurrentInbox(conversation: Conversation, conversationId: string, items: QueuedInput[]): Promise<QueuedInput[]>;
  requeueWithdrawnTracked(
    conversation: Conversation,
    items: QueuedInput[],
    context: Context,
  ): Promise<void>;
}
