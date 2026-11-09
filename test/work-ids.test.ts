import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ASSIGN_PREFIX,
  REPORT_COPY_PREFIX,
  REPORT_PREFIX,
  assignRequestId,
  isHandoffRequest,
  reportCopyRequestId,
  reportRequestId,
} from '../src/runtime/work-ids.js';

// （已删掉一条：「扫 `src/` 里有没有手写 `assign:` / `report:` 前缀」。它不是行为断言而是全仓文本 lint：
//  只要換一种拼法（`${ASSIGN_PREFIX}${id}`、`'assign' + ':'`、拼在变量里）就绕过了，而 id 的真正契约 ——
//  字面值不能动、只有 `assign:` 算交接 —— 由下面两条直接断死；同一 request id 只能跑一次的代伷已在
//  `test/change-fold.test.ts` 用真 submission 行验过。这类规则该进 lint/CI grep，不该占一个绿色用例。)

test('the three request ids are the literals the base already stores', () => {
  // These strings are idempotency keys in the base: a second submit with the same id returns the first (dead)
  // submission, so changing one character silently breaks task hand-offs and reports.
  assert.equal(assignRequestId('tabc'), 'assign:tabc');
  assert.equal(reportRequestId('tabc'), 'report:tabc');
  assert.equal(reportCopyRequestId('tabc'), 'report-copy:tabc');
  assert.equal(ASSIGN_PREFIX, 'assign:');
  assert.equal(REPORT_PREFIX, 'report:');
  assert.equal(REPORT_COPY_PREFIX, 'report-copy:');
});

test('only a hand-off is a hand-off: report: and report-copy: must never match', () => {
  // D42's core invariant: `report:` / `report-copy:` are replies that must be replayed, not work to close.
  assert.equal(isHandoffRequest(assignRequestId('tabc')), true);
  assert.equal(isHandoffRequest(reportRequestId('tabc')), false);
  assert.equal(isHandoffRequest(reportCopyRequestId('tabc')), false);
  assert.equal(isHandoffRequest(undefined), false, 'a submission without a request id is not a hand-off');
  assert.equal(isHandoffRequest('report-copy:tabc'), false, 'a copy is not a hand-off either');
  assert.equal(isHandoffRequest('assign'), false, 'a bare prefix without the colon is not an id');
});
