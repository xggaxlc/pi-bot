import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type {
  Conversation,
  ConversationId,
  ConversationView,
  Cursor,
  EntryRecord,
  TaskId,
  Tx,
} from '@earendil-works/pi-durable';
import type {
  ExistingAttachmentRef,
  IncomingFile,
  SavedAttachment,
  UserContent,
} from '../../media/inbound-attachments.js';
import type { BoardTask, BotConfig, ModelRef, ThinkingLevel } from '../../domain/types.js';
import { AcpDirectChatRunner } from '../acp-direct-chat.js';
import type { AcpSystemInput, AcpWorkerTurnInput, AcpWorkerTurnOutcome } from '../acp-direct-chat.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import { ConversationQueue } from '../conversation-queue.js';
import type { QueueImageFilterOptions, QueuedInput, WithdrawPredicate } from '../conversation-queue.js';
import type { ThreadDoc, TodosDoc } from '../../domain/docs.js';
import type {
  IndexEntryOutcome,
  LiveStateView,
  ThreadAttachment,
  ThreadEntry,
  ThreadListener,
} from '../live-view.js';
import type { DmActivity } from '../events.js';
import { TRANSCRIPT_LIMIT } from '../thread-query.js';
import type { HistoryPage, TopicsPageResult, TopicsResult, TranscriptPage } from '../thread-query.js';
import type {
  BeginEditQueueItemResult,
  MessageReply,
  PendingQueueEditView,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
  TodoItemView,
} from '../../contracts/thread.js';
import type { TodoUpdateAction } from '../todos.js';
import { log } from './shared.js';
import type { ConversationServiceDeps } from './types.js';
import type { ConversationServiceInternal } from './internal.js';
import {
  startCommitObserver as startCommitObserverImpl,
  stopCommitObserver as stopCommitObserverImpl,
  seedThreadIndex as seedThreadIndexImpl,
  oldestEntryId as oldestEntryIdImpl,
} from './commit-observer.js';
import {
  whoIs as whoIsImpl,
  initThread as initThreadImpl,
  ensureDmThread as ensureDmThreadImpl,
  createTaskWorkerConversation as createTaskWorkerConversationImpl,
  listThreads as listThreadsImpl,
  thread as threadImpl,
  dmActivities as dmActivitiesImpl,
  dmActivity as dmActivityImpl,
  archiveThread as archiveThreadImpl,
  resetThread as resetThreadImpl,
  updateTodos as updateTodosImpl,
} from './threads.js';
import {
  sendUserMessage as sendUserMessageImpl,
  buildAcpDirectSendInput as buildAcpDirectSendInputImpl,
  prepareUserInput as prepareUserInputImpl,
} from './send.js';
import {
  deliverAcpBotMessage as deliverAcpBotMessageImpl,
  deliverAcpWorkAnswer as deliverAcpWorkAnswerImpl,
  deliverAcpReceipt as deliverAcpReceiptImpl,
  deliverAcpTaskMessage as deliverAcpTaskMessageImpl,
  deliverAcpSubagentMessage as deliverAcpSubagentMessageImpl,
  deliverAcpRoutineWake as deliverAcpRoutineWakeImpl,
  deliverAcpSecretAnswer as deliverAcpSecretAnswerImpl,
  createAcpPendingWakeHooks,
  deliverAcpWebhookBatch as deliverAcpWebhookBatchImpl,
  deliverAcpKernelChannelMessage as deliverAcpKernelChannelMessageImpl,
  deliverAcpPersistedWake as deliverAcpPersistedWakeImpl,
  deliverAcpFollowUpWake as deliverAcpFollowUpWakeImpl,
  recoverAcpPendingWakes as recoverAcpPendingWakesImpl,
  stopAcpForShutdown as stopAcpForShutdownImpl,
  runAcpWorkerTurn as runAcpWorkerTurnImpl,
  abortAcpIfActive as abortAcpIfActiveImpl,
  hasActiveAcpRun as hasActiveAcpRunImpl,
} from './acp-delivery.js';
import {
  abortWithQueueRecovery as abortWithQueueRecoveryImpl,
  requeueWithdrawn as requeueWithdrawnImpl,
  isBotDm as isBotDmImpl,
  queuedUserMessageCount as queuedUserMessageCountImpl,
  writeSystemNote as writeSystemNoteImpl,
  abortThread as abortThreadImpl,
  noteInterruptedHandoffs as noteInterruptedHandoffsImpl,
  isInterruptingQueue as isInterruptingQueueImpl,
  isRecovering as isRecoveringImpl,
  runWithRecovery as runWithRecoveryImpl,
  snapshotQueuedInputs as snapshotQueuedInputsImpl,
  promoteThenSubmit as promoteThenSubmitImpl,
  promoteExistingSubmission as promoteExistingSubmissionImpl,
  isAcpQueueId as isAcpQueueIdImpl,
  steerQueueItem as steerQueueItemImpl,
  interruptQueueItem as interruptQueueItemImpl,
  editQueueItem as editQueueItemImpl,
  beginEditQueueItem as beginEditQueueItemImpl,
  reinsertQueueItem as reinsertQueueItemImpl,
  cancelQueueItem as cancelQueueItemImpl,
  clearQueueEditDraft as clearQueueEditDraftImpl,
} from './queue.js';
import {
  transcript as transcriptImpl,
  transcriptWindow as transcriptWindowImpl,
  transcriptForTask as transcriptForTaskImpl,
  taskConversationId as taskConversationIdImpl,
  transcriptPage as transcriptPageImpl,
  topicStartSeq as topicStartSeqImpl,
  specEntry as specEntryImpl,
  cursorBefore as cursorBeforeImpl,
  historyPage as historyPageImpl,
  topics as topicsImpl,
  topicsPage as topicsPageImpl,
  liveState as liveStateImpl,
  pendingQueueEditOf as pendingQueueEditOfImpl,
  unsubscribe as unsubscribeImpl,
  subscribe as subscribeImpl,
  liveFrom as liveFromImpl,
  indexEntry as indexEntryImpl,
} from './transcript.js';

