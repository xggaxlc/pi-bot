/**
 * G1 `applyWorkStatus`（`src/runtime/work-status.ts`）：`work_items` 状态迁移唯一写口。
 *
 * 规格：01-spec-workitems-ledger §2.2 / §6 的 C1-g 七条；方案
 * c1g-h-i-plan §1.3 / §1.6。每个用例一个**临时 sqlite**（`mkdtemp`），DDL 从
 * `createWorkItemsSchema()` 来 —— 不碰 `BotDb`、不碰生产库、不裸打开金样本。时钟全部注入（`now`），不真等。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | queued → running → completed | 只有 `terminal:completed` 一条事件；`queued→running` 不写事件 |
 * | 2 | 同一终态写两次 | 第二次 0 行：不产生第二行、事件仍一条、`created_at` / `updated_at` 不动 |
 * | 3 | `applyWorkStatus` 写 `skipped` | 拒绝（合法表里没有这条），行不变、0 事件（§6 第 7 条） |
 * | 4 | 终态互改 / 反向迁移 | 非法迁移拒（`completed→running`）；行已是终态时 CAS 0 行 |
 * | 5 | 取消与超时同时 | 先写入的留下，后到的 0 行（§6 第 4 条） |
 * | 6 | 事件插入失败（触发器） | **不吞错**：整次回滚，行停在 `running`；修好后能重跑且只有一条事件 |
 * | 7 | `turn_limit` 的 failed 被 continue | `running`、`resume_round+1`、reason 仍是 `turn_limit`、`started_at` 刷新为本轮 `now`（不改 `created_at`）、进度「继续中（第 1 轮）」（§6 第 5 条） |
 * | 8 | 可续跑集合外的 failed 被 continue | 停在 `failed`、0 事件（§6 第 6 条）：`unknown` / 空串 / 分身行都不开 |
 * | 9 | 字段不适用（`running→cancelled` 带 `result`） | 拒（`unused-field`），不静默丢参数 |
 * | 10 | 事件表里已有同 key | 当成功返回（`eventReplayed`），UPDATE 仍提交，事件仍一条 |
 * | 11 | 坏状态 / 坏 reason / 坏 `now` | 逐条拒，行不变 |
 * | 12 | `createWorkItemEventsSchema()` 调两次 | 幂等 |
 * | 13 | 源码 | 不发通知、不投卡片、不拼 `report:`（硬要求：那些是 G3 的注入点） |
 * | 14 | `markStarted` 正常路 | 只写 `runtime_task_id`（+ `updated_at`）：status / started_at / deadline_at 不动、0 事件 |
 * | 15 | `markStarted` 第二次 / 行不在 running / 行不在 | `false`，列保持第一次的值；都不写事件 |
 * | 16 | `markStarted` 空 id / 坏 `now` | 抛错（调用方 bug 不当「没拿到」吞掉） |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// 一次性数据目录：`applyWorkStatus` 不读环境，但照仓库其他用例的习惯先钉住，免得将来接线时读到真数据。
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-status-'));
process.env.PI_BOT_DATA = scratch;

const { createWorkItemsSchema } = await import('../src/runtime/work-items-write.js');
const { applyWorkStatus, createWorkItemEventsSchema, legalWorkTransition, markStarted } = await import(
  '../src/runtime/work-status.js'
);

const T0 = 1_700_000_000_000;
let seq = 0;

/** 一个用例一个库：账本 DDL 从 `createWorkItemsSchema()` 来，事件表从 G1 自己的 DDL 来。 */
function freshDb(): DatabaseSync {
  seq += 1;
  const db = new DatabaseSync(path.join(scratch, `status-${seq}.db`));
  createWorkItemsSchema(db);
  createWorkItemEventsSchema(db);
  return db;
}

