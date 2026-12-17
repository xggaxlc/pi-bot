import type { DatabaseSync } from 'node:sqlite';
import type { BackgroundJobKind, BackgroundJobRecord, BackgroundJobStatus } from '../contracts/background-jobs.js';
import { cachedPrepare } from '../util/db.js';

function toBackgroundJobStatus(raw: unknown): BackgroundJobStatus {
  if (
    raw === 'completed' ||
    raw === 'failed' ||
    raw === 'timeout' ||
    raw === 'cancelled' ||
    raw === 'interrupted'
  ) {
    return raw;
  }
  return 'running';
}

/** Unknown / legacy values read as `shell`: every row written before v16 was a shell command. */
function toBackgroundJobKind(raw: unknown): BackgroundJobKind {
  return raw === 'acp' ? 'acp' : 'shell';
}

export function toBackgroundJob(row: Record<string, unknown>): BackgroundJobRecord {
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    conversationId: String(row.conversation_id),
    kind: toBackgroundJobKind(row.kind),
    acpAgent: String(row.acp_agent ?? ''),
    acpSessionId: String(row.acp_session_id ?? ''),
    label: String(row.label ?? ''),
    command: String(row.command ?? ''),
    envId: String(row.env_id ?? 'local'),
    cwd: String(row.cwd ?? ''),
    daemon: Number(row.daemon ?? 0) === 1,
    notifyOnExit: Number(row.notify_on_exit ?? 1) === 1,
    timeoutSec: Number(row.timeout_sec ?? 14400),
    status: toBackgroundJobStatus(row.status),
    pid: row.pid == null ? null : Number(row.pid),
    pidIdentity: row.pid_identity == null ? null : String(row.pid_identity),
    exitCode: row.exit_code == null ? null : Number(row.exit_code),
    logPath: String(row.log_path ?? ''),
    outputBytes: Number(row.output_bytes ?? 0),
    tailPreview: String(row.tail_preview ?? ''),
    error: String(row.error ?? ''),
    createdAt: Number(row.created_at),
    startedAt: Number(row.started_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    notifiedAt: row.notified_at == null ? null : Number(row.notified_at),
  };
}

export interface InsertBackgroundJobInput {
  id: string;
  botId: string;
  conversationId: string;
  /** Defaults to `shell`; `acp` rows also pass `acpAgent`. */
  kind?: BackgroundJobKind;
  acpAgent?: string;
  label: string;
  command: string;
  envId: string;
  cwd: string;
  daemon: boolean;
  notifyOnExit: boolean;
  timeoutSec: number;
  pid?: number | null;
  pidIdentity?: string | null;
  logPath: string;
  createdAt: number;
  startedAt: number;
}

export function insertBackgroundJob(db: DatabaseSync, input: InsertBackgroundJobInput): BackgroundJobRecord {
  const kind: BackgroundJobKind = input.kind ?? 'shell';
  const acpAgent = input.acpAgent ?? '';
  cachedPrepare(
    db,
    `INSERT INTO background_jobs (
       id, bot_id, conversation_id, kind, acp_agent, acp_session_id, label, command, env_id, cwd,
       daemon, notify_on_exit, timeout_sec, status, pid, pid_identity, exit_code,
       log_path, output_bytes, tail_preview, error, created_at, started_at
     ) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, NULL, ?, 0, '', '', ?, ?)`,
  ).run(
    input.id,
    input.botId,
    input.conversationId,
    kind,
    acpAgent,
    input.label,
    input.command,
    input.envId,
    input.cwd,
    input.daemon ? 1 : 0,
    input.notifyOnExit ? 1 : 0,
    input.timeoutSec,
    input.pid ?? null,
    input.pidIdentity ?? null,
    input.logPath,
    input.createdAt,
    input.startedAt,
  );
  return {
    id: input.id,
    botId: input.botId,
    conversationId: input.conversationId,
    kind,
    acpAgent,
    acpSessionId: '',
    label: input.label,
    command: input.command,
    envId: input.envId,
    cwd: input.cwd,
    daemon: input.daemon,
    notifyOnExit: input.notifyOnExit,
    timeoutSec: input.timeoutSec,
    status: 'running',
    pid: input.pid ?? null,
    pidIdentity: input.pidIdentity ?? null,
    exitCode: null,
    logPath: input.logPath,
    outputBytes: 0,
    tailPreview: '',
    error: '',
    createdAt: input.createdAt,
    startedAt: input.startedAt,
    finishedAt: null,
    notifiedAt: null,
  };
}

export function getBackgroundJob(db: DatabaseSync, id: string): BackgroundJobRecord | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM background_jobs WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? toBackgroundJob(row) : undefined;
}

