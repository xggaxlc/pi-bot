import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// Throwaway data dir before anything reads `PATHS`.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-db-migration-'));
process.env.PI_BOT_DATA = data;

const { BotDb } = await import('../src/db.js');
const { openLegacyBotDb } = await import('./helpers/legacy-bot-db.js');
import { createEmptyLedger } from './helpers/workitems-ledger.js';

/** The `tasks` table exactly as it was before P1 added `worker_conversation_id`. */
const LEGACY_TASKS_SQL = `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    spec TEXT NOT NULL,
    priority TEXT NOT NULL,
    status TEXT NOT NULL,
    from_bot_id TEXT NOT NULL,
    from_conversation_id TEXT NOT NULL,
    to_bot_id TEXT NOT NULL,
    conversation_id TEXT,
    runtime_task_id TEXT,
    depth INTEGER NOT NULL DEFAULT 0,
    progress TEXT NOT NULL DEFAULT '',
    result TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    turns INTEGER,
    cost REAL
  );
`;

/** P1 schema: a worker pointer, the announcement pair, and a JSON change token. */
const P1_TASKS_SQL = `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    spec TEXT NOT NULL,
    priority TEXT NOT NULL,
    status TEXT NOT NULL,
    from_bot_id TEXT NOT NULL,
    from_conversation_id TEXT NOT NULL,
    to_bot_id TEXT NOT NULL,
    conversation_id TEXT,
    worker_conversation_id TEXT,
    runtime_task_id TEXT,
    depth INTEGER NOT NULL DEFAULT 0,
    progress TEXT NOT NULL DEFAULT '',
    result TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    turns INTEGER,
    cost REAL,
    announced_answer TEXT,
    announced_status TEXT,
    pending_change_id TEXT,
    worker_rounds INTEGER NOT NULL DEFAULT 0
  );
`;

const columnsOf = (file: string, table = 'tasks'): string[] => {
  const db = new DatabaseSync(file);
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name);
  } finally {
    db.close();
  }
};

