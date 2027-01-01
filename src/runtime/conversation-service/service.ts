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
import type { BackgroundJobView } from '../../contracts/background-jobs.js';
import type { FollowUpView } from '../../contracts/followup.js';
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
import type { ConversationServiceState } from './internal.js';
import {
  createLiveExtrasCache,
  enrichAcpLive,
  noteBackgroundJobsChanged as noteBackgroundJobsChangedImpl,
  noteFollowUpsChanged as noteFollowUpsChangedImpl,
  releaseLiveExtrasIfIdle,
} from './live-extras.js';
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
  deliverAcp as deliverAcpImpl,
  deliverAcpBotMessage as deliverAcpBotMessageImpl,
  deliverAcpWorkAnswer as deliverAcpWorkAnswerImpl,
  deliverAcpReceipt as deliverAcpReceiptImpl,
  deliverAcpTaskMessage as deliverAcpTaskMessageImpl,
  deliverAcpSubagentMessage as deliverAcpSubagentMessageImpl,
  deliverAcpRoutineWake as deliverAcpRoutineWakeImpl,
  deliverAcpSecretAnswer as deliverAcpSecretAnswerImpl,
  createAcpPendingWakeHooks,
  deliverAcpKernelChannelMessage as deliverAcpKernelChannelMessageImpl,
  deliverAcpPersistedWake as deliverAcpPersistedWakeImpl,
  deliverAcpFollowUpWake as deliverAcpFollowUpWakeImpl,
  deliverAcpBgJobDone as deliverAcpBgJobDoneImpl,
  recoverAcpPendingWakes as recoverAcpPendingWakesImpl,
  stopAcpForShutdown as stopAcpForShutdownImpl,
  runAcpWorkerTurn as runAcpWorkerTurnImpl,
  abortAcpIfActive as abortAcpIfActiveImpl,
  hasActiveAcpRun as hasActiveAcpRunImpl,
  type AcpDeliveryInputMap,
  type AcpDeliveryKind,
  type AcpDeliveryResultMap,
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
  private readonly observedRunning = new Map<string, 'running' | 'waiting'>();
  private readonly queue: ConversationQueue;
  private readonly acpDirect: AcpDirectChatRunner;
  private readonly liveExtras = createLiveExtrasCache();
  private readonly state: ConversationServiceState;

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
        if (sub && sub.listeners.size > 0) {
          const enriched = enrichAcpLive(this.state, cid, live);
          for (const target of sub.listeners) {
            try {
              target.onLive(enriched);
            } catch (error) {
              log.warn(`ACP direct live listener failed for ${cid}`, error);
            }
          }
        }
        if (!live.running) {
          releaseLiveExtrasIfIdle(this.state, cid);
        }
      },
    });
    this.state = {
      deps,
      commitObserverDetach: undefined,
      observedRunning: this.observedRunning,
      queue: this.queue,
      acpDirect: this.acpDirect,
      liveExtras: this.liveExtras,
    };
  }

  startCommitObserver(): void {
    return startCommitObserverImpl(this.state);
  }

  stopCommitObserver(): void {
    return stopCommitObserverImpl(this.state);
  }

  noteFollowUpsChanged(conversationId: string, followUps: readonly FollowUpView[]): void {
    noteFollowUpsChangedImpl(this.state, conversationId, followUps);
  }

  noteBackgroundJobsChanged(conversationId: string, jobs: readonly BackgroundJobView[]): void {
    noteBackgroundJobsChangedImpl(this.state, conversationId, jobs);
  }

  async seedThreadIndex(
    conversationId: string,
    memoryDb: {
      indexedEntries(conversationId: string): ReadonlySet<string>;
      recallSeedHead(conversationId: string): number | undefined;
      setRecallSeedHead(conversationId: string, entryId: number): void;
    },
  ): Promise<'scanned' | 'skipped' | 'more'> {
    return seedThreadIndexImpl(this.state, conversationId, memoryDb);
  }

  /**
   * Oldest entry id of a conversation (one-entry ascending page), for the one-time full-history backfill check.
   * `undefined` for an unknown conversation; other read failures propagate so the pass can retry next boot.
   */
  async oldestEntryId(conversationId: string): Promise<number | undefined> {
    return oldestEntryIdImpl(this.state, conversationId);
  }

  async whoIs(conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }> {
    return whoIsImpl(this.state, conversationId);
  }

  async initThread(tx: Tx, conversationId: ConversationId, init: { botId: string; kind: 'dm' | 'task' | 'group'; title: string; taskId?: string; depth?: number }): Promise<void> {
    return initThreadImpl(this.state, tx, conversationId, init);
  }

  async ensureDmThread(botId: string): Promise<Conversation> {
    return ensureDmThreadImpl(this.state, botId);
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
    return createTaskWorkerConversationImpl(this.state, input);
  }

  async listThreads(botId?: string) {
    return listThreadsImpl(this.state, botId);
  }

  async thread(conversationId: string) {
    return threadImpl(this.state, conversationId);
  }

  async dmActivities(limit = 30): Promise<DmActivity[]> {
    return dmActivitiesImpl(this.state, limit);
  }

  async dmActivity(conversationId: string, botId: string, limit = 30): Promise<DmActivity> {
    return dmActivityImpl(this.state, conversationId, botId, limit);
  }

  async archiveThread(conversationId: string, archived: boolean): Promise<void> {
    return archiveThreadImpl(this.state, conversationId, archived);
  }

  async resetThread(conversationId: string, handoff?: string): Promise<void> {
    return resetThreadImpl(this.state, conversationId, handoff);
  }

  async updateTodos(
    conversationId: string,
    input: { action: TodoUpdateAction; id?: string },
  ): Promise<{ ok: true; todos: TodoItemView[] } | { ok: false; status: 404 | 400; code: string; message: string }> {
    return updateTodosImpl(this.state, conversationId, input);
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
    return sendUserMessageImpl(this.state, input);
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
    return buildAcpDirectSendInputImpl(this.state, conversation, conversationId, bot, text, prepared, reply, activeSwarmNoteOverride);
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
    return prepareUserInputImpl(this.state, botId, text, files, reply, stagedUploads, options);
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

  async isBotDm(botId: string, conversationId: string): Promise<boolean> {
    return isBotDmImpl(this.state, botId, conversationId);
  }

  async queuedUserMessageCount(conversationId: string): Promise<number> {
    return queuedUserMessageCountImpl(this.state, conversationId);
  }

  async writeSystemNote(conversation: Conversation, text: string): Promise<void> {
    return writeSystemNoteImpl(this.state, conversation, text);
  }

  async abortThread(conversationId: string): Promise<void> {
    return abortThreadImpl(this.state, conversationId);
  }

  async noteInterruptedHandoffs(
    conversation: Conversation,
    interrupted: BoardTask[],
    context: Context,
  ): Promise<void> {
    return noteInterruptedHandoffsImpl(this.state, conversation, interrupted, context);
  }

  isInterruptingQueue(conversationId: string): boolean {
    return isInterruptingQueueImpl(this.state, conversationId);
  }

  isRecovering(conversationId: string): boolean {
    return isRecoveringImpl(this.state, conversationId);
  }

  /** Unified typed ACP delivery entrypoint delegating to `acp-delivery-dispatcher`. */
  deliverAcp<K extends AcpDeliveryKind>(kind: K, input: AcpDeliveryInputMap[K]): AcpDeliveryResultMap[K] {
    return deliverAcpImpl(this.state, kind, input);
  }

  deliverAcpBotMessage(input: Omit<AcpSystemInput, 'origin' | 'sessionKind'>): void {
    return deliverAcpBotMessageImpl(this.state, input);
  }

  deliverAcpWorkAnswer(
    input: Omit<AcpSystemInput, 'origin' | 'mode' | 'sessionKind'> & { sessionKind: AcpBridgeSessionKind },
  ): void {
    return deliverAcpWorkAnswerImpl(this.state, input);
  }

  deliverAcpReceipt(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
    return deliverAcpReceiptImpl(this.state, input);
  }

  async deliverAcpTaskMessage(input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' }): Promise<'steered' | 'queued' | 'interrupted' | 'cancelled'> {
    return await deliverAcpTaskMessageImpl(this.state, input);
  }

  async deliverAcpSubagentMessage(input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' }): Promise<'steered' | 'queued' | 'interrupted' | 'cancelled'> {
    return await deliverAcpSubagentMessageImpl(this.state, input);
  }

  deliverAcpRoutineWake(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void {
    return deliverAcpRoutineWakeImpl(this.state, input);
  }

  async deliverAcpSecretAnswer(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): Promise<void> {
    return await deliverAcpSecretAnswerImpl(this.state, input);
  }

  deliverAcpKernelChannelMessage(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): { accepted: boolean } {
    return deliverAcpKernelChannelMessageImpl(this.state, input);
  }

  async deliverAcpPersistedWake(
    input: Omit<AcpSystemInput, 'mode' | 'origin'> & { sourceKind: string; sourceId: string },
  ): Promise<void> {
    return await deliverAcpPersistedWakeImpl(this.state, input);
  }

  async deliverAcpFollowUpWake(
    input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'> & { sessionKind?: AcpBridgeSessionKind },
  ): Promise<void> {
    return await deliverAcpFollowUpWakeImpl(this.state, input);
  }

  async deliverAcpBgJobDone(
    input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'> & { sessionKind?: AcpBridgeSessionKind },
  ): Promise<void> {
    return await deliverAcpBgJobDoneImpl(this.state, input);
  }

  async recoverAcpPendingWakes(): Promise<{ recovered: number; deduped: number; settled: number; failed: number }> {
    return await recoverAcpPendingWakesImpl(this.state);
  }

  async stopAcpForShutdown(): Promise<void> {
    await stopAcpForShutdownImpl(this.state);
  }

  async runAcpWorkerTurn(input: AcpWorkerTurnInput): Promise<AcpWorkerTurnOutcome> {
    return runAcpWorkerTurnImpl(this.state, input);
  }

  async abortAcpIfActive(conversationId: string, options?: { clearQueue?: boolean }): Promise<void> {
    return abortAcpIfActiveImpl(this.state, conversationId, options);
  }

  hasActiveAcpRun(conversationId: string): boolean {
    return hasActiveAcpRunImpl(this.state, conversationId);
  }

  async runWithRecovery<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    return runWithRecoveryImpl(this.state, conversationId, fn);
  }

  async snapshotQueuedInputs(conversationId: string): Promise<QueuedInput[]> {
    return snapshotQueuedInputsImpl(this.state, conversationId);
  }

  async promoteThenSubmit(
    conversationId: string,
    submitPriority: () => Promise<void>,
    options: { shouldWithdraw?: WithdrawPredicate } = {},
  ): Promise<void> {
    return promoteThenSubmitImpl(this.state, conversationId, submitPriority, options);
  }

  async promoteExistingSubmission(
    conversationId: string,
    submissionId: string,
    options: { shouldWithdraw?: WithdrawPredicate } = {},
  ): Promise<void> {
    return promoteExistingSubmissionImpl(this.state, conversationId, submissionId, options);
  }

  private isAcpQueueId(conversationId: string, submissionId: string): boolean {
    return isAcpQueueIdImpl(this.state, conversationId, submissionId);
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
    options?: QueueImageFilterOptions,
  ): Promise<boolean> {
    return editQueueItemImpl(this.state, conversationId, submissionId, text, options);
  }

  async beginEditQueueItem(conversationId: string, submissionId: string): Promise<BeginEditQueueItemResult> {
    return beginEditQueueItemImpl(this.state, conversationId, submissionId);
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
    return reinsertQueueItemImpl(this.state, input);
  }

  async cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return cancelQueueItemImpl(this.state, conversationId, submissionId);
  }

  async clearQueueEditDraft(conversationId: string): Promise<boolean> {
    return clearQueueEditDraftImpl(this.state, conversationId);
  }

  async transcript(conversationId: string, limit = TRANSCRIPT_LIMIT): Promise<ThreadEntry[]> {
    return transcriptImpl(this.state, conversationId, limit);
  }

  async transcriptWindow(
    conversationId: string,
    limit = TRANSCRIPT_LIMIT,
    options?: { sliceBySeq?: boolean; unit?: 'entry' | 'visible' },
  ): Promise<{ entries: ThreadEntry[]; truncated: boolean; resumeCursor?: Cursor | null; cut?: boolean }> {
    return transcriptWindowImpl(this.state, conversationId, limit, options);
  }

  async transcriptForTask(conversationId: string, boardTaskId: string, limit = 200): Promise<ThreadEntry[]> {
    return transcriptForTaskImpl(this.state, conversationId, boardTaskId, limit);
  }

  taskConversationId(conversationId: string, boardTaskId: string): string {
    return taskConversationIdImpl(this.state, conversationId, boardTaskId);
  }

  async transcriptPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor; unit?: 'entry' | 'visible' },
  ): Promise<{ ok: true; page: TranscriptPage } | { ok: false; reason: 'conversation' }> {
    return transcriptPageImpl(this.state, conversationId, options);
  }

  async topicStartSeq(conversationId: string): Promise<number | null> {
    return topicStartSeqImpl(this.state, conversationId);
  }

  async specEntry(conversationId: string, boardTaskId?: string, requestedConversationId?: string): Promise<ThreadEntry | null> {
    return specEntryImpl(this.state, conversationId, boardTaskId, requestedConversationId);
  }

  async cursorBefore(conversationId: string, entryId: string): Promise<Cursor | null> {
    return cursorBeforeImpl(this.state, conversationId, entryId);
  }

  async historyPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor; around?: string; range?: { fromSeq: number; toSeq: number } },
  ): Promise<{ ok: true; page: HistoryPage } | { ok: false; reason: 'conversation' | 'entry' }> {
    return historyPageImpl(this.state, conversationId, options);
  }

  async topics(conversationId: string, maxRecords?: number): Promise<TopicsResult> {
    return topicsImpl(this.state, conversationId, maxRecords);
  }

  async topicsPage(
    conversationId: string,
    options: { limit?: number; cursor?: string; maxRecords?: number; q?: string } = {},
  ): Promise<TopicsPageResult> {
    return topicsPageImpl(this.state, conversationId, options);
  }

  async liveState(conversationId: string): Promise<LiveStateView> {
    return liveStateImpl(this.state, conversationId);
  }

  private async pendingQueueEditOf(conversationId: string): Promise<PendingQueueEditView | undefined> {
    return pendingQueueEditOfImpl(this.state, conversationId);
  }

  unsubscribe(conversationId: string): void {
    return unsubscribeImpl(this.state, conversationId);
  }

  subscribe(conversationId: string, listener?: ThreadListener): () => void {
    return subscribeImpl(this.state, conversationId, listener);
  }

  private liveFrom(view: ConversationView, todosDoc?: TodosDoc): LiveStateView {
    return liveFromImpl(this.state, view, todosDoc);
  }

  private indexEntry(conversationId: string, record: EntryRecord): IndexEntryOutcome {
    return indexEntryImpl(this.state, conversationId, record);
  }
}