/** 手写一行 `work_items`：写口只看列，不看 API。 */
function seed(db: DatabaseSync, overrides: Record<string, unknown> = {}): void {
  const row: Record<string, unknown> = {
    id: 'w1',
    kind: 'assignment',
    owner_bot_id: 'pm',
    executor_bot_id: 'dev',
    status: 'queued',
    title: '一张工作项',
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO work_items (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
  ).run(...(Object.values(row) as (string | number | null)[]));
}

type AnyRow = Record<string, any>;

function rowOf(db: DatabaseSync, id = 'w1'): AnyRow {
  return db.prepare('SELECT * FROM work_items WHERE id = ?').get(id) as unknown as AnyRow;
}

function eventsOf(db: DatabaseSync): AnyRow[] {
  return db
    .prepare('SELECT work_id, event_key, from_status, to_status, at, detail FROM work_item_events ORDER BY id')
    .all() as unknown as AnyRow[];
}

function countRows(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM work_items').get() as unknown as { n: number };
  return Number(row.n);
}

test('queued → running → completed：只有 terminal:completed 一条事件，queued→running 不写', () => {
  const db = freshDb();
  seed(db);

  const running = applyWorkStatus(db, {
    workId: 'w1',
    from: 'queued',
    to: 'running',
    now: T0 + 1_000,
    progress: '已派发，等待接单',
    sessionConversationId: 'conv-9',
    runtimeTaskId: 'rt-1',
    startedAt: T0 + 1_000,
    deadlineAt: T0 + 61_000,
  });
  assert.equal(running.applied, true);
  assert.equal(running.event, undefined, 'queued→running 是唯一不写事件的那条');
  assert.equal(running.eventReplayed, false);
  assert.equal(running.row!.status, 'running');
  assert.equal(running.row!.session_conversation_id, 'conv-9');
  assert.equal(running.row!.runtime_task_id, 'rt-1');
  assert.equal(running.row!.started_at, T0 + 1_000);
  assert.equal(running.row!.deadline_at, T0 + 61_000);
  assert.equal(running.row!.progress, '已派发，等待接单');
  assert.equal(eventsOf(db).length, 0);

  const done = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'completed',
    now: T0 + 5_000,
    result: '交付完成',
  });
  assert.equal(done.applied, true);
  assert.equal(done.eventReplayed, false);
  assert.deepEqual(
    { key: done.event!.eventKey, from: done.event!.fromStatus, to: done.event!.toStatus, at: done.event!.at },
    { key: 'terminal:completed', from: 'running', to: 'completed', at: T0 + 5_000 },
  );

  const row = rowOf(db);
  assert.equal(row.status, 'completed');
  assert.equal(row.result, '交付完成');
  assert.equal(row.failure_reason, '', 'completed 一律写空串（§2.1）');
  assert.equal(row.completed_at, T0 + 5_000);
  assert.equal(row.updated_at, T0 + 5_000);
  assert.equal(row.created_at, T0, 'created_at 永不被写口改');

  const events = eventsOf(db);
  assert.deepEqual(
    events.map((event) => event.event_key),
    ['terminal:completed'],
    '没有 queued→running 事件（§6 第 1 条）',
  );
  assert.equal(events[0].work_id, 'w1');
});

test('同一终态写两次：不产生第二行、事件仍一条、created_at / updated_at 不动', () => {
  const db = freshDb();
  seed(db, { status: 'running' });

  const first = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'completed',
    now: T0 + 1_000,
    result: '第一次',
  });
  assert.equal(first.applied, true);

  const second = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'completed',
    now: T0 + 9_000,
    result: '第二次',
  });
  assert.equal(second.applied, false);
  assert.equal(second.rejection!.code, 'no-match');
  assert.equal(second.rejection!.status, 'completed');
  assert.equal(second.event, undefined);

  const row = rowOf(db);
  assert.equal(countRows(db), 1);
  assert.equal(row.status, 'completed');
  assert.equal(row.result, '第一次', '重放不改正文');
  assert.equal(row.updated_at, T0 + 1_000);
  assert.equal(row.completed_at, T0 + 1_000);
  assert.equal(row.created_at, T0);
  assert.equal(eventsOf(db).length, 1, '同一 event_key 不会有第二条');
  assert.deepEqual(second.row, row, '被拒时交出的是当前行');
});

