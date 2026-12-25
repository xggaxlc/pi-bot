import test from 'node:test';
import { runSequenceSlice } from './helpers/receipt-exhaustive-model.js';

test('1. 序列穷举（分片 4/7：首动作序号 9–11，21 个事件、长度 1–4 共 204204 条中本片 29172 条，13 条不变量全程成立）', async (t) => {
  await runSequenceSlice(9, 12, (msg) => t.diagnostic(msg));
});
