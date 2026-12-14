import type { Conversation } from '@earendil-works/pi-durable';
import type { TaskQuery } from '../../db.js';
import type { BoardTask, SubagentRun } from '../../domain/types.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import type { StaleRunningReport } from '../stale-work.js';
import { queryStaleRunningWork, reconcileBoardTaskRows, reconcileSubagentRunRows, settleTasksOfDeletedBotRuns } from '../work-reconcile.js';
import { cancelBoardTask, listInitiatedWork, stopInitiatedWork, type StopAllBackgroundJob, type StopAllFailure, type StopAllInitiated, type StopHandlers } from '../work-stop-all.js';
import { cancelSubagentRun, messageSubagentRun, spawnSubagentRun, steerSubagentRun } from '../work-subagent.js';
import { ctx } from './shared.js';
import type { WorkServiceInternal } from './internal.js';

export function stopHandlers(
  this: WorkServiceInternal,
  onBackgroundJobsStopped?: (jobs: StopAllBackgroundJob[]) => void,
): StopHandlers {
  const selfHandlers: StopHandlers = {
    cancelTask: (arg: { taskId: string; reason: string; fromBotId: string }, seen: Set<string>) =>
      cancelBoardTask(this.deps, selfHandlers, arg, seen),
    cancelSubagent: (arg: { runId: string; reason?: string; fromBotId?: string }) =>
      cancelSubagentRun(this.deps, arg, onBackgroundJobsStopped),
    onBackgroundJobsStopped,
  };
  return selfHandlers;
}

export async function cancelTask(this: WorkServiceInternal,
  input: { taskId: string; reason: string; fromBotId: string },
  seen: Set<string> = new Set(),
): Promise<{ ok: boolean; message: string }> {
  return cancelBoardTask(this.deps, this.stopHandlers(), input, seen);
}

export function listInitiated(this: WorkServiceInternal, botId: string, conversationId: string): StopAllInitiated {
  return listInitiatedWork(this.deps, botId, conversationId);
}

export async function stopInitiated(this: WorkServiceInternal, input: {
  botId: string;
  reason: string;
  tasks: BoardTask[];
  subagents: SubagentRun[];
  seen: Set<string>;
  seenSubagents: Set<string>;
  onBackgroundJobsStopped?: (jobs: StopAllBackgroundJob[]) => void;
}): Promise<{ failed: StopAllFailure[] }> {
  return stopInitiatedWork(this.stopHandlers(input.onBackgroundJobsStopped), input);
}

/** Kept for direct unit-test coverage of the `ConversationBusy` fallback (`test/subagent-continue.test.ts`). */
export function steerSubagent(this: WorkServiceInternal, input: {
  runId: string;
  conversationId?: string;
  conversation: Conversation;
  botId: string;
  text: string;
  mode?: 'steer' | 'followUp' | 'interrupt';
}): Promise<{ ok: boolean; message: string; runId?: string }> {
  return steerSubagentRun({
    ...input,
    conversationId:
      input.conversationId ??
      (typeof (input.conversation as { id?: unknown }).id === 'number'
        ? String((input.conversation as { id: number }).id)
        : ''),
    interruptQueueItem: this.deps.interruptQueueItem,
  });
}

export async function spawnSubagent(this: WorkServiceInternal, input: {
  conversationId: string;
  spec: string;
  title?: string;
  done?: string;
  continueId?: string;
  mode?: 'steer' | 'followUp' | 'interrupt';
  model?: string;
  thinkingLevel?: string;
}): Promise<{ ok: boolean; message: string; runId?: string }> {
  return spawnSubagentRun(
    this.deps,
    {
      createRuntimeTask: (subagentInput, parentConversationId) =>
        this.deps.harness().commit(async (tx) => {
          const id = await tx.createTask(this.deps.workTask(), subagentInput, {
            ownership: { kind: 'conversation' },
            conversationId: conversationIdOf(parentConversationId),
            background: true,
          });
          return String(id);
        }, ctx),
      failDispatch: (workId, error) => this.failDispatch(workId, error),
    },
    input,
  );
}

export async function cancelSubagent(this: WorkServiceInternal, input: { runId: string; reason?: string; fromBotId?: string }): Promise<{ ok: boolean; message: string }> {
  return cancelSubagentRun(this.deps, input);
}

export async function messageSubagent(this: WorkServiceInternal, input: {
  runId: string;
  text: string;
  mode?: 'steer' | 'followUp' | 'interrupt';
}): Promise<{ ok: boolean; message: string; runId?: string }> {
  return messageSubagentRun(this.deps, input);
}

export async function settleTasksOfDeletedBot(this: WorkServiceInternal, input: { botId: string; botName: string }): Promise<{ settled: number }> {
  return settleTasksOfDeletedBotRuns(this.deps, (arg) => this.cancelSubagent(arg), input);
}

export async function reconcileBoardTasks(this: WorkServiceInternal): Promise<{ failed: number; skipped: number }> {
  return reconcileBoardTaskRows(this.deps);
}

export async function reconcileSubagentRuns(this: WorkServiceInternal): Promise<{ failed: number; skipped: number }> {
  return reconcileSubagentRunRows(this.deps);
}

export async function staleRunningWork(this: WorkServiceInternal, options: { now?: number; minAgeMs?: number; limit?: number } = {}): Promise<StaleRunningReport> {
  return queryStaleRunningWork(this.deps, options);
}

export async function tasks(this: WorkServiceInternal, filter?: TaskQuery): Promise<BoardTask[]> {
  return this.deps.db.listTasks({ ...filter, limit: filter?.limit ?? 500 });
}