test('skipped 不进写口：拒绝，行不变、0 事件（§6 第 7 条）', () => {
  const db = freshDb();
  seed(db, { status: 'running' });

  const out = applyWorkStatus(db, { workId: 'w1', from: 'running', to: 'skipped', now: T0 + 1_000 });
  assert.equal(out.applied, false);
  assert.equal(out.rejection!.code, 'skipped-not-allowed');
  assert.equal(rowOf(db).status, 'running');
  assert.equal(eventsOf(db).length, 0);
});

test('终态互改：completed → running 是非法迁移；行已终态时 CAS 0 行', () => {
  const db = freshDb();
  seed(db, { status: 'completed', completed_at: T0, result: 'ok' });

  const illegal = applyWorkStatus(db, { workId: 'w1', from: 'completed', to: 'running', now: T0 + 1_000 });
  assert.equal(illegal.rejection!.code, 'illegal-transition');
  assert.match(illegal.rejection!.message, /completed → running/);

  const replay = applyWorkStatus(db, { workId: 'w1', from: 'queued', to: 'running', now: T0 + 1_000 });
  assert.equal(replay.rejection!.code, 'no-match');
  assert.equal(replay.rejection!.status, 'completed');

  assert.equal(rowOf(db).status, 'completed');
  assert.equal(eventsOf(db).length, 0);
});

test('取消与超时同时：先写入的终态留下，后到的 0 行（§6 第 4 条）', () => {
  const db = freshDb();
  seed(db, { status: 'running' });

  const timedOut = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'timeout',
    now: T0 + 60_000,
    error: '任务执行超时',
  });
  assert.equal(timedOut.applied, true);
  assert.equal(timedOut.event!.eventKey, 'terminal:timeout');

  const cancelled = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'cancelled',
    now: T0 + 60_001,
    progress: '已取消',
  });
  assert.equal(cancelled.applied, false);
  assert.equal(cancelled.rejection!.code, 'no-match');

  const row = rowOf(db);
  assert.equal(row.status, 'timeout');
  assert.equal(row.failure_reason, '');
  assert.equal(row.progress, '', '改进度只属于赢家：输掉的那条一个字都没写');
  assert.deepEqual(
    eventsOf(db).map((event) => event.event_key),
    ['terminal:timeout'],
  );
});

test('事件写失败不吞错：整次回滚，行停在 running；修好后能重跑且只有一条事件', () => {
  const db = freshDb();
  seed(db, { status: 'running' });
  db.exec(
    "CREATE TRIGGER deny_event BEFORE INSERT ON work_item_events BEGIN SELECT RAISE(ABORT, 'event table is on fire'); END",
  );

  assert.throws(
    () => applyWorkStatus(db, { workId: 'w1', from: 'running', to: 'completed', now: T0 + 1_000, result: 'ok' }),
    /event table is on fire/,
  );

  const afterFailure = rowOf(db);
  assert.equal(afterFailure.status, 'running', 'CAS 与事件在同一个 savepoint 里：事件没写成，状态也不许留');
  assert.equal(afterFailure.completed_at, null);
  assert.equal(afterFailure.result, '');
  assert.equal(afterFailure.updated_at, T0);
  assert.equal(eventsOf(db).length, 0);

  db.exec('DROP TRIGGER deny_event');
  const retry = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'completed',
    now: T0 + 2_000,
    result: 'ok',
  });
  assert.equal(retry.applied, true);
  assert.equal(rowOf(db).status, 'completed');
  assert.equal(eventsOf(db).length, 1);
});

