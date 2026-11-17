import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { PATHS } from './config.js';
import { createLogger } from './log.js';
import type { TaskStatus, BoardTask, ScheduledTask, ScheduledTaskRun, SubagentRun, WorkDecision } from './domain/types.js';
import { openDb, type OpenDbOptions } from './util/db.js';
import { renderPrompt } from './prompts/render.js';
import {
  EXECUTION_CONVERSATION_SQL as WORK_ITEM_EXECUTION_SQL,
  assignmentByIdSql,
  assignmentListSql,
  readAssignment,
  readSubagent,
  subagentListSql,
  type WorkItemRow,
} from './runtime/work-items-read.js';
import { createWorkItemTrashSchema } from './runtime/retention-trash.js';
import { createThreadIndexSchema } from './runtime/thread-index.js';
import { createUsageSchema } from './runtime/usage-ledger.js';
import {
  setPendingChangeId,
  upsertAssignment,
  upsertSubagentRow,
} from './runtime/work-items-mutate.js';
import * as approvalsRepo from './db/approvals.js';
import * as auditRepo from './db/audit.js';
import * as decisionsRepo from './db/decisions.js';
import * as schedulesRepo from './db/schedules.js';
import * as secretRequestsRepo from './db/secret-requests.js';
import * as followUpsRepo from './db/followups.js';
import * as webhooksRepo from './db/webhooks.js';
import type { FollowUpRecord, FollowUpStatus } from './contracts/followup.js';
import type {
  WebhookEndpointRecord,
  WebhookEventRecord,
  WebhookEventStatus,
} from './contracts/webhooks.js';
import type { InsertFollowUpInput } from './db/followups.js';
import type {
  InsertWebhookEndpointInput,
  InsertWebhookEventInput,
  InsertWebhookEventResult,
} from './db/webhooks.js';
import type { SecretRequestRecord } from './contracts/secrets.js';
import type { InsertSecretRequestInput, ResolveSecretRequestResult } from './db/secret-requests.js';
import { TERMINAL_APPROVALS, type ApprovalRequest, type ClaimApprovalResult } from './db/approvals.js';
import { AUDIT_ROWS, type AuditEntry, type AuditInput, type SkillEventEntry, type SkillEventInput } from './db/audit.js';
import type {
  AnswerWorkDecisionResult,
  ClosedByTextDecision,
  InsertWorkDecisionInput,
  WorkDecisionAnswerInput,
} from './db/decisions.js';
import {
  SCHEDULE_RUNS_PER_TASK,
  type ClaimScheduledRunSlotInput,
  type ClaimScheduledRunSlotResult,
  type ScheduledTaskRunFilter,
  type UpsertScheduledTaskInput,
} from './db/schedules.js';

export { TERMINAL_APPROVALS, type ApprovalRequest, type ClaimApprovalResult } from './db/approvals.js';
export { AUDIT_ROWS, type AuditEntry } from './db/audit.js';
export { SCHEDULE_RUNS_PER_TASK, SCHEDULED_RUN_BY_WORKER_SQL } from './db/schedules.js';

const log = createLogger('db');

/** Default page size of the board lists (`listTasks` / `listSubagents`) when the caller passes no `limit`. */
export const BOARD_PAGE = 200;

/**
 * `PRAGMA user_version` this build writes into `bot.db` after `migrate()`.
 *
 * **Bump it with every structural change to `bot.db`** — a table, column or index added, dropped or changed,
 * whether it lands in `migrate()` or in `bootWorkItems()` (which owns `work_items` / `work_ledger_meta` /
 * `work_item_events`). `test/db-schema-version.test.ts` fingerprints the schema of a freshly booted data dir and
 * fails when the fingerprint moves without a bump; `npm run db:schema-snapshot -- --update` records the new one.
 * It is what `/health`'s `migrations.version` reports (G-6): a file stamped *older* than the code is the one state
 * worth alerting on.
 *
 * History (append a line per bump):
 * - 1: everything up to v0.7.1 (the number never moved while tables and columns were added).
 * - 2: fresh installs no longer create `tasks` / `subagent_runs` / `scheduled_task_runs`; the ledger starts at
 *   `phase=cleaned`, and old instances drop those tables at boot once step 7's gates pass (`work-items-boot.ts`).
 * - 3: add `bot_read_watermarks` for cross-device unread sync.
 * - 4: add `secret_requests` metadata table (no secret plaintext ever stored).
 * - 5: add `follow_ups`, `webhook_endpoints`, and `webhook_events` tables; add durable deferred
 *   approval columns and grant lookup indexes on `approvals`.
 */
