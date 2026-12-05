import type { LiveState } from '@earendil-works/pi-durable';

/**
 * 本轮还没 settle 的工具全都停在等待上（审批挂起）：对用户来说这一轮不是「在干活」，是「等你」。
 *
 * 判据里必须把已完成的槽挑出去：`LiveState.tools` 是本轮整套槽（从 tool-calling answer 起，到 generation 的
 * tools 阶段才清），先跑完的调用以 `status: 'done'` 留在数组里，直接 `every(sleeping)` 会让「done + sleeping」
 * 的混合轮永远判成运行中（#623）。侧栏状态和 commit observer 共用这一个判据，别再各写一套。
 */
export function parkedOnSleepingTool(live: LiveState | undefined): boolean {
  if (!live?.run || live.run.afterRun !== undefined || live.generation) return false;
  const pending = (live.tools ?? []).filter((tool) => tool.status !== 'done');
  return pending.length > 0 && pending.every((tool) => tool.status === 'sleeping');
}
