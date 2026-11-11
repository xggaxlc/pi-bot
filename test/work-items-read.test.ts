/**
 * C1-f2 工单 B：`work_items` → 看板 / 分身 / 定时运行的反向映射（`src/runtime/work-items-read.ts`）。
 *
 * 方案 `docs/refactor/c1f2-plan.md` §3.2 / §7 B。工单 A 的五列（`failure_reason` / `resume_round` /
 * `scheduled_at` / `skip_reason` / `woken_at`）还没合进 master 时，本文件的 `createTable()` 直接用 §3.1 的 DDL
 * 自己建表——不阻塞，也不顺手改 A 的 DDL。
 *
 * 每个用例一个 `DatabaseSync(':memory:')`，只有本进程内存里的表。**不打开生产库、不拷金样本**：
 * `PI_BOT_DATA` 指到 `mkdtemp` 的一次性目录（`src/config.ts` 在 import 时读它），断言里的库路径必须在
 * `os.tmpdir()` 下；源码级守卫（用例 1）另外钉住「没有 IO import、没有写语句」。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 纯读守卫 | 只有 `import type`；代码里没有 INSERT/UPDATE/DELETE/事务；`read*` 不改入参 |
 * | 2 | `mapTaskToWorkItem` → `readAssignment`（会话 == DM） | `taskConversationId` 为空且**不是** DM，`conversationId` 仍是 DM，`depth=1` |
 * | 3 | 专属工单会话 + 三代父链 | `depth` 由 `parent_work_id` 数出来（1/2/3），SQL 与 `assignmentDepth` 一致 |
 * | 4 | `failure_reason` / `resume_round` | 往返；旧行（列缺省）= `''` / `0` |
 * | 5 | `executionConversationId` | DM 行与专属会话行**各命中一次**，不会互相串 |
 * | 6 | 分身 `continue_of` / `round` | 链原样；`subagentListSql` 只命中 `kind='subagent'` |
 * | 7 | 定时运行 `trigger` / `scheduled_at` / `notified_at` | `meta.trigger`、新三列、`title` 来自 JOIN |
 * | 8 | 父链断裂 / 父会话已删 / 成环 / 超 100 边 | 不抛：SQL 给「至少 2 层」，`assignmentDepth` 说明断在哪 |
 * | 9 | 索引 | `EXPLAIN QUERY PLAN` 走 session / executor_dm / 主键 / origin 索引，不是整表扫 |
 * | 10 | 分页与空值 | `LIMIT` = `BOARD_PAGE`；空 status 列表 = 一行不匹配；`limit: 0` |
 * | 11 | 读后不变 | 库里的行与运行前逐字节相同，读路径不补插 |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// 一次性数据目录，在 `src/config.ts` 读 `PATHS` 之前就位（导入 `db.ts` 只为 `BOARD_PAGE` 与查询类型）。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workitems-read-'));
process.env.PI_BOT_DATA = data;

const { BOARD_PAGE } = await import('../src/db.js');
const { executionConversationId } = await import('../src/domain/types.js');
const { mapSubagentRunToWorkItem, mapScheduledRunToWorkItem, mapTaskToWorkItem } = await import(
  '../src/runtime/work-items-map.js'
);
const {
  DEPTH_LIMIT,
  DEPTH_UNRESOLVED,
  READ_PAGE,
  assignmentByIdSql,
  assignmentDepth,
  assignmentListSql,
  readAssignment,
  readRoutineRun,
  readSubagent,
  subagentListSql,
} = await import('../src/runtime/work-items-read.js');

const T0 = 1_700_000_000_000;

/** 模块源码（去掉注释）：用例 1 扫的是代码，不是文档里提到的 `UPDATE`。 */
const sourceText = fs.readFileSync(new URL('../src/runtime/work-items-read.ts', import.meta.url), 'utf8');
const sourceCode = sourceText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/**
 * §1 的 DDL + §3.1 的五列（工单 A 合并前本文件自己建）。索引也是 §1 那八个加 §3.1 的
 * `idx_work_items_executor_dm_id`：读路径依赖哪条，用例 9 的 `EXPLAIN QUERY PLAN` 就验哪条。
 *
 * `status` 的 CHECK 比 §1 多一个 `'skipped'`：`scheduled_task_runs` 自 D151 起有第七个状态，而 §1 只写了六值
 * （`work-items-map.ts` 的 `WORK_ITEM_STATUSES` 也是六值 → 带 skipped 行的库今天过不了回填）。读侧必须能读，
 * 所以夹具按真实源行的取值建表；DDL / 写层的缺口给架构师，B 不改。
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
    CREATE INDEX idx_work_items_executor_dm_id ON work_items(executor_dm_id) WHERE kind = 'assignment';
  `);
}

function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  createTable(db);
  return db;
}

/** 一个用例一行的形状与 §1 逐字一致的 `work_items` 行。 */
function workItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'tmw1',
    kind: 'assignment',
    owner_bot_id: 'pi-bot-pm',
    executor_bot_id: 'pi-bot-2',
    parent_work_id: null,
    origin_conversation_id: '2697',
    executor_dm_id: '2725',
    session_conversation_id: '3001',
    runtime_task_id: 'rt-1',
    status: 'completed',
    continue_of: null,
    round: null,
    title: '一张工单',
    spec: '按规格做',
    progress: '',
    result: '完成',
    error: '',
    turns: 3,
    cost: 0.5,
    priority: 'normal',
    pending_change_id: null,
    schedule_id: null,
    started_at: null,
    deadline_at: null,
    delivered_at: null,
    created_at: T0,
    updated_at: T0 + 60_000,
    completed_at: T0 + 60_000,
    meta: '{}',
    failure_reason: '',
    resume_round: 0,
    scheduled_at: null,
    skip_reason: null,
    woken_at: null,
    ...overrides,
  };
}

