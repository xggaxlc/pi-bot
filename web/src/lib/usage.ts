/**
 * G-7 用量视图的形状、格式化与趋势序列工具。
 *
 * 唯一数据源是 `GET /api/usage?from=&to=&botId=`（R-02 / D191，`src/routes/settings.ts`）：`{ timezone, from, to,
 * botId?, rows[], total }`，`rows` 一天一行**倒序**，行与 `total` 都带 `totalTokens` / `cacheHitRatio`。两个派生值
 * 由服务端算好（`src/runtime/usage-ledger.ts`），前端不再算第二套数字。
 *
 * 三条口径写歪了就会骗人：
 * 1. `cacheHitRatio === null` = 「这段窗口里没有调用」，显示 `—`。**不是 `0%`**：零分母不等于零命中，写成 0% 会让
 *    「今天没跑」长得像「缓存一次都没命中」。
 * 2. `estimated === 1` = 「这一天里至少有一笔不是供应商实报，是按目录价估的」。这类行必须带「估算」标记，
 *    不能当精确值展示。
 * 3. 失败按 `code` 分支（`invalid_from` / `invalid_to` / `invalid_range` / `usage_unavailable`），**不解析正文**：
 *    500 的正文只进日志，`usage_unavailable` 只提示「稍后重试」，SQLite 原文一个字段都不许进页面。
 */

/** 接口一行里的数字列（与 `src/runtime/usage-ledger.ts` 的 `UsageCounters` 逐字对齐）。 */
export interface UsageCounters {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** 供应商实报优先、否则目录估价（`usage.cost.total`，pi-ai 的口径是美元）。 */
  cost: number;
  /** 助手响应次数（不是会话数）。 */
  calls: number;
  /** 1 = 这一天里至少有一笔是估的。 */
  estimated: number;
  totalTokens: number;
  /** `cacheRead / (input + cacheRead + cacheWrite)`；分母为 0 时是 `null`。 */
  cacheHitRatio: number | null;
}

/** 一天。 */
export interface UsageDayRow extends UsageCounters {
  day: string;
}

export interface UsagePayload {
  timezone: string;
  /** 实际生效的窗口（闭区间，`YYYY-MM-DD`）；没给 `from` / `to` 时是服务端的默认窗口。 */
  from: string;
  to: string;
  /** 只在筛选时才回来。 */
  botId?: string;
  rows: UsageDayRow[];
  total: UsageCounters;
}

/** 服务端默认窗口长度（`resolveUsageWindow`：`from` 缺省 = 今天 - 6，`to` 缺省 = 今天）。前端补默认日期时照这个口径，不另立一套。 */
export const USAGE_DEFAULT_WINDOW_DAYS = 7;

/** 日期筛选的最小校验结果：`error` 有值就不发请求，页面直接显示这句。 */
export interface UsageDateRange {
  from: string;
  to: string;
  error?: string;
}

/**
 * 用户手填日期的校验（#569）：
 *
 * - **只填「到」**：服务端 `from` 缺省是今天 - 6，选一个过去的「到」就会 `from > to` → `invalid_range`，
 *   文案「开始日期不能晚于结束日期」说的却是用户没填的那一头。这里按同一个默认窗口长度把「从」补出来
 *   （`to - 6`），窗口有效、输入框里也看得见实际范围。
 * - **两个都填且倒序**：不发请求，直接给 `invalid_range` 那句人话（省一次 400）。
 * - 都没填 / 只填「从」：原样交给服务端（`to` 缺省 = 今天）。
 */
export function checkUsageDateRange(from: string, to: string): UsageDateRange {
  const start = from.trim();
  const end = to.trim();
  if (!end) return { from: start, to: end };
  if (!start) return { from: shiftUsageDay(end, -(USAGE_DEFAULT_WINDOW_DAYS - 1)), to: end };
  if (start > end) return { from: start, to: end, error: USAGE_ERROR_TEXT.invalid_range };
  return { from: start, to: end };
}

/**
 * 首次响应后把**实际生效**的窗口回填进输入框（#569）：空输入框其实查的是服务端默认 7 天，不写回来就会
 * 「输入框是空的、图上是 7 天」。用户自己填过日期（或只看某个 Bot）就原样返回，不覆盖。
 */
export function backfillUsageDateFilter<F extends { from: string; to: string }>(filters: F, payload: UsagePayload): F {
  if (filters.from.trim() || filters.to.trim()) return filters;
  return { ...filters, from: payload.from, to: payload.to };
}

/** `api()` 会把服务端的 `code` 挂到 `Error` 上（`withErrorCode`，D152），页面只认它、不认正文。 */
export interface UsageFailure {
  code?: string;
  message?: string;
}

/** 400 / 500 各自一句人话，按 `code` 查表。 */
export const USAGE_ERROR_TEXT: Record<string, string> = {
  invalid_from: '开始日期不合法，请换一个日期（格式 YYYY-MM-DD）。',
  invalid_to: '结束日期不合法，请换一个日期（格式 YYYY-MM-DD）。',
  invalid_range: '开始日期不能晚于结束日期。',
  usage_unavailable: '用量数据暂时读不出来，稍后重试。',
};

