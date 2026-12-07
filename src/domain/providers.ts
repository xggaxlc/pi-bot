import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { builtinProviders, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import { createLogger } from '../log.js';
import type {
  BuiltinProviderPreset,
  FetchedModel,
  FetchModelsInput,
  FetchModelsResult,
  ModelCostConfig,
  ModelsJsonFile,
  ProbeResult,
  ProviderInput,
  ProviderModelInput,
  ProviderProbeInput,
  ProviderSummary,
  ProviderSummaryModel,
} from '../contracts/providers.js';
import { executeProviderGet, resolveProviderModelsRequest } from './provider-probe.js';

export type {
  BuiltinProviderPreset,
  FetchedModel,
  FetchModelsInput,
  FetchModelsResult,
  ModelsJsonFile,
  ProbeResult,
  ProviderInput,
  ProviderModelInput,
  ProviderProbeInput,
  ProviderSummary,
  ProviderSummaryModel,
};

const log = createLogger('providers');

export const KNOWN_APIS = new Set([
  'openai-completions',
  'openai-responses',
  'openai-codex-responses',
  'azure-openai-responses',
  'anthropic-messages',
  'google-generative-ai',
  'google-vertex',
  'bedrock-converse-stream',
  'mistral-conversations',
  'pi-messages',
]);

export const KNOWN_PROVIDERS = new Set<string>([
  ...getBuiltinProviders(),
  'moonshot',
  'cloudflare',
  'qwen',
  'perplexity',
  'cohere',
]);

export { listBuiltinProviderPresets } from './provider-probe.js';

export const STANDARD_THINKING_LEVELS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

/**
 * Builds a thinkingLevelMap from upstream reasoning levels.
 * Standard levels: minimal, low, medium, high, xhigh, max.
 * Case-insensitively matched levels are set to their standard level name,
 * unhit levels are explicitly set to null.
 */
export function buildThinkingLevelMap(levels: string[]): Record<string, string | null> {
  const normalized = new Set(levels.map((l) => l.trim().toLowerCase()));
  const map: Record<string, string | null> = {};
  for (const level of STANDARD_THINKING_LEVELS) {
    map[level] = normalized.has(level) ? level : null;
  }
  return map;
}

/** Resolves the path to models.json, respecting PI_MODELS_PATH override. */
export function resolveModelsJsonPath(): string {
  if (process.env.PI_MODELS_PATH) {
    return path.resolve(process.env.PI_MODELS_PATH);
  }
  return path.join(os.homedir(), '.pi', 'agent', 'models.json');
}

/** Read and parse models.json. Returns empty providers object if missing or corrupt. */
export function readModelsJson(customPath?: string): ModelsJsonFile {
  const filePath = customPath || resolveModelsJsonPath();
  if (!fs.existsSync(filePath)) {
    return { providers: {} };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return { providers: {} };
    }
    return parsed as ModelsJsonFile;
  } catch (error) {
    log.warn(`reading models.json from ${filePath} failed:`, error);
    return { providers: {} };
  }
}

/**
 * Atomically writes models.json using a temp file and fs.rename,
 * ensuring secure permissions (0o600) and atomic file replacement.
 */
export function writeModelsJson(data: ModelsJsonFile, customPath?: string): void {
  const filePath = customPath || resolveModelsJsonPath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const content = JSON.stringify(data, null, 2) + '\n';
  const tmpPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;

  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw error;
  }
}

/** Masks an API key for safe display to the client. */
export function maskApiKey(apiKey: string | undefined): {
  hasKey: boolean;
  apiKeyEnv?: string;
  apiKeyMask?: string;
} {
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    return { hasKey: false };
  }
  const trimmed = apiKey.trim();
  if (trimmed.startsWith('$')) {
    return {
      hasKey: true,
      apiKeyEnv: trimmed,
      apiKeyMask: trimmed,
    };
  }
  if (trimmed.length <= 8) {
    return {
      hasKey: true,
      apiKeyMask: '••••••••',
    };
  }
  const prefix = trimmed.slice(0, 3);
  const suffix = trimmed.slice(-4);
  return {
    hasKey: true,
    apiKeyMask: `${prefix}...${suffix}`,
  };
}

