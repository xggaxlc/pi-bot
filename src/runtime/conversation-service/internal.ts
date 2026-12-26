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
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import type { AcpSystemInput, AcpWorkerTurnInput, AcpWorkerTurnOutcome } from '../acp-direct-chat.js';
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
import type { AcpDirectSendInput } from '../acp-direct-chat.js';
import type { ConversationQueue } from '../conversation-queue.js';
import type { ConversationServiceDeps } from './types.js';
import type { AcpDirectChatRunner } from '../acp-direct-chat.js';

/**
 * Sibling-module view of ConversationService. Methods that moved out of the class body
 * keep the original statements and still run with the service instance as `this`.
 * Not part of the public entry (`conversation-service.ts` does not re-export this).
 */
export interface ConversationServiceInternal {
  readonly deps: ConversationServiceDeps;
  commitObserverDetach: (() => void) | undefined;
  readonly observedRunning: Map<string, 'running' | 'waiting'>;
  readonly queue: ConversationQueue;
  readonly acpDirect: AcpDirectChatRunner;

  startCommitObserver(): void;

  stopCommitObserver(): void;

  seedThreadIndex(
    conversationId: string,
    memoryDb: {
        indexedEntries(conversationId: string): ReadonlySet<string>;
        recallSeedHead(conversationId: string): number | undefined;
        setRecallSeedHead(conversationId: string, entryId: number): void;
      },
  ): Promise<'scanned' | 'skipped' | 'more'>;

  oldestEntryId(conversationId: string): Promise<number | undefined>;

  whoIs(conversationId: string): Promise<{ bot: BotConfig; thread: ThreadDoc | undefined }>;

  initThread(
    tx: Tx,
    conversationId: ConversationId,
    init: { botId: string; kind: 'dm' | 'task' | 'group'; title: string; taskId?: string; depth?: number },
  ): Promise<void>;

  ensureDmThread(botId: string): Promise<Conversation>;

  createTaskWorkerConversation(
    input: {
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
    },
  ): Promise<{ conversationId: string; created: boolean }>;

  listThreads(botId?: string): Promise<Array<{ conversationId: string; botId: string; archived: boolean }>>;

  thread(conversationId: string): Promise<{ botId: string } | undefined>;

  dmActivities(limit?: number): Promise<DmActivity[]>;

  dmActivity(conversationId: string, botId: string, limit?: number): Promise<DmActivity>;

  archiveThread(conversationId: string, archived: boolean): Promise<void>;

  resetThread(conversationId: string, handoff?: string): Promise<void>;

  updateTodos(
    conversationId: string,
    input: { action: TodoUpdateAction; id?: string },
  ): Promise<{ ok: true; todos: TodoItemView[] } | { ok: false; status: 404 | 400; code: string; message: string }>;

