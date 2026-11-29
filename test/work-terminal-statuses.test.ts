/**
 * 终态四值 SSOT：从 `WorkItemStatus` 去掉 `queued` / `running` / `skipped` 后，
 * 与 `WORK_TERMINAL_STATUSES` 对拍。不要把 `skipped` 塞进 `BoardTask.status` / `TaskStatus`。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskStatus } from '../src/contracts/work.js';
import {
  WORK_ITEM_STATUSES,
  WORK_TERMINAL_STATUS_SET,
  WORK_TERMINAL_STATUSES,
  isWorkTerminalStatus,
  type WorkItemStatus,
  type WorkTerminalStatus,
} from '../src/runtime/work-items-map.js';

type NonTerminalStatus = 'queued' | 'running' | 'skipped';
type DerivedTerminal = Exclude<WorkItemStatus, NonTerminalStatus>;
type AssertEqual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

const _derivedMatchesConst: AssertEqual<DerivedTerminal, WorkTerminalStatus> = true;
const _taskStatusHasNoSkipped: 'skipped' extends TaskStatus ? never : true = true;
const _terminalsAreTaskStatus: WorkTerminalStatus extends TaskStatus ? true : never = true;

test('WORK_TERMINAL_STATUSES 与 WorkItemStatus 去掉非终态后对拍', () => {
  const derived = WORK_ITEM_STATUSES.filter(
    (status): status is WorkTerminalStatus =>
      status !== 'queued' && status !== 'running' && status !== 'skipped',
  );
  assert.deepEqual([...derived], [...WORK_TERMINAL_STATUSES]);
  assert.deepEqual([...WORK_TERMINAL_STATUSES], ['completed', 'failed', 'cancelled', 'timeout']);
  assert.equal(WORK_TERMINAL_STATUS_SET.size, WORK_TERMINAL_STATUSES.length);
  for (const status of WORK_TERMINAL_STATUSES) {
    assert.equal(isWorkTerminalStatus(status), true);
    assert.equal(WORK_TERMINAL_STATUS_SET.has(status), true);
  }
  for (const status of ['queued', 'running', 'skipped'] as const) {
    assert.equal(isWorkTerminalStatus(status), false);
    assert.equal(WORK_TERMINAL_STATUS_SET.has(status), false);
  }
});
