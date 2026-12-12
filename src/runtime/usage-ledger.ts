/**
 * G-7 用量账本（R-01 段 1）：一次 run 结束时，把该会话 `pi.usage` 的**增量**记进 `usage_daily` 的当天行。
 *
 * 规格：remaining-work-plan §2（G-7）与 09-spec-g7-g13 §2。**这一刀只有
 * 骨架**：建表 + 差量函数 + 单测。挂三个 run 结束点是段 2 / 段 3（`settleAssignmentRun` / `settleRoutine` / DM 轮末），
 * `GET /api/usage` 是 R-02。
 *
 * 为什么必须自带游标：pi-durable **没有** usage 事件流，只有会话级累积文档 `UsageDoc`（`pi.usage`，键
 * `provider/modelId`，压缩调用的用量也在里面）。所以采集只能是「这次读到的累积值 − 上次读到的累积值」，水位落在
 * `usage_cursor`。同一次 commit 之后再读，差量恒为 0 —— 幂等就是这么来的，不靠 entry 区间去猜。
 *
 * `UsageDoc` 的 fork 语义是 `initial`（`dist/harness/usage.js`）：fork 出来的会话从空账开始，所以拿父会话的
 * 用量去重算不会发生。
 *
 * 三条口径写歪了就会出事：
 *
 * 1. **负差量不入账**：`replace` / 回滚 / 压缩重写会把累积值改小。把负数照加进日表就是「今天的用量被抹掉」，
 *    而且抹多少取决于重写了几次。只 warn、跳过该 model 桶、游标照常推进（09-spec §2）。
 * 2. **`tools` 桶不进表**：09-spec §2 已定。工具用量没有模型身份，`usage_daily` 的主键里没有它的位置。
 * 3. **只记 token 与调用次数**：`usage_daily.cost` / `estimated` 两列仍留在表里（无 DEFAULT 且 NOT NULL，省略
 *    INSERT 会违反约束），但写入恒为 0、读侧不再返回，也不参与聚合。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { ConversationId, Cursor, EntryId, Tx } from '@earendil-works/pi-durable';
import { UsageDoc } from '@earendil-works/pi-durable';
import {
  ACP_USAGE_TOKEN_FIELDS,
  queryUsageByBotRows,
  queryUsageByModelRows,
  queryUsageDailyRows,
  readUsageCursorRow,
  writeAcpCumulativeUsageBatch,
  writeDirectUsageBatch,
  writeUsageBatch as writeBatch,
  writeUsageCursor as writeCursor,
  type AcpUsageBaseline,
  type RawUsageSumRow,
  type UsageDeltaRow,
  type UsageQuery,
} from '../db/usage-ledger.js';
import { isValidTimezone, resolveDefaultTimezone } from '../domain/cron.js';
import { createLogger } from '../log.js';
import { conversationIdOf } from '../domain/conversation-id.js';

export {
  ACP_USAGE_CURSOR_TABLE,
  USAGE_CURSOR_TABLE,
  USAGE_DAILY_TABLE,
  createUsageSchema,
  type UsageDeltaRow,
  type UsageQuery,
} from '../db/usage-ledger.js';

const log = createLogger('usage');

/** 一次 entry 扫描读多少条。正常情况下一次 run 只有几条到几十条，分页只为压缩重写之后的几千条兜底。 */
const ENTRY_PAGE = 200;

/** 计进日表的四个 token 列（`reasoning` 已含在 `output` 里、`cacheWrite1h` 已含在 `cacheWrite` 里，都不另算）。 */
const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