/**
 * Transforms a raw provider dictionary entry into a sanitized summary for frontend use.
 * Never includes raw plaintext secrets.
 */
export function toProviderSummary(
  id: string,
  raw: Record<string, unknown>,
  modelManager?: { models?: { getModels(p?: string): readonly any[] } },
): ProviderSummary {
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey : undefined;
  const masked = maskApiKey(apiKey);

  let models: ProviderSummaryModel[] = [];
  if (Array.isArray(raw.models)) {
    models = raw.models
      .filter((m) => m && typeof m === 'object' && typeof m.id === 'string')
      .map((m: any) => ({
        id: m.id,
        catalogMetadata: m.catalogMetadata === 'unknown' ? 'unknown' as const : undefined,
        name: m.name ?? m.id,
        contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : undefined,
        ...(typeof m.maxTokens === 'number' && Number.isFinite(m.maxTokens) && m.maxTokens > 0
          ? { maxTokens: m.maxTokens }
          : {}),
        reasoning: typeof m.reasoning === 'boolean' ? m.reasoning : undefined,
        input: Array.isArray(m.input) ? (m.input as ('text' | 'image')[]) : ['text'],
        ...(parseModelCost(m) ? { cost: parseModelCost(m) } : {}),
        thinkingLevels: Array.isArray(m.thinkingLevels) ? m.thinkingLevels : undefined,
        thinkingLevelMap: m.thinkingLevelMap && typeof m.thinkingLevelMap === 'object' ? m.thinkingLevelMap : undefined,
      }));
  } else if (modelManager?.models) {
    try {
      const runtimeModels = modelManager.models.getModels(id);
      if (Array.isArray(runtimeModels) && runtimeModels.length > 0) {
        models = runtimeModels.map((m: any) => ({
          id: m.id,
          name: m.name ?? m.id,
          contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : undefined,
          ...(typeof m.maxTokens === 'number' && Number.isFinite(m.maxTokens) && m.maxTokens > 0
            ? { maxTokens: m.maxTokens }
            : {}),
          reasoning: typeof m.reasoning === 'boolean' ? m.reasoning : undefined,
          input: Array.isArray(m.input) ? (m.input as ('text' | 'image')[]) : ['text'],
          ...(parseModelCost(m) ? { cost: parseModelCost(m) } : {}),
        }));
      }
    } catch {
      // ignore
    }
  }

  return {
    id,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id,
    api: typeof raw.api === 'string' && raw.api.trim() ? raw.api.trim() : undefined,
    baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? raw.baseUrl.trim() : undefined,
    hasKey: masked.hasKey,
    apiKeyEnv: masked.apiKeyEnv,
    apiKeyMask: masked.apiKeyMask,
    headers: raw.headers && typeof raw.headers === 'object' ? (raw.headers as Record<string, string>) : undefined,
    models,
  };
}

/** Lists all providers configured in models.json with masked keys and model summaries. */
export function listProviders(
  customPath?: string,
  modelManager?: { models?: { getModels(p?: string): readonly any[] } },
): ProviderSummary[] {
  const data = readModelsJson(customPath);
  const providers = data.providers || {};
  const results: ProviderSummary[] = [];

  for (const [id, raw] of Object.entries(providers)) {
    if (!raw || typeof raw !== 'object') continue;
    results.push(toProviderSummary(id, raw, modelManager));
  }
  return results;
}

/** Gets a single provider summary by id. */
export function getProviderSummary(
  providerId: string,
  customPath?: string,
  modelManager?: { models?: { getModels(p?: string): readonly any[] } },
): ProviderSummary | undefined {
  const data = readModelsJson(customPath);
  const raw = data.providers?.[providerId];
  if (!raw || typeof raw !== 'object') return undefined;
  return toProviderSummary(providerId, raw, modelManager);
}

