import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { PATHS } from './config.js';
import { createLogger } from './log.js';
import { describeSchedule } from './domain/cron.js';
import type { Decision } from './domain/security.js';
import type { TaskStatus, BoardTask, ScheduleKind, ScheduledDelivery, ScheduledRunStatus, ScheduledTask, ScheduledTaskRun, SubagentRun, WorkDecision, WorkDecisionAnswer } from './domain/types.js';
import { openDb, type OpenDbOptions } from './util/db.js';
import { renderPrompt } from './prompts/render.js';

const log = createLogger('db');

/**
 * Retention (D43). `audit` is an append-only log and answered approvals are history: both grow forever, and
 * neither is the source of anything. Pending approvals are *never* trimmed here (they expire at start instead).
 */
export const AUDIT_ROWS = 2000;
export const TERMINAL_APPROVALS = 500;
/**
 * How many terminal runs **per pool** one scheduled task keeps (`pruneScheduledTaskRuns`): real runs
 * (`completed` / `failed` / `timeout` / `cancelled`) and `skipped` slots each get their own window (G-46 / D157).
 */
export const SCHEDULE_RUNS_PER_TASK = 50;

/** Default page size of the board lists (`listTasks` / `listSubagents`) when the caller passes no `limit`. */
export const BOARD_PAGE = 200;

/**
 * `PRAGMA user_version` this build writes into `bot.db` after `migrate()`.
 *
 * Bumped by hand whenever `migrate()` has to add something to an existing file. It is what `/health`'s
 * `migrations.version` reports (G-6): a schema *older* than the code is the one state worth alerting on, and it
 * is invisible in the tables themselves (they exist either way).
 */
export const BOT_DB_SCHEMA_VERSION = 1;

/**
 * `busy_timeout` of the connection `/health` probes with (G-34), in ms.
 *
 * Small on purpose: the app's own connections wait up to `BUSY_TIMEOUT_MS` (5000 ms) for a write lock, which is
 * right for real writes and wrong for a health check — one outside writer used to make `/health` answer in 5028 ms.
 * 250 ms still rides out a short in-process transaction and keeps a *held* lock well inside the 1500 ms budget
 * `pi-bot update` gives one health attempt.
 */
export const HEALTH_PROBE_BUSY_TIMEOUT_MS = 250;

/**
 * Upper bound for one `/health` database probe (G-34), in ms.
 *
 * `node:sqlite` is synchronous, so "bounding" the probe means never entering an operation that could wait long:
 * the write-lock step is given whatever is left of this budget as its `busy_timeout` (`0` if the reads already
 * ate it), and a probe that still ends up slower is reported as `busy` instead of as healthy.
 */
export const HEALTH_PROBE_BUDGET_MS = 300;

/** One SQL value bound into a prepared statement. Values are never interpolated into SQL. */
type SqlValue = string | number;

/** One statement plus the parameters to bind to it. */
export interface SqlQuery {
  sql: string;
  params: SqlValue[];
}

/**
 * The execution conversation of a board row, in SQL (D53/D131): the work-order session when it exists, else the
 * executor's dm — the same rule as `executionConversationId()` in `domain/types.ts`.
 *
 * It is one constant because `idx_tasks_execution_conversation` is an **expression index** built from this exact
 * text: SQLite only matches an expression index against a statement that spells the expression identically, so a
 * hand-written copy that differs by a space would silently fall back to a table scan.
 */
const EXECUTION_CONVERSATION_SQL = `COALESCE(NULLIF(task_conversation_id, ''), conversation_id)`;

/**
 * What a board query asks for. Every field is optional and every one is pushed down to `WHERE` (D136) — the board
 * used to be read whole and filtered in JS, which cost a full scan plus an object per row on paths that run on
 * every dispatch, stop and subagent report.
 */
export interface TaskQuery {
  /** Rows where this bot is either side: `to_bot_id = ? OR from_bot_id = ?`. */
  botId?: string;
  /** Rows this bot dispatched. */
  fromBotId?: string;
  status?: TaskStatus | TaskStatus[];
  /** The conversation that dispatched the task (`from_conversation_id`). */
  fromConversationId?: string;
  /**
   * Rows that **run** in this conversation — `executionConversationId()` semantics: the work-order session once it
   * exists, else the executor dm (a historical row, or one that has not started).
   */
  executionConversationId?: string;
  /** The work-order session column alone (`task_conversation_id`), whatever the row's status. */
  taskConversationId?: string;
  /** Inclusive lower bound on `created_at` (epoch ms). */
  since?: number;
  /** Inclusive upper bound on `created_at` (epoch ms). */
  until?: number;
  /** Defaults to {@link BOARD_PAGE}. */
  limit?: number;
}

/** Same idea as {@link TaskQuery}, for private subagent runs. */
export interface SubagentQuery {
  botId?: string;
  /** The conversation that called `spawn_subagent` — a dm or a work-order session. */
  parentConversationId?: string;
  /** The subagent's own session. */
  subagentConversationId?: string;
  status?: TaskStatus | TaskStatus[];
  /** Inclusive lower bound on `created_at` (epoch ms). */
  since?: number;
  /** Inclusive upper bound on `created_at` (epoch ms). */
  until?: number;
  /** Defaults to {@link BOARD_PAGE}. */
  limit?: number;
}

/**
 * A `LIMIT` value is part of the statement text, not a parameter, so it is validated to a non-negative integer here
 * and nowhere else. `Number.isFinite` also rejects the `NaN` a `Number('')` would produce.
 */
