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
import type { AcpDirectChatRunnerState } from './internal.js';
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
  private readonly state: AcpDirectChatRunnerState;
  private readonly manager: AcpClientManager;
  private readonly bridge?: AcpPlatformBridge;
  private readonly runs = new Map<string, ActiveDirectConversation>();
  private readonly sessionIds = new Map<string, string>();
  private readonly wakeRetryAttempts = new Map<string, number>();
  private readonly wakeRetryTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; ref: AcpPendingWakeRef }>();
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
    this.state = {
      deps,
      manager: this.manager,
      ...(this.bridge ? { bridge: this.bridge } : {}),
      runs: this.runs,
      sessionIds: this.sessionIds,
      wakeRetryAttempts: this.wakeRetryAttempts,
      wakeRetryTimers: this.wakeRetryTimers,
      disposed: false,
      projector: this.projector,
      unhookCleanup: this.unhookCleanup,
    };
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
    return resolveWorkingDirImpl(this.state, bot, agentId, cwdOverride);
  }

  private async readStoredSessionId(conversationId: string): Promise<string | undefined> {
    return readStoredSessionIdImpl(this.state, conversationId);
  }

  private async persistSessionId(conversationId: string, sessionId: string | undefined): Promise<void> {
    return persistSessionIdImpl(this.state, conversationId, sessionId);
  }

  getLiveState(conversationId: string): LiveStateView | undefined {
    return getLiveStateImpl(this.state, conversationId);
  }

  hasActiveRun(conversationId: string): boolean {
    return hasActiveRunImpl(this.state, conversationId);
  }

  hasQueueItem(conversationId: string, submissionId: string): boolean {
    return hasQueueItemImpl(this.state, conversationId, submissionId);
  }

  queuedUserMessageCount(conversationId: string): number {
    return queuedUserMessageCountImpl(this.state, conversationId);
  }

  private async trySteerActiveTurn(
    conversationId: string,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
  ): Promise<boolean> {
    return trySteerActiveTurnImpl(this.state, conversationId, run, item);
  }

  private async trySteerDirectInput(
    conversationId: string,
    item: PendingDirectMessage,
  ): Promise<'steered' | 'cancelled' | 'fallback'> {
    return trySteerDirectInputImpl(this.state, conversationId, item);
  }

  /** Inject queued item via `_session/steering` when supported and a turn is active; otherwise return `false`. */
  async steerQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return steerQueueItemImpl(this.state, conversationId, submissionId);
  }

  async beginEditQueueItem(conversationId: string, submissionId: string): Promise<BeginEditQueueItemResult> {
    return beginEditQueueItemImpl(this.state, conversationId, submissionId);
  }

  async reinsertEditedMessage(
    input: AcpDirectSendInput & { anchor?: QueuedEditAnchor; onlyIfBusy?: boolean },
  ): Promise<ReinsertQueueItemResult> {
    return reinsertEditedMessageImpl(this.state, input);
  }

  cancelQueueItem(conversationId: string, submissionId: string): boolean {
    return cancelQueueItemImpl(this.state, conversationId, submissionId);
  }

  editQueueItem(
    conversationId: string,
    submissionId: string,
    text: string,
    options?: QueueImageFilterOptions,
  ): boolean {
    return editQueueItemImpl(this.state, conversationId, submissionId, text, options);
  }

  private syncDeferredEntry(
    item: PendingDirectMessage,
    text: string,
    attachments?: ThreadAttachment[],
  ): void {
    return syncDeferredEntryImpl(this.state, item, text, attachments);
  }

  async interruptQueueItem(conversationId: string, submissionId: string): Promise<boolean> {
    return interruptQueueItemImpl(this.state, conversationId, submissionId);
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
    return enqueueTurnImpl(this.state, conversation, conversationId, bot, item, mode, sessionKind, taskId);
  }

  async sendMessage(
    input: AcpDirectSendInput,
  ): Promise<{ conversationId: string; submissionId: string; interruptedTasks: number }> {
    return sendMessageImpl(this.state, input);
  }

  enqueueSystemInput(input: AcpSystemInput): { conversationId: string; submissionId: string } {
    return enqueueSystemInputImpl(this.state, input);
  }

  private completePersistedWake(ref: AcpPendingWakeRef, at?: number): void {
    completePersistedWakeImpl(this.state, ref, at);
  }

  private discardPersistedWake(item: PendingDirectMessage, reason: string, disposition?: 'cancel' | 'fail'): void {
    discardPersistedWakeImpl(this.state, item, reason, disposition);
  }

  private recordPersistedWakeError(ref: AcpPendingWakeRef, error: unknown): void {
    recordPersistedWakeErrorImpl(this.state, ref, error);
  }

  private handlePersistedWakeWriteError(run: ActiveDirectConversation, item: PendingDirectMessage, error: unknown, retryOnFailure: boolean): void {
    handlePersistedWakeWriteErrorImpl(this.state, run, item, error, retryOnFailure);
  }

  private schedulePersistedWakeRetry(ref: AcpPendingWakeRef, error: unknown): void {
    schedulePersistedWakeRetryImpl(this.state, ref, error);
  }

  private clearWakeRetryTimersOnly(): void {
    clearWakeRetryTimersOnlyImpl(this.state);
  }

  private discardPendingWakeRetriesForConversation(conversationId: string, reason: string): void {
    discardPendingWakeRetriesForConversationImpl(this.state, conversationId, reason);
  }

  private isPersistedWakeActionable(ref: AcpPendingWakeRef): boolean {
    return isPersistedWakeActionableImpl(this.state, ref);
  }

  async enqueuePersistedWake(
    input: AcpPersistedWakeInput,
  ): Promise<{ conversationId: string; submissionId: string; deduped?: boolean }> {
    return enqueuePersistedWakeImpl(this.state, input);
  }

  async recoverPendingWakes(): Promise<{ recovered: number; deduped: number; settled: number; failed: number }> {
    return recoverPendingWakesImpl(this.state);
  }

  async deliverSystemInput(
    input: AcpSystemInput,
  ): Promise<{ conversationId: string; submissionId: string; delivery: 'steered' | 'queued' | 'interrupted' | 'cancelled' }> {
    return deliverSystemInputImpl(this.state, input);
  }

  async runWorkerTurn(input: AcpWorkerTurnInput): Promise<AcpWorkerTurnOutcome> {
    return runWorkerTurnImpl(this.state, input);
  }

  private resolveTurnWaiters(run: ActiveDirectConversation): void {
    return resolveTurnWaitersImpl(this.state, run);
  }

  private async drainLoop(conversationId: string, run: ActiveDirectConversation): Promise<void> {
    return drainLoopImpl(this.state, conversationId, run);
  }

  private async writeDeferredEntry(
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
    retryOnFailure?: boolean,
  ): Promise<void> {
    return writeDeferredEntryImpl(this.state, run, item, retryOnFailure);
  }

  private async recordCancelledNote(
    run: ActiveDirectConversation,
    returnText?: string,
  ): Promise<DirectTurnResult> {
    return recordCancelledNoteImpl(this.state, run, returnText);
  }

  private async executeOneTurn(
    conversationId: string,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
    abortController: AbortController,
  ): Promise<DirectTurnResult> {
    return executeOneTurnImpl(this.state, conversationId, run, item, abortController);
  }

  async abort(conversationId: string, options?: AcpAbortOptions): Promise<void> {
    return abortImpl(this.state, conversationId, options);
  }

  async resetSession(conversationId: string, bot: BotConfig): Promise<void> {
    return resetSessionImpl(this.state, conversationId, bot);
  }

  async abortAll(): Promise<void> {
    return abortAllImpl(this.state);
  }

  dispose(): void {
    return disposeImpl(this.state);
  }
}