const COLUMNS = Object.keys(workItem());

/** A 未合时映射出来的行没有 §3.1 五列：插入时用 DDL 的默认值，等于「旧行」的读法。 */
const COLUMN_DEFAULTS: Record<string, string | number | null> = {
  failure_reason: '',
  resume_round: 0,
  scheduled_at: null,
  skip_reason: null,
  woken_at: null,
};

function insert(db: DatabaseSync, row: Record<string, unknown>): void {
  db.prepare(
    `INSERT INTO work_items (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`,
  ).run(
    ...COLUMNS.map((column) =>
      column in row ? ((row[column] ?? null) as string | number | null) : (COLUMN_DEFAULTS[column] ?? null),
    ),
  );
}

/** 跑 `SqlQuery` 拿行（`depth` 之类的派生列也在里面）。 */
function rowsOf(db: DatabaseSync, query: { sql: string; params: (string | number)[] }): Record<string, unknown>[] {
  return db.prepare(query.sql).all(...query.params) as unknown as Record<string, unknown>[];
}

/** `EXPLAIN QUERY PLAN` 的 detail 行，用例 9 用。 */
function planOf(db: DatabaseSync, query: { sql: string; params: (string | number)[] }): string[] {
  const rows = db
    .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
    .all(...query.params) as unknown as { detail: string }[];
  return rows.map((row) => String(row.detail));
}

/** 一条生产形状的 `tasks` 源行（会话列在源表里是 TEXT）。 */
function taskSource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'tmw1',
    from_bot_id: 'pi-bot-pm',
    to_bot_id: 'pi-bot-2',
    conversation_id: '2725',
    from_conversation_id: '2697',
    task_conversation_id: '3001',
    runtime_task_id: 'rt-1',
    status: 'completed',
    title: '一张工单',
    spec: '按规格做',
    progress: '',
    result: '完成',
    error: '',
    turns: 3,
    cost: 0.5,
    priority: 'normal',
    pending_change_id: '',
    created_at: T0,
    updated_at: T0 + 60_000,
    completed_at: T0 + 60_000,
    failure_reason: '',
    resume_round: 0,
    ...overrides,
  };
}

/** `read*` 的入参类型（`WorkItemRow`）不直接 import，从函数签名取，免得测试里再维护一份。 */
type RowArg = Parameters<typeof readAssignment>[0];
const asRow = (row: Record<string, unknown>): RowArg => row as unknown as RowArg;

