/**
 * `session/prompt` 响应的 token 用量提取与聚合（纯函数，不碰 manager 状态）。
 *
 * 换算、不变量与三态统一委托给 `usage-normalize.ts`（`normalizeAcpTokenUsage`），
 * 不再维护第二套 `nonNegInt` / 别名读取口径。
 */
import type { AcpTurnTokenUsage } from './manager/types.js';
import {
  isAcpThoughtFolded,
  markAcpThoughtFolded,
  normalizeAcpTokenUsage,
  type AcpUsageNormalizeResult,
} from './usage-normalize.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function extractRawPromptUsage(response: { usage?: unknown; _meta?: unknown }): Record<string, unknown> | undefined {
  if (isPlainRecord(response.usage)) {
    return response.usage;
  }
  const meta = response._meta;
  if (isPlainRecord(meta) && isPlainRecord(meta.quota) && isPlainRecord(meta.quota.token_count)) {
    return meta.quota.token_count;
  }
  return undefined;
}

/** 归一化 `PromptResponse.usage` / `_meta.quota.token_count`（完整保留三态与 issues）。 */
export function normalizeAcpPromptTokenUsage(
  response: { usage?: unknown; _meta?: unknown },
): AcpUsageNormalizeResult {
  const raw = extractRawPromptUsage(response);
  if (!raw) return { status: 'unavailable', issues: [] };
  return normalizeAcpTokenUsage(raw, { foldThoughtIntoOutput: true });
}

/** 兼容导出：仅返回归一化后的 `AcpTurnTokenUsage`（委托给 {@link normalizeAcpPromptTokenUsage}）。 */
export function extractAcpPromptTokenUsage(
  response: { usage?: unknown; _meta?: unknown },
): AcpTurnTokenUsage | undefined {
  return normalizeAcpPromptTokenUsage(response).usage;
}

export function aggregateAcpTurnTokenUsage(
  items: Iterable<AcpTurnTokenUsage>,
): AcpTurnTokenUsage | undefined {
  let count = 0;
  let allThoughtFolded = true;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  let thoughtTokens = 0;
  let totalTokens = 0;
  for (const item of items) {
    count += 1;
    inputTokens += item.inputTokens;
    outputTokens += item.outputTokens;
    cachedReadTokens += item.cachedReadTokens;
    cachedWriteTokens += item.cachedWriteTokens;
    const itemThought = item.thoughtTokens ?? 0;
    thoughtTokens += itemThought;
    if (itemThought > 0 && !isAcpThoughtFolded(item)) {
      allThoughtFolded = false;
    }
    totalTokens += item.totalTokens;
  }
  if (count === 0) return undefined;
  const aggregated: AcpTurnTokenUsage = {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
    totalTokens,
  };
  if (thoughtTokens > 0 && allThoughtFolded && outputTokens >= thoughtTokens) {
    markAcpThoughtFolded(aggregated);
  }
  return aggregated;
}
