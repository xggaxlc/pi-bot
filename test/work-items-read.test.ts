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
 */
function createTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE work_items (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('assignment', 'subagent', 'routine_run')),
      owner_bot_id TEXT NOT NULL, executor_bot_id TEXT NOT NULL, parent_work_id TEXT,
      origin_conversation_id TEXT, executor_dm_id TEXT, session_conversation_id TEXT,
      runtime_task_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled','timeout')),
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

// __APPEND__



