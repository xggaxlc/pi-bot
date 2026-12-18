import { markTaskDriver as markTaskDriverImpl, clearTaskDriver as clearTaskDriverImpl, dispatchDepth as dispatchDepthImpl, assignTask as assignTaskImpl, assignExternalTask as assignExternalTaskImpl } from './assign.js';
import { messageTask as messageTaskImpl, continueTask as continueTaskImpl, admitChange as admitChangeImpl, admitTaskMessage as admitTaskMessageImpl, recordPendingChange as recordPendingChangeImpl } from './message.js';
import { publishTaskUpdate as publishTaskUpdateImpl, updateTaskProgress as updateTaskProgressImpl, noteProgress as noteProgressImpl, failDispatch as failDispatchImpl, markInterrupted as markInterruptedImpl, markRunning as markRunningImpl, markSettled as markSettledImpl, markCancelled as markCancelledImpl, markFailed as markFailedImpl } from './status.js';
import { stopHandlers as stopHandlersImpl, cancelTask as cancelTaskImpl, listInitiated as listInitiatedImpl, stopInitiated as stopInitiatedImpl, steerSubagent as steerSubagentImpl, spawnSubagent as spawnSubagentImpl, cancelSubagent as cancelSubagentImpl, messageSubagent as messageSubagentImpl, settleTasksOfDeletedBot as settleTasksOfDeletedBotImpl, reconcileBoardTasks as reconcileBoardTasksImpl, reconcileSubagentRuns as reconcileSubagentRunsImpl, staleRunningWork as staleRunningWorkImpl, tasks as tasksImpl } from './ports.js';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, Submission } from '@earendil-works/pi-durable';
import type { TaskQuery } from '../../db.js';
import type { BoardTask, SubagentRun, TaskStatus } from '../../domain/types.js';
import type { FoldedChange } from '../change-fold.js';
import type { StaleRunningReport } from '../stale-work.js';
import type { StopAllBackgroundJob, StopAllFailure, StopAllInitiated } from '../work-stop-all.js';
import type { WorkServiceInternal } from './internal.js';
import type { WorkDeps } from './types.js';

export class WorkService {
  constructor(private readonly deps: WorkDeps) {}

  /**
   * conversationId → board task id, one slot (D36 depth).
   *
   * A work-order session belongs to one task, so the slot is no longer shared across board rows the way a dm was.
   */
  private readonly taskDriver = new Map<string, string>();

  markTaskDriver(conversationId: string, taskId: string): void {
    return markTaskDriverImpl.call(this as unknown as WorkServiceInternal, conversationId, taskId);
  }

  clearTaskDriver(conversationId: string, taskId: string): void {
    return clearTaskDriverImpl.call(this as unknown as WorkServiceInternal, conversationId, taskId);
  }

  dispatchDepth(fromConversationId: string): number {
    return dispatchDepthImpl.call(this as unknown as WorkServiceInternal, fromConversationId);
  }

