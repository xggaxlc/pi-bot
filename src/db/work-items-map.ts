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

export type WorkItemPriority = 'low' | 'normal' | 'high';
