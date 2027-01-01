/**
 * 回执 Outbox 持久化层（D258）已随存储层回收下沉到 `src/db/receipt-outbox/`（`src/db` 不得依赖 `src/runtime`）。
 * 此处保留薄 barrel，兼容既有引用面。
 */
export * from '../../db/receipt-outbox/index.js';