/** 用一批行搭 `assignmentDepth` 的 `parentOf`：行不存在返回 `undefined`，根返回 `null`。 */
function parentLookup(rows: Record<string, unknown>[]): (id: string) => string | null | undefined {
  const map = new Map(rows.map((row) => [String(row.id), row.parent_work_id == null ? null : String(row.parent_work_id)]));
  return (id) => (map.has(id) ? (map.get(id) as string | null) : undefined);
}

test('1. 纯读：只有 import type，代码里没有写语句，read* 不改入参', () => {
  assert.deepEqual(sourceCode.match(/^\s*import\s+(?!type\b)[^;]+;/gm) ?? [], [], '只允许 import type');
  assert.equal(/DatabaseSync|new BotDb|openDb/.test(sourceCode), false, '不打开库');
  assert.equal(/\b(INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK|CREATE|DROP)\b/.test(sourceCode), false, '不写库、不开事务');
  assert.equal(sourceCode.includes('pi-bot'), false, '不认任何数据目录 / 开发路径');

  const row = workItem();
  const before = JSON.stringify(row);
  assert.equal(readAssignment(asRow(row)).id, 'tmw1');
  assert.equal(JSON.stringify(row), before, 'readAssignment 不改入参');
  assert.equal('pendingChange' in readAssignment(asRow(row)), false, 'D55 的 token 不进 BoardTask');
});

test('2. mapTaskToWorkItem → readAssignment：执行会话等于 DM 时 taskConversationId 不下发，conversationId 仍是 DM', () => {
  const db = freshDb();
  // 历史行：task_conversation_id 被 v2 回填成执行者 DM（路线 B）。
  const mapped = mapTaskToWorkItem(
    taskSource({ conversation_id: '2725', task_conversation_id: '2725' }) as Parameters<typeof mapTaskToWorkItem>[0],
  );
  assert.equal(mapped.session_conversation_id, null, '映射这一步已经把「等于 DM」收成 NULL');
  insert(db, mapped as unknown as Record<string, unknown>);

  const [row] = rowsOf(db, assignmentByIdSql(mapped.id));
  const task = readAssignment(asRow(row));
  assert.equal(task.conversationId, '2725', 'conversationId 仍是执行者 DM');
  assert.equal(task.taskConversationId, undefined, '没有工单会话（不是 null，更不是 DM）');
  assert.notEqual(task.taskConversationId, task.conversationId, '填回 DM 会把「发送」按钮指错会话');
  assert.equal(executionConversationId(task), '2725', '要执行会话的读法回退到 DM');
  assert.equal(task.depth, 1, '无父 = 根');
  assert.equal(task.fromBotId, 'pi-bot-pm');
  assert.equal(task.toBotId, 'pi-bot-2');
  assert.equal(task.fromConversationId, '2697');
  assert.equal(task.priority, 'normal');
  assert.equal(task.status, 'completed');
  assert.equal(task.turns, 3);
  assert.equal(task.cost, 0.5);
  assert.equal(task.completedAt, T0 + 60_000);
  assert.equal(task.runtimeTaskId, 'rt-1');
});

test('3. 专属工单会话 + 三代父链：depth 由 parent_work_id 数出来，SQL 与 assignmentDepth 一致', () => {
  const db = freshDb();
  const source = (id: string, session: string, from: string) =>
    mapTaskToWorkItem(
      taskSource({
        id,
        conversation_id: '2725',
        task_conversation_id: session,
        from_conversation_id: from,
      }) as Parameters<typeof mapTaskToWorkItem>[0],
    ) as unknown as Record<string, unknown>;
  // 父链是回填 / 写入时按「来源会话 = 另一行的 session_conversation_id」填的；本单不重算，直接给定。
  const rows = [
    source('t-root', '3001', '2697'),
    { ...source('t-child', '3101', '3001'), parent_work_id: 't-root' },
    { ...source('t-grand', '3201', '3101'), parent_work_id: 't-child' },
  ];
  for (const row of rows) insert(db, row);

  const lookup = parentLookup(rows);
  for (const [id, expected] of [
    ['t-root', 1],
    ['t-child', 2],
    ['t-grand', 3],
  ] as const) {
    const [row] = rowsOf(db, assignmentByIdSql(id));
    assert.equal(readAssignment(asRow(row)).depth, expected, `${id} 的 depth 是父链边数 + 1`);
    assert.deepEqual(assignmentDepth(asRow(row), lookup), { depth: expected, broken: null, atId: null }, `${id} 两边一致`);
  }
  assert.equal(readAssignment(asRow(rowsOf(db, assignmentByIdSql('t-child'))[0])).taskConversationId, '3101', '专属会话照常下发');
  assert.equal(rowsOf(db, assignmentByIdSql('t-child')).length, 1, 'by-id 只取一行');
});

