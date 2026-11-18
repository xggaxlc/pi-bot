import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import type { BuiltinProviderPreset, ProviderProbeInput } from '../contracts/providers.js';

/** Resolved HTTP target and headers for querying a provider's models endpoint. */
export interface ProviderProbeRequest {
  url: string;
  headers: Record<string, string>;
}

/** Input needed to build a provider models endpoint request from saved config + unsaved draft fields. */
export interface ResolveProviderRequestInput {
  providerId: string;
  saved: Record<string, unknown>;
  savedMask?: string;
  draft?: Pick<ProviderProbeInput, 'api' | 'baseUrl' | 'apiKey' | 'headers'>;
}

/** Options for {@link executeProviderGet}. */
export interface ProviderGetOptions {
  timeoutMs: number;
  timeoutMessage: string;
  httpErrorFallback: string;
}

/** Result of {@link executeProviderGet}. */
export type ProviderGetResult =
  | { ok: true; res: Response }
  | { ok: false; status: number; error: string };

const PROVIDER_ENV_KEY_HINTS: Record<string, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  azure: 'AZURE_OPENAI_API_KEY',
  google: 'GEMINI_API_KEY',
  'google-vertex': 'GOOGLE_CLOUD_API_KEY',
  'amazon-bedrock': 'AWS_BEARER_TOKEN_BEDROCK',
  deepseek: 'DEEPSEEK_API_KEY',
  groq: 'GROQ_API_KEY',
  cerebras: 'CEREBRAS_API_KEY',
  xai: 'XAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  'vercel-ai-gateway': 'AI_GATEWAY_API_KEY',
  zai: 'ZAI_API_KEY',
  'zai-coding-cn': 'ZAI_CODING_CN_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  minimax: 'MINIMAX_API_KEY',
  'minimax-cn': 'MINIMAX_CN_API_KEY',
  moonshotai: 'MOONSHOT_API_KEY',
  'moonshotai-cn': 'MOONSHOT_API_KEY',
  moonshot: 'MOONSHOT_API_KEY',
  huggingface: 'HF_TOKEN',
  fireworks: 'FIREWORKS_API_KEY',
  together: 'TOGETHER_API_KEY',
  baseten: 'BASETEN_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  opencode: 'OPENCODE_API_KEY',
  'opencode-go': 'OPENCODE_API_KEY',
  'kimi-coding': 'KIMI_API_KEY',
  meta: 'META_API_KEY',
  'cloudflare-workers-ai': 'CLOUDFLARE_API_KEY',
  'cloudflare-ai-gateway': 'CLOUDFLARE_API_KEY',
  cloudflare: 'CLOUDFLARE_API_KEY',
  xiaomi: 'XIAOMI_API_KEY',
  'xiaomi-token-plan-cn': 'XIAOMI_TOKEN_PLAN_CN_API_KEY',
  'xiaomi-token-plan-ams': 'XIAOMI_TOKEN_PLAN_AMS_API_KEY',
  'xiaomi-token-plan-sgp': 'XIAOMI_TOKEN_PLAN_SGP_API_KEY',
  qwen: 'DASHSCOPE_API_KEY',
  'qwen-token-plan': 'QWEN_TOKEN_PLAN_API_KEY',
  'qwen-token-plan-cn': 'QWEN_TOKEN_PLAN_CN_API_KEY',
  'qwen-token-plan-individual': 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
  'qwen-token-plan-individual-cn': 'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY',
  perplexity: 'PERPLEXITY_API_KEY',
  cohere: 'COHERE_API_KEY',
  radius: 'RADIUS_API_KEY',
};

interface BuiltinProviderCacheEntry {
  preset: BuiltinProviderPreset;
  baseUrlByApi: Map<string, string>;
}

let cachedBuiltinInfo: Map<string, BuiltinProviderCacheEntry> | undefined;
let cachedBuiltinPresets: BuiltinProviderPreset[] | undefined;

