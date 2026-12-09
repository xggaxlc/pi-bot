import type { DatabaseSync } from 'node:sqlite';
import { WORK_HISTORY_PAGE_SIZE, type PagedWorkList, type WorkListCounts } from '../contracts/work.js';
import type { BoardTask, SubagentRun, TaskStatus } from '../domain/types.js';
import { renderPrompt } from '../prompts/render.js';
import {
  EXECUTION_CONVERSATION_SQL as WORK_ITEM_EXECUTION_SQL,
  assignmentByIdSql,
  assignmentCountsSql,
  assignmentListSql,
  assignmentPagedListSql,
  encodeWorkCursor,
  readAssignment,
  readSubagent,
  subagentCountsSql,
  subagentListSql,
  subagentPagedListSql,
  type WorkItemRow,
} from './work-items-read.js';
import {
  setPendingChangeId,
  upsertAssignment,
  upsertSubagentRow,
} from './work-items-mutate.js';
import { BOARD_PAGE, type SqlQuery, type SubagentQuery, type TaskQuery, type WorkPageCursor } from './query-types.js';
import { cachedPrepare } from '../util/db.js';

export { BOARD_PAGE, type SqlQuery, type SubagentQuery, type TaskQuery, type WorkPageCursor } from './query-types.js';

/**
 * A `LIMIT` value is part of the statement text, not a parameter, so it is validated to a non-negative integer here
 * and nowhere else. `Number.isFinite` also rejects the `NaN` a `Number('')` would produce.
 */
