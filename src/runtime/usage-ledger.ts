/**
 * G-7 用量账本（R-01 段 1）：一次 run 结束时，把该会话 `pi.usage` 的**增量**记进 `usage_daily` 的当天行。
 *
 * 规格：`docs/specs/remaining-work-plan.md` §2（G-7）与 `docs/archive/refactor/09-spec-g7-g13.md` §2。**这一刀只有
 * 骨架**：建表 + 差量函数 + 单测。挂三个 run 结束点是段 2 / 段 3（`settleAssignmentRun` / `settleRoutine` / DM 轮末），
 * `GET /api/usage` 是 R-02。
 *
 * 为什么必须自带游标：pi-durable **没有** usage 事件流，只有会话级累积文档 `UsageDoc`（`pi.usage`，键
 * `provider/modelId`，压缩调用的花费也在里面）。所以采集只能是「这次读到的累积值 − 上次读到的累积值」，水位落在
 * `usage_cursor`。同一次 commit 之后再读，差量恒为 0 —— 幂等就是这么来的，不靠 entry 区间去猜。
 *
 * `UsageDoc` 的 fork 语义是 `initial`（`dist/harness/usage.js`）：fork 出来的会话从空账开始，所以拿父会话的
 * 花费去重算不会发生。
 *
 * 三条口径写歪了就会出事：
 *
 * 1. **负差量不入账**：`replace` / 回滚 / 压缩重写会把累积值改小。把负数照加进日表就是「今天的用量被抹掉」，
 *    而且抹多少取决于重写了几次。只 warn、跳过该 model 桶、游标照常推进（09-spec §2）。
 * 2. **`tools` 桶不进表**：09-spec §2 已定。工具用量没有模型身份，`usage_daily` 的主键里没有它的位置。
 * 3. **`estimated` 是「这一天里只要有一笔不是实报就 1」**：pi-durable 的 `addUsage` **不刷新** `totalFromProvider`，
 *    所以桶上这个标记天然是「这个桶至今有没有估算过」；日表行再取 `MAX(estimated, 本次)`，同一天同一模型只要
 *    估算过一次就保持 1。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ConversationId, Cursor, EntryId, Tx } from '@earendil-works/pi-durable';
import { UsageDoc } from '@earendil-works/pi-durable';
import { isValidTimezone, resolveDefaultTimezone } from '../domain/cron.js';
import { createLogger } from '../log.js';
import { conversationIdOf } from './ids.js';

const log = createLogger('usage');

/** `bot.db` 的两张表。前者的建表语句是 09-spec §2 的原文，后者是 R-01 补的游标（累积值必须落水位）。 */
export const USAGE_DAILY_TABLE = 'usage_daily';
export const USAGE_CURSOR_TABLE = 'usage_cursor';

/** 一次 entry 扫描读多少条。正常情况下一次 run 只有几条到几十条，分页只为压缩重写之后的几千条兜底。 */
const ENTRY_PAGE = 200;

/** 计进日表的四个 token 列（`reasoning` 已含在 `output` 里、`cacheWrite1h` 已含在 `cacheWrite` 里，都不另算）。 */
const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

/**
 * 建表。`migrate()` 每次 open 都调一遍：`CREATE TABLE IF NOT EXISTS` 让老 `bot.db` 在进程不停的情况下原地补齐，
 * 新库是 no-op，**不需要停机**。
 *
 * **不 bump `BOT_DB_SCHEMA_VERSION`**：这两张是纯增量表，旧代码不读它们（回滚口径见 09-spec §2：revert 之后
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

/** 表里的五行数字 + `estimated`。差量与写回都在这上面做。 */
interface Counters {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  estimated: number;
}

/** 一条要写进 `usage_daily` 的差量。`calls` 由 entry 侧数出来（见 {@link tallyCalls}）。 */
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

export interface UsageDeltaResult {
  /** 当天行落的 `YYYY-MM-DD`（按 `timezone` 切）。 */
  day: string;
  timezone: string;
  /** 真的入账的行（差量或 `calls` 非零）。负差量跳过的桶不在这里。 */
  rows: UsageDeltaRow[];
  /** 负差量跳过的 model 桶（每一个已经 warn 过一行）。 */
  skipped: string[];
  /** 本次读到的水位（会话最后一条 entry），已写回游标。 */
  entryId: number;
}