test('4. failure_reason / resume_round 往返；A 未合时缺列读成空串 / 0', () => {
  const db = freshDb();
  const failed = mapTaskToWorkItem(
    taskSource({ id: 't-turn', status: 'failed', failure_reason: 'turn_limit', resume_round: 2 }) as Parameters<
      typeof mapTaskToWorkItem
    >[0],
  );
  // 映射还不拄五列（工单 A 的事）：这里手写上去，验的是读侧。
  insert(db, { ...(failed as unknown as Record<string, unknown>), failure_reason: 'turn_limit', resume_round: 2 });
  const task = readAssignment(asRow(rowsOf(db, assignmentByIdSql('t-turn'))[0]));
  assert.equal(task.status, 'failed');
  assert.equal(task.failureReason, 'turn_limit');
  assert.equal(task.resumeRound, 2);

  // 旧行（五列用 DDL 默认值插入）读成「没被继续过」，不是 undefined / null。
  const legacy = mapTaskToWorkItem(taskSource({ id: 't-legacy' }) as Parameters<typeof mapTaskToWorkItem>[0]);
  insert(db, legacy as unknown as Record<string, unknown>);
  const old = readAssignment(asRow(rowsOf(db, assignmentByIdSql('t-legacy'))[0]));
  assert.equal(old.failureReason, '');
  assert.equal(old.resumeRound, 0);
});

test('5. executionConversationId：DM 与专属会话各命中一次，不互相串', () => {
  const db = freshDb();
  insert(db, workItem({ id: 't-dm', session_conversation_id: null, executor_dm_id: '2725' }));
  insert(db, workItem({ id: 't-session', session_conversation_id: '3101', executor_dm_id: '2725', created_at: T0 + 1 }));

  const hit = (conversationId: string) =>
    rowsOf(db, assignmentListSql({ executionConversationId: conversationId })).map((row) => String(row.id));
  assert.deepEqual(hit('2725'), ['t-dm'], '回退到 DM 的行才命中');
  assert.deepEqual(hit('3101'), ['t-session'], '有工单会话的行按会话命中（不再算 DM）');
  assert.deepEqual(hit('9999'), []);

  const byTaskConversation = (conversationId: string) =>
    rowsOf(db, assignmentListSql({ taskConversationId: conversationId })).map((row) => String(row.id));
  assert.deepEqual(byTaskConversation('3101'), ['t-session']);
  assert.deepEqual(byTaskConversation('2725'), [], '按 DM 找要用 executionConversationId，不走 taskConversationId');

  // 两个过滤同时给：必须同时满足。
  assert.deepEqual(
    rowsOf(db, assignmentListSql({ executionConversationId: '2725', taskConversationId: '3101' })).map((row) =>
      String(row.id),
    ),
    [],
  );
});