test('a pre-P1 row keeps its dm as the only execution session, and the worker columns never come back', () => {
  const file = path.join(data, 'legacy.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(LEGACY_TASKS_SQL);
  legacy
    .prepare(
      `INSERT INTO tasks (id, title, spec, priority, status, from_bot_id, from_conversation_id, to_bot_id,
         conversation_id, runtime_task_id, depth, progress, result, error, created_at, updated_at, completed_at,
         turns, cost)
       VALUES ('tlegacy', '老任务', 'spec', 'normal', 'running', 'a', '1', 'b', '5', '42', 2, '执行中', '', '',
         1700000000000, 1700000000001, NULL, NULL, NULL)`,
    )
    .run();
  legacy.close();
  assert.equal(columnsOf(file).includes('worker_conversation_id'), false, 'the fixture really is the old schema');
  assert.equal(columnsOf(file).includes('task_conversation_id'), false);

  const db = new BotDb(file);
  const columns = columnsOf(file);
  assert.equal(columns.includes('worker_conversation_id'), false, 'v2 drops the worker pointer instead of adding it');
  assert.equal(columns.includes('announced_answer'), false);
  assert.equal(columns.includes('announced_status'), false);
  assert.ok(columns.includes('task_conversation_id'));
  assert.equal(columns.filter((column) => column === 'pending_change_id').length, 1);
  assert.ok(columnsOf(file, 'subagent_runs').includes('subagent_conversation_id'));

  // 工单 D 之后看板读 `work_items`；这组用例测的是 **migrateCollaborationV2 对旧表的改写**，所以直接看源表
  // （看板那一侧由 `test/work-items-boot.test.ts` 的回填用例覆盖）。
  const row = db.db.prepare('SELECT * FROM tasks WHERE id = ?').get('tlegacy') as Record<string, unknown>;
  assert.equal(row.title, '老任务', 'old columns survive');
  assert.equal(row.status, 'running');
  assert.equal(row.depth, 2);
  assert.equal(row.runtime_task_id, '42');
  assert.equal(row.conversation_id, '5', 'the dm a task ran in is untouched');
  assert.equal(row.task_conversation_id, '5', 'pre-P1 execution lived in that dm, so it is the session');
  assert.equal(row.pending_change_id, null);
  db.close();

  const again = new BotDb(file);
  const reread = again.db.prepare('SELECT task_conversation_id FROM tasks WHERE id = ?').get('tlegacy') as {
    task_conversation_id: string;
  };
  assert.equal(reread.task_conversation_id, '5', 'a second start does not rewrite the session');
  again.close();
});

test('a P1 data dir moves self-runs into subagent_runs and flattens the change token', () => {
  const file = path.join(data, 'p1.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(P1_TASKS_SQL);
  legacy
    .prepare(
      `INSERT INTO tasks (id, title, spec, priority, status, from_bot_id, from_conversation_id, to_bot_id,
         conversation_id, worker_conversation_id, runtime_task_id, depth, progress, result, error,
         created_at, updated_at, completed_at, turns, cost, announced_answer, announced_status, pending_change_id)
       VALUES
         ('tcross', '跨 Bot', 'spec', 'normal', 'running', 'a', '1', 'b', 'dm-b', 'worker-9', '7', 1, '执行中', '', '',
           1700000000000, 1700000000001, NULL, NULL, NULL, '旧结论', 'completed', '{"bot":"tok-b","worker":"tok-w"}'),
         ('tself', '自己跑', 'self spec', 'normal', 'running', 'a', 'dm-a', 'a', 'dm-a', 'worker-self', '8', 1, '执行中', '', '',
           1700000000000, 1700000000001, NULL, NULL, NULL, NULL, NULL, NULL)`,
    )
    .run();
  legacy.close();

  const db = new BotDb(file);
  assert.equal(columnsOf(file).includes('worker_conversation_id'), false);
  assert.equal(columnsOf(file).includes('announced_answer'), false);
  assert.equal(columnsOf(file).includes('worker_rounds'), false);

  const cross = db.db.prepare('SELECT * FROM tasks WHERE id = ?').get('tcross') as Record<string, unknown>;
  assert.equal(cross.conversation_id, 'dm-b', 'the executor dm stays');
  assert.equal(cross.task_conversation_id, 'worker-9', 'the worker pointer becomes the work-order session');
  assert.equal(
    cross.pending_change_id,
    'tok-b',
    'a JSON blob keeps the bot token, stored bare',
  );

  assert.equal(
    Number((db.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE id = ?').get('tself') as { n: number }).n),
    0,
    'a self-run is no longer a board row',
  );
  const moved = db.db.prepare('SELECT * FROM subagent_runs WHERE id = ?').get('tself') as Record<string, unknown>;
  assert.equal(moved.bot_id, 'a');
  assert.equal(moved.parent_conversation_id, 'dm-a');
  assert.equal(moved.subagent_conversation_id, 'worker-self');
  assert.equal(moved.spec, 'self spec');
  db.close();

  const again = new BotDb(file);
  const movedAgain = again.db.prepare('SELECT subagent_conversation_id FROM subagent_runs WHERE id = ?').get('tself') as {
    subagent_conversation_id: string;
  };
  assert.equal(movedAgain.subagent_conversation_id, 'worker-self', 'moving a self-run twice is a no-op');
  assert.equal(
    (again.db.prepare('SELECT pending_change_id FROM tasks WHERE id = ?').get('tcross') as { pending_change_id: string })
      .pending_change_id,
    'tok-b',
  );
  again.close();
});

test('a fresh data dir has none of the legacy board tables (schema v2)', () => {
  const file = path.join(data, 'fresh.db');
  const db = new BotDb(file);
  for (const table of ['tasks', 'subagent_runs', 'scheduled_task_runs']) {
    assert.deepEqual(columnsOf(file, table), [], `a fresh bot.db must not create ${table}`);
  }
  // `scheduled_tasks` is not a legacy table: it keeps its delivery columns on a fresh install.
  assert.ok(columnsOf(file, 'scheduled_tasks').length > 0);
  db.close();
});

test('an old-layout data dir still ends up with the v2 columns', () => {
  const file = path.join(data, 'old-layout.db');
  const db = openLegacyBotDb(file);
  const columns = columnsOf(file);
  assert.ok(columns.includes('task_conversation_id'));
  assert.ok(columns.includes('pending_change_id'));
  assert.equal(columns.includes('worker_conversation_id'), false);
  assert.equal(columns.includes('announced_answer'), false);
  assert.ok(columnsOf(file, 'subagent_runs').includes('id'));
  assert.ok(columnsOf(file, 'subagent_runs').includes('continue_of'));
  assert.ok(columnsOf(file, 'subagent_runs').includes('round'));
  db.close();
});

/** `subagent_runs` exactly as D131 created it — no `continue_of`, no `round` (D149 added both). */
const D131_SUBAGENT_SQL = `
  CREATE TABLE subagent_runs (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    parent_conversation_id TEXT NOT NULL,
    subagent_conversation_id TEXT,
    runtime_task_id TEXT,
    title TEXT NOT NULL,
    spec TEXT NOT NULL,
    status TEXT NOT NULL,
    progress TEXT NOT NULL DEFAULT '',
    result TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    turns INTEGER,
    cost REAL
  );
`;

test('an old subagent row reads as round 1 with no continue_of, and a second start adds nothing', () => {
  const file = path.join(data, 'subagent-continue.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(D131_SUBAGENT_SQL);
  legacy
    .prepare(
      `INSERT INTO subagent_runs (id, bot_id, parent_conversation_id, subagent_conversation_id, runtime_task_id,
         title, spec, status, progress, result, error, created_at, updated_at, completed_at, turns, cost)
       VALUES ('sa-old', 'a', 'dm-a', 'wo-old', '7', '老分身', 'spec', 'completed', '已完成', '结论', '',
         1700000000000, 1700000000001, 1700000000002, NULL, NULL)`,
    )
    .run();
  legacy.close();
  assert.equal(columnsOf(file, 'subagent_runs').includes('round'), false, 'the fixture really predates D149');

  const db = new BotDb(file);
  const columns = columnsOf(file, 'subagent_runs');
  assert.ok(columns.includes('continue_of'));
  assert.ok(columns.includes('round'));
  const row = db.db.prepare('SELECT * FROM subagent_runs WHERE id = ?').get('sa-old') as Record<string, unknown>;
  assert.equal(row.round, 1, 'a row from before continuations is round 1');
  assert.equal(row.continue_of, null, 'and continues nothing');
  assert.equal(row.status, 'completed');
  assert.equal(row.subagent_conversation_id, 'wo-old');
  db.close();

  const again = new BotDb(file);
  assert.equal(
    (again.db.prepare('SELECT round FROM subagent_runs WHERE id = ?').get('sa-old') as { round: number }).round,
    1,
    'a second start leaves the row alone',
  );
  assert.equal(
    columnsOf(file, 'subagent_runs').filter((column) => column === 'round').length,
    1,
    'the ALTER runs once',
  );
  again.close();
});

/** `scheduled_tasks` / `scheduled_task_runs` exactly as they were before D151 (S-a / S-b). */
const D150_SCHEDULER_SQL = `
  CREATE TABLE scheduled_tasks (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    schedule_kind TEXT NOT NULL,
    cron_expr TEXT NOT NULL DEFAULT '',
    every_ms INTEGER,
    at_ms INTEGER,
    timezone TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    delete_after_run INTEGER NOT NULL DEFAULT 0,
    running_run_id TEXT,
    runtime_task_id TEXT,
    next_run_at INTEGER,
    last_run_at INTEGER,
    last_status TEXT,
    last_result TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    run_count INTEGER NOT NULL DEFAULT 0,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL DEFAULT 'user',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE scheduled_task_runs (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    worker_conversation_id TEXT,
    runtime_task_id TEXT,
    started_at INTEGER NOT NULL,
    completed_at INTEGER,
    turns INTEGER,
    cost REAL,
    result TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    notified_at INTEGER
  );
`;

test('an old scheduler table gains deliver/scheduled_at/skip_reason/woken_at without disturbing its rows', () => {
  const file = path.join(data, 'scheduler-delivery.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(D150_SCHEDULER_SQL);
  legacy
    .prepare(
      `INSERT INTO scheduled_tasks (id, bot_id, title, prompt, schedule_kind, cron_expr, every_ms, at_ms, timezone,
         enabled, delete_after_run, running_run_id, runtime_task_id, next_run_at, last_run_at, last_status,
         last_result, last_error, run_count, consecutive_failures, created_by, created_at, updated_at)
       VALUES ('st_old', 'a', '老计划', 'prompt', 'every', '', 300000, NULL, 'UTC', 1, 0, NULL, NULL, 1700000000000,
         NULL, 'completed', 'ok', '', 1, 0, 'user', 1690000000000, 1690000000000)`,
    )
    .run();
  legacy
    .prepare(
      `INSERT INTO scheduled_task_runs (id, schedule_id, bot_id, trigger, status, worker_conversation_id,
         runtime_task_id, started_at, completed_at, turns, cost, result, error, notified_at)
       VALUES ('sr_old', 'st_old', 'a', 'scheduled', 'completed', 'wc-1', '7', 1699999999000, 1700000000000,
         NULL, NULL, 'ok', '', 1700000000000)`,
    )
    .run();
  legacy.close();

  assert.equal(columnsOf(file, 'scheduled_tasks').includes('deliver'), false, 'the fixture really predates D151');
  assert.equal(columnsOf(file, 'scheduled_task_runs').includes('scheduled_at'), false);

  const db = new BotDb(file);
  // 工单 D 之后运行行的读写都在 `work_items` 上；这一层要验写路径，所以自己补一份账本。
  createEmptyLedger(db.db);
  const taskColumns = columnsOf(file, 'scheduled_tasks');
  assert.ok(taskColumns.includes('deliver'));
  const runColumns = columnsOf(file, 'scheduled_task_runs');
  assert.ok(runColumns.includes('scheduled_at'));
  assert.ok(runColumns.includes('skip_reason'));
  assert.ok(runColumns.includes('woken_at'));

  const schedule = db.getScheduledTask('st_old')!;
  assert.equal(schedule.deliver, 'wake', 'every row written before the column existed means wake');
  assert.equal(schedule.title, '老计划');
  assert.equal(schedule.runCount, 1);

  // 旧行仍在源表里：三列是 ALTER 出来的，旧行读成 NULL（**不是**把旧行搬进 `work_items`）。
  const legacyRun = db.db.prepare('SELECT * FROM scheduled_task_runs WHERE id = ?').get('sr_old') as Record<
    string,
    unknown
  >;
  assert.equal(legacyRun.status, 'completed');
  assert.equal(legacyRun.scheduled_at, null, 'an old run has no slot');
  assert.equal(legacyRun.skip_reason, null);
  assert.equal(legacyRun.woken_at, null);

  // 写路径（工单 D 起是 `work_items`）：不带槽位的历史行可以有很多条。
  db.upsertScheduledTaskRun({
    id: 'sr_old2',
    scheduleId: 'st_old',
    botId: 'a',
    trigger: 'scheduled',
    status: 'completed',
    workerConversationId: null,
    runtimeTaskId: null,
    startedAt: 1700000000000,
    completedAt: 1700000000000,
    result: 'ok',
    error: '',
    notifiedAt: 1700000000000,
  });
  assert.equal(db.getScheduledTaskRun('sr_old2')!.scheduledAt, null);

  // upsert 没带 deliver 时写 wake —— 测试夹具和旧调用不会被顺手改成直投。
  const { deliver: _omitted, ...withoutDeliver } = schedule;
  db.upsertScheduledTask({ ...withoutDeliver, title: '改过名' });
  assert.equal(db.getScheduledTask('st_old')!.deliver, 'wake');

  // 槽位唯一索引：同一 <schedule_id, scheduled_at> 只能有一行。
  const slotRun = {
    id: 'sr_slot1',
    scheduleId: 'st_old',
    botId: 'a',
    trigger: 'scheduled' as const,
    status: 'skipped' as const,
    workerConversationId: null,
    runtimeTaskId: null,
    startedAt: 1700000001000,
    completedAt: 1700000001000,
    result: '',
    error: '',
    notifiedAt: null,
    scheduledAt: 1699999999000,
    skipReason: 'overlap' as const,
  };
  assert.equal(db.insertScheduledTaskRunIfSlotFree(slotRun), true);
  assert.equal(db.insertScheduledTaskRunIfSlotFree({ ...slotRun, id: 'sr_slot2' }), false, 'the slot is unique');
  assert.equal(db.scheduledRunBySlot('st_old', 1699999999000)!.id, 'sr_slot1');
  db.close();

  const again = new BotDb(file);
  assert.equal(again.getScheduledTask('st_old')!.deliver, 'wake', 'a second start leaves the row alone');
  assert.equal(
    columnsOf(file, 'scheduled_tasks').filter((column) => column === 'deliver').length,
    1,
    'the ALTER runs once',
  );
  again.close();
});

/**
 * S-e（D181）：`scheduled_tasks.context`。老库（规格里 `D150_SCHEDULER_SQL` 那份 schema，连 `routine_task_id`
 * 都没有）第一次启动要补列，而且**已有行读成 `fresh`**——那正是这一列不存在时的行为（每次一个新 routine 会话）。
 */
test('an old scheduler table gains context and every existing row reads as fresh', () => {
  const file = path.join(data, 'scheduler-context.db');
  const legacy = new DatabaseSync(file);
  legacy.exec(D150_SCHEDULER_SQL);
  legacy
    .prepare(
      `INSERT INTO scheduled_tasks (id, bot_id, title, prompt, schedule_kind, cron_expr, every_ms, at_ms, timezone,
         enabled, delete_after_run, running_run_id, runtime_task_id, next_run_at, last_run_at, last_status,
         last_result, last_error, run_count, consecutive_failures, created_by, created_at, updated_at)
       VALUES ('st_ctx', 'a', '老计划', 'prompt', 'every', '', 300000, NULL, 'UTC', 1, 0, NULL, NULL, 1700000000000,
         NULL, 'completed', 'ok', '', 1, 0, 'user', 1690000000000, 1690000000000)`,
    )
    .run();
  legacy.close();

  assert.equal(columnsOf(file, 'scheduled_tasks').includes('context'), false, 'the fixture really predates S-e');
  assert.equal(columnsOf(file, 'scheduled_tasks').includes('routine_task_id'), false);

  const db = new BotDb(file);
  assert.ok(columnsOf(file, 'scheduled_tasks').includes('context'), 'first start adds the column');
  assert.equal(db.getScheduledTask('st_ctx')!.context, 'fresh', 'a row written before the column means fresh');
  db.close();

  const again = new BotDb(file);
  assert.equal(
    columnsOf(file, 'scheduled_tasks').filter((column) => column === 'context').length,
    1,
    'the ALTER runs once',
  );
  const schedule = again.getScheduledTask('st_ctx')!;
  assert.equal(schedule.context, 'fresh', 'a second start leaves the row alone');

  // 列是真的能存 `continue`（不然「创建时显式 continue」就只是内存里的一个字段）。
  again.upsertScheduledTask({ ...schedule, context: 'continue' });
  assert.equal(again.getScheduledTask('st_ctx')!.context, 'continue');
  // upsert 不带 context = fresh：测试夹具与旧调用不会被顺手改成继续。
  const { context: _omitted, ...withoutContext } = again.getScheduledTask('st_ctx')!;
  again.upsertScheduledTask({ ...withoutContext, title: '改过名' });
  assert.equal(again.getScheduledTask('st_ctx')!.context, 'fresh');
  again.close();
});
