import type { BoardTask, TaskStatus } from '../../domain/types.js';
import { errorMessage } from '../errors.js';
import { UNKNOWN_REASON, failureCopy } from '../turn-limit.js';
import { setWorkItemProgress } from '../work-items-mutate.js';
import { applyWorkStatus, type WorkStatusTransition } from '../work-status.js';
import { TERMINAL_TASK_STATUSES } from './types.js';
import type { WorkServiceState } from './internal.js';

/**
 * Persist a board row mutation, broadcast the task event, and (for lifecycle changes) notify the sidebar.
 * R-07（D198）：影响到的侧栏行 = 执行方（它那一行在跑）+ 派单方（它等回执 / 等你处理）。
 */
export function publishTaskUpdate(state: WorkServiceState, task: BoardTask, notify = false): BoardTask {
  const next = state.deps.db.upsertTask(task);
  state.deps.events.publish({ type: 'task', data: next });
  if (notify) state.deps.noteActivity([next.toBotId, next.fromBotId]);
  return next;
}

export function updateTaskProgress(state: WorkServiceState, taskId: string, progress: string): void {
  const task = state.deps.db.getTask(taskId);
  if (!task) return;
  publishTaskUpdate(state, { ...task, progress, updatedAt: Date.now() });
}

/**
 * 只改 `progress`（不改 `status`）。
 *
 * G4b-wire 之后 `status` 只有一条出路：`open` / `report` / `abort` 里的 `apply`（G1 的 CAS 写口）。
 * `updateTaskProgress` 是整行 `upsert`（读→写），在「`open` 刚把行翻成 `running`」的窗口里调它会把
 * `queued` 写回去——所以派发后的那句进度文案走这条单列 UPDATE。
 */
export function noteProgress(state: WorkServiceState, taskId: string, progress: string): void {
  if (!setWorkItemProgress(state.deps.db.db, taskId, progress, Date.now())) return;
  const task = state.deps.db.getTask(taskId);
  if (task) state.deps.events.publish({ type: 'task', data: task });
}

/**
 * 派发没建起任务：行还停在 `queued`（`open` 没进来过）就 `queued→failed`；`open` 抢先把它翻成 `running`
 * 就再试 `running→failed`（与 `work-task.ts` 的 `failOpen` 同一条）。行已是别的终态则不动。
 */
export function failDispatch(state: WorkServiceState, taskId: string, error: string): void {
  const base: Omit<WorkStatusTransition, 'from'> = {
    workId: taskId,
    to: 'failed',
    now: Date.now(),
    error,
    failureReason: UNKNOWN_REASON,
  };
  const outcome = applyWorkStatus(state.deps.db.db, { ...base, from: 'queued' });
  if (!outcome.applied && outcome.rejection?.status === 'running') {
    applyWorkStatus(state.deps.db.db, { ...base, from: 'running' });
  }
  const task = state.deps.db.getTask(taskId);
  if (task) {
    state.deps.events.publish({ type: 'task', data: task });
    return;
  }
  const subagent = state.deps.db.getSubagent(taskId);
  if (subagent) state.deps.events.publish({ type: 'subagent', data: subagent });
}

export function markInterrupted(state: WorkServiceState, taskId: string): BoardTask | undefined {
  const task = state.deps.db.getTask(taskId);
  if (!task) return undefined;
  const now = Date.now();
  return publishTaskUpdate(state, {
    ...task,
    status: 'failed',
    progress: '用户打断：派发已被撤回，任务未执行',
    error: '用户打断：排队中的派发被撤回，任务没有执行；需要的话请重新派发。',
    updatedAt: now,
    completedAt: now,
  });
}

/** `open` finished: record the executor dm and the work-order session. */
export function markRunning(state: WorkServiceState, taskId: string, input: { conversationId: string; taskConversationId?: string }): void {
  const board = state.deps.db.getTask(taskId);
  if (!board) return;
  publishTaskUpdate(state, 
    {
      ...board,
      conversationId: input.conversationId,
      taskConversationId: input.taskConversationId || board.taskConversationId,
      updatedAt: Date.now(),
    },
    true,
  );
}

export function markSettled(state: WorkServiceState,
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
  const existing = state.deps.db.getTask(taskId);
  if (!existing || TERMINAL_TASK_STATUSES.includes(existing.status)) return;
  // The named branches rewrite both lines; the plain and timeout branches keep their existing defaults
  // verbatim (the timeout sentence belongs to the work order, not to D136's bash timeout).
  const failure =
    input.status === 'failed'
      ? failureCopy({
          failureReason: input.failureReason,
          turns: input.turns,
          maxTurns: input.maxTurns,
          errorText: input.errorText,
        })
      : undefined;
  const progress =
    failure?.progress ??
    (input.status === 'completed'
      ? '已完成'
      : input.status === 'failed'
        ? input.error || existing.error || '执行中断或失败'
        : input.status === 'timeout'
          ? input.error || existing.error || '执行超时'
          : existing.progress);
  const error =
    failure?.error ??
    (input.status === 'failed'
      ? input.error || existing.error || '运行未产出结果'
      : input.status === 'timeout'
        ? input.error || existing.error || '任务执行超时'
        : existing.error);
  const now = Date.now();
  publishTaskUpdate(state, 
    {
      ...existing,
      status: input.status,
      result: input.answer,
      progress,
      error,
      failureReason: input.status === 'failed' ? input.failureReason || UNKNOWN_REASON : '',
      completedAt: now,
      updatedAt: now,
      runtimeTaskId: input.runtimeTaskId,
    },
    true,
  );
}

/** The `abort` phase. A row `cancelTask` already annotated keeps its progress. */
export function markCancelled(state: WorkServiceState, taskId: string): void {
  const board = state.deps.db.getTask(taskId);
  if (!board) return;
  if (TERMINAL_TASK_STATUSES.includes(board.status) && board.status !== 'cancelled') return;
  const specific = board.status === 'cancelled' && board.progress.trim() !== '';
  const now = Date.now();
  publishTaskUpdate(state, 
    {
      ...board,
      status: 'cancelled',
      progress: specific ? board.progress : '已取消',
      updatedAt: now,
      completedAt: now,
    },
    true,
  );
}

export function markFailed(state: WorkServiceState, taskId: string, phase: 'open' | 'run' | 'drain', error: unknown): void {
  const board = state.deps.db.getTask(taskId);
  if (!board || TERMINAL_TASK_STATUSES.includes(board.status)) return;
  const now = Date.now();
  publishTaskUpdate(state, 
    {
      ...board,
      status: 'failed',
      progress: `失败（${phase} 阶段）`,
      error: errorMessage(error),
      updatedAt: now,
      completedAt: now,
    },
    true,
  );
}
