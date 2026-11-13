import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { BoardTask, ScheduledTaskRun, SubagentRun, TaskStatus } from '../src/domain/types.js';

/**
 * C1-a / D137: the board's hot paths must be answered by SQL (`WHERE … LIMIT`) and by an index, not by reading the
 * table into JavaScript and filtering there. Those paths run on **every** dispatch, stop and subagent report, so a
 * full scan is a per-action cost, not a per-boot one.
 *
 * Three things are proven here:
 *   1. the pushed-down filters return exactly what the old JS filter returned (same data, both paths);
 *   2. the statements the server really runs get an index seek (`EXPLAIN QUERY PLAN`, printed so the plans can be
 *      pasted into a review);
 *   3. `limit` still means "the newest N of the matching rows", and the time-range filters work.
 *
 * `bot.db` is opened directly: no server, no listener, no runtime database.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-hot-path-'));
process.env.PI_BOT_DATA = dir;
const {
  BotDb,
  TASK_BY_CONVERSATION_SQL,
  SUBAGENT_BY_CONVERSATION_SQL,
  SCHEDULED_RUN_BY_WORKER_SQL,
  taskQuerySql,
  subagentQuerySql,
} = await import('../src/db.js');
type TaskQuery = import('../src/db.js').TaskQuery;
type SubagentQuery = import('../src/db.js').SubagentQuery;
import { createEmptyLedger } from './helpers/workitems-ledger.js';

const db = new BotDb(path.join(dir, 'bot.db'));
// 读写在工单 D 之后都打在 `work_items` 上；直接 `new BotDb()` 的夹具自己补一份空账本
// （生产里是 `bootWorkItems()` 做的同一件事，见 `test/helpers/workitems-ledger.ts`）。
createEmptyLedger(db.db);
after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const BOTS = ['bot-a', 'bot-b', 'bot-c'];
const STATUSES: TaskStatus[] = ['queued', 'running', 'completed', 'failed', 'cancelled', 'timeout'];
const LIVE: TaskStatus[] = ['queued', 'running'];
const NOW = Date.UTC(2026, 0, 1);
const TASK_ROWS = 240;
const SUBAGENT_ROWS = 120;

/**
 * A board with every shape the filters have to tell apart: three bots on both sides, six statuses, work-order
 * sessions (`wo-*`) mixed with historical rows that ran in their executor dm (`dm-*`, no `task_conversation_id`).
 */
function seededTask(index: number): BoardTask {
  const createdAt = NOW - index * 1000;
  return {
    id: `t${index}`,
    title: `task ${index}`,
    spec: 'spec',
    priority: 'normal',
    status: STATUSES[index % STATUSES.length] as TaskStatus,
    fromBotId: BOTS[index % BOTS.length] as string,
    fromConversationId: `c${index % 5}`,
    toBotId: BOTS[(index + 1) % BOTS.length] as string,
    conversationId: `dm-${(index + 1) % BOTS.length}`,
    // One in four rows predates the work-order session (D131): it executed in the executor's dm.
    ...(index % 4 === 0 ? {} : { taskConversationId: `wo-${index % 7}` }),
    runtimeTaskId: String(index),
    depth: index % 4,
    progress: '',
    result: '',
    error: '',
    createdAt,
    updatedAt: createdAt,
    completedAt: null,
  };
}

function seededSubagent(index: number): SubagentRun {
  const createdAt = NOW - index * 1000;
  return {
    id: `sa${index}`,
    botId: BOTS[index % BOTS.length] as string,
    parentConversationId: index % 3 === 0 ? `wo-${index % 7}` : `c${index % 5}`,
    subagentConversationId: `sa-c${index}`,
    runtimeTaskId: String(index),
    title: `subagent ${index}`,
    spec: 'spec',
    status: STATUSES[index % 4] as TaskStatus,
    progress: '',
    result: '',
    error: '',
    createdAt,
    updatedAt: createdAt,
    completedAt: null,
  };
}

for (let index = 0; index < TASK_ROWS; index += 1) db.upsertTask(seededTask(index));
for (let index = 0; index < SUBAGENT_ROWS; index += 1) db.upsertSubagent(seededSubagent(index));

