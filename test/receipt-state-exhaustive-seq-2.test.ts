import test from 'node:test';
import { runSequenceSlice } from './helpers/receipt-exhaustive-model.js';

test('1. 序列穷举（分片 2/7：首动作序号 3–5，21 个事件、长度 1–4 共 204204 条中本片 29172 条，13 条不变量全程成立）', async (t) => {
  await runSequenceSlice(3, 6, (msg) => t.diagnostic(msg));
});
