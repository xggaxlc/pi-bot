/**
 * ACP 用量归一化：把各家外部 CLI 上报的 token 字段收敛成**一个带不变量**的出口，并给出三态。
 *
 * ## 为什么需要这一层
 *
 * ACP 没有规定 `usage` 的形状，于是各家用各自的字段语义：
 *
 * - **OpenAI / CodeBuddy 口径**：`prompt_tokens` 是**含缓存**的 prompt 总量，`prompt_cache_hit_tokens`
 *   是其中命中缓存的那一段，`prompt_cache_miss_tokens` 是没命中的那一段；
 * - **Anthropic / Claude 口径**：`input_tokens` 是**不含缓存**的那一段，缓存读 / 写分别单列；
 * - **Gemini 口径**：`thoughtTokens` 算不算进 `outputTokens` 各家不同，`totalTokens` 有的报、有的不报。
 *
 * 原先两处提取代码（`protocol-options.ts` 的 `usage_update` 路径、`manager/prompt.ts` 的 `PromptResponse`
 * 路径）各自换算过一次，等于两套口径。现已收敛到本文件：`protocol-options.ts` 默认不折叠推理 token，
 * `manager/prompt.ts`（经 `prompt-token-usage.ts`）传 `{ foldThoughtIntoOutput: true }`，
 * `usage-post.ts` 落账口的不变量对已折入对象保持幂等、不重复报 `unfolded:`。
 *
 * ## 记账的分解方式（决定了「不变量」到底守什么）
 *
 * `usage_daily` 的四列是**互不重叠**的：`input` 是**未命中缓存**的 prompt 段，
 * 即 `prompt 总量 = input + cacheRead + cacheWrite`（`stream-usage.ts: promptTokensOf` 就是按这个相加的）。
 * 所以「cacheRead + cacheWrite <= inputTokens」在这个账本里**恒不成立也不该成立**：CodeBuddy 一次真实上报
 * 是 `prompt_tokens=25891 / hit=25664 / miss=227`，把缓存段 clamp 进 `input` 会把 25664 抹成 227。
 *
 * 真正的「不可能」是**缓存段比整个 prompt 还大**，所以子集关系按上报的 prompt 总量守：
 *
 * 1. 每个字段都是**非负整数**，且不超过 {@link MAX_PLAUSIBLE_TOKEN_COUNT}（`NaN` / 负数 / 小数 / 单位错导致
 *    的超大号一律挡掉或夹住）；
 * 2. `cachedReadTokens + cachedWriteTokens <= prompt_tokens`（只在有上报 prompt 总量时可判），超出则 clamp；
 * 3. `inputTokens = prompt_tokens − cachedReadTokens − cachedWriteTokens`（不重复扣，也不为负）；
 * 4. `totalTokens >= inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens`，不满足时以保守下界覆盖；
 * 5. `thoughtTokens` 不重复计入：只有显式要求（`foldThoughtIntoOutput`）且「分项之和 + thought」仍放得进
 *    上报总量时才折进 `outputTokens`。
 *
 * 违反 2、字段被挡、被抬到保守下界，都会在 `issues` 里留一行：`clamp:` 前缀 = 原始值不可能（真的修过），
 * `raised:` 前缀 = 只是按保守下界补齐（口径打架）。原始值写在行内，排查时不用再猜。
 *
 * 「被挡」包含**算术上会被静默丢弃**的那些字段（例：`prompt_tokens` 报了负数时 `input` 直接按 0 算），
 * 所以 {@link normalizeAcpTokenUsage} 会先把「出现过但不可能是真值」的键扫一遍留账（`clamp:`），再算数 ——
 * 否则「源报了负数」这件事在账本里一点痕迹都没有。
 *
 * ## 三态（一次 ACP 轮次）
 *
 * - `complete`：拿到完整明细 —— 有 input 侧信号、有 output 侧信号，且没有 `clamp:` 修复；
 * - `partial`：有 token 证据但不完整（只有 total、只有缓存、缺 input 或 output），或 `clamp:` 生效过；
 *   源报了**不可能的值**（负数 / `NaN` / 超大号）也只算 `partial`：报过但不可信，不等于没拿到；
 * - `unavailable`：完全没有用量信息（这一轮的 `PromptResponse` 没带 usage，也没有 `usage_update`）。
 *
 * `unavailable` 不等于「这一轮没花钱」，只等于「我们没拿到」。所以它在 `usage-post.ts` 里会被 `log.warn`
 * 一次（按 agent + conversation 去重），否则「为什么这个 agent 的用量一直是 0」永远查不出来。
 */
