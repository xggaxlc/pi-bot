/**
 * #533 的遗留一：`failed → running`（点「继续交代」）把 `started_at` 刷成本次 claim 的时刻，
 * 而这一轮**没真正开起来**时走 `revertContinueRow` 回退到 `failed`。回退若不把起点还回去，
 * 这张卡的「耗时」就变成 ≈0（claim 时刻 → 回退时刻），以前显示的是 created → completed 的整段。
 *
 * 判据：
 * 1. 回退后 `work_items.started_at` 是 NULL，`BoardTask.startedAt` 也是 NULL（前端据此退 `createdAt`）；
 * 2. 用前端同一个函数（`handoffDescribe.formatWorkElapsedLabel`）算出来的耗时是整段，不是「不到 1 分钟」。
 *
 * 负对照：把 `revertContinueRow` 里的 `startedAt: null` 去掉，第 2 条必须红（见 PR 正文）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { importWeb } from './helpers/web.js';

// 一次性数据目录：本用例只碰自己的临时 sqlite，但 `work-reconcile` 会连带加载 `db.js`，别读到真数据。
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-elapsed-'));
process.env.PI_BOT_DATA = scratch;

const { createWorkItemsSchema } = await import('../src/runtime/work-items-write.js');
const { applyWorkStatus, createWorkItemEventsSchema } = await import('../src/runtime/work-status.js');
const { revertContinueRow } = await import('../src/runtime/work-reconcile.js');
const { readAssignment } = await import('../src/runtime/work-items-read.js');

const { formatWorkElapsedLabel, formatWorkDurationParts } = await importWeb<{
  formatWorkElapsedLabel: (input: {
    status?: string;
    createdAt?: number | null;
    startedAt?: number | null;
    updatedAt?: number | null;
    completedAt?: number | null;
    now?: number;
  }) => string;
  formatWorkDurationParts: (ms: number) => string;
}>('features/chat/handoff/handoffDescribe');

const MINUTE = 60_000;
// `revertContinueRow` 内部用的是真墙钟（`Date.now()`）：起点只能围着「现在」摆，不能钉死一个历史时刻，
// 否则「耗时」差出几年，量级断言就没意义了。
const T0 = Date.now() - 42 * MINUTE;
let seq = 0;

function freshDb(): DatabaseSync {
  seq += 1;
  const db = new DatabaseSync(path.join(scratch, `elapsed-${seq}.db`));
  createWorkItemsSchema(db);
  createWorkItemEventsSchema(db);
  return db;
}

function seed(db: DatabaseSync, overrides: Record<string, unknown> = {}): void {
  const row: Record<string, unknown> = {
    id: 'w1',
    kind: 'assignment',
    owner_bot_id: 'pm',
    executor_bot_id: 'dev',
    status: 'failed',
    title: '一张跑过一轮的工单',
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO work_items (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
  ).run(...(Object.values(row) as (string | number | null)[]));
}

function rowOf(db: DatabaseSync, id = 'w1'): Record<string, any> {
  return db.prepare('SELECT * FROM work_items WHERE id = ?').get(id) as unknown as Record<string, any>;
}

/** `revertContinueRow` 只用 `db.db` / `db.getTask` / `events.publish`：真库 + 真读口，别的一律不碰。 */
function deps(db: DatabaseSync): { db: any; events: any; published: any[] } {
  const published: any[] = [];
  return {
    published,
    db: {
      db,
      getTask: (id: string) => {
        const row = rowOf(db, id);
        return row === undefined ? undefined : readAssignment(row as any);
      },
    },
    events: { publish: (event: any) => published.push(event) },
  };
}

test('「继续没开起来」回退后 started_at 是 NULL，耗时回到 created → completed 的整段', () => {
  const db = freshDb();
  // 第一轮：created → 跑了 12 分钟 → turn_limit 停住。
  seed(db, {
    started_at: T0,
    failure_reason: 'turn_limit',
    completed_at: T0 + 12 * MINUTE,
    resume_round: 0,
    error: 'turn limit',
  });

  // 点「继续交代」：claim 把起点刷成本次点击的时刻（第一轮跑完的 41 分钟之后）。
  const claimedAt = T0 + 41 * MINUTE;
  const claimed = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: claimedAt });
  assert.equal(claimed.applied, true);
  assert.equal(rowOf(db).started_at, claimedAt, 'claim 之后起点是这一轮');

  // 任务会话不在 / 正忙：这一轮没开起来，回退。
  const d = deps(db);
  const running = d.db.getTask('w1');
  revertContinueRow(d, running);

  const row = rowOf(db);
  assert.equal(row.status, 'failed', '回退回 failed');
  assert.equal(row.resume_round, 1, '轮次不回收（下一次点击用下一个 round）');
  assert.equal(row.completed_at, row.updated_at, '回退时刻就是这次的终点');
  assert.equal(row.started_at, null, '起点必须清回去：这一轮根本没跑');
  assert.equal(row.created_at, T0, '不碰 created_at');
  assert.deepEqual(
    d.published.map((event) => event.data.id),
    ['w1'],
    '回退后照旧发一次 task 事件，前端能立刻刷',
  );

  // 前端口径：`BoardTask.startedAt` 为 NULL 时退 `createdAt`。
  const task = d.db.getTask('w1');
  assert.equal(task.startedAt, null, 'BoardTask.startedAt 是 NULL（不是 claim 时刻）');

  const elapsedInput = {
    status: task.status,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    completedAt: task.completedAt,
    now: row.completed_at,
  };
  const label = formatWorkElapsedLabel(elapsedInput);
  const wholeSpan = formatWorkDurationParts(Number(row.completed_at) - T0);
  assert.ok(label.startsWith(`耗时 ${wholeSpan}`), `耗时应当是 created → completed 的整段（${wholeSpan}），实际 ${label}`);
  assert.ok(!label.includes('不到 1 分钟'), `不该显示 ≈0 的耗时：${label}`);

  // 反面对照（同一份数据，只把起点换回 claim 时刻）：这就是修之前的样子——只剩回退前那一瞬间。
  const stale = formatWorkElapsedLabel({ ...elapsedInput, startedAt: claimedAt });
  const staleSpan = formatWorkDurationParts(Number(row.completed_at) - claimedAt);
  assert.notEqual(staleSpan, wholeSpan, '整段与 ≈0 的差值就是这条用例的意义');
  assert.ok(stale.startsWith(`耗时 ${staleSpan}`), `起点留着 claim 时刻时只显示 ${staleSpan}，实际 ${stale}`);
  assert.ok(!stale.startsWith(`耗时 ${wholeSpan}`), '修之前不可能显示整段');
});

test('继续成功的那一轮照旧把 started_at 写成新起点（回退修复不误伤正常续跑）', () => {
  const db = freshDb();
  seed(db, { started_at: T0, failure_reason: 'turn_limit', completed_at: T0 + 12 * MINUTE });

  const claimedAt = T0 + 41 * MINUTE;
  const claimed = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: claimedAt });
  assert.equal(claimed.applied, true);
  assert.equal(rowOf(db).started_at, claimedAt);

  // 这一轮真跑起来了：终态写 completed，起点保持本轮起点（进行中显示的是这一轮，不是第一轮）。
  applyWorkStatus(db, { workId: 'w1', from: 'running', to: 'completed', now: claimedAt + 3 * MINUTE, result: 'ok' });
  assert.equal(rowOf(db).started_at, claimedAt, 'running→completed 不动起点');
  assert.equal(rowOf(db).completed_at, claimedAt + 3 * MINUTE);
});