export interface UsageDeltaInput {
  /** `bot.db`；`usage_daily` / `usage_cursor` 都在这里，不放 `runtime.db`（09-spec §2）。 */
  readonly db: DatabaseSync;
  /** 这次 run 的提交事务。只读 `pi.usage`，**不**改它。 */
  readonly tx: Tx;
  readonly conversationId: string;
  /** 日表按 Bot 分行。调用方知道（DM / 工单 / 定时都能落到同一张表），这里不反查。 */
  readonly botId: string;
  readonly now?: number;
  /** 默认 `resolveDefaultTimezone()`；API 把同一个名字带回去（R-02）。 */
  readonly timezone?: string;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function objectOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** `pi.usage` 的一个桶 → 表里那几列。缺字段一律 0（provider 可以只报一部分）。 */
function countersOf(usage: unknown): Counters {
  const record = objectOf(usage);
  const cost = objectOf(record['cost']);
  return {
    input: num(record['input']),
    output: num(record['output']),
    cacheRead: num(record['cacheRead']),
    cacheWrite: num(record['cacheWrite']),
    cost: num(cost['total']),
    // 字段名核实见拆单文档 §2.1：`cost.total` 是「供应商实报，否则目录估价」，`totalFromProvider` 就是「这一笔是不是实报」。
    estimated: cost['totalFromProvider'] === true ? 0 : 1,
  };
}

/** `YYYY-MM-DD`，按 `timezone` 切（不是 UTC 日期：跨零点的那一轮要落在用户看到的那一天）。 */
export function usageDayOf(ms: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  return `${value('year')}-${value('month')}-${value('day')}`;
}

interface UsageCursor {
  /** 上次读到的整份 `pi.usage.models`（`provider/modelId` → `Usage`）。 */
  models: Record<string, unknown>;
  lastEntryId: number;
  /** `models` 解不出来。见 {@link readCursor}。 */
  corrupt?: boolean;
}

/**
 * 读游标。`models` 解不出来时**不**当成空表：那样会把整份累积值再入一次账（这段花费直接乘二）。返回
 * `corrupt: true`，调用方只把当前累积值当新基线写回去、不入账。
 */
function readCursor(db: DatabaseSync, conversationId: string): UsageCursor | undefined {
  const row = db
    .prepare(`SELECT models, last_entry_id FROM ${USAGE_CURSOR_TABLE} WHERE conversation_id = ?`)
    .get(conversationId) as { models?: unknown; last_entry_id?: unknown } | undefined;
  if (row === undefined) return undefined;
  const lastEntryId = typeof row.last_entry_id === 'number' ? row.last_entry_id : 0;
  try {
    return { models: objectOf(JSON.parse(String(row.models ?? '{}'))), lastEntryId };
  } catch {
    log.warn(`usage cursor is not JSON, so this batch is not posted: conversation=${conversationId}`);
    return { models: {}, lastEntryId, corrupt: true };
  }
}

interface CallTally {
  /** 每个 `provider/modelId` 桶有几条助手响应（entry 上自带模型名，与 `pi.usage` 的键同格式）。 */
  calls: Map<string, number>;
  /** `pi.compaction` entry 的条数。压缩调用没有模型身份，归属规则见 {@link recordUsageDelta}。 */
  compactions: number;
}

/**
 * 数 `(from, to]` 里可计费的 entry：`calls` = **助手响应次数**（不是会话数，09-spec §2 的判据①）。
 *
 * 助手响应按 entry 自带的 `provider` / `model` 归桶，和 `recordUsage` 拼键的方式一致；压缩条目单独数
 * （`pi.compaction` 只带 `reason`，没有模型）。压缩**重试**掉了的尝试只有花费、没有 entry，所以这里会少算
 * ——一个桶的 `calls` 因此是「至少」。
 */
async function tallyCalls(tx: Tx, conversationId: ConversationId, from: number, to: number): Promise<CallTally> {
  const calls = new Map<string, number>();
  let compactions = 0;
  if (to <= from) return { calls, compactions };
  let cursor: Cursor | undefined;
  for (;;) {
    const page = await tx.scanEntries(
      { conversationId, order: 'ascending', minEntryId: (from + 1) as EntryId, maxEntryId: to as EntryId },
      ENTRY_PAGE,
      cursor,
    );
    for (const record of page.items) {
      if (record.kind === 'pi.compaction') compactions += 1;
      for (const message of record.model ?? []) {
        const fields = objectOf(message);
        if (fields['role'] !== 'assistant') continue;
        const provider = typeof fields['provider'] === 'string' ? fields['provider'] : '';
        const model = typeof fields['model'] === 'string' ? fields['model'] : '';
        if (!provider || !model) continue;
        const key = `${provider}/${model}`;
        calls.set(key, (calls.get(key) ?? 0) + 1);
      }
    }
    if (page.next === undefined) break;
    cursor = page.next;
  }
  return { calls, compactions };
}

/**
 * 压缩调用归哪个 model 桶：先看本批花费，再看 token 增量。
 *
 * 压缩用的是本会话的模型（`harness/compaction.js` 的 `completeSimple(model, …)`，模型名不进 entry），所以
 * 「本批花费最大的桶」在真机上就是它。同一个 Bot 的日内合计不受影响；按 model 分行时，只有在「压缩模型与
 * 响应模型不同」的配置下才可能偏桶。
 */
function biggestSpender(deltas: Map<string, UsageDeltaRow>): string | undefined {
  let best: string | undefined;
  let bestCost = 0;
  let bestTokens = 0;
  for (const [model, row] of deltas) {
    const tokens = row.input + row.output + row.cacheRead + row.cacheWrite;
    if (row.cost > bestCost) {
      best = model;
      bestCost = row.cost;
      bestTokens = tokens;
    } else if (row.cost === bestCost && row.cost > 0 && tokens > bestTokens) {
      best = model;
      bestTokens = tokens;
    }
  }
  if (best !== undefined) return best;
  // 只报了 token 的免费模型：退回 token 增量最大的桶。
  for (const [model, row] of deltas) {
    const tokens = row.input + row.output + row.cacheRead + row.cacheWrite;
    if (tokens > bestTokens) {
      best = model;
      bestTokens = tokens;
    }
  }
  return best;
}

function writeCursor(
  db: DatabaseSync,
  conversationId: string,
  models: Record<string, unknown>,
  entryId: number,
  stamp: string,
): void {
  db.prepare(
    `INSERT INTO ${USAGE_CURSOR_TABLE} (conversation_id, models, last_entry_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         models = excluded.models, last_entry_id = excluded.last_entry_id, updated_at = excluded.updated_at`,
  ).run(conversationId, JSON.stringify(models), entryId, stamp);
}

/** 一个 `BEGIN IMMEDIATE`：日表几行 + 游标，要么都算要么都不算（游标推进了而日表没写 = 这段花费永久丢）。 */
function writeBatch(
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
  const upsert = db.prepare(
    `INSERT INTO ${USAGE_DAILY_TABLE} (day, bot_id, model, input, output, cache_read, cache_write, cost, calls, estimated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(day, bot_id, model) DO UPDATE SET
         input = input + excluded.input,
         output = output + excluded.output,
         cache_read = cache_read + excluded.cache_read,
         cache_write = cache_write + excluded.cache_write,
         cost = cost + excluded.cost,
         calls = calls + excluded.calls,
         estimated = MAX(estimated, excluded.estimated)`,
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of batch.rows) {
      upsert.run(
        batch.day,
        batch.botId,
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
    writeCursor(db, batch.conversationId, batch.models, batch.entryId, batch.stamp);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * 一次 run 结束时的差量入账。**在跑这次 run 的那个 commit 里调用**（`tx` 由调用方给）：只读 `pi.usage`，写的是
 * `bot.db`，不改 `runtime.db` 的任何文档。**不要包在调用方自己的 `bot.db` 事务里**（整段自带 `BEGIN IMMEDIATE`）。
 *
 * 幂等键是游标：同一份累积值读第二遍差量恒为 0，所以重放（同一 run 的收尾跑两次）不会把 `calls` 与四个 token
 * 列再加一遍。
 *
 * 负差量只 warn、该桶不入账、游标照常推进：`replace` / 回滚 / 压缩重写会把累积值改小，照加会把当天已有的行
 * 抹掉。压缩调用（`pi.compaction`）的条数归到本批花费最大的桶（见 {@link biggestSpender}）。
 */
export async function recordUsageDelta(input: UsageDeltaInput): Promise<UsageDeltaResult> {
  const cid = conversationIdOf(input.conversationId);
  const timezone =
    input.timezone !== undefined && isValidTimezone(input.timezone)
      ? input.timezone.trim()
      : resolveDefaultTimezone();
  const now = input.now ?? Date.now();
  const day = usageDayOf(now, timezone);
  const stamp = new Date(now).toISOString();
  const cursor = readCursor(input.db, input.conversationId);

  // 只读：这一笔花费是 pi-durable 在写响应的那次 commit 里累加进 `pi.usage` 的，这里不改那个文档。
  const models = objectOf(objectOf(await input.tx.doc(UsageDoc, cid))['models']);
  const latest = await input.tx.latestEntryId(cid);
  const entryId = latest === undefined ? 0 : Number(latest);

  if (cursor?.corrupt === true) {
    // 上次的游标读不出来：只把当前累积值当新基线写回去，这一批不入账（见 `readCursor`）。
    writeCursor(input.db, input.conversationId, models, entryId, stamp);
    return { day, timezone, rows: [], skipped: [], entryId };
  }

  const tally = await tallyCalls(input.tx, cid, cursor?.lastEntryId ?? 0, entryId);

  const deltas = new Map<string, UsageDeltaRow>();
  const skipped: string[] = [];
  // 并集：文档里的桶（这一轮花过钱的）、游标里的桶（上一轮有过、这一轮不见了）、entry 里出现过的桶
  // （模型报了响应但没报 usage）。缺一个就会静默丢 calls 或漏掉「桶消失」的负差量。
  const keys = [...new Set([...Object.keys(models), ...Object.keys(cursor?.models ?? {}), ...tally.calls.keys()])].sort();
  for (const model of keys) {
    const current = countersOf(models[model]);
    const previous = countersOf(cursor?.models[model]);
    const delta: UsageDeltaRow = {
      model,
      input: current.input - previous.input,
      output: current.output - previous.output,
      cacheRead: current.cacheRead - previous.cacheRead,
      cacheWrite: current.cacheWrite - previous.cacheWrite,
      cost: current.cost - previous.cost,
      calls: tally.calls.get(model) ?? 0,
      estimated: current.estimated,
    };
    const negative = ([...TOKEN_FIELDS, 'cost'] as const).filter((field) => delta[field] < 0);
    if (negative.length > 0) {
      log.warn(
        `usage delta went negative, this batch is not posted: conversation=${input.conversationId} bot=${input.botId} model=${model} fields=${negative.join(',')}`,
        { current, previous },
      );
      skipped.push(model);
      continue;
    }
    deltas.set(model, delta);
  }

  if (tally.compactions > 0) {
    const bucket = biggestSpender(deltas);
    if (bucket !== undefined) deltas.get(bucket)!.calls += tally.compactions;
    else log.warn(`compaction entries without a model bucket: conversation=${input.conversationId}`);
  }

  const rows = [...deltas.values()].filter(
    (row) => row.calls !== 0 || row.cost !== 0 || TOKEN_FIELDS.some((field) => row[field] !== 0),
  );
  writeBatch(input.db, {
    day,
    botId: input.botId,
    rows,
    conversationId: input.conversationId,
    models,
    entryId,
    stamp,
  });
  return { day, timezone, rows, skipped, entryId };
}

/* --------------------------------------------------------------------------------------------------- *
 * 读侧（R-02，`GET /api/usage`）：窗口解析 + 按天聚合。上面的差量 / 游标逻辑一行都不碰。
 *
 * 三条口径：
 *
 * 1. **默认最近 7 天、闭区间、含今天**（09-spec §2）。按 `resolveDefaultTimezone()` 切天，与写侧同一个函数，
 *    所以「今天」在跨零点那一刻与日表落在同一天。响应把 `timezone` / 实际生效的 `from` / `to` 带回去，
 *    调用方不用自己猜窗口。
 * 2. **`totalTokens` 与 `cacheHitRatio` 算完不落库**（09-spec §2）：表里只有四列原始 token，两个派生值只在这里
 *    算一次，避免两套数字。`cacheHitRatio` 的分子是 `cacheRead`，分母是 **prompt token** = `input + cacheRead +
 *    cacheWrite`（与 `live-view.ts` 的 `promptTokensOf` 同一个口径；`output` 不进分母，它不是塞进上下文的量）。
 *    分母为 0 时返回 **`null`**：那是「这段窗口里没有调用」，不是「命中率 0%」。
 * 3. **按天聚合**：日表的主键是 `(day, bot_id, model)`，接口按 `day` 求和（`?botId=` 只筛 Bot，不换分组）。
 *    `estimated` 取 `MAX`：这一天里只要有一笔不是实报就算估算（与写侧的 `MAX(estimated, excluded.estimated)` 同一口径）。
 * --------------------------------------------------------------------------------------------------- */

/** `from` / `to` 的固定错误码（前端按码分支，不要去匹配中文）。 */
export type UsageWindowErrorCode = 'invalid_from' | 'invalid_to' | 'invalid_range';

export interface UsageWindow {
  /** 服务端时区名（`resolveDefaultTimezone()`），写侧切天用的是同一个。 */
  timezone: string;
  /** `YYYY-MM-DD`，闭区间。 */
  from: string;
  to: string;
}

export type UsageWindowResult =
  | { ok: true; window: UsageWindow }
  | { ok: false; code: UsageWindowErrorCode; error: string };

/** 严格的日历日：`2026-02-31` 与 `2026-2-1` 都不是合法输入。 */
const USAGE_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 默认窗口长度（含今天）。 */
export const USAGE_DEFAULT_DAYS = 7;

/** `YYYY-MM-DD` → 同一天；不是合法日历日 → `undefined`。 */
export function parseUsageDay(value: string): string | undefined {
  const match = USAGE_DAY_PATTERN.exec(value.trim());
  if (match === null) return undefined;
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  // 越界（2 月 30 日 / 13 月）会被 `Date.UTC` 进位到下个月，回读三个分量就能识破。
  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() !== Number(month) - 1 ||
    date.getUTCDate() !== Number(day)
  ) {
    return undefined;
  }
  return `${year}-${month}-${day}`;
}

/** 日历日加减（纯日期字符串，用 UTC 中午算，没有夏令时问题）。 */
export function shiftUsageDay(day: string, deltaDays: number): string {
  const parsed = parseUsageDay(day);
  if (parsed === undefined) throw new Error(`not a day: ${day}`);
  const [year, month, date] = parsed.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date, 12) + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

/**
 * 解析 `?from=` / `?to=`，没给的补上默认窗口（最近 {@link USAGE_DEFAULT_DAYS} 天，闭区间，含今天）。
 *
 * 空串按「没给」处理：`?from=&to=` 是拼 URL 时最常见的产物，把它当成格式错误只会让调用方去修一个不存在的 bug。
 * 其余情况一律 400 的那三种：`from` 格式错 / `to` 格式错 / `from > to`。日期字符串是定长 ISO，字典序即时间序。
 */
export function resolveUsageWindow(
  raw: { from?: string | undefined; to?: string | undefined },
  options: { now?: number; timezone?: string } = {},
): UsageWindowResult {
  const timezone =
    options.timezone !== undefined && isValidTimezone(options.timezone)
      ? options.timezone.trim()
      : resolveDefaultTimezone();
  const today = usageDayOf(options.now ?? Date.now(), timezone);
  const given = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim() ?? '';
    return trimmed === '' ? undefined : trimmed;
  };
  const rawFrom = given(raw.from);
  const rawTo = given(raw.to);
  const from = rawFrom === undefined ? shiftUsageDay(today, -(USAGE_DEFAULT_DAYS - 1)) : parseUsageDay(rawFrom);
  if (from === undefined) {
    return { ok: false, code: 'invalid_from', error: `from 不是合法的日期（要 YYYY-MM-DD，收到 ${String(rawFrom)}）` };
  }
  const to = rawTo === undefined ? today : parseUsageDay(rawTo);
  if (to === undefined) {
    return { ok: false, code: 'invalid_to', error: `to 不是合法的日期（要 YYYY-MM-DD，收到 ${String(rawTo)}）` };
  }
  if (from > to) {
    return { ok: false, code: 'invalid_range', error: `from 不能晚于 to（收到 ${from} > ${to}）` };
  }
  return { ok: true, window: { timezone, from, to } };
}

/** 接口一行里的数字列：日表的列 + 两个算出来的派生值（不落库）。 */
export interface UsageCounters {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  calls: number;
  /** 这一天里只要有一笔不是实报就是 1（`MAX`，与写侧同一口径）。 */
  estimated: number;
  /** `input + output + cacheRead + cacheWrite`（09-spec §2 的「总 token」，与 pi-ai 的 `totalTokens` 同式）。 */
  totalTokens: number;
  /** `cacheRead / (input + cacheRead + cacheWrite)`；分母为 0 时是 `null`（不是 `0`、不是 `NaN`）。 */
  cacheHitRatio: number | null;
}

/** 一天。 */
export interface UsageDayRow extends UsageCounters {
  day: string;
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
interface RawUsageDayRow {
  day: string;
  input: number | null;
  output: number | null;
  cache_read: number | null;
  cache_write: number | null;
  cost: number | null;
  calls: number | null;
  estimated: number | null;
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** 四个 token 列 + 两个派生值。分母为 0 → `null`，这是本函数存在的唯一理由。 */
function countersOfRow(row: RawUsageDayRow): UsageCounters {
  const input = finite(row.input);
  const output = finite(row.output);
  const cacheRead = finite(row.cache_read);
  const cacheWrite = finite(row.cache_write);
  const prompt = input + cacheRead + cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    cost: finite(row.cost),
    calls: finite(row.calls),
    estimated: finite(row.estimated),
    totalTokens: input + output + cacheRead + cacheWrite,
    cacheHitRatio: prompt > 0 ? cacheRead / prompt : null,
  };
}

/** 窗口内各列求和。`cacheHitRatio` **由求和的分子分母重算**，不是各行比例的均值（均值会被空闲天拉偏）。 */
export function sumUsageCounters(rows: readonly UsageCounters[]): UsageCounters {
  const totals: UsageCounters = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    calls: 0,
    estimated: 0,
    totalTokens: 0,
    cacheHitRatio: null,
  };
  for (const row of rows) {
    totals.input += row.input;
    totals.output += row.output;
    totals.cacheRead += row.cacheRead;
    totals.cacheWrite += row.cacheWrite;
    totals.cost += row.cost;
    totals.calls += row.calls;
    totals.estimated = Math.max(totals.estimated, row.estimated);
  }
  const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
  totals.totalTokens = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
  totals.cacheHitRatio = prompt > 0 ? totals.cacheRead / prompt : null;
  return totals;
}

/**
 * 读窗口内的日表，按天聚合（`ORDER BY day DESC`，最新的一天在最前）。
 *
 * 读失败**不在这里兜**：`usage_daily` 读不出来（表被删、库忙、文件坏）是路由那一层的事 —— 它要把 SQLite 原文
 * 咽下去、换成固定 `code`（G-16 的教训）。这里让异常照常抛，不吞、不静默返回空行（空行会被读成「这段时间没花钱」）。
 */
export function readUsageDaily(query: UsageQuery): { rows: UsageDayRow[]; total: UsageCounters } {
  const where = ['day >= ?', 'day <= ?'];
  const params: string[] = [query.from, query.to];
  if (query.botId !== undefined) {
    where.push('bot_id = ?');
    params.push(query.botId);
  }
  const raw = query.db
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
  const rows = raw.map((row) => ({ day: String(row.day), ...countersOfRow(row) }));
  return { rows, total: sumUsageCounters(rows) };
}