test('6. 分身：continue_of / round 原样，subagentListSql 只命中 kind=subagent', () => {
  const db = freshDb();
  const subagentRow = (id: string, round: number, continueOf: string | null, session: string, at: number) =>
    mapSubagentRunToWorkItem({
      id,
      bot_id: 'pi-bot-2',
      parent_conversation_id: '2725',
      subagent_conversation_id: session,
      runtime_task_id: `rt-${id}`,
      status: 'completed',
      title: `第 ${round} 轮分身`,
      spec: '跑一下',
      progress: '',
      result: '做完了',
      error: '',
      turns: 2,
      cost: 0.1,
      continue_of: continueOf,
      round,
      created_at: at,
      updated_at: at + 1_000,
      completed_at: at + 1_000,
    }) as unknown as Record<string, unknown>;
  insert(db, subagentRow('sa1', 1, null, '4001', T0));
  insert(db, subagentRow('sa2', 2, 'sa1', '4002', T0 + 10_000));
  // 同一个父会话上的一张工单：kind 过滤必须把它挡在外面。
  insert(db, workItem({ id: 't-same-parent', origin_conversation_id: '2725' }));

  const rows = rowsOf(db, subagentListSql({ parentConversationId: '2725' }));
  assert.deepEqual(
    rows.map((row) => String(row.id)),
    ['sa2', 'sa1'],
    '只有分身，且 created_at DESC',
  );
  const first = readSubagent(asRow(rows[1]));
  assert.equal(first.continueOf, null, '第一轮没有 continue_of');
  assert.equal(first.round, 1);
  assert.equal(first.botId, 'pi-bot-2', 'owner 与 executor 都是 bot_id');
  assert.equal(first.parentConversationId, '2725');
  assert.equal(first.subagentConversationId, '4001');

  const second = readSubagent(asRow(rows[0]));
  assert.equal(second.continueOf, 'sa1', 'D149 的链原样读回');
  assert.equal(second.round, 2);
  assert.equal(second.subagentConversationId, '4002');

  assert.deepEqual(
    rowsOf(db, subagentListSql({ subagentConversationId: '4002' })).map((row) => String(row.id)),
    ['sa2'],
  );
  assert.deepEqual(
    rowsOf(db, subagentListSql({ botId: 'pi-bot-2', status: ['queued', 'running'] })).map((row) => String(row.id)),
    [],
    '全部 completed，两个状态都不命中',
  );
  assert.deepEqual(
    rowsOf(db, subagentListSql({ botId: 'pi-bot-2', status: 'completed' })).map((row) => String(row.id)),
    ['sa2', 'sa1'],
  );
});

test('7. 定时运行：trigger / scheduled_at / notified_at / skip_reason，title 由调用方 JOIN 进来', () => {
  const db = freshDb();
  const run = mapScheduledRunToWorkItem({
    id: 'sr_1',
    schedule_id: 's1',
    bot_id: 'pi-bot-2',
    trigger: 'manual',
    status: 'completed',
    worker_conversation_id: '5001',
    runtime_task_id: 'rt-c',
    title: '迁移时拄下来的标题',
    started_at: T0,
    completed_at: T0 + 5_000,
    notified_at: T0 + 6_000,
    turns: 2,
    cost: 0.1,
    result: 'ok',
    error: '',
  }) as unknown as Record<string, unknown>;
  insert(db, { ...run, scheduled_at: T0 - 1_000, woken_at: T0 + 7_000 });

  const [row] = db.prepare('SELECT * FROM work_items WHERE id = ?').all('sr_1') as unknown as Record<string, unknown>[];
  const mapped = readRoutineRun(asRow(row), '计划现在的名字');
  assert.equal(mapped.title, '计划现在的名字', '计划改名后读新名字，不读迁移快照');
  assert.equal(mapped.scheduleId, 's1');
  assert.equal(mapped.botId, 'pi-bot-2');
  assert.equal(mapped.trigger, 'manual', 'trigger 在 meta.trigger，不在列');
  assert.equal(mapped.workerConversationId, '5001');
  assert.equal(mapped.startedAt, T0);
  assert.equal(mapped.completedAt, T0 + 5_000);
  assert.equal(mapped.notifiedAt, T0 + 6_000, 'notifiedAt ← delivered_at');
  assert.equal(mapped.scheduledAt, T0 - 1_000, '槽位');
  assert.equal(mapped.skipReason, null);
  assert.equal(mapped.wokenAt, T0 + 7_000);
  assert.equal(mapped.runtimeTaskId, 'rt-c');
  assert.equal(mapped.turns, 2);
  assert.equal(mapped.result, 'ok');

  // 计划已删：JOIN 不到，title 传空串 → 回退到行上的。
  assert.equal(readRoutineRun(asRow(row), '').title, '迁移时拄下来的标题');

  // skipped 行：skip_reason 只允许两值，其他读成 null；manual 之外的 trigger 读成 scheduled。
  // skipped 行：手写，不经 `mapScheduledRunToWorkItem`——那里只认六值，`skipped` 会抛（见 `createTable` 的注释）。
  // 真迁过来的形状就是「status='skipped' + 新三列 + 没有工人会话」。
  insert(
    db,
    workItem({
      id: 'sr_2',
      kind: 'routine_run',
      title: '',
      status: 'skipped',
      schedule_id: 's1',
      session_conversation_id: null,
      executor_dm_id: null,
      origin_conversation_id: null,
      runtime_task_id: null,
      owner_bot_id: 'pi-bot-2',
      executor_bot_id: 'pi-bot-2',
      started_at: T0 + 20_000,
      created_at: T0 + 20_000,
      updated_at: T0 + 20_000,
      completed_at: null,
      meta: '{"trigger":"scheduled"}',
      skip_reason: 'overlap',
    }),
  );
  const [skippedRow] = db
    .prepare('SELECT * FROM work_items WHERE id = ?')
    .all('sr_2') as unknown as Record<string, unknown>[];
  const skipped = readRoutineRun(asRow(skippedRow), '计划名');
  assert.equal(skipped.status, 'skipped');
  assert.equal(skipped.skipReason, 'overlap');
  assert.equal(skipped.trigger, 'scheduled');
  assert.equal(skipped.workerConversationId, null, 'skipped 没有工人会话');
  assert.equal(skipped.scheduledAt, null, '手动 / 无槽位的是 null');
  assert.equal(skipped.notifiedAt, null);

  db.prepare("UPDATE work_items SET skip_reason = 'weird', meta = 'null' WHERE id = 'sr_2'").run();
  const [weirdRow] = db
    .prepare('SELECT * FROM work_items WHERE id = ?')
    .all('sr_2') as unknown as Record<string, unknown>[];
  const weird = readRoutineRun(asRow(weirdRow), '计划名');
  assert.equal(weird.skipReason, null, '不在两值里就不报，读成 null');
  assert.equal(weird.trigger, 'scheduled', 'meta 不是对象也不抛');
});

