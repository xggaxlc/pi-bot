/**
 * 启动账本检查与初始化已下沉到 `src/db/work-items-boot.ts`（D2，`src/db` 不得依赖 `src/runtime`）；
 * 此处保留薄 barrel，兼容既有引用面（5 个导出原名不变）。
 */
export { WorkItemsBootError, bootWorkItems, createEmptyLedger } from '../db/work-items-boot.js';
export type { WorkItemsBootOptions, WorkItemsBootReport } from '../db/work-items-boot.js';