/**
 * Saves (creates or updates) a provider in models.json.
 * Preserves all other configured providers.
 * If apiKey is omitted or matches the mask, keeps the existing apiKey.
 */
export function saveProvider(
  providerId: string,
  input: ProviderInput,
  customPath?: string,
): void {
  const data = readModelsJson(customPath);
  if (!data.providers || typeof data.providers !== 'object') {
    data.providers = {};
  }

  const existing = data.providers[providerId] || {};
  const existingApiKey = typeof existing.apiKey === 'string' ? existing.apiKey : undefined;

  let nextApiKey: string | undefined = existingApiKey;
  if (input.apiKey === null) {
    nextApiKey = undefined;
  } else if (typeof input.apiKey === 'string') {
    const trimmed = input.apiKey.trim();
    const existingMask = maskApiKey(existingApiKey).apiKeyMask;
    // Update if non-empty and not matching the mask
    if (trimmed && trimmed !== existingMask) {
      nextApiKey = trimmed;
    }
  }

  // 自建免密 Provider 保护：若未提供有效 apiKey（针对自建本地免密端点），默认持久化为 'dummy'
  // （符合底座 pi-coding-agent 约定：“The dummy key makes the model available to Pi”），
  // 杜绝因缺少 key 导致底座抛出 `Provider is not configured: xxx` 的无响应故障。
  if (!nextApiKey || !nextApiKey.trim()) {
    nextApiKey = 'dummy';
  }

  const updated: Record<string, unknown> = {
    ...existing,
  };

  if (input.name !== undefined) updated.name = input.name.trim();
  if (input.api !== undefined) updated.api = input.api.trim();
  if (input.baseUrl !== undefined) updated.baseUrl = input.baseUrl.trim();
  if (input.headers !== undefined) updated.headers = input.headers;
  if (input.compat !== undefined) updated.compat = input.compat;
  if (input.models !== undefined) {
    const existingModelsMap = new Map<string, Record<string, unknown>>();
    if (Array.isArray(existing.models)) {
      for (const em of existing.models) {
        if (em && typeof em === 'object' && 'id' in em && typeof em.id === 'string') {
          existingModelsMap.set(em.id, em as Record<string, unknown>);
        }
      }
    }

    updated.models = input.models.map((m) => {
      const prev = existingModelsMap.get(m.id) || {};
      const modelObj: Record<string, unknown> = {
        ...prev,
        ...m,
      };
      if (m.name === '' || m.name === null) {
        delete modelObj.name;
      }
      if (m.maxTokens === null) {
        delete modelObj.maxTokens;
      } else if (m.maxTokens !== undefined) {
        if (typeof m.maxTokens !== 'number' || !Number.isFinite(m.maxTokens) || m.maxTokens <= 0) {
          throw new Error(`模型「${m.id}」的最大输出长度必须为正整数`);
        }
        modelObj.maxTokens = Math.floor(m.maxTokens);
      } else if (prev.maxTokens !== undefined) {
        modelObj.maxTokens = prev.maxTokens;
      } else {
        delete modelObj.maxTokens;
      }
      if (m.catalogMetadata === null) {
        delete modelObj.catalogMetadata;
        // The baseline only describes the unverified entry; once the user asserts the facts it is noise.
        delete modelObj.catalogBaseline;
      }

      // 深度合并保留未显式传入的 input、cost 与 compat
      if (m.input !== undefined) {
        modelObj.input = m.input;
      } else if (prev.input !== undefined) {
        modelObj.input = prev.input;
      }

      if (m.cost !== undefined) {
        modelObj.cost = m.cost;
      } else if (prev.cost !== undefined) {
        modelObj.cost = prev.cost;
      }

      if (m.compat !== undefined) {
        modelObj.compat = m.compat;
      } else if (prev.compat !== undefined) {
        modelObj.compat = prev.compat;
      }

      if (Array.isArray(m.thinkingLevels) && m.thinkingLevels.length > 0) {
        modelObj.thinkingLevels = m.thinkingLevels;
        if (!m.thinkingLevelMap) {
          modelObj.thinkingLevelMap = buildThinkingLevelMap(m.thinkingLevels);
        }
      }
      if (m.thinkingLevelMap && typeof m.thinkingLevelMap === 'object') {
        modelObj.thinkingLevelMap = m.thinkingLevelMap;
      }
      return modelObj;
    });
  }

  updated.apiKey = nextApiKey;

  data.providers[providerId] = updated;
  writeModelsJson(data, customPath);
}