  async assignTask(input: {
    fromConversationId: string;
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
    fromTool?: boolean;
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }> {
    return assignTaskImpl.call(this as unknown as WorkServiceInternal, input);
  }

  async assignExternalTask(input: {
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
    clientId: string;
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }> {
    return assignExternalTaskImpl.call(this as unknown as WorkServiceInternal, input);
  }

  async messageTask(input: {
    taskId: string;
    text: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
    /** The calling session, when the call comes from a tool. Absent for the UI / HTTP path (a person). */
    fromConversationId?: string;
    /** 区分人工控制台插话与 Bot 调工具追加要求；默认按 Bot 处理以兼容现有调用方。 */
    source?: 'bot' | 'user';
  }): Promise<{ ok: boolean; message: string }> {
    return messageTaskImpl.call(this as unknown as WorkServiceInternal, input);
  }

  async continueTask(input: {
    taskId: string;
    fromBotId?: string;
  }): Promise<{ ok: boolean; message: string; already?: boolean; round?: number }> {
    return continueTaskImpl.call(this as unknown as WorkServiceInternal, input);
  }

  private async admitChange(
    conversation: Conversation,
    execConversation: string,
    input: { taskId: string; text: string; fromBotId: string; source?: 'bot' | 'user' },
    token: string,
    mode: 'steer' | 'followUp',
    context: Context,
    content?: string,
  ): Promise<FoldedChange> {
    return admitChangeImpl.call(this as unknown as WorkServiceInternal, conversation, execConversation, input, token, mode, context, content);
  }

  private async admitTaskMessage(
    conversation: Conversation,
    input: { taskId: string; text: string; fromBotId: string; source?: 'bot' | 'user' },
    mode: 'steer' | 'followUp',
    context: Context,
    options: { requestId?: string; content?: string } = {},
  ): Promise<{ submission: Submission; used: 'steer' | 'followUp' }> {
    return admitTaskMessageImpl.call(this as unknown as WorkServiceInternal, conversation, input, mode, context, options);
  }

  private recordPendingChange(taskId: string, token: string): void {
    return recordPendingChangeImpl.call(this as unknown as WorkServiceInternal, taskId, token);
  }

  private stopHandlers(onBackgroundJobsStopped?: (jobs: StopAllBackgroundJob[]) => void) {
    return stopHandlersImpl.call(this as unknown as WorkServiceInternal, onBackgroundJobsStopped);
  }

  async cancelTask(
    input: { taskId: string; reason: string; fromBotId: string },
    seen: Set<string> = new Set(),
  ): Promise<{ ok: boolean; message: string }> {
    return cancelTaskImpl.call(this as unknown as WorkServiceInternal, input, seen);
  }

  listInitiated(botId: string, conversationId: string): StopAllInitiated {
    return listInitiatedImpl.call(this as unknown as WorkServiceInternal, botId, conversationId);
  }

  async stopInitiated(input: {
    botId: string;
    reason: string;
    tasks: BoardTask[];
    subagents: SubagentRun[];
    seen: Set<string>;
    seenSubagents: Set<string>;
    onBackgroundJobsStopped?: (jobs: StopAllBackgroundJob[]) => void;
  }): Promise<{ failed: StopAllFailure[] }> {
    return stopInitiatedImpl.call(this as unknown as WorkServiceInternal, input);
  }

  private publishTaskUpdate(task: BoardTask, notify = false): BoardTask {
    return publishTaskUpdateImpl.call(this as unknown as WorkServiceInternal, task, notify);
  }

  updateTaskProgress(taskId: string, progress: string): void {
    return updateTaskProgressImpl.call(this as unknown as WorkServiceInternal, taskId, progress);
  }

  private noteProgress(taskId: string, progress: string): void {
    return noteProgressImpl.call(this as unknown as WorkServiceInternal, taskId, progress);
  }

  private failDispatch(taskId: string, error: string): void {
    return failDispatchImpl.call(this as unknown as WorkServiceInternal, taskId, error);
  }

  markInterrupted(taskId: string): BoardTask | undefined {
    return markInterruptedImpl.call(this as unknown as WorkServiceInternal, taskId);
  }

  markRunning(taskId: string, input: { conversationId: string; taskConversationId?: string }): void {
    return markRunningImpl.call(this as unknown as WorkServiceInternal, taskId, input);
  }

  markSettled(
    taskId: string,
    input: {
      status: TaskStatus;
      answer: string;
      runtimeTaskId: string;
      error?: string;
      /**
       * Why this round delivered nothing (D146): `'turn_limit'` / `'provider_error'` / `'unknown'`.
       * Timeout and cancel leave the column empty on purpose.
       */
      failureReason?: string;
      /** Tool rounds the run took, from `settled.detail` (`"3 turns"`). */
      turns?: number;
      /** The conversation's `pi.agent.maxTurns` when the run settled. */
      maxTurns?: number;
      /** Provider error text, kept verbatim (truncated) in `tasks.error` for `provider_error`. */
      errorText?: string;
    },
  ): void {
    return markSettledImpl.call(this as unknown as WorkServiceInternal, taskId, input);
  }

  markCancelled(taskId: string): void {
    return markCancelledImpl.call(this as unknown as WorkServiceInternal, taskId);
  }

  markFailed(taskId: string, phase: 'open' | 'run' | 'drain', error: unknown): void {
    return markFailedImpl.call(this as unknown as WorkServiceInternal, taskId, phase, error);
  }

  private steerSubagent(input: {
    runId: string;
    conversationId?: string;
    conversation: Conversation;
    botId: string;
    text: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
  }): Promise<{ ok: boolean; message: string; runId?: string }> {
    return steerSubagentImpl.call(this as unknown as WorkServiceInternal, input);
  }

  async spawnSubagent(input: {
    conversationId: string;
    spec: string;
    title?: string;
    done?: string;
    continueId?: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
    model?: string;
    thinkingLevel?: string;
  }): Promise<{ ok: boolean; message: string; runId?: string }> {
    return spawnSubagentImpl.call(this as unknown as WorkServiceInternal, input);
  }

  async cancelSubagent(input: { runId: string; reason?: string; fromBotId?: string }): Promise<{ ok: boolean; message: string }> {
    return cancelSubagentImpl.call(this as unknown as WorkServiceInternal, input);
  }

  async messageSubagent(input: {
    runId: string;
    text: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
  }): Promise<{ ok: boolean; message: string; runId?: string }> {
    return messageSubagentImpl.call(this as unknown as WorkServiceInternal, input);
  }

  async settleTasksOfDeletedBot(input: { botId: string; botName: string }): Promise<{ settled: number }> {
    return settleTasksOfDeletedBotImpl.call(this as unknown as WorkServiceInternal, input);
  }

  async reconcileBoardTasks(): Promise<{ failed: number; skipped: number }> {
    return reconcileBoardTasksImpl.call(this as unknown as WorkServiceInternal);
  }

  async reconcileSubagentRuns(): Promise<{ failed: number; skipped: number }> {
    return reconcileSubagentRunsImpl.call(this as unknown as WorkServiceInternal);
  }

  async staleRunningWork(options: { now?: number; minAgeMs?: number; limit?: number } = {}): Promise<StaleRunningReport> {
    return staleRunningWorkImpl.call(this as unknown as WorkServiceInternal, options);
  }

  async tasks(filter?: TaskQuery): Promise<BoardTask[]> {
    return tasksImpl.call(this as unknown as WorkServiceInternal, filter);
  }
}
