import type { Conversation } from '@earendil-works/pi-durable';
import type {
  BeginEditQueueItemResult,
  LiveStateView,
  QueuedEditAnchor,
  ReinsertQueueItemResult,
  ThreadAttachment,
} from '../../../contracts/thread.js';
import type { BotConfig } from '../../../domain/types.js';
import {
  AcpPlatformBridge,
  type AcpBridgeSessionKind,
} from '../../acp-platform-bridge.js';
import {
  AcpClientManager,
  globalAcpManager,
  registerAcpAuthCleanupHooks,
} from '../../acp-manager.js';
import type { QueueImageFilterOptions } from '../../conversation-queue.js';
import { AcpStreamProjector } from '../stream-projector.js';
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
import type { AcpDirectChatRunnerInternal } from './internal.js';
import {
  resolveWorkingDir as resolveWorkingDirImpl,
  readStoredSessionId as readStoredSessionIdImpl,
  persistSessionId as persistSessionIdImpl,
  abort as abortImpl,
  resetSession as resetSessionImpl,
  abortAll as abortAllImpl,
  dispose as disposeImpl,
} from './session.js';
import {
  getLiveState as getLiveStateImpl,
  hasActiveRun as hasActiveRunImpl,
  hasQueueItem as hasQueueItemImpl,
  queuedUserMessageCount as queuedUserMessageCountImpl,
  trySteerActiveTurn as trySteerActiveTurnImpl,
  trySteerDirectInput as trySteerDirectInputImpl,
  steerQueueItem as steerQueueItemImpl,
  beginEditQueueItem as beginEditQueueItemImpl,
  reinsertEditedMessage as reinsertEditedMessageImpl,
  cancelQueueItem as cancelQueueItemImpl,
  editQueueItem as editQueueItemImpl,
  syncDeferredEntry as syncDeferredEntryImpl,
  interruptQueueItem as interruptQueueItemImpl,
  enqueueTurn as enqueueTurnImpl,
} from './queue.js';
import {
  completePersistedWake as completePersistedWakeImpl,
  discardPersistedWake as discardPersistedWakeImpl,
  recordPersistedWakeError as recordPersistedWakeErrorImpl,
  handlePersistedWakeWriteError as handlePersistedWakeWriteErrorImpl,
  schedulePersistedWakeRetry as schedulePersistedWakeRetryImpl,
  clearWakeRetryTimersOnly as clearWakeRetryTimersOnlyImpl,
  discardPendingWakeRetriesForConversation as discardPendingWakeRetriesForConversationImpl,
  isPersistedWakeActionable as isPersistedWakeActionableImpl,
  enqueuePersistedWake as enqueuePersistedWakeImpl,
  recoverPendingWakes as recoverPendingWakesImpl,
} from './pending-wakes.js';
import {
  sendMessage as sendMessageImpl,
  enqueueSystemInput as enqueueSystemInputImpl,
  deliverSystemInput as deliverSystemInputImpl,
  runWorkerTurn as runWorkerTurnImpl,
  resolveTurnWaiters as resolveTurnWaitersImpl,
  drainLoop as drainLoopImpl,
  writeDeferredEntry as writeDeferredEntryImpl,
  recordCancelledNote as recordCancelledNoteImpl,
  executeOneTurn as executeOneTurnImpl,
} from './turns.js';