export function listBackgroundJobs(
  db: DatabaseSync,
  options: {
    conversationId?: string;
    botId?: string;
    status?: BackgroundJobStatus | 'active' | 'all';
    limit?: number;
    offset?: number;
    /**
     * 键集游标：只取排序位于该 (createdAt, id) 之后的行（排序为 created_at DESC, id DESC）。
     * 与 offset 不同，扫描期间前面插入新行也不会导致漏行或重复。仅用于单一状态（如 running）的扫描。
     */
    before?: { createdAt: number; id: string };
  } = {},
): BackgroundJobRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (options.conversationId) {
    clauses.push('conversation_id = ?');
    params.push(options.conversationId);
  }
  if (options.botId) {
    clauses.push('bot_id = ?');
    params.push(options.botId);
  }
  if (options.status && options.status !== 'all') {
    clauses.push('status = ?');
    params.push(options.status === 'active' ? 'running' : options.status);
  }
  if (options.before) {
    clauses.push('(created_at < ? OR (created_at = ? AND id < ?))');
    params.push(options.before.createdAt, options.before.createdAt, options.before.id);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  const offset =
    typeof options.offset === 'number' && Number.isFinite(options.offset) && options.offset > 0
      ? Math.trunc(options.offset)
      : 0;
  const order = "ORDER BY (CASE WHEN status = 'running' THEN 0 ELSE 1 END) ASC, created_at DESC, id DESC";
  const rows = (
    offset > 0
      ? db.prepare(`SELECT * FROM background_jobs ${where} ${order} LIMIT ? OFFSET ?`).all(...params, limit, offset)
      : db.prepare(`SELECT * FROM background_jobs ${where} ${order} LIMIT ?`).all(...params, limit)
  ) as Record<string, unknown>[];
  return rows.map(toBackgroundJob);
}

export function countRunningBackgroundJobs(
  db: DatabaseSync,
  filter: { conversationId?: string; botId?: string } = {},
): number {
  const clauses = ["status = 'running'"];
  const params: string[] = [];
  if (filter.conversationId) {
    clauses.push('conversation_id = ?');
    params.push(filter.conversationId);
  }
  if (filter.botId) {
    clauses.push('bot_id = ?');
    params.push(filter.botId);
  }
  const row = db
    .prepare(`SELECT COUNT(*) AS count FROM background_jobs WHERE ${clauses.join(' AND ')}`)
    .get(...params) as { count?: unknown } | undefined;
  return Number(row?.count ?? 0);
}

export function updateBackgroundJobPid(
  db: DatabaseSync,
  id: string,
  pid: number | null,
  pidIdentity: string | null = null,
): boolean {
  const res = cachedPrepare(
    db,
    "UPDATE background_jobs SET pid = ?, pid_identity = ? WHERE id = ? AND status = 'running'",
  ).run(pid, pidIdentity, id);
  return Number(res.changes ?? 0) > 0;
}

/**
 * Persist the external agent's session id the moment it is known (not only at settle): the UI and the finishing
 * wake both read the row, and a job that dies mid-flight should still say where it ran.
 *
 * `status = 'running'` is the CAS: a job someone already stopped/finished keeps the id it settled with.
 */
export function updateBackgroundJobAcpSession(db: DatabaseSync, id: string, sessionId: string): boolean {
  const trimmed = sessionId.trim();
  if (!trimmed) return false;
  const res = cachedPrepare(
    db,
    "UPDATE background_jobs SET acp_session_id = ? WHERE id = ? AND status = 'running'",
  ).run(trimmed, id);
  return Number(res.changes ?? 0) > 0;
}

export function updateBackgroundJobProgress(
  db: DatabaseSync,
  id: string,
  input: { outputBytes: number; tailPreview: string },
): boolean {
  const res = cachedPrepare(
    db,
    "UPDATE background_jobs SET output_bytes = ?, tail_preview = ? WHERE id = ? AND status = 'running'",
  ).run(input.outputBytes, input.tailPreview, id);
  return Number(res.changes ?? 0) > 0;
}

export function finishBackgroundJob(
  db: DatabaseSync,
  id: string,
  input: {
    status: Exclude<BackgroundJobStatus, 'running'>;
    exitCode: number | null;
    outputBytes: number;
    tailPreview: string;
    error: string;
    finishedAt: number;
  },
): boolean {
  const res = cachedPrepare(
    db,
    `UPDATE background_jobs
     SET status = ?, exit_code = ?, output_bytes = ?, tail_preview = ?, error = ?, finished_at = ?
     WHERE id = ? AND status = 'running'`,
  ).run(
    input.status,
    input.exitCode,
    input.outputBytes,
    input.tailPreview,
    input.error.slice(0, 1000),
    input.finishedAt,
    id,
  );
  return Number(res.changes ?? 0) > 0;
}