test('8. 父链断裂：父会话已删 / 成环 / 超 DEPTH_LIMIT 都不抛，给「至少」层数', () => {
  const db = freshDb();
  // (a) 父会话已删：parent_work_id 指向一个不在表里的 id。
  insert(db, workItem({ id: 't-orphan', parent_work_id: 'gone' }));
  // (b) 中间断链：删的是祖父，子行自己不是根。
  insert(db, workItem({ id: 't-a', parent_work_id: 'gone2' }));
  insert(db, workItem({ id: 't-b', parent_work_id: 't-a', created_at: T0 + 1 }));
  // (c) 成环：两张行互为父。
  insert(db, workItem({ id: 't-x', parent_work_id: 't-y', created_at: T0 + 2 }));
  insert(db, workItem({ id: 't-y', parent_work_id: 't-x', created_at: T0 + 3 }));

  const lookup = parentLookup(rowsOf(db, assignmentListSql({ limit: 100 })));
  const read = (id: string) => readAssignment(asRow(rowsOf(db, assignmentByIdSql(id))[0]));

  assert.equal(read('t-orphan').depth, DEPTH_UNRESOLVED, '父没了：不冒充根（不是 1），也不是 0');
  assert.deepEqual(assignmentDepth(asRow(rowsOf(db, assignmentByIdSql('t-orphan'))[0]), lookup), {
    depth: DEPTH_UNRESOLVED,
    broken: 'missing-parent',
    atId: 'gone',
  });

  assert.equal(read('t-b').depth, 3, '能确认两层，断在祖父那里');
  assert.deepEqual(assignmentDepth(asRow(rowsOf(db, assignmentByIdSql('t-b'))[0]), lookup), {
    depth: 3,
    broken: 'missing-parent',
    atId: 'gone2',
  });

  // 成环：CTE 走满上限才停，所以给到上限 + 2；JS 帮手当场撞环，给已确认的 3。两边都是「至少」。
  assert.equal(read('t-x').depth, DEPTH_LIMIT + 2);
  assert.deepEqual(assignmentDepth(asRow(rowsOf(db, assignmentByIdSql('t-x'))[0]), lookup), {
    depth: 3,
    broken: 'cycle',
    atId: 't-x',
  });

  // (d) 超上限：101 条边（102 行，根是 c101）。两边应当给同一个数（已数到 100 条 + 2）。
  const chain: Record<string, unknown>[] = [];
  for (let index = 0; index <= DEPTH_LIMIT + 1; index += 1) {
    chain.push(
      workItem({
        id: `c${index}`,
        parent_work_id: index === DEPTH_LIMIT + 1 ? null : `c${index + 1}`,
        created_at: T0 + 100 + index,
      }),
    );
  }
  for (const row of chain) insert(db, row);
  const chainLookup = parentLookup(chain);
  assert.equal(read('c0').depth, DEPTH_LIMIT + 2, '超上限仍是个数，不是 NULL');
  assert.deepEqual(assignmentDepth(asRow(rowsOf(db, assignmentByIdSql('c0'))[0]), chainLookup), {
    depth: DEPTH_LIMIT + 2,
    broken: 'over-limit',
    atId: `c${DEPTH_LIMIT + 1}`,
  });
  // 恰好 100 条边（上限内）算完整。
  assert.deepEqual(assignmentDepth(asRow(rowsOf(db, assignmentByIdSql('c1'))[0]), chainLookup), {
    depth: DEPTH_LIMIT + 1,
    broken: null,
    atId: null,
  });

  // 没有派生列时（手写行 / 逗号调 SQL）也走降级：不抛、不写 0。
  const bare = readAssignment(asRow(workItem({ parent_work_id: 'gone' })));
  assert.equal(bare.depth, DEPTH_UNRESOLVED);
  assert.equal(readAssignment(asRow(workItem({ parent_work_id: null }))).depth, 1);
});

