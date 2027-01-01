/**
 * 定时运行的**结构化收尾**（D220）：`routine_complete` 工具、它在转录里留下的结果、以及投递判定。
 *
 * 叶子模块：只依赖类型，不 import 任何服务 / 网关，`routine-task.ts`（成环禁令）与 `work-task.ts` 都能用。
 *
 * 为什么不看正文：D122 的 `[SILENT]` 标记要模型「整条只写一个记号」，实际模型常写成「无待处理反馈」这类句子，
 * 平台按正文投递，于是每小时一张「一切正常」的卡。D220 把「要不要找人」变成工具参数 `notify`，平台只读这个布尔，
 * 不解析任何句子，也不再认 `[SILENT]`（它现在就是普通正文）。
 */
import type { ScheduledRunStatus } from '../../domain/types.js';

/** 收尾工具名。只在 `sched:` 会话里出现在请求体（见 `threads.ts` 的 `extensionsForThread`）。 */
export const ROUTINE_COMPLETE_TOOL = 'routine_complete';

/** 装着它的扩展名（`src/plugins/routine-worker.ts`）。放在叶子模块里，`threads.ts` 不必 import 插件。 */
export const ROUTINE_WORKER_EXTENSION = 'routine-worker';

/** `routine_complete` 的结构化结果：`details` 里就是这两项（工具自己校验过类型）。 */
export interface RoutineCompletion {
  notify: boolean;
  summary: string;
}

/** 转录里一条 entry 的最小形状（`EntryRecord` 的 `model`）：本模块不 import pi-durable。 */
interface TranscriptLike {
  model?: readonly unknown[];
}

/** 工具结果消息的最小形状（pi-ai `ToolResultMessage`）。 */
interface ToolResultLike {
  role?: unknown;
  toolName?: unknown;
  isError?: unknown;
  details?: unknown;
}

/** `details` → 收尾；形状不对返回 `undefined`（不猜）。 */
export function completionOfDetails(details: unknown): RoutineCompletion | undefined {
  if (details === null || typeof details !== 'object') return undefined;
  const { notify, summary } = details as { notify?: unknown; summary?: unknown };
  if (typeof notify !== 'boolean' || typeof summary !== 'string') return undefined;
  return { notify, summary: summary.trim() };
}

/**
 * 这一轮的收尾：**最后一条**成功的 `routine_complete` 工具结果（`isError !== true`）。
 *
 * 读的是工具结果的 `details`，不是模型写的文字，也不是工具调用的原始参数（参数没过校验）。调用方负责把
 * `records` 限定在这一次执行的范围内（`continue` 会话里还有上一轮的收尾）。没调过 → `undefined`。
 */
export function readRoutineCompletion(records: readonly TranscriptLike[]): RoutineCompletion | undefined {
  let found: RoutineCompletion | undefined;
  for (const record of records) {
    for (const message of record.model ?? []) {
      const result = message as ToolResultLike;
      if (result?.role !== 'toolResult' || result.toolName !== ROUTINE_COMPLETE_TOOL) continue;
      if (result.isError === true) continue;
      const completion = completionOfDetails(result.details);
      if (completion) found = completion;
    }
  }
  return found;
}

/**
 * Does this run's result deserve a message in the owning bot's DM? (D122，D220 修订)
 *
 * | 状态 | 收尾工具 | 正文 | 投递 |
 * |---|---|---|---|
 * | 非 `completed`（失败 / 超时 / 取消） | — | — | **投递** |
 * | `completed` | `notify: false` | — | 不投递（`summary` 照样进执行记录） |
 * | `completed` | `notify: true` | — | **投递** |
 * | `completed` | 没调 | 空（trim 后） | 不投递 |
 * | `completed` | 没调 | 非空 | **投递**（fail open：忘了调工具不能吞掉真问题） |
 *
 * `[SILENT]` 不再特殊：它是非空正文，没调工具时照样投递。
 */
export function shouldDeliverRunResult(
  status: ScheduledRunStatus,
  result: string,
  notify?: boolean | null,
): boolean {
  if (status !== 'completed') return true;
  if (notify === false) return false;
  if (notify === true) return true;
  return (result ?? '').trim().length > 0;
}

/**
 * 叫醒那一轮派出去的活（D220 第 4 条「上一次修复还在进行」的第二半）：转录里 `assign_task` 的
 * `details.taskId`、`spawn_subagent` 的 `details.runId`。只认结构化 `details`，不扫正文。
 */
export function spawnedWorkIdsOf(records: readonly TranscriptLike[]): string[] {
  const ids: string[] = [];
  for (const record of records) {
    for (const message of record.model ?? []) {
      const result = message as ToolResultLike;
      if (result?.role !== 'toolResult' || result.isError === true) continue;
      const details = (result.details ?? {}) as { taskId?: unknown; runId?: unknown };
      if (result.toolName === 'assign_task' && typeof details.taskId === 'string' && details.taskId) ids.push(details.taskId);
      if (result.toolName === 'spawn_subagent' && typeof details.runId === 'string' && details.runId) ids.push(details.runId);
    }
  }
  return ids;
}

/** 叫醒那一条 input 的提交状态（pi-durable `SubmissionRecord.status`，`undefined` = 没有这条）。 */
export type WakeSubmissionStatus = 'queued' | 'placed' | 'done' | 'unanswered' | undefined;

/**
 * 上一次叫醒的跟进还在不在进行（D220 第 4 条）。纯函数，判据只有三样：
 *
 * 1. 叫醒那条 input 还 `queued`（主对话忙，排在后面）→ 在进行；
 * 2. 还 `placed`（主对话正在跑这一轮）→ 在进行；
 * 3. 已经答完，但那一轮派出去的工单 / 分身还有没终态的（`queued` / `running`）→ 在进行。
 *
 * 主对话在聊别的事**不算**：判据只看这一条叫醒 input 自己的状态和它那一轮派出的活，不看会话忙不忙。
 */
export function followUpInFlight(input: {
  wake: readonly WakeSubmissionStatus[];
  spawnedStatuses: readonly string[];
}): 'wake-queued' | 'wake-running' | 'spawned-work' | undefined {
  if (input.wake.includes('placed')) return 'wake-running';
  if (input.wake.includes('queued')) return 'wake-queued';
  if (input.spawnedStatuses.some((status) => status === 'queued' || status === 'running')) return 'spawned-work';
  return undefined;
}
