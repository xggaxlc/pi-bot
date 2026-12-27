import type { Conversation } from '@earendil-works/pi-durable';
import type { TaskQuery } from '../../db.js';
import type { BoardTask, SubagentRun } from '../../domain/types.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import type { StaleRunningReport } from '../stale-work.js';
import { queryStaleRunningWork, reconcileBoardTaskRows, reconcileSubagentRunRows, settleTasksOfDeletedBotRuns } from '../work-reconcile.js';
import { cancelBoardTask, listInitiatedWork, stopInitiatedWork, type StopAllBackgroundJob, type StopAllFailure, type StopAllInitiated, type StopHandlers } from '../work-stop-all.js';
import { cancelSubagentRun, messageSubagentRun, spawnSubagentRun, steerSubagentRun } from '../work-subagent.js';
import { ctx } from './shared.js';
import type { WorkServiceState } from './internal.js';
import { failDispatch } from './status.js';

export function stopHandlers(
  state: WorkServiceState,
  onBackgroundJobsStopped?: (jobs: StopAllBackgroundJob[]) => void,
): StopHandlers {
  const selfHandlers: StopHandlers = {
    cancelTask: (arg: { taskId: string; reason: string; fromBotId: string }, seen: Set<string>) =>
      cancelBoardTask(state.deps, selfHandlers, arg, seen),
    cancelSubagent: (arg: { runId: string; reason?: string; fromBotId?: string }) =>
      cancelSubagentRun(state.deps, arg, onBackgroundJobsStopped),
    onBackgroundJobsStopped,
  };
  return selfHandlers;
}

export async function cancelTask(state: WorkServiceState,
  input: { taskId: string; reason: string; fromBotId: string },
  seen: Set<string> = new Set(),
): Promise<{ ok: boolean; message: string }> {
  return cancelBoardTask(state.deps, stopHandlers(state), input, seen);
}

export function listInitiated(state: WorkServiceState, botId: string, conversationId: string): StopAllInitiated {
  return listInitiatedWork(state.deps, botId, conversationId);
}

export async function stopInitiated(state: WorkServiceState, input: {
  botId: string;
  reason: string;
  tasks: BoardTask[];
  subagents: SubagentRun[];
  seen: Set<string>;
  seenSubagents: Set<string>;
  onBackgroundJobsStopped?: (jobs: StopAllBackgroundJob[]) => void;
}): Promise<{ failed: StopAllFailure[] }> {
  return stopInitiatedWork(stopHandlers(state, input.onBackgroundJobsStopped), input);
}

/** Kept for direct unit-test coverage of the `ConversationBusy` fallback (`test/subagent-continue.test.ts`). */
export function steerSubagent(state: WorkServiceState, input: {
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
    interruptQueueItem: state.deps.interruptQueueItem,
  });
}

export async function spawnSubagent(state: WorkServiceState, input: {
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
    state.deps,
    {
      createRuntimeTask: (subagentInput, parentConversationId) =>
        state.deps.harness().commit(async (tx) => {
          const id = await tx.createTask(state.deps.workTask(), subagentInput, {
            ownership: { kind: 'conversation' },
            conversationId: conversationIdOf(parentConversationId),
            background: true,
          });
          return String(id);
        }, ctx),
      failDispatch: (workId, error) => failDispatch(state, workId, error),
    },
    input,
  );
}

export async function cancelSubagent(state: WorkServiceState, input: { runId: string; reason?: string; fromBotId?: string }): Promise<{ ok: boolean; message: string }> {
  return cancelSubagentRun(state.deps, input);
}

export async function messageSubagent(state: WorkServiceState, input: {
  runId: string;
  text: string;
  mode?: 'steer' | 'followUp' | 'interrupt';
}): Promise<{ ok: boolean; message: string; runId?: string }> {
  return messageSubagentRun(state.deps, input);
}

export async function settleTasksOfDeletedBot(state: WorkServiceState, input: { botId: string; botName: string }): Promise<{ settled: number }> {
  return settleTasksOfDeletedBotRuns(state.deps, (arg) => cancelSubagent(state, arg), input);
}

export async function reconcileBoardTasks(state: WorkServiceState): Promise<{ failed: number; skipped: number }> {
  return reconcileBoardTaskRows(state.deps);
}

export async function reconcileSubagentRuns(state: WorkServiceState): Promise<{ failed: number; skipped: number }> {
  return reconcileSubagentRunRows(state.deps);
}

export async function staleRunningWork(state: WorkServiceState, options: { now?: number; minAgeMs?: number; limit?: number } = {}): Promise<StaleRunningReport> {
  return queryStaleRunningWork(state.deps, options);
}

export async function tasks(state: WorkServiceState, filter?: TaskQuery): Promise<BoardTask[]> {
  return state.deps.db.listTasks({ ...filter, limit: filter?.limit ?? 500 });
}
