import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';

/** `bot.db` 的两张表。前者的建表语句是 09-spec §2 的原文，后者是 R-01 补的游标（累积值必须落水位）。 */
export const USAGE_DAILY_TABLE = 'usage_daily';
export const USAGE_CURSOR_TABLE = 'usage_cursor';

/** 模块常量表名拼出的稳定 SQL（运行期恒定；再交给 cachedPrepare）。 */
const USAGE_CURSOR_GET_SQL = `SELECT models, last_entry_id FROM ${USAGE_CURSOR_TABLE} WHERE conversation_id = ?`;
const USAGE_CURSOR_UPSERT_SQL = `INSERT INTO ${USAGE_CURSOR_TABLE} (conversation_id, models, last_entry_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         models = excluded.models, last_entry_id = excluded.last_entry_id, updated_at = excluded.updated_at`;
const USAGE_DAILY_UPSERT_SQL = `INSERT INTO ${USAGE_DAILY_TABLE} (day, bot_id, model, input, output, cache_read, cache_write, cost, calls, estimated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(day, bot_id, model) DO UPDATE SET
         input = input + excluded.input,
         output = output + excluded.output,
         cache_read = cache_read + excluded.cache_read,
         cache_write = cache_write + excluded.cache_write,
         cost = cost + excluded.cost,
         calls = calls + excluded.calls,
         estimated = MAX(estimated, excluded.estimated)`;

/**
 * 建表。`migrate()` 每次 open 都调一遍：`CREATE TABLE IF NOT EXISTS` 让老 `bot.db` 在进程不停的情况下原地补齐，
 * 新库是 no-op，**不需要停机**。
 *
 * 回滚安全：这两张是纯增量表，旧代码不读它们（回滚口径见 09-spec §2：revert 之后
 * `DROP TABLE usage_daily`），与 `work_items_trash` / `thread_index` 同一条口径。
 */
export function createUsageSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_daily (
      day TEXT NOT NULL, bot_id TEXT NOT NULL, model TEXT NOT NULL,
      input INTEGER NOT NULL, output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
      cost REAL NOT NULL, calls INTEGER NOT NULL, estimated INTEGER NOT NULL,
      PRIMARY KEY (day, bot_id, model)
    );
    CREATE TABLE IF NOT EXISTS usage_cursor (
      conversation_id TEXT PRIMARY KEY,
      models TEXT NOT NULL,
      last_entry_id INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

/** 一条要写进 `usage_daily` 的差量。`calls` 由 entry 侧数出来（见 `tallyCalls`）。 */
export interface UsageDeltaRow {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  calls: number;
  estimated: number;
}

export interface UsageQuery {
  /** `bot.db`（`platform.db.db`）。只读。 */
  readonly db: DatabaseSync;
  readonly from: string;
  readonly to: string;
  /** 只筛这一个 Bot；不换分组（行仍是按天）。 */
  readonly botId?: string;
}

/** 一行 SQL 的原始结果（`SUM` 可能给 `NULL`，`REAL` 的 `cost` 只有它可能是小数）。 */
export interface RawUsageDayRow {
  day: string;
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
  cost: number | null;
  calls: number | null;
  estimated: number | null;
}

export function readUsageCursorRow(
  db: DatabaseSync,
  conversationId: string,
): { models?: unknown; last_entry_id?: unknown } | undefined {
  return cachedPrepare(db, USAGE_CURSOR_GET_SQL).get(conversationId) as
    | { models?: unknown; last_entry_id?: unknown }
    | undefined;
}

export function writeUsageCursor(
  db: DatabaseSync,
  conversationId: string,
  models: Record<string, unknown>,
  entryId: number,
  stamp: string,
): void {
  cachedPrepare(db, USAGE_CURSOR_UPSERT_SQL).run(conversationId, JSON.stringify(models), entryId, stamp);
}

function runInImmediateTx(db: DatabaseSync, fn: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function upsertUsageDailyRows(
  db: DatabaseSync,
  day: string,
  botId: string,
  rows: readonly UsageDeltaRow[],
): void {
  const upsert = cachedPrepare(db, USAGE_DAILY_UPSERT_SQL);
  for (const row of rows) {
    upsert.run(
      day,
      botId,
      row.model,
      row.input,
      row.output,
      row.cacheRead,
      row.cacheWrite,
      row.cost,
      row.calls,
      row.estimated,
    );
  }
}

/** 一个 `BEGIN IMMEDIATE`：日表几行 + 游标，要么都算要么都不算（游标推进了而日表没写 = 这段花费永久丢）。 */
export function writeUsageBatch(
  db: DatabaseSync,
  batch: {
    day: string;
    botId: string;
    rows: readonly UsageDeltaRow[];
    conversationId: string;
    models: Record<string, unknown>;
    entryId: number;
    stamp: string;
  },
): void {
  runInImmediateTx(db, () => {
    upsertUsageDailyRows(db, batch.day, batch.botId, batch.rows);
    writeUsageCursor(db, batch.conversationId, batch.models, batch.entryId, batch.stamp);
  });
}

/** 不走 `pi.usage` 游标的单次直记入口（外部 ACP 轮次、记忆蒸馏/风险分类等旁路模型调用）。 */
export function writeDirectUsageBatch(
  db: DatabaseSync,
  batch: {
    day: string;
    botId: string;
    rows: readonly UsageDeltaRow[];
  },
): void {
  if (batch.rows.length === 0) return;
  runInImmediateTx(db, () => {
    upsertUsageDailyRows(db, batch.day, batch.botId, batch.rows);
  });
}

export function queryUsageDailyRows(query: UsageQuery): RawUsageDayRow[] {
  const where = ['day >= ?', 'day <= ?'];
  const params: string[] = [query.from, query.to];
  if (query.botId !== undefined) {
    where.push('bot_id = ?');
    params.push(query.botId);
  }
  return query.db
    .prepare(
      `SELECT day,
         SUM(input) AS input, SUM(output) AS output,
         SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
         SUM(cost) AS cost, SUM(calls) AS calls, MAX(estimated) AS estimated
       FROM ${USAGE_DAILY_TABLE}
       WHERE ${where.join(' AND ')}
       GROUP BY day
       ORDER BY day DESC`,
    )
    .all(...params) as unknown as RawUsageDayRow[];
}
