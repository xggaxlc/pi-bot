/**
 * G-7 用量视图（R-03）的形状与显示口径。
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
 * 分母大于 0 但一次没命中是真的 `0`，照实显示 `0.0%`；两者不是一回事，别合并成一个分支。
 */
export function formatCacheHitRatio(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(1)}%`;
}

/** 千分位整数：表里的数字要对得齐、看得准，不做 `1.2M` 这类缩写。 */
export function formatUsageTokens(value: number): string {
  return Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '0';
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

/** 「估算」标记的 hover 说明。 */
export const USAGE_ESTIMATED_HINT = '这一天里至少有一笔不是供应商实报，花费与用量按目录价估算。';
