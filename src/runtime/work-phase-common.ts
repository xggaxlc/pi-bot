/**
 * `app.work` v1 相位执行器共用的小件：checkpoint 类型、注入环境、超时换算、必填字段校验、进 `report`。
 *
 * 单独成文件是为了断环：[work-task-phases.ts](./work-task-phases.ts)（工单 / 分身相位）与
 * [work-phase-routine.ts](./work-phase-routine.ts)（定时运行相位）都从这里取，二者之间只剩 phases → routine 一个方向。
 * 本文件只 import 类型，不 import 任一相位文件。
 */
import type { Context } from '@earendil-works/chord/context';
import type { WorkRuntime, WorkTaskCheckpoint, WorkTaskDeps, WorkTaskInput } from './work-task-types.js';

/** `await` 相位的 checkpoint（仅 `routine_run` 使用）。 */
export type AwaitCheckpoint = Extract<WorkTaskCheckpoint, { phase: 'await' }>;

/** `report` 相位的 checkpoint（不带 `phase`，由 {@link toReport} 补）。 */
export type ReportCheckpoint = Omit<Extract<WorkTaskCheckpoint, { phase: 'report' }>, 'phase'>;

/** `run` / `drain` 的 checkpoint：两者的字段完全一样。 */
export type RunCheckpoint = Extract<WorkTaskCheckpoint, { phase: 'run' | 'drain' }>;

/** 相位执行器所需的注入环境（由 `defineWorkTask` 构造）。 */
export interface WorkPhaseEnv {
  deps: WorkTaskDeps;
  now: () => number;
  sleepSlice: (
    runtime: WorkRuntime,
    checkpoint: AwaitCheckpoint,
    deadlineAt: number,
    ctx: Context,
  ) => Promise<void>;
}

/** `timeoutMin` 的毫秒版，与 `scheduler.runTimeoutMs()` 同一个式子（下限 1 分钟）。 */
export function timeoutMsOf(timeoutMin: number): number {
  return Math.max(1, timeoutMin) * 60_000;
}

/** 超时收尾的错误文案：与 `defineRunTask` 的收尾逐字一致。 */
export function timeoutTextOf(timeoutMin: number): string {
  return `超过单任务墙钟上限（${timeoutMin} 分钟）`;
}

/**
 * 本 kind 的必填字段：缺席就在相位入口抛错（不填空串凑数，也不静默用默认值）。
 */
export function requireText(input: WorkTaskInput, key: keyof WorkTaskInput): string {
  const value = input[key];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`app.work：${String(input.kind)} 的 input 缺少 ${String(key)}`);
  }
  return value;
}

/** 进 `report` 相位。终态写库与交付都在 `report`，一个地方算一次幂等。 */
export async function toReport(runtime: WorkRuntime, ctx: Context, checkpoint: ReportCheckpoint): Promise<void> {
  await runtime.commit(
    () => ({ status: 'running' as const, checkpoint: { phase: 'report' as const, ...checkpoint } }),
    ctx,
  );
}