test('turn_limit 的 failed 被 continue：running、resume_round+1、reason 仍是 turn_limit（§6 第 5 条）', () => {
  const db = freshDb();
  seed(db, {
    status: 'failed',
    failure_reason: 'turn_limit',
    completed_at: T0,
    runtime_task_id: 'rt-old',
    progress: '失败（run 阶段）',
  });

  const out = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: T0 + 2_000 });
  assert.equal(out.applied, true);
  assert.equal(out.event!.eventKey, 'continue:1');
  assert.equal(out.event!.fromStatus, 'failed');
  assert.equal(out.event!.toStatus, 'running');

  const row = rowOf(db);
  assert.equal(row.status, 'running');
  assert.equal(row.resume_round, 1);
  assert.equal(row.failure_reason, 'turn_limit', 'reason 保持到下一轮 report 覆盖');
  assert.equal(row.completed_at, null);
  assert.equal(row.started_at, T0 + 2_000, 'failed→running 把 started_at 写成这一轮的 now');
  assert.equal(row.created_at, T0, '不碰 created_at');
  assert.equal(row.runtime_task_id, null, '停下的 harness 任务已终态：续跑的 id 等 createTask 回来再写');
  assert.equal(row.progress, '继续中（第 1 轮）', '续跑的兜底进度文案');
  // D263 把 provider_error 也放进了同一条 CAS，但两种原因的进度文案必须分开：把 CASE 写反 / 写死成
  // 「重试中」，turn_limit 的用户就会被告诉自己在重试一个没出错的供应商。
  assert.notEqual(row.progress, '重试中（第 1 轮）', 'turn_limit 不叫重试');
  assert.deepEqual(
    eventsOf(db).map((event) => event.event_key),
    ['continue:1'],
  );

  const again = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: T0 + 3_000 });
  assert.equal(again.applied, false, '双击的第二次 0 行，resume_round 不会加两次');
  assert.equal(rowOf(db).resume_round, 1);
  assert.equal(eventsOf(db).length, 1);
});

test('failed → running 传入 startedAt 时用它做本轮起点，不传则用 now', () => {
  const db = freshDb();
  seed(db, {
    status: 'failed',
    failure_reason: 'turn_limit',
    started_at: T0,
    completed_at: T0 + 1_000,
  });

  const explicit = applyWorkStatus(db, {
    workId: 'w1',
    from: 'failed',
    to: 'running',
    now: T0 + 9_000,
    startedAt: T0 + 8_000,
  });
  assert.equal(explicit.applied, true);
  assert.equal(rowOf(db).started_at, T0 + 8_000);
  assert.equal(rowOf(db).created_at, T0);
});

test('provider_error 的 failed 被 continue：reason 不被改写，进度是「重试中（第 1 轮）」（D263）', () => {
  const db = freshDb();
  seed(db, {
    status: 'failed',
    failure_reason: 'provider_error',
    completed_at: T0,
    runtime_task_id: 'rt-old',
    progress: '模型服务出错',
    error: '模型服务出错：quota exceeded',
  });

  const out = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: T0 + 2_000 });
  assert.equal(out.applied, true, 'provider_error 现在也在可续跑集合里');
  assert.equal(out.event!.eventKey, 'continue:1');
  assert.equal(out.event!.fromStatus, 'failed');
  assert.equal(out.event!.toStatus, 'running');

  const row = rowOf(db);
  assert.equal(row.status, 'running');
  assert.equal(row.resume_round, 1, '与 turn_limit 同一套轮次账本');
  assert.equal(
    row.failure_reason,
    'provider_error',
    '这条迁移不写 failure_reason：下一轮再挂的时候还要知道它是供应商报错（下一轮 report 才覆盖）',
  );
  assert.equal(row.completed_at, null);
  assert.equal(row.runtime_task_id, null, '停下的 harness 任务已终态：续跑的 id 等 createTask 回来再写');
  assert.equal(row.progress, '重试中（第 1 轮）', 'provider_error 的进度文案是「重试中」，不是「继续中」');
  assert.equal(row.error, '模型服务出错：quota exceeded', '供应商原文不被这条迁移洗掉');
  assert.deepEqual(
    eventsOf(db).map((event) => event.event_key),
    ['continue:1'],
  );

  // 双击也只开一轮：CASE 改了，CAS 的原子性不能变松。
  const again = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: T0 + 3_000 });
  assert.equal(again.applied, false, '双击的第二次 0 行');
  assert.equal(rowOf(db).resume_round, 1);
  assert.equal(eventsOf(db).length, 1);
});