function ensureBuiltinCache(): Map<string, BuiltinProviderCacheEntry> {
  if (cachedBuiltinInfo) return cachedBuiltinInfo;

  cachedBuiltinInfo = new Map<string, BuiltinProviderCacheEntry>();
  const presets: BuiltinProviderPreset[] = [];

  for (const provider of builtinProviders()) {
    const models = provider.getModels();
    if (models.length === 0) continue;

    const apiCounts = new Map<string, number>();
    const baseUrlByApi = new Map<string, string>();
    let firstNonTemplateUrl: string | undefined;

    for (const model of models) {
      const api = typeof model.api === 'string' && model.api ? model.api : undefined;
      if (api) {
        apiCounts.set(api, (apiCounts.get(api) ?? 0) + 1);
      }
      const rawUrl = typeof model.baseUrl === 'string' ? model.baseUrl.trim() : '';
      if (rawUrl && !rawUrl.includes('{')) {
        if (!firstNonTemplateUrl) firstNonTemplateUrl = rawUrl;
        if (api && !baseUrlByApi.has(api)) {
          baseUrlByApi.set(api, rawUrl);
        }
      }
    }

    let apiProtocol = 'openai-completions';
    let maxCount = -1;
    for (const [api, count] of apiCounts) {
      if (count > maxCount) {
        apiProtocol = api;
        maxCount = count;
      }
    }

    const preset: BuiltinProviderPreset = {
      id: provider.id,
      name: provider.name,
      apiProtocol,
      defaultBaseUrl: baseUrlByApi.get(apiProtocol) ?? firstNonTemplateUrl,
      envKeyHint: PROVIDER_ENV_KEY_HINTS[provider.id],
      modelCount: models.length,
      supportsApiKey: Boolean(provider.auth.apiKey),
      supportsOAuth: Boolean(provider.auth.oauth),
      isSubscription: provider.auth.oauth?.isSubscription === true,
    };

    cachedBuiltinInfo.set(provider.id, { preset, baseUrlByApi });
    presets.push(preset);
  }

  cachedBuiltinPresets = presets;
  return cachedBuiltinInfo;
}

/** Returns metadata for all built-in chat providers supported by `@earendil-works/pi-ai`. */
export function listBuiltinProviderPresets(): BuiltinProviderPreset[] {
  ensureBuiltinCache();
  return cachedBuiltinPresets ?? [];
}

/** Built-in default base URLs for well-known providers when `baseUrl` is omitted. */
export function defaultBaseUrl(providerId: string, api?: string): string {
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
    default: {
      const entry = ensureBuiltinCache().get(providerId);
      if (!entry) return '';
      if (api && entry.baseUrlByApi.has(api)) {
        return entry.baseUrlByApi.get(api) || '';
      }
      return entry.preset.defaultBaseUrl || '';
    }
  }
}

/**
 * Resolve the effective API key, endpoint URL, and request headers for probing or fetching models from a provider.
 * Returns `undefined` when no `baseUrl` is configured and `providerId` has no known default.
 */
export function resolveProviderModelsRequest(
  input: ResolveProviderRequestInput,
): ProviderProbeRequest | undefined {
  const { providerId, saved, savedMask, draft } = input;
  const savedApiKey = typeof saved.apiKey === 'string' ? saved.apiKey : undefined;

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
    defaultBaseUrl(providerId, api);

  if (!baseUrl) return undefined;

  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  const customHeaders: Record<string, string> = {
    ...((saved.headers && typeof saved.headers === 'object' ? saved.headers : {}) as Record<string, string>),
    ...draft?.headers,
  };

  let url: string;
  const headers: Record<string, string> = { ...customHeaders };

  if (api === 'anthropic-messages') {
    url = `${cleanBase}/v1/models`;
    if (resolvedKey) headers['x-api-key'] = resolvedKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (api === 'google-generative-ai') {
    const modelsPath = cleanBase.endsWith('/v1beta') ? `${cleanBase}/models` : `${cleanBase}/v1beta/models`;
    url = `${modelsPath}${resolvedKey ? `?key=${encodeURIComponent(resolvedKey)}` : ''}`;
  } else {
    // OpenAI completions / responses / default
    url = cleanBase.endsWith('/models') ? cleanBase : `${cleanBase}/models`;
    if (resolvedKey) {
      headers['authorization'] = `Bearer ${resolvedKey}`;
    }
  }

  return { url, headers };
}

/**
 * Perform a timed GET request against a resolved provider models endpoint and normalize HTTP / transport failures.
 */
export async function executeProviderGet(
  request: ProviderProbeRequest,
  options: ProviderGetOptions,
): Promise<ProviderGetResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(options.timeoutMessage)), options.timeoutMs);

  try {
    const res = await fetch(request.url, {
      method: 'GET',
      headers: request.headers,
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (res.ok) {
      return { ok: true, res };
    }
    const text = await res.text().catch(() => '');
    const snippet = text.slice(0, 200).trim();
    return {
      ok: false,
      status: res.status,
      error: `HTTP ${res.status}: ${res.statusText || snippet || options.httpErrorFallback}`,
    };
  } catch (err: unknown) {
    clearTimeout(timer);
    return {
      ok: false,
      status: 0,
      error: err instanceof Error && err.message ? err.message : String(err),
    };
  }
}
