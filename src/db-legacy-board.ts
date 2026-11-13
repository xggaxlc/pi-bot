/**
 * 旧三表（`tasks` / `subagent_runs` / `scheduled_task_runs`）的建表与一次性迁移，从 `BotDb.migrate()` 搬出来隔离在这里。
 *
 * C1-f2 之后 `work_items` 是唯一账本：运行时代码一行都不读这三张表（读写切换见 `db.ts` 的 `upsertTask` 等）。它们只有
 * 两个用途：老实例回填之前要按最新的旧形状补齐列（回填按这个形状读），以及回填之后、步骤 7 之前留作回滚的余地。
 *
 * **谁会走到这里**：`BotDb.migrate()` 只在「库里至少还有一张旧表、且 `phase` 不是 `cleaned`」时调
 * {@link migrateLegacyBoardTables}。新装的库一张旧表都没有，所以既不建、也不迁（`work-items-boot.ts` 直接写
 * `phase=cleaned`）；步骤 7 删完之后同样不再进来。每一步都是 `PRAGMA table_info` 判过再 `ALTER`，重复跑是 no-op。
 *
 * 函数体从 `db.ts` 原样搬出（接收者从 `this.db` 换成参数 `db`），列定义与旧 `CREATE TABLE` 一字不差：回填
 * （`work-items-write.ts`）与对账（`work-items-verify.ts`）认的就是这个形状。
 */
import type { DatabaseSync } from 'node:sqlite';
import { createLogger } from './log.js';

// 日志仍记在 `db` 名下：搬家不改任何一行日志的来源。
const log = createLogger('db');

/** 步骤 7 删的就是这三张（索引随表走）。`scheduled_tasks` / `approvals` / `audit` 不在其中。 */
export const LEGACY_BOARD_TABLES = ['tasks', 'subagent_runs', 'scheduled_task_runs'] as const;

/**
 * The execution conversation of a board row, in SQL (D53/D131): the work-order session when it exists, else the
 * executor's dm — the same rule as `executionConversationId()` in `domain/types.ts`.
 *
 * It is one constant because `idx_tasks_execution_conversation` is an **expression index** built from this exact
 * text: SQLite only matches an expression index against a statement that spells the expression identically.
 */
const EXECUTION_CONVERSATION_SQL = `COALESCE(NULLIF(task_conversation_id, ''), conversation_id)`;

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/** 库里还有没有任何一张旧表。新装的库是 `false`；老库（没回填、或回填了还没做步骤 7）是 `true`。 */
export function hasLegacyBoardTables(db: DatabaseSync): boolean {
  return LEGACY_BOARD_TABLES.some((name) => tableExists(db, name));
}

/**
 * 旧三表的最终形状（不存在才建）。老库缺哪张补哪张——例如定时任务上线之前的库没有 `scheduled_task_runs`。
 *
 * 也是测试夹具造「老布局」的唯一入口：别在测试里手抄一份 DDL，那份会和回填读的形状悄悄分叉。
 * `subagent_runs` 由 {@link migrateLegacyBoardTables} 里的 v2 迁移建（它要先从 `tasks` 搬自调用的行）。
 */
