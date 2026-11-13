import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { PATHS } from './config.js';
import { createLogger } from './log.js';
import { describeSchedule } from './domain/cron.js';
import type { Decision } from './domain/security.js';
import type { TaskStatus, BoardTask, ScheduleKind, ScheduledContext, ScheduledDelivery, ScheduledRunStatus, ScheduledTask, ScheduledTaskRun, SubagentRun, WorkDecision, WorkDecisionAnswer } from './domain/types.js';
import { openDb, type OpenDbOptions } from './util/db.js';
import { renderPrompt } from './prompts/render.js';
import {
  EXECUTION_CONVERSATION_SQL as WORK_ITEM_EXECUTION_SQL,
  assignmentByIdSql,
  assignmentListSql,
  readAssignment,
  readRoutineRun,
  readSubagent,
  subagentListSql,
  type WorkItemRow,
} from './runtime/work-items-read.js';
import { createWorkItemTrashSchema } from './runtime/retention-trash.js';
import { createThreadIndexSchema } from './runtime/thread-index.js';
import { createUsageSchema } from './runtime/usage-ledger.js';
import {
  claimAssignmentContinue,
  deleteRoutineRow,
  deleteRoutineRowsOfBot,
  deleteRoutineRowsOfSchedule,
  insertRoutineRowIfSlotFree,
  pruneRoutineRows,
  setPendingChangeId,
  upsertAssignment,
  upsertRoutineRow,
  upsertSubagentRow,
} from './runtime/work-items-mutate.js';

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
/**
 * The statement `listTasks()` runs.
 *
 * C1-f2 工单 D：SQL 本体搬到读模块（`work-items-read.ts` 的 `assignmentListSql`）—— `tasks` 换成 `work_items`
 * 之后，过滤列改名（`from_bot_id` → `owner_bot_id` 等）、执行会话要用两支索引的 `OR`、`depth` 由父链算而不是读列。
 * 这里保留同名导出与签名：调用方（`work.ts` / `platform.ts`）与“用真语句做 EXPLAIN”的测试一行不改。
 *
 * Exported so a test can `EXPLAIN QUERY PLAN` the **same** text the server sends: asserting an index against a
 * re-typed copy of the query would prove nothing.
 */
export function taskQuerySql(filter: TaskQuery = {}): SqlQuery {
  return assignmentListSql(filter);
}

/** The statement `listSubagents()` runs — exported for the same reason as {@link taskQuerySql}. */
export function subagentQuerySql(filter: SubagentQuery = {}): SqlQuery {
  return subagentListSql(filter);
}

/**
 * `taskByConversation()` — the `whoIs()` fallback for a conversation the thread index does not know. Exported so a
 * test can `EXPLAIN QUERY PLAN` the statement the server really runs (D136).
 *
 * C1-f2 工单 D：表换成 `work_items`（`kind='assignment'`），执行会话用读模块导出的一段 SQL
 * （`EXECUTION_CONVERSATION_SQL`）：有工单会话用它，没有才回退执行者 DM，且两支各走一条索引
 * （`idx_work_items_session_conversation_id` / `idx_work_items_executor_dm_id` 的 `MULTI-INDEX OR`）。
 * 两个占位符是同一个会话 id，按出现顺序绑两次。
 *
 * 不包父链 CTE：`whoIs` 只读 botId 与执行会话，`depth` 在单行读里按「无父 = 1 / 有父 = 2」降级
 * （`readAssignment` 已说明降级规则）。
 */
export const TASK_BY_CONVERSATION_SQL =
  `SELECT * FROM work_items WHERE kind = 'assignment' AND ${WORK_ITEM_EXECUTION_SQL} ORDER BY created_at DESC LIMIT 1`;

/** `subagentByConversation()` — the second half of the `whoIs()` fallback. */
export const SUBAGENT_BY_CONVERSATION_SQL =
  "SELECT * FROM work_items WHERE kind = 'subagent' AND session_conversation_id = ? ORDER BY created_at DESC LIMIT 1";