/** Removes a provider from models.json. */
export function deleteProvider(providerId: string, customPath?: string): boolean {
  const data = readModelsJson(customPath);
  if (!data.providers || !data.providers[providerId]) {
    return false;
  }
  delete data.providers[providerId];
  writeModelsJson(data, customPath);
  return true;
}

function buildProbeTarget(
  providerId: string,
  draft?: Pick<ProviderProbeInput, 'api' | 'baseUrl' | 'apiKey' | 'headers'>,
  customPath?: string,
) {
  const data = readModelsJson(customPath);
  const saved = (providerId ? data.providers?.[providerId] || {} : {}) as Record<string, unknown>;
  const savedApiKey = typeof saved.apiKey === 'string' ? saved.apiKey : undefined;
  const savedMask = maskApiKey(savedApiKey).apiKeyMask;
  return resolveProviderModelsRequest({ providerId, saved, savedMask, draft });
}

/**
 * Lightweight connectivity probe for a provider.
 * Does not modify any configuration files.
 */
export async function probeProvider(
  providerId: string,
  draft?: ProviderProbeInput,
  customPath?: string,
): Promise<ProbeResult> {
  const request = buildProbeTarget(providerId, draft, customPath);
  if (!request) {
    return {
      ok: false,
      status: 400,
      error: `未配置 baseUrl，且无法识别厂商 ${providerId} 的默认地址`,
    };
  }

  const outcome = await executeProviderGet(request, {
    timeoutMs: 5000,
    timeoutMessage: '探测请求超时（5 秒）',
    httpErrorFallback: '请求失败',
  });
  if (!outcome.ok) {
    return outcome;
  }
  return { ok: true, status: outcome.res.status };
}

let cachedBuiltinVisionIndex:
  | { byProviderAndId: Map<string, boolean>; byModelId: Map<string, boolean> }
  | undefined;

function getBuiltinVisionIndex(): { byProviderAndId: Map<string, boolean>; byModelId: Map<string, boolean> } {
  if (cachedBuiltinVisionIndex) return cachedBuiltinVisionIndex;

  const byProviderAndId = new Map<string, boolean>();
  const byModelId = new Map<string, boolean>();
  for (const provider of builtinProviders()) {
    const pid = provider.id.toLowerCase();
    for (const model of provider.getModels()) {
      const mid = model.id.toLowerCase();
      const supportsImage = Array.isArray(model.input) && model.input.includes('image');
      const fullKey = `${pid}/${mid}`;
      byProviderAndId.set(fullKey, Boolean(byProviderAndId.get(fullKey)) || supportsImage);
      byModelId.set(mid, Boolean(byModelId.get(mid)) || supportsImage);
    }
  }
  cachedBuiltinVisionIndex = { byProviderAndId, byModelId };
  return cachedBuiltinVisionIndex;
}

function stripRoutingSuffix(modelId: string): string[] {
  const candidates = new Set<string>([modelId]);
  let current = modelId.replace(/:[a-z0-9_-]+$/i, '');
  candidates.add(current);
  // Iteratively strip trailing thinking/routing tags (e.g. `-high`, `-build-fast`) used by gateways.
  for (let i = 0; i < 2; i++) {
    const next = current.replace(/-(minimal|low|medium|high|xhigh|max|fast|build|thinking)$/i, '');
    if (next === current || !next) break;
    candidates.add(next);
    current = next;
  }
  return Array.from(candidates);
}

