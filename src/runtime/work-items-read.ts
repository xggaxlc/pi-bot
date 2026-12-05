/**
 * `work_items` 只读映射与查询语句已下沉至 `src/db/work-items-read.ts`（T9）；
 * 此处保留 re-export，避免改动并行任务触碰的 `src/runtime/` 与 `src/routes/` 调用方。
 */
export {
  DEPTH_LIMIT,
  DEPTH_UNRESOLVED,
  EXECUTION_CONVERSATION_SQL,
  READ_PAGE,
  assignmentByIdSql,
  assignmentCountsSql,
  assignmentDepth,
  assignmentListSql,
  assignmentPagedListSql,
  decodeWorkCursor,
  encodeWorkCursor,
  readAssignment,
  readRoutineRun,
  readSubagent,
  subagentCountsSql,
  subagentListSql,
  subagentPagedListSql,
  workRuntimeMetaOf,
} from '../db/work-items-read.js';
export type {
  DepthBrokenReason,
  DepthResolution,
  WorkItemRow,
  WorkRuntimeMeta,
} from '../db/work-items-read.js';