export function createLegacyBoardSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      spec TEXT NOT NULL,
      priority TEXT NOT NULL,
      status TEXT NOT NULL,
      from_bot_id TEXT NOT NULL,
      from_conversation_id TEXT NOT NULL,
      to_bot_id TEXT NOT NULL,
      conversation_id TEXT,
      task_conversation_id TEXT,
      pending_change_id TEXT,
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
      failure_reason TEXT NOT NULL DEFAULT '',
      resume_round INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS tasks_to_bot ON tasks(to_bot_id);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_task_runs (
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
      notified_at INTEGER,
      -- 本次认领的槽位 = 被认领的 next_run_at（S-b / D151）。手动触发写 NULL，不进唯一索引。
      scheduled_at INTEGER,
      -- 只有 status = 'skipped' 才有值：'overlap' | 'restart-miss'。
      skip_reason TEXT,
      -- 叫醒 input 被接收的时间；只有 wake 投递或手动「让它跟进」才会写。
      woken_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS scheduled_task_runs_schedule ON scheduled_task_runs(schedule_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS scheduled_task_runs_status ON scheduled_task_runs(status);
    -- 槽位唯一索引不在这里建：旧库要到 migrateScheduledRunColumns() 里 ALTER 出 scheduled_at 之后才有这一列。
  `);
}

/**
 * 老库的一次性迁移，顺序与搬家前的 `BotDb.migrate()` 相同：先补齐旧表，再去 `team_id`、v2 协作列与自调用搬迁、
 * 轮次上限列、运行表的槽位列，最后建热路径索引（索引列里有 v2 迁移才加的列）。
 */
export function migrateLegacyBoardTables(db: DatabaseSync): void {
  createLegacyBoardSchema(db);
  dropTeamColumns(db);
  migrateCollaborationV2(db);
  migrateTurnLimitColumns(db);
  migrateScheduledRunColumns(db);
  createHotPathIndexes(db);
}

/**
 * The two continuation columns (D146), added the same way `task_conversation_id` was: `PRAGMA table_info(tasks)`
 * first, then `ALTER TABLE … ADD COLUMN` with a `NOT NULL DEFAULT`, so an old board upgrades in place while the
 * process keeps running. Both defaults are the "never hit the cap" answer, so every existing row reads as
 * not-continuable without a backfill.
 *
 * No index: the only query that reads them is the continuation claim, and it goes by primary key (`id`).
 */
function migrateTurnLimitColumns(db: DatabaseSync): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((column) => column.name),
  );
  if (!columns.has('failure_reason')) {
    db.exec("ALTER TABLE tasks ADD COLUMN failure_reason TEXT NOT NULL DEFAULT ''");
    log.info('added tasks.failure_reason');
  }
  if (!columns.has('resume_round')) {
    db.exec('ALTER TABLE tasks ADD COLUMN resume_round INTEGER NOT NULL DEFAULT 0');
    log.info('added tasks.resume_round');
  }
}

/**
 * 运行表的投递与槽位列（S-a / S-b，D151）：`scheduled_task_runs` 那一半（`scheduled_tasks` 那一半仍在 `BotDb`）。
 *
 * 三个列全可空：旧行的槽位未知（NULL），因此不进下面这个部分唯一索引。槽位唯一索引只能在这里建：旧库要先
 * `ALTER` 出 `scheduled_at` 这一列。
 */
function migrateScheduledRunColumns(db: DatabaseSync): void {
  const runColumns = new Set(
    (db.prepare('PRAGMA table_info(scheduled_task_runs)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (!runColumns.has('scheduled_at')) {
    db.exec('ALTER TABLE scheduled_task_runs ADD COLUMN scheduled_at INTEGER');
    log.info('added scheduled_task_runs.scheduled_at');
  }
  if (!runColumns.has('skip_reason')) {
    db.exec('ALTER TABLE scheduled_task_runs ADD COLUMN skip_reason TEXT');
    log.info('added scheduled_task_runs.skip_reason');
  }
  if (!runColumns.has('woken_at')) {
    db.exec('ALTER TABLE scheduled_task_runs ADD COLUMN woken_at INTEGER');
    log.info('added scheduled_task_runs.woken_at');
  }

  // 幂等键就是这一条索引：同一 <schedule_id, scheduled_at> 只能存一行。手动触发写 NULL（`WHERE` 子句排除），
  // 所以手动运行不受它管；`INSERT OR IGNORE` 撞上它时 `changes === 0`，没有异常。
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_scheduled_task_runs_slot
      ON scheduled_task_runs(schedule_id, scheduled_at) WHERE scheduled_at IS NOT NULL;
  `);
}

/**
 * Indexes for the hot-path queries (C1-a / D137). Every statement is idempotent, so this runs on each start.
 *
 * One index per statement that runs on a hot path — a dispatch (`countRunning`, `dispatchDepth`), a stop
 * (`queuedHandoffs`, `cancelOwnedWork`), a subagent report (`parentWorkOrderIsTerminal`), and the `whoIs()`
 * fallback that resolves a conversation back to its bot. Nothing speculative: a new query shape gets its index in
 * the same change as the query, named `idx_<table>_<columns>`.
 *
 * The older names (`tasks_status`, `tasks_to_bot`, `subagent_runs_parent`, …) predate that convention and are left
 * alone on purpose: renaming them would rebuild every index of the production board on the next start for no
 * behavioural gain. `tasks_to_bot` is now a prefix of `idx_tasks_to_bot_status`, so it is redundant — dropped when
 * someone is already touching the schema, not here.
 */
