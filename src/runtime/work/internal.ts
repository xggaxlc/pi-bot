import type { Context } from '@earendil-works/chord/context';
import type { Conversation, Submission } from '@earendil-works/pi-durable';
import type { TaskQuery } from '../../db.js';
import type { BoardTask, SubagentRun, TaskStatus } from '../../domain/types.js';
import type { FoldedChange } from '../change-fold.js';
import type { StaleRunningReport } from '../stale-work.js';
import type { StopAllFailure, StopAllInitiated } from '../work-stop-all.js';
import type { WorkDeps } from './types.js';

/**
 * Sibling-module view of {@link WorkService}. Methods that moved out of the class
 * keep the original statements and still run with the service instance as `this`.
 * Not part of the public entry (`work.ts` does not re-export this).
 */
export interface WorkServiceInternal {
  readonly deps: WorkDeps;
  readonly taskDriver: Map<string, string>;

  markTaskDriver(conversationId: string, taskId: string): void;

  clearTaskDriver(conversationId: string, taskId: string): void;

  dispatchDepth(fromConversationId: string): number;

  assignTask(input: {
    fromConversationId: string;
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
    fromTool?: boolean;
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }>;

  messageTask(input: {
    taskId: string;
    text: string;
    mode: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
    /** The calling session, when the call comes from a tool. Absent for the UI / HTTP path (a person). */
    fromConversationId?: string;
    /** 区分人工控制台插话与 Bot 调工具追加要求；默认按 Bot 处理以兼容现有调用方。 */
    source?: 'bot' | 'user';
  }): Promise<{ ok: boolean; message: string }>;

  continueTask(input: {
    taskId: string;
    fromBotId?: string;
  }): Promise<{ ok: boolean; message: string; already?: boolean; round?: number }>;

  admitChange(
    conversation: Conversation,
    execConversation: string,
    input: { taskId: string; text: string; fromBotId: string; source?: 'bot' | 'user' },
    token: string,
    mode: 'steer' | 'followUp',
    context: Context,
    content?: string,
  ): Promise<FoldedChange>;

  admitTaskMessage(
      conversation: Conversation,
      input: { taskId: string; text: string; fromBotId: string; source?: 'bot' | 'user' },
      mode: 'steer' | 'followUp',
      context: Context,
      options?: { requestId?: string; content?: string },
    ): Promise<{ submission: Submission; used: 'steer' | 'followUp' }>;

  recordPendingChange(taskId: string, token: string): void;

  stopHandlers(): {
      cancelTask: (
        arg: { taskId: string; reason: string; fromBotId: string },
        seen: Set<string>,
      ) => Promise<{ ok: boolean; message: string }>;
      cancelSubagent: (
        arg: { runId: string; reason?: string; fromBotId?: string },
      ) => Promise<{ ok: boolean; message: string }>;
    };

  cancelTask(input: { taskId: string; reason: string; fromBotId: string }, seen?: Set<string>): Promise<{ ok: boolean; message: string }>;

  listInitiated(botId: string, conversationId: string): StopAllInitiated;

  stopInitiated(input: {
    botId: string;
    reason: string;
    tasks: BoardTask[];
    subagents: SubagentRun[];
    seen: Set<string>;
    seenSubagents: Set<string>;
  }): Promise<{ failed: StopAllFailure[] }>;

  publishTaskUpdate(task: BoardTask, notify?: boolean): BoardTask;

  updateTaskProgress(taskId: string, progress: string): void;

  noteProgress(taskId: string, progress: string): void;

  failDispatch(taskId: string, error: string): void;

  markInterrupted(taskId: string): BoardTask | undefined;

  markRunning(taskId: string, input: { conversationId: string; taskConversationId?: string }): void;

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
  ): void;

  markCancelled(taskId: string): void;

  markFailed(taskId: string, phase: 'open' | 'run' | 'drain', error: unknown): void;

  steerSubagent(input: {
    runId: string;
    conversation: Conversation;
    botId: string;
    text: string;
  }): Promise<{ ok: boolean; message: string; runId?: string }>;

  spawnSubagent(input: {
    conversationId: string;
    spec: string;
    title?: string;
    done?: string;
    continueId?: string;
    model?: string;
    thinkingLevel?: string;
  }): Promise<{ ok: boolean; message: string; runId?: string }>;

  cancelSubagent(input: { runId: string; reason?: string; fromBotId?: string }): Promise<{ ok: boolean; message: string }>;

  messageSubagent(input: {
    runId: string;
    text: string;
    mode?: 'steer' | 'followUp';
  }): Promise<{ ok: boolean; message: string; runId?: string }>;

  settleTasksOfDeletedBot(input: { botId: string; botName: string }): Promise<{ settled: number }>;

  reconcileBoardTasks(): Promise<{ failed: number; skipped: number }>;

  reconcileSubagentRuns(): Promise<{ failed: number; skipped: number }>;

  staleRunningWork(options?: { now?: number; minAgeMs?: number; limit?: number }): Promise<StaleRunningReport>;

  tasks(filter?: TaskQuery): Promise<BoardTask[]>;
}