import type { AcpTurnTokenUsage } from './manager/types.js';

/** 一次 ACP 轮次的用量状态。见文件头「三态」。 */
export type AcpUsageStatus = 'complete' | 'partial' | 'unavailable';

const STATUS_SEVERITY: Record<AcpUsageStatus, number> = { unavailable: 0, partial: 1, complete: 2 };

/** 取两者中**更保守**的那个状态（`unavailable` 最弱，`complete` 最强）。 */
export function worseAcpUsageStatus(a: AcpUsageStatus, b: AcpUsageStatus): AcpUsageStatus {
  return STATUS_SEVERITY[a] <= STATUS_SEVERITY[b] ? a : b;
}

export interface AcpUsageNormalizeOptions {
  /**
   * `thoughtTokens` 是否折进 `outputTokens`（`outputTokens` 已含推理时就别再折，否则重复计一次）。
   *
   * 默认 **false**：`usage_update` 路径一直单列 `thoughtTokens`，折进去会改动已经入账的历史口径。
   * `PromptResponse` 路径的语义是「`thoughtTokens` 没算在 `outputTokens` 里时折进去」，那边切过来要显式传 `true`。
   */
  foldThoughtIntoOutput?: boolean;
}

export interface AcpUsageInvariantResult {
  usage: AcpTurnTokenUsage;
  /** 修复记录，一行一条（`clamp:` / `raised:` 前缀）。空数组 = 原始值自洽。 */
  issues: string[];
}

export interface AcpUsageNormalizeResult {
  /** `unavailable` 时是 `undefined`（不返回一条全 0 的假记录：那会让「没拿到」看起来像「没花钱」）。 */
  usage?: AcpTurnTokenUsage;
  status: AcpUsageStatus;
  issues: string[];
}

/** 任一字段出现就说明「这一轮报过用量」，用于区分 `unavailable`。 */
const TOKEN_FIELD_KEYS = [
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'input_tokens',
  'output_tokens',
  'inputTokens',
  'outputTokens',
  'cachedReadTokens',
  'cachedInputTokens',
  'cachedWriteTokens',
  'cacheWriteInputTokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'prompt_cache_hit_tokens',
  'prompt_cache_miss_tokens',
  'prompt_cache_write_tokens',
  'thoughtTokens',
  'reasoningOutputTokens',
  'completion_thinking_tokens',
  'totalTokens',
] as const;

/**
 * 单个字段的可信上限。一轮 ACP 交互里最大的真实值也就百万级（1M 上下文的整段 prompt 量级），
 * 十亿 = 一千倍，超过它只可能是单位错（字节当 token、微单位当个）或纯垃圾。
 *
 * 夹到上限而不是归零：至少保住「发生过一大笔」这个事实，同时 `clamp:` 会把它标成 `partial`，
 * 让下游知道这条账不可信（见文件头「三态」）。
 */
export const MAX_PLAUSIBLE_TOKEN_COUNT = 1_000_000_000;

function nonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_PLAUSIBLE_TOKEN_COUNT, Math.round(value));
}

/** 记录哪些 `AcpTurnTokenUsage` 已把 `thoughtTokens` 折进 `outputTokens`（不污染对象枚举字段与 JSON）。 */
const THOUGHT_FOLDED_USAGES = new WeakSet<AcpTurnTokenUsage>();

/** 该用量对象是否已在归一化阶段把 `thoughtTokens` 折进 `outputTokens`。 */
export function isAcpThoughtFolded(usage: AcpTurnTokenUsage): boolean {
  return THOUGHT_FOLDED_USAGES.has(usage);
}

/** 标记该用量对象已将 `thoughtTokens` 折入 `outputTokens`（供聚合与幂等传递使用）。 */
export function markAcpThoughtFolded(usage: AcpTurnTokenUsage): void {
  THOUGHT_FOLDED_USAGES.add(usage);
}

function safeRawLabel(value: unknown): string {
  try {
    return String(value);
  } catch {
    return '[unstringifiable]';
  }
}

/** 非负且有限就返回（含 0，夹到 `MAX_PLAUSIBLE_TOKEN_COUNT`）；用于「这个字段到底报没报」。 */
function reportedNonNeg(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.min(MAX_PLAUSIBLE_TOKEN_COUNT, Math.round(value))
    : undefined;
}

