/**
 * `session/prompt` 响应的 token 用量换算（纯函数，不碰 manager 状态）。
 *
 * 从 `manager/prompt.ts` 原样搬出，只为守住单文件 800 行棘轮；行为逐字未变。
 * 注：`usage-normalize.ts` 是同一族逻辑的落账口，这里的换算暂未合并过去（那一份同时在别处改动）。
 */
import type { AcpTurnTokenUsage } from './manager/types.js';

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function extractRawPromptUsage(response: { usage?: unknown; _meta?: unknown }): Record<string, unknown> | undefined {
  if (response.usage && typeof response.usage === 'object') {
    return response.usage as Record<string, unknown>;
  }
  const meta = response._meta;
  if (meta && typeof meta === 'object') {
    const quota = (meta as { quota?: unknown }).quota;
    if (quota && typeof quota === 'object') {
      const tokenCount = (quota as { token_count?: unknown }).token_count;
      if (tokenCount && typeof tokenCount === 'object') {
        return tokenCount as Record<string, unknown>;
      }
    }
  }
  return undefined;
}

export function extractAcpPromptTokenUsage(response: { usage?: unknown; _meta?: unknown }): AcpTurnTokenUsage | undefined {
  const raw = extractRawPromptUsage(response);
  if (!raw) return undefined;
  const hasAnyTokenField = [
    'inputTokens',
    'outputTokens',
    'cachedReadTokens',
    'cachedInputTokens',
    'cachedWriteTokens',
    'cacheWriteInputTokens',
    'thoughtTokens',
    'reasoningOutputTokens',
    'totalTokens',
  ].some((key) => typeof raw[key] === 'number' && Number.isFinite(raw[key]));
  if (!hasAnyTokenField) return undefined;
  const input = nonNegInt(raw.inputTokens);
  const rawOutput = nonNegInt(raw.outputTokens);
  const cachedRead = nonNegInt(raw.cachedReadTokens ?? raw.cachedInputTokens);
  const cachedWrite = nonNegInt(raw.cachedWriteTokens ?? raw.cacheWriteInputTokens);
  const thought = nonNegInt(raw.thoughtTokens ?? raw.reasoningOutputTokens);
  const reportedTotal = nonNegInt(raw.totalTokens);
  const output =
    thought > 0 && reportedTotal > 0 && input + cachedRead + cachedWrite + rawOutput + thought <= reportedTotal
      ? rawOutput + thought
      : rawOutput;
  const totalTokens = Math.max(reportedTotal, input + output + cachedRead + cachedWrite);
  return {
    inputTokens: input,
    outputTokens: output,
    cachedReadTokens: cachedRead,
    cachedWriteTokens: cachedWrite,
    ...(thought > 0 ? { thoughtTokens: thought } : {}),
    totalTokens,
  };
}

export function aggregateAcpTurnTokenUsage(
  items: Iterable<AcpTurnTokenUsage>,
): AcpTurnTokenUsage | undefined {
  let count = 0;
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
    thoughtTokens += item.thoughtTokens ?? 0;
    totalTokens += item.totalTokens;
  }
  if (count === 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
    totalTokens,
  };
}
