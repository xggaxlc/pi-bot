/**
 * 回执可合并政策（`src/runtime/receipt-merge-policy.ts`）。
 *
 * 从已删除的 `test/delivery-batch.test.ts` 用例 8 / 9 迁出：只锁 {@link isMergeable} 矩阵，
 * 不再测已删除的合批窗口调度（`bucketReceipts` / `batchFlushAt`）。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 可合并表 | `completed` / `timeout`、`failed` 且 reason 是 `''` / `unknown` |
 * | 2 | 绝不合并 | 可续跑原因（`turn_limit` / `provider_error`）、`cancelled`、`decision` / `blocked`（不在这张表里的都拒）、全部 `routine_run` |
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const { isMergeable } = await import('../src/runtime/receipt-merge-policy.js');

test('1. 可合并表：完成的、超时的、说不出原因的失败', () => {
  for (const kind of ['assignment', 'subagent']) {
    assert.equal(isMergeable({ kind, status: 'completed' }), true);
    assert.equal(isMergeable({ kind, status: 'timeout' }), true);
    for (const failureReason of ['', 'unknown'] as const) {
      assert.equal(isMergeable({ kind, status: 'failed', failureReason }), true, `${kind} failed ${failureReason}`);
    }
    // DDL 的默认值就是空串：缺字段与 '' 同一件事。
    assert.equal(isMergeable({ kind, status: 'failed' }), true);
  }
});

test('2. 绝不合并：可续跑的失败 / 取消 / 进展状态 / 全部 routine_run', () => {
  // P0-2（PR #543 评审）：能从 `failed` 回到 `running` 的原因一条都不能进可合并集合。进了就会在 Outbox 里留一条
  // `pending` 的 `report:<id>`，用户点重试之后重投会按 `running` 行拼出一条假的 `[任务 #<id> 完成]`。
  for (const failureReason of ['turn_limit', 'provider_error'] as const) {
    for (const kind of ['assignment', 'subagent']) {
      assert.equal(isMergeable({ kind, status: 'failed', failureReason }), false, `${kind} failed ${failureReason}`);
    }
  }
  assert.equal(isMergeable({ kind: 'assignment', status: 'cancelled' }), false);
  for (const status of ['queued', 'running', 'skipped', 'decision', 'blocked', 'whatever']) {
    assert.equal(isMergeable({ kind: 'assignment', status }), false, status);
  }
  for (const status of ['completed', 'timeout', 'failed']) {
    assert.equal(isMergeable({ kind: 'routine_run', status, failureReason: '' }), false, `routine_run ${status}`);
  }
});