function isReportedFieldValue(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/**
 * 这一份上报里有没有 token 字段**出现过**（任何非 `undefined`/`null` 值，含字符串 / `NaN` / 负数 / 超大值）。
 *
 * 判据必须是「出现过」而不是「值合法」：源报了 `prompt_tokens: -5` 或 `inputTokens: "100"` 时，
 * 统一归入 `partial` + `clamp:` 账，避免纯字符串形态与混合形态出现两套结论。
 */
function hasReportedTokenField(record: Record<string, unknown>): boolean {
  if (TOKEN_FIELD_KEYS.some((key) => isReportedFieldValue(record[key]))) return true;
  const promptDetails = plainObject(record.prompt_tokens_details);
  const completionDetails = plainObject(record.completion_tokens_details);
  return (
    isReportedFieldValue(promptDetails?.cached_tokens) ||
    isReportedFieldValue(completionDetails?.reasoning_tokens)
  );
}

function noteImplausibleValue(field: string, value: unknown, issues: string[]): void {
  if (value === undefined || value === null) return;
  const clean =
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_PLAUSIBLE_TOKEN_COUNT &&
    Math.round(value) === value;
  if (clean) return;
  issues.push(`clamp:${field} raw=${safeRawLabel(value)} -> ${nonNegInt(value)}`);
}

/**
 * 扫一遍「这一份上报里出现过」的 token 字段（含嵌套 details 别名），把**不可能是真值**的留一行 `clamp:` 账。
 *
 * 为什么单独扫一遍：算数那一段只认「能用的」值，报负数的 `prompt_tokens`、`Infinity` 的别名、
 * 超过上限的 `total_tokens` 以及嵌套 `*_details` 里的非法值都会被静默跳过或取整 —— 没有这一遍，账本里就看不出源在乱报。
 * 干净的字段（含 0）不产生任何记账。
 */
function noteImplausibleFields(record: Record<string, unknown>, issues: string[]): void {
  for (const key of TOKEN_FIELD_KEYS) {
    if (!(key in record)) continue;
    noteImplausibleValue(key, record[key], issues);
  }
  const promptDetails = plainObject(record.prompt_tokens_details);
  if (promptDetails && 'cached_tokens' in promptDetails) {
    noteImplausibleValue('prompt_tokens_details.cached_tokens', promptDetails.cached_tokens, issues);
  }
  const completionDetails = plainObject(record.completion_tokens_details);
  if (completionDetails && 'reasoning_tokens' in completionDetails) {
    noteImplausibleValue('completion_tokens_details.reasoning_tokens', completionDetails.reasoning_tokens, issues);
  }
}

/** 第一个正数：同义字段的别名（`cachedReadTokens` / `cachedInputTokens` …）按顺序取。 */
function firstPositive(...values: unknown[]): number {
  for (const value of values) {
    const parsed = nonNegInt(value);
    if (parsed > 0) return parsed;
  }
  return 0;
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * 收口一个字段：非负整数原样返回，其余（负数 / `NaN` / `Infinity` / 小数 / 非数字）记一行 `clamp:` 并归 0。
 */
function sanitizeField(field: string, value: unknown, issues: string[]): number {
  const isCleanInt =
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_PLAUSIBLE_TOKEN_COUNT &&
    Math.round(value) === value;
  if (isCleanInt) return value;
  const next = nonNegInt(value);
  issues.push(`clamp:${field} raw=${safeRawLabel(value)} -> ${next}`);
  return next;
}

/**
 * 三态判定（**只看已归一化的用量 + 修复记录**，`normalizeAcpTokenUsage` 与 `usage-post.ts` 共用这一份）。
 *
 * - 有 `clamp:` 修复 → `partial`（原始值不可能，我们只能给一个保守值）；
 * - input 侧信号与 output 侧信号都在 → `complete`；
 * - 只剩零碎字段（只有 total、只有缓存、只有 output） → `partial`;
 * - 一项都没有 → `unavailable`。
 */
export function classifyAcpUsage(
  usage: AcpTurnTokenUsage | undefined,
  issues: readonly string[] = [],
): AcpUsageStatus {
  if (!usage) return 'unavailable';
  const inputTokens = nonNegInt(usage.inputTokens);
  const outputTokens = nonNegInt(usage.outputTokens);
  const cachedReadTokens = nonNegInt(usage.cachedReadTokens);
  const cachedWriteTokens = nonNegInt(usage.cachedWriteTokens);
  const thoughtTokens = nonNegInt(usage.thoughtTokens);
  const totalTokens = nonNegInt(usage.totalTokens);
  const hasInputSignal = inputTokens + cachedReadTokens + cachedWriteTokens > 0;
  const hasOutputSignal = outputTokens + thoughtTokens > 0;
  if (inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens + totalTokens === 0) {
    return 'partial';
  }
  if (issues.some((issue) => issue.startsWith('clamp:') || issue.startsWith('unfolded:'))) return 'partial';
  return hasInputSignal && hasOutputSignal ? 'complete' : 'partial';
}

/**
 * 判断 `thoughtTokens` 是否**明确未折入 `outputTokens`**：
 * - `outputTokens === 0 && thoughtTokens > 0`（输出为 0 时推理不可能含在输出里）；
 * - 上报了 `total` 且 `input + output + cacheRead + cacheWrite + thought <= total`（总量单列了推理）。
 * CodeBuddy（`output` 已含推理）与已折过的 Gemini 响应都不满足，避免双计或误报。
 */
function isUnfoldedThought(
  baseSum: number,
  outputTokens: number,
  thoughtTokens: number,
  reportedTotal: number,
): boolean {
  if (thoughtTokens <= 0) return false;
  if (outputTokens === 0) return true;
  return reportedTotal > 0 && baseSum + thoughtTokens <= reportedTotal;
}

/**
 * 对**已经算好的**一轮用量再守一次不变量（`usage-post.ts` 的落账口用）。
 *
 * 为什么落账口还要守一遍：三条来源（`prompt_response` / `prompt_response_turn` / `usage_update`）
 * 只在落账口**共同**经过，且下游调用方或测试可能直接构造/聚合对象跳过 {@link normalizeAcpTokenUsage}。
 * 这里能守的是与来源无关的那几条：非负整数、`totalTokens >= 四项之和`、`thoughtTokens` 非负。
 * 缓存子集关系要拿上报的 prompt 总量才判得了，只能在 {@link normalizeAcpTokenUsage} 的提取处守。
 */
export function enforceAcpUsageInvariants(usage: AcpTurnTokenUsage): AcpUsageInvariantResult {
  const issues: string[] = [];
  const inputTokens = sanitizeField('inputTokens', usage.inputTokens, issues);
  const outputTokens = sanitizeField('outputTokens', usage.outputTokens, issues);
  const cachedReadTokens = sanitizeField('cachedReadTokens', usage.cachedReadTokens, issues);
  const cachedWriteTokens = sanitizeField('cachedWriteTokens', usage.cachedWriteTokens, issues);
  const thoughtTokens =
    usage.thoughtTokens === undefined ? undefined : sanitizeField('thoughtTokens', usage.thoughtTokens, issues);
  const reportedTotal = sanitizeField('totalTokens', usage.totalTokens, issues);
  const baseSum = inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens;
  const alreadyFolded =
    thoughtTokens !== undefined &&
    thoughtTokens > 0 &&
    outputTokens >= thoughtTokens &&
    THOUGHT_FOLDED_USAGES.has(usage);
  const unfoldedThought =
    !alreadyFolded && isUnfoldedThought(baseSum, outputTokens, thoughtTokens ?? 0, reportedTotal);
  if (unfoldedThought) {
    issues.push(`unfolded:thoughtTokens=${thoughtTokens}`);
  }
  const lowerBound = baseSum + (unfoldedThought ? thoughtTokens! : 0);
  // 没上报 total（0）时「抬到下界」只是合成一个，不算口径打架；报了却小于分项之和才是。
  if (reportedTotal > 0 && reportedTotal < lowerBound) {
    issues.push(`raised:total reported=${reportedTotal} lowerBound=${lowerBound}`);
  }
  const nextUsage: AcpTurnTokenUsage = {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    ...(thoughtTokens !== undefined && thoughtTokens > 0 ? { thoughtTokens } : {}),
    totalTokens: Math.max(reportedTotal, lowerBound),
  };
  if (alreadyFolded) THOUGHT_FOLDED_USAGES.add(nextUsage);
  return { usage: nextUsage, issues };
}

/**
 * 把一份原始 usage（`usage_update._meta.usage`、`PromptResponse.usage`、`_meta.quota.token_count`）
 * 归一化。`undefined` / 空对象 / 一个 token 字段都没有 → `status: 'unavailable'`、`usage` 为 `undefined`。
 */
export function normalizeAcpTokenUsage(
  raw: unknown,
  options: AcpUsageNormalizeOptions = {},
): AcpUsageNormalizeResult {
  const record = plainObject(raw);
  if (!record || !hasReportedTokenField(record)) return { status: 'unavailable', issues: [] };

  const issues: string[] = [];
  // 先留账再算数：源报了非法值时，算数那一步会把它静默吃掉，账要先记上。
  noteImplausibleFields(record, issues);
  const promptDetails = plainObject(record.prompt_tokens_details);
  const completionDetails = plainObject(record.completion_tokens_details);

  let cachedReadTokens = firstPositive(
    record.cache_read_input_tokens,
    record.prompt_cache_hit_tokens,
    promptDetails?.cached_tokens,
    record.cachedReadTokens,
    record.cachedInputTokens,
  );
  let cachedWriteTokens = firstPositive(
    record.cache_creation_input_tokens,
    record.prompt_cache_write_tokens,
    record.cachedWriteTokens,
    record.cacheWriteInputTokens,
  );

  const hasPromptTotal = reportedNonNeg(record.prompt_tokens) !== undefined;
  const promptTotal = nonNegInt(record.prompt_tokens);
  if (hasPromptTotal && cachedReadTokens + cachedWriteTokens > promptTotal) {
    // 缓存段不可能比整个 prompt 还大。写侧让位（先截到 prompt 总量），读侧占剩下的。
    const rawRead = cachedReadTokens;
    const rawWrite = cachedWriteTokens;
    cachedWriteTokens = Math.min(cachedWriteTokens, promptTotal);
    cachedReadTokens = Math.min(cachedReadTokens, promptTotal - cachedWriteTokens);
    issues.push(
      `clamp:cache_exceeds_prompt read=${rawRead} write=${rawWrite} prompt=${promptTotal}` +
        ` -> read=${cachedReadTokens} write=${cachedWriteTokens}`,
    );
  }

  const missTokens = reportedNonNeg(record.prompt_cache_miss_tokens);
  const inputTokens = hasPromptTotal
    ? missTokens !== undefined && missTokens + cachedReadTokens + cachedWriteTokens === promptTotal
      ? missTokens
      : Math.max(0, promptTotal - cachedReadTokens - cachedWriteTokens)
    // Anthropic 口径的 `input_tokens` 本来就是不含缓存的那一段，直接当 input 用；
    // 与驼峰 `inputTokens` 同义，取先出现的那个，绝不相加（否则同一笔会被记两遍）。
    : firstPositive(record.inputTokens, record.input_tokens);

  const rawOutputTokens = firstPositive(record.completion_tokens, record.outputTokens, record.output_tokens);
  const thoughtTokens = firstPositive(
    record.completion_thinking_tokens,
    completionDetails?.reasoning_tokens,
    record.thoughtTokens,
    record.reasoningOutputTokens,
  );
  const reportedTotal = firstPositive(record.total_tokens, record.totalTokens);
  const promptTokens = inputTokens + cachedReadTokens + cachedWriteTokens;
  // `thoughtTokens` 算不算进 output 各家不同：只有显式要求、且「分项之和 + thought」仍放得进上报总量时才折进去，
  // 否则单列 —— 两种口径都不会重复计一次。
  const thoughtFoldsIntoOutput =
    options.foldThoughtIntoOutput === true &&
    thoughtTokens > 0 &&
    reportedTotal > 0 &&
    promptTokens + rawOutputTokens + thoughtTokens <= reportedTotal;
  const outputTokens = thoughtFoldsIntoOutput ? rawOutputTokens + thoughtTokens : rawOutputTokens;
  const baseSum = promptTokens + outputTokens;
  const unfoldedThought =
    !thoughtFoldsIntoOutput && isUnfoldedThought(baseSum, outputTokens, thoughtTokens, reportedTotal);
  if (unfoldedThought) {
    issues.push(`unfolded:thoughtTokens=${thoughtTokens}`);
  }
  const lowerBound = baseSum + (unfoldedThought ? thoughtTokens : 0);
  if (reportedTotal > 0 && reportedTotal < lowerBound) {
    issues.push(`raised:total reported=${reportedTotal} lowerBound=${lowerBound}`);
  }

  const usage: AcpTurnTokenUsage = {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
    totalTokens: Math.max(reportedTotal, lowerBound),
  };
  if (thoughtFoldsIntoOutput) THOUGHT_FOLDED_USAGES.add(usage);

  return { usage, status: classifyAcpUsage(usage, issues), issues };
}
