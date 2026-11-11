/**
 * C1-f2 工单 C：`work_items` 的写语句（`src/runtime/work-items-mutate.ts`）。
 *
 * 方案 `docs/refactor/c1f2-plan.md` §4 / §7 C；门禁 N8 / N9 / N10 的库级断言——直接调 mutate，
 * **不经 `BotDb`**（接线是工单 D）。
 *
 * 每个用例一个 `DatabaseSync(':memory:')`，只有本进程内存里的表；并发那个用例用 `mkdtemp` 下的一次性文件库
 * （两个连接才能真的撞）。`PI_BOT_DATA` 指到 `mkdtemp` 的一次性目录，**不打开生产库**、不读写 `~/.pi-bot`。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 源码守卫 | 只 `import type`；没有旧三表的写语句；没有 `INSERT OR IGNORE` |
 * | 2 | N8 upsert 幂等 | 同 id 第二次是 UPDATE（可变列全更新），永不覆盖的列不动，行数仍是 1，旧表一行没动 |
 * | 3 | N8 父链 | 写入时就挂上唯一候选父；多候选 / 成环不挂 |
 * | 4 | N9 分身 UPDATE | `continue_of` / `round` 不改，状态类列照改 |
 * | 5 | N9 claim 并发 | 两个连接交错只成功一次，`resume_round` 只加一次；写事务里的人没提交时另一个进程插不进来 |
 * | 6 | N9 claim 条件 | 只有 `failed` + `turn_limit` 的 assignment 能被抢 |
 * | 7 | N10 upsertRoutineRow | 槽位冲突不插第二行（返回 false，一行没写）；同 id 是 UPDATE；手动触发（NULL 槽位）不受限 |
 * | 8 | §3.1 五列往返 | `skipped` 行的 `skip_reason` / `scheduled_at` 写得进读得出；`updated_at` 由运行行派生 |
 * | 9 | N10 prune | 两池各留 keep 行、互不挤占、`running` 不动、孤儿删掉、第二遍 0 |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// 一次性数据目录：`src/config.ts` 若被间接读到也只会读这里，不会指向生产的数据目录。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workitems-mutate-'));
process.env.PI_BOT_DATA = data;

const { claimAssignmentContinue, pruneRoutineRows, upsertAssignment, upsertRoutineRow, upsertSubagentRow, PARENT_CHAIN_LIMIT } =
  await import('../src/runtime/work-items-mutate.js');
// 写模块的父链上限与读模块的 `DEPTH_LIMIT` 必须是同一个数（写模块自己不能 import 它，那条会变成运行依赖）。
const { DEPTH_LIMIT } = await import('../src/runtime/work-items-read.js');

const T0 = 1_700_000_000_000;

/** 模块源码（去掉注释）：用例 1 扫的是代码，不是文档里提到的 `INSERT INTO tasks`。 */
const sourceText = fs.readFileSync(new URL('../src/runtime/work-items-mutate.ts', import.meta.url), 'utf8');
const sourceCode = sourceText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/**
 * §1 的 DDL + §3.1 的五列，逐字对齐 `work-items-write.ts` 的 `createWorkItemsSchema()`。
 *
 * `status` 的 CHECK 是**七值**（多一个 `skipped`）：`scheduled_task_runs` 自 D151 起有第七个状态，
 * 扩 CHECK 是另一单的事（`work-items-map.ts` 的 `WORK_ITEM_STATUSES` 今天还是六值），写路径不改 DDL，
 * 所以夹具自己按真实取值建表——否则 `pruneRoutineRows` 的跳过池根本没有行可放。
 */
function createTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE work_items (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('assignment', 'subagent', 'routine_run')),
      owner_bot_id TEXT NOT NULL, executor_bot_id TEXT NOT NULL, parent_work_id TEXT,
      origin_conversation_id TEXT, executor_dm_id TEXT, session_conversation_id TEXT,
      runtime_task_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled','timeout','skipped')),
      continue_of TEXT, round INTEGER,
      title TEXT NOT NULL, spec TEXT NOT NULL DEFAULT '', progress TEXT NOT NULL DEFAULT '',
      result TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', turns INTEGER, cost REAL,
      priority TEXT CHECK (priority IS NULL OR priority IN ('low','normal','high')),
      pending_change_id TEXT, schedule_id TEXT,
      started_at INTEGER, deadline_at INTEGER, delivered_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER,
      meta TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta)),
      failure_reason TEXT NOT NULL DEFAULT '',
      resume_round INTEGER NOT NULL DEFAULT 0,
      scheduled_at INTEGER, skip_reason TEXT, woken_at INTEGER
    );
    CREATE INDEX idx_work_items_executor_bot_id_status ON work_items(executor_bot_id, status);
    CREATE INDEX idx_work_items_owner_bot_id_status ON work_items(owner_bot_id, status);
    CREATE INDEX idx_work_items_origin_conversation_id ON work_items(origin_conversation_id);
    CREATE INDEX idx_work_items_session_conversation_id ON work_items(session_conversation_id);
    CREATE INDEX idx_work_items_parent_work_id ON work_items(parent_work_id);
    CREATE INDEX idx_work_items_created_at ON work_items(created_at DESC);
    CREATE INDEX idx_work_items_runtime_task_id ON work_items(runtime_task_id);
    CREATE INDEX idx_work_items_schedule_id_started_at ON work_items(schedule_id, started_at DESC);
    CREATE UNIQUE INDEX idx_work_items_routine_slot
      ON work_items(schedule_id, scheduled_at) WHERE kind = 'routine_run' AND scheduled_at IS NOT NULL;
    CREATE INDEX idx_work_items_executor_dm_id ON work_items(executor_dm_id) WHERE kind = 'assignment';
    -- 计划表不搬（规格 §2）：prune 的孤儿判定与「每个计划」的列表都从这里来。
    CREATE TABLE IF NOT EXISTS scheduled_tasks (id TEXT PRIMARY KEY);
  `);
}

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  createTable(db);
  return db;
}

/** 旧三表里只建 `tasks` 一张：写路径不应该碰它（工单 D 之前它们还在，§4 不双写）。 */
function createLegacyTasks(db: DatabaseSync): void {
  db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, updated_at INTEGER)');
  db.prepare('INSERT INTO tasks (id, status, updated_at) VALUES (?, ?, ?)').run('t1', 'queued', T0);
}

function rows(db: DatabaseSync, sql: string, ...params: (string | number | null)[]): Record<string, unknown>[] {
  return db.prepare(sql).all(...params) as unknown as Record<string, unknown>[];
}

function row(db: DatabaseSync, id: string): Record<string, unknown> {
  const found = rows(db, 'SELECT * FROM work_items WHERE id = ?', id);
  assert.equal(found.length, 1, `work_items 里 id=${id} 的行数`);
  return found[0];
}

function count(db: DatabaseSync): number {
  return Number((rows(db, 'SELECT COUNT(*) AS n FROM work_items')[0]?.n as number) ?? 0);
}

/** 一张 `BoardTask`，字段一个不少（`depth` 是派生值，写路径不落列）。 */
function task(overrides: Record<string, unknown> = {}): {
  id: string;
  [key: string]: unknown;
} {
  return {
    id: 't1',
    title: '一张工单',
    spec: '按规格做',
    priority: 'normal',
    status: 'queued',
    fromBotId: 'pi-bot-pm',
    fromConversationId: '2697',
    toBotId: 'pi-bot-2',
    conversationId: '2725',
    taskConversationId: '3001',
    runtimeTaskId: 'rt-1',
    depth: 1,
    progress: '',
    result: '',
    error: '',
    createdAt: T0,
    updatedAt: T0,
    completedAt: null,
    ...overrides,
  };
}

/** 一次定时运行，字段一个不少。 */
function run(overrides: Record<string, unknown> = {}): { id: string; [key: string]: unknown } {
  return {
    id: 'r1',
    scheduleId: 'sc1',
    botId: 'pi-bot-2',
    trigger: 'scheduled',
    status: 'running',
    workerConversationId: '4001',
    runtimeTaskId: 'rt-run-1',
    startedAt: T0,
    completedAt: null,
    result: '',
    error: '',
    notifiedAt: null,
    scheduledAt: T0,
    skipReason: null,
    wokenAt: null,
    ...overrides,
  };
}

/** 一次分身运行，字段一个不少。 */
function subagent(overrides: Record<string, unknown> = {}): { id: string; [key: string]: unknown } {
  return {
    id: 'sa1',
    botId: 'pi-bot-2',
    parentConversationId: '3001',
    subagentConversationId: '3100',
    runtimeTaskId: 'rt-sa-1',
    continueOf: null,
    round: 1,
    title: '一个分身',
    spec: '查一下',
    status: 'running',
    progress: '',
    result: '',
    error: '',
    createdAt: T0,
    updatedAt: T0,
    completedAt: null,
    ...overrides,
  };
}

// 类型是 `unknown` 的口子：夹具函数返回宽对象，`mutate` 的签名要 `BoardTask` / `SubagentRun` / `ScheduledTaskRun`。
const cast = (value: unknown) => value as never;

test('1. 源码守卫：只 import type、没有旧三表的写语句、没有 INSERT OR IGNORE', () => {
  const readImport = sourceCode.split('\n').filter((line) => line.includes('work-items-read.js'));
  assert.equal(readImport.length, 1, readImport.join(' | '));
  assert.match(
    readImport[0],
    /^import type \{ [^}]+ \} from '\.\/work-items-read\.js';$/,
    '写模块只能 import type：不能把读模块的运行代码拉进写路径',
  );
  for (const table of ['tasks', 'subagent_runs', 'scheduled_task_runs']) {
    assert.doesNotMatch(
      sourceCode,
      new RegExp(`(INSERT INTO|UPDATE|DELETE FROM)\\s+${table}\\b`, 'i'),
      `写路径不许碰旧表 ${table}`,
    );
  }
  assert.doesNotMatch(sourceCode, /INSERT OR IGNORE/i, '主键撞车不能被吃成 false');
  // 三个 upsert 都是 ON CONFLICT(id) DO UPDATE（回填的 DO NOTHING 不是 upsert）。
  assert.equal((sourceCode.match(/ON CONFLICT\(id\) DO UPDATE/g) ?? []).length, 3);
  assert.match(sourceCode, /ON CONFLICT\(schedule_id, scheduled_at\)[\s\S]{0,120}DO NOTHING/);
  assert.equal(PARENT_CHAIN_LIMIT, DEPTH_LIMIT, '父链上限两处同值');
});

test('2. N8 upsert 幂等：同 id 第二次是 UPDATE，永不覆盖的列不动，旧表一行没动', () => {
  const db = freshDb();
  createLegacyTasks(db);

  upsertAssignment(db, cast(task()));
  assert.equal(count(db), 1);
  const inserted = row(db, 't1');
  for (const [column, expected] of Object.entries({
    kind: 'assignment',
    owner_bot_id: 'pi-bot-pm',
    executor_bot_id: 'pi-bot-2',
    parent_work_id: null,
    origin_conversation_id: '2697',
    executor_dm_id: '2725',
    session_conversation_id: '3001',
    runtime_task_id: 'rt-1',
    status: 'queued',
    continue_of: null,
    priority: 'normal',
    created_at: T0,
    updated_at: T0,
    completed_at: null,
    // 工单不带的三列 / meta：走 DDL 默认值，不是 undefined
    meta: '{}',
    failure_reason: '',
    resume_round: 0,
    schedule_id: null,
    scheduled_at: null,
    skip_reason: null,
    woken_at: null,
  })) {
    assert.equal(inserted[column], expected, `首插 ${column}`);
  }

  // D55 的改向令牌归 `setPendingChange` 所有：先写上，再 upsert，不能抹掉。
  db.prepare('UPDATE work_items SET pending_change_id = ? WHERE id = ?').run('chg-1', 't1');

  upsertAssignment(
    db,
    cast(
      task({
        status: 'completed',
        progress: '继续中（第 2 轮）',
        result: '做完了',
        error: '原来如此',
        turns: 7,
        cost: 0.25,
        completedAt: T0 + 60_000,
        updatedAt: T0 + 60_000,
        failureReason: 'turn_limit',
        resumeRound: 2,
        priority: 'high',
        title: '改过的标题',
        spec: '改过的规格',
        conversationId: '2726',
        taskConversationId: '3002',
        runtimeTaskId: 'rt-2',
      }),
    ),
  );

  assert.equal(count(db), 1, '同一 id 还是 1 行（不能插第二行）');
  const updated = row(db, 't1');
  // 可变列全部跟上（含 status 与 §3.1 的两列）
  for (const [column, expected] of Object.entries({
    status: 'completed',
    progress: '继续中（第 2 轮）',
    result: '做完了',
    error: '原来如此',
    turns: 7,
    cost: 0.25,
    completed_at: T0 + 60_000,
    updated_at: T0 + 60_000,
    failure_reason: 'turn_limit',
    resume_round: 2,
    priority: 'high',
    title: '改过的标题',
    spec: '改过的规格',
    executor_dm_id: '2726',
    session_conversation_id: '3002',
    runtime_task_id: 'rt-2',
  })) {
    assert.equal(updated[column], expected, `UPDATE ${column}`);
  }
  // 永不覆盖（见 `upsertAssignment` 的注释）
  for (const [column, expected] of Object.entries({
    kind: 'assignment',
    owner_bot_id: 'pi-bot-pm',
    executor_bot_id: 'pi-bot-2',
    origin_conversation_id: '2697',
    created_at: T0,
    continue_of: null,
    pending_change_id: 'chg-1',
  })) {
    assert.equal(updated[column], expected, `不要覆盖 ${column}`);
  }

  // 旧表：行数与内容都没动（§4 不双写，也不清理旧表）。
  assert.equal(Number(rows(db, 'SELECT COUNT(*) AS n FROM tasks')[0]?.n), 1);
  const legacy = rows(db, 'SELECT id, status, updated_at FROM tasks')[0];
  assert.equal(legacy?.id, 't1');
  assert.equal(legacy?.status, 'queued');
  assert.equal(legacy?.updated_at, T0);
});

test('3. N8 父链：写入时就挂上唯一候选父；多候选与成环不挂', () => {
  const db = freshDb();
  upsertAssignment(db, cast(task({ id: 'parent', taskConversationId: '3001' })));
  upsertAssignment(db, cast(task({ id: 'child', fromConversationId: '3001', taskConversationId: '3002' })));
  upsertAssignment(db, cast(task({ id: 'grand', fromConversationId: '3002', taskConversationId: '3003' })));
  assert.equal(row(db, 'parent').parent_work_id, null, '来源会话对不上任何执行会话');
  assert.equal(row(db, 'child').parent_work_id, 'parent');
  assert.equal(row(db, 'grand').parent_work_id, 'child');

  // 多候选：同一个会话对上两行，不挑一行当父。
  upsertAssignment(db, cast(task({ id: 'dup1', fromConversationId: null, taskConversationId: '3009' })));
  upsertAssignment(db, cast(task({ id: 'dup2', fromConversationId: null, taskConversationId: '3009' })));
  upsertAssignment(db, cast(task({ id: 'ambiguous', fromConversationId: '3009', taskConversationId: '3010' })));
  assert.equal(row(db, 'ambiguous').parent_work_id, null);

  // 成环：库里已经有两行互指的父链（只能手工造出来），再来一个要挂上它的调用。
  db.prepare(
    `INSERT INTO work_items (id, kind, owner_bot_id, executor_bot_id, origin_conversation_id,
       session_conversation_id, status, title, created_at, updated_at)
     VALUES ('cx', 'assignment', 'pi-bot-pm', 'pi-bot-2', 'sy', 'sx', 'completed', 'cx', ?, ?),
            ('cy', 'assignment', 'pi-bot-pm', 'pi-bot-2', 'sx', 'sy', 'completed', 'cy', ?, ?)`,
  ).run(T0, T0, T0, T0);
  upsertAssignment(db, cast(task({ id: 'cx', fromConversationId: 'sy', taskConversationId: 'sx' })));
  assert.equal(row(db, 'cx').parent_work_id, null, '候选的父链绕回本行就不挂');
});

test('4. N9 分身 UPDATE：continue_of / round 不改，状态类列照改', () => {
  const db = freshDb();
  upsertSubagentRow(db, cast(subagent({ continueOf: 'sa0', round: 2 })));
  assert.equal(row(db, 'sa1').continue_of, 'sa0');
  assert.equal(row(db, 'sa1').round, 2);
  assert.equal(row(db, 'sa1').kind, 'subagent');
  assert.equal(count(db), 1);

  // 一个过期的 spread：把链和轮次带回「上一轮」，还换了 Bot 与父会话。
  upsertSubagentRow(
    db,
    cast(
      subagent({
        status: 'completed',
        progress: '好了',
        result: '结果',
        error: '没有错',
        turns: 3,
        cost: 0.5,
        completedAt: T0 + 5000,
        updatedAt: T0 + 5000,
        continueOf: 'stale',
        round: 9,
        subagentConversationId: '3101',
        runtimeTaskId: 'rt-sa-2',
        title: '改过的标题',
        parentConversationId: '3002',
        botId: 'pi-bot-3',
      }),
    ),
  );

  const updated = row(db, 'sa1');
  assert.equal(count(db), 1, '同一 id 还是 1 行');
  for (const [column, expected] of Object.entries({
    status: 'completed',
    progress: '好了',
    result: '结果',
    error: '没有错',
    turns: 3,
    cost: 0.5,
    completed_at: T0 + 5000,
    updated_at: T0 + 5000,
    session_conversation_id: '3101',
    runtime_task_id: 'rt-sa-2',
  })) {
    assert.equal(updated[column], expected, `UPDATE ${column}`);
  }
  for (const [column, expected] of Object.entries({
    continue_of: 'sa0',
    round: 2,
    owner_bot_id: 'pi-bot-2',
    executor_bot_id: 'pi-bot-2',
    origin_conversation_id: '3001',
    title: '一个分身',
    created_at: T0,
  })) {
    assert.equal(updated[column], expected, `不要覆盖 ${column}`);
  }
});

test('5. N9 claimAssignmentContinue：两个连接交错只成功一次，resume_round 只加一次', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workitems-claim-'));
  const file = path.join(dir, 'bot.db');
  const writer = new DatabaseSync(file);
  createTable(writer);
  upsertAssignment(
    writer,
    cast(task({ status: 'failed', failureReason: 'turn_limit', resumeRound: 0, completedAt: T0 })),
  );
  const reader = new DatabaseSync(file);

  // 双击的两次调用者**都先看到了 failed**（这就是竞态窗口），然后各自 claim。
  assert.equal(row(reader, 't1').status, 'failed');
  assert.equal(row(writer, 't1').status, 'failed');
  assert.deepEqual(claimAssignmentContinue(writer, 't1', T0 + 1000), { claimed: true, round: 1 });
  assert.deepEqual(claimAssignmentContinue(reader, 't1', T0 + 1000), { claimed: false, round: 0 });

  const after = row(writer, 't1');
  assert.equal(after.status, 'running');
  assert.equal(after.resume_round, 1, '只加一次');
  assert.equal(after.runtime_task_id, null, '停下的 harness 任务 id 要清掉');
  assert.equal(after.completed_at, null);
  assert.equal(after.progress, '继续中（第 1 轮）');
  assert.equal(after.updated_at, T0 + 1000);

  // 交错到 SQLite 层面：赢家还没提交时，另一个连接不是「读到 failed 再抢一次」，而是被写锁挡住。
  upsertAssignment(writer, cast(task({ id: 't2', status: 'failed', failureReason: 'turn_limit', resumeRound: 0 })));
  writer.exec('BEGIN IMMEDIATE');
  assert.deepEqual(claimAssignmentContinue(writer, 't2', T0 + 2000), { claimed: true, round: 1 });
  assert.throws(() => claimAssignmentContinue(reader, 't2', T0 + 2000), /database is locked/);
  writer.exec('COMMIT');
  assert.deepEqual(claimAssignmentContinue(reader, 't2', T0 + 3000), { claimed: false, round: 0 });
  assert.equal(row(writer, 't2').resume_round, 1);
  writer.close();
  reader.close();
});

test('6. N9 claim 的条件：只有 failed + turn_limit 的 assignment 能被抢', () => {
  const db = freshDb();
  upsertAssignment(db, cast(task({ id: 'noturn', status: 'failed', failureReason: 'provider_error' })));
  upsertAssignment(db, cast(task({ id: 'running', status: 'running', failureReason: 'turn_limit' })));
  upsertAssignment(db, cast(task({ id: 'done', status: 'completed', failureReason: 'turn_limit' })));
  upsertSubagentRow(db, cast(subagent({ id: 'sa-turn', status: 'failed' })));
  for (const id of ['noturn', 'running', 'done', 'sa-turn', 'missing']) {
    assert.deepEqual(claimAssignmentContinue(db, id, T0 + 1000), { claimed: false, round: 0 }, id);
  }
  assert.equal(row(db, 'noturn').status, 'failed');
  assert.equal(row(db, 'noturn').updated_at, T0, '没抢到的行一个字段都不动');

  // 续跑第三轮：每抢一次一个 failed + turn_limit，轮次跟着涨。
  upsertAssignment(db, cast(task({ id: 'loop', status: 'failed', failureReason: 'turn_limit', resumeRound: 0 })));
  assert.deepEqual(claimAssignmentContinue(db, 'loop', T0 + 1000), { claimed: true, round: 1 });
  db.prepare("UPDATE work_items SET status = 'failed', failure_reason = 'turn_limit' WHERE id = 'loop'").run();
  assert.deepEqual(claimAssignmentContinue(db, 'loop', T0 + 2000), { claimed: true, round: 2 });
  assert.equal(row(db, 'loop').progress, '继续中（第 2 轮）');
});

test('7. N10 upsertRoutineRow：槽位冲突不插第二行，同 id 是 UPDATE，手动触发不受限', () => {
  const db = freshDb();
  db.prepare('INSERT INTO scheduled_tasks (id) VALUES (?)').run('sc1');

  assert.equal(upsertRoutineRow(db, cast(run())), true);
  assert.equal(count(db), 1);
  const first = row(db, 'r1');
  for (const [column, expected] of Object.entries({
    kind: 'routine_run',
    owner_bot_id: 'pi-bot-2',
    executor_bot_id: 'pi-bot-2',
    schedule_id: 'sc1',
    session_conversation_id: '4001',
    started_at: T0,
    created_at: T0,
    updated_at: T0,
    meta: JSON.stringify({ trigger: 'scheduled' }),
    // 标题来自 `scheduled_tasks` 的 LEFT JOIN，不落在运行行上（读的时候由调用方传进 readRoutineRun）。
    title: '',
  })) {
    assert.equal(first[column], expected, `首插 ${column}`);
  }

  // 同一个槽位、另一行：false，且一行都没写、那一行也没被改。
  assert.equal(
    upsertRoutineRow(db, cast(run({ id: 'r2', status: 'skipped', skipReason: 'overlap', workerConversationId: null }))),
    false,
  );
  assert.equal(count(db), 1);
  assert.equal(row(db, 'r1').status, 'running');
  assert.equal(row(db, 'r1').skip_reason, null);

  // 同 id、同一个槽：UPDATE（运行中 → 完成）。
  assert.equal(
    upsertRoutineRow(
      db,
      cast(
        run({
          status: 'completed',
          completedAt: T0 + 30_000,
          turns: 4,
          cost: 0.75,
          result: '跑了',
          notifiedAt: T0 + 40_000,
        }),
      ),
    ),
    true,
  );
  const done = row(db, 'r1');
  assert.equal(count(db), 1);
  for (const [column, expected] of Object.entries({
    status: 'completed',
    completed_at: T0 + 30_000,
    turns: 4,
    cost: 0.75,
    result: '跑了',
    error: '',
    delivered_at: T0 + 40_000,
    updated_at: T0 + 30_000,
  })) {
    assert.equal(done[column], expected, `UPDATE ${column}`);
  }
  for (const [column, expected] of Object.entries({
    created_at: T0,
    started_at: T0,
    schedule_id: 'sc1',
    meta: JSON.stringify({ trigger: 'scheduled' }),
    owner_bot_id: 'pi-bot-2',
    title: '',
  })) {
    assert.equal(done[column], expected, `不要覆盖 ${column}`);
  }

  // 把一行搬进另一个行占着的槽：一行都不写（false），槽位原样。
  assert.equal(upsertRoutineRow(db, cast(run({ id: 'r3', scheduledAt: T0 + 1000 }))), true);
  assert.equal(upsertRoutineRow(db, cast(run({ id: 'r1', scheduledAt: T0 + 1000, status: 'cancelled' }))), false);
  assert.equal(row(db, 'r1').scheduled_at, T0);
  assert.equal(row(db, 'r1').status, 'completed');

  // 手动触发：scheduled_at 是 NULL，不进部分索引，每次都是新行。
  assert.equal(upsertRoutineRow(db, cast(run({ id: 'm1', trigger: 'manual', scheduledAt: null }))), true);
  assert.equal(upsertRoutineRow(db, cast(run({ id: 'm2', trigger: 'manual', scheduledAt: null }))), true);
  assert.equal(row(db, 'm1').scheduled_at, null);
  assert.equal(row(db, 'm1').meta, JSON.stringify({ trigger: 'manual' }));
  // r1（被 UPDATE 过）+ r3 + m1 + m2；r2 从没插进去过。
  assert.equal(count(db), 4);
});

test('8. §3.1 五列往返：skipped 行的 skip_reason / scheduled_at，woken_at，updated_at 派生', () => {
  const db = freshDb();
  db.prepare('INSERT INTO scheduled_tasks (id) VALUES (?)').run('sc1');

  assert.equal(
    upsertRoutineRow(
      db,
      cast(
        run({
          id: 'skip1',
          status: 'skipped',
          skipReason: 'overlap',
          scheduledAt: T0 + 60_000,
          startedAt: T0 + 61_000,
          completedAt: T0 + 61_000,
          workerConversationId: null,
          runtimeTaskId: null,
        }),
      ),
    ),
    true,
  );
  const skipped = row(db, 'skip1');
  assert.equal(skipped.status, 'skipped');
  assert.equal(skipped.skip_reason, 'overlap');
  assert.equal(skipped.scheduled_at, T0 + 60_000);
  assert.equal(skipped.completed_at, T0 + 61_000);
  assert.equal(skipped.started_at, T0 + 61_000);
  assert.equal(skipped.updated_at, T0 + 61_000, '派生 = COALESCE(completed_at, started_at)');

  // restart-miss 也进得去；没完成时 updated_at = started_at。
  assert.equal(
    upsertRoutineRow(
      db,
      cast(run({ id: 'skip2', status: 'skipped', skipReason: 'restart-miss', scheduledAt: T0 + 120_000, startedAt: T0 + 121_000 })),
    ),
    true,
  );
  assert.equal(row(db, 'skip2').skip_reason, 'restart-miss');
  assert.equal(row(db, 'skip2').updated_at, T0 + 121_000);

  // 叫醒时刻只在有值时才写；非 skipped 行的 skip_reason 是 NULL。
  assert.equal(
    upsertRoutineRow(db, cast(run({ id: 'wake1', status: 'completed', completedAt: T0 + 5, wokenAt: T0 + 9 }))),
    true,
  );
  assert.equal(row(db, 'wake1').woken_at, T0 + 9);
  assert.equal(row(db, 'wake1').skip_reason, null);
  assert.equal(row(db, 'wake1').scheduled_at, T0);
});

test('9. N10 prune：两池各留 keep 行、互不挤占、running 不动、孤儿删掉', () => {
  const db = freshDb();
  for (const id of ['sc1', 'sc2']) db.prepare('INSERT INTO scheduled_tasks (id) VALUES (?)').run(id);

  // sc1 的真实池：3 行，时间都「旧」。
  for (const [index, id] of ['c1', 'c2', 'c3'].entries()) {
    assert.equal(
      upsertRoutineRow(
        db,
        cast(
          run({
            id,
            status: 'completed',
            scheduledAt: T0 + index + 1,
            startedAt: T0 + 10 + index,
            completedAt: T0 + 11 + index,
          }),
        ),
      ),
      true,
    );
  }
  // sc1 的跳过池：3 行，都比真实行「新」——合并成一个窗口就会把 c2/c3 挤掉（G-46 的原报）。
  for (const [index, id] of ['s1', 's2', 's3'].entries()) {
    assert.equal(
      upsertRoutineRow(
        db,
        cast(
          run({
            id,
            status: 'skipped',
            skipReason: 'overlap',
            scheduledAt: T0 + 1000 + index,
            startedAt: T0 + 2000 + index,
            completedAt: T0 + 2000 + index,
            workerConversationId: null,
            runtimeTaskId: null,
          }),
        ),
      ),
      true,
    );
  }
  // running 不进任何池（再新的也留着）。
  assert.equal(
    upsertRoutineRow(db, cast(run({ id: 'live', status: 'running', scheduledAt: T0 + 3000, startedAt: T0 + 3000 }))),
    true,
  );
  // 另一个计划：keep 是「每个计划各 keep 行」，不是全局。
  for (const [index, id] of ['o1', 'o2', 'o3'].entries()) {
    assert.equal(
      upsertRoutineRow(
        db,
        cast(
          run({
            id,
            scheduleId: 'sc2',
            status: 'completed',
            scheduledAt: T0 + index + 1,
            startedAt: T0 + 10 + index,
            completedAt: T0 + 11 + index,
          }),
        ),
      ),
      true,
    );
  }
  // 孤儿：计划行已经不在了（`running` 不进任何池，所以给个终态）。
  assert.equal(
    upsertRoutineRow(db, cast(run({ id: 'orphan', scheduleId: 'gone', status: 'completed', completedAt: T0 + 9 }))),
    true,
  );

  // keep=2：两个池各留 2 行（合并成一个窗口只会留下 2 行）。
  assert.equal(pruneRoutineRows(db, 2), 4);
  const left = rows(db, 'SELECT id FROM work_items ORDER BY id').map((item) => String(item.id));
  assert.deepEqual(left, ['c2', 'c3', 'live', 'o2', 'o3', 's2', 's3']);
  assert.equal(row(db, 'c3').status, 'completed');
  assert.equal(row(db, 's3').status, 'skipped');

  // 同一个窗口再跑一次什么都不删；负数 = 不清理。
  assert.equal(pruneRoutineRows(db, 2), 0);
  assert.equal(pruneRoutineRows(db, -1), 0);
  assert.equal(left.length, rows(db, 'SELECT id FROM work_items').length);
});