function createHotPathIndexes(db: DatabaseSync): void {
  db.exec(`
    -- dispatchDepth + queuedHandoffs: "the live work in this work-order session, newest first".
    -- Expression index, so the statement must use EXECUTION_CONVERSATION_SQL verbatim.
    CREATE INDEX IF NOT EXISTS idx_tasks_execution_conversation ON tasks(${EXECUTION_CONVERSATION_SQL}, status);
    -- countRunning / recentWorkDigest / settleTasksOfDeletedBot: "this executor's unfinished work".
    CREATE INDEX IF NOT EXISTS idx_tasks_to_bot_status ON tasks(to_bot_id, status);
    -- parentWorkOrderIsTerminal + the task branch of whoIs(): rows by their work-order session.
    CREATE INDEX IF NOT EXISTS idx_tasks_task_conversation ON tasks(task_conversation_id);
    -- The other half of whoIs(): a historical row executed in its executor dm.
    CREATE INDEX IF NOT EXISTS idx_tasks_conversation ON tasks(conversation_id);
    -- cancelOwnedWork: the children a work-order session dispatched.
    CREATE INDEX IF NOT EXISTS idx_tasks_from_conversation ON tasks(from_conversation_id);
    -- The board list: "newest 500" walked straight down the index instead of scanning and sorting the table.
    CREATE INDEX IF NOT EXISTS idx_tasks_created_at ON tasks(created_at DESC);

    -- countRunningSubagents / settleTasksOfDeletedBot: "this bot's unfinished private subagents".
    CREATE INDEX IF NOT EXISTS idx_subagent_runs_bot_status ON subagent_runs(bot_id, status);
    -- The subagent branch of whoIs(): a session back to its run.
    CREATE INDEX IF NOT EXISTS idx_subagent_runs_subagent_conversation ON subagent_runs(subagent_conversation_id);

    -- The cron branch of whoIs(): a sched: worker session back to its run.
    CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_worker_conversation
      ON scheduled_task_runs(worker_conversation_id);
  `);
}

/**
 * v2 collaboration schema (D131).
 *
 * A fresh database is born with `task_conversation_id` and `subagent_runs`. An older one still has the
 * half-move columns (`worker_conversation_id`, the announcement pair, the round counter). Those are copied once
 * and dropped: a work order's execution session is `task_conversation_id`, and a self-run (`from = to`) moves
 * into `subagent_runs` so it stops pretending to be a cross-bot task.
 */