/** Everything the table holds, in the order `listTasks()` documents (newest first). */
const everyTask = db.listTasks({ limit: TASK_ROWS + 1000 });
const everySubagent = db.listSubagents({ limit: SUBAGENT_ROWS + 1000 });

/**
 * The implementation this change replaced, kept as the oracle: read everything, filter in JS, then page. If the two
 * ever disagree, the pushdown changed behaviour.
 */
function legacyListTasks(filter: TaskQuery): BoardTask[] {
  const statuses = filter.status ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status]) : undefined;
  return everyTask
    .filter((task) => {
      if (filter.botId && task.toBotId !== filter.botId && task.fromBotId !== filter.botId) return false;
      if (filter.fromBotId && task.fromBotId !== filter.fromBotId) return false;
      if (filter.fromConversationId && task.fromConversationId !== filter.fromConversationId) return false;
      const execution = task.taskConversationId || task.conversationId;
      if (filter.executionConversationId && execution !== filter.executionConversationId) return false;
      if (filter.taskConversationId && task.taskConversationId !== filter.taskConversationId) return false;
      if (statuses && !statuses.has(task.status)) return false;
      if (filter.since !== undefined && task.createdAt < filter.since) return false;
      if (filter.until !== undefined && task.createdAt > filter.until) return false;
      return true;
    })
    .slice(0, filter.limit ?? 200);
}

function legacyListSubagents(filter: SubagentQuery): SubagentRun[] {
  const statuses = filter.status ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status]) : undefined;
  return everySubagent
    .filter((run) => {
      if (filter.botId && run.botId !== filter.botId) return false;
      if (filter.parentConversationId && run.parentConversationId !== filter.parentConversationId) return false;
      if (filter.subagentConversationId && run.subagentConversationId !== filter.subagentConversationId) return false;
      if (statuses && !statuses.has(run.status)) return false;
      if (filter.since !== undefined && run.createdAt < filter.since) return false;
      if (filter.until !== undefined && run.createdAt > filter.until) return false;
      return true;
    })
    .slice(0, filter.limit ?? 200);
}

/** SQLite's plan, one line per detail row — the same text `sqlite3 … "EXPLAIN QUERY PLAN …"` prints. */
function plan(sql: string, params: (string | number)[] = []): string[] {
  const rows = db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[];
  return rows.map((row) => row.detail);
}

function assertUsesIndex(label: string, sql: string, params: (string | number)[], index: string): void {
  const details = plan(sql, params);
  console.log(`\n[${label}]\n  ${sql}\n  ${details.join('\n  ')}`);
  assert.ok(
    details.some(
      (detail) => detail.includes(`USING INDEX ${index}`) || detail.includes(`USING COVERING INDEX ${index}`),
    ),
    `${label}: expected an index seek on ${index}, got:\n${details.join('\n')}`,
  );
  assert.ok(
    // A plain `SCAN work_items` is the failure this guards against; `SCAN work_items USING INDEX …_created_at` is an
    // ordered walk down the index, which is the point of that index.
    !details.some((detail) => /^SCAN work_items$/.test(detail)),
    `${label}: still scans the table:\n${details.join('\n')}`,
  );
}

// ---------------------------------------------------------------- a. pushdown == JS filter

const TASK_QUERIES: TaskQuery[] = [
  {},
  { limit: 7 },
  { botId: 'bot-a' },
  { botId: 'bot-b', status: LIVE },
  { fromBotId: 'bot-c' },
  { status: 'failed' },
  { status: ['queued', 'running'] },
  { status: LIVE, limit: 3 },
  { fromConversationId: 'c3' },
  { executionConversationId: 'wo-2' },
  { executionConversationId: 'dm-1' },
  { executionConversationId: 'wo-2', status: LIVE },
  { taskConversationId: 'wo-5' },
  { since: NOW - 60_000 },
  { until: NOW - 200_000 },
  { since: NOW - 90_000, until: NOW - 20_000, limit: 4 },
  { botId: 'nobody' },
  { status: [] },
];