/** 表里没有的码（网络断了、反代 502、`code` 都没给）也走一句人话，不抛原始异常。 */
export const USAGE_ERROR_FALLBACK = '用量数据读不出来，稍后重试。';

export function usageErrorText(code?: string): string {
  return (code !== undefined && USAGE_ERROR_TEXT[code]) || USAGE_ERROR_FALLBACK;
}

/**
 * 缓存命中率：`null`（零分母 = 这段窗口没有调用）→ `—`。这是本文件最容易写错的一行 —— 见文件头第 1 条。
 * 分母大于 0 但一次没命中是真的 `0`，照实显示 `0.0%`；全部命中显示 `100.0%`。
 * 当 `0 < ratio < 1`（部分命中）且保留 1 位小数会四舍五入成 `0.0%` 或 `100.0%` 时，自动升到 2 位小数并钳制在
 * `[0.01%, 99.99%]`（对齐 `yetone/magpie` 的 `HitPct`），避免有未命中 token 时误显示 `100.0%` 或有命中时误显示 `0.0%`。
 */
export function formatCacheHitRatio(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  const clamped = Math.min(1, Math.max(0, ratio));
  if (clamped <= 0) return '0.0%';
  if (clamped >= 1) return '100.0%';
  const oneDecimal = (clamped * 100).toFixed(1);
  const parsedOne = Number(oneDecimal);
  if (parsedOne > 0 && parsedOne < 100) {
    return `${oneDecimal}%`;
  }
  const twoDecimal = (clamped * 100).toFixed(2);
  const parsedTwo = Number(twoDecimal);
  if (parsedTwo >= 100) return '99.99%';
  if (parsedTwo <= 0) return '0.01%';
  return `${twoDecimal}%`;
}

/**
 * 首字耗时（TTFT）格式化：`< 1000ms` 显示整数 `ms`（如 `380 ms`），`>= 1000ms` 显示 1 位小数 `s`（如 `1.4 s`）。
 */
export function formatTtft(ttftMs: number | null | undefined): { value: string; unit: 'ms' | 's' } | null {
  if (typeof ttftMs !== 'number' || !Number.isFinite(ttftMs) || ttftMs <= 0) return null;
  const roundedMs = Math.round(ttftMs);
  if (roundedMs < 1000) {
    return { value: String(roundedMs), unit: 'ms' };
  }
  return { value: (roundedMs / 1000).toFixed(1), unit: 's' };
}

/** 千分位整数：用于精确数值视图、hover 详情与无障碍读数。 */
export function formatUsageTokens(value: number): string {
  return Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '0';
}

const COMPACT_UNITS = [
  { threshold: 1e3, suffix: 'K' },
  { threshold: 1e6, suffix: 'M' },
  { threshold: 1e9, suffix: 'B' },
  { threshold: 1e12, suffix: 'T' },
] as const;

/**
 * 紧凑大数格式化：`K` / `M` / `B` / `T`（默认 3 位有效数字，避免 `1000K` 等进位溢出）。
 * 例如 `8_746_959` → `8.75M`、`68_644_735` → `68.6M`、`195_247_104` → `195M`、`1_378_356_992` → `1.38B`。
 */
export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value < 1000) {
    const rounded = Math.round(value);
    if (rounded < 1000) return String(rounded);
  }
  for (let i = 0; i < COMPACT_UNITS.length; i += 1) {
    const unit = COMPACT_UNITS[i]!;
    const next = COMPACT_UNITS[i + 1];
    if (next && value >= next.threshold) continue;
    const scaled = value / unit.threshold;
    const decimals = scaled < 10 ? 2 : scaled < 100 ? 1 : 0;
    const rounded = Number(scaled.toFixed(decimals));
    if (rounded >= 1000 && next) {
      return `1${next.suffix}`;
    }
    return `${rounded}${unit.suffix}`;
  }
  return String(Math.round(value));
}

/**
 * 花费：实报与估价混在一列，小数位按大小给（小于 1 美元看 4 位，否则 2 位）。`$` 是 `usage.cost.total` 的口径
 * （pi-ai 的目录价就是美元），不是本地货币换算。
 */