function migrateCollaborationV2(db: DatabaseSync): void {
  const columnSet = (): Set<string> =>
    new Set((db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((column) => column.name));
  const before = columnSet();
  if (!before.has('task_conversation_id')) {
    db.exec('ALTER TABLE tasks ADD COLUMN task_conversation_id TEXT');
    log.info('added tasks.task_conversation_id');
  }
  if (!before.has('pending_change_id')) {
    db.exec('ALTER TABLE tasks ADD COLUMN pending_change_id TEXT');
    log.info('added tasks.pending_change_id');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS subagent_runs (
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
      cost REAL,
      continue_of TEXT,
      round INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS subagent_runs_bot ON subagent_runs(bot_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS subagent_runs_parent ON subagent_runs(parent_conversation_id);
  `);

  // The two continuation columns (D149), added the same way `tasks.task_conversation_id` was: `PRAGMA table_info`
  // first, then `ALTER TABLE … ADD COLUMN`, so an old `bot.db` upgrades in place while the process keeps running.
  // A second start is a no-op. `round` defaults to 1 and `continue_of` to NULL — exactly what every row written
  // before continuations existed means, so nothing is backfilled. No index: the only query that reads them walks
  // one run's own chain by `created_at`, already served by `idx_subagent_runs_subagent_conversation`.
  const subagentColumns = new Set(
    (db.prepare('PRAGMA table_info(subagent_runs)').all() as { name: string }[]).map((column) => column.name),
  );
  if (!subagentColumns.has('continue_of')) {
    db.exec('ALTER TABLE subagent_runs ADD COLUMN continue_of TEXT');
    log.info('added subagent_runs.continue_of');
  }
  if (!subagentColumns.has('round')) {
    db.exec('ALTER TABLE subagent_runs ADD COLUMN round INTEGER NOT NULL DEFAULT 1');
    log.info('added subagent_runs.round');
  }

  if (before.has('worker_conversation_id')) {
    // Self-runs were board rows with from = to. They are private subagents now. Copy before the column they
    // read disappears. `INSERT OR IGNORE` makes a second start a no-op if a row was already moved.
    db.exec(`
      INSERT OR IGNORE INTO subagent_runs (
        id, bot_id, parent_conversation_id, subagent_conversation_id, runtime_task_id,
        title, spec, status, progress, result, error, created_at, updated_at, completed_at, turns, cost
      )
      SELECT id, to_bot_id, from_conversation_id,
             COALESCE(NULLIF(worker_conversation_id, ''), NULLIF(conversation_id, '')),
             runtime_task_id, title, spec, status, progress, result, error,
             created_at, updated_at, completed_at, turns, cost
      FROM tasks
      WHERE from_bot_id = to_bot_id;

      DELETE FROM tasks WHERE from_bot_id = to_bot_id;

      UPDATE tasks
      SET task_conversation_id = COALESCE(
        NULLIF(task_conversation_id, ''),
        NULLIF(worker_conversation_id, ''),
        NULLIF(conversation_id, '')
      )
      WHERE task_conversation_id IS NULL OR task_conversation_id = '';
    `);
  } else if (!before.has('task_conversation_id')) {
    // Pre-P1 rows ran in the executor dm. That dm is the only execution conversation they have.
    db.exec(`
      UPDATE tasks
      SET task_conversation_id = NULLIF(conversation_id, '')
      WHERE task_conversation_id IS NULL OR task_conversation_id = '';
    `);
  }

  for (const name of [
    'announced_answer',
    'announced_status',
    'worker_message_id',
    'worker_round_submission',
    'worker_rounds',
    'worker_conversation_id',
  ]) {
    if (!columnSet().has(name)) continue;
    try {
      db.exec(`ALTER TABLE tasks DROP COLUMN ${name}`);
      log.info(`dropped tasks.${name}`);
    } catch (error) {
      log.warn(`drop tasks.${name} failed`, error);
    }
  }

  // D125 stored two change tokens as JSON. One work-order session means one token, stored bare.
  const jsonTokens = db
    .prepare(`SELECT id, pending_change_id FROM tasks WHERE pending_change_id LIKE '{%'`)
    .all() as { id: string; pending_change_id: string }[];
  const flatten = db.prepare('UPDATE tasks SET pending_change_id = ? WHERE id = ?');
  for (const row of jsonTokens) {
    let token: string | null = null;
    try {
      const parsed = JSON.parse(row.pending_change_id) as Record<string, unknown>;
      if (typeof parsed.bot === 'string') token = parsed.bot;
      else if (typeof parsed.worker === 'string') token = parsed.worker;
    } catch {
      token = null;
    }
    flatten.run(token, row.id);
  }
}

/**
 * `team` is gone (DECISIONS D22/D23): the columns have no meaning, so they are dropped rather than left
 * empty. Old rows keep everything else. Idempotent: nothing happens once the column is gone.
 */
function dropTeamColumns(db: DatabaseSync): void {
  for (const table of ['tasks', 'approvals']) {
    try {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!columns.some((column) => column.name === 'team_id')) continue;
      db.exec(`ALTER TABLE ${table} DROP COLUMN team_id`);
      log.info(`dropped ${table}.team_id`);
    } catch (error) {
      // SQLite < 3.35 or a column referenced by an index: keep the column and start anyway.
      log.warn('drop team_id failed', error);
    }
  }
}
