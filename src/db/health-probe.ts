import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../log.js';

const log = createLogger('db');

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
export function probeBotDbHealth(
  db: DatabaseSync,
  file: string,
): { ok: boolean; writable: boolean; ms: number; issue?: string; schemaVersion: number } {
  const started = performance.now();
  const elapsed = () => Math.round((performance.now() - started) * 10) / 10;
  // A closed store connection means *this process* cannot serve, whatever the file looks like. Report it
  // without opening anything: an outside connection would happily answer `ok` for a dead app.
  if (!db.isOpen) {
    return { ok: false, writable: false, ms: elapsed(), issue: 'closed', schemaVersion: 0 };
  }
  // `new DatabaseSync()` creates a missing file, and creating `bot.db` from a health check would be a lie the
  // rest of the platform believes. `file:` URIs cannot be stat'ed; they are never what a live server uses.
  if (!file.startsWith('file:') && !fs.existsSync(file)) {
    log.warn('bot.db 健康检查失败（missing）：文件不存在');
    return { ok: false, writable: false, ms: elapsed(), issue: 'missing', schemaVersion: 0 };
  }
  let probe: DatabaseSync | null = null;
  let schemaVersion = 0;
  try {
    // Read-write on purpose: `BEGIN IMMEDIATE` is what proves the WAL is writable, and a read-only connection
    // would refuse it with "attempt to write a readonly database" — a `readonly` verdict for a healthy file.
    probe = new DatabaseSync(file);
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
export function countInFlightWork(db: DatabaseSync): {
  tasks: number;
  subagents: number;
  schedules: number;
  total: number;
} {
  // 前两个 COUNT 改到 `work_items` 的 assignment / subagent；**第三个不动**：它数的是
  // `scheduled_tasks.running_run_id IS NOT NULL`，不是运行表（§3.2）。
  const row = db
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
export function listStaleRunningCandidates(
  db: DatabaseSync,
  cutoff: number,
  limit: number = STALE_RUNNING_LIST_LIMIT,
): StaleRunningCandidate[] {
  const rows = db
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
