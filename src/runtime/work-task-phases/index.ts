/**
 * `app.work` v1 的相位执行器与共享辅助函数（`open` / `await` / `run` / `drain` / `report` / `abort`）。
 *
 * 从 [work-task.ts](./work-task.ts) 拆出，保持状态机入口与类型契约精简。
 *
 * 约定与不变量：
 * - 等待定时运行只用调用方注入的 `sleepSlice`（5 秒 `sleepUntil` 切片）；工单 / 分身等待只走
 *   `session-probe.ts` 的 `waitBoundedOfWorkOrder` / `waitBoundedOfSubagent`。本文件绝不出现定时赛跑调用。
 * - 终态只有 `deps.apply` 一条写口；回执只走 `deps.delivery.*`。
 */

export {
  awaitPhase,
  renderRoutineExecutionPrompt,
  routineExecRequestId,
} from '../work-phase-routine.js';

export {
  requireText,
  timeoutMsOf,
  timeoutTextOf,
  toReport,
  type AwaitCheckpoint,
  type ReportCheckpoint,
  type RunCheckpoint,
  type WorkPhaseEnv,
} from '../work-phase-common.js';

export { WORK_DRAIN_POLL_MS } from './shared.js';
export { initialCheckpoint, openPhase } from './open.js';
export { runPhase } from './run.js';
export { abortPhase, drainPhase, reportPhase } from './settle.js';