test('unknown 的 failed 不被 continue：停在 failed、0 事件（§6 第 6 条）', () => {
  const db = freshDb();
  seed(db, { status: 'failed', failure_reason: 'unknown', completed_at: T0 });

  const out = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: T0 + 2_000 });
  assert.equal(out.applied, false);
  assert.equal(out.rejection!.code, 'no-match');
  assert.equal(rowOf(db).status, 'failed');
  assert.equal(rowOf(db).resume_round, 0);
  assert.equal(eventsOf(db).length, 0);
});

test('空串 failure_reason 的 failed 不被 continue：0 行、0 事件（D263 只多收了一个非空值）', () => {
  // 空串不是「一种失败原因」，是「不是结算出来的失败」（completed / timeout / cancelled 也写空串）。
  // allowlist 放宽成 `IN ('turn_limit','provider_error','')` 或恒 true 时，这一条会把已完成的旧行重新推开。
  const db = freshDb();
  seed(db, { status: 'failed', failure_reason: '', completed_at: T0, progress: '运行未产出结果' });

  const out = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: T0 + 2_000 });
  assert.equal(out.applied, false);
  assert.equal(out.rejection!.code, 'no-match');
  const row = rowOf(db);
  assert.equal(row.status, 'failed');
  assert.equal(row.resume_round, 0, 'resume_round 不变');
  assert.equal(row.progress, '运行未产出结果', '进度也不被改写成「重试中」');
  assert.equal(eventsOf(db).length, 0);
});

test("尾随空格的 'provider_error ' 也不被 continue：0 行、0 事件（字面量相等，不做 trim）", () => {
  // 写成 `IN (...)` 之后最容易松掉的就是「相似值」：`'provider_error '` 不是 `provider_error`。
  // 前端 `continueState` 也不收它（`test/continue-state.test.ts` 的反控），两边一致。
  const db = freshDb();
  seed(db, { status: 'failed', failure_reason: 'provider_error ', completed_at: T0 });

  const out = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: T0 + 2_000 });
  assert.equal(out.applied, false);
  assert.equal(out.rejection!.code, 'no-match');
  assert.equal(rowOf(db).resume_round, 0);
  assert.equal(eventsOf(db).length, 0);
});

test('failed → running 只给 assignment：分身行（turn_limit）不被续', () => {
  const db = freshDb();
  seed(db, { kind: 'subagent', status: 'failed', failure_reason: 'turn_limit', completed_at: T0 });

  const out = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: T0 + 2_000 });
  assert.equal(out.applied, false);
  assert.equal(out.rejection!.code, 'no-match');
  assert.equal(rowOf(db).status, 'failed');
  assert.equal(eventsOf(db).length, 0);
});

test('字段不适用就拒（不静默丢参数）：running → cancelled 带 result', () => {
  const db = freshDb();
  seed(db, { status: 'running' });

  const out = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'cancelled',
    now: T0 + 1_000,
    result: '不该被写进去',
  });
  assert.equal(out.applied, false);
  assert.equal(out.rejection!.code, 'unused-field');
  assert.match(out.rejection!.message, /result/);
  assert.equal(rowOf(db).status, 'running');
  assert.equal(eventsOf(db).length, 0);
});

test('running → failed 落 D146 的原因与 error 原文，detail 进事件', () => {
  const db = freshDb();
  seed(db, { status: 'running' });

  const out = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'failed',
    now: T0 + 7_000,
    error: '模型服务出错：quota exceeded',
    failureReason: 'provider_error',
    progress: '模型服务出错',
    detail: 'run 阶段',
  });
  assert.equal(out.applied, true);
  assert.equal(out.event!.eventKey, 'terminal:failed');
  assert.equal(out.event!.detail, 'run 阶段');

  const row = rowOf(db);
  assert.equal(row.status, 'failed');
  assert.equal(row.failure_reason, 'provider_error');
  assert.equal(row.error, '模型服务出错：quota exceeded');
  assert.equal(row.progress, '模型服务出错');
  assert.equal(row.completed_at, T0 + 7_000);
});