/**
 * Fallback lookup against `@earendil-works/pi-ai` built-in models when an upstream `/models` payload
 * omits explicit modality/vision fields. Handles gateway prefixes like `opencode-go/deepseek-v4.1-flash`
 * or `remote-magpie/opencode-go/deepseek-v4.1-flash` and thinking suffixes like `cpa/gemini-3.8-flash-high`.
 */
export function resolveBuiltinModelVision(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return false;

  const { byProviderAndId, byModelId } = getBuiltinVisionIndex();
  const segments = normalized.split('/').filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    const providerAndModel = `${segments[i]}/${segments.slice(i + 1).join('/')}`;
    if (byProviderAndId.has(providerAndModel)) {
      return byProviderAndId.get(providerAndModel) === true;
    }
  }

  const exactCandidates: string[] = [normalized];
  if (segments.length >= 2) {
    exactCandidates.push(segments.slice(1).join('/'));
    exactCandidates.push(segments[segments.length - 1]!);
  }
  for (const exact of exactCandidates) {
    if (byModelId.has(exact)) {
      return byModelId.get(exact) === true;
    }
  }

  const candidateIds = new Set<string>(stripRoutingSuffix(normalized));
  const lastSegment = segments[segments.length - 1];
  if (lastSegment) {
    for (const c of stripRoutingSuffix(lastSegment)) {
      candidateIds.add(c);
    }
  }
  if (segments.length >= 2) {
    for (const c of stripRoutingSuffix(segments.slice(1).join('/'))) {
      candidateIds.add(c);
    }
  }

  for (const candidate of candidateIds) {
    if (byModelId.get(candidate) === true) {
      return true;
    }
  }
  return false;
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // `floor` matches `saveProvider` and the settings form: one value must not become 1000 in one place
    // and 1001 in another depending on which path parsed it.
    return Math.floor(raw);
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = parseInt(raw.trim(), 10);
    return n > 0 ? n : undefined;
  }
  return undefined;
}

/**
 * Runs every candidate through `parsePositiveInt` and keeps the first one that survives.
 *
 * A `??` chain cannot do this: `??` only skips `null` / `undefined`, so a broken upstream reporting `""`,
 * `0` or `-1` in an earlier field would win the chain and then parse to `undefined` — swallowing the
 * perfectly good value later down the list. Per-candidate parsing moves past those instead.
 */
function firstPositiveInt(candidates: readonly unknown[]): number | undefined {
  for (const raw of candidates) {
    const value = parsePositiveInt(raw);
    if (value !== undefined) return value;
  }
  return undefined;
}

function parseNonNegNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  }
  return undefined;
}

function firstNonNegNumber(candidates: readonly unknown[]): number | undefined {
  for (const raw of candidates) {
    const n = parseNonNegNumber(raw);
    if (n !== undefined) return n;
  }
  return undefined;
}

function scalePerMillion(perToken: number | undefined): number | undefined {
  if (perToken === undefined) return undefined;
  const scaled = perToken * 1_000_000;
  if (!Number.isFinite(scaled)) return undefined;
  return Number(scaled.toPrecision(12));
}

/**
 * 从 `/models` 元数据或 `models.json` 条目解析模型费率（美元 / 1M tokens）：
 * - 优先读已规整的 `cost: { input, output, cacheRead, cacheWrite }`；
 * - 否则读 OpenRouter / Magpie `/v1/models` 的 `pricing`（美元 / token，换算 × 1,000,000）。
 */