/** 表里的四列 token + calls。差量与写回都在这上面做。 */
interface Counters {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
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

function nonNegNum(value: unknown): number {
  const n = num(value);
  return n > 0 ? n : 0;
}

function objectOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** `pi.usage` 的一个桶 → 表里那几列。缺字段一律 0（provider 可以只报一部分）。`cost` 不读。 */
function countersOf(usage: unknown): Counters {
  const record = objectOf(usage);
  return {
    input: num(record['input']),
    output: num(record['output']),
    cacheRead: num(record['cacheRead']),
    cacheWrite: num(record['cacheWrite']),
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
 * 读游标。`models` 解不出来时**不**当成空表：那样会把整份累积值再入一次账（这段用量直接乘二）。返回
 * `corrupt: true`，调用方只把当前累积值当新基线写回去、不入账。
 */
function readCursor(db: DatabaseSync, conversationId: string): UsageCursor | undefined {
  const row = readUsageCursorRow(db, conversationId);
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
 * （`pi.compaction` 只带 `reason`，没有模型）。压缩**重试**掉了的尝试只有用量、没有 entry，所以这里会少算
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
 * 压缩调用归哪个 model 桶：按本批 token 增量最大的桶。
 *
 * 压缩用的是本会话的模型（`harness/compaction.js` 的 `completeSimple(model, …)`，模型名不进 entry），所以
 * 「本批 token 最多的桶」在真机上就是它。同一个 Bot 的日内合计不受影响；按 model 分行时，只有在「压缩模型与
 * 响应模型不同」的配置下才可能偏桶。
 */
function biggestTokenBucket(deltas: Map<string, UsageDeltaRow>): string | undefined {
  let best: string | undefined;
  let bestTokens = 0;
  for (const [model, row] of deltas) {
    const tokens = row.input + row.output + row.cacheRead + row.cacheWrite;
    if (tokens > bestTokens) {
      best = model;
      bestTokens = tokens;
    }
  }
  return best;
}

/**
 * 一次 run 结束时的差量入账。**在跑这次 run 的那个 commit 里调用**（`tx` 由调用方给）：只读 `pi.usage`，写的是
 * `bot.db`，不改 `runtime.db` 的任何文档。**不要包在调用方自己的 `bot.db` 事务里**（整段自带 `BEGIN IMMEDIATE`）。
 *
 * 幂等键是游标：同一份累积值读第二遍差量恒为 0，所以重放（同一 run 的收尾跑两次）不会把 `calls` 与四个 token
 * 列再加一遍。
 *
 * 负差量只 warn、该桶不入账、游标照常推进：`replace` / 回滚 / 压缩重写会把累积值改小，照加会把当天已有的行
 * 抹掉。压缩调用（`pi.compaction`）的条数归到本批 token 最多的桶（见 {@link biggestTokenBucket}）。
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

  // 只读：这一笔用量是 pi-durable 在写响应的那次 commit 里累加进 `pi.usage` 的，这里不改那个文档。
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
  // 并集：文档里的桶（这一轮用过的）、游标里的桶（上一轮有过、这一轮不见了）、entry 里出现过的桶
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
      calls: tally.calls.get(model) ?? 0,
    };
    const negative = TOKEN_FIELDS.filter((field) => delta[field] < 0);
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
    const bucket = biggestTokenBucket(deltas);
    if (bucket !== undefined) deltas.get(bucket)!.calls += tally.compactions;
    else log.warn(`compaction entries without a model bucket: conversation=${input.conversationId}`);
  }

  const rows = [...deltas.values()].filter(
    (row) => row.calls !== 0 || TOKEN_FIELDS.some((field) => row[field] !== 0),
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

export interface DirectUsageInput {
  readonly db: DatabaseSync;
  readonly botId: string;
  readonly model: string;
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly calls?: number;
  readonly now?: number;
  readonly timezone?: string;
  /**
   * `usage_update` 轮次所属的 ACP 会话：该会话**已有**累计游标时，把这轮 token 加进游标（不新建），
   * 让下一轮 `prompt_response` 的差量不重复计算这一段。其它直记调用不传。
   */
  readonly acpCursor?: {
    readonly agentId: string;
    readonly conversationId: string;
    readonly sessionId: string;
  };
}

export interface DirectUsageResult {
  day: string;
  timezone: string;
  row: UsageDeltaRow;
}

function resolveUsageDayContext(input: { now?: number; timezone?: string }): {
  timezone: string;
  now: number;
  day: string;
} {
  const timezone =
    input.timezone !== undefined && isValidTimezone(input.timezone)
      ? input.timezone.trim()
      : resolveDefaultTimezone();
  const now = input.now ?? Date.now();
  return { timezone, now, day: usageDayOf(now, timezone) };
}

function sanitizeUsageTokens(input: Pick<DirectUsageInput, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>): AcpUsageBaseline {
  return {
    input: Math.round(nonNegNum(input.input)),
    output: Math.round(nonNegNum(input.output)),
    cacheRead: Math.round(nonNegNum(input.cacheRead)),
    cacheWrite: Math.round(nonNegNum(input.cacheWrite)),
  };
}

/**
 * 记录一次不经 `pi.usage` 的直报用量（如 `usage_update` 外部 ACP 轮次、记忆提炼 / 风险分类等旁路 `completeSimple`）。
 * 切天口径与 `recordUsageDelta` 完全一致（同一 `usageDayOf`）。
 */
export function recordDirectUsage(input: DirectUsageInput): DirectUsageResult | undefined {
  const botId = input.botId.trim();
  const model = input.model.trim();
  if (!botId || !model) return undefined;
  const { timezone, now, day } = resolveUsageDayContext(input);
  const row: UsageDeltaRow = {
    model,
    ...sanitizeUsageTokens(input),
    calls: Math.round(nonNegNum(input.calls)),
  };
  if (row.calls === 0 && TOKEN_FIELDS.every((field) => row[field] === 0)) {
    return undefined;
  }
  const cursor = input.acpCursor;
  writeDirectUsageBatch(input.db, {
    day,
    botId,
    rows: [row],
    ...(cursor
      ? {
          acpCursorBump: {
            agentId: cursor.agentId.trim(),
            conversationId: cursor.conversationId.trim(),
            sessionId: cursor.sessionId.trim(),
            input: row.input,
            output: row.output,
            cacheRead: row.cacheRead,
            cacheWrite: row.cacheWrite,
            stamp: new Date(now).toISOString(),
          },
        }
      : {}),
  });
  return { day, timezone, row };
}

export interface AcpCumulativeUsageInput extends DirectUsageInput {
  readonly agentId: string;
  readonly conversationId: string;
  readonly sessionId: string;
}

/**
 * 记录一次来自 `PromptResponse.usage`（会话级累计值）的外部 ACP 轮次用量：
 * 同会话按 `(agentId, conversationId, sessionId)` 与 `acp_usage_cursor` 做差量并原子推进基线。
 */
export function recordAcpCumulativeUsage(input: AcpCumulativeUsageInput): DirectUsageResult | undefined {
  const botId = input.botId.trim();
  const model = input.model.trim();
  const agentId = input.agentId.trim();
  const conversationId = input.conversationId.trim();
  const sessionId = input.sessionId.trim();
  if (!botId || !model || !agentId || !sessionId) return undefined;

  const { timezone, now, day } = resolveUsageDayContext(input);
  const current = sanitizeUsageTokens(input);
  const calls = Math.round(nonNegNum(input.calls));
  const written = writeAcpCumulativeUsageBatch(input.db, {
    day,
    botId,
    model,
    agentId,
    conversationId,
    sessionId,
    current,
    calls,
    stamp: new Date(now).toISOString(),
  });
  if (written.decreasedFields.length > 0) {
    log.warn(
      `ACP cumulative usage field decreased below baseline, recording 0 for decreased field(s): agent=${agentId} conversation=${conversationId} session=${sessionId} fields=${written.decreasedFields.join(',')}`,
      { current, previous: written.previous, nextBaseline: written.nextBaseline },
    );
  }
  const row: UsageDeltaRow = {
    model,
    ...written.delta,
    calls,
  };
  if (row.calls === 0 && ACP_USAGE_TOKEN_FIELDS.every((field) => row[field] === 0)) {
    return undefined;
  }
  return { day, timezone, row };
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

/** 默认窗口长度（含今天，1 = 仅今天）。 */
export const USAGE_DEFAULT_DAYS = 1;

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
 * 解析 `?from=` / `?to=`，没给的补上默认窗口（默认今天，即最近 {@link USAGE_DEFAULT_DAYS} 天，闭区间）。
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
  calls: number;
  /** `input + output + cacheRead + cacheWrite`（09-spec §2 的「总 token」，与 pi-ai 的 `totalTokens` 同式）。 */
  totalTokens: number;
  /** `cacheRead / (input + cacheRead + cacheWrite)`；分母为 0 时是 `null`（不是 `0`、不是 `NaN`）。 */
  cacheHitRatio: number | null;
}

/** 一天。 */
export interface UsageDayRow extends UsageCounters {
  day: string;
}

/** 窗口内按 Bot 的排名一行（数字列与每日明细相同，另带 `botId`）。 */
export interface UsageBotRow extends UsageCounters {
  botId: string;
}

/** 窗口内按供应商/模型的排名一行（`model` 是库里存的 `供应商/模型` 字符串，不拆开再拼）。 */
export interface UsageModelRow extends UsageCounters {
  model: string;
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** 四个 token 列 + 两个派生值。分母为 0 → `null`，这是本函数存在的唯一理由。 */
function countersOfRow(row: RawUsageSumRow): UsageCounters {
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
    calls: finite(row.calls),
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
    calls: 0,
    totalTokens: 0,
    cacheHitRatio: null,
  };
  for (const row of rows) {
    totals.input += row.input;
    totals.output += row.output;
    totals.cacheRead += row.cacheRead;
    totals.cacheWrite += row.cacheWrite;
    totals.calls += row.calls;
  }
  const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
  totals.totalTokens = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
  totals.cacheHitRatio = prompt > 0 ? totals.cacheRead / prompt : null;
  return totals;
}

/**
 * 读窗口内的日表，按天聚合（`ORDER BY day DESC`，最新的一天在最前）。
 *
 * 按天的 `rows` 与此前完全一致；另附窗口内按 Bot（`bots`）、按供应商/模型（`models`）的排名，两份都按
 * 总 token 从高到低排（总 token 相同按 `botId` / `model` 字符串字典序升序）。排名的数字先在窗口内求和、
 * 再由同一套派生值重算（缓存命中率不取各天或各行比例的平均）。
 *
 * 读失败**不在这里兜**：`usage_daily` 读不出来（表被删、库忙、文件坏）是路由那一层的事 —— 它要把 SQLite 原文
 * 咽下去、换成固定 `code`（G-16 的教训）。这里让异常照常抛，不吞、不静默返回空行（空行会被读成「这段时间没用量」）。
 */
export function readUsageDaily(query: UsageQuery): {
  rows: UsageDayRow[];
  total: UsageCounters;
  bots: UsageBotRow[];
  models: UsageModelRow[];
} {
  const raw = queryUsageDailyRows(query);
  const rows = raw.map((row) => ({ day: String(row.day), ...countersOfRow(row) }));
  const bots: UsageBotRow[] = queryUsageByBotRows(query).map((row) => ({
    botId: String(row.bot_id),
    ...countersOfRow(row),
  }));
  bots.sort(
    (a, b) => b.totalTokens - a.totalTokens || (a.botId < b.botId ? -1 : a.botId > b.botId ? 1 : 0),
  );
  const models: UsageModelRow[] = queryUsageByModelRows(query).map((row) => ({
    model: String(row.model),
    ...countersOfRow(row),
  }));
  models.sort(
    (a, b) => b.totalTokens - a.totalTokens || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0),
  );
  return { rows, total: sumUsageCounters(rows), bots, models };
}
