/**
 * 测试夹具：直接 `new BotDb()` 的测试跳过 `Platform.start()`，由这里补齐与 `bootWorkItems()` 一致的空账本。
 */
export { createEmptyLedger } from '../../src/runtime/work-items-boot.js';