test('queued → failed 是 open-failed；queued / running 取消共用 cancel 事件名', () => {
  const db = freshDb();
  seed(db, { id: 'a', status: 'queued' });
  seed(db, { id: 'b', status: 'running' });
  seed(db, { id: 'c', status: 'queued' });

  const openFailed = applyWorkStatus(db, {
    workId: 'a',
    from: 'queued',
    to: 'failed',
    now: T0 + 10,
    error: '目标 Bot 不在',
    failureReason: 'unknown',
  });
  assert.equal(openFailed.event!.eventKey, 'open-failed');
  assert.equal(rowOf(db, 'a').failure_reason, 'unknown');

  applyWorkStatus(db, { workId: 'b', from: 'running', to: 'cancelled', now: T0 + 20, progress: '已取消' });
  applyWorkStatus(db, { workId: 'c', from: 'queued', to: 'cancelled', now: T0 + 30 });
  assert.equal(rowOf(db, 'b').status, 'cancelled');
  assert.equal(rowOf(db, 'c').status, 'cancelled');
  assert.equal(rowOf(db, 'c').completed_at, T0 + 30);

  assert.deepEqual(
    eventsOf(db).map((event) => `${event.work_id}:${event.event_key}`),
    ['a:open-failed', 'b:cancel', 'c:cancel'],
  );
});

test('事件表里已有同 key：当成功返回，UPDATE 仍提交，事件仍一条', () => {
  const db = freshDb();
  seed(db, { status: 'running' });
  // 人为造出「事件已在、行还没到终态」：只有这种局面才会撞唯一约束（正常路径一个 savepoint 内不可能）。
  db.prepare(
    "INSERT INTO work_item_events (work_id, event_key, from_status, to_status, at, detail) VALUES ('w1', 'terminal:completed', 'running', 'completed', ?, 'pre')",
  ).run(T0);

  const out = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'completed',
    now: T0 + 500,
    result: 'ok',
  });
  assert.equal(out.applied, true);
  assert.equal(out.eventReplayed, true);
  assert.equal(out.event!.detail, 'pre', '交出去的是表里那一行');
  assert.equal(rowOf(db).status, 'completed');
  assert.equal(eventsOf(db).length, 1);
});

test('坏状态 / 坏 reason / 坏 now：逐条拒，行不变', () => {
  const db = freshDb();
  seed(db, { status: 'running' });

  const badStatus = applyWorkStatus(db, {
    workId: 'w1',
    from: 'bogus' as never,
    to: 'running',
    now: T0 + 1,
  });
  assert.equal(badStatus.rejection!.code, 'unknown-status');

  const badReason = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'failed',
    now: T0 + 1,
    failureReason: 'nope' as never,
  });
  assert.equal(badReason.rejection!.code, 'bad-failure-reason');

  const badNow = applyWorkStatus(db, { workId: 'w1', from: 'running', to: 'completed', now: Number.NaN });
  assert.equal(badNow.rejection!.code, 'bad-timestamp');

  const missing = applyWorkStatus(db, { workId: 'nope', from: 'queued', to: 'running', now: T0 + 1 });
  assert.equal(missing.rejection!.code, 'not-found');
  assert.equal(missing.row, undefined);

  assert.equal(rowOf(db).status, 'running');
  assert.equal(eventsOf(db).length, 0);
});

test('legalWorkTransition：§2.2 的八条都合法，反向与终态互改都不合法', () => {
  const legal: Array<[string, string]> = [
    ['queued', 'running'],
    ['queued', 'failed'],
    ['queued', 'cancelled'],
    ['running', 'completed'],
    ['running', 'failed'],
    ['running', 'timeout'],
    ['running', 'cancelled'],
    ['failed', 'running'],
  ];
  for (const [from, to] of legal) {
    assert.equal(legalWorkTransition(from as never, to as never), true, `${from} → ${to} 应当合法`);
  }
  const illegal: Array<[string, string]> = [
    ['completed', 'running'],
    ['cancelled', 'running'],
    ['timeout', 'running'],
    ['running', 'queued'],
    ['failed', 'completed'],
    ['queued', 'timeout'],
    ['running', 'running'],
    ['skipped', 'running'],
  ];
  for (const [from, to] of illegal) {
    assert.equal(legalWorkTransition(from as never, to as never), false, `${from} → ${to} 不该合法`);
  }
});