export class ConversationService {
  private commitObserverDetach: (() => void) | undefined;
  private readonly observedRunning = new Map<string, 'running' | 'waiting'>();
  private readonly queue: ConversationQueue;
  private readonly acpDirect: AcpDirectChatRunner;

  constructor(private readonly deps: ConversationServiceDeps) {
    this.queue = new ConversationQueue({
      harness: deps.harness,
      liveState: (conversationId) => this.liveState(conversationId),
      releaseApprovals: deps.releaseApprovals,
      queuedHandoffs: deps.queuedHandoffs,
      markInterruptedHandoffs: deps.markInterruptedHandoffs,
      ...(deps.recoverWithdrawnReceipt === undefined
        ? {}
        : { recoverWithdrawnReceipt: deps.recoverWithdrawnReceipt }),
      ...(deps.markWithdrawnReceipt === undefined ? {} : { markWithdrawnReceipt: deps.markWithdrawnReceipt }),
      ...(deps.clearWithdrawnReceipt === undefined ? {} : { clearWithdrawnReceipt: deps.clearWithdrawnReceipt }),
      ...(deps.isImmutableEntryKind === undefined ? {} : { isImmutableEntryKind: deps.isImmutableEntryKind }),
    });
    this.acpDirect = new AcpDirectChatRunner({
      harness: deps.harness,
      store: deps.store,
      memory: deps.memory,
      services: deps.services,
      onConversationContextTokens: deps.onConversationContextTokens,
      onAcpTurnUsage: deps.onAcpTurnUsage,
      pendingWakes: createAcpPendingWakeHooks(deps),
      ...(deps.isImmutableEntryKind === undefined ? {} : { isImmutableEntryKind: deps.isImmutableEntryKind }),
      ...(deps.isImmutableWakeSource === undefined ? {} : { isImmutableWakeSource: deps.isImmutableWakeSource }),
      ...(deps.listPromptSections === undefined ? {} : { listPromptSections: deps.listPromptSections }),
      onLiveUpdate: (cid, botId, live) => {
        this.deps.onLiveRunningChange?.(cid, botId, live.running, false);
        const sub = this.deps.subscriptions.get(cid);
        if (sub) {
          for (const target of sub.listeners) {
            try {
              target.onLive(live);
            } catch (error) {
              log.warn(`ACP direct live listener failed for ${cid}`, error);
            }
          }
        }
      },
    });
  }