test('listTasks: every pushed-down filter returns exactly what the JS filter returned', () => {
  for (const filter of TASK_QUERIES) {
    const expected = legacyListTasks(filter).map((task) => task.id);
    const actual = db.listTasks(filter).map((task) => task.id);
    assert.deepEqual(actual, expected, `filter ${JSON.stringify(filter)} diverged from the JS path`);
  }
});

const SUBAGENT_QUERIES: SubagentQuery[] = [
  {},
  { limit: 5 },
  { botId: 'bot-b' },
  { botId: 'bot-c', status: ['queued', 'running'] },
  { parentConversationId: 'c2' },
  { parentConversationId: 'wo-3', status: 'running' },
  { subagentConversationId: 'sa-c17' },
  { status: 'completed', limit: 2 },
  { since: NOW - 40_000 },
  { until: NOW - 300_000 },
];

test('listSubagents: every pushed-down filter returns exactly what the JS filter returned', () => {
  for (const filter of SUBAGENT_QUERIES) {
    const expected = legacyListSubagents(filter).map((run) => run.id);
    const actual = db.listSubagents(filter).map((run) => run.id);
    assert.deepEqual(actual, expected, `filter ${JSON.stringify(filter)} diverged from the JS path`);
  }
});

// ------------------------------------------------------------------------- b. query plans

test('hot-path statements are served by an index, not by a table scan', () => {
  // dispatchDepth (work.ts) and queuedHandoffs (platform.ts): the live work running in one conversation.
  // 执行会话两支 `OR` → `MULTI-INDEX OR`，一支走 session、一支走 executor_dm（写成 `COALESCE(...) = ?` 会退化成
  // 整表扫，工单 C 的实测见 `test/work-items-read.test.ts` 用例 9）。
  const depth = taskQuerySql({ status: LIVE, executionConversationId: 'wo-2', limit: 1 });
  assertUsesIndex('dispatchDepth', depth.sql, depth.params, 'idx_work_items_session_conversation_id');
  assertUsesIndex('dispatchDepth · dm 回退', depth.sql, depth.params, 'idx_work_items_executor_dm_id');

  // parentWorkOrderIsTerminal (subagent.ts): the row a work-order session belongs to.
  const parent = taskQuerySql({ taskConversationId: 'wo-2' });
  assertUsesIndex('parentWorkOrderIsTerminal', parent.sql, parent.params, 'idx_work_items_session_conversation_id');

  // whoIs fallback (platform.ts): a conversation back to its bot, one indexed probe per kind.
  assertUsesIndex('whoIs · task', TASK_BY_CONVERSATION_SQL, ['dm-1', 'dm-1'], 'idx_work_items_executor_dm_id');
  assertUsesIndex('whoIs · subagent', SUBAGENT_BY_CONVERSATION_SQL, ['sa-c17'], 'idx_work_items_session_conversation_id');
  assertUsesIndex('whoIs · cron run', SCHEDULED_RUN_BY_WORKER_SQL, ['sched:7'], 'idx_work_items_session_conversation_id');

  // cancelOwnedWork (work.ts): the children a work-order session dispatched.
  const children = taskQuerySql({ status: LIVE, fromConversationId: 'c1', limit: 500 });
  assertUsesIndex('cancelOwnedWork', children.sql, children.params, 'idx_work_items_origin_conversation_id');

  // The board list (work.ts `tasks()`): newest 500 walked down the index instead of scanning and sorting the table.
  const page = taskQuerySql({ limit: 500 });
  assertUsesIndex('board page', page.sql, page.params, 'idx_work_items_created_at');

  // "unfinished work of this executor" (work.ts) — the shape `countRunning` / `settleTasksOfDeletedBot` use. The
  // text is repeated here because it is a `COUNT(*)`, not a page: the assertion is about the index.不是覆盖索引：
  // `kind = 'assignment'` 不在索引列里（旧 `tasks` 上没有 kind）。
  const countRunning =
    "SELECT COUNT(*) AS n FROM work_items WHERE kind = 'assignment' AND executor_bot_id = ? AND status IN ('queued','running')";
  const countDetails = plan(countRunning, ['bot-b']);
  console.log(`\n[countRunning]\n  ${countRunning}\n  ${countDetails.join('\n  ')}`);
  assert.ok(
    countDetails.some((detail) => detail.includes('USING INDEX idx_work_items_executor_bot_id_status')),
    `countRunning: expected an index seek, got:\n${countDetails.join('\n')}`,
  );
});

