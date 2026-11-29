/**
 * `work_items` 核心枚举与类型（C1-f）。
 */

/** `work_items.kind`（`CHECK` 三值）。 */
export type WorkItemKind = 'assignment' | 'subagent' | 'routine_run';

/**
 * `work_items.status`，与 `tasks.status` 同词再**多一个 `skipped`**（`CHECK` 七值）。
 *
 * `skipped` 只由定时运行（`kind='routine_run'`）产生（`overlap` / `restart-miss`）。
 */
export type WorkItemStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout' | 'skipped';

export const WORK_ITEM_STATUSES: readonly WorkItemStatus[] = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'timeout',
  'skipped',
] as const;

/**
 * 四个终态，只在这一处 `as const` 手写。类型与 {@link WORK_TERMINAL_STATUS_SET} 都由它派生。
 *
 * 顺序与历史 `work.ts` / `retention-trash` 一致：`completed` / `failed` / `cancelled` / `timeout`。
 * `queued` / `running` 不是终态；`skipped` 只由定时运行直接落列（D151），不进本集合，也不进入 `BoardTask.status`。
 */
export const WORK_TERMINAL_STATUSES = ['completed', 'failed', 'cancelled', 'timeout'] as const satisfies readonly WorkItemStatus[];

/** 能进终态写口 / 回收站白名单 / 回执判定的状态。由 {@link WORK_TERMINAL_STATUSES} 派生，不要再手写成员。 */
export type WorkTerminalStatus = (typeof WORK_TERMINAL_STATUSES)[number];

/** 由 {@link WORK_TERMINAL_STATUSES} 构造。元素类型放宽为 `string`，以便与 `BoardTask['status']`（无 `skipped`）和 `WorkItemStatus` 做包含判断。 */
export const WORK_TERMINAL_STATUS_SET: ReadonlySet<string> = new Set(WORK_TERMINAL_STATUSES);

export function isWorkTerminalStatus(status: string): status is WorkTerminalStatus {
  return WORK_TERMINAL_STATUS_SET.has(status);
}

export type WorkItemPriority = 'low' | 'normal' | 'high';
