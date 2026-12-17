/**
 * 通用工作项状态机 `app.work` v1（C1-g 工单 G3 / G3b）。
 *
 * 方案：c1g-h-i-plan §1（尤其 §1.3 的 `await` 相位）、§1.6 的 G3 行；
 * 规格：账本 §2；决策 D162。
 *
 * **三条路径，一个定义（仍是 v1）**：
 * - `routine_run`：`open → await → report`（G3；`await` 只服务它）。
 * - `assignment`：`open → run → drain → report`（G3b）。续跑轮没有 `open`，`initial` 直接从 `run` 起。
 * - `subagent`：`open → run → drain → report`；`open` 可复用 `reusedConversationId` 指向的会话。
 *
 * 相位执行实现位于 [work-task-phases.ts](./work-task-phases.ts)；契约类型在 [work-task-types.ts](./work-task-types.ts)（本文件 re-export）；本文件保留切片常数、`withWorkLogScope`
 * 包装及 `defineWorkTask` 入口，并按原导出面 re-export 相位辅助函数。
 */
import type { Context } from '@earendil-works/chord/context';
import { defineTask } from '@earendil-works/pi-durable';
import { runWithLogContext } from '../log.js';
import type { LogContext } from '../log.js';
import type {
  WorkTaskInput,
  WorkTaskCheckpoint,
  WorkTaskResult,
  WorkTaskDeps,
  WorkTask,
  WorkRuntime,
} from './work-task-types.js';
import {
  WORK_DRAIN_POLL_MS,
  abortPhase,
  awaitPhase,
  drainPhase,
  initialCheckpoint,
  openPhase,
  renderRoutineExecutionPrompt,
  reportPhase,
  routineExecRequestId,
  runPhase,
  timeoutTextOf,
  type AwaitCheckpoint,
  type WorkPhaseEnv,
} from './work-task-phases.js';

export { WORK_DRAIN_POLL_MS, renderRoutineExecutionPrompt, routineExecRequestId, timeoutTextOf };

/**
 * `await` 相位两次检查之间最长的等待（§1.3 第 6 条）：5 秒。
 *
 * 等待只用 `sleepUntil` 切片，由 harness 到点重新唤起，不在本状态机里引入竞争定时器。
 */
export const ROUTINE_AWAIT_SLICE_MS = 5_000;

let routineAwaitSliceMs = ROUTINE_AWAIT_SLICE_MS;

/**
 * 测试钩子：缩短 `await` 相位的轮询切片，让定时任务单测不必每次真实等满 5 秒。
 * 生产代码不调用它，默认仍是 `ROUTINE_AWAIT_SLICE_MS`；传 `undefined` 恢复默认。
 */
export function setRoutineAwaitSliceMsForTest(ms: number | undefined): void {
  routineAwaitSliceMs = ms === undefined ? ROUTINE_AWAIT_SLICE_MS : Math.max(1, Math.floor(ms));
}

export type {
  WorkTerminalStatus,
  WorkTaskInput,
  WorkSettleCarry,
  WorkTaskCheckpoint,
  WorkTaskResult,
  WorkDelivery,
  WorkLedgerWrite,
  WorkLedgerOutcome,
  WorkOpenColumns,
  WorkSessionProbe,
  WorkDeliveryPorts,
  WorkTaskDeps,
  WorkTask,
  WorkRuntime,
} from './work-task-types.js';


/** 执行会话 id 在四种 checkpoint 里的字段名。 */
function workerConversationOf(state: WorkTaskCheckpoint): string | undefined {
  if (state.phase === 'await' || state.phase === 'report') return state.workerConversationId;
  if (state.phase === 'run' || state.phase === 'drain') return state.sessionConversationId;
  return undefined;
}

/**
 * R-15（D205）：一行工作项的日志作用域（`taskId` / `traceId` = `workId`）。
 */
function workLogScope(subject: { input: WorkTaskInput; state: WorkTaskCheckpoint }): LogContext {
  return {
    botId: subject.input.botId,
    taskId: subject.input.workId,
    traceId: subject.input.workId,
    conversationId: workerConversationOf(subject.state),
  };
}

/** 把 `app.work` 的相位与 `abort` 包进 `workLogScope`。 */
function withWorkLogScope(task: WorkTask): WorkTask {
  type Phase = (subject: { input: WorkTaskInput; state: WorkTaskCheckpoint }, runtime: never, ctx: Context) => Promise<unknown>;
  const scope =
    (handler: Phase) =>
    (subject: { input: WorkTaskInput; state: WorkTaskCheckpoint }, runtime: never, ctx: Context): Promise<unknown> =>
      runWithLogContext(workLogScope(subject), () => handler(subject, runtime, ctx));

  const phases: Record<string, unknown> = {};
  for (const [name, handler] of Object.entries(task.definition.phases)) {
    phases[name] = scope(handler as unknown as Phase);
  }
  const { definition } = task;
  return {
    ...task,
    definition: { ...definition, phases, abort: scope(definition.abort as unknown as Phase) },
  } as unknown as WorkTask;
}

/** 定义 `app.work` v1。**不注册**：注册表在 `platform.ts`，G4 追加。 */
export function defineWorkTask(deps: WorkTaskDeps): WorkTask {
  const now = (): number => (deps.now ? deps.now() : Date.now());

  /**
   * 睡到 `min(现在 + 5 秒, deadlineAt)`，然后相位返回，由 harness 到点重新调用 `await`。
   */
  const sleepSlice = async (
    runtime: WorkRuntime,
    checkpoint: AwaitCheckpoint,
    deadlineAt: number,
    ctx: Context,
  ): Promise<void> => {
    await runtime.sleepUntil(Math.min(now() + routineAwaitSliceMs, deadlineAt), checkpoint, ctx);
  };

  const env: WorkPhaseEnv = { deps, now, sleepSlice };

  const task = defineTask<WorkTaskInput, WorkTaskCheckpoint, WorkTaskResult, object>({
    name: 'app.work',
    version: 1,
    initial: (input) => initialCheckpoint(input, now),
    phases: {
      open: (subject, runtime, ctx) => openPhase(env, subject.input, runtime, ctx),
      await: (subject, runtime, ctx) => awaitPhase(env, subject.input, subject.state.checkpoint, runtime, ctx),
      run: (subject, runtime, ctx) => runPhase(env, subject.input, subject.state.checkpoint, runtime, ctx),
      drain: (subject, runtime, ctx) => drainPhase(env, subject.input, subject.state.checkpoint, runtime, ctx),
      report: (subject, runtime, ctx) => reportPhase(env, subject.input, subject.state.checkpoint, runtime, ctx),
    },
    abort: (subject, runtime, ctx) => abortPhase(env, subject.input, subject.state.checkpoint, runtime, ctx),
  });
  return withWorkLogScope(task);
}
