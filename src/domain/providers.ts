import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../log.js';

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

export const KNOWN_PROVIDERS = new Set([
  'amazon-bedrock',
  'ant-ling',
  'anthropic',
  'google',
  'google-vertex',
  'openai',
  'azure',
  'openai-codex',
  'radius',
  'typesafe',
  'nvidia',
  'deepseek',
  'github-copilot',
  'xai',
  'groq',
  'cerebras',
  'openrouter',
  'vercel-ai-gateway',
  'zai',
  'zai-coding-cn',
  'mistral',
  'minimax',
  'minimax-cn',
  'moonshotai',
  'moonshotai-cn',
  'moonshot',
  'huggingface',
  'fireworks',
  'together',
  'baseten',
  'opencode',
  'opencode-go',
  'kimi-coding',
  'meta',
  'cloudflare-workers-ai',
  'cloudflare-ai-gateway',
  'cloudflare',
  'qwen-token-plan',
  'qwen-token-plan-cn',
  'qwen-token-plan-individual',
  'qwen',
  'xiaomi',
  'xiaomi-token-plan-cn',
  'xiaomi-token-plan-ams',
  'xiaomi-token-plan-sgp',
  'perplexity',
  'cohere',
]);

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

export interface ProviderModelInput {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: ('text' | 'image')[];
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  compat?: Record<string, unknown>;
  thinkingLevels?: string[];
  thinkingLevelMap?: Record<string, string | null>;
  [key: string]: unknown;
}

export interface ProviderInput {
  name?: string;
  api?: string;
  baseUrl?: string;
  apiKey?: string | null;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  models?: ProviderModelInput[];
  [key: string]: unknown;
}

export interface ProviderSummaryModel {
  id: string;
  name: string;
  contextWindow?: number;
  reasoning?: boolean;
  input?: ('text' | 'image')[];
  thinkingLevels?: string[];
  thinkingLevelMap?: Record<string, string | null>;
}

export interface ProviderSummary {
  id: string;
  name: string;
  api?: string;
  baseUrl?: string;
  hasKey: boolean;
  apiKeyEnv?: string;
  apiKeyMask?: string;
  headers?: Record<string, string>;
  models: ProviderSummaryModel[];
}