  startCommitObserver(): void {
    return startCommitObserverImpl.call(this as unknown as ConversationServiceInternal);
  }

  stopCommitObserver(): void {
    return stopCommitObserverImpl.call(this as unknown as ConversationServiceInternal);
  }

  async seedThreadIndex(
    conversationId: string,
    memoryDb: {
      indexedEntries(conversationId: string): ReadonlySet<string>;
      recallSeedHead(conversationId: string): number | undefined;
      setRecallSeedHead(conversationId: string, entryId: number): void;
    },
  ): Promise<'scanned' | 'skipped' | 'more'> {
    return seedThreadIndexImpl.call(this as unknown as ConversationServiceInternal, conversationId, memoryDb);
  }

  /**
   * Oldest entry id of a conversation (one-entry ascending page), for the one-time full-history backfill check.
   * `undefined` for an unknown conversation; other read failures propagate so the pass can retry next boot.
   */
  async oldestEntryId(conversationId: string): Promise<number | undefined> {
    return oldestEntryIdImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  async whoIs(conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }> {
    return whoIsImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  async initThread(tx: Tx, conversationId: ConversationId, init: { botId: string; kind: 'dm' | 'task' | 'group'; title: string; taskId?: string; depth?: number }): Promise<void> {
    return initThreadImpl.call(this as unknown as ConversationServiceInternal, tx, conversationId, init);
  }

  async ensureDmThread(botId: string): Promise<Conversation> {
    return ensureDmThreadImpl.call(this as unknown as ConversationServiceInternal, botId);
  }

  async createTaskWorkerConversation(input: {
    botId: string;
    boardTaskId: string;
    title: string;
    depth: number;
    runtimeTaskId: TaskId;
    /** Open a new conversation even though this task already owns one (`fresh: true`, D54). */
    fresh?: boolean;
    model?: ModelRef;
    modelName?: string;
    thinkingLevel?: ThinkingLevel;
  }): Promise<{ conversationId: string; created: boolean }> {
    return createTaskWorkerConversationImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  async listThreads(botId?: string) {
    return listThreadsImpl.call(this as unknown as ConversationServiceInternal, botId);
  }

  async thread(conversationId: string) {
    return threadImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  async dmActivities(limit = 30): Promise<DmActivity[]> {
    return dmActivitiesImpl.call(this as unknown as ConversationServiceInternal, limit);
  }

  async dmActivity(conversationId: string, botId: string, limit = 30): Promise<DmActivity> {
    return dmActivityImpl.call(this as unknown as ConversationServiceInternal, conversationId, botId, limit);
  }

  async archiveThread(conversationId: string, archived: boolean): Promise<void> {
    return archiveThreadImpl.call(this as unknown as ConversationServiceInternal, conversationId, archived);
  }

  async resetThread(conversationId: string, handoff?: string): Promise<void> {
    return resetThreadImpl.call(this as unknown as ConversationServiceInternal, conversationId, handoff);
  }

  async updateTodos(
    conversationId: string,
    input: { action: TodoUpdateAction; id?: string },
  ): Promise<{ ok: true; todos: TodoItemView[] } | { ok: false; status: 404 | 400; code: string; message: string }> {
    return updateTodosImpl.call(this as unknown as ConversationServiceInternal, conversationId, input);
  }

  async sendUserMessage(input: {
    botId: string;
    text: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
    threadId?: string;
    files?: IncomingFile[];
    stagedUploads?: string[];
    existingAttachments?: ExistingAttachmentRef[];
    replyToEntryId?: string;
    clientSubmissionId?: string;
  }): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }> {
    return sendUserMessageImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  private buildAcpDirectSendInput(
    conversation: Conversation,
    conversationId: string,
    bot: BotConfig,
    text: string,
    prepared: {
      entry: JsonValue;
      saved: SavedAttachment[];
      savedPaths: string[];
      attachments: ThreadAttachment[];
    },
    reply?: MessageReply,
    activeSwarmNoteOverride?: string,
  ) {
    return buildAcpDirectSendInputImpl.call(this as unknown as ConversationServiceInternal, conversation, conversationId, bot, text, prepared, reply, activeSwarmNoteOverride);
  }

  private async prepareUserInput(
    botId: string,
    text: string,
    files: IncomingFile[],
    reply?: MessageReply,
    stagedUploads: readonly string[] = [],
    options: {
      skipModelExpansion?: boolean;
      existingAttachments?: readonly ExistingAttachmentRef[];
      clientSubmissionId?: string;
      extraPrefix?: string;
    } = {},
  ): Promise<{
    content: UserContent;
    entry: JsonValue;
    saved: SavedAttachment[];
    savedPaths: string[];
    attachments: ThreadAttachment[];
  }> {
    return prepareUserInputImpl.call(this as unknown as ConversationServiceInternal, botId, text, files, reply, stagedUploads, options);
  }

  async abortWithQueueRecovery(
    conversation: Conversation,
    conversationId: string,
    options: { queued?: QueuedInput[] } = {},
  ): Promise<{ interrupted: BoardTask[]; withdrawn: QueuedInput[] }> {
    return abortWithQueueRecoveryImpl.call(this as unknown as ConversationServiceInternal, conversation, conversationId, options);
  }

  async requeueWithdrawn(
    conversation: Conversation,
    items: QueuedInput[],
    context: Context,
    progress?: { requeuedUserMessages: number; requeueFailed: boolean },
  ): Promise<void> {
    return requeueWithdrawnImpl.call(this as unknown as ConversationServiceInternal, conversation, items, context, progress);
  }

  async isBotDm(botId: string, conversationId: string): Promise<boolean> {
    return isBotDmImpl.call(this as unknown as ConversationServiceInternal, botId, conversationId);
  }

  async queuedUserMessageCount(conversationId: string): Promise<number> {
    return queuedUserMessageCountImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  async writeSystemNote(conversation: Conversation, text: string): Promise<void> {
    return writeSystemNoteImpl.call(this as unknown as ConversationServiceInternal, conversation, text);
  }

  async abortThread(conversationId: string): Promise<void> {
    return abortThreadImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  async noteInterruptedHandoffs(
    conversation: Conversation,
    interrupted: BoardTask[],
    context: Context,
  ): Promise<void> {
    return noteInterruptedHandoffsImpl.call(this as unknown as ConversationServiceInternal, conversation, interrupted, context);
  }

  isInterruptingQueue(conversationId: string): boolean {
    return isInterruptingQueueImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  isRecovering(conversationId: string): boolean {
    return isRecoveringImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  deliverAcpBotMessage(input: Omit<AcpSystemInput, 'origin' | 'sessionKind'>): void {
    return deliverAcpBotMessageImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  deliverAcpWorkAnswer(
    input: Omit<AcpSystemInput, 'origin' | 'mode' | 'sessionKind'> & { sessionKind: AcpBridgeSessionKind },
  ): void {
    return deliverAcpWorkAnswerImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  deliverAcpReceipt(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
    return deliverAcpReceiptImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  async deliverAcpTaskMessage(input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' }): Promise<'steered' | 'queued' | 'interrupted' | 'cancelled'> {
    return await deliverAcpTaskMessageImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  async deliverAcpSubagentMessage(input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' }): Promise<'steered' | 'queued' | 'interrupted' | 'cancelled'> {
    return await deliverAcpSubagentMessageImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  deliverAcpRoutineWake(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
    return deliverAcpRoutineWakeImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  async deliverAcpSecretAnswer(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): Promise<void> {
    return await deliverAcpSecretAnswerImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  async deliverAcpWebhookBatch(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): Promise<void> {
    return await deliverAcpWebhookBatchImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  deliverAcpKernelChannelMessage(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): { accepted: boolean } {
    return deliverAcpKernelChannelMessageImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  async deliverAcpPersistedWake(
    input: Omit<AcpSystemInput, 'mode' | 'origin'> & { sourceKind: string; sourceId: string },
  ): Promise<void> {
    return await deliverAcpPersistedWakeImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  async deliverAcpFollowUpWake(
    input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'> & { sessionKind?: AcpBridgeSessionKind },
  ): Promise<void> {
    return await deliverAcpFollowUpWakeImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  async recoverAcpPendingWakes(): Promise<{ recovered: number; deduped: number; settled: number; failed: number }> {
    return await recoverAcpPendingWakesImpl.call(this as unknown as ConversationServiceInternal);
  }

  async stopAcpForShutdown(): Promise<void> {
    await stopAcpForShutdownImpl.call(this as unknown as ConversationServiceInternal);
  }

  async runAcpWorkerTurn(input: AcpWorkerTurnInput): Promise<AcpWorkerTurnOutcome> {
    return runAcpWorkerTurnImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  async abortAcpIfActive(conversationId: string, options?: { clearQueue?: boolean }): Promise<void> {
    return abortAcpIfActiveImpl.call(this as unknown as ConversationServiceInternal, conversationId, options);
  }

  hasActiveAcpRun(conversationId: string): boolean {
    return hasActiveAcpRunImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  async runWithRecovery<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    // `.call` erases the generic; the cast restores the signature the class method always had.
    return runWithRecoveryImpl.call(this as unknown as ConversationServiceInternal, conversationId, fn) as Promise<T>;
  }

  async snapshotQueuedInputs(conversationId: string): Promise<QueuedInput[]> {
    return snapshotQueuedInputsImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  async promoteThenSubmit(
    conversationId: string,
    submitPriority: () => Promise<void>,
    options: { shouldWithdraw?: WithdrawPredicate } = {},
  ): Promise<void> {
    return promoteThenSubmitImpl.call(this as unknown as ConversationServiceInternal, conversationId, submitPriority, options);
  }

  async promoteExistingSubmission(
    conversationId: string,
    submissionId: string,
    options: { shouldWithdraw?: WithdrawPredicate } = {},
  ): Promise<void> {
    return promoteExistingSubmissionImpl.call(this as unknown as ConversationServiceInternal, conversationId, submissionId, options);
  }

  private isAcpQueueId(conversationId: string, submissionId: string): boolean {
    return isAcpQueueIdImpl.call(this as unknown as ConversationServiceInternal, conversationId, submissionId);
  }

  async steerQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return steerQueueItemImpl.call(this as unknown as ConversationServiceInternal, conversationId, submissionId);
  }

  async interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return interruptQueueItemImpl.call(this as unknown as ConversationServiceInternal, conversationId, submissionId);
  }

  async editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: QueueImageFilterOptions,
  ): Promise<boolean> {
    return editQueueItemImpl.call(this as unknown as ConversationServiceInternal, conversationId, submissionId, text, options);
  }

  async beginEditQueueItem(conversationId: string, submissionId: string): Promise<BeginEditQueueItemResult> {
    return beginEditQueueItemImpl.call(this as unknown as ConversationServiceInternal, conversationId, submissionId);
  }

  async reinsertQueueItem(input: {
    conversationId: string;
    text: string;
    mode?: 'steer' | 'followUp';
    existingAttachments?: ExistingAttachmentRef[];
    stagedUploads?: string[];
    replyToEntryId?: string;
    anchor?: QueuedEditAnchor;
    onlyIfBusy?: boolean;
  }): Promise<ReinsertQueueItemResult> {
    return reinsertQueueItemImpl.call(this as unknown as ConversationServiceInternal, input);
  }

  async cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return cancelQueueItemImpl.call(this as unknown as ConversationServiceInternal, conversationId, submissionId);
  }

  async clearQueueEditDraft(conversationId: string): Promise<boolean> {
    return clearQueueEditDraftImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  async transcript(conversationId: string, limit = TRANSCRIPT_LIMIT): Promise<ThreadEntry[]> {
    return transcriptImpl.call(this as unknown as ConversationServiceInternal, conversationId, limit);
  }

  async transcriptWindow(
    conversationId: string,
    limit = TRANSCRIPT_LIMIT,
    options?: { sliceBySeq?: boolean; unit?: 'entry' | 'visible' },
  ): Promise<{ entries: ThreadEntry[]; truncated: boolean; resumeCursor?: Cursor | null; cut?: boolean }> {
    return transcriptWindowImpl.call(this as unknown as ConversationServiceInternal, conversationId, limit, options);
  }

  async transcriptForTask(conversationId: string, boardTaskId: string, limit = 200): Promise<ThreadEntry[]> {
    return transcriptForTaskImpl.call(this as unknown as ConversationServiceInternal, conversationId, boardTaskId, limit);
  }

  taskConversationId(conversationId: string, boardTaskId: string): string {
    return taskConversationIdImpl.call(this as unknown as ConversationServiceInternal, conversationId, boardTaskId);
  }

  async transcriptPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor; unit?: 'entry' | 'visible' },
  ): Promise<{ ok: true; page: TranscriptPage } | { ok: false; reason: 'conversation' }> {
    return transcriptPageImpl.call(this as unknown as ConversationServiceInternal, conversationId, options);
  }

  async topicStartSeq(conversationId: string): Promise<number | null> {
    return topicStartSeqImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  async specEntry(conversationId: string, boardTaskId?: string, requestedConversationId?: string): Promise<ThreadEntry | null> {
    return specEntryImpl.call(this as unknown as ConversationServiceInternal, conversationId, boardTaskId, requestedConversationId);
  }

  async cursorBefore(conversationId: string, entryId: string): Promise<Cursor | null> {
    return cursorBeforeImpl.call(this as unknown as ConversationServiceInternal, conversationId, entryId);
  }

  async historyPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor; around?: string; range?: { fromSeq: number; toSeq: number } },
  ): Promise<{ ok: true; page: HistoryPage } | { ok: false; reason: 'conversation' | 'entry' }> {
    return historyPageImpl.call(this as unknown as ConversationServiceInternal, conversationId, options);
  }

  async topics(conversationId: string, maxRecords?: number): Promise<TopicsResult> {
    return topicsImpl.call(this as unknown as ConversationServiceInternal, conversationId, maxRecords);
  }

  async topicsPage(
    conversationId: string,
    options: { limit?: number; cursor?: string; maxRecords?: number; q?: string } = {},
  ): Promise<TopicsPageResult> {
    return topicsPageImpl.call(this as unknown as ConversationServiceInternal, conversationId, options);
  }

  async liveState(conversationId: string): Promise<LiveStateView> {
    return liveStateImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  private async pendingQueueEditOf(conversationId: string): Promise<PendingQueueEditView | undefined> {
    return pendingQueueEditOfImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  unsubscribe(conversationId: string): void {
    return unsubscribeImpl.call(this as unknown as ConversationServiceInternal, conversationId);
  }

  subscribe(conversationId: string, listener?: ThreadListener): () => void {
    return subscribeImpl.call(this as unknown as ConversationServiceInternal, conversationId, listener);
  }

  private liveFrom(view: ConversationView, todosDoc?: TodosDoc): LiveStateView {
    return liveFromImpl.call(this as unknown as ConversationServiceInternal, view, todosDoc);
  }

  private indexEntry(conversationId: string, record: EntryRecord): IndexEntryOutcome {
    return indexEntryImpl.call(this as unknown as ConversationServiceInternal, conversationId, record);
  }
}
