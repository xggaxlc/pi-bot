/**
 * `work_items` 写语句已下沉至 `src/db/work-items-mutate.ts`（T9）；
 * 此处保留 re-export，避免改动并行任务触碰的 `src/runtime/` 调用方。
 */
export {
  PARENT_CHAIN_LIMIT,
  deleteRoutineRow,
  deleteRoutineRowsOfBot,
  deleteRoutineRowsOfSchedule,
  insertRoutineRowIfSlotFree,
  patchWorkRuntimeMeta,
  pruneRoutineRows,
  setPendingChangeId,
  setWorkItemProgress,
  upsertAssignment,
  upsertRoutineRow,
  upsertSubagentRow,
} from '../db/work-items-mutate.js';
export type { WorkRuntimeMetaPatch } from '../db/work-items-mutate.js';