export interface ModelsJsonFile {
  $schema?: string;
  providers?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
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
        name: m.name ?? m.id,
        contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : undefined,
        reasoning: typeof m.reasoning === 'boolean' ? m.reasoning : undefined,
        input: Array.isArray(m.input) ? (m.input as ('text' | 'image')[]) : ['text'],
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
          reasoning: typeof m.reasoning === 'boolean' ? m.reasoning : undefined,
          input: Array.isArray(m.input) ? (m.input as ('text' | 'image')[]) : ['text'],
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
        if (em && typeof em === 'object' && typeof (em as any).id === 'string') {
          existingModelsMap.set((em as any).id, em as Record<string, unknown>);
        }
      }
    }

    updated.models = input.models.map((m) => {
      const prev = existingModelsMap.get(m.id) || {};
      const modelObj: Record<string, unknown> = {
        ...prev,
        ...m,
      };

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

export interface ProviderProbeInput {
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  headers?: Record<string, string>;
}

export interface ProbeResult {
  ok: boolean;
  status: number;
  error?: string;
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
  const data = readModelsJson(customPath);
  const saved = (data.providers?.[providerId] || {}) as Record<string, unknown>;

  const savedApiKey = typeof saved.apiKey === 'string' ? saved.apiKey : undefined;
  const savedMask = maskApiKey(savedApiKey).apiKeyMask;

  let apiKey: string | undefined = savedApiKey;
  if (draft?.apiKey && draft.apiKey !== savedMask) {
    apiKey = draft.apiKey;
  }

  let resolvedKey = apiKey;
  if (resolvedKey?.startsWith('$')) {
    const envVar = resolvedKey.slice(1);
    resolvedKey = process.env[envVar] || '';
  }

  const api = draft?.api || (typeof saved.api === 'string' ? saved.api : 'openai-completions');
  const baseUrl =
    (draft?.baseUrl || (typeof saved.baseUrl === 'string' ? saved.baseUrl : '')) ||
    defaultBaseUrl(providerId);

  if (!baseUrl) {
    return {
      ok: false,
      status: 400,
      error: `未配置 baseUrl，且无法识别厂商 ${providerId} 的默认地址`,
    };
  }

  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  const customHeaders: Record<string, string> = {
    ...((saved.headers && typeof saved.headers === 'object' ? saved.headers : {}) as Record<string, string>),
    ...(draft?.headers || {}),
  };

  let probeUrl: string;
  const requestHeaders: Record<string, string> = { ...customHeaders };

  if (api === 'anthropic-messages') {
    probeUrl = `${cleanBase}/v1/models`;
    if (resolvedKey) requestHeaders['x-api-key'] = resolvedKey;
    requestHeaders['anthropic-version'] = '2023-06-01';
  } else if (api === 'google-generative-ai') {
    probeUrl = `${cleanBase}/v1beta/models${resolvedKey ? `?key=${encodeURIComponent(resolvedKey)}` : ''}`;
  } else {
    // OpenAI completions / responses / default
    probeUrl = cleanBase.endsWith('/models') ? cleanBase : `${cleanBase}/models`;
    if (resolvedKey) {
      requestHeaders['authorization'] = `Bearer ${resolvedKey}`;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('探测请求超时（5 秒）')), 5000);

  try {
    const res = await fetch(probeUrl, {
      method: 'GET',
      headers: requestHeaders,
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (res.ok) {
      return { ok: true, status: res.status };
    }
    const text = await res.text().catch(() => '');
    const snippet = text.slice(0, 200).trim();
    return {
      ok: false,
      status: res.status,
      error: `HTTP ${res.status}: ${res.statusText || snippet || '请求失败'}`,
    };
  } catch (err: any) {
    clearTimeout(timer);
    return {
      ok: false,
      status: 0,
      error: err?.message || String(err),
    };
  }
}

function defaultBaseUrl(providerId: string): string {
  switch (providerId) {
    case 'openai':
      return 'https://api.openai.com/v1';
    case 'anthropic':
      return 'https://api.anthropic.com';
    case 'deepseek':
      return 'https://api.deepseek.com';
    case 'groq':
      return 'https://api.groq.com/openai/v1';
    case 'openrouter':
      return 'https://openrouter.ai/api/v1';
    case 'mistral':
      return 'https://api.mistral.ai/v1';
    default:
      return '';
  }
}

export interface FetchedModel {
  id: string;
  name: string;
  contextWindow?: number;
  reasoning: boolean;
  input?: ('text' | 'image')[];
  thinkingLevels?: string[];
  thinkingLevelMap?: Record<string, string | null>;
}

export interface FetchModelsInput extends ProviderProbeInput {
  providerId?: string;
  api?: string;
}

export interface FetchModelsResult {
  ok: boolean;
  models?: FetchedModel[];
  error?: string;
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

    // context window
    const cwRaw = m.context_window ?? m.context_length ?? m.max_context_length ?? m.inputTokenLimit ?? m.max_tokens;
    let contextWindow: number | undefined;
    if (typeof cwRaw === 'number' && Number.isFinite(cwRaw) && cwRaw > 0) {
      contextWindow = Math.round(cwRaw);
    } else if (typeof cwRaw === 'string' && /^\d+$/.test(cwRaw.trim())) {
      contextWindow = parseInt(cwRaw.trim(), 10);
    }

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

    // 多模态 input 解析强化
    const arch = m.architecture && typeof m.architecture === 'object' ? (m.architecture as Record<string, unknown>) : undefined;
    const caps = m.capabilities && typeof m.capabilities === 'object' ? (m.capabilities as Record<string, unknown>) : undefined;
    const hasVision =
      (Array.isArray(m.input) && m.input.some((x) => typeof x === 'string' && x.toLowerCase() === 'image')) ||
      (Array.isArray(arch?.input_modalities) && arch.input_modalities.some((x: unknown) => typeof x === 'string' && x.toLowerCase() === 'image')) ||
      (typeof arch?.modality === 'string' && arch.modality.toLowerCase().includes('image')) ||
      (Array.isArray(m.input_modalities) && m.input_modalities.some((x: unknown) => typeof x === 'string' && x.toLowerCase() === 'image')) ||
      (Array.isArray(m.modalities) && m.modalities.some((x: unknown) => typeof x === 'string' && x.toLowerCase() === 'image')) ||
      caps?.vision === true ||
      m.vision === true ||
      m.vision === 1;

    const input: ('text' | 'image')[] = hasVision ? ['text', 'image'] : ['text'];

    results.push({
      id,
      name,
      contextWindow,
      reasoning,
      input,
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
  const data = readModelsJson(customPath);
  const saved = (providerId ? data.providers?.[providerId] || {} : {}) as Record<string, unknown>;

  const savedApiKey = typeof saved.apiKey === 'string' ? saved.apiKey : undefined;
  const savedMask = maskApiKey(savedApiKey).apiKeyMask;

  let apiKey: string | undefined = savedApiKey;
  if (input.apiKey && input.apiKey !== savedMask) {
    apiKey = input.apiKey;
  }

  let resolvedKey = apiKey;
  if (resolvedKey?.startsWith('$')) {
    const envVar = resolvedKey.slice(1);
    resolvedKey = process.env[envVar] || '';
  }

  const api = input.api || (typeof saved.api === 'string' ? saved.api : 'openai-completions');
  const baseUrl =
    (input.baseUrl || (typeof saved.baseUrl === 'string' ? saved.baseUrl : '')) ||
    defaultBaseUrl(providerId);

  if (!baseUrl) {
    return {
      ok: false,
      error: `未配置 baseUrl，无法请求模型列表`,
    };
  }

  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  const customHeaders: Record<string, string> = {
    ...((saved.headers && typeof saved.headers === 'object' ? saved.headers : {}) as Record<string, string>),
    ...(input.headers || {}),
  };

  let url: string;
  const requestHeaders: Record<string, string> = { ...customHeaders };

  if (api === 'anthropic-messages') {
    url = `${cleanBase}/v1/models`;
    if (resolvedKey) requestHeaders['x-api-key'] = resolvedKey;
    requestHeaders['anthropic-version'] = '2023-06-01';
  } else if (api === 'google-generative-ai') {
    url = `${cleanBase}/v1beta/models${resolvedKey ? `?key=${encodeURIComponent(resolvedKey)}` : ''}`;
  } else {
    // OpenAI completions / responses / default
    url = cleanBase.endsWith('/models') ? cleanBase : `${cleanBase}/models`;
    if (resolvedKey) {
      requestHeaders['authorization'] = `Bearer ${resolvedKey}`;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('请求超时（10 秒）')), 10000);

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: requestHeaders,
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const snippet = text.slice(0, 200).trim();
      return {
        ok: false,
        error: `HTTP ${res.status}: ${res.statusText || snippet || '拉取模型列表失败'}`,
      };
    }

    const json = await res.json().catch(() => null);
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
  } catch (err: any) {
    clearTimeout(timer);
    return {
      ok: false,
      error: err?.message || String(err),
    };
  }
}