function pageSize(limit: number | undefined, fallback: number = BOARD_PAGE): number {
  const value = limit ?? fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

/** `status = ?` for one value, `status IN (?, ?)` for several — one bound parameter per value. */
function statusClause(column: string, status: TaskStatus | TaskStatus[], params: SqlValue[]): string {
  const statuses = Array.isArray(status) ? status : [status];
  // An empty list means "no status matches" (the JS filter this replaced returned nothing for an empty set);
  // `IN ()` is a syntax error, so say it as a constant predicate instead.
  if (statuses.length === 0) return '1 = 0';
  for (const value of statuses) params.push(value);
  return statuses.length === 1 ? `${column} = ?` : `${column} IN (${statuses.map(() => '?').join(', ')})`;
}

/**
 * The statement `listTasks()` runs.
 *
 * Exported so a test can `EXPLAIN QUERY PLAN` the **same** text the server sends: asserting an index against a
 * re-typed copy of the query would prove nothing.
 */
export function taskQuerySql(filter: TaskQuery = {}): SqlQuery {
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (filter.botId) {
    where.push('(to_bot_id = ? OR from_bot_id = ?)');
    params.push(filter.botId, filter.botId);
  }
  if (filter.fromBotId) {
    where.push('from_bot_id = ?');
    params.push(filter.fromBotId);
  }
  if (filter.fromConversationId) {
    where.push('from_conversation_id = ?');
    params.push(filter.fromConversationId);
  }
  if (filter.executionConversationId) {
    where.push(`${EXECUTION_CONVERSATION_SQL} = ?`);
    params.push(filter.executionConversationId);
  }
  if (filter.taskConversationId) {
    where.push('task_conversation_id = ?');
    params.push(filter.taskConversationId);
  }
  if (filter.status) where.push(statusClause('status', filter.status, params));
  if (filter.since !== undefined) {
    where.push('created_at >= ?');
    params.push(filter.since);
  }
  if (filter.until !== undefined) {
    where.push('created_at <= ?');
    params.push(filter.until);
  }
  const predicate = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
  return { sql: `SELECT * FROM tasks${predicate} ORDER BY created_at DESC LIMIT ${pageSize(filter.limit)}`, params };
}

/** The statement `listSubagents()` runs — exported for the same reason as {@link taskQuerySql}. */
export function subagentQuerySql(filter: SubagentQuery = {}): SqlQuery {
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (filter.botId) {
    where.push('bot_id = ?');
    params.push(filter.botId);
  }
  if (filter.parentConversationId) {
    where.push('parent_conversation_id = ?');
    params.push(filter.parentConversationId);
  }
  if (filter.subagentConversationId) {
    where.push('subagent_conversation_id = ?');
    params.push(filter.subagentConversationId);
  }
  if (filter.status) where.push(statusClause('status', filter.status, params));
  if (filter.since !== undefined) {
    where.push('created_at >= ?');
    params.push(filter.since);
  }
  if (filter.until !== undefined) {
    where.push('created_at <= ?');
    params.push(filter.until);
  }
  const predicate = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
  return { sql: `SELECT * FROM subagent_runs${predicate} ORDER BY created_at DESC LIMIT ${pageSize(filter.limit)}`, params };
}

/**
 * `taskByConversation()` — the `whoIs()` fallback for a conversation the thread index does not know. Exported so a
 * test can `EXPLAIN QUERY PLAN` the statement the server really runs (D136).
 */
export const TASK_BY_CONVERSATION_SQL =
  'SELECT * FROM tasks WHERE conversation_id = ? OR task_conversation_id = ? ORDER BY created_at DESC LIMIT 1';

/** `subagentByConversation()` — the second half of the `whoIs()` fallback. */
export const SUBAGENT_BY_CONVERSATION_SQL =
  'SELECT * FROM subagent_runs WHERE subagent_conversation_id = ? ORDER BY created_at DESC LIMIT 1';

/** `scheduledRunByWorkerConversation()` — the cron half of the `whoIs()` fallback. */
export const SCHEDULED_RUN_BY_WORKER_SQL =
  'SELECT * FROM scheduled_task_runs WHERE worker_conversation_id = ? ORDER BY started_at DESC, id DESC LIMIT 1';

/**
 * One board row that says `running` but might have no worker behind it any more (G-31).
 *
 * `at` is the row's own last write: `tasks.updated_at` / `subagent_runs.updated_at`, and `scheduled_task_runs.started_at`
 * for a scheduled run (that table has no `updated_at`).
 */
export interface StaleRunningCandidate {
  kind: 'task' | 'subagent' | 'schedule';
  id: string;
  title: string;
  botId: string;
  runtimeTaskId: string | null;
  at: number;
}

/**
 * How many candidate rows one scan reads.
 *
 * A cap, not a page: the panel lists the oldest few and says how many more there are. 50 stuck rows is already a
 * broken install; scanning thousands would turn a diagnostic into a load source.
 */
export const STALE_RUNNING_LIST_LIMIT = 50;

/**
 * Our own tables, kept out of `runtime.db` because pi-durable requires one exclusive owner of its
 * storage and because the recall index must be rebuildable on its own.
 */
export class BotDb {
  readonly db: DatabaseSync;
  /** The path the store was opened on; `/health` probes a second connection to it (G-34). */
  private readonly file: string;

  constructor(file: string = PATHS.botDb, options: OpenDbOptions = {}) {
    this.file = file;
    this.db = openDb(file, options);
    this.migrate();
  }

  close(): void {
    try {
      this.db.close();
    } catch (error) {
      log.warn('close failed', error);
    }
  }

  private migrate(): void {
    this.db.exec(`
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

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        task_id TEXT,
        tool TEXT NOT NULL,
        capability TEXT NOT NULL,
        args TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by TEXT
      );
      CREATE INDEX IF NOT EXISTS approvals_status ON approvals(status);

      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        bot_id TEXT NOT NULL,
        conversation_id TEXT,
        task_id TEXT,
        tool TEXT NOT NULL,
        capability TEXT NOT NULL,
        decision TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts);

      -- 技能保存审计（K-d / D159）：只记动作与摘要，不存正文。旧代码不读这张表，回滚时留着即可。
      CREATE TABLE IF NOT EXISTS skill_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        bot_id TEXT NOT NULL,
        name TEXT NOT NULL,
        op TEXT NOT NULL,
        overwrite INTEGER NOT NULL DEFAULT 0,
        conversation_id TEXT,
        summary TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS skill_events_bot ON skill_events(bot_id, ts);

      CREATE TABLE IF NOT EXISTS scheduled_tasks (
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
        -- 结果投递方式（S-a / D151）：'card' | 'wake'。默认 wake：列新增之前的旧行全都读成 wake。
        deliver TEXT NOT NULL DEFAULT 'wake',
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
      CREATE INDEX IF NOT EXISTS scheduled_tasks_bot ON scheduled_tasks(bot_id);
      CREATE INDEX IF NOT EXISTS scheduled_tasks_due ON scheduled_tasks(enabled, next_run_at);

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
      -- 槽位唯一索引不在这里建：旧库要到 migrateScheduledDelivery() 里 ALTER 出 scheduled_at 之后才有这一列。

      -- 决定卡（C1-d / D148）：report_to_user 的 kind: 'decision' 写成功时插一行。
      -- 主键是 entry id（不带前缀）；幂等键 decision:<progressId> 只用在提问会话的 requestId 上。
      CREATE TABLE IF NOT EXISTS work_decisions (
        progress_id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL,
        parent_conversation_id TEXT NOT NULL,
        asker_conversation_id TEXT NOT NULL,
        closed_reason TEXT NOT NULL DEFAULT '',
        answer_option_id TEXT NOT NULL DEFAULT '',
        answer_text TEXT NOT NULL DEFAULT '',
        answered_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_work_decisions_work ON work_decisions(work_id);

      -- 进展限频（C1-d）：一个桶 = <目标会话 id>:<工作键>，只记真正写出的 progress / plan_change。
      CREATE TABLE IF NOT EXISTS work_progress_rate (bucket TEXT PRIMARY KEY, last_at INTEGER NOT NULL);

    `);

    this.dropTeamColumns();
    this.migrateCollaborationV2();
    this.migrateTurnLimitColumns();
    this.migrateScheduledDelivery();
    // Last: these index columns include one that `migrateCollaborationV2()` adds to old databases.
    this.createHotPathIndexes();
    // Stamped after every step above has run, so `/health` can tell an old file from an up-to-date one.
    this.db.exec(`PRAGMA user_version = ${BOT_DB_SCHEMA_VERSION}`);
  }

  /**
   * A cheap "is this database usable *and* writable" answer for `/health` (G-6, D152).
   *
   * **It uses a connection of its own with its own tiny `busy_timeout`** (G-34). It used to borrow the app's
   * connection, whose `busy_timeout` is 5000 ms: one outside writer holding `bot.db` then made `/health` wait the
   * whole five seconds (measured 5028 ms) and — `node:sqlite` being synchronous — froze the event loop for that
   * long, well past the 1500 ms one-attempt budget `pi-bot update` allows before it starts calling the process
   * unhealthy. The probe connection now waits at most `HEALTH_PROBE_BUSY_TIMEOUT_MS` (250 ms) for the write lock
   * and the whole probe is kept inside `HEALTH_PROBE_BUDGET_MS` (300 ms); a held lock comes back as `busy` at once.
   *
   * Reads one row (`SELECT 1`) and then takes the write lock in a transaction it immediately rolls back. That
   * proves the file and its WAL are writable without changing a byte of data and without scanning any table —
   * the two things `/health` must never do. It cannot detect a disk that is exactly full at the next page write;
   * `SQLITE_BUSY` is reported as `busy` (someone else is mid-write, not a fault) and everything else as `ok: false`.
   *
   * Never throws and never returns SQLite's message: a raw message can carry the database path, and `/health` is
   * not authenticated. `issue` is a category (`missing` / `readonly` / `busy` / `io` / `closed` / `unknown`).
   */
  probeHealth(): { ok: boolean; writable: boolean; ms: number; issue?: string; schemaVersion: number } {
    const started = performance.now();
    const elapsed = () => Math.round((performance.now() - started) * 10) / 10;
    // A closed store connection means *this process* cannot serve, whatever the file looks like. Report it
    // without opening anything: an outside connection would happily answer `ok` for a dead app.
    if (!this.db.isOpen) {
      return { ok: false, writable: false, ms: elapsed(), issue: 'closed', schemaVersion: 0 };
    }
    // `new DatabaseSync()` creates a missing file, and creating `bot.db` from a health check would be a lie the
    // rest of the platform believes. `file:` URIs cannot be stat'ed; they are never what a live server uses.
    if (!this.file.startsWith('file:') && !fs.existsSync(this.file)) {
      log.warn('bot.db 健康检查失败（missing）：文件不存在');
      return { ok: false, writable: false, ms: elapsed(), issue: 'missing', schemaVersion: 0 };
    }
    let probe: DatabaseSync | null = null;
    let schemaVersion = 0;
    try {
      // Read-write on purpose: `BEGIN IMMEDIATE` is what proves the WAL is writable, and a read-only connection
      // would refuse it with "attempt to write a readonly database" — a `readonly` verdict for a healthy file.
      probe = new DatabaseSync(this.file);
      probe.exec(`PRAGMA busy_timeout = ${HEALTH_PROBE_BUSY_TIMEOUT_MS}`);
      const row = probe.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
      schemaVersion = Number(row?.user_version ?? 0);
      probe.prepare('SELECT 1 AS ok').get();
      // Whatever is left of the budget is what the write lock may cost. Never the app's five seconds.
      const remaining = Math.max(0, Math.floor(HEALTH_PROBE_BUDGET_MS - (performance.now() - started)));
      probe.exec(`PRAGMA busy_timeout = ${Math.min(HEALTH_PROBE_BUSY_TIMEOUT_MS, remaining)}`);
      probe.exec('BEGIN IMMEDIATE');
      try {
        probe.exec('ROLLBACK');
      } catch {
        /* nothing was written; a failed rollback has nothing to undo */
      }
      if (elapsed() > HEALTH_PROBE_BUDGET_MS) {
        // It got through, but past the budget: `/health` is asked for an answer, not for a stall.
        log.warn(`bot.db 健康检查超出预算（${elapsed()}ms > ${HEALTH_PROBE_BUDGET_MS}ms）`);
        return { ok: false, writable: false, ms: elapsed(), issue: 'busy', schemaVersion };
      }
      return { ok: true, writable: true, ms: elapsed(), schemaVersion };
    } catch (error) {
      try {
        probe?.exec('ROLLBACK');
      } catch {
        /* no transaction was open */
      }
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      const issue = /SQLITE_BUSY|database is locked|database table is locked/i.test(message)
        ? 'busy'
        : /readonly|read-only/i.test(message)
          ? 'readonly'
          : /SQLITE_IOERR|disk I\/O|database or disk is full|ENOSPC/i.test(message)
            ? 'io'
            : /unable to open|no such table|NOENT|not a database/i.test(message)
              ? 'missing'
              : 'unknown';
      log.warn(`bot.db 健康检查失败（${issue}）：${message}`);
      return { ok: false, writable: false, ms: elapsed(), issue, schemaVersion };
    } finally {
      try {
        probe?.close();
      } catch (error) {
        log.warn('健康检查连接关闭失败', error);
      }
    }
  }

  /**
   * How much work is in flight right now, by kind — for `/health` (G-6).
   *
   * Three `COUNT(*)`s over indexed status columns and nothing else: no rows are fetched and no bot is walked, so
   * a board with 100k finished rows costs the same as an empty one.
   */
  countInFlightWork(): { tasks: number; subagents: number; schedules: number; total: number } {
    const row = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM tasks WHERE status IN ('queued','running')) AS tasks,
           (SELECT COUNT(*) FROM subagent_runs WHERE status IN ('queued','running')) AS subagents,
           (SELECT COUNT(*) FROM scheduled_tasks WHERE running_run_id IS NOT NULL) AS schedules`,
      )
      .get() as { tasks?: number; subagents?: number; schedules?: number } | undefined;
    const tasks = Number(row?.tasks ?? 0);
    const subagents = Number(row?.subagents ?? 0);
    const schedules = Number(row?.schedules ?? 0);
    return { tasks, subagents, schedules, total: tasks + subagents + schedules };
  }

  /**
   * 看板上写着 `running`、但可能已经没人推进的行（G-31）。
   *
   * 只查三张源表（`bot.db`），**不碰 `runtime.db`**："还有没有 worker" 的判据在 harness 那边（`inspect()`），
   * 由调用方把两边拼起来（`src/runtime/stale-work.ts`）。这条查询的作用只是把候选缩到「看着还在跑」的行，
   * 三张表的 `status` 列都有索引；它每轮扫描（默认 60s）跑一次，不是请求热路径。
   *
   * `cutoff` 是「足够旧」的下界：新鲜的行可能是正在交接（先写看板、再建运行时任务），也可能只是刚写；
   * 阈值与理由见 `STALE_RUNNING_MIN_AGE_MS`。定时运行没有 `updated_at`，用 `started_at`。
   *
   * 最多带回 `limit` 行（默认 `STALE_RUNNING_LIST_LIMIT`）：面板不需要一次列出上百条，`total` 由分类器
   * 统计（候选被截断时报告 `truncated`）。
   */
  listStaleRunningCandidates(cutoff: number, limit: number = STALE_RUNNING_LIST_LIMIT): StaleRunningCandidate[] {
    const rows = this.db
      .prepare(
        `SELECT 'task' AS kind, id, title, to_bot_id AS botId, runtime_task_id AS runtimeTaskId, updated_at AS at
           FROM tasks WHERE status = 'running' AND updated_at <= ?
         UNION ALL
         SELECT 'subagent', id, title, bot_id, runtime_task_id, updated_at
           FROM subagent_runs WHERE status = 'running' AND updated_at <= ?
         UNION ALL
         SELECT 'schedule', r.id, COALESCE(t.title, ''), r.bot_id, r.runtime_task_id, r.started_at
           FROM scheduled_task_runs r LEFT JOIN scheduled_tasks t ON t.id = r.schedule_id
          WHERE r.status = 'running' AND r.started_at <= ?
         ORDER BY at ASC
         LIMIT ?`,
      )
      .all(cutoff, cutoff, cutoff, limit) as unknown as StaleRunningCandidate[];
    return rows.map((row) => ({
      kind: row.kind,
      id: String(row.id),
      title: String(row.title ?? ''),
      botId: String(row.botId ?? ''),
      runtimeTaskId: row.runtimeTaskId == null ? null : String(row.runtimeTaskId),
      at: Number(row.at),
    }));
  }

  /**
   * The two continuation columns (D146), added the same way `task_conversation_id` was: `PRAGMA table_info(tasks)`
   * first, then `ALTER TABLE … ADD COLUMN` with a `NOT NULL DEFAULT`, so an old board upgrades in place while the
   * process keeps running. Both defaults are the "never hit the cap" answer, so every existing row reads as
   * not-continuable without a backfill.
   *
   * No index: the only query that reads them is the continuation claim, and it goes by primary key (`id`).
   */
  private migrateTurnLimitColumns(): void {
    const columns = new Set(
      (this.db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((column) => column.name),
    );
    if (!columns.has('failure_reason')) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN failure_reason TEXT NOT NULL DEFAULT ''");
      log.info('added tasks.failure_reason');
    }
    if (!columns.has('resume_round')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN resume_round INTEGER NOT NULL DEFAULT 0');
      log.info('added tasks.resume_round');
    }
  }

  /**
   * 定时任务的结果投递与槽位列（S-a / S-b，D151）。
   *
   * 和 `migrateTurnLimitColumns()` 一样：先 `PRAGMA table_info`，缺列才 `ALTER TABLE … ADD COLUMN`，所以旧
   * `bot.db` 在进程不停的情况下原地升级；新库的 `CREATE TABLE` 已经带着同名列，跑一遍是 no-op。两处定义必须一致。
   *
   * - `scheduled_tasks.deliver` 默认 `'wake'`：列不存在时写下的每一行都是旧行为（先卡片、再叫醒），所以旧计划
   *   升级后语义不变，不需要回填；`create()` 显式写 `'card'`。
   * - `scheduled_task_runs` 的三个列全可空：旧行的槽位未知（NULL），因此不进下面这个部分唯一索引。
   *
   * 槽位唯一索引只能在这里建：`CREATE TABLE` 那段大 `exec` 在旧库上跑的时候 `scheduled_at` 这一列还不存在。
   */
  private migrateScheduledDelivery(): void {
    const taskColumns = new Set(
      (this.db.prepare('PRAGMA table_info(scheduled_tasks)').all() as { name: string }[]).map((column) => column.name),
    );
    if (!taskColumns.has('deliver')) {
      this.db.exec("ALTER TABLE scheduled_tasks ADD COLUMN deliver TEXT NOT NULL DEFAULT 'wake'");
      log.info("added scheduled_tasks.deliver (default 'wake')");
    }

    const runColumns = new Set(
      (this.db.prepare('PRAGMA table_info(scheduled_task_runs)').all() as { name: string }[]).map(
        (column) => column.name,
      ),
    );
    if (!runColumns.has('scheduled_at')) {
      this.db.exec('ALTER TABLE scheduled_task_runs ADD COLUMN scheduled_at INTEGER');
      log.info('added scheduled_task_runs.scheduled_at');
    }
    if (!runColumns.has('skip_reason')) {
      this.db.exec('ALTER TABLE scheduled_task_runs ADD COLUMN skip_reason TEXT');
      log.info('added scheduled_task_runs.skip_reason');
    }
    if (!runColumns.has('woken_at')) {
      this.db.exec('ALTER TABLE scheduled_task_runs ADD COLUMN woken_at INTEGER');
      log.info('added scheduled_task_runs.woken_at');
    }

    // 幂等键就是这一条索引：同一 <schedule_id, scheduled_at> 只能存一行。手动触发写 NULL（`WHERE` 子句排除），
    // 所以手动运行不受它管；`INSERT OR IGNORE` 撞上它时 `changes === 0`，没有异常。
    this.db.exec(`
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
  private createHotPathIndexes(): void {
    this.db.exec(`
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
  private migrateCollaborationV2(): void {
    const columnSet = (): Set<string> =>
      new Set((this.db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((column) => column.name));
    const before = columnSet();
    if (!before.has('task_conversation_id')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN task_conversation_id TEXT');
      log.info('added tasks.task_conversation_id');
    }
    if (!before.has('pending_change_id')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN pending_change_id TEXT');
      log.info('added tasks.pending_change_id');
    }

    this.db.exec(`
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
      (this.db.prepare('PRAGMA table_info(subagent_runs)').all() as { name: string }[]).map((column) => column.name),
    );
    if (!subagentColumns.has('continue_of')) {
      this.db.exec('ALTER TABLE subagent_runs ADD COLUMN continue_of TEXT');
      log.info('added subagent_runs.continue_of');
    }
    if (!subagentColumns.has('round')) {
      this.db.exec('ALTER TABLE subagent_runs ADD COLUMN round INTEGER NOT NULL DEFAULT 1');
      log.info('added subagent_runs.round');
    }

    if (before.has('worker_conversation_id')) {
      // Self-runs were board rows with from = to. They are private subagents now. Copy before the column they
      // read disappears. `INSERT OR IGNORE` makes a second start a no-op if a row was already moved.
      this.db.exec(`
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
      this.db.exec(`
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
        this.db.exec(`ALTER TABLE tasks DROP COLUMN ${name}`);
        log.info(`dropped tasks.${name}`);
      } catch (error) {
        log.warn(`drop tasks.${name} failed`, error);
      }
    }

    // D125 stored two change tokens as JSON. One work-order session means one token, stored bare.
    const jsonTokens = this.db
      .prepare(`SELECT id, pending_change_id FROM tasks WHERE pending_change_id LIKE '{%'`)
      .all() as { id: string; pending_change_id: string }[];
    const flatten = this.db.prepare('UPDATE tasks SET pending_change_id = ? WHERE id = ?');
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
  private dropTeamColumns(): void {
    for (const table of ['tasks', 'approvals']) {
      try {
        const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
        if (!columns.some((column) => column.name === 'team_id')) continue;
        this.db.exec(`ALTER TABLE ${table} DROP COLUMN team_id`);
        log.info(`dropped ${table}.team_id`);
      } catch (error) {
        // SQLite < 3.35 or a column referenced by an index: keep the column and start anyway.
        log.warn('drop team_id failed', error);
      }
    }
  }

  // ------------------------------------------------------------------ tasks
  upsertTask(task: BoardTask): BoardTask {
    this.db
      .prepare(
        `INSERT INTO tasks (id, title, spec, priority, status, from_bot_id, from_conversation_id, to_bot_id,
           conversation_id, task_conversation_id,
           runtime_task_id, depth, progress, result, error, created_at, updated_at, completed_at, turns, cost,
           failure_reason, resume_round)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, spec=excluded.spec, priority=excluded.priority,
           status=excluded.status, conversation_id=excluded.conversation_id,
           task_conversation_id=excluded.task_conversation_id,
           runtime_task_id=excluded.runtime_task_id, depth=excluded.depth, progress=excluded.progress,
           result=excluded.result, error=excluded.error, updated_at=excluded.updated_at,
           completed_at=excluded.completed_at, turns=excluded.turns, cost=excluded.cost,
           failure_reason=excluded.failure_reason, resume_round=excluded.resume_round`,
      )
      .run(
        task.id,
        task.title,
        task.spec,
        task.priority,
        task.status,
        task.fromBotId,
        task.fromConversationId,
        task.toBotId,
        task.conversationId,
        task.taskConversationId ?? null,
        task.runtimeTaskId,
        task.depth,
        task.progress,
        task.result,
        task.error,
        task.createdAt,
        task.updatedAt,
        task.completedAt,
        task.turns ?? null,
        task.cost ?? null,
        task.failureReason ?? '',
        task.resumeRound ?? 0,
      );
    return task;
  }

  /**
   * Claim one continuation of a task that stopped at its tool-round cap (D146), atomically.
   *
   * This single synchronous `UPDATE` **is** the idempotency guard: the `WHERE` only matches a row still `failed` for
   * `turn_limit`, so the second click of a double-clicked button changes 0 rows and the caller answers "already"
   * instead of starting a second round. `RETURNING` hands back the new `resume_round` without a second read, and that
   * round is what keys the round's `task-continue:` / `report:` request ids.
   *
   * `runtime_task_id` is cleared here on purpose: the harness task that stopped is terminal, and the resume task's id
   * is written once `createTask` returns.
   */
  claimTaskContinue(taskId: string): { claimed: boolean; round: number } {
    const row = this.db
      .prepare(
        `UPDATE tasks
            SET status = 'running',
                resume_round = resume_round + 1,
                completed_at = NULL,
                progress = '继续中（第 ' || (resume_round + 1) || ' 轮）',
                runtime_task_id = NULL,
                updated_at = ?
          WHERE id = ? AND status = 'failed' AND failure_reason = 'turn_limit'
      RETURNING resume_round`,
      )
      .get(Date.now(), taskId) as { resume_round?: number } | undefined;
    if (!row) return { claimed: false, round: 0 };
    return { claimed: true, round: Number(row.resume_round ?? 0) };
  }

  /**
   * The token of the direction change still waiting in the work-order session (D55).
   *
   * It is **not** part of `BoardTask` on purpose: the row is serialized to the UI and read by tools, and this token
   * must never reach either. One session, one token.
   */
  pendingChange(taskId: string): string | undefined {
    const row = this.db.prepare('SELECT pending_change_id FROM tasks WHERE id = ?').get(taskId) as
      | { pending_change_id: string | null }
      | undefined;
    const token = row?.pending_change_id;
    return token === null || token === undefined || token === '' ? undefined : String(token);
  }

  setPendingChange(taskId: string, token: string | null): void {
    this.db.prepare('UPDATE tasks SET pending_change_id = ? WHERE id = ?').run(token, taskId);
  }

  getTask(id: string): BoardTask | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? toTask(row) : undefined;
  }

  /** Board rows whose harness task id is `runtimeTaskId`. No migration: the column already exists. */
  tasksByRuntimeId(runtimeTaskId: string): BoardTask[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE runtime_task_id = ? ORDER BY created_at DESC')
      .all(runtimeTaskId) as Record<string, unknown>[];
    return rows.map(toTask);
  }

  /**
   * Board rows, newest first. Every filter is pushed down to `WHERE … ORDER BY created_at DESC LIMIT n` (D136).
   *
   * Callers that pass nothing get exactly what the old "read the whole table, filter in JS" version returned: same
   * ordering, same default page size, so this is invisible outside `bot.db`.
   */
  listTasks(filter: TaskQuery = {}): BoardTask[] {
    const { sql, params } = taskQuerySql(filter);
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map(toTask);
  }

  /**
   * The newest board row that ran in `conversationId` — its work-order session, else its executor dm (D53/D131).
   * One indexed lookup for the `whoIs()` fallback, which used to read a page of the board and scan it in JS.
   */
  taskByConversation(conversationId: string): BoardTask | undefined {
    const row = this.db.prepare(TASK_BY_CONVERSATION_SQL).get(conversationId, conversationId) as
      | Record<string, unknown>
      | undefined;
    return row ? toTask(row) : undefined;
  }

  countRunning(botId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM tasks WHERE to_bot_id = ? AND status IN ('queued','running')")
      .get(botId) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * The last few work orders this bot executed, as a prompt digest (D131). One line each, conclusion clipped,
   * so a dm can answer "what did you just do" without dragging the work-order session into its context.
   */
  recentWorkDigest(botId: string, limit = 5): string {
    const rows = this.db
      .prepare(
        `SELECT id, title, status, result FROM tasks
         WHERE to_bot_id = ? AND status NOT IN ('queued', 'running')
         ORDER BY COALESCE(completed_at, updated_at) DESC
         LIMIT ?`,
      )
      .all(botId, limit) as { id: string; title: string; status: string; result: string }[];
    if (rows.length === 0) return '';
    const lines = rows.map((row) => {
      const summary = String(row.result ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
      return `- #${row.id} | ${row.title} | ${row.status} | ${summary || '（无文本结论）'}`;
    });
    return [
      renderPrompt('kernel/recent-work'),
      ...lines,
    ].join('\n');
  }

  // ------------------------------------------------------------ subagents
  upsertSubagent(run: SubagentRun): SubagentRun {
    // `continue_of` / `round` are written on INSERT only: an update carries the same row forward, and rewriting the
    // chain from a spread would let a stale copy re-point it (D149).
    this.db
      .prepare(
        `INSERT INTO subagent_runs (
           id, bot_id, parent_conversation_id, subagent_conversation_id, runtime_task_id,
           title, spec, status, progress, result, error, created_at, updated_at, completed_at, turns, cost,
           continue_of, round
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           subagent_conversation_id=excluded.subagent_conversation_id,
           runtime_task_id=excluded.runtime_task_id,
           status=excluded.status, progress=excluded.progress, result=excluded.result, error=excluded.error,
           updated_at=excluded.updated_at, completed_at=excluded.completed_at, turns=excluded.turns, cost=excluded.cost`,
      )
      .run(
        run.id,
        run.botId,
        run.parentConversationId,
        run.subagentConversationId,
        run.runtimeTaskId,
        run.title,
        run.spec,
        run.status,
        run.progress,
        run.result,
        run.error,
        run.createdAt,
        run.updatedAt,
        run.completedAt,
        run.turns ?? null,
        run.cost ?? null,
        // A row built before D149 (a test double, a fixture) has neither field: `continue_of` NULL and `round` 1 is
        // exactly what those rows mean, so a partial object never has to be filled in by the caller.
        run.continueOf ?? null,
        run.round ?? 1,
      );
    return run;
  }

  getSubagent(id: string): SubagentRun | undefined {
    const row = this.db.prepare('SELECT * FROM subagent_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? toSubagent(row) : undefined;
  }

  /** Private subagent runs, newest first. Filters pushed down to SQL for the same reason as `listTasks` (D136). */
  listSubagents(filter: SubagentQuery = {}): SubagentRun[] {
    const { sql, params } = subagentQuerySql(filter);
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map(toSubagent);
  }

  /** The newest private subagent whose own session is `conversationId` (the `whoIs()` fallback). */
  subagentByConversation(conversationId: string): SubagentRun | undefined {
    const row = this.db.prepare(SUBAGENT_BY_CONVERSATION_SQL).get(conversationId) as
      | Record<string, unknown>
      | undefined;
    return row ? toSubagent(row) : undefined;
  }

  /**
   * The round that continues `id` (`continue_of = ?`), newest first (D149).
   *
   * One hop is enough: a row is written with its predecessor at creation, so following `continue_of` walks the chain
   * and the newest child of a row is the tip. No index: a run has a handful of rounds at most, and the answer is one
   * primary-key-bounded scan of a small table.
   */
  subagentContinuedBy(id: string): SubagentRun | undefined {
    const row = this.db
      .prepare('SELECT * FROM subagent_runs WHERE continue_of = ? ORDER BY created_at DESC LIMIT 1')
      .get(id) as Record<string, unknown> | undefined;
    return row ? toSubagent(row) : undefined;
  }

  countRunningSubagents(botId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM subagent_runs WHERE bot_id = ? AND status IN ('queued','running')")
      .get(botId) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * Every conversation a board row, a private subagent or a recent cron run still points at (D131) — the set
   * `hideLegacyTaskThreads()` must never prune.
   *
   * Still every row, on purpose: narrowing this to non-terminal rows would drop the sessions of finished work out
   * of the thread index, which is a **visible** change (their history would stop resolving). What changed (D136) is
   * the read: two id columns instead of `SELECT *`, and no `BoardTask`/`SubagentRun` per row — a 100k-row board no
   * longer pulls 100k rows' worth of `spec`/`result` text and builds 100k objects at every start.
   */
  referencedConversationIds(scheduledRunLimit = 5_000): Set<string> {
    const live = new Set<string>();
    const add = (value: unknown): void => {
      if (typeof value === 'string' && value !== '') live.add(value);
    };
    const tasks = this.db.prepare('SELECT conversation_id, task_conversation_id FROM tasks').all() as {
      conversation_id: string | null;
      task_conversation_id: string | null;
    }[];
    for (const row of tasks) {
      add(row.conversation_id);
      add(row.task_conversation_id);
    }
    for (const row of this.db.prepare('SELECT subagent_conversation_id FROM subagent_runs').all() as {
      subagent_conversation_id: string | null;
    }[]) {
      add(row.subagent_conversation_id);
    }
    // Same window the legacy prune used: the runs list the UI shows (D43 retention keeps 50 per schedule).
    for (const row of this.db
      .prepare('SELECT worker_conversation_id FROM scheduled_task_runs ORDER BY started_at DESC, id DESC LIMIT ?')
      .all(pageSize(scheduledRunLimit, 5_000)) as { worker_conversation_id: string | null }[]) {
      add(row.worker_conversation_id);
    }
    return live;
  }

  // -------------------------------------------------------------- approvals
  createApproval(approval: ApprovalRequest): ApprovalRequest {
    this.db
      .prepare(
        `INSERT INTO approvals (id, bot_id, conversation_id, task_id, tool, capability, args, reason, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        approval.id,
        approval.botId,
        approval.conversationId,
        approval.taskId,
        approval.tool,
        approval.capability,
        JSON.stringify(approval.args),
        approval.reason,
        approval.createdAt,
      );
    return approval;
  }

  decideApproval(id: string, status: 'allowed' | 'denied' | 'expired', by = 'user'): ApprovalRequest | undefined {
    this.db
      .prepare('UPDATE approvals SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = ?')
      .run(status, Date.now(), by, id, 'pending');
    return this.getApproval(id);
  }

  getApproval(id: string): ApprovalRequest | undefined {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? toApproval(row) : undefined;
  }

  listApprovals(status?: string): ApprovalRequest[] {
    const rows = status
      ? (this.db.prepare('SELECT * FROM approvals WHERE status = ? ORDER BY created_at ASC').all(status) as Record<string, unknown>[])
      : (this.db.prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT 200').all() as Record<string, unknown>[]);
    return rows.map(toApproval);
  }

  /**
   * Retention (D43): answered approvals are history. `pending` rows are left alone — a pending approval is live
   * work for this process, not a record (leftovers from a previous process were already expired at start).
   * Ordered by `created_at`, not by id: approval ids are opaque strings.
   */
  pruneTerminalApprovals(keep = TERMINAL_APPROVALS): number {
    if (keep < 0) return 0;
    const result = this.db
      .prepare(
        `DELETE FROM approvals WHERE status <> 'pending' AND id NOT IN (
           SELECT id FROM approvals WHERE status <> 'pending' ORDER BY created_at DESC, id DESC LIMIT ?
         )`,
      )
      .run(keep);
    return Number(result.changes ?? 0);
  }

  /** Approvals left pending by a restart can never be answered: the waiting hook is gone. */
  expirePendingApprovals(): number {
    const result = this.db
      .prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending'")
      .run(Date.now());
    return Number(result.changes ?? 0);
  }

  // ------------------------------------------------------------------ audit
  /**
   * One line per `skill_save` (K-d). `summary` is a sentence about the save — never the body, never a
   * helper's bytes: this is a log, not a backup.
   */
  recordSkillEvent(entry: {
    botId: string;
    name: string;
    op: 'save';
    overwrite: boolean;
    conversationId?: string | null;
    summary: string;
  }): void {
    this.db
      .prepare(
        'INSERT INTO skill_events (ts, bot_id, name, op, overwrite, conversation_id, summary) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        Date.now(),
        entry.botId,
        entry.name,
        entry.op,
        entry.overwrite ? 1 : 0,
        entry.conversationId ?? null,
        entry.summary.slice(0, 200),
      );
  }

  /** Newest first, for tests and the audit view; no production path reads it yet. */
  listSkillEvents(botId: string, limit = 20): Array<{
    id: number;
    ts: number;
    name: string;
    op: string;
    overwrite: number;
    conversationId: string | null;
    summary: string;
  }> {
    const rows = this.db
      .prepare('SELECT * FROM skill_events WHERE bot_id = ? ORDER BY id DESC LIMIT ?')
      .all(botId, limit) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: Number(row.id),
      ts: Number(row.ts),
      name: String(row.name),
      op: String(row.op),
      overwrite: Number(row.overwrite),
      conversationId: row.conversation_id === null ? null : String(row.conversation_id),
      summary: String(row.summary),
    }));
  }

  audit(entry: {
    botId: string;
    conversationId?: string | null;
    taskId?: string | null;
    tool: string;
    capability: string;
    decision: Decision | 'allowed' | 'denied' | 'expired';
    detail?: string;
  }): void {
    this.db
      .prepare(
        'INSERT INTO audit (ts, bot_id, conversation_id, task_id, tool, capability, decision, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        Date.now(),
        entry.botId,
        entry.conversationId ?? null,
        entry.taskId ?? null,
        entry.tool,
        entry.capability,
        entry.decision,
        entry.detail ?? '',
      );
  }

  /**
   * Retention (D43): keep the newest `keep` audit rows. Ordered by `id`, not by `ts`: `id` is the AUTOINCREMENT
   * primary key, so it is monotonic even when two rows share a millisecond.
   */
  pruneAudit(keep = AUDIT_ROWS): number {
    if (keep < 0) return 0;
    // `OFFSET keep` (0-based) is the (keep+1)-th newest row: the first one that does **not** survive. Delete it and
    // everything older, leaving exactly `keep` rows. Fewer rows than `keep` yields no boundary, and `id <= NULL`
    // matches nothing.
    const boundary = this.db.prepare('SELECT id FROM audit ORDER BY id DESC LIMIT 1 OFFSET ?').get(keep) as
      | { id: number }
      | undefined;
    if (!boundary) return 0;
    const result = this.db.prepare('DELETE FROM audit WHERE id <= ?').run(boundary.id);
    return Number(result.changes ?? 0);
  }

  listAudit(limit = 200): AuditEntry[] {
    const rows = this.db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: Number(row.id),
      ts: Number(row.ts),
      botId: String(row.bot_id),
      conversationId: row.conversation_id === null ? null : String(row.conversation_id),
      taskId: row.task_id === null ? null : String(row.task_id),
      tool: String(row.tool),
      capability: String(row.capability),
      decision: String(row.decision),
      detail: String(row.detail),
    }));
  }

  // --------------------------------------------------------- scheduled tasks
  /**
   * `deliver` is optional on purpose (D151): a caller that does not know about delivery — a test fixture, an old code
   * path — writes `'wake'`, which is exactly what every row written before the column existed means. Only
   * `SchedulerService.create()` explicitly asks for `'card'`.
   */
  upsertScheduledTask(
    task: Omit<ScheduledTask, 'scheduleSummary' | 'deliver'> & { scheduleSummary?: string; deliver?: ScheduledDelivery },
  ): ScheduledTask {
    this.db
      .prepare(
        `INSERT INTO scheduled_tasks (
           id, bot_id, title, prompt, schedule_kind, cron_expr, every_ms, at_ms, timezone,
           enabled, delete_after_run, deliver, running_run_id, runtime_task_id, next_run_at,
           last_run_at, last_status, last_result, last_error, run_count, consecutive_failures,
           created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           prompt = excluded.prompt,
           schedule_kind = excluded.schedule_kind,
           cron_expr = excluded.cron_expr,
           every_ms = excluded.every_ms,
           at_ms = excluded.at_ms,
           timezone = excluded.timezone,
           enabled = excluded.enabled,
           delete_after_run = excluded.delete_after_run,
           deliver = excluded.deliver,
           running_run_id = excluded.running_run_id,
           runtime_task_id = excluded.runtime_task_id,
           next_run_at = excluded.next_run_at,
           last_run_at = excluded.last_run_at,
           last_status = excluded.last_status,
           last_result = excluded.last_result,
           last_error = excluded.last_error,
           run_count = excluded.run_count,
           consecutive_failures = excluded.consecutive_failures,
           updated_at = excluded.updated_at`,
      )
      .run(
        task.id,
        task.botId,
        task.title,
        task.prompt,
        task.kind,
        task.cronExpr,
        task.everyMs ?? null,
        task.atMs ?? null,
        task.timezone,
        task.enabled ? 1 : 0,
        task.deleteAfterRun ? 1 : 0,
        task.deliver === 'card' ? 'card' : 'wake',
        task.runningRunId ?? null,
        task.runtimeTaskId ?? null,
        task.nextRunAt ?? null,
        task.lastRunAt ?? null,
        task.lastStatus ?? null,
        task.lastResult,
        task.lastError,
        task.runCount,
        task.consecutiveFailures,
        task.createdBy,
        task.createdAt,
        task.updatedAt,
      );
    return this.getScheduledTask(task.id)!;
  }

  getScheduledTask(id: string): ScheduledTask | undefined {
    const row = this.db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? toScheduledTask(row) : undefined;
  }

  listScheduledTasks(filter: { botId?: string; enabledOnly?: boolean } = {}): ScheduledTask[] {
    const rows = this.db
      .prepare('SELECT * FROM scheduled_tasks ORDER BY enabled DESC, COALESCE(next_run_at, 9999999999999) ASC, created_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map(toScheduledTask).filter((item) => {
      if (filter.botId && item.botId !== filter.botId) return false;
      if (filter.enabledOnly && !item.enabled) return false;
      return true;
    });
  }

  listDueScheduledTasks(nowMs: number): ScheduledTask[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM scheduled_tasks
         WHERE enabled = 1 AND running_run_id IS NULL AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC, id ASC`,
      )
      .all(nowMs) as Record<string, unknown>[];
    return rows.map(toScheduledTask);
  }

  /**
   * Schedules whose next slot came due **while their own previous run is still going** (S-b / D151).
   *
   * `listDueScheduledTasks` cannot see these rows — it filters `running_run_id IS NULL` — which is why the overlap
   * case needs its own query; the tick records a `skipped` row for the slot and pushes `next_run_at` forward instead of
   * silently losing it.
   */
  listOverlappingScheduledTasks(nowMs: number): ScheduledTask[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM scheduled_tasks
         WHERE enabled = 1 AND running_run_id IS NOT NULL AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC, id ASC`,
      )
      .all(nowMs) as Record<string, unknown>[];
    return rows.map(toScheduledTask);
  }

  /**
   * The earliest due slot, **including** schedules that are still running (D151).
   *
   * The wake timer has to fire for the overlap case too: otherwise an overdue slot of a long-running schedule would sit
   * there until some unrelated event ticked, and its `skipped` row would only show up much later. The tick always
   * pushes `next_run_at` past now when it handles an overlap, so this cannot spin.
   */
  earliestNextRunAt(): number | null {
    const row = this.db
      .prepare(
        `SELECT MIN(next_run_at) AS next_at FROM scheduled_tasks
         WHERE enabled = 1 AND next_run_at IS NOT NULL`,
      )
      .get() as { next_at: number | null } | undefined;
    return row?.next_at === null || row?.next_at === undefined ? null : Number(row.next_at);
  }

  countRunningSchedules(botId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM scheduled_tasks WHERE bot_id = ? AND running_run_id IS NOT NULL')
      .get(botId) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /** How many scheduled runs are executing **right now, across every bot** — the `MAX_CONCURRENT_SCHEDULED_RUNS` gauge. */
  countRunningScheduledTasks(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM scheduled_tasks WHERE running_run_id IS NOT NULL')
      .get() as { n: number } | undefined;
    return row?.n ?? 0;
  }

  deleteScheduledTask(id: string): boolean {
    this.db.prepare('DELETE FROM scheduled_task_runs WHERE schedule_id = ?').run(id);
    const res = this.db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  deleteScheduledTasksByBot(botId: string): number {
    this.db.prepare('DELETE FROM scheduled_task_runs WHERE bot_id = ?').run(botId);
    const res = this.db.prepare('DELETE FROM scheduled_tasks WHERE bot_id = ?').run(botId);
    return Number(res.changes ?? 0);
  }

  upsertScheduledTaskRun(run: ScheduledTaskRun): ScheduledTaskRun {
    this.db
      .prepare(
        `INSERT INTO scheduled_task_runs (
           id, schedule_id, bot_id, trigger, status, worker_conversation_id, runtime_task_id,
           started_at, completed_at, turns, cost, result, error, notified_at,
           scheduled_at, skip_reason, woken_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           worker_conversation_id = excluded.worker_conversation_id,
           runtime_task_id = excluded.runtime_task_id,
           completed_at = excluded.completed_at,
           turns = excluded.turns,
           cost = excluded.cost,
           result = excluded.result,
           error = excluded.error,
           notified_at = excluded.notified_at,
           scheduled_at = excluded.scheduled_at,
           skip_reason = excluded.skip_reason,
           woken_at = excluded.woken_at`,
      )
      .run(
        run.id,
        run.scheduleId,
        run.botId,
        run.trigger,
        run.status,
        run.workerConversationId ?? null,
        run.runtimeTaskId ?? null,
        run.startedAt,
        run.completedAt ?? null,
        run.turns ?? null,
        run.cost ?? null,
        run.result,
        run.error,
        run.notifiedAt ?? null,
        run.scheduledAt ?? null,
        run.skipReason ?? null,
        run.wokenAt ?? null,
      );
    return this.getScheduledTaskRun(run.id)!;
  }

  /**
   * Write one run row **only if its `(schedule_id, scheduled_at)` slot is free** (S-b / D151).
   *
   * Used for both halves of the slot claim: the `running` row of a scheduled launch, and the `skipped` row of a slot
   * that was not run. `INSERT OR IGNORE` turns the unique slot index into a boolean: `true` = this call created the row,
   * `false` = the slot was already recorded (a replay, a second resolve of the same tick, a double reconcile). A manual
   * trigger writes `scheduledAt: null`, which the partial index excludes, so it always gets a fresh row.
   */
  insertScheduledTaskRunIfSlotFree(run: ScheduledTaskRun): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO scheduled_task_runs (
           id, schedule_id, bot_id, trigger, status, worker_conversation_id, runtime_task_id,
           started_at, completed_at, turns, cost, result, error, notified_at,
           scheduled_at, skip_reason, woken_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.scheduleId,
        run.botId,
        run.trigger,
        run.status,
        run.workerConversationId ?? null,
        run.runtimeTaskId ?? null,
        run.startedAt,
        run.completedAt ?? null,
        run.turns ?? null,
        run.cost ?? null,
        run.result,
        run.error,
        run.notifiedAt ?? null,
        run.scheduledAt ?? null,
        run.skipReason ?? null,
        run.wokenAt ?? null,
      );
    return Number(res.changes ?? 0) > 0;
  }

  /** The run that claimed `(scheduleId, scheduledAt)`, if any — the inverse lookup of the slot index. */
  scheduledRunBySlot(scheduleId: string, scheduledAt: number): ScheduledTaskRun | undefined {
    const row = this.db
      .prepare('SELECT * FROM scheduled_task_runs WHERE schedule_id = ? AND scheduled_at = ?')
      .get(scheduleId, scheduledAt) as Record<string, unknown> | undefined;
    return row ? toScheduledTaskRun(row) : undefined;
  }

  /**
   * Claim a scheduled slot and advance the plan, in one `BEGIN IMMEDIATE` (S-b / D151).
   *
   * "Insert the `running` row **and** move `next_run_at` **and** take `running_run_id`" has to be one step: two ticks
   * (or two processes) that both saw the same due row must not create two runs, and a crash between the insert and the
   * advance must not replay the slot. The unique index is the real guard — `INSERT OR IGNORE` reports whether this
   * call won, and the loser gets the winner's row back so the caller can carry on with it instead of starting a second
   * task.
   */
  claimScheduledRunSlot(input: {
    run: ScheduledTaskRun;
    nextRunAt: number | null;
    enabled: boolean;
    now: number;
  }): { claimed: true; run: ScheduledTaskRun; schedule: ScheduledTask } | { claimed: false; run: ScheduledTaskRun } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const scheduledAt = input.run.scheduledAt ?? null;
      const existing = scheduledAt === null ? undefined : this.scheduledRunBySlot(input.run.scheduleId, scheduledAt);
      if (existing) {
        // The slot is already claimed — by a concurrent tick, or by a process that inserted the run and died before
        // advancing `next_run_at`. Advance the plan **only if it is still pointing at this slot** (the conditional
        // `WHERE`), and never touch `running_run_id`: the winner owns it.
        this.db
          .prepare(
            `UPDATE scheduled_tasks
             SET next_run_at = ?, enabled = ?, updated_at = ?
             WHERE id = ? AND next_run_at = ?`,
          )
          .run(input.nextRunAt ?? null, input.enabled ? 1 : 0, input.now, input.run.scheduleId, scheduledAt);
        this.db.exec('COMMIT');
        return { claimed: false, run: existing };
      }

      // The unique index is still the real guard: if another process slipped in between our SELECT and INSERT, the
      // insert is ignored and we fall through to the “already claimed” answer instead of creating a second task.
      const inserted = this.insertScheduledTaskRunIfSlotFree(input.run);
      if (!inserted) {
        const winner = scheduledAt === null ? undefined : this.scheduledRunBySlot(input.run.scheduleId, scheduledAt);
        this.db.exec('COMMIT');
        return { claimed: false, run: winner ?? input.run };
      }
      const updated = this.db
        .prepare(
          `UPDATE scheduled_tasks
           SET next_run_at = ?, enabled = ?, running_run_id = ?, runtime_task_id = NULL,
               last_status = 'running', updated_at = ?
           WHERE id = ?`,
        )
        .run(input.nextRunAt ?? null, input.enabled ? 1 : 0, input.run.id, input.now, input.run.scheduleId);
      if (Number(updated.changes ?? 0) === 0) {
        // No such plan any more: the run row we just wrote is an orphan, so put it back to the way it was.
        this.db.prepare('DELETE FROM scheduled_task_runs WHERE id = ?').run(input.run.id);
        this.db.exec('COMMIT');
        return { claimed: false, run: input.run };
      }
      this.db.exec('COMMIT');
      return {
        claimed: true,
        run: this.getScheduledTaskRun(input.run.id)!,
        schedule: this.getScheduledTask(input.run.scheduleId)!,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getScheduledTaskRun(id: string): ScheduledTaskRun | undefined {
    const row = this.db.prepare('SELECT * FROM scheduled_task_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? toScheduledTaskRun(row) : undefined;
  }

  /**
   * Run history, newest first — the panel (`/api/schedules/:id/runs`, 30 rows) and `schedule_task` `action: 'runs'`
   * (10 rows) both come through here.
   *
   * **`skipped` never gets the whole window (G-46 / D157).** A task that overlaps every tick writes one `skipped` row per tick,
   * i.e. one per minute, and those rows are newer than every real result — a plain newest-first `LIMIT` then answers
   * "30 skips" and hides exactly the runs the dialog was opened for. That is the read-side half of the bug prune had: it
   * would fix the history in the database and still show nothing in the UI. So the newest `limit` real runs and at most
   * **half the window** of skips are read as two queries and merged back into one newest-first list. A schedule with a
   * few skips is unaffected: the real pool fills the window by itself. `running` counts as real (status `<> 'skipped'`),
   * so an in-flight run is still shown.
   *
   * An explicit `status` filter means the caller asked about one pool, so the window split does not apply there (the
   * filter itself is still applied in JS after the query, as before). Without `scheduleId` the global query is unchanged.
   */
  listScheduledTaskRuns(filter: { scheduleId?: string; botId?: string; status?: ScheduledRunStatus; limit?: number } = {}): ScheduledTaskRun[] {
    const limit = filter.limit ?? (filter.scheduleId ? 50 : 200);
    const rowsOf = (sql: string, ...params: (string | number)[]) =>
      (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map(toScheduledTaskRun);

    let runs: ScheduledTaskRun[];
    if (!filter.scheduleId) {
      runs = rowsOf('SELECT * FROM scheduled_task_runs ORDER BY started_at DESC, id DESC LIMIT ?', limit);
    } else if (filter.status) {
      runs = rowsOf(
        'SELECT * FROM scheduled_task_runs WHERE schedule_id = ? ORDER BY started_at DESC, id DESC LIMIT ?',
        filter.scheduleId,
        limit,
      );
    } else {
      const real = rowsOf(
        `SELECT * FROM scheduled_task_runs
         WHERE schedule_id = ? AND status <> 'skipped'
         ORDER BY started_at DESC, id DESC LIMIT ?`,
        filter.scheduleId,
        limit,
      );
      const skipped = rowsOf(
        `SELECT * FROM scheduled_task_runs
         WHERE schedule_id = ? AND status = 'skipped'
         ORDER BY started_at DESC, id DESC LIMIT ?`,
        filter.scheduleId,
        Math.ceil(limit / 2),
      );
      runs = [...real, ...skipped].sort(newestRunFirst).slice(0, limit);
    }

    return runs.filter((run) => {
      if (filter.botId && run.botId !== filter.botId) return false;
      if (filter.status && run.status !== filter.status) return false;
      return true;
    });
  }

  /**
   * The newest cron run executed in `conversationId` (a `sched:` worker session) — the `whoIs()` fallback.
   *
   * The old path read the last 100 runs and scanned them in JS, so it lost the answer once a bot had run more than
   * that; this one finds the row however old it is. `worker_conversation_id` belongs to one run, so "newest match"
   * is the same run whenever the old window did contain it.
   */
  scheduledRunByWorkerConversation(conversationId: string): ScheduledTaskRun | undefined {
    const row = this.db.prepare(SCHEDULED_RUN_BY_WORKER_SQL).get(conversationId) as
      | Record<string, unknown>
      | undefined;
    return row ? toScheduledTaskRun(row) : undefined;
  }

  // ------------------------------------------------- work decisions + progress rate (C1-d)

  /** One decision card. The primary key is the `app.work-progress` entry id, without any prefix. */
  insertWorkDecision(row: {
    progressId: string;
    workId: string;
    parentConversationId: string;
    askerConversationId: string;
    createdAt: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO work_decisions (
           progress_id, work_id, parent_conversation_id, asker_conversation_id, created_at
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(row.progressId, row.workId, row.parentConversationId, row.askerConversationId, row.createdAt);
  }

  getWorkDecision(progressId: string): WorkDecision | undefined {
    const row = this.db.prepare('SELECT * FROM work_decisions WHERE progress_id = ?').get(progressId) as
      | Record<string, unknown>
      | undefined;
    return row ? toWorkDecision(row) : undefined;
  }

  /**
   * A newer decision on the same work replaces the unanswered ones: mark them `superseded`.
   *
   * An answered row is never touched (the answer is the record). Returns the number of rows closed; the caller
   * logs a failure instead of failing `report_to_user`.
   */
  supersedeWorkDecisions(workId: string, keepProgressId: string): number {
    const result = this.db
      .prepare(
        `UPDATE work_decisions SET closed_reason = 'superseded'
         WHERE work_id = ? AND progress_id <> ? AND answered_at IS NULL AND closed_reason = ''`,
      )
      .run(workId, keepProgressId);
    return Number(result.changes ?? 0);
  }

  /**
   * Record an answer inside one `BEGIN IMMEDIATE`, so 「读已有答案 → 没有就写」 is one step across processes.
   *
   * The row keeps its first answer forever: a second, different answer comes back `other` (409) instead of
   * overwriting. `undefined` = no such card.
   */
  answerWorkDecision(
    progressId: string,
    answer: { optionId?: string; text?: string; at: number },
  ): { status: 'inserted' | 'same' | 'other'; answer?: WorkDecisionAnswer } | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT answer_option_id, answer_text, answered_at FROM work_decisions WHERE progress_id = ?')
        .get(progressId) as { answer_option_id?: unknown; answer_text?: unknown; answered_at?: unknown } | undefined;
      if (!row) {
        this.db.exec('ROLLBACK');
        return undefined;
      }
      if (row.answered_at !== null && row.answered_at !== undefined) {
        const existing: WorkDecisionAnswer = {
          ...(String(row.answer_option_id ?? '') ? { optionId: String(row.answer_option_id) } : {}),
          ...(String(row.answer_text ?? '') ? { text: String(row.answer_text) } : {}),
          at: Number(row.answered_at),
        };
        const same = (existing.optionId ?? '') === (answer.optionId ?? '') && (existing.text ?? '') === (answer.text ?? '');
        this.db.exec('COMMIT');
        return { status: same ? 'same' : 'other', answer: existing };
      }
      this.db
        .prepare(
          `UPDATE work_decisions SET answer_option_id = ?, answer_text = ?, answered_at = ? WHERE progress_id = ?`,
        )
        .run(answer.optionId ?? '', answer.text ?? '', answer.at, progressId);
      this.db.exec('COMMIT');
      return { status: 'inserted', answer: { ...answer } };
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The transaction is already gone; the original error is the one worth reporting.
      }
      throw error;
    }
  }

  /** Roll back a card whose answer could not be delivered (`submit` threw). */
  deleteWorkDecision(progressId: string): void {
    this.db.prepare('DELETE FROM work_decisions WHERE progress_id = ?').run(progressId);
  }

  /** Last time a `progress` / `plan_change` was written for this bucket, or `undefined`. */
  lastProgressAt(bucket: string): number | undefined {
    const row = this.db.prepare('SELECT last_at FROM work_progress_rate WHERE bucket = ?').get(bucket) as
      | { last_at?: unknown }
      | undefined;
    return row === undefined ? undefined : Number(row.last_at);
  }

  markProgressAt(bucket: string, at: number): void {
    this.db
      .prepare(
        `INSERT INTO work_progress_rate (bucket, last_at) VALUES (?, ?)
         ON CONFLICT(bucket) DO UPDATE SET last_at = excluded.last_at`,
      )
      .run(bucket, at);
  }

  /**
   * Retention (D43, G-46 / D157): keep at most `keepPerSchedule` terminal runs per scheduled task **per pool**, plus drop
   * orphan runs whose parent schedule was already removed. Live (`running`) rows are never touched.
   *
   * Two pools, because a skip is not a result. Until G-46 every status shared one window ordered by `started_at`, so a
   * long task that overlaps every tick (one `skipped` row per tick, `recordOverlapSkip`) pushed its own results out of
   * the history: 3 `completed` + 55 `skipped` pruned down to 0 completed / 50 skipped. Now:
   *
   * - **real pool** = every non-`running` row that is not `skipped` — `completed` / `failed` / `timeout` /
   *   `cancelled`, and any status added later ("not skipped" is the safe default: an unknown status must not become
   *   un-prunable garbage) — ordered by `started_at DESC`, i.e. when the run happened;
   * - **skipped pool** = `skipped` only, ordered by **the slot** it replaces: `COALESCE(scheduled_at, started_at) DESC`.
   *   `scheduled_at` is the `next_run_at` that was not run; `started_at` is only when we *noticed* — the tick time for
   *   an overlap, the **restart** time for a `restart-miss` — so several skips can share one `started_at`, and ordering
   *   by it would rank an old missed slot above a newer one (and let `id DESC` decide, which is random). The fallback
   *   only covers a row with no slot: no writer produces a `skipped` row without one (manual triggers are never
   *   skipped), so it is there for legacy/hand-made rows only.
   *
   * The two statements are disjoint (`status = 'skipped'` vs `status NOT IN ('running', 'skipped')`) and together
   * cover every non-running row, so a second call removes nothing. No schema change and no migration: the window is a
   * query, so the next prune of an existing database applies it.
   */
  pruneScheduledTaskRuns(keepPerSchedule = SCHEDULE_RUNS_PER_TASK): number {
    if (keepPerSchedule < 0) return 0;
    let removed = 0;
    const orphanRes = this.db
      .prepare(
        `DELETE FROM scheduled_task_runs
         WHERE status <> 'running' AND schedule_id NOT IN (SELECT id FROM scheduled_tasks)`,
      )
      .run();
    removed += Number(orphanRes.changes ?? 0);

    const realPool = this.db.prepare(
      `DELETE FROM scheduled_task_runs
       WHERE schedule_id = ? AND status NOT IN ('running', 'skipped') AND id NOT IN (
         SELECT id FROM scheduled_task_runs
         WHERE schedule_id = ? AND status NOT IN ('running', 'skipped')
         ORDER BY started_at DESC, id DESC LIMIT ?
       )`,
    );
    const skippedPool = this.db.prepare(
      `DELETE FROM scheduled_task_runs
       WHERE schedule_id = ? AND status = 'skipped' AND id NOT IN (
         SELECT id FROM scheduled_task_runs
         WHERE schedule_id = ? AND status = 'skipped'
         ORDER BY COALESCE(scheduled_at, started_at) DESC, started_at DESC, id DESC LIMIT ?
       )`,
    );

    const scheduleIds = this.db.prepare('SELECT id FROM scheduled_tasks').all() as { id: string }[];
    for (const { id } of scheduleIds) {
      removed += Number(realPool.run(id, id, keepPerSchedule).changes ?? 0);
      removed += Number(skippedPool.run(id, id, keepPerSchedule).changes ?? 0);
    }
    return removed;
  }
}

export interface ApprovalRequest {
  id: string;
  botId: string;
  conversationId: string;
  taskId: string | null;
  tool: string;
  capability: string;
  args: Record<string, unknown>;
  reason: string;
  status: 'pending' | 'allowed' | 'denied' | 'expired';
  createdAt: number;
  decidedAt?: number | null;
  decidedBy?: string | null;
}

export interface AuditEntry {
  id: number;
  ts: number;
  botId: string;
  conversationId: string | null;
  taskId: string | null;
  tool: string;
  capability: string;
  decision: string;
  detail: string;
}

function toTask(row: Record<string, unknown>): BoardTask {
  return {
    id: String(row.id),
    title: String(row.title),
    spec: String(row.spec),
    priority: String(row.priority) as BoardTask['priority'],
    status: String(row.status) as TaskStatus,
    fromBotId: String(row.from_bot_id),
    fromConversationId: String(row.from_conversation_id),
    toBotId: String(row.to_bot_id),
    conversationId: row.conversation_id === null ? null : String(row.conversation_id),
    taskConversationId:
      row.task_conversation_id === null || row.task_conversation_id === undefined || row.task_conversation_id === ''
        ? undefined
        : String(row.task_conversation_id),
    runtimeTaskId: row.runtime_task_id === null ? null : String(row.runtime_task_id),
    depth: Number(row.depth),
    progress: String(row.progress),
    result: String(row.result),
    error: String(row.error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    completedAt: row.completed_at === null ? null : Number(row.completed_at),
    turns: row.turns === null ? undefined : Number(row.turns),
    cost: row.cost === null ? undefined : Number(row.cost),
    failureReason: String(row.failure_reason ?? ''),
    resumeRound: Number(row.resume_round ?? 0),
  };
}

function toSubagent(row: Record<string, unknown>): SubagentRun {
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    parentConversationId: String(row.parent_conversation_id),
    subagentConversationId:
      row.subagent_conversation_id === null || row.subagent_conversation_id === undefined || row.subagent_conversation_id === ''
        ? null
        : String(row.subagent_conversation_id),
    runtimeTaskId: row.runtime_task_id === null || row.runtime_task_id === undefined ? null : String(row.runtime_task_id),
    continueOf:
      row.continue_of === null || row.continue_of === undefined || row.continue_of === '' ? null : String(row.continue_of),
    round: row.round === null || row.round === undefined ? 1 : Number(row.round),
    title: String(row.title),
    spec: String(row.spec),
    status: String(row.status) as TaskStatus,
    progress: String(row.progress ?? ''),
    result: String(row.result ?? ''),
    error: String(row.error ?? ''),
    turns: row.turns === null || row.turns === undefined ? undefined : Number(row.turns),
    cost: row.cost === null || row.cost === undefined ? undefined : Number(row.cost),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    completedAt: row.completed_at === null || row.completed_at === undefined ? null : Number(row.completed_at),
  };
}

function toApproval(row: Record<string, unknown>): ApprovalRequest {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(String(row.args ?? '{}')) as Record<string, unknown>;
  } catch {
    args = {};
  }
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    conversationId: String(row.conversation_id),
    taskId: row.task_id === null ? null : String(row.task_id),
    tool: String(row.tool),
    capability: String(row.capability),
    args,
    reason: String(row.reason ?? ''),
    status: String(row.status) as ApprovalRequest['status'],
    createdAt: Number(row.created_at),
    decidedAt: row.decided_at === null ? null : Number(row.decided_at),
    decidedBy: row.decided_by === null ? null : String(row.decided_by),
  };
}

function toScheduledTask(row: Record<string, unknown>): ScheduledTask {
  const kind = String(row.schedule_kind) as ScheduleKind;
  const cronExpr = String(row.cron_expr ?? '');
  const everyMs = row.every_ms === null || row.every_ms === undefined ? null : Number(row.every_ms);
  const atMs = row.at_ms === null || row.at_ms === undefined ? null : Number(row.at_ms);
  const timezone = String(row.timezone ?? 'UTC');
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    title: String(row.title),
    prompt: String(row.prompt),
    kind,
    cronExpr,
    everyMs,
    atMs,
    timezone,
    scheduleSummary: describeSchedule({ kind, cronExpr, everyMs, atMs, timezone }),
    enabled: Number(row.enabled) === 1,
    deleteAfterRun: Number(row.delete_after_run) === 1,
    runningRunId: row.running_run_id === null || row.running_run_id === undefined ? null : String(row.running_run_id),
    runtimeTaskId: row.runtime_task_id === null || row.runtime_task_id === undefined ? null : String(row.runtime_task_id),
    nextRunAt: row.next_run_at === null || row.next_run_at === undefined ? null : Number(row.next_run_at),
    lastRunAt: row.last_run_at === null || row.last_run_at === undefined ? null : Number(row.last_run_at),
    lastStatus:
      row.last_status === null || row.last_status === undefined
        ? null
        : (String(row.last_status) as ScheduledRunStatus),
    lastResult: String(row.last_result ?? ''),
    lastError: String(row.last_error ?? ''),
    runCount: Number(row.run_count ?? 0),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    createdBy: String(row.created_by) === 'bot' ? 'bot' : 'user',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    // 旧库 / 旧行上的任何意外值都读成 `wake`——那正是这一列不存在时的行为。
    deliver: String(row.deliver ?? '') === 'card' ? 'card' : 'wake',
  };
}

function toWorkDecision(row: Record<string, unknown>): WorkDecision {
  const answeredAt = row.answered_at === null || row.answered_at === undefined ? undefined : Number(row.answered_at);
  const optionId = row.answer_option_id === null || row.answer_option_id === undefined ? '' : String(row.answer_option_id);
  const text = row.answer_text === null || row.answer_text === undefined ? '' : String(row.answer_text);
  return {
    progressId: String(row.progress_id),
    workId: String(row.work_id),
    parentConversationId: String(row.parent_conversation_id),
    askerConversationId: String(row.asker_conversation_id),
    superseded: String(row.closed_reason ?? '') === 'superseded',
    answer:
      answeredAt === undefined
        ? undefined
        : { ...(optionId ? { optionId } : {}), ...(text ? { text } : {}), at: answeredAt },
    createdAt: Number(row.created_at),
  };
}

function toScheduledTaskRun(row: Record<string, unknown>): ScheduledTaskRun {
  return {
    id: String(row.id),
    scheduleId: String(row.schedule_id),
    botId: String(row.bot_id),
    trigger: String(row.trigger) === 'manual' ? 'manual' : 'scheduled',
    status: String(row.status) as ScheduledRunStatus,
    workerConversationId:
      row.worker_conversation_id === null || row.worker_conversation_id === undefined
        ? null
        : String(row.worker_conversation_id),
    runtimeTaskId:
      row.runtime_task_id === null || row.runtime_task_id === undefined ? null : String(row.runtime_task_id),
    startedAt: Number(row.started_at),
    completedAt: row.completed_at === null || row.completed_at === undefined ? null : Number(row.completed_at),
    turns: row.turns === null || row.turns === undefined ? undefined : Number(row.turns),
    cost: row.cost === null || row.cost === undefined ? undefined : Number(row.cost),
    result: String(row.result ?? ''),
    error: String(row.error ?? ''),
    notifiedAt: row.notified_at === null || row.notified_at === undefined ? null : Number(row.notified_at),
    scheduledAt: row.scheduled_at === null || row.scheduled_at === undefined ? null : Number(row.scheduled_at),
    skipReason:
      row.skip_reason === 'overlap' || row.skip_reason === 'restart-miss'
        ? row.skip_reason
        : null,
    wokenAt: row.woken_at === null || row.woken_at === undefined ? null : Number(row.woken_at),
  };
}

/**
 * `ORDER BY started_at DESC, id DESC` in JS, for the one reader that merges two pool queries back into a single
 * newest-first list (`listScheduledTaskRuns`, G-46 / D157). Plain string compare, not `localeCompare`: that is SQLite's
 * default `BINARY` collation, and the `id` tiebreak only exists to keep the order stable (ids are random `shortId()`s).
 */
function newestRunFirst(a: ScheduledTaskRun, b: ScheduledTaskRun): number {
  if (a.startedAt !== b.startedAt) return b.startedAt - a.startedAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}
