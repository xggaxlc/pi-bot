import type { ProviderProbeInput } from '../contracts/providers.js';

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

/** Built-in default base URLs for well-known providers when `baseUrl` is omitted. */
export function defaultBaseUrl(providerId: string): string {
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
    defaultBaseUrl(providerId);

  if (!baseUrl) return undefined;

  const cleanBase = baseUrl.trim().replace(/\/+$/, '');
  const customHeaders: Record<string, string> = {
    ...((saved.headers && typeof saved.headers === 'object' ? saved.headers : {}) as Record<string, string>),
    ...(draft?.headers || {}),
  };

  let url: string;
  const headers: Record<string, string> = { ...customHeaders };

  if (api === 'anthropic-messages') {
    url = `${cleanBase}/v1/models`;
    if (resolvedKey) headers['x-api-key'] = resolvedKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (api === 'google-generative-ai') {
    url = `${cleanBase}/v1beta/models${resolvedKey ? `?key=${encodeURIComponent(resolvedKey)}` : ''}`;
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