export const BOT_DB_SCHEMA_VERSION = 5;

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
 * What a board query asks for. Every field is optional and every one is pushed down to `WHERE` (D137) — the board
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
 * test can `EXPLAIN QUERY PLAN` the statement the server really runs (D137).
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
  "SELECT * FROM work_items WHERE kind = 'subagent' AND session_conversation_id = ? ORDER BY created_at DESC, COALESCE(round, 1) DESC, rowid DESC LIMIT 1";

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
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        task_id TEXT,
        call_id TEXT,
        tool TEXT NOT NULL,
        capability TEXT NOT NULL,
        args TEXT NOT NULL,
        args_hash TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        remember INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        decided_by TEXT,
        resolved_at INTEGER,
        consumed_at INTEGER,
        notified_at INTEGER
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

      -- 跨端已读水线：每个 Bot 在服务端保存最新的已读 entry seq，只增不减。
      CREATE TABLE IF NOT EXISTS bot_read_watermarks (
        bot_id TEXT PRIMARY KEY,
        read_seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      -- 凭据请求元数据（仅存请求状态与键名/用途，绝不存凭据明文）。
      CREATE TABLE IF NOT EXISTS secret_requests (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        key_name TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_secret_requests_bot ON secret_requests(bot_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_secret_requests_conv ON secret_requests(conversation_id, created_at);

      -- 轻量一次性会话跟进提醒（不进用户的定时任务列表）。
      CREATE TABLE IF NOT EXISTS follow_ups (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        fire_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        runtime_task_id TEXT,
        created_at INTEGER NOT NULL,
        fired_at INTEGER,
        cancelled_at INTEGER,
        error TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_follow_ups_status_fire ON follow_ups(status, fire_at);
      CREATE INDEX IF NOT EXISTS idx_follow_ups_conv ON follow_ups(conversation_id, status, fire_at);
      CREATE INDEX IF NOT EXISTS idx_follow_ups_bot ON follow_ups(bot_id, created_at);

      -- 外部 Webhook 端点配置（密钥哈希与元数据）。
      CREATE TABLE IF NOT EXISTS webhook_endpoints (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'generic',
        secret_hash TEXT NOT NULL,
        secret_prefix TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_event_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_bot ON webhook_endpoints(bot_id, created_at);

      -- 外部 Webhook 事件收件箱（202 快速入库 + 幂等去重 + 后台串行批处理）。
      CREATE TABLE IF NOT EXISTS webhook_events (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        source TEXT NOT NULL,
        external_event_id TEXT,
        event_type TEXT NOT NULL DEFAULT '',
        headers_json TEXT NOT NULL DEFAULT '{}',
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        batch_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        processed_at INTEGER,
        error TEXT NOT NULL DEFAULT ''
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_events_dedup
        ON webhook_events(bot_id, source, external_event_id)
        WHERE external_event_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_webhook_events_pending
        ON webhook_events(bot_id, status, created_at);

    `);

    this.migrateScheduledDelivery();
    this.migrateDeferredApprovals();
    // P-e 前半（D176）：终态工单 / 分身的回收站（`runtime/retention-trash.ts`）。
    //
    // 纯增量表：旧代码不读它，`IF NOT EXISTS` 让每次 open 都是 no-op。老库第一次启动就在这里补上，不靠另一条迁移。
    createWorkItemTrashSchema(this.db);
    // P-b（D178）：线程索引从 `app.thread-index` 文档挪到 `runtime/thread-index.ts` 的 `thread_index` 表。
    //
    // 同一条口径：纯增量表，旧代码不读它，`IF NOT EXISTS` 让每次 open 都是 no-op。表里的行由文档补齐
    // （`ThreadService.reconcileThreadIndex()`，启动时一次）。
    createThreadIndexSchema(this.db);
    // G-7 / R-01 段 1：`usage_daily` + `usage_cursor`（`runtime/usage-ledger.ts`）。同一条纯增量口径：
    // 旧代码不读这两张表，`IF NOT EXISTS` 让每次 open 都是 no-op。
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
   * 定时任务的结果投递与槽位列（S-a / S-b，D151）。
   *
   * 和 `migrateTurnLimitColumns()` 一样：先 `PRAGMA table_info`，缺列才 `ALTER TABLE … ADD COLUMN`，所以旧
   * `bot.db` 在进程不停的情况下原地升级；新库的 `CREATE TABLE` 已经带着同名列，跑一遍是 no-op。两处定义必须一致。
   *
   * - `scheduled_tasks.deliver` 默认 `'wake'`：列不存在时写下的每一行都是旧行为（先卡片、再叫醒），所以旧计划
   *   升级后语义不变，不需要回填；`create()` 显式写 `'card'`。
   * - 定时运行的槽位列与唯一索引已统一在 `work_items` 中维护（D232 已移除旧三表迁移）。
   */
  private migrateScheduledDelivery(): void {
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
  }

  private migrateDeferredApprovals(): void {
    const approvalColumns = new Set(
      (this.db.prepare('PRAGMA table_info(approvals)').all() as { name: string }[]).map((column) => column.name),
    );
    const additions: Array<[string, string]> = [
      ['call_id', 'TEXT'],
      ['args_hash', "TEXT NOT NULL DEFAULT ''"],
      ['remember', 'INTEGER NOT NULL DEFAULT 0'],
      ['resolved_at', 'INTEGER'],
      ['consumed_at', 'INTEGER'],
      ['notified_at', 'INTEGER'],
    ];
    for (const [column, definition] of additions) {
      if (!approvalColumns.has(column)) {
        this.db.exec(`ALTER TABLE approvals ADD COLUMN ${column} ${definition}`);
        log.info(`added approvals.${column}`);
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS approvals_conv_status ON approvals(conversation_id, status);
      CREATE INDEX IF NOT EXISTS approvals_grant_lookup ON approvals(bot_id, conversation_id, tool, capability, args_hash, status, consumed_at);
    `);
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
   * Board rows, newest first. Every filter is pushed down to `WHERE … ORDER BY created_at DESC LIMIT n` (D137).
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

  /** Private subagent runs, newest first. Filters pushed down to SQL for the same reason as `listTasks` (D137). */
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
   * of the thread index, which is a **visible** change (their history would stop resolving). What changed (D137) is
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
    return approvalsRepo.createApproval(this.db, approval);
  }
  findPendingApprovalByCall(conversationId: string, callId: string): ApprovalRequest | undefined {
    return approvalsRepo.findPendingApprovalByCall(this.db, conversationId, callId);
  }
  decideApproval(id: string, status: 'allowed' | 'denied' | 'expired', by = 'user'): ApprovalRequest | undefined {
    return approvalsRepo.decideApproval(this.db, id, status, by);
  }
  claimApprovalDecision(
    id: string,
    input: { status: 'allowed' | 'denied'; remember: boolean; by: string; now?: number },
  ): ClaimApprovalResult {
    return approvalsRepo.claimApprovalDecision(this.db, id, input);
  }
  revertApprovalPending(id: string): void {
    approvalsRepo.revertApprovalPending(this.db, id);
  }
  consumeApprovalGrant(input: {
    botId: string;
    conversationId: string;
    tool: string;
    capability: string;
    args: Record<string, unknown>;
    now?: number;
  }): ApprovalRequest | undefined {
    return approvalsRepo.consumeApprovalGrant(this.db, input);
  }
  claimResolvedBatchForNotification(conversationId: string, now = Date.now()): ApprovalRequest[] {
    return approvalsRepo.claimResolvedBatchForNotification(this.db, conversationId, now);
  }
  unmarkApprovalsNotified(ids: string[]): void {
    approvalsRepo.unmarkApprovalsNotified(this.db, ids);
  }
  releasePendingApprovalsForConversation(conversationId: string, now = Date.now()): ApprovalRequest[] {
    return approvalsRepo.releasePendingApprovalsForConversation(this.db, conversationId, now);
  }
  hasPendingApprovalsForConversation(conversationId: string): boolean {
    return approvalsRepo.hasPendingApprovalsForConversation(this.db, conversationId);
  }
  getApproval(id: string): ApprovalRequest | undefined {
    return approvalsRepo.getApproval(this.db, id);
  }
  listApprovals(status?: string): ApprovalRequest[] {
    return approvalsRepo.listApprovals(this.db, status);
  }
  pruneTerminalApprovals(keep = TERMINAL_APPROVALS): number {
    return approvalsRepo.pruneTerminalApprovals(this.db, keep);
  }
  expirePendingApprovals(): number {
    return approvalsRepo.expirePendingApprovals(this.db);
  }

  // ------------------------------------------------------------------ audit
  recordSkillEvent(entry: SkillEventInput): void {
    auditRepo.recordSkillEvent(this.db, entry);
  }
  listSkillEvents(botId: string, limit = 20): SkillEventEntry[] {
    return auditRepo.listSkillEvents(this.db, botId, limit);
  }
  audit(entry: AuditInput): void {
    auditRepo.audit(this.db, entry);
  }
  pruneAudit(keep = AUDIT_ROWS): number {
    return auditRepo.pruneAudit(this.db, keep);
  }
  listAudit(limit = 200): AuditEntry[] {
    return auditRepo.listAudit(this.db, limit);
  }

  // --------------------------------------------------------- scheduled tasks
  upsertScheduledTask(task: UpsertScheduledTaskInput): ScheduledTask {
    return schedulesRepo.upsertScheduledTask(this.db, task);
  }
  getScheduledTask(id: string): ScheduledTask | undefined {
    return schedulesRepo.getScheduledTask(this.db, id);
  }
  listScheduledTasks(filter: { botId?: string; enabledOnly?: boolean } = {}): ScheduledTask[] {
    return schedulesRepo.listScheduledTasks(this.db, filter);
  }
  listDueScheduledTasks(nowMs: number): ScheduledTask[] {
    return schedulesRepo.listDueScheduledTasks(this.db, nowMs);
  }
  listOverlappingScheduledTasks(nowMs: number): ScheduledTask[] {
    return schedulesRepo.listOverlappingScheduledTasks(this.db, nowMs);
  }
  earliestNextRunAt(): number | null {
    return schedulesRepo.earliestNextRunAt(this.db);
  }
  countRunningSchedules(botId: string): number {
    return schedulesRepo.countRunningSchedules(this.db, botId);
  }
  countRunningScheduledTasks(): number {
    return schedulesRepo.countRunningScheduledTasks(this.db);
  }
  setCheckRunId(scheduleId: string, checkRunId: string | null): boolean {
    return schedulesRepo.setCheckRunId(this.db, scheduleId, checkRunId);
  }
  setRoutineTaskId(scheduleId: string, routineTaskId: string | null, options: { claimOnly?: boolean } = {}): boolean {
    return schedulesRepo.setRoutineTaskId(this.db, scheduleId, routineTaskId, options);
  }
  deleteScheduledTask(id: string): boolean {
    return schedulesRepo.deleteScheduledTask(this.db, id);
  }
  deleteScheduledTasksByBot(botId: string): number {
    return schedulesRepo.deleteScheduledTasksByBot(this.db, botId);
  }
  upsertScheduledTaskRun(run: ScheduledTaskRun): ScheduledTaskRun {
    return schedulesRepo.upsertScheduledTaskRun(this.db, run);
  }
  insertScheduledTaskRunIfSlotFree(run: ScheduledTaskRun): boolean {
    return schedulesRepo.insertScheduledTaskRunIfSlotFree(this.db, run);
  }
  scheduledRunBySlot(scheduleId: string, scheduledAt: number): ScheduledTaskRun | undefined {
    return schedulesRepo.scheduledRunBySlot(this.db, scheduleId, scheduledAt);
  }
  claimScheduledRunSlot(input: ClaimScheduledRunSlotInput): ClaimScheduledRunSlotResult {
    return schedulesRepo.claimScheduledRunSlot(this.db, input);
  }
  getScheduledTaskRun(id: string): ScheduledTaskRun | undefined {
    return schedulesRepo.getScheduledTaskRun(this.db, id);
  }
  setScheduledRunNotify(id: string, notify: boolean): void {
    schedulesRepo.setScheduledRunNotify(this.db, id, notify);
  }
  listScheduledTaskRuns(filter: ScheduledTaskRunFilter = {}): ScheduledTaskRun[] {
    return schedulesRepo.listScheduledTaskRuns(this.db, filter);
  }
  scheduledRunByWorkerConversation(conversationId: string): ScheduledTaskRun | undefined {
    return schedulesRepo.scheduledRunByWorkerConversation(this.db, conversationId);
  }
  pruneScheduledTaskRuns(keepPerSchedule = SCHEDULE_RUNS_PER_TASK): number {
    return schedulesRepo.pruneScheduledTaskRuns(this.db, keepPerSchedule);
  }

  // ------------------------------------------------- work decisions + progress rate (C1-d)
  insertWorkDecision(row: InsertWorkDecisionInput): void {
    decisionsRepo.insertWorkDecision(this.db, row);
  }
  getWorkDecision(progressId: string): WorkDecision | undefined {
    return decisionsRepo.getWorkDecision(this.db, progressId);
  }
  supersedeWorkDecisions(workId: string, keepProgressId: string): number {
    return decisionsRepo.supersedeWorkDecisions(this.db, workId, keepProgressId);
  }
  closeOpenDecisionsAnsweredByText(parentConversationId: string): ClosedByTextDecision[] {
    return decisionsRepo.closeOpenDecisionsAnsweredByText(this.db, parentConversationId);
  }
  answerWorkDecision(progressId: string, answer: WorkDecisionAnswerInput): AnswerWorkDecisionResult | undefined {
    return decisionsRepo.answerWorkDecision(this.db, progressId, answer);
  }
  clearWorkDecisionAnswer(progressId: string): void {
    decisionsRepo.clearWorkDecisionAnswer(this.db, progressId);
  }
  deleteWorkDecision(progressId: string): void {
    decisionsRepo.deleteWorkDecision(this.db, progressId);
  }
  lastProgressAt(bucket: string): number | undefined {
    return decisionsRepo.lastProgressAt(this.db, bucket);
  }
  markProgressAt(bucket: string, at: number): void {
    decisionsRepo.markProgressAt(this.db, bucket, at);
  }

  // --------------------------------------------------- bot read watermarks
  getReadWatermark(botId: string): number | undefined {
    const row = this.db
      .prepare('SELECT read_seq FROM bot_read_watermarks WHERE bot_id = ?')
      .get(botId) as { read_seq: number } | undefined;
    return row ? Number(row.read_seq) : undefined;
  }

  listReadWatermarks(): Record<string, number> {
    const rows = this.db
      .prepare('SELECT bot_id, read_seq FROM bot_read_watermarks')
      .all() as { bot_id: string; read_seq: number }[];
    const marks: Record<string, number> = {};
    for (const row of rows) {
      marks[String(row.bot_id)] = Number(row.read_seq);
    }
    return marks;
  }

  /**
   * Monotonically advance one bot's read watermark (`MAX(existing, seq)`).
   * Returns `changed: true` only when a row was inserted or `read_seq` moved forward.
   */
  advanceReadWatermark(
    botId: string,
    seq: number,
    now: number = Date.now(),
  ): { readSeq: number; updatedAt: number; changed: boolean } {
    const normalized = Number.isFinite(seq) ? Math.max(0, Math.trunc(seq)) : 0;
    const existing = this.db
      .prepare('SELECT read_seq, updated_at FROM bot_read_watermarks WHERE bot_id = ?')
      .get(botId) as { read_seq: number; updated_at: number } | undefined;
    if (existing && Number(existing.read_seq) >= normalized) {
      return {
        readSeq: Number(existing.read_seq),
        updatedAt: Number(existing.updated_at),
        changed: false,
      };
    }
    this.db
      .prepare(
        `INSERT INTO bot_read_watermarks (bot_id, read_seq, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(bot_id) DO UPDATE SET
           read_seq = MAX(bot_read_watermarks.read_seq, excluded.read_seq),
           updated_at = CASE
             WHEN excluded.read_seq > bot_read_watermarks.read_seq THEN excluded.updated_at
             ELSE bot_read_watermarks.updated_at
           END`,
      )
      .run(botId, normalized, now);
    const saved = this.db
      .prepare('SELECT read_seq, updated_at FROM bot_read_watermarks WHERE bot_id = ?')
      .get(botId) as { read_seq: number; updated_at: number };
    return {
      readSeq: Number(saved.read_seq),
      updatedAt: Number(saved.updated_at),
      changed: true,
    };
  }

  // ------------------------------------------------------- secret requests
  insertSecretRequest(input: InsertSecretRequestInput): SecretRequestRecord {
    return secretRequestsRepo.insertSecretRequest(this.db, input);
  }

  getSecretRequest(id: string): SecretRequestRecord | undefined {
    return secretRequestsRepo.getSecretRequest(this.db, id);
  }

  resolveSecretRequest(
    id: string,
    status: 'provided' | 'declined',
    resolvedAt: number,
  ): ResolveSecretRequestResult {
    return secretRequestsRepo.resolveSecretRequest(this.db, id, status, resolvedAt);
  }

  revertSecretRequestPending(id: string): void {
    secretRequestsRepo.revertSecretRequestPending(this.db, id);
  }

  deleteSecretRequestsForBot(botId: string, createdBefore?: number): number {
    return secretRequestsRepo.deleteSecretRequestsForBot(this.db, botId, createdBefore);
  }

  // ------------------------------------------------------- follow-ups
  insertFollowUp(input: InsertFollowUpInput): FollowUpRecord {
    return followUpsRepo.insertFollowUp(this.db, input);
  }

  getFollowUp(id: string): FollowUpRecord | undefined {
    return followUpsRepo.getFollowUp(this.db, id);
  }

  listFollowUps(options: { conversationId?: string; botId?: string; status?: FollowUpStatus; limit?: number } = {}): FollowUpRecord[] {
    return followUpsRepo.listFollowUps(this.db, options);
  }

  setFollowUpRuntimeTaskId(id: string, runtimeTaskId: string | null, options: { claimOnly?: boolean } = {}): boolean {
    return followUpsRepo.setFollowUpRuntimeTaskId(this.db, id, runtimeTaskId, options);
  }

  markFollowUpFired(id: string, firedAt: number): boolean {
    return followUpsRepo.markFollowUpFired(this.db, id, firedAt);
  }

  markFollowUpCancelled(id: string, cancelledAt: number): boolean {
    return followUpsRepo.markFollowUpCancelled(this.db, id, cancelledAt);
  }

  markFollowUpFailed(id: string, error: string, at: number): boolean {
    return followUpsRepo.markFollowUpFailed(this.db, id, error, at);
  }

  cancelPendingFollowUpsForConversation(conversationId: string, cancelledAt: number): FollowUpRecord[] {
    return followUpsRepo.cancelPendingFollowUpsForConversation(this.db, conversationId, cancelledAt);
  }

  deleteFollowUpsForBot(botId: string, createdBefore?: number): number {
    return followUpsRepo.deleteFollowUpsForBot(this.db, botId, createdBefore);
  }

  // ------------------------------------------------------- webhooks
  insertWebhookEndpoint(input: InsertWebhookEndpointInput): WebhookEndpointRecord {
    return webhooksRepo.insertWebhookEndpoint(this.db, input);
  }

  getWebhookEndpoint(id: string): WebhookEndpointRecord | undefined {
    return webhooksRepo.getWebhookEndpoint(this.db, id);
  }

  listWebhookEndpoints(botId?: string): WebhookEndpointRecord[] {
    return webhooksRepo.listWebhookEndpoints(this.db, botId);
  }

  updateWebhookEndpoint(
    id: string,
    patch: { name?: string; source?: string; enabled?: boolean; updatedAt: number },
  ): WebhookEndpointRecord | undefined {
    return webhooksRepo.updateWebhookEndpoint(this.db, id, patch);
  }

  touchWebhookEndpointLastEvent(id: string, at: number): void {
    webhooksRepo.touchWebhookEndpointLastEvent(this.db, id, at);
  }

  deleteWebhookEndpoint(id: string): boolean {
    return webhooksRepo.deleteWebhookEndpoint(this.db, id);
  }

  insertWebhookEvent(input: InsertWebhookEventInput): InsertWebhookEventResult {
    return webhooksRepo.insertWebhookEvent(this.db, input);
  }

  listWebhookEvents(botId: string, options: { status?: WebhookEventStatus; limit?: number } = {}): WebhookEventRecord[] {
    return webhooksRepo.listWebhookEvents(this.db, botId, options);
  }

  listBotsWithPendingWebhooks(): string[] {
    return webhooksRepo.listBotsWithPendingWebhooks(this.db);
  }

  claimWebhookBatch(botId: string, newBatchId: string, limit = 10): { batchId: string; events: WebhookEventRecord[] } | undefined {
    return webhooksRepo.claimWebhookBatch(this.db, botId, newBatchId, limit);
  }

  markWebhookBatchProcessed(batchId: string, processedAt: number): number {
    return webhooksRepo.markWebhookBatchProcessed(this.db, batchId, processedAt);
  }

  markWebhookBatchFailed(batchId: string, error: string, processedAt: number): number {
    return webhooksRepo.markWebhookBatchFailed(this.db, batchId, error, processedAt);
  }

  markPendingWebhooksFailedForBot(botId: string, error: string, at: number): number {
    return webhooksRepo.markPendingWebhooksFailedForBot(this.db, botId, error, at);
  }

  deleteWebhooksForBot(botId: string, createdBefore?: number): number {
    return webhooksRepo.deleteWebhooksForBot(this.db, botId, createdBefore);
  }
}
