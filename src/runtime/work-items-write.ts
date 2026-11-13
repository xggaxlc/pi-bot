/**
 * `work_items` 与 `work_ledger_meta` 的建表及列补齐（C1-f / C1-f2）。
 */
import type { DatabaseSync } from 'node:sqlite';

const WORK_ITEMS_DDL = `
  CREATE TABLE IF NOT EXISTS work_items (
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
    -- C1-f2 §3.1 的五列（D161）
    failure_reason TEXT NOT NULL DEFAULT '',
    resume_round INTEGER NOT NULL DEFAULT 0,
    scheduled_at INTEGER,
    skip_reason TEXT,
    woken_at INTEGER,
    -- R-17 段 2（D204）：删 Bot 时勾了「连同对话一起删」的标记（epoch ms，0 = 没清过）。行不删，账本要留。
    purged_at INTEGER NOT NULL DEFAULT 0
  )`;

const WORK_ITEM_LEDGER_COLUMN_ALTERS: readonly { column: string; sql: string }[] = [
  { column: 'failure_reason', sql: "ALTER TABLE work_items ADD COLUMN failure_reason TEXT NOT NULL DEFAULT ''" },
  { column: 'resume_round', sql: 'ALTER TABLE work_items ADD COLUMN resume_round INTEGER NOT NULL DEFAULT 0' },
  { column: 'scheduled_at', sql: 'ALTER TABLE work_items ADD COLUMN scheduled_at INTEGER' },
  { column: 'skip_reason', sql: 'ALTER TABLE work_items ADD COLUMN skip_reason TEXT' },
  { column: 'woken_at', sql: 'ALTER TABLE work_items ADD COLUMN woken_at INTEGER' },
  { column: 'purged_at', sql: 'ALTER TABLE work_items ADD COLUMN purged_at INTEGER NOT NULL DEFAULT 0' },
];

const WORK_ITEMS_INDEXES: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS idx_work_items_executor_bot_id_status ON work_items(executor_bot_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_owner_bot_id_status ON work_items(owner_bot_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_origin_conversation_id ON work_items(origin_conversation_id)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_session_conversation_id ON work_items(session_conversation_id)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_parent_work_id ON work_items(parent_work_id)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_created_at ON work_items(created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_runtime_task_id ON work_items(runtime_task_id)',
  'CREATE INDEX IF NOT EXISTS idx_work_items_schedule_id_started_at ON work_items(schedule_id, started_at DESC)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_work_items_routine_slot\n'
    + "  ON work_items(schedule_id, scheduled_at) WHERE kind = 'routine_run' AND scheduled_at IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_work_items_executor_dm_id ON work_items(executor_dm_id) WHERE kind = 'assignment'",
];

const META_DDL = `
  CREATE TABLE IF NOT EXISTS work_ledger_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    phase TEXT NOT NULL CHECK (phase IN ('backfilled', 'cleaned')),
    tasks_n INTEGER NOT NULL, subagent_n INTEGER NOT NULL,
    routine_n INTEGER NOT NULL, migrated_at INTEGER NOT NULL
  )`;

/**
 * 建账本：`work_items` + 五列 + 索引 + `work_ledger_meta`，幂等。
 */
export function createWorkItemsSchema(db: DatabaseSync): void {
  db.exec(WORK_ITEMS_DDL);
  ensureWorkItemFiveColumns(db);
  for (const statement of WORK_ITEMS_INDEXES) db.exec(statement);
  db.exec(META_DDL);
}

/**
 * 补齐 `work_items` 的扩展列（§3.1 五列 + `purged_at`），缺列才 `ALTER`。
 */
export function ensureWorkItemFiveColumns(db: DatabaseSync): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(work_items)').all() as unknown as { name: unknown }[]).map((row) =>
      String(row.name),
    ),
  );
  for (const alter of WORK_ITEM_LEDGER_COLUMN_ALTERS) {
    if (!columns.has(alter.column)) db.exec(alter.sql);
  }
}