test('createWorkItemEventsSchema 幂等（第二遍不报错、行还在）', () => {
  const db = freshDb();
  seed(db, { status: 'running' });
  applyWorkStatus(db, { workId: 'w1', from: 'running', to: 'completed', now: T0 + 1, result: 'ok' });
  createWorkItemEventsSchema(db);
  createWorkItemEventsSchema(db);
  assert.equal(eventsOf(db).length, 1);
});

test('写口不发通知、不投卡片、不拼 request id（G1 只写库）', () => {
  const targets = [
    '../src/runtime/work-status.ts',
    '../src/db/work-items-status.ts',
    '../src/db/work-items-schema.ts',
  ];
  const banned = ['report:', 'report-cancel:', 'report-batch:', 'deliverTerminal', 'deliverCancel', 'notifyRoutine', '.submit('];
  for (const rel of targets) {
    const source = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    // 注释里点了名（「这些是 G3 的注入点」），所以只看代码。
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const token of banned) {
      assert.equal(code.includes(token), false, `${rel} 的代码里不该出现 ${token}`);
    }
  }
});

// ---------------------------------------------------------------- markStarted（G4 缺口②）

/**
 * 续跑轮的 `runtime_task_id`：窄写入，不是状态迁移。
 *
 * 这条函数的全部意义是「**只填一次**、只填那一列」：状态在 claim 的那一刻就已经是 `running` 了（`failed→running`；
 * 派发那条路更早，行还是 `queued`，见下面第二条用例），
 * 新的 harness 任务 id 要等 `createTask` 回来才知道，而规格 §2.2 不给它开相位。所以它不许顺手改 status /
 * started_at，也不许写事件——写了就是把「一次刷新」记成一次状态迁移。
 */
test('markStarted：只填 runtime_task_id 一次，不动 status / started_at，不写事件', () => {
  const db = freshDb();
  seed(db, { status: 'running', started_at: T0, deadline_at: T0 + 60_000 });

  const first = markStarted(db, 'w1', 'rt-2', T0 + 5_000);
  assert.equal(first, true, '第一次该赢');
  const row = rowOf(db, 'w1');
  assert.equal(row.runtime_task_id, 'rt-2');
  assert.equal(row.updated_at, T0 + 5_000, 'now 只给记账列');
  assert.equal(row.status, 'running', '不改 status');
  assert.equal(row.started_at, T0, '不改 started_at');
  assert.equal(row.deadline_at, T0 + 60_000, '不改 deadline_at');
  assert.equal(row.completed_at, null);
  assert.deepEqual(eventsOf(db), [], '没有状态迁移，就没有事件');

  // 第二次（重放 / 迟到的第二个 id）：changes=0，一个字符都不改。
  const second = markStarted(db, 'w1', 'rt-3', T0 + 6_000);
  assert.equal(second, false);
  const after = rowOf(db, 'w1');
  assert.equal(after.runtime_task_id, 'rt-2', '只填一次：不把更晚的 id 盖回旧的');
  assert.equal(after.updated_at, T0 + 5_000, '没写就不该动 updated_at');
});

test('markStarted：queued 也写（派发返回时行还没 running），终态 / 行不存在返回 false', () => {
  const db = freshDb();
  seed(db, { id: 'queued', status: 'queued' });
  seed(db, { id: 'failed', status: 'failed' });
  seed(db, { id: 'done', status: 'completed' });

  // G4b-wire：`assignTask` / `startSubagent` 拿到 `createTask` 的 id 时行还是 `queued`（`queued→running` 是
  // `open` 里 `apply` 的活）。这一列不写上，`open` 一抛错行就既没终态也没 harness id——`cancel_task` 会当成
  // 「还没启动」、`reconcile` 也认不出该 abort 谁。所以 `queued` 必须写，而且照样只填一列。
  assert.equal(markStarted(db, 'queued', 'rt-q', T0 + 1), true, 'queued 要写');
  assert.equal(rowOf(db, 'queued').runtime_task_id, 'rt-q');
  assert.equal(rowOf(db, 'queued').status, 'queued', '不改 status');

  for (const id of ['failed', 'done']) {
    assert.equal(markStarted(db, id, 'rt-x', T0 + 1), false, `${id} 不该被写`);
    assert.equal(rowOf(db, id).runtime_task_id, null);
  }
  assert.equal(markStarted(db, 'ghost', 'rt-x', T0 + 1), false, '行不存在也是 false，不是抛错');
  assert.deepEqual(eventsOf(db), []);
});