export function parseModelCost(raw: Record<string, unknown>): ModelCostConfig | undefined {
  const costObj = raw.cost && typeof raw.cost === 'object' ? (raw.cost as Record<string, unknown>) : undefined;
  if (costObj) {
    const input = parseNonNegNumber(costObj.input);
    const output = parseNonNegNumber(costObj.output);
    const cacheRead = parseNonNegNumber(costObj.cacheRead);
    const cacheWrite = parseNonNegNumber(costObj.cacheWrite);
    if (input !== undefined || output !== undefined || cacheRead !== undefined || cacheWrite !== undefined) {
      return {
        input: input ?? 0,
        output: output ?? 0,
        cacheRead: cacheRead ?? 0,
        cacheWrite: cacheWrite ?? 0,
      };
    }
  }

  const pricing =
    raw.pricing && typeof raw.pricing === 'object' ? (raw.pricing as Record<string, unknown>) : undefined;
  if (!pricing) return undefined;
  const prompt = firstNonNegNumber([pricing.prompt, pricing.input]);
  const completion = firstNonNegNumber([pricing.completion, pricing.output]);
  const cacheRead = firstNonNegNumber([pricing.input_cache_read, pricing.cache_read, pricing.cacheRead]);
  const cacheWrite = firstNonNegNumber([pricing.input_cache_write, pricing.cache_write, pricing.cacheWrite]);
  if (prompt === undefined && completion === undefined && cacheRead === undefined && cacheWrite === undefined) {
    return undefined;
  }
  const input = scalePerMillion(prompt);
  const output = scalePerMillion(completion);
  const scaledCacheRead = scalePerMillion(cacheRead);
  const scaledCacheWrite = scalePerMillion(cacheWrite);
  if (input === undefined && output === undefined && scaledCacheRead === undefined && scaledCacheWrite === undefined) {
    return undefined;
  }
  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: scaledCacheRead ?? 0,
    cacheWrite: scaledCacheWrite ?? 0,
  };
}

