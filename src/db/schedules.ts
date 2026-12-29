import type { DatabaseSync } from 'node:sqlite';
import { describeSchedule } from '../domain/cron.js';
import {
  scheduledDeliveryOf,
  type ModelRef,
  type ScheduleKind,
  type ScheduledContext,
  type ScheduledDelivery,
  type ScheduledRunStatus,
  type ScheduledTask,
  type ScheduledTaskRun,
  type ThinkingLevel,
} from '../domain/types.js';
import { readRoutineRun, type WorkItemRow } from './work-items-read.js';
import {
  deleteRoutineRow,
  deleteRoutineRowsOfBot,
  deleteRoutineRowsOfSchedule,
  insertRoutineRowIfSlotFree,
  pruneRoutineRows,
  upsertRoutineRow,
} from './work-items-mutate.js';
import { cachedPrepare } from '../util/db.js';

const VALID_THINKING_LEVELS = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
} as const satisfies Record<ThinkingLevel, true>;

function parseScheduledModel(row: Record<string, unknown>): ModelRef | undefined {
  const provider = typeof row.model_provider === 'string' ? row.model_provider.trim() : '';
  const modelId = typeof row.model_id === 'string' ? row.model_id.trim() : '';
  return provider && modelId ? { provider, modelId } : undefined;
}

function parseScheduledThinking(raw: unknown): ThinkingLevel | undefined {
  return typeof raw === 'string' && Object.hasOwn(VALID_THINKING_LEVELS, raw)
    ? (raw as ThinkingLevel)
    : undefined;
}

/**
 * How many terminal runs **per pool** one scheduled task keeps (`pruneScheduledTaskRuns`): real runs
 * (`completed` / `failed` / `timeout` / `cancelled`) and `skipped` slots each get their own window (G-46 / D157).
 */
export const SCHEDULE_RUNS_PER_TASK = 50;

/** `scheduledRunByWorkerConversation()` — the cron half of the `whoIs()` fallback. */
export const SCHEDULED_RUN_BY_WORKER_SQL =
  "SELECT * FROM work_items WHERE kind = 'routine_run' AND session_conversation_id = ? ORDER BY started_at DESC, id DESC LIMIT 1";

