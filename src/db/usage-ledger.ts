import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';

/** `bot.db` 的用量表：`usage_daily` 记每日汇总，`usage_cursor` 是 `pi.usage` 水位，`acp_usage_cursor` 是外部 ACP 会话累计基线。 */
export const USAGE_DAILY_TABLE = 'usage_daily';
export const USAGE_CURSOR_TABLE = 'usage_cursor';
export const ACP_USAGE_CURSOR_TABLE = 'acp_usage_cursor';

/** 模块常量表名拼出的稳定 SQL（运行期恒定；再交给 cachedPrepare）。 */
const USAGE_CURSOR_GET_SQL = `SELECT models, last_entry_id FROM ${USAGE_CURSOR_TABLE} WHERE conversation_id = ?`;
const USAGE_CURSOR_UPSERT_SQL = `INSERT INTO ${USAGE_CURSOR_TABLE} (conversation_id, models, last_entry_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         models = excluded.models, last_entry_id = excluded.last_entry_id, updated_at = excluded.updated_at`;
const ACP_USAGE_CURSOR_GET_SQL = `SELECT input, output, cache_read, cache_write FROM ${ACP_USAGE_CURSOR_TABLE}
       WHERE agent_id = ? AND conversation_id = ? AND session_id = ?`;
const ACP_USAGE_CURSOR_UPSERT_SQL = `INSERT INTO ${ACP_USAGE_CURSOR_TABLE}
       (agent_id, conversation_id, session_id, input, output, cache_read, cache_write, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, conversation_id, session_id) DO UPDATE SET
         input = excluded.input,
         output = excluded.output,
         cache_read = excluded.cache_read,
         cache_write = excluded.cache_write,
         updated_at = excluded.updated_at`;
const ACP_USAGE_CURSOR_BUMP_SQL = `UPDATE ${ACP_USAGE_CURSOR_TABLE}
       SET input = input + ?, output = output + ?, cache_read = cache_read + ?, cache_write = cache_write + ?, updated_at = ?
       WHERE agent_id = ? AND conversation_id = ? AND session_id = ?`;
