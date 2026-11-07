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

/** The `tasks` table exactly as it was before P1 added `worker_conversation_id` (D53) and the announcement pair (D54). */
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

const columnsOf = (file: string): string[] => {
  const db = new DatabaseSync(file);
  try {
    return (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((column) => column.name);
  } finally {
    db.close();
  }
};

test('a pre-P1 data dir gains worker_conversation_id on start, and keeps its rows', () => {
  const file = path.join(data, 'legacy.db');

  // An old data dir: the shipped schema of before P1, with one row in flight.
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
  assert.equal(columnsOf(file).includes('announced_status'), false, 'and predates the announcement pair too');

  const db = new BotDb(file);
  assert.ok(columnsOf(file).includes('worker_conversation_id'), 'migrate() added the column');

  const row = db.getTask('tlegacy')!;
  assert.equal(row.title, '老任务', 'old columns survive');
  assert.equal(row.status, 'running');
  assert.equal(row.depth, 2);
  assert.equal(row.runtimeTaskId, '42');
  assert.equal(row.conversationId, '5', 'the dm a task ran in is untouched');
  assert.equal(row.workerConversationId, undefined, 'and the new column is empty, not `null`');
  assert.ok(columnsOf(file).includes('announced_answer'), 'D54 added the announcement answer');
  assert.equal(row.pendingChangeId, undefined, 'D55 keeps only an internal change token, and an old row has none');
  assert.equal(columnsOf(file).filter((column) => column === 'pending_change_id').length, 1);
  assert.ok(columnsOf(file).includes('announced_status'), 'and its status');
  assert.equal(row.announcedStatus, undefined, 'both empty on an old row');
  db.close();

  // Starting over an already migrated file is a no-op, not an error.
  const again = new BotDb(file);
  assert.equal(again.getTask('tlegacy')!.conversationId, '5');
  assert.equal(columnsOf(file).filter((column) => column === 'worker_conversation_id').length, 1);
  assert.equal(columnsOf(file).filter((column) => column === 'announced_answer').length, 1);
  again.close();
});

test('a fresh data dir gets the column from CREATE TABLE, not from the ALTER', () => {
  const file = path.join(data, 'fresh.db');
  const db = new BotDb(file);
  assert.ok(columnsOf(file).includes('worker_conversation_id'));
  assert.ok(columnsOf(file).includes('announced_answer'));
  db.close();
});
