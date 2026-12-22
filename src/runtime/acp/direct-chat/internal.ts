import type { Conversation } from '@earendil-works/pi-durable';
import type {
  BeginEditQueueItemResult,
  LiveStateView,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
  ThreadAttachment,
} from '../../../contracts/thread.js';
import type { BotConfig } from '../../../domain/types.js';
import type {
  AcpPlatformBridge,
  AcpBridgeSessionKind,
} from '../../acp-platform-bridge.js';
import type { AcpClientManager } from '../../acp-manager.js';
import type { QueueImageFilterOptions } from '../../conversation-queue.js';
import type { AcpStreamProjector } from '../stream-projector.js';
import type {
  PendingDirectMessage,
  ActiveDirectConversation,
  DirectTurnResult,
  AcpAbortOptions,
  AcpDirectChatRunnerDeps,
  AcpDirectSendInput,
  AcpPendingWakeRef,
  AcpPersistedWakeInput,
  AcpSystemInput,
  AcpWorkerTurnInput,
  AcpWorkerTurnOutcome,
} from './types.js';

/**
 * Sibling-module view of AcpDirectChatRunner. Methods that moved out of the class
 * keep the original statements and still run with the runner instance as `this`.
 * Not part of the public entry (`direct-chat.ts` does not re-export this).
 */
export interface AcpDirectChatRunnerInternal {
  readonly deps: AcpDirectChatRunnerDeps;
  readonly manager: AcpClientManager;
  readonly bridge?: AcpPlatformBridge;
  readonly runs: Map<string, ActiveDirectConversation>;
  readonly sessionIds: Map<string, string>;
  readonly wakeRetryAttempts: Map<string, number>;
  readonly wakeRetryTimers: Map<string, { timer: ReturnType<typeof setTimeout>; ref: AcpPendingWakeRef }>;
  disposed: boolean;
  readonly projector: AcpStreamProjector;
  readonly unhookCleanup: () => void;

  resolveWorkingDir(bot: BotConfig, agentId: string, cwdOverride?: string): string;

  readStoredSessionId(conversationId: string): Promise<string | undefined>;

  persistSessionId(conversationId: string, sessionId: string | undefined): Promise<void>;

  getLiveState(conversationId: string): LiveStateView | undefined;

  hasActiveRun(conversationId: string): boolean;

  hasQueueItem(conversationId: string, submissionId: string): boolean;

  queuedUserMessageCount(conversationId: string): number;

  trySteerActiveTurn(
    conversationId: string,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
  ): Promise<boolean>;

  trySteerDirectInput(
    conversationId: string,
    item: PendingDirectMessage,
  ): Promise<'steered' | 'cancelled' | 'fallback'>;

  steerQueueItem(conversationId: string, submissionId: string): Promise<boolean>;

  beginEditQueueItem(conversationId: string, submissionId: string): Promise<BeginEditQueueItemResult>;

  reinsertEditedMessage(
    input: AcpDirectSendInput & { anchor?: QueuedEditAnchor; onlyIfBusy?: boolean },
  ): Promise<ReinsertQueueItemResult>;

  cancelQueueItem(conversationId: string, submissionId: string): boolean;

  editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: QueueImageFilterOptions,
  ): boolean;

  syncDeferredEntry(
    item: PendingDirectMessage,
    text: string,
    attachments?: ThreadAttachment[],
  ): void;

  interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean>;

  enqueueTurn(
    conversation: Conversation,
    conversationId: string,
    bot: BotConfig,
    item: PendingDirectMessage,
    mode: 'steer' | 'followUp' | 'interrupt' | undefined,
    sessionKind: AcpBridgeSessionKind,
    taskId?: string,
  ): ActiveDirectConversation;

  sendMessage(
    input: AcpDirectSendInput,
  ): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }>;

  enqueueSystemInput(input: AcpSystemInput): { conversationId: string; submissionId: string };

  completePersistedWake(ref: AcpPendingWakeRef, at?: number): void;

  discardPersistedWake(item: PendingDirectMessage, reason: string, disposition?: 'cancel' | 'fail'): void;

  recordPersistedWakeError(ref: AcpPendingWakeRef, error: unknown): void;

  handlePersistedWakeWriteError(run: ActiveDirectConversation, item: PendingDirectMessage, error: unknown, retryOnFailure: boolean): void;

  schedulePersistedWakeRetry(ref: AcpPendingWakeRef, error: unknown): void;

  clearWakeRetryTimersOnly(): void;

  discardPendingWakeRetriesForConversation(conversationId: string, reason: string): void;

  isPersistedWakeActionable(ref: AcpPendingWakeRef): boolean;

  enqueuePersistedWake(
    input: AcpPersistedWakeInput,
  ): Promise<{ conversationId: string; submissionId: string; deduped?: boolean }>;

  recoverPendingWakes(): Promise<{ recovered: number; deduped: number; settled: number; failed: number }>;

  deliverSystemInput(
    input: AcpSystemInput,
  ): Promise<{ conversationId: string; submissionId: string; delivery: 'steered' | 'queued' | 'interrupted' | 'cancelled' }>;

  runWorkerTurn(input: AcpWorkerTurnInput): Promise<AcpWorkerTurnOutcome>;

  resolveTurnWaiters(run: ActiveDirectConversation): void;

  drainLoop(conversationId: string, run: ActiveDirectConversation): Promise<void>;

  writeDeferredEntry(
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
    retryOnFailure?: boolean,
  ): Promise<void>;

  recordCancelledNote(run: ActiveDirectConversation, returnText?: string): Promise<DirectTurnResult>;

  executeOneTurn(
    conversationId: string,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
    abortController: AbortController,
  ): Promise<DirectTurnResult>;

  abort(conversationId: string, options?: AcpAbortOptions): Promise<void>;

  resetSession(conversationId: string, bot: BotConfig): Promise<void>;

  abortAll(): Promise<void>;

  dispose(): void;
}
