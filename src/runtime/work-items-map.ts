/**
 * `work_items` 核心枚举与类型（T9 下沉至 `src/db/work-items-map.ts`，此处保留 re-export 兼容现有引用）。
 */
export { WORK_ITEM_STATUSES } from '../db/work-items-map.js';
export type { WorkItemKind, WorkItemPriority, WorkItemStatus } from '../db/work-items-map.js';