export function markBackgroundJobNotified(db: DatabaseSync, id: string, notifiedAt: number): boolean {
  const res = cachedPrepare(
    db,
    'UPDATE background_jobs SET notified_at = ? WHERE id = ? AND notified_at IS NULL',
  ).run(notifiedAt, id);
  return Number(res.changes ?? 0) > 0;
}

export function markAllRunningBackgroundJobsInterrupted(
  db: DatabaseSync,
  error: string,
  finishedAt: number,
  excludeIds?: ReadonlySet<string>,
): BackgroundJobRecord[] {
  db.exec('BEGIN IMMEDIATE');
  try {
    const running = cachedPrepare(db, "SELECT * FROM background_jobs WHERE status = 'running'").all() as Record<
      string,
      unknown
    >[];
    const stale = excludeIds && excludeIds.size > 0
      ? running.filter((row) => !excludeIds.has(String(row.id)))
      : running;
    if (stale.length === 0) {
      db.exec('COMMIT');
      return [];
    }
    const truncatedError = error.slice(0, 1000);
    const updateStmt = cachedPrepare(
      db,
      `UPDATE background_jobs
       SET status = 'interrupted', error = ?, finished_at = ?
       WHERE id = ? AND status = 'running'`,
    );
    for (const row of stale) {
      updateStmt.run(truncatedError, finishedAt, String(row.id));
    }
    db.exec('COMMIT');
    return stale.map((row) => ({
      ...toBackgroundJob(row),
      status: 'interrupted' as const,
      error: truncatedError,
      finishedAt,
    }));
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function deleteBackgroundJobsForBot(
  db: DatabaseSync,
  botId: string,
  createdBefore?: number,
): { count: number; logPaths: string[] } {
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = (
      createdBefore === undefined
        ? cachedPrepare(db, 'SELECT log_path FROM background_jobs WHERE bot_id = ?').all(botId)
        : cachedPrepare(db, 'SELECT log_path FROM background_jobs WHERE bot_id = ? AND created_at < ?').all(
            botId,
            createdBefore,
          )
    ) as { log_path?: unknown }[];
    const res =
      createdBefore === undefined
        ? cachedPrepare(db, 'DELETE FROM background_jobs WHERE bot_id = ?').run(botId)
        : cachedPrepare(db, 'DELETE FROM background_jobs WHERE bot_id = ? AND created_at < ?').run(
            botId,
            createdBefore,
          );
    db.exec('COMMIT');
    const logPaths = rows.map((r) => String(r.log_path ?? '')).filter(Boolean);
    return { count: Number(res.changes ?? 0), logPaths };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getWorkItemLifecycleForSession(
  db: DatabaseSync,
  conversationId: string,
  workItemId?: string,
): { id: string; kind: string; status: string } | undefined {
  try {
    const bySession = cachedPrepare(
      db,
      `SELECT id, kind, status
       FROM work_items
       WHERE session_conversation_id = ?
       ORDER BY created_at DESC, COALESCE(round, 1) DESC, rowid DESC
       LIMIT 1`,
    ).get(conversationId) as { id?: unknown; kind?: unknown; status?: unknown } | undefined;
    if (bySession && typeof bySession.status === 'string') {
      return {
        id: String(bySession.id ?? ''),
        kind: String(bySession.kind ?? ''),
        status: bySession.status,
      };
    }
    if (workItemId) {
      const byId = cachedPrepare(
        db,
        'SELECT id, kind, status FROM work_items WHERE id = ? LIMIT 1',
      ).get(workItemId) as { id?: unknown; kind?: unknown; status?: unknown } | undefined;
      if (byId && typeof byId.status === 'string') {
        return {
          id: String(byId.id ?? ''),
          kind: String(byId.kind ?? ''),
          status: byId.status,
        };
      }
    }
  } catch {
    // work_items table may not exist in lightweight unit-test DB fixtures.
  }
  return undefined;
}

export function pruneFinishedBackgroundJobs(db: DatabaseSync, olderThanMs: number): { count: number; logPaths: string[] } {
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = cachedPrepare(
      db,
      "SELECT log_path FROM background_jobs WHERE status != 'running' AND COALESCE(finished_at, created_at) < ?",
    ).all(olderThanMs) as { log_path?: unknown }[];
    const res = cachedPrepare(
      db,
      "DELETE FROM background_jobs WHERE status != 'running' AND COALESCE(finished_at, created_at) < ?",
    ).run(olderThanMs);
    db.exec('COMMIT');
    const logPaths = rows.map((r) => String(r.log_path ?? '')).filter(Boolean);
    return { count: Number(res.changes ?? 0), logPaths };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
