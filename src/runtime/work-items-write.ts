/**
 * `work_items` / `work_ledger_meta` 的建表与列补齐已下沉到 `src/db/work-items-schema.ts`（D2）；
 * 此处保留薄 barrel，兼容既有引用面（导出面与改前一致：两个函数）。
 */
export { createWorkItemsSchema, ensureWorkItemFiveColumns } from '../db/work-items-schema.js';
