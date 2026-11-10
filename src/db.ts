import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PATHS, ensureDir } from './config.js';
import { createLogger } from './log.js';
import { describeSchedule } from './domain/cron.js';
import type { Decision } from './domain/security.js';
import type { TaskStatus, BoardTask, ScheduleKind, ScheduledRunStatus, ScheduledTask, ScheduledTaskRun, SubagentRun } from './domain/types.js';

const log = createLogger('db');

/**
 * Retention (D43). `audit` is an append-only log and answered approvals are history: both grow forever, and
 * neither is the source of anything. Pending approvals are *never* trimmed here (they expire at start instead).
 */
export const AUDIT_ROWS = 2000;
export const TERMINAL_APPROVALS = 500;
export const SCHEDULE_RUNS_PER_TASK = 50;

/**
 * Our own tables, kept out of `runtime.db` because pi-durable requires one exclusive owner of its
 * storage and because the recall index must be rebuildable on its own.
 */
export class BotDb {
  readonly db: DatabaseSync;

  constructor(file: string = PATHS.botDb) {
    ensureDir(path.dirname(file));
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL');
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
        cost REAL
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
        notified_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS scheduled_task_runs_schedule ON scheduled_task_runs(schedule_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS scheduled_task_runs_status ON scheduled_task_runs(status);

    `);

    this.dropTeamColumns();
    this.migrateCollaborationV2();
  }

  /**
   * v2 collaboration schema (D128).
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
        cost REAL
      );
      CREATE INDEX IF NOT EXISTS subagent_runs_bot ON subagent_runs(bot_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS subagent_runs_parent ON subagent_runs(parent_conversation_id);
    `);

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
           runtime_task_id, depth, progress, result, error, created_at, updated_at, completed_at, turns, cost)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, spec=excluded.spec, priority=excluded.priority,
           status=excluded.status, conversation_id=excluded.conversation_id,
           task_conversation_id=excluded.task_conversation_id,
           runtime_task_id=excluded.runtime_task_id, depth=excluded.depth, progress=excluded.progress,
           result=excluded.result, error=excluded.error, updated_at=excluded.updated_at,
           completed_at=excluded.completed_at, turns=excluded.turns, cost=excluded.cost`,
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
      );
    return task;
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

  listTasks(filter: { botId?: string; status?: TaskStatus | TaskStatus[]; fromBotId?: string; limit?: number } = {}): BoardTask[] {
    // Filtering happens in JS: the board is small, and no SQL predicate is ever assembled from input.
    const rows = this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all() as Record<string, unknown>[];
    const statuses = filter.status ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status]) : undefined;
    const tasks = rows.map(toTask).filter((task) => {
      if (filter.botId && task.toBotId !== filter.botId && task.fromBotId !== filter.botId) return false;
      if (filter.fromBotId && task.fromBotId !== filter.fromBotId) return false;
      if (statuses && !statuses.has(task.status)) return false;
      return true;
    });
    return tasks.slice(0, filter.limit ?? 200);
  }

  countRunning(botId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM tasks WHERE to_bot_id = ? AND status IN ('queued','running')")
      .get(botId) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * The last few work orders this bot executed, as a prompt digest (D128). One line each, conclusion clipped,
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
      '## 近期工单',
      '下面是你最近经手的工单摘要。过程在各自的工单会话里，不在这个主窗口。用户追问时先据此回答；要看执行细节用 get_task(taskId) 或 session_read。',
      ...lines,
    ].join('\n');
  }

  // ------------------------------------------------------------ subagents
  upsertSubagent(run: SubagentRun): SubagentRun {
    this.db
      .prepare(
        `INSERT INTO subagent_runs (
           id, bot_id, parent_conversation_id, subagent_conversation_id, runtime_task_id,
           title, spec, status, progress, result, error, created_at, updated_at, completed_at, turns, cost
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      );
    return run;
  }

  getSubagent(id: string): SubagentRun | undefined {
    const row = this.db.prepare('SELECT * FROM subagent_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? toSubagent(row) : undefined;
  }

  listSubagents(filter: { botId?: string; parentConversationId?: string; status?: TaskStatus | TaskStatus[]; limit?: number } = {}): SubagentRun[] {
    const rows = this.db.prepare('SELECT * FROM subagent_runs ORDER BY created_at DESC').all() as Record<string, unknown>[];
    const statuses = filter.status ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status]) : undefined;
    return rows
      .map(toSubagent)
      .filter((run) => {
        if (filter.botId && run.botId !== filter.botId) return false;
        if (filter.parentConversationId && run.parentConversationId !== filter.parentConversationId) return false;
        if (statuses && !statuses.has(run.status)) return false;
        return true;
      })
      .slice(0, filter.limit ?? 200);
  }

  countRunningSubagents(botId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM subagent_runs WHERE bot_id = ? AND status IN ('queued','running')")
      .get(botId) as { n: number } | undefined;
    return row?.n ?? 0;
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
  upsertScheduledTask(task: Omit<ScheduledTask, 'scheduleSummary'> & { scheduleSummary?: string }): ScheduledTask {
    this.db
      .prepare(
        `INSERT INTO scheduled_tasks (
           id, bot_id, title, prompt, schedule_kind, cron_expr, every_ms, at_ms, timezone,
           enabled, delete_after_run, running_run_id, runtime_task_id, next_run_at,
           last_run_at, last_status, last_result, last_error, run_count, consecutive_failures,
           created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
         ORDER BY next_run_at ASC`,
      )
      .all(nowMs) as Record<string, unknown>[];
    return rows.map(toScheduledTask);
  }

  earliestNextRunAt(): number | null {
    const row = this.db
      .prepare(
        `SELECT MIN(next_run_at) AS next_at FROM scheduled_tasks
         WHERE enabled = 1 AND running_run_id IS NULL AND next_run_at IS NOT NULL`,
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
           started_at, completed_at, turns, cost, result, error, notified_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           worker_conversation_id = excluded.worker_conversation_id,
           runtime_task_id = excluded.runtime_task_id,
           completed_at = excluded.completed_at,
           turns = excluded.turns,
           cost = excluded.cost,
           result = excluded.result,
           error = excluded.error,
           notified_at = excluded.notified_at`,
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
      );
    return this.getScheduledTaskRun(run.id)!;
  }

  getScheduledTaskRun(id: string): ScheduledTaskRun | undefined {
    const row = this.db.prepare('SELECT * FROM scheduled_task_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? toScheduledTaskRun(row) : undefined;
  }

  listScheduledTaskRuns(filter: { scheduleId?: string; botId?: string; status?: ScheduledRunStatus; limit?: number } = {}): ScheduledTaskRun[] {
    const rows = filter.scheduleId
      ? (this.db
          .prepare('SELECT * FROM scheduled_task_runs WHERE schedule_id = ? ORDER BY started_at DESC, id DESC LIMIT ?')
          .all(filter.scheduleId, filter.limit ?? 50) as Record<string, unknown>[])
      : (this.db
          .prepare('SELECT * FROM scheduled_task_runs ORDER BY started_at DESC, id DESC LIMIT ?')
          .all(filter.limit ?? 200) as Record<string, unknown>[]);
    return rows.map(toScheduledTaskRun).filter((run) => {
      if (filter.botId && run.botId !== filter.botId) return false;
      if (filter.status && run.status !== filter.status) return false;
      return true;
    });
  }

  /**
   * Retention (D43): keep at most `keepPerSchedule` terminal runs per scheduled task, plus drop orphan runs
   * whose parent schedule was already removed. Live (`running`) runs are never touched.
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

    const scheduleIds = this.db.prepare('SELECT id FROM scheduled_tasks').all() as { id: string }[];
    for (const { id } of scheduleIds) {
      const res = this.db
        .prepare(
          `DELETE FROM scheduled_task_runs
           WHERE schedule_id = ? AND status <> 'running' AND id NOT IN (
             SELECT id FROM scheduled_task_runs
             WHERE schedule_id = ? AND status <> 'running'
             ORDER BY started_at DESC, id DESC LIMIT ?
           )`,
        )
        .run(id, id, keepPerSchedule);
      removed += Number(res.changes ?? 0);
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
  };
}