  sendUserMessage(
    input: {
      botId: string;
      text: string;
      mode?: 'steer' | 'followUp' | 'interrupt';
      threadId?: string;
      files?: IncomingFile[];
      stagedUploads?: string[];
      existingAttachments?: ExistingAttachmentRef[];
      replyToEntryId?: string;
      clientSubmissionId?: string;
    },
  ): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }>;

  buildAcpDirectSendInput(
    conversation: Conversation,
    conversationId: string,
    bot: BotConfig,
    text: string,
    prepared: {
        entry: JsonValue;
        saved: SavedAttachment[];
        savedPaths: string[];
        attachments: ThreadAttachment[];
        expandedText?: string;
      },
    reply?: MessageReply,
    activeSwarmNoteOverride?: string,
  ): Omit<AcpDirectSendInput, 'mode'>;

  prepareUserInput(
    botId: string,
    text: string,
    files: IncomingFile[],
    reply?: MessageReply,
    stagedUploads?: readonly string[],
    options?: {
      skipModelExpansion?: boolean;
      skipAcpSlashExpansion?: boolean;
      existingAttachments?: readonly ExistingAttachmentRef[];
      clientSubmissionId?: string;
      extraPrefix?: string;
    },
  ): Promise<{
      content: UserContent;
      entry: JsonValue;
      saved: SavedAttachment[];
      savedPaths: string[];
      attachments: ThreadAttachment[];
      expandedText?: string;
    }>;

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

  isBotDm(botId: string, conversationId: string): Promise<boolean>;

  queuedUserMessageCount(conversationId: string): Promise<number>;

  writeSystemNote(conversation: Conversation, text: string): Promise<void>;

  abortThread(conversationId: string): Promise<void>;

  noteInterruptedHandoffs(
    conversation: Conversation,
    interrupted: BoardTask[],
    context: Context,
  ): Promise<void>;

  isInterruptingQueue(conversationId: string): boolean;

  isRecovering(conversationId: string): boolean;

  deliverAcpBotMessage(input: Omit<AcpSystemInput, 'origin' | 'sessionKind'>): void;

  deliverAcpReceipt(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void;

  deliverAcpTaskMessage(
    input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' },
  ): Promise<'steered' | 'queued' | 'interrupted' | 'cancelled'>;

  deliverAcpSubagentMessage(
    input: Omit<AcpSystemInput, 'origin' | 'sessionKind'> & { origin?: 'user' | 'bot' },
  ): Promise<'steered' | 'queued' | 'interrupted' | 'cancelled'>;

  deliverAcpRoutineWake(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): void;

  deliverAcpSecretAnswer(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): Promise<void>;

  deliverAcpWebhookBatch(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): Promise<void>;
  deliverAcpKernelChannelMessage(input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'>): { accepted: boolean };
  deliverAcpPersistedWake(input: Omit<AcpSystemInput, 'mode' | 'origin'> & { sourceKind: string; sourceId: string }): Promise<void>;

  deliverAcpFollowUpWake(
    input: Omit<AcpSystemInput, 'mode' | 'origin' | 'sessionKind'> & { sessionKind?: AcpBridgeSessionKind },
  ): Promise<void>;

  recoverAcpPendingWakes(): Promise<{ recovered: number; deduped: number; settled: number; failed: number }>;

  stopAcpForShutdown(): Promise<void>;

  runAcpWorkerTurn(input: AcpWorkerTurnInput): Promise<AcpWorkerTurnOutcome>;

  abortAcpIfActive(conversationId: string, options?: { clearQueue?: boolean }): Promise<void>;

  hasActiveAcpRun(conversationId: string): boolean;

  runWithRecovery<T>(conversationId: string, fn: () => Promise<T>): Promise<T>;

  snapshotQueuedInputs(conversationId: string): Promise<QueuedInput[]>;

  promoteThenSubmit(
    conversationId: string,
    submitPriority: () => Promise<void>,
    options?: { shouldWithdraw?: WithdrawPredicate },
  ): Promise<void>;

  promoteExistingSubmission(
    conversationId: string,
    submissionId: string,
    options?: { shouldWithdraw?: WithdrawPredicate },
  ): Promise<void>;

  isAcpQueueId(conversationId: string, submissionId: string): boolean;

  steerQueueItem(conversationId: string, submissionId: string): Promise<boolean>;

  interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean>;

  editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: QueueImageFilterOptions,
  ): Promise<boolean>;

  beginEditQueueItem(conversationId: string, submissionId: string): Promise<BeginEditQueueItemResult>;

  reinsertQueueItem(
    input: {
      conversationId: string;
      text: string;
      mode?: 'steer' | 'followUp';
      existingAttachments?: ExistingAttachmentRef[];
      stagedUploads?: string[];
      replyToEntryId?: string;
      anchor?: QueuedEditAnchor;
      onlyIfBusy?: boolean;
    },
  ): Promise<ReinsertQueueItemResult>;

  cancelQueueItem(conversationId: string, submissionId: string): Promise<boolean>;

  clearQueueEditDraft(conversationId: string): Promise<boolean>;

  transcript(conversationId: string, limit?: number): Promise<ThreadEntry[]>;

  transcriptWindow(
    conversationId: string,
    limit?: number,
    options?: { sliceBySeq?: boolean },
  ): Promise<{ entries: ThreadEntry[]; truncated: boolean; resumeCursor?: Cursor | null }>;

  transcriptForTask(conversationId: string, boardTaskId: string, limit?: number): Promise<ThreadEntry[]>;

  taskConversationId(conversationId: string, boardTaskId: string): string;

  transcriptPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor },
  ): Promise<{ ok: true; page: TranscriptPage } | { ok: false; reason: 'conversation' }>;

  topicStartSeq(conversationId: string): Promise<number | null>;

  specEntry(
    conversationId: string,
    boardTaskId?: string,
    requestedConversationId?: string,
  ): Promise<ThreadEntry | null>;

  cursorBefore(conversationId: string, entryId: string): Promise<Cursor | null>;

  historyPage(
    conversationId: string,
    options: { limit: number; cursor?: Cursor; around?: string },
  ): Promise<{ ok: true; page: HistoryPage } | { ok: false; reason: 'conversation' | 'entry' }>;

  topics(conversationId: string, maxRecords?: number): Promise<TopicsResult>;

  topicsPage(
    conversationId: string,
    options?: { limit?: number; cursor?: string; maxRecords?: number; q?: string },
  ): Promise<TopicsPageResult>;

  liveState(conversationId: string): Promise<LiveStateView>;

  pendingQueueEditOf(conversationId: string): Promise<PendingQueueEditView | undefined>;

  unsubscribe(conversationId: string): void;

  subscribe(conversationId: string, listener?: ThreadListener): () => void;

  liveFrom(view: ConversationView, todosDoc?: TodosDoc): LiveStateView;

  indexEntry(conversationId: string, record: EntryRecord): IndexEntryOutcome;
}
