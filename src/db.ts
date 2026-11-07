import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PATHS, ensureDir } from './config.js';
import { createLogger } from './log.js';
import type { Decision } from './domain/security.js';
import type { TaskStatus, BoardTask } from './domain/types.js';

const log = createLogger('db');

/**
 * Retention (D43). `audit` is an append-only log and answered approvals are history: both grow forever, and
 * neither is the source of anything. Pending approvals are *never* trimmed here (they expire at start instead).
 */
export const AUDIT_ROWS = 2000;
export const TERMINAL_APPROVALS = 500;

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
        worker_conversation_id TEXT,
        announced_answer TEXT,
        announced_status TEXT,
        pending_change_id TEXT,
        worker_message_id TEXT,
        worker_round_submission TEXT,
        worker_rounds INTEGER NOT NULL DEFAULT 0,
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

    `);

    this.dropTeamColumns();
    this.addTaskColumns();
  }

  /**
   * Columns that arrived after `tasks` existed: `worker_conversation_id` (D53) and the announcement pair (D54).
   * `CREATE TABLE IF NOT EXISTS` does not touch an existing table, so existing data dirs get them here. Idempotent: a
   * column is added only when `PRAGMA table_info` does not list it.
   */
  private addTaskColumns(): void {
    const existing = new Set(
      (this.db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((column) => column.name),
    );
    for (const [name, type] of [
      ['worker_conversation_id', 'TEXT'],
      ['announced_answer', 'TEXT'],
      ['announced_status', 'TEXT'],
      ['pending_change_id', 'TEXT'],
      ['worker_message_id', 'TEXT'],
      ['worker_round_submission', 'TEXT'],
      ['worker_rounds', 'INTEGER NOT NULL DEFAULT 0'],
    ] as const) {
      if (existing.has(name)) continue;
      this.db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
      log.info(`added tasks.${name}`);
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
           conversation_id, worker_conversation_id, announced_answer, announced_status,
           runtime_task_id, depth, progress, result, error, created_at, updated_at, completed_at, turns, cost)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, spec=excluded.spec, priority=excluded.priority,
           status=excluded.status, conversation_id=excluded.conversation_id,
           worker_conversation_id=excluded.worker_conversation_id,
           announced_answer=excluded.announced_answer, announced_status=excluded.announced_status,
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
        task.workerConversationId ?? null,
        task.announcedAnswer ?? null,
        task.announcedStatus ?? null,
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
   * The token of the direction change still waiting to be executed (D55, `runtime/work.ts`).
   *
   * It is **not** part of `BoardTask` on purpose: the row is serialized to the UI (REST + SSE) and read by tools, and
   * this token must never reach either. Keeping it behind its own accessor makes the leak impossible by construction
   * rather than a rule someone has to remember.
   */
  pendingChange(taskId: string): string | undefined {
    const row = this.db.prepare('SELECT pending_change_id FROM tasks WHERE id = ?').get(taskId) as
      | { pending_change_id: string | null }
      | undefined;
    const token = row?.pending_change_id;
    return token === null || token === undefined ? undefined : String(token);
  }

  setPendingChange(taskId: string, token: string | null): void {
    this.db.prepare('UPDATE tasks SET pending_change_id = ? WHERE id = ?').run(token, taskId);
  }

  /**
   * The token of the instruction the executor last sent into its own worker (D60), used to withdraw the previous one
   * while it is still queued. Same rule as `pendingChange()`: internal plumbing, never part of `BoardTask`, never
   * serialized to the UI or read by a tool result.
   */
  workerMessage(taskId: string): string | undefined {
    const row = this.db.prepare('SELECT worker_message_id FROM tasks WHERE id = ?').get(taskId) as
      | { worker_message_id: string | null }
      | undefined;
    const token = row?.worker_message_id;
    return token === null || token === undefined ? undefined : String(token);
  }

  setWorkerMessage(taskId: string, token: string | null): void {
    this.db.prepare('UPDATE tasks SET worker_message_id = ? WHERE id = ?').run(token, taskId);
  }

  /**
   * The submission that starts (or started) the task's current background round (D57).
   *
   * Same rule as `pendingChange()`: internal plumbing, not part of `BoardTask`, never serialized to the UI. It is how
   * the suspended assignment knows which round to report and whether that round has ended.
   */
  workerRound(taskId: string): string | undefined {
    const row = this.db.prepare('SELECT worker_round_submission FROM tasks WHERE id = ?').get(taskId) as
      | { worker_round_submission: string | null }
      | undefined;
    const value = row?.worker_round_submission;
    return value === null || value === undefined ? undefined : String(value);
  }

  setWorkerRound(taskId: string, submissionId: string | null): void {
    this.db.prepare('UPDATE tasks SET worker_round_submission = ? WHERE id = ?').run(submissionId, taskId);
  }

  /**
   * How many background rounds this task has started (D57's cap: 5). Internal, like `workerRound()`: the board and the
   * tools only ever see what a task's `progress` line says, never this counter.
   */
  workerRounds(taskId: string): number {
    const row = this.db.prepare('SELECT worker_rounds FROM tasks WHERE id = ?').get(taskId) as
      | { worker_rounds: number | null }
      | undefined;
    return row?.worker_rounds === null || row?.worker_rounds === undefined ? 0 : Number(row.worker_rounds);
  }

  bumpWorkerRounds(taskId: string): number {
    const next = this.workerRounds(taskId) + 1;
    this.db.prepare('UPDATE tasks SET worker_rounds = ? WHERE id = ?').run(next, taskId);
    return next;
  }

  getTask(id: string): BoardTask | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? toTask(row) : undefined;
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
    workerConversationId:
      row.worker_conversation_id === null || row.worker_conversation_id === undefined
        ? undefined
        : String(row.worker_conversation_id),
    announcedAnswer:
      row.announced_answer === null || row.announced_answer === undefined
        ? undefined
        : String(row.announced_answer),
    announcedStatus:
      row.announced_status === null || row.announced_status === undefined
        ? undefined
        : (String(row.announced_status) as TaskStatus),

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