test('9. 索引：EXPLAIN QUERY PLAN 走 session / executor_dm / 主键 / origin，不是整表扫', () => {
  const db = freshDb();
  const plan = (query: { sql: string; params: (string | number)[] }) => planOf(db, query).join('\n');

  // 执行会话：两支 OR → MULTI-INDEX OR，刚好两条索引（写成 COALESCE(...) = ? 会退化成整表扫）。
  const execution = plan(assignmentListSql({ executionConversationId: '3101' }));
  assert.match(execution, /MULTI-INDEX OR/);
  assert.match(execution, /idx_work_items_session_conversation_id/);
  assert.match(execution, /idx_work_items_executor_dm_id/);
  assert.doesNotMatch(execution, /SCAN work_items\b/, '不是整表扫');

  // botId：两边都算，两条 status 索引。
  const byBot = plan(assignmentListSql({ botId: 'pi-bot-2' }));
  assert.match(byBot, /idx_work_items_executor_bot_id_status/);
  assert.match(byBot, /idx_work_items_owner_bot_id_status/);

  // 来源会话 / 工单会话 / 单行读。
  assert.match(plan(assignmentListSql({ fromConversationId: '2697' })), /idx_work_items_origin_conversation_id/);
  assert.match(plan(assignmentListSql({ taskConversationId: '3001' })), /idx_work_items_session_conversation_id/);
  const byId = plan(assignmentByIdSql('tmw1'));
  assert.match(byId, /SEARCH work_items USING INDEX sqlite_autoindex_work_items_1 \(id=\?\)/);
  assert.doesNotMatch(byId, /SCAN work_items\b/, 'by-id 不该扫表');
  // 父链往上走也是主键命中（每层一次），不是再扫一遍表。
  assert.match(byId, /SEARCH p USING INDEX sqlite_autoindex_work_items_1 \(id=\?\)/);

  // 只挡 kind 的列表：走 created_at 排序索引（与今天的 tasks 查询同一条理由）。
  assert.match(plan(assignmentListSql({})), /idx_work_items_created_at/);

  // 分身：父会话与自己的会话各一条索引。
  assert.match(plan(subagentListSql({ parentConversationId: '2725' })), /idx_work_items_origin_conversation_id/);
  assert.match(plan(subagentListSql({ subagentConversationId: '4001' })), /idx_work_items_session_conversation_id/);
});

