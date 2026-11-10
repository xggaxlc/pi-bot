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

  const row = db.getTask('tlegacy')!;
  assert.equal(row.title, '老任务', 'old columns survive');
  assert.equal(row.status, 'running');
  assert.equal(row.depth, 2);
  assert.equal(row.runtimeTaskId, '42');
  assert.equal(row.conversationId, '5', 'the dm a task ran in is untouched');
  assert.equal(row.taskConversationId, '5', 'pre-P1 execution lived in that dm, so it is the session');
  assert.equal(row.pendingChangeId, undefined);
  db.close();

  const again = new BotDb(file);
  assert.equal(again.getTask('tlegacy')!.taskConversationId, '5', 'a second start does not rewrite the session');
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

  const cross = db.getTask('tcross')!;
  assert.equal(cross.conversationId, 'dm-b', 'the executor dm stays');
  assert.equal(cross.taskConversationId, 'worker-9', 'the worker pointer becomes the work-order session');
  assert.equal(db.pendingChange('tcross'), 'tok-b', 'a JSON blob keeps the bot token, stored bare');

  assert.equal(db.getTask('tself'), undefined, 'a self-run is no longer a board row');
  const moved = db.getSubagent('tself')!;
  assert.equal(moved.botId, 'a');
  assert.equal(moved.parentConversationId, 'dm-a');
  assert.equal(moved.subagentConversationId, 'worker-self');
  assert.equal(moved.spec, 'self spec');
  db.close();

  const again = new BotDb(file);
  assert.equal(again.getSubagent('tself')!.subagentConversationId, 'worker-self', 'moving a self-run twice is a no-op');
  assert.equal(again.pendingChange('tcross'), 'tok-b');
  again.close();
});

test('a fresh data dir is born with the v2 columns', () => {
  const file = path.join(data, 'fresh.db');
  const db = new BotDb(file);
  const columns = columnsOf(file);
  assert.ok(columns.includes('task_conversation_id'));
  assert.ok(columns.includes('pending_change_id'));
  assert.equal(columns.includes('worker_conversation_id'), false);
  assert.equal(columns.includes('announced_answer'), false);
  assert.ok(columnsOf(file, 'subagent_runs').includes('id'));
  db.close();
});
