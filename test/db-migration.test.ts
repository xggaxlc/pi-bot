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
import { createEmptyLedger } from './helpers/workitems-ledger.js';

const columnsOf = (file: string, table = 'tasks'): string[] => {
  const db = new DatabaseSync(file);
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name);
  } finally {
    db.close();
  }
};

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

/** `scheduled_tasks` exactly as it was before D151 (S-a / S-b). */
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
`;

test('an old scheduler table gains deliver/routine_task_id/context/check_run_id and writes runs to work_items', () => {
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
  legacy.close();

  assert.equal(columnsOf(file, 'scheduled_tasks').includes('deliver'), false, 'the fixture really predates D151');

  const db = new BotDb(file);
  createEmptyLedger(db.db);
  const taskColumns = columnsOf(file, 'scheduled_tasks');
  assert.ok(taskColumns.includes('deliver'));
  assert.ok(taskColumns.includes('routine_task_id'));
  assert.ok(taskColumns.includes('context'));
  assert.ok(taskColumns.includes('check_run_id'));

  const schedule = db.getScheduledTask('st_old')!;
  assert.equal(schedule.deliver, 'wake', 'every row written before the column existed means wake');
  assert.equal(schedule.title, '老计划');
  assert.equal(schedule.runCount, 1);

  // 写路径是 `work_items`：不带槽位的历史行可以有很多条。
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
 * S-e（D181）：`scheduled_tasks.context`。老库（`D150_SCHEDULER_SQL`，连 `routine_task_id` 都没有）
 * 第一次启动要补列，而且已有行读成 `fresh`。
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

  again.upsertScheduledTask({ ...schedule, context: 'continue' });
  assert.equal(again.getScheduledTask('st_ctx')!.context, 'continue');
  const { context: _omitted, ...withoutContext } = again.getScheduledTask('st_ctx')!;
  again.upsertScheduledTask({ ...withoutContext, title: '改过名' });
  assert.equal(again.getScheduledTask('st_ctx')!.context, 'fresh');
  again.close();
});