test('markStarted：空 id 抛错（调用方没拿到 id，不当成「没有」）', () => {
  const db = freshDb();
  seed(db, { status: 'running' });
  assert.throws(() => markStarted(db, 'w1', '', T0 + 1), /runtimeTaskId 不能为空/);
  assert.throws(() => markStarted(db, 'w1', '   ', T0 + 1), /runtimeTaskId 不能为空/);
  assert.throws(() => markStarted(db, 'w1', 'rt-1', Number.NaN), /now 不是有限数/);
  assert.equal(rowOf(db, 'w1').runtime_task_id, null);
});

test('markStarted：续跑真流程（failed→running 清列 → createTask 回来后填一次）', () => {
  const db = freshDb();
  seed(db, {
    kind: 'assignment',
    status: 'failed',
    failure_reason: 'turn_limit',
    resume_round: 0,
    runtime_task_id: 'rt-old',
    started_at: T0,
    completed_at: T0 + 1_000,
  });

  const claim = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: T0 + 2_000 });
  assert.equal(claim.applied, true);
  assert.equal(claim.row!.runtime_task_id, null, 'claim 时新 id 还不知道，先清空');
  assert.equal(claim.row!.started_at, T0 + 2_000, '续跑刷新本轮 started_at');
  assert.equal(claim.row!.created_at, T0, '不碰 created_at');

  assert.equal(markStarted(db, 'w1', 'rt-new', T0 + 2_100), true);
  const row = rowOf(db, 'w1');
  assert.equal(row.runtime_task_id, 'rt-new');
  assert.equal(row.started_at, T0 + 2_000, 'markStarted 不改 started_at');
  assert.equal(row.resume_round, 1);
  assert.equal(row.failure_reason, 'turn_limit', 'reason 保持到下一轮 report 覆盖');
  assert.deepEqual(
    eventsOf(db).map((event) => event.event_key),
    ['continue:1'],
    'markStarted 自己不再写事件',
  );
});

test('多轮续跑：running→failed / running→completed 按 resume_round 区分 event_key，不撞唯一约束', () => {
  const db = freshDb();
  seed(db, { kind: 'assignment', status: 'running', resume_round: 0 });

  const fail0 = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'failed',
    now: T0 + 1_000,
    error: 'reached turn limit',
    failureReason: 'turn_limit',
  });
  assert.equal(fail0.applied, true);
  assert.equal(fail0.event!.eventKey, 'terminal:failed');

  const cont1 = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: T0 + 2_000 });
  assert.equal(cont1.applied, true);
  assert.equal(cont1.event!.eventKey, 'continue:1');

  const fail1 = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'failed',
    now: T0 + 3_000,
    error: 'reached turn limit again',
    failureReason: 'turn_limit',
  });
  assert.equal(fail1.applied, true);
  assert.equal(fail1.event!.eventKey, 'terminal:failed:1');

  const cont2 = applyWorkStatus(db, { workId: 'w1', from: 'failed', to: 'running', now: T0 + 4_000 });
  assert.equal(cont2.applied, true);
  assert.equal(cont2.event!.eventKey, 'continue:2');

  const done2 = applyWorkStatus(db, {
    workId: 'w1',
    from: 'running',
    to: 'completed',
    now: T0 + 5_000,
    result: '最终完成',
  });
  assert.equal(done2.applied, true);
  assert.equal(done2.event!.eventKey, 'terminal:completed:2');

  assert.deepEqual(
    eventsOf(db).map((event) => event.event_key),
    ['terminal:failed', 'continue:1', 'terminal:failed:1', 'continue:2', 'terminal:completed:2'],
  );
  assert.equal(rowOf(db).status, 'completed');
  assert.equal(rowOf(db).resume_round, 2);
});