/** `scheduledRunByWorkerConversation()` — the cron half of the `whoIs()` fallback. */
export const SCHEDULED_RUN_BY_WORKER_SQL =
  "SELECT * FROM work_items WHERE kind = 'routine_run' AND session_conversation_id = ? ORDER BY started_at DESC, id DESC LIMIT 1";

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

  /**
   * 旧三表（`tasks` / `subagent_runs` / `scheduled_task_runs`）是不是已经被步骤 7 删掉了（C1-f2 工单 D）。
   *
   * 标记是账本里那一行 `work_ledger_meta.phase = 'cleaned'`（见 `work-items-write.ts` 的 `dropLegacyTables()`）。
   * 表或行不在就按「还在」处理：老库没有账本，走的是同一条路，多建一次空表是 no-op。
   */
  private legacyBoardTablesDropped(): boolean {
    try {
      const row = this.db.prepare('SELECT phase FROM work_ledger_meta WHERE id = 1').get() as
        | { phase?: string | null }
        | undefined;
      return row?.phase === 'cleaned';
    } catch {
      // 连 `work_ledger_meta` 都不存在：还没回填过，旧三表一定还在（不是吞错，是探测「这张表有没有」）。
      return false;
    }
  }

  private migrate(): void {
    // 旧三表在步骤 7 之后就没了。`phase=cleaned` 时不再重建：建出来的空表会让看板看起来像「没有工单」，
    // 也会让「已经清干净」这个标记变成假的（状态表见 `work-items-boot.ts` 表头）。
    const legacy = !this.legacyBoardTablesDropped();
    if (legacy) {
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
      `);
    }

    this.db.exec(`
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
        -- 运行上下文（S-e / D181）：'fresh' 每次新开一个 routine 会话，'continue' 复用同一只。
        -- 列新增之前写下的每一行都是「每次新会话」，所以默认值就是旧行为。
        context TEXT NOT NULL DEFAULT 'fresh',
        running_run_id TEXT,
        runtime_task_id TEXT,
        routine_task_id TEXT,
        -- 正在跑的那一次检查（S-f / D182）。列新增之前写下的行全是 NULL = 从来不跑检查。
        check_run_id TEXT,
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
    `);

    if (legacy) this.db.exec(`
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
    `);

    this.db.exec(`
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

    // 下面三步只改旧三表自己的形状：表都不在（`phase=cleaned`）就无事可做。
    if (legacy) {
      this.dropTeamColumns();
      this.migrateCollaborationV2();
      this.migrateTurnLimitColumns();
    }
    this.migrateScheduledDelivery(legacy);
    // Last: these index columns include one that `migrateCollaborationV2()` adds to old databases.
    this.createHotPathIndexes(legacy);
    // P-e 前半（D176）：终态工单 / 分身的回收站（`runtime/retention-trash.ts`）。
    //
    // 纯增量表：旧代码不读它，`IF NOT EXISTS` 让每次 open 都是 no-op，所以**不 bump**
    // `BOT_DB_SCHEMA_VERSION`——那个号服务的是「旧代码读到会读错」的改动（`/health` 的 `migrations.version`
    // 只把「比代码旧」当故障），这张表没有读者依赖它。老库第一次启动就在这里补上，不靠另一条迁移。
    createWorkItemTrashSchema(this.db);
    // P-b（D178）：线程索引从 `app.thread-index` 文档挪到 `runtime/thread-index.ts` 的 `thread_index` 表。
    //
    // 同一条口径：纯增量表，旧代码不读它，`IF NOT EXISTS` 让每次 open 都是 no-op，所以**不 bump**
    // `BOT_DB_SCHEMA_VERSION`。表里的行由文档补齐（`ThreadService.reconcileThreadIndex()`，启动时一次）。
    createThreadIndexSchema(this.db);
    // G-7 / R-01 段 1：`usage_daily` + `usage_cursor`（`runtime/usage-ledger.ts`）。同一条纯增量口径：
    // 旧代码不读这两张表，`IF NOT EXISTS` 让每次 open 都是 no-op，不 bump `BOT_DB_SCHEMA_VERSION`。
    createUsageSchema(this.db);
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
    // 前两个 COUNT 改到 `work_items` 的 assignment / subagent；**第三个不动**：它数的是
    // `scheduled_tasks.running_run_id IS NOT NULL`，不是运行表（§3.2）。
    const row = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM work_items WHERE kind = 'assignment' AND status IN ('queued','running')) AS tasks,
           (SELECT COUNT(*) FROM work_items WHERE kind = 'subagent' AND status IN ('queued','running')) AS subagents,
           (SELECT COUNT(*) FROM scheduled_tasks WHERE running_run_id IS NOT NULL OR check_run_id IS NOT NULL) AS schedules`,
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
        `SELECT 'task' AS kind, id, title, executor_bot_id AS botId, runtime_task_id AS runtimeTaskId, updated_at AS at
           FROM work_items WHERE kind = 'assignment' AND status = 'running' AND updated_at <= ?
         UNION ALL
         SELECT 'subagent', id, title, executor_bot_id, runtime_task_id, updated_at
           FROM work_items WHERE kind = 'subagent' AND status = 'running' AND updated_at <= ?
         UNION ALL
         SELECT 'schedule', r.id, COALESCE(t.title, ''), r.executor_bot_id, r.runtime_task_id, r.started_at
           FROM work_items r LEFT JOIN scheduled_tasks t ON t.id = r.schedule_id
          WHERE r.kind = 'routine_run' AND r.status = 'running' AND r.started_at <= ?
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
  private migrateScheduledDelivery(legacy: boolean): void {
    const taskColumns = new Set(
      (this.db.prepare('PRAGMA table_info(scheduled_tasks)').all() as { name: string }[]).map((column) => column.name),
    );
    if (!taskColumns.has('deliver')) {
      this.db.exec("ALTER TABLE scheduled_tasks ADD COLUMN deliver TEXT NOT NULL DEFAULT 'wake'");
      log.info("added scheduled_tasks.deliver (default 'wake')");
    }
    // S-d：`app.routine`（长期睡着的闹钟）的缓存列。**可空、不默认**：列不存在时写下的每一行都没有闹钟，
    // 启动对账（`SchedulerService.ensureRoutines`）按 `inspect()` 认领，不靠这一列做真值。
    if (!taskColumns.has('routine_task_id')) {
      this.db.exec('ALTER TABLE scheduled_tasks ADD COLUMN routine_task_id TEXT');
      log.info('added scheduled_tasks.routine_task_id');
    }
    // S-e（D181）：运行上下文。旧行读成 `fresh` 就是它们一直以来的行为（每次一个新会话），所以只补列、不回填。
    // 回滚口径：revert 代码，**列留着不 DROP**（旧代码不读它，留着零影响）。
    if (!taskColumns.has('context')) {
      this.db.exec("ALTER TABLE scheduled_tasks ADD COLUMN context TEXT NOT NULL DEFAULT 'fresh'");
      log.info("added scheduled_tasks.context (default 'fresh')");
    }
    // S-f / D182：`NULL` = 没有检查在飞，与列不存在时的行为一致（旧代码不读这一列，回滚时留着无害）。
    if (!taskColumns.has('check_run_id')) {
      this.db.exec('ALTER TABLE scheduled_tasks ADD COLUMN check_run_id TEXT');
      log.info('added scheduled_tasks.check_run_id');
    }

    // 运行表没了（步骤 7 之后）：`scheduled_tasks.deliver` 上面已经补过，这一半无事可做。
    if (!legacy) return;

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
  private createHotPathIndexes(legacy: boolean): void {
    // 这一整块都是旧三表的索引：表都没了就不建（`phase=cleaned`）。
    if (!legacy) return;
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
    // C1-f2 工单 D：读写同一版切到 `work_items`（不双写，方案 §4）。语句在 `work-items-mutate.ts` 的
    // `upsertAssignment`：同一 id 第二次是 **UPDATE**，不是回填的 `ON CONFLICT DO NOTHING`——继续、改进度、
    // 收口全押在这上面。`depth` 不再落列（§3.1）：`parent_work_id` 在写入时按「来源会话对上唯一一行」算好，
    // 读的时候数边。调用方（`work.ts` / `assignment.ts` / `subagent.ts`）一行不改。
    upsertAssignment(this.db, task);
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
    // 语句在 `work-items-mutate.ts` 的 `claimAssignmentContinue`（多一个 `kind = 'assignment'`）。
    // 「改 0 行 = 没抢到」的语义不变：`WHERE` 就是幂等闸，不先 SELECT 再 UPDATE。
    return claimAssignmentContinue(this.db, taskId, Date.now());
  }


  /**
   * The token of the direction change still waiting in the work-order session (D55).
   *
   * It is **not** part of `BoardTask` on purpose: the row is serialized to the UI and read by tools, and this token
   * must never reach either. One session, one token.
   */
  pendingChange(taskId: string): string | undefined {
    const row = this.db
      .prepare("SELECT pending_change_id FROM work_items WHERE id = ? AND kind = 'assignment'")
      .get(taskId) as { pending_change_id: string | null } | undefined;
    const token = row?.pending_change_id;
    return token === null || token === undefined || token === '' ? undefined : String(token);
  }


  setPendingChange(taskId: string, token: string | null): void {
    // 令牌归这一句所有：`upsertAssignment` 的 UPDATE 不碰 `pending_change_id`（D55，一个会话一个令牌）。
    setPendingChangeId(this.db, taskId, token);
  }


  getTask(id: string): BoardTask | undefined {
    // `assignmentByIdSql`：`LIMIT 1` 的父链 CTE，顺带算 `depth`（不落列，§3.1）。
    const { sql, params } = assignmentByIdSql(id);
    const row = this.db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
    return row ? readAssignment(row as unknown as WorkItemRow) : undefined;
  }


  /** Board rows whose harness task id is `runtimeTaskId`. No migration: the column already exists. */
  tasksByRuntimeId(runtimeTaskId: string): BoardTask[] {
    // 先取 id 再逐行走 `getTask()`：父链只爬一条（`LIMIT 1` 的种子），`depth` 与看板读到的是同一个数。
    // `idx_work_items_runtime_task_id` 命中通常就一行。
    const ids = this.db
      .prepare("SELECT id FROM work_items WHERE kind = 'assignment' AND runtime_task_id = ? ORDER BY created_at DESC")
      .all(runtimeTaskId) as unknown as { id: unknown }[];
    const tasks: BoardTask[] = [];
    for (const entry of ids) {
      const task = this.getTask(String(entry.id));
      if (task) tasks.push(task);
    }
    return tasks;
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
    return rows.map((row) => readAssignment(row as unknown as WorkItemRow));
  }


  /**
   * The newest board row that ran in `conversationId` — its work-order session, else its executor dm (D53/D131).
   * One indexed lookup for the `whoIs()` fallback, which used to read a page of the board and scan it in JS.
   */
  taskByConversation(conversationId: string): BoardTask | undefined {
    const row = this.db.prepare(TASK_BY_CONVERSATION_SQL).get(conversationId, conversationId) as
      | Record<string, unknown>
      | undefined;
    return row ? readAssignment(row as unknown as WorkItemRow) : undefined;
  }


  countRunning(botId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM work_items WHERE kind = 'assignment' AND executor_bot_id = ? AND status IN ('queued','running')",
      )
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
        `SELECT id, title, status, result FROM work_items
         WHERE kind = 'assignment' AND executor_bot_id = ? AND status NOT IN ('queued', 'running')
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
    // `continue_of` / `round` 只在 INSERT 写：UPDATE 带着同一行走，重写链会让一个过期的副本把链重指（D149）。
    // 语句在 `work-items-mutate.ts` 的 `upsertSubagentRow`（`kind='subagent'`）。
    upsertSubagentRow(this.db, run);
    return run;
  }


  getSubagent(id: string): SubagentRun | undefined {
    const row = this.db
      .prepare("SELECT * FROM work_items WHERE id = ? AND kind = 'subagent'")
      .get(id) as Record<string, unknown> | undefined;
    return row ? readSubagent(row as unknown as WorkItemRow) : undefined;
  }


  /** Private subagent runs, newest first. Filters pushed down to SQL for the same reason as `listTasks` (D136). */
  listSubagents(filter: SubagentQuery = {}): SubagentRun[] {
    const { sql, params } = subagentQuerySql(filter);
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((row) => readSubagent(row as unknown as WorkItemRow));
  }


  /** The newest private subagent whose own session is `conversationId` (the `whoIs()` fallback). */
  subagentByConversation(conversationId: string): SubagentRun | undefined {
    const row = this.db.prepare(SUBAGENT_BY_CONVERSATION_SQL).get(conversationId) as
      | Record<string, unknown>
      | undefined;
    return row ? readSubagent(row as unknown as WorkItemRow) : undefined;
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
      .prepare(
        "SELECT * FROM work_items WHERE kind = 'subagent' AND continue_of = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? readSubagent(row as unknown as WorkItemRow) : undefined;
  }


  countRunningSubagents(botId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM work_items WHERE kind = 'subagent' AND executor_bot_id = ? AND status IN ('queued','running')",
      )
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
    // 工单两个会话列都算（执行者 DM 与专属工单会话），与今天 `conversation_id` / `task_conversation_id` 同一条。
    const assignments = this.db
      .prepare("SELECT executor_dm_id, session_conversation_id FROM work_items WHERE kind = 'assignment'")
      .all() as { executor_dm_id: string | null; session_conversation_id: string | null }[];
    for (const row of assignments) {
      add(row.executor_dm_id);
      add(row.session_conversation_id);
    }
    const subagents = this.db
      .prepare("SELECT session_conversation_id FROM work_items WHERE kind = 'subagent'")
      .all() as { session_conversation_id: string | null }[];
    for (const row of subagents) add(row.session_conversation_id);
    // Same window the legacy prune used: the runs list the UI shows (D43 retention keeps 50 per schedule).
    const runs = this.db
      .prepare(
        `SELECT session_conversation_id FROM work_items WHERE kind = 'routine_run'
         ORDER BY started_at DESC, id DESC LIMIT ?`,
      )
      .all(pageSize(scheduledRunLimit, 5_000)) as { session_conversation_id: string | null }[];
    for (const row of runs) add(row.session_conversation_id);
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
   * One line per `skill_save` (K-d) or `skill_promote` (op `promote`, D219). `summary` is a sentence about the save — never the body, never a
   * helper's bytes: this is a log, not a backup.
   */
  recordSkillEvent(entry: {
    botId: string;
    name: string;
    op: 'save' | 'promote';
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
  /**
   * `deliver` / `context` 是可选的（D151 / D181）：不知道这两件事的调用方（测试夹具、旧路径）写下的行就是
   * `'wake'` + `'fresh'`，与这两列不存在时每一行的含义完全一致。只有 `SchedulerService.create()` 显式传值。
   */
  upsertScheduledTask(
    task: Omit<ScheduledTask, 'scheduleSummary' | 'deliver' | 'context'> & {
      scheduleSummary?: string;
      deliver?: ScheduledDelivery;
      /** 缺省 = `fresh`（列不存在时的行为）。`update` 传 `existing.context`，所以只有创建能改它。 */
      context?: ScheduledContext;
    },
  ): ScheduledTask {
    this.db
      .prepare(
        `INSERT INTO scheduled_tasks (
           id, bot_id, title, prompt, schedule_kind, cron_expr, every_ms, at_ms, timezone,
           enabled, delete_after_run, deliver, context, running_run_id, runtime_task_id, routine_task_id, check_run_id, next_run_at,
           last_run_at, last_status, last_result, last_error, run_count, consecutive_failures,
           created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
           context = excluded.context,
           running_run_id = excluded.running_run_id,
           runtime_task_id = excluded.runtime_task_id,
           routine_task_id = excluded.routine_task_id,
           check_run_id = excluded.check_run_id,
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
        task.context === 'continue' ? 'continue' : 'fresh',
        task.runningRunId ?? null,
        task.runtimeTaskId ?? null,
        task.routineTaskId ?? null,
        task.checkRunId ?? null,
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

  /**
   * How many scheduled runs are executing **right now, across every bot** — the `MAX_CONCURRENT_SCHEDULED_RUNS` gauge.
   *
   * 检查也算一个名额（S-f / D182）：`watch` 到点先跑检查，如果它不占位，四只 `watch` 就能同时把四个模型拉起来。
   * 同一个计划同时跑主运行 + 检查时只算一个（按计划计，不按模型调用计）——与旧口径同一个粒度。
   */
  countRunningScheduledTasks(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM scheduled_tasks WHERE running_run_id IS NOT NULL OR check_run_id IS NOT NULL')
      .get() as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * 记下这只计划正在跑的那一次**检查**（S-f / D182）。与 `setRoutineTaskId` 同形：`null` = 放掉名额。
   */
  setCheckRunId(scheduleId: string, checkRunId: string | null): boolean {
    const res = this.db.prepare('UPDATE scheduled_tasks SET check_run_id = ? WHERE id = ?').run(checkRunId, scheduleId);
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * 记下这只计划的 `app.routine`（S-d）。**缓存列，不是真值**：认领靠 `inspect()`，这一列只让 `pause` / `delete`
   * 找得到该 abort 哪一只。`claimOnly` 用在 `wait` 相位里补写自己（只在空着时写，不覆盖别人先写的）。
   */
  setRoutineTaskId(scheduleId: string, routineTaskId: string | null, options: { claimOnly?: boolean } = {}): boolean {
    const sql = options.claimOnly
      ? "UPDATE scheduled_tasks SET routine_task_id = ? WHERE id = ? AND (routine_task_id IS NULL OR routine_task_id = '')"
      : 'UPDATE scheduled_tasks SET routine_task_id = ? WHERE id = ?';
    const res = this.db.prepare(sql).run(routineTaskId, scheduleId);
    return Number(res.changes ?? 0) > 0;
  }

  deleteScheduledTask(id: string): boolean {
    deleteRoutineRowsOfSchedule(this.db, id);
    const res = this.db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }


  deleteScheduledTasksByBot(botId: string): number {
    deleteRoutineRowsOfBot(this.db, botId);
    const res = this.db.prepare('DELETE FROM scheduled_tasks WHERE bot_id = ?').run(botId);
    return Number(res.changes ?? 0);
  }


  upsertScheduledTaskRun(run: ScheduledTaskRun): ScheduledTaskRun {
    // 语句在 `work-items-mutate.ts` 的 `upsertRoutineRow`（`kind='routine_run'`，`meta` 只放 `trigger`，
    // `delivered_at` ← `notified_at`，`created_at` 首插用 `started_at` 此后不变）。
    const written = upsertRoutineRow(this.db, run);
    if (!written) {
      // 槽位 `(schedule_id, scheduled_at)` 已被**另一行**占着。今天这条会撞 `idx_scheduled_task_runs_slot` 的
      // UNIQUE 约束抛错；写模块把它做成返回值（槽位冲突不能吃成「成功」），这里必须把它再抛出去——
      // 返回一行其实没写进去的结果会让调用方以为运行已经在册。
      throw new Error(
        `定时运行槽位已被占用：schedule_id=${run.scheduleId} scheduled_at=${run.scheduledAt ?? 'null'}（行 id ${run.id} 没写进去）`,
      );
    }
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
    // `ON CONFLICT DO NOTHING`（主键与槽位索引都算「没写进去」），与今天 `INSERT OR IGNORE` 同语义：
    // `true` = 这次调用创建了这一行，`false` = 槽位（或 id）已经有人占了。
    return insertRoutineRowIfSlotFree(this.db, run);
  }


  /** The run that claimed `(scheduleId, scheduledAt)`, if any — the inverse lookup of the slot index. */
  scheduledRunBySlot(scheduleId: string, scheduledAt: number): ScheduledTaskRun | undefined {
    const row = this.db
      .prepare("SELECT * FROM work_items WHERE kind = 'routine_run' AND schedule_id = ? AND scheduled_at = ?")
      .get(scheduleId, scheduledAt) as Record<string, unknown> | undefined;
    return row ? readRoutineRun(row as unknown as WorkItemRow, '') : undefined;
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
    // 事务结构不动（读槽位 → 插运行行 → 改计划）：C1-f2 只把「运行行」那一半换成 `work_items`
    // （`insertScheduledTaskRunIfSlotFree` / `scheduledRunBySlot` / `deleteRoutineRow`），`scheduled_tasks` 的
    // UPDATE 留在计划表上——计划不搬（规格 §2）。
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
        deleteRoutineRow(this.db, input.run.id);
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
    const row = this.db
      .prepare("SELECT * FROM work_items WHERE id = ? AND kind = 'routine_run'")
      .get(id) as Record<string, unknown> | undefined;
    return row ? readRoutineRun(row as unknown as WorkItemRow, '') : undefined;
  }


  /**
   * Run history, newest first — the panel (`/api/schedules/:id/runs`, 30 rows) and `routine_history`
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
      (this.db.prepare(sql).all(...params) as Record<string, unknown>[]).map((row) =>
        readRoutineRun(row as unknown as WorkItemRow, ''),
      );

    let runs: ScheduledTaskRun[];
    if (!filter.scheduleId) {
      runs = rowsOf(
        "SELECT * FROM work_items WHERE kind = 'routine_run' ORDER BY started_at DESC, id DESC LIMIT ?",
        limit,
      );
    } else if (filter.status) {
      runs = rowsOf(
        `SELECT * FROM work_items WHERE kind = 'routine_run' AND schedule_id = ?
         ORDER BY started_at DESC, id DESC LIMIT ?`,
        filter.scheduleId,
        limit,
      );
    } else {
      const real = rowsOf(
        `SELECT * FROM work_items
         WHERE kind = 'routine_run' AND schedule_id = ? AND status <> 'skipped'
         ORDER BY started_at DESC, id DESC LIMIT ?`,
        filter.scheduleId,
        limit,
      );
      const skipped = rowsOf(
        `SELECT * FROM work_items
         WHERE kind = 'routine_run' AND schedule_id = ? AND status = 'skipped'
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
    return row ? readRoutineRun(row as unknown as WorkItemRow, '') : undefined;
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
    // 语句搬到 `work-items-mutate.ts` 的 `pruneRoutineRows`：同样两池（真实池按 `started_at`、
    // skipped 池按槽位 `COALESCE(scheduled_at, started_at)`）、`kind='routine_run'`、孤儿一并清，阈值不变
    // （D43 / G-46 / D157）。`keep < 0` 仍然什么都不删。
    return pruneRoutineRows(this.db, keepPerSchedule);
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
    routineTaskId:
      row.routine_task_id === null || row.routine_task_id === undefined ? null : String(row.routine_task_id),
    checkRunId: row.check_run_id === null || row.check_run_id === undefined ? null : String(row.check_run_id),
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
    // 同一条口径（S-e / D181）：只有字面量 `continue` 才是继续，其余一律 `fresh`。
    context: String(row.context ?? '') === 'continue' ? 'continue' : 'fresh',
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