export function extractModelsFromResponse(raw: unknown): FetchedModel[] {
  if (!raw || typeof raw !== 'object') return [];
  const anyRaw = raw as Record<string, unknown>;
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : Array.isArray(anyRaw.data)
    ? anyRaw.data
    : Array.isArray(anyRaw.models)
    ? anyRaw.models
    : [];

  const results: FetchedModel[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    const rawId = m.id ?? m.name;
    if (typeof rawId !== 'string' || !rawId.trim()) continue;
    const id = rawId.trim().replace(/^models\//, '');
    const nameStr =
      typeof m.display_name === 'string' && m.display_name.trim()
        ? m.display_name.trim()
        : typeof m.displayName === 'string' && m.displayName.trim()
        ? m.displayName.trim()
        : typeof m.name === 'string' && m.name.trim()
        ? m.name.trim().replace(/^models\//, '')
        : id;
    const name = nameStr || id;

    // context window & max output tokens
    // Both are picked per candidate, not with one `??` chain: an upstream that reports `""` or `0` for its
    // preferred field must not shadow the valid value it reports in the next one.
    const explicitContextWindow = firstPositiveInt([
      m.context_window,
      m.context_length,
      m.max_context_length,
      m.inputTokenLimit,
      m.max_input_tokens,
    ]);
    const contextWindow = explicitContextWindow ?? firstPositiveInt([m.max_tokens]);

    const topProvider =
      m.top_provider && typeof m.top_provider === 'object' ? (m.top_provider as Record<string, unknown>) : undefined;
    const maxTokens = firstPositiveInt([
      m.max_output_tokens,
      m.maxOutputTokens,
      m.max_completion_tokens,
      m.maxCompletionTokens,
      topProvider?.max_completion_tokens,
      topProvider?.max_output_tokens,
      m.outputTokenLimit,
      m.output_token_limit,
      m.maxTokens,
      // Legacy endpoints report the context window as `max_tokens`; read it as an output limit only when a
      // valid explicit context value really exists, otherwise it would cap output at the window size.
      ...(explicitContextWindow === undefined ? [] : [m.max_tokens]),
    ]);

    // reasoning
    const reasoningLevels = Array.isArray(m.reasoning_levels)
      ? (m.reasoning_levels as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const supportedParams = Array.isArray(m.supported_parameters)
      ? (m.supported_parameters as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const features = Array.isArray(m.features)
      ? (m.features as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const reasoning =
      m.reasoning === true ||
      reasoningLevels.length > 0 ||
      supportedParams.includes('reasoning') ||
      features.includes('reasoning');

    const thinkingLevelMap = reasoningLevels.length > 0 ? buildThinkingLevelMap(reasoningLevels) : undefined;

    // 多模态 input 解析强化：优先读上游显式字段，若上游未提供任何模态字段则查内置目录兜底
    const arch = m.architecture && typeof m.architecture === 'object' ? (m.architecture as Record<string, unknown>) : undefined;
    const caps = m.capabilities && typeof m.capabilities === 'object' ? (m.capabilities as Record<string, unknown>) : undefined;
    const hasExplicitModality =
      Array.isArray(m.input) ||
      Array.isArray(arch?.input_modalities) ||
      (typeof arch?.modality === 'string' && arch.modality.trim() !== '') ||
      (typeof m.modality === 'string' && m.modality.trim() !== '') ||
      Array.isArray(m.input_modalities) ||
      Array.isArray(m.modalities) ||
      typeof caps?.vision === 'boolean' ||
      typeof caps?.image === 'boolean' ||
      typeof caps?.image_input === 'boolean' ||
      typeof m.supports_vision === 'boolean' ||
      typeof m.supportsVision === 'boolean' ||
      typeof m.vision === 'boolean' ||
      typeof m.vision === 'number' ||
      (typeof m.vision === 'string' && m.vision.trim() !== '');

    const upstreamVision =
      (Array.isArray(m.input) && m.input.some((x) => typeof x === 'string' && x.toLowerCase() === 'image')) ||
      (Array.isArray(arch?.input_modalities) && arch.input_modalities.some((x: unknown) => typeof x === 'string' && x.toLowerCase() === 'image')) ||
      (typeof arch?.modality === 'string' && arch.modality.toLowerCase().includes('image')) ||
      (typeof m.modality === 'string' && m.modality.toLowerCase().includes('image')) ||
      (Array.isArray(m.input_modalities) && m.input_modalities.some((x: unknown) => typeof x === 'string' && x.toLowerCase() === 'image')) ||
      (Array.isArray(m.modalities) && m.modalities.some((x: unknown) => typeof x === 'string' && x.toLowerCase() === 'image')) ||
      caps?.vision === true ||
      caps?.image === true ||
      caps?.image_input === true ||
      m.supports_vision === true ||
      m.supportsVision === true ||
      m.vision === true ||
      m.vision === 1 ||
      (typeof m.vision === 'string' && m.vision.trim().toLowerCase() === 'true');

    const hasVision = hasExplicitModality ? upstreamVision : resolveBuiltinModelVision(id);

    const input: ('text' | 'image')[] = hasVision ? ['text', 'image'] : ['text'];
    const cost = parseModelCost(m);

    results.push({
      id,
      name,
      contextWindow,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      reasoning,
      input,
      ...(cost !== undefined ? { cost } : {}),
      ...(reasoningLevels.length > 0 ? { thinkingLevels: reasoningLevels, thinkingLevelMap } : {}),
    });
  }
  return results;
}

export async function fetchProviderModels(
  input: FetchModelsInput,
  customPath?: string,
): Promise<FetchModelsResult> {
  const providerId = input.providerId || '';
  const request = buildProbeTarget(providerId, input, customPath);
  if (!request) {
    return {
      ok: false,
      error: '未配置 baseUrl，无法请求模型列表',
    };
  }

  const outcome = await executeProviderGet(request, {
    timeoutMs: 10000,
    timeoutMessage: '请求超时（10 秒）',
    httpErrorFallback: '拉取模型列表失败',
  });
  if (!outcome.ok) {
    return {
      ok: false,
      error: outcome.error,
    };
  }

  const json = await outcome.res.json().catch(() => null);
  if (!json) {
    return {
      ok: false,
      error: '上游接口未返回有效的 JSON 数据',
    };
  }

  const models = extractModelsFromResponse(json);
  return {
    ok: true,
    models,
  };
}