const USAGE_DAILY_UPSERT_SQL = `INSERT INTO ${USAGE_DAILY_TABLE} (day, bot_id, model, input, output, cache_read, cache_write, cost, calls, estimated)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0)
       ON CONFLICT(day, bot_id, model) DO UPDATE SET
         input = input + excluded.input,
         output = output + excluded.output,
         cache_read = cache_read + excluded.cache_read,
         cache_write = cache_write + excluded.cache_write,
         calls = calls + excluded.calls`;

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
    CREATE TABLE IF NOT EXISTS acp_usage_cursor (
      agent_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      input INTEGER NOT NULL,
      output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (agent_id, conversation_id, session_id)
    );
  `);
}

/**
 * 一条要写进 `usage_daily` 的差量。`calls` 由 entry 侧数出来（见 `tallyCalls`）。
 * `cost` / `estimated` 两列仍留在表里（见 `createUsageSchema`），写入恒为 0，不参与差量。
 */
export interface UsageDeltaRow {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  calls: number;
}

export interface UsageQuery {
  /** `bot.db`（`platform.db.db`）。只读。 */
  readonly db: DatabaseSync;
  readonly from: string;
  readonly to: string;
  /** 只筛这一个 Bot；不换分组（行仍是按天）。 */
  readonly botId?: string;
}

/** 一组求和后的原始数字（`SUM` 可能给 `NULL`）。 */
export interface RawUsageSumRow {
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
  calls: number | null;
}

/** 按天的一行 SQL 原始结果。 */
export interface RawUsageDayRow extends RawUsageSumRow {
  day: string;
}

/** 按 Bot 排名的一行 SQL 原始结果。 */
export interface RawUsageBotRow extends RawUsageSumRow {
  bot_id: string;
}

/** 按供应商/模型排名的一行 SQL 原始结果（`model` 就是库里存的 `供应商/模型` 字符串，不拆）。 */
export interface RawUsageModelRow extends RawUsageSumRow {
  model: string;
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
      row.calls,
    );
  }
}

/** 一个 `BEGIN IMMEDIATE`：日表几行 + 游标，要么都算要么都不算（游标推进了而日表没写 = 这段用量永久丢）。 */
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

/** 把一轮 `usage_update` 的增量补进已存在的 `acp_usage_cursor`；没有游标时 UPDATE 命中 0 行，不新建。 */
export interface AcpUsageCursorBump {
  agentId: string;
  conversationId: string;
  sessionId: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  stamp: string;
}

/**
 * 不走 `pi.usage` 游标的单次直记入口（如 `usage_update` 外部 ACP 轮次、记忆蒸馏/风险分类等旁路模型调用）。
 *
 * `acpCursorBump` 只对**已有**累计基线的会话生效：同一事务里把这轮 token 加进游标，下一轮
 * `prompt_response` 做差时就不会把这一段再算一遍。纯 `usage_update` 会话没有基线，UPDATE 不命中，不新建游标。
 */
export function writeDirectUsageBatch(
  db: DatabaseSync,
  batch: {
    day: string;
    botId: string;
    rows: readonly UsageDeltaRow[];
    acpCursorBump?: AcpUsageCursorBump;
  },
): void {
  if (batch.rows.length === 0) return;
  runInImmediateTx(db, () => {
    upsertUsageDailyRows(db, batch.day, batch.botId, batch.rows);
    if (batch.acpCursorBump) {
      const bump = batch.acpCursorBump;
      cachedPrepare(db, ACP_USAGE_CURSOR_BUMP_SQL).run(
        bump.input,
        bump.output,
        bump.cacheRead,
        bump.cacheWrite,
        bump.stamp,
        bump.agentId,
        bump.conversationId,
        bump.sessionId,
      );
    }
  });
}

export interface AcpUsageBaseline {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export const ACP_USAGE_TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
export type AcpUsageTokenField = (typeof ACP_USAGE_TOKEN_FIELDS)[number];

export interface AcpCumulativeUsageWriteResult {
  delta: AcpUsageBaseline;
  previous?: AcpUsageBaseline;
  nextBaseline: AcpUsageBaseline;
  decreasedFields: AcpUsageTokenField[];
}

function nonNegBaselineInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * 原子写入一次会话累计型 ACP 用量（`PromptResponse.usage`）：
 * 读 `acp_usage_cursor` 做字段级差量，若某字段低于基线则该字段记 0 且基线不往下降，并在同一 `BEGIN IMMEDIATE` 里推进基线与 `usage_daily`。
 */
export function writeAcpCumulativeUsageBatch(
  db: DatabaseSync,
  batch: {
    day: string;
    botId: string;
    model: string;
    agentId: string;
    conversationId: string;
    sessionId: string;
    current: AcpUsageBaseline;
    calls: number;
    stamp: string;
  },
): AcpCumulativeUsageWriteResult {
  let result: AcpCumulativeUsageWriteResult = {
    delta: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    nextBaseline: { ...batch.current },
    decreasedFields: [],
  };
  runInImmediateTx(db, () => {
    const existing = cachedPrepare(db, ACP_USAGE_CURSOR_GET_SQL).get(
      batch.agentId,
      batch.conversationId,
      batch.sessionId,
    ) as { input?: unknown; output?: unknown; cache_read?: unknown; cache_write?: unknown } | undefined;

    const previous: AcpUsageBaseline | undefined = existing
      ? {
          input: nonNegBaselineInt(existing.input),
          output: nonNegBaselineInt(existing.output),
          cacheRead: nonNegBaselineInt(existing.cache_read),
          cacheWrite: nonNegBaselineInt(existing.cache_write),
        }
      : undefined;

    const delta: AcpUsageBaseline = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const nextBaseline: AcpUsageBaseline = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const decreasedFields: AcpUsageTokenField[] = [];

    for (const field of ACP_USAGE_TOKEN_FIELDS) {
      const cur = batch.current[field];
      const prev = previous?.[field];
      if (prev === undefined) {
        delta[field] = cur;
        nextBaseline[field] = cur;
      } else if (cur >= prev) {
        delta[field] = cur - prev;
        nextBaseline[field] = cur;
      } else {
        delta[field] = 0;
        nextBaseline[field] = prev;
        decreasedFields.push(field);
      }
    }

    const row: UsageDeltaRow = {
      model: batch.model,
      ...delta,
      calls: batch.calls,
    };
    if (row.calls !== 0 || ACP_USAGE_TOKEN_FIELDS.some((field) => row[field] !== 0)) {
      upsertUsageDailyRows(db, batch.day, batch.botId, [row]);
    }

    cachedPrepare(db, ACP_USAGE_CURSOR_UPSERT_SQL).run(
      batch.agentId,
      batch.conversationId,
      batch.sessionId,
      nextBaseline.input,
      nextBaseline.output,
      nextBaseline.cacheRead,
      nextBaseline.cacheWrite,
      batch.stamp,
    );

    result = {
      delta,
      ...(previous ? { previous } : {}),
      nextBaseline,
      decreasedFields,
    };
  });
  return result;
}

/** 按天 / 按 Bot / 按模型三条读共用的窗口条件：`day` 闭区间 + 可选 `bot_id` 筛选。 */
function usageWindowWhere(query: UsageQuery): { where: string; params: string[] } {
  const where = ['day >= ?', 'day <= ?'];
  const params: string[] = [query.from, query.to];
  if (query.botId !== undefined) {
    where.push('bot_id = ?');
    params.push(query.botId);
  }
  return { where: where.join(' AND '), params };
}

export function queryUsageDailyRows(query: UsageQuery): RawUsageDayRow[] {
  const { where, params } = usageWindowWhere(query);
  return query.db
    .prepare(
      `SELECT day,
         SUM(input) AS input, SUM(output) AS output,
         SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
         SUM(calls) AS calls
       FROM ${USAGE_DAILY_TABLE}
       WHERE ${where}
       GROUP BY day
       ORDER BY day DESC`,
    )
    .all(...params) as unknown as RawUsageDayRow[];
}

/**
 * 窗口内按 `bot_id` 求和（排名用）。WHERE 与按天那条相同；SQL 先按总 token 降序、`bot_id` 升序给一个
 * 稳定顺序，rank 的最终排序由 runtime 层在算出派生值后复核一遍（同一口径）。
 */
export function queryUsageByBotRows(query: UsageQuery): RawUsageBotRow[] {
  const { where, params } = usageWindowWhere(query);
  return query.db
    .prepare(
      `SELECT bot_id,
         SUM(input) AS input, SUM(output) AS output,
         SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
         SUM(calls) AS calls
       FROM ${USAGE_DAILY_TABLE}
       WHERE ${where}
       GROUP BY bot_id
       ORDER BY (SUM(input) + SUM(output) + SUM(cache_read) + SUM(cache_write)) DESC, bot_id ASC`,
    )
    .all(...params) as unknown as RawUsageBotRow[];
}

/** 窗口内按 `model` 求和（排名用）。`model` 是库里存的 `供应商/模型` 原样字符串，不拆开再拼。 */
export function queryUsageByModelRows(query: UsageQuery): RawUsageModelRow[] {
  const { where, params } = usageWindowWhere(query);
  return query.db
    .prepare(
      `SELECT model,
         SUM(input) AS input, SUM(output) AS output,
         SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write,
         SUM(calls) AS calls
       FROM ${USAGE_DAILY_TABLE}
       WHERE ${where}
       GROUP BY model
       ORDER BY (SUM(input) + SUM(output) + SUM(cache_read) + SUM(cache_write)) DESC, model ASC`,
    )
    .all(...params) as unknown as RawUsageModelRow[];
}