function pageSize(limit: number | undefined, fallback: number = BOARD_PAGE): number {
  const value = limit ?? fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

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

export function taskCountsSql(filter: Omit<TaskQuery, 'status' | 'cursor' | 'limit'> = {}): SqlQuery {
  return assignmentCountsSql(filter);
}

export { subagentCountsSql };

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

// ------------------------------------------------------------------ tasks

export function upsertTask(db: DatabaseSync, task: BoardTask): BoardTask {
  // C1-f2 工单 D：读写同一版切到 `work_items`（不双写，方案 §4）。语句在 `work-items-mutate.ts` 的
  // `upsertAssignment`：同一 id 第二次是 **UPDATE**，不是回填的 `ON CONFLICT DO NOTHING`——继续、改进度、
  // 收口全押在这上面。`depth` 不再落列（§3.1）：`parent_work_id` 在写入时按「来源会话对上唯一一行」算好，
  // 读的时候数边。调用方（`work.ts` / `assignment.ts` / `subagent.ts`）一行不改。
  upsertAssignment(db, task);
  return task;
}

/**
 * The token of the direction change still waiting in the work-order session (D55).
 *
 * It is **not** part of `BoardTask` on purpose: the row is serialized to the UI and read by tools, and this token
 * must never reach either. One session, one token.
 */
export function pendingChange(db: DatabaseSync, taskId: string): string | undefined {
  const row = cachedPrepare(db, "SELECT pending_change_id FROM work_items WHERE id = ? AND kind = 'assignment'")
    .get(taskId) as { pending_change_id: string | null } | undefined;
  const token = row?.pending_change_id;
  return token === null || token === undefined || token === '' ? undefined : String(token);
}

export function setPendingChange(db: DatabaseSync, taskId: string, token: string | null): void {
  // 令牌归这一句所有：`upsertAssignment` 的 UPDATE 不碰 `pending_change_id`（D55，一个会话一个令牌）。
  setPendingChangeId(db, taskId, token);
}

export function getTask(db: DatabaseSync, id: string): BoardTask | undefined {
  // `assignmentByIdSql`：`LIMIT 1` 的父链 CTE，顺带算 `depth`（不落列，§3.1）。
  const { sql, params } = assignmentByIdSql(id);
  const row = db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  return row ? readAssignment(row as unknown as WorkItemRow) : undefined;
}

/** Board rows whose harness task id is `runtimeTaskId`. No migration: the column already exists. */
export function tasksByRuntimeId(db: DatabaseSync, runtimeTaskId: string): BoardTask[] {
  // 先取 id 再逐行走 `getTask()`：父链只爬一条（`LIMIT 1` 的种子），`depth` 与看板读到的是同一个数。
  // `idx_work_items_runtime_task_id` 命中通常就一行。
  const ids = cachedPrepare(db, "SELECT id FROM work_items WHERE kind = 'assignment' AND runtime_task_id = ? ORDER BY created_at DESC")
    .all(runtimeTaskId) as unknown as { id: unknown }[];
  const tasks: BoardTask[] = [];
  for (const entry of ids) {
    const task = getTask(db, String(entry.id));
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
export function listTasks(db: DatabaseSync, filter: TaskQuery = {}): BoardTask[] {
  const { sql, params } = taskQuerySql(filter);
  const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
  return rows.map((row) => readAssignment(row as unknown as WorkItemRow));
}

/**
 * The newest board row that ran in `conversationId` — its work-order session, else its executor dm (D53/D131).
 * One indexed lookup for the `whoIs()` fallback, which used to read a page of the board and scan it in JS.
 */
export function taskByConversation(db: DatabaseSync, conversationId: string): BoardTask | undefined {
  const row = cachedPrepare(db, TASK_BY_CONVERSATION_SQL).get(conversationId, conversationId) as
    | Record<string, unknown>
    | undefined;
  return row ? readAssignment(row as unknown as WorkItemRow) : undefined;
}

export function countRunning(db: DatabaseSync, botId: string): number {
  const row = cachedPrepare(db, "SELECT COUNT(*) AS n FROM work_items WHERE kind = 'assignment' AND executor_bot_id = ? AND status IN ('queued','running')",
    )
    .get(botId) as { n: number } | undefined;
  return row?.n ?? 0;
}

/**
 * The last few work orders this bot executed, as a prompt digest (D131). One line each, conclusion clipped,
 * so a dm can answer "what did you just do" without dragging the work-order session into its context.
 */
export function recentWorkDigest(db: DatabaseSync, botId: string, limit = 5): string {
  const rows = cachedPrepare(db, `SELECT id, title, status, result FROM work_items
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

export function upsertSubagent(db: DatabaseSync, run: SubagentRun): SubagentRun {
  // `continue_of` / `round` 只在 INSERT 写：UPDATE 带着同一行走，重写链会让一个过期的副本把链重指（D149）。
  // 语句在 `work-items-mutate.ts` 的 `upsertSubagentRow`（`kind='subagent'`）。
  upsertSubagentRow(db, run);
  return run;
}

export function getSubagent(db: DatabaseSync, id: string): SubagentRun | undefined {
  const row = cachedPrepare(db, "SELECT * FROM work_items WHERE id = ? AND kind = 'subagent'")
    .get(id) as Record<string, unknown> | undefined;
  return row ? readSubagent(row as unknown as WorkItemRow) : undefined;
}

/** Private subagent runs, newest first. Filters pushed down to SQL for the same reason as `listTasks` (D137). */
export function listSubagents(db: DatabaseSync, filter: SubagentQuery = {}): SubagentRun[] {
  const { sql, params } = subagentQuerySql(filter);
  const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
  return rows.map((row) => readSubagent(row as unknown as WorkItemRow));
}

const ACTIVE_WORK_STATUSES: TaskStatus[] = ['queued', 'running'];
const ARCHIVED_WORK_STATUSES: TaskStatus[] = ['completed', 'failed', 'cancelled', 'timeout'];
const ACTIVE_WORK_MAX = 500;

function readWorkCounts(db: DatabaseSync, query: SqlQuery): WorkListCounts {
  const row = db.prepare(query.sql).get(...query.params) as { total?: unknown; active?: unknown } | undefined;
  const total = Math.max(0, Number(row?.total ?? 0));
  const active = Math.max(0, Number(row?.active ?? 0));
  return { total, active, archived: Math.max(0, total - active) };
}

function readPagedWork<T extends { createdAt: number; id: string }, Q extends { status?: TaskStatus | TaskStatus[]; cursor?: WorkPageCursor; limit?: number }>(
  db: DatabaseSync,
  filter: Q,
  countsQuery: SqlQuery,
  listFn: (db: DatabaseSync, query: Q) => T[],
): PagedWorkList<T> {
  const limit = pageSize(filter.limit, WORK_HISTORY_PAGE_SIZE);
  const counts = readWorkCounts(db, countsQuery);
  const { status, cursor, ...scope } = filter;
  if (limit === 0) {
    return {
      active: !status && !cursor ? listFn(db, { ...scope, status: ACTIVE_WORK_STATUSES, limit: ACTIVE_WORK_MAX } as Q) : [],
      items: [],
      nextCursor: null,
      counts,
    };
  }
  const active = !status && !cursor
    ? listFn(db, { ...scope, status: ACTIVE_WORK_STATUSES, limit: ACTIVE_WORK_MAX } as Q)
    : [];
  const plusOne = listFn(db, {
    ...scope,
    status: status ?? ARCHIVED_WORK_STATUSES,
    cursor,
    limit: limit + 1,
  } as Q);
  const hasMore = plusOne.length > limit;
  const items = hasMore ? plusOne.slice(0, limit) : plusOne;
  const last = items[items.length - 1];
  const nextCursor = hasMore && last ? encodeWorkCursor({ createdAt: last.createdAt, id: last.id }) : null;
  return { active, items, nextCursor, counts };
}

function listTasksForPage(db: DatabaseSync, filter: TaskQuery = {}): BoardTask[] {
  const { sql, params } = assignmentPagedListSql(filter);
  const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
  return rows.map((row) => readAssignment(row as unknown as WorkItemRow));
}

function listSubagentsForPage(db: DatabaseSync, filter: SubagentQuery = {}): SubagentRun[] {
  const { sql, params } = subagentPagedListSql(filter);
  const rows = db.prepare(sql).all(...params) as Record<string, unknown>[];
  return rows.map((row) => readSubagent(row as unknown as WorkItemRow));
}

export function listTasksPaged(db: DatabaseSync, filter: TaskQuery = {}): PagedWorkList<BoardTask> {
  const { status: _status, cursor: _cursor, limit: _limit, ...scope } = filter;
  return readPagedWork(db, filter, assignmentCountsSql(scope), listTasksForPage);
}

export function listSubagentsPaged(db: DatabaseSync, filter: SubagentQuery = {}): PagedWorkList<SubagentRun> {
  const { status: _status, cursor: _cursor, limit: _limit, ...scope } = filter;
  return readPagedWork(db, filter, subagentCountsSql(scope), listSubagentsForPage);
}


/** The newest private subagent whose own session is `conversationId` (the `whoIs()` fallback). */
export function subagentByConversation(db: DatabaseSync, conversationId: string): SubagentRun | undefined {
  const row = cachedPrepare(db, SUBAGENT_BY_CONVERSATION_SQL).get(conversationId) as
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
export function subagentContinuedBy(db: DatabaseSync, id: string): SubagentRun | undefined {
  const row = cachedPrepare(db, "SELECT * FROM work_items WHERE kind = 'subagent' AND continue_of = ? ORDER BY created_at DESC LIMIT 1")
    .get(id) as Record<string, unknown> | undefined;
  return row ? readSubagent(row as unknown as WorkItemRow) : undefined;
}

export function countRunningSubagents(db: DatabaseSync, botId: string): number {
  const row = cachedPrepare(db, "SELECT COUNT(*) AS n FROM work_items WHERE kind = 'subagent' AND executor_bot_id = ? AND status IN ('queued','running')",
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
export function referencedConversationIds(db: DatabaseSync, scheduledRunLimit = 5_000): Set<string> {
  const live = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value !== '') live.add(value);
  };
  // 工单两个会话列都算（执行者 DM 与专属工单会话），与今天 `conversation_id` / `task_conversation_id` 同一条。
  const assignments = db
    .prepare("SELECT executor_dm_id, session_conversation_id FROM work_items WHERE kind = 'assignment'")
    .all() as { executor_dm_id: string | null; session_conversation_id: string | null }[];
  for (const row of assignments) {
    add(row.executor_dm_id);
    add(row.session_conversation_id);
  }
  const subagents = db
    .prepare("SELECT session_conversation_id FROM work_items WHERE kind = 'subagent'")
    .all() as { session_conversation_id: string | null }[];
  for (const row of subagents) add(row.session_conversation_id);
  // Same window the legacy prune used: the runs list the UI shows (D43 retention keeps 50 per schedule).
  const runs = db
    .prepare(
      `SELECT session_conversation_id FROM work_items WHERE kind = 'routine_run'
       ORDER BY started_at DESC, id DESC LIMIT ?`,
    )
    .all(pageSize(scheduledRunLimit, 5_000)) as { session_conversation_id: string | null }[];
  for (const row of runs) add(row.session_conversation_id);
  return live;
}

/**
 * Sessions holding this bot's own work — its own assignment sessions (`owner = executor = botId`) and its private
 * subagent sessions (`owner = botId`; a subagent's two bot columns carry the same value) — every row, no `LIMIT`
 * (#799). 「全部停止」 intersects this set with the sessions that actually have running background jobs, so a daemon
 * left by the oldest finished session cannot hide past a history page. Scheduled runs (`routine_run`) and inbound
 * assignments (`owner ≠ botId`) are absent by construction.
 */
export function ownWorkSessionConversationIds(db: DatabaseSync, botId: string): Set<string> {
  const ids = new Set<string>();
  const rows = cachedPrepare(
    db,
    `SELECT DISTINCT session_conversation_id FROM work_items
     WHERE session_conversation_id IS NOT NULL AND session_conversation_id <> ''
       AND ((kind = 'assignment' AND owner_bot_id = ? AND executor_bot_id = ?) OR (kind = 'subagent' AND owner_bot_id = ?))`,
  ).all(botId, botId, botId) as { session_conversation_id: string }[];
  for (const row of rows) ids.add(row.session_conversation_id);
  return ids;
}