export class AcpDirectChatRunner {
  private readonly manager: AcpClientManager;
  private readonly bridge?: AcpPlatformBridge;
  private readonly runs = new Map<string, ActiveDirectConversation>();
  private readonly sessionIds = new Map<string, string>();
  private readonly wakeRetryAttempts = new Map<string, number>();
  private readonly wakeRetryTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; ref: AcpPendingWakeRef }>();
  private disposed = false;
  private readonly projector: AcpStreamProjector;
  private readonly unhookCleanup: () => void;

  constructor(private readonly deps: AcpDirectChatRunnerDeps) {
    this.manager = deps.manager ?? globalAcpManager;
    this.projector = new AcpStreamProjector({
      onLiveUpdate: deps.onLiveUpdate,
      onConversationContextTokens: deps.onConversationContextTokens,
      isCurrentRun: (conversationId, run) => this.runs.get(conversationId) === run,
    });
    this.bridge = deps.services
      ? new AcpPlatformBridge(deps.services, {
          onRoutineComplete: (conversationId, completion) => {
            const active = this.runs.get(conversationId);
            if (active) active.routineCompletion = completion;
          },
          // `send_file` 的相对路径根要与智能体自己的 cwd 一致，所以桥得读同一份 `acp.json`。
          ...(deps.customAcpPath ? { acpConfigPath: deps.customAcpPath } : {}),
        })
      : undefined;
    this.unhookCleanup = registerAcpAuthCleanupHooks({
      onCloseAll: () => {
        void this.abortAll();
      },
    });
  }

  /**
   * 外部智能体在哪个目录里跑（P0 边界）：默认是 Bot 自己的工作区；配置了 `cwd` 就必须
   * **在平台数据目录（`~/.pi-bot`）之外**——唯一的例外是本 Bot 自己的工作区。
   *
   * 以前只挡 `secrets/` 和 `auth.json`，于是 `cwd` 指到别的 Bot 的 home、`bots/`、`runtime.db` 所在目录，
   * 都能把平台的配置、会话库和别的 Bot 的记忆摊给外部进程。这里按目录前缀判（含真身，符号链接绕不过去），
   * 不存在 / 不是目录也直接报错，不做「悄悄换成工作区」的降级。
   */
  private resolveWorkingDir(bot: BotConfig, agentId: string, cwdOverride?: string): string {
    return resolveWorkingDirImpl.call(this as unknown as AcpDirectChatRunnerInternal, bot, agentId, cwdOverride);
  }

  private async readStoredSessionId(conversationId: string): Promise<string | undefined> {
    return readStoredSessionIdImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId);
  }

  private async persistSessionId(conversationId: string, sessionId: string | undefined): Promise<void> {
    return persistSessionIdImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, sessionId);
  }

  getLiveState(conversationId: string): LiveStateView | undefined {
    return getLiveStateImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId);
  }

  hasActiveRun(conversationId: string): boolean {
    return hasActiveRunImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId);
  }

  hasQueueItem(conversationId: string, submissionId: string): boolean {
    return hasQueueItemImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, submissionId);
  }

  queuedUserMessageCount(conversationId: string): number {
    return queuedUserMessageCountImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId);
  }

  private async trySteerActiveTurn(
    conversationId: string,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
  ): Promise<boolean> {
    return trySteerActiveTurnImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, run, item);
  }

  private async trySteerDirectInput(
    conversationId: string,
    item: PendingDirectMessage,
  ): Promise<'steered' | 'cancelled' | 'fallback'> {
    return trySteerDirectInputImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, item);
  }

  /** Inject queued item via `_session/steering` when supported and a turn is active; otherwise return `false`. */
  async steerQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return steerQueueItemImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, submissionId);
  }

  async beginEditQueueItem(conversationId: string, submissionId: string): Promise<BeginEditQueueItemResult> {
    return beginEditQueueItemImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, submissionId);
  }

  async reinsertEditedMessage(
    input: AcpDirectSendInput & { anchor?: QueuedEditAnchor; onlyIfBusy?: boolean },
  ): Promise<ReinsertQueueItemResult> {
    return reinsertEditedMessageImpl.call(this as unknown as AcpDirectChatRunnerInternal, input);
  }

  cancelQueueItem(conversationId: string, submissionId: string): boolean {
    return cancelQueueItemImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, submissionId);
  }

  editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: QueueImageFilterOptions,
  ): boolean {
    return editQueueItemImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, submissionId, text, options);
  }

  private syncDeferredEntry(
    item: PendingDirectMessage,
    text: string,
    attachments?: ThreadAttachment[],
  ): void {
    return syncDeferredEntryImpl.call(this as unknown as AcpDirectChatRunnerInternal, item, text, attachments);
  }

  async interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return interruptQueueItemImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, submissionId);
  }

  private enqueueTurn(
    conversation: Conversation,
    conversationId: string,
    bot: BotConfig,
    item: PendingDirectMessage,
    mode: 'steer' | 'followUp' | 'interrupt' | undefined,
    sessionKind: AcpBridgeSessionKind,
    taskId?: string,
  ): ActiveDirectConversation {
    return enqueueTurnImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversation, conversationId, bot, item, mode, sessionKind, taskId);
  }

  async sendMessage(
    input: AcpDirectSendInput,
  ): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }> {
    return sendMessageImpl.call(this as unknown as AcpDirectChatRunnerInternal, input);
  }

  enqueueSystemInput(input: AcpSystemInput): { conversationId: string; submissionId: string } {
    return enqueueSystemInputImpl.call(this as unknown as AcpDirectChatRunnerInternal, input);
  }

  private completePersistedWake(ref: AcpPendingWakeRef, at?: number): void {
    completePersistedWakeImpl.call(this as unknown as AcpDirectChatRunnerInternal, ref, at);
  }

  private discardPersistedWake(item: PendingDirectMessage, reason: string, disposition?: 'cancel' | 'fail'): void {
    discardPersistedWakeImpl.call(this as unknown as AcpDirectChatRunnerInternal, item, reason, disposition);
  }

  private recordPersistedWakeError(ref: AcpPendingWakeRef, error: unknown): void {
    recordPersistedWakeErrorImpl.call(this as unknown as AcpDirectChatRunnerInternal, ref, error);
  }

  private handlePersistedWakeWriteError(run: ActiveDirectConversation, item: PendingDirectMessage, error: unknown, retryOnFailure: boolean): void {
    handlePersistedWakeWriteErrorImpl.call(this as unknown as AcpDirectChatRunnerInternal, run, item, error, retryOnFailure);
  }

  private schedulePersistedWakeRetry(ref: AcpPendingWakeRef, error: unknown): void {
    schedulePersistedWakeRetryImpl.call(this as unknown as AcpDirectChatRunnerInternal, ref, error);
  }

  private clearWakeRetryTimersOnly(): void {
    clearWakeRetryTimersOnlyImpl.call(this as unknown as AcpDirectChatRunnerInternal);
  }

  private discardPendingWakeRetriesForConversation(conversationId: string, reason: string): void {
    discardPendingWakeRetriesForConversationImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, reason);
  }

  private isPersistedWakeActionable(ref: AcpPendingWakeRef): boolean {
    return isPersistedWakeActionableImpl.call(this as unknown as AcpDirectChatRunnerInternal, ref);
  }

  async enqueuePersistedWake(
    input: AcpPersistedWakeInput,
  ): Promise<{ conversationId: string; submissionId: string; deduped?: boolean }> {
    return enqueuePersistedWakeImpl.call(this as unknown as AcpDirectChatRunnerInternal, input);
  }

  async recoverPendingWakes(): Promise<{ recovered: number; deduped: number; settled: number; failed: number }> {
    return recoverPendingWakesImpl.call(this as unknown as AcpDirectChatRunnerInternal);
  }

  async deliverSystemInput(
    input: AcpSystemInput,
  ): Promise<{ conversationId: string; submissionId: string; delivery: 'steered' | 'queued' | 'interrupted' | 'cancelled' }> {
    return deliverSystemInputImpl.call(this as unknown as AcpDirectChatRunnerInternal, input);
  }

  async runWorkerTurn(input: AcpWorkerTurnInput): Promise<AcpWorkerTurnOutcome> {
    return runWorkerTurnImpl.call(this as unknown as AcpDirectChatRunnerInternal, input);
  }

  private resolveTurnWaiters(run: ActiveDirectConversation): void {
    return resolveTurnWaitersImpl.call(this as unknown as AcpDirectChatRunnerInternal, run);
  }

  private async drainLoop(conversationId: string, run: ActiveDirectConversation): Promise<void> {
    return drainLoopImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, run);
  }

  private async writeDeferredEntry(
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
    retryOnFailure?: boolean,
  ): Promise<void> {
    return writeDeferredEntryImpl.call(this as unknown as AcpDirectChatRunnerInternal, run, item, retryOnFailure);
  }

  private async recordCancelledNote(
    run: ActiveDirectConversation,
    returnText?: string,
  ): Promise<DirectTurnResult> {
    return recordCancelledNoteImpl.call(
      this as unknown as AcpDirectChatRunnerInternal,
      run,
      returnText,
    );
  }

  private async executeOneTurn(
    conversationId: string,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
    abortController: AbortController,
  ): Promise<DirectTurnResult> {
    return executeOneTurnImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, run, item, abortController);
  }

  async abort(conversationId: string, options?: AcpAbortOptions): Promise<void> {
    return abortImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, options);
  }

  async resetSession(conversationId: string, bot: BotConfig): Promise<void> {
    return resetSessionImpl.call(this as unknown as AcpDirectChatRunnerInternal, conversationId, bot);
  }

  async abortAll(): Promise<void> {
    return abortAllImpl.call(this as unknown as AcpDirectChatRunnerInternal);
  }

  dispose(): void {
    return disposeImpl.call(this as unknown as AcpDirectChatRunnerInternal);
  }
}