export function formatUsageCost(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0';
  if (value < 1) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

/** 坐标轴上的美元刻度：去掉无意义的尾部 0，避免把 0.015 显示成 `$0.0150` 过宽。 */
export function formatAxisCost(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0';
  if (value >= 10) return `$${Number(value.toFixed(1))}`;
  if (value >= 1) return `$${Number(value.toFixed(2))}`;
  return `$${Number(value.toFixed(4))}`;
}

/** 「估算」标记的 hover 说明。 */
export const USAGE_ESTIMATED_HINT = '这一天里至少有一笔不是供应商实报，花费与用量按目录价估算。';

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_GAP_FILL_DAYS = 120;

function parseDayUtcMs(day: string): number | null {
  const match = DAY_PATTERN.exec(day.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const ms = Date.UTC(year, month - 1, date, 12);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== date) {
    return null;
  }
  return ms;
}

/** 纯日期加减（UTC 中午避免夏令时偏移），非法日期返回原值。 */
export function shiftUsageDay(day: string, deltaDays: number): string {
  const ms = parseDayUtcMs(day);
  if (ms === null) return day;
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

/** 按给定 IANA 时区取「今天」（`YYYY-MM-DD`），时区不可用时退回本机时区。 */
export function todayInTimezone(timezone?: string, now = Date.now()): string {
  const format = (tz?: string): string => {
    const parts = new Intl.DateTimeFormat('en-US', {
      ...(tz ? { timeZone: tz } : {}),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(now));
    const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
    return `${pick('year')}-${pick('month')}-${pick('day')}`;
  };
  const trimmed = timezone?.trim();
  if (trimmed) {
    try {
      return format(trimmed);
    } catch {
      // 忽略无效时区字符串，退回本机时区
    }
  }
  return format();
}

/** 图表 X 轴短日期：`2026-11-30` → `11-30`。 */
export function formatShortChartDay(day: string): string {
  return DAY_PATTERN.test(day) ? day.slice(5) : day;
}

/**
 * 把接口返回的倒序 `rows` 转成按时间正序（左旧右新）的趋势序列。
 * 窗口在 120 天内且 `from <= to` 时按天补齐空缺日（0 用量且 `cacheHitRatio: null`），
 * 避免无用量日期被直接跳过而掩盖真实波动；超出 120 天则仅按已有行正序排列。
 */
export function buildUsageChartSeries(payload: UsagePayload): UsageDayRow[] {
  const ascRows = [...payload.rows].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const fromMs = parseDayUtcMs(payload.from);
  const toMs = parseDayUtcMs(payload.to);
  if (fromMs === null || toMs === null || fromMs > toMs) return ascRows;

  const spanDays = Math.round((toMs - fromMs) / 86_400_000) + 1;
  if (spanDays <= 0 || spanDays > MAX_GAP_FILL_DAYS) return ascRows;

  const byDay = new Map(ascRows.map((row) => [row.day, row]));
  const series: UsageDayRow[] = [];
  for (let i = 0; i < spanDays; i += 1) {
    const day = new Date(fromMs + i * 86_400_000).toISOString().slice(0, 10);
    series.push(
      byDay.get(day) ?? {
        day,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        calls: 0,
        estimated: 0,
        totalTokens: 0,
        cacheHitRatio: null,
      },
    );
  }
  return series;
}

const NICE_FRACTIONS = [1, 1.2, 1.5, 2, 2.5, 4, 5, 8, 10] as const;

/** 计算坐标轴整洁刻度（`ticks` 含 `0` 到 `max`，共 `tickCount` 档；全零返回 `[0]`）。 */
export function niceAxisScale(
  maxValue: number,
  options: { tickCount?: number; minStep?: number } = {},
): { max: number; ticks: number[] } {
  const tickCount = Math.max(2, options.tickCount ?? 4);
  const minStep = options.minStep ?? 0;
  if (!Number.isFinite(maxValue) || maxValue <= 0) {
    return { max: 0, ticks: [0] };
  }
  const intervals = tickCount - 1;
  const rawStep = maxValue / intervals;
  const exponent = Math.floor(Math.log10(rawStep));
  const magnitude = 10 ** exponent;
  const fraction = rawStep / magnitude;
  const niceFraction = NICE_FRACTIONS.find((candidate) => candidate >= fraction - 1e-12) ?? 10;
  const rawNiceStep = Number((niceFraction * magnitude).toPrecision(12));
  const stepped = Math.max(minStep, rawNiceStep);
  // 整数轴（`calls` / `tokens` 传 `minStep: 1`）：步长必须向上取整。
  // 否则 `rawStep ∈ (1, 1.5]` / `(2, 2.5]` 时 `NICE_FRACTIONS` 会给出 1.5 / 2.5,
  // 网格线落在小数上而标签（`formatCompactTokens`）又被四舍五入成整数，两者对不上。
  const step = minStep >= 1 ? Math.ceil(stepped - 1e-12) : stepped;
  const max = Number((step * intervals).toPrecision(12));
  const ticks = Array.from({ length: tickCount }, (_, index) => Number((step * index).toPrecision(12)));
  return { max, ticks };
}

export interface ChartLinePoint<T> {
  index: number;
  item: T;
  value: number;
}

/** 按 `null` 断点把序列拆成多段连续折线，避免把缺失/零分母点（如 `cacheHitRatio: null`）连成 0。 */
export function buildLineSegments<T>(
  items: readonly T[],
  getValue: (item: T) => number | null | undefined,
): Array<Array<ChartLinePoint<T>>> {
  const segments: Array<Array<ChartLinePoint<T>>> = [];
  let current: Array<ChartLinePoint<T>> = [];
  items.forEach((item, index) => {
    const val = getValue(item);
    if (typeof val === 'number' && Number.isFinite(val)) {
      current.push({ index, item, value: val });
    } else if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  });
  if (current.length > 0) segments.push(current);
  return segments;
}