export function toScheduledTask(row: Record<string, unknown>): ScheduledTask {
  const kind = String(row.schedule_kind) as ScheduleKind;
  const cronExpr = String(row.cron_expr ?? '');
  const everyMs = row.every_ms === null || row.every_ms === undefined ? null : Number(row.every_ms);
  const atMs = row.at_ms === null || row.at_ms === undefined ? null : Number(row.at_ms);
  const timezone = String(row.timezone ?? 'UTC');
  const model = parseScheduledModel(row);
  const rawModelName = typeof row.model_name === 'string' ? row.model_name.trim() : '';
  const modelName = model && rawModelName ? rawModelName : undefined;
  const thinkingLevel = parseScheduledThinking(row.thinking_level);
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
    // 旧库 / 旧行上的任何意外值都读成 `wake`——那正是这一列不存在时的行为。`if_needed` 是 D220 的第三档。
    deliver: scheduledDeliveryOf(String(row.deliver ?? '')) ?? 'wake',
    // 同一条口径（S-e / D181）：只有字面量 `continue` 才是继续，其余一律 `fresh`。
    context: String(row.context ?? '') === 'continue' ? 'continue' : 'fresh',
    ...(model ? { model } : {}),
    ...(modelName ? { modelName } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

/**
 * `ORDER BY started_at DESC, id DESC` in JS, for the one reader that merges two pool queries back into a single
 * newest-first list (`listScheduledTaskRuns`, G-46 / D157). Plain string compare, not `localeCompare`: that is SQLite's
 * default `BINARY` collation, and the `id` tiebreak only exists to keep the order stable (ids are random `shortId()`s).
 */
export function newestRunFirst(a: ScheduledTaskRun, b: ScheduledTaskRun): number {
  if (a.startedAt !== b.startedAt) return b.startedAt - a.startedAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

export type UpsertScheduledTaskInput = Omit<ScheduledTask, 'scheduleSummary' | 'deliver' | 'context'> & {
  scheduleSummary?: string;
  deliver?: ScheduledDelivery;
  /** 缺省 = `fresh`（列不存在时的行为）。`update` 传 `existing.context`，所以只有创建能改它。 */
  context?: ScheduledContext;
};

export interface ClaimScheduledRunSlotInput {
  run: ScheduledTaskRun;
  nextRunAt: number | null;
  enabled: boolean;
  now: number;
}

export type ClaimScheduledRunSlotResult =
  | { claimed: true; run: ScheduledTaskRun; schedule: ScheduledTask }
  | { claimed: false; run: ScheduledTaskRun };

export interface ScheduledTaskRunFilter {
  scheduleId?: string;
  botId?: string;
  status?: ScheduledRunStatus;
  limit?: number;
}

/**
 * `deliver` / `context` 是可选的（D151 / D181）：不知道这两件事的调用方（测试夹具、旧路径）写下的行就是
 * `'wake'` + `'fresh'`，与这两列不存在时每一行的含义完全一致。只有 `SchedulerService.create()` 显式传值。
 */
export function upsertScheduledTask(db: DatabaseSync, task: UpsertScheduledTaskInput): ScheduledTask {
  const modelProvider = task.model?.provider?.trim() || null;
  const modelId = task.model?.modelId?.trim() || null;
  const hasModel = Boolean(modelProvider && modelId);
  const modelName = hasModel && task.modelName?.trim() ? task.modelName.trim() : null;
  const thinkingLevel = task.thinkingLevel ? parseScheduledThinking(task.thinkingLevel) ?? null : null;

  cachedPrepare(db, `INSERT INTO scheduled_tasks (
       id, bot_id, title, prompt, schedule_kind, cron_expr, every_ms, at_ms, timezone,
       enabled, delete_after_run, deliver, context, running_run_id, runtime_task_id, routine_task_id, check_run_id,
       model_provider, model_id, model_name, thinking_level, next_run_at,
       last_run_at, last_status, last_result, last_error, run_count, consecutive_failures,
       created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
       model_provider = excluded.model_provider,
       model_id = excluded.model_id,
       model_name = excluded.model_name,
       thinking_level = excluded.thinking_level,
       next_run_at = excluded.next_run_at,
       last_run_at = excluded.last_run_at,
       last_status = excluded.last_status,
       last_result = excluded.last_result,
       last_error = excluded.last_error,
       run_count = excluded.run_count,
       consecutive_failures = excluded.consecutive_failures,
       updated_at = excluded.updated_at`,
  ).run(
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
    // D220：三档原样写；不认识的值（旧调用方 / 夹具没传）按 `wake` 写，与这一列不存在时的含义一致。
    scheduledDeliveryOf(task.deliver) ?? 'wake',
    task.context === 'continue' ? 'continue' : 'fresh',
    task.runningRunId ?? null,
    task.runtimeTaskId ?? null,
    task.routineTaskId ?? null,
    task.checkRunId ?? null,
    hasModel ? modelProvider : null,
    hasModel ? modelId : null,
    modelName,
    thinkingLevel,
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
  return getScheduledTask(db, task.id)!;
}

export function getScheduledTask(db: DatabaseSync, id: string): ScheduledTask | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? toScheduledTask(row) : undefined;
}

export function listScheduledTasks(
  db: DatabaseSync,
  filter: { botId?: string; enabledOnly?: boolean } = {},
): ScheduledTask[] {
  const rows = cachedPrepare(db, 'SELECT * FROM scheduled_tasks ORDER BY enabled DESC, COALESCE(next_run_at, 9999999999999) ASC, created_at DESC')
    .all() as Record<string, unknown>[];
  return rows.map(toScheduledTask).filter((item) => {
    if (filter.botId && item.botId !== filter.botId) return false;
    if (filter.enabledOnly && !item.enabled) return false;
    return true;
  });
}

export function listDueScheduledTasks(db: DatabaseSync, nowMs: number): ScheduledTask[] {
  const rows = cachedPrepare(db, `SELECT * FROM scheduled_tasks
       WHERE enabled = 1 AND running_run_id IS NULL AND next_run_at IS NOT NULL AND next_run_at <= ?
       ORDER BY next_run_at ASC, id ASC`)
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
export function listOverlappingScheduledTasks(db: DatabaseSync, nowMs: number): ScheduledTask[] {
  const rows = cachedPrepare(db, `SELECT * FROM scheduled_tasks
       WHERE enabled = 1 AND running_run_id IS NOT NULL AND next_run_at IS NOT NULL AND next_run_at <= ?
       ORDER BY next_run_at ASC, id ASC`)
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
export function earliestNextRunAt(db: DatabaseSync): number | null {
  const row = cachedPrepare(db, `SELECT MIN(next_run_at) AS next_at FROM scheduled_tasks
       WHERE enabled = 1 AND next_run_at IS NOT NULL`,
    )
    .get() as { next_at: number | null } | undefined;
  return row?.next_at === null || row?.next_at === undefined ? null : Number(row.next_at);
}

export function countRunningSchedules(db: DatabaseSync, botId: string): number {
  const row = cachedPrepare(db, 'SELECT COUNT(*) AS n FROM scheduled_tasks WHERE bot_id = ? AND running_run_id IS NOT NULL')
    .get(botId) as { n: number } | undefined;
  return row?.n ?? 0;
}

/**
 * How many scheduled runs are executing **right now, across every bot** — the `MAX_CONCURRENT_SCHEDULED_RUNS` gauge.
 *
 * 检查也算一个名额（S-f / D182）：`watch` 到点先跑检查，如果它不占位，四只 `watch` 就能同时把四个模型拉起来。
 * 同一个计划同时跑主运行 + 检查时只算一个（按计划计，不按模型调用计）——与旧口径同一个粒度。
 */
export function countRunningScheduledTasks(db: DatabaseSync): number {
  const row = cachedPrepare(db, 'SELECT COUNT(*) AS n FROM scheduled_tasks WHERE running_run_id IS NOT NULL OR check_run_id IS NOT NULL')
    .get() as { n: number } | undefined;
  return row?.n ?? 0;
}

/**
 * 记下这只计划正在跑的那一次**检查**（S-f / D182）。与 `setRoutineTaskId` 同形：`null` = 放掉名额。
 */
export function setCheckRunId(db: DatabaseSync, scheduleId: string, checkRunId: string | null): boolean {
  const res = cachedPrepare(db, 'UPDATE scheduled_tasks SET check_run_id = ? WHERE id = ?').run(checkRunId, scheduleId);
  return Number(res.changes ?? 0) > 0;
}

/**
 * 记下这只计划的 `app.routine`（S-d）。**缓存列，不是真值**：认领靠 `inspect()`，这一列只让 `pause` / `delete`
 * 找得到该 abort 哪一只。`claimOnly` 用在 `wait` 相位里补写自己（只在空着时写，不覆盖别人先写的）。
 */
export function setRoutineTaskId(
  db: DatabaseSync,
  scheduleId: string,
  routineTaskId: string | null,
  options: { claimOnly?: boolean } = {},
): boolean {
  const sql = options.claimOnly
    ? "UPDATE scheduled_tasks SET routine_task_id = ? WHERE id = ? AND (routine_task_id IS NULL OR routine_task_id = '')"
    : 'UPDATE scheduled_tasks SET routine_task_id = ? WHERE id = ?';
  const res = cachedPrepare(db, sql).run(routineTaskId, scheduleId);
  return Number(res.changes ?? 0) > 0;
}

export function deleteScheduledTask(db: DatabaseSync, id: string): boolean {
  deleteRoutineRowsOfSchedule(db, id);
  const res = cachedPrepare(db, 'DELETE FROM scheduled_tasks WHERE id = ?').run(id);
  return Number(res.changes ?? 0) > 0;
}

export function deleteScheduledTasksByBot(db: DatabaseSync, botId: string): number {
  deleteRoutineRowsOfBot(db, botId);
  const res = cachedPrepare(db, 'DELETE FROM scheduled_tasks WHERE bot_id = ?').run(botId);
  return Number(res.changes ?? 0);
}

export function upsertScheduledTaskRun(db: DatabaseSync, run: ScheduledTaskRun): ScheduledTaskRun {
  // 语句在 `work-items-mutate.ts` 的 `upsertRoutineRow`（`kind='routine_run'`，`meta` 只放 `trigger`，
  // `delivered_at` ← `notified_at`，`created_at` 首插用 `started_at` 此后不变）。
  const written = upsertRoutineRow(db, run);
  if (!written) {
    // 槽位 `(schedule_id, scheduled_at)` 已被**另一行**占着。今天这条会撞 `idx_scheduled_task_runs_slot` 的
    // UNIQUE 约束抛错；写模块把它做成返回值（槽位冲突不能吃成「成功」），这里必须把它再抛出去——
    // 返回一行其实没写进去的结果会让调用方以为运行已经在册。
    throw new Error(
      `定时任务的执行槽位已被占用：schedule_id=${run.scheduleId} scheduled_at=${run.scheduledAt ?? 'null'}（行 id ${run.id} 没写进去）`,
    );
  }
  return getScheduledTaskRun(db, run.id)!;
}

/**
 * Write one run row **only if its `(schedule_id, scheduled_at)` slot is free** (S-b / D151).
 *
 * Used for both halves of the slot claim: the `running` row of a scheduled launch, and the `skipped` row of a slot
 * that was not run. `INSERT OR IGNORE` turns the unique slot index into a boolean: `true` = this call created the row,
 * `false` = the slot was already recorded (a replay, a second resolve of the same tick, a double reconcile). A manual
 * trigger writes `scheduledAt: null`, which the partial index excludes, so it always gets a fresh row.
 */
export function insertScheduledTaskRunIfSlotFree(db: DatabaseSync, run: ScheduledTaskRun): boolean {
  // `ON CONFLICT DO NOTHING`（主键与槽位索引都算「没写进去」），与今天 `INSERT OR IGNORE` 同语义：
  // `true` = 这次调用创建了这一行，`false` = 槽位（或 id）已经有人占了。
  return insertRoutineRowIfSlotFree(db, run);
}

/** The run that claimed `(scheduleId, scheduledAt)`, if any — the inverse lookup of the slot index. */
export function scheduledRunBySlot(
  db: DatabaseSync,
  scheduleId: string,
  scheduledAt: number,
): ScheduledTaskRun | undefined {
  const row = cachedPrepare(db, "SELECT * FROM work_items WHERE kind = 'routine_run' AND schedule_id = ? AND scheduled_at = ?")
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
export function claimScheduledRunSlot(
  db: DatabaseSync,
  input: ClaimScheduledRunSlotInput,
): ClaimScheduledRunSlotResult {
  // 事务结构不动（读槽位 → 插运行行 → 改计划）：C1-f2 只把「运行行」那一半换成 `work_items`
  // （`insertScheduledTaskRunIfSlotFree` / `scheduledRunBySlot` / `deleteRoutineRow`），`scheduled_tasks` 的
  // UPDATE 留在计划表上——计划不搬（规格 §2）。
  db.exec('BEGIN IMMEDIATE');
  try {
    const scheduledAt = input.run.scheduledAt ?? null;
    const existing = scheduledAt === null ? undefined : scheduledRunBySlot(db, input.run.scheduleId, scheduledAt);
    if (existing) {
      // The slot is already claimed — by a concurrent tick, or by a process that inserted the run and died before
      // advancing `next_run_at`. Advance the plan **only if it is still pointing at this slot** (the conditional
      // `WHERE`), and never touch `running_run_id`: the winner owns it.
      cachedPrepare(db, `UPDATE scheduled_tasks
         SET next_run_at = ?, enabled = ?, updated_at = ?
         WHERE id = ? AND next_run_at = ?`).run(input.nextRunAt ?? null, input.enabled ? 1 : 0, input.now, input.run.scheduleId, scheduledAt);
      db.exec('COMMIT');
      return { claimed: false, run: existing };
    }

    // The unique index is still the real guard: if another process slipped in between our SELECT and INSERT, the
    // insert is ignored and we fall through to the “already claimed” answer instead of creating a second task.
    const inserted = insertScheduledTaskRunIfSlotFree(db, input.run);
    if (!inserted) {
      const winner = scheduledAt === null ? undefined : scheduledRunBySlot(db, input.run.scheduleId, scheduledAt);
      db.exec('COMMIT');
      return { claimed: false, run: winner ?? input.run };
    }
    const updated = cachedPrepare(db, `UPDATE scheduled_tasks
         SET next_run_at = ?, enabled = ?, running_run_id = ?, runtime_task_id = NULL,
             last_status = 'running', updated_at = ?
         WHERE id = ?`)
      .run(input.nextRunAt ?? null, input.enabled ? 1 : 0, input.run.id, input.now, input.run.scheduleId);
    if (Number(updated.changes ?? 0) === 0) {
      // No such plan any more: the run row we just wrote is an orphan, so put it back to the way it was.
      deleteRoutineRow(db, input.run.id);
      db.exec('COMMIT');
      return { claimed: false, run: input.run };
    }
    db.exec('COMMIT');
    return {
      claimed: true,
      run: getScheduledTaskRun(db, input.run.id)!,
      schedule: getScheduledTask(db, input.run.scheduleId)!,
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function getScheduledTaskRun(db: DatabaseSync, id: string): ScheduledTaskRun | undefined {
  const row = cachedPrepare(db, "SELECT * FROM work_items WHERE id = ? AND kind = 'routine_run'")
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
export function listScheduledTaskRuns(
  db: DatabaseSync,
  filter: ScheduledTaskRunFilter = {},
): ScheduledTaskRun[] {
  const limit = filter.limit ?? (filter.scheduleId ? 50 : 200);
  const rowsOf = (sql: string, ...params: (string | number)[]) =>
    (db.prepare(sql).all(...params) as Record<string, unknown>[]).map((row) =>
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
export function scheduledRunByWorkerConversation(
  db: DatabaseSync,
  conversationId: string,
): ScheduledTaskRun | undefined {
  const row = cachedPrepare(db, SCHEDULED_RUN_BY_WORKER_SQL).get(conversationId) as Record<string, unknown> | undefined;
  return row ? readRoutineRun(row as unknown as WorkItemRow, '') : undefined;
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
export function pruneScheduledTaskRuns(db: DatabaseSync, keepPerSchedule = SCHEDULE_RUNS_PER_TASK): number {
  // 语句搬到 `work-items-mutate.ts` 的 `pruneRoutineRows`：同样两池（真实池按 `started_at`、
  // skipped 池按槽位 `COALESCE(scheduled_at, started_at)`）、`kind='routine_run'`、孤儿一并清，阈值不变
  // （D43 / G-46 / D157）。`keep < 0` 仍然什么都不删。
  return pruneRoutineRows(db, keepPerSchedule);
}

/**
 * D220：一行定时运行的 `meta.notify`（`routine_complete` 的结构化结果）。`upsertScheduledTaskRun` 永不改 `meta`，
 * 所以 `watch` 的检查行要靠这一个窄写口；主运行的那一份由终态写（`applyWorkStatus` 的 `notify`）一起写。
 */
export function setScheduledRunNotify(db: DatabaseSync, id: string, notify: boolean): void {
  cachedPrepare(db, "UPDATE work_items SET meta = json_set(COALESCE(meta, '{}'), '$.notify', json(?)) WHERE id = ? AND kind = 'routine_run'",
  ).run(notify ? 'true' : 'false', id);
}