test('10. 分页与空值：LIMIT 跟 BOARD_PAGE、空 status 列表一行不匹配、limit 0', () => {
  assert.equal(READ_PAGE, BOARD_PAGE, '默认页大小与 db.ts 的 BOARD_PAGE 同值');
  assert.match(assignmentListSql().sql, new RegExp(`LIMIT ${BOARD_PAGE}\\b`));
  assert.match(subagentListSql().sql, new RegExp(`LIMIT ${BOARD_PAGE}\\b`));
  assert.match(assignmentListSql({ limit: 0 }).sql, /LIMIT 0\b/);
  assert.match(assignmentListSql({ limit: Number.NaN }).sql, new RegExp(`LIMIT ${BOARD_PAGE}\\b`), 'NaN 回到默认页');
  assert.match(assignmentListSql({ status: [] }).sql, /1 = 0/, '空数组 = 一行不匹配（IN () 是语法错）');
  assert.match(assignmentListSql({ status: ['queued', 'running'] }).sql, /status IN \(\?, \?\)/);
  assert.match(assignmentListSql({ status: 'running' }).sql, /status = \?/);

  const ranged = assignmentListSql({ since: T0, until: T0 + 10, limit: 5 });
  assert.match(ranged.sql, /created_at >= \?/);
  assert.match(ranged.sql, /created_at <= \?/);
  assert.deepEqual(ranged.params, [T0, T0 + 10]);
  // 默认排序与新表一致：created_at DESC（两处：页内与外层）。
  assert.equal((assignmentListSql().sql.match(/ORDER BY (page\.)?created_at DESC/g) ?? []).length, 2);
  assert.equal(subagentListSql().sql.includes('ORDER BY created_at DESC'), true);

  // 真跑一遍：limit 0 不出行，since/until 区间内外各命中一次。
  const db = freshDb();
  insert(db, workItem({ id: 't-inside', created_at: T0 + 5 }));
  insert(db, workItem({ id: 't-outside', created_at: T0 + 500 }));
  assert.deepEqual(rowsOf(db, assignmentListSql({ limit: 0 })), []);
  assert.deepEqual(
    rowsOf(db, assignmentListSql({ since: T0, until: T0 + 10 })).map((row) => String(row.id)),
    ['t-inside'],
  );
  assert.deepEqual(
    rowsOf(db, assignmentListSql({ status: 'running' })),
    [],
    '全部 completed',
  );
});

test('11. 读后不变：库里的行逐字节相同，读路径不补插、不建 meta 表', () => {
  assert.equal(path.resolve(data).startsWith(path.resolve(os.tmpdir())), true, '夹具在临时目录，不是生产库');
  assert.equal(data.includes('.pi-bot'), false, '数据目录不是 ~/.pi-bot');

  const db = freshDb();
  insert(db, workItem({ id: 't-root', session_conversation_id: '3001' }));
  insert(db, workItem({ id: 't-child', parent_work_id: 't-root', session_conversation_id: '3101', created_at: T0 + 1 }));
  insert(db, workItem({ id: 'sa1', kind: 'subagent', session_conversation_id: '4001' }));
  insert(db, workItem({ id: 'sr_1', kind: 'routine_run', schedule_id: 's1', started_at: T0 }));

  const snapshot = () =>
    JSON.stringify(db.prepare('SELECT * FROM work_items ORDER BY id').all());
  const before = snapshot();

  for (const query of [
    assignmentListSql({}),
    assignmentListSql({ botId: 'pi-bot-2', executionConversationId: '3101' }),
    assignmentByIdSql('t-child'),
    subagentListSql({ parentConversationId: '2725' }),
  ]) {
    for (const row of rowsOf(db, query)) readAssignment(asRow(row));
  }
  readSubagent(asRow(rowsOf(db, subagentListSql({}))[0]));
  readRoutineRun(asRow(db.prepare("SELECT * FROM work_items WHERE id = 'sr_1'").get() as Record<string, unknown>), '计划名');

  assert.equal(snapshot(), before, '读路径没有写回任何一行');
  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as unknown as { name: string }[]
  ).map((row) => row.name);
  assert.deepEqual(tables, ['work_items'], '读路径不建 work_ledger_meta，也不建旧三表');
});