// ------------------------------------------------------------------------------ c. limit

test('limit keeps the newest matching rows, and never returns more than it says', () => {
  const newestFive = db.listTasks({ limit: 5 });
  assert.equal(newestFive.length, 5);
  assert.deepEqual(
    newestFive.map((task) => task.id),
    everyTask.slice(0, 5).map((task) => task.id),
    'a plain page is the newest rows of the whole board',
  );

  // The limit applies to the **filtered** rows, not to the table: the newest two failed rows are not the two newest
  // rows overall, which is what the old `.slice()` after `.filter()` did too.
  const failed = db.listTasks({ status: 'failed', limit: 2 });
  assert.equal(failed.length, 2);
  assert.ok(failed.every((task) => task.status === 'failed'));
  assert.deepEqual(
    failed.map((task) => task.id),
    legacyListTasks({ status: 'failed', limit: 2 }).map((task) => task.id),
  );

  assert.deepEqual(db.listTasks({ limit: 0 }), [], 'limit 0 is an empty page, not "no limit"');
  assert.equal(db.listSubagents({ limit: 3 }).length, 3);

  // The default page is 200 rows, as before — a caller that passes no limit must not suddenly see the whole table.
  assert.equal(db.listTasks({}).length, 200);
  // …including when a filter matches more than one page: 240 rows match, the page is still 200.
  assert.equal(db.listTasks({ since: 0 }).length, 200);
});

// ------------------------------------------------------ the startup set + idempotent migration

test('a cron run keeps its worker session in the referenced set, and the id lookup finds it', () => {
  const run: ScheduledTaskRun = {
    id: 'sr1',
    scheduleId: 'sched:7',
    botId: 'bot-a',
    trigger: 'scheduled',
    status: 'completed',
    workerConversationId: 'sched:7',
    runtimeTaskId: '900',
    startedAt: NOW,
    completedAt: NOW + 1000,
    result: '',
    error: '',
    notifiedAt: null,
  };
  db.upsertScheduledTaskRun(run);
  assert.equal(db.listScheduledTaskRuns({ limit: 5 }).length, 1, 'the run is stored');
  assert.equal(db.scheduledRunByWorkerConversation('sched:7')?.id, 'sr1');
  assert.equal(db.scheduledRunByWorkerConversation('sched:7')?.botId, 'bot-a');
  assert.equal(db.scheduledRunByWorkerConversation('sched:unknown'), undefined);

  const live = db.referencedConversationIds();
  // A board row contributes both of its conversations (D131), finished work included.
  assert.ok(live.has('wo-2'), 'a work-order session stays referenced');
  assert.ok(live.has('dm-1'), 'an executor dm stays referenced');
  assert.ok(live.has('sa-c17'), 'a subagent session stays referenced');
  assert.ok(live.has('sched:7'), 'a cron worker session stays referenced');
  assert.ok(!live.has(''), 'empty ids are not conversations');
});

test('re-opening the database re-applies the indexes without failing (idempotent migrate)', () => {
  const indexNames = (handle: { db: { prepare: (sql: string) => { all: () => unknown } } }): string[] =>
    (
      handle.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
  const before = indexNames(db);
  assert.ok(before.includes('idx_work_items_created_at'));
  // 新装没有旧三表（schema v2），它们的热路径索引也不该在（只在老实例迁移时建，见 `src/db-legacy-board.ts`）。
  assert.deepEqual(
    before.filter((name) => /^idx_(tasks|subagent_runs|scheduled_task_runs)_/.test(name)),
    [],
  );

  const again = new BotDb(path.join(dir, 'bot.db'));
  try {
    assert.deepEqual(indexNames(again), before, 'a second start adds no index and drops none');
    assert.equal(again.listTasks({ limit: 1 }).length, 1, 'the data is still readable');
  } finally {
    again.close();
  }
});
