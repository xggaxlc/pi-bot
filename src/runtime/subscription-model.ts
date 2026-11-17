import type { ApiStreamOptions, Model, Provider, SimpleStreamOptions, TranscriptContext } from '@earendil-works/pi-ai';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { SUBSCRIPTION_NAME, SUBSCRIPTION_PROVIDER } from '../contracts/provider-auth.js';
import { ProviderAuthError, type SubscriptionAuth } from './provider-auth.js';

const SUBSCRIPTION_URL = 'https://api.openai.com/v1';
const subscriptionResponses = openaiProvider();
const knownOpenAIModels = new Map(subscriptionResponses.getModels().map((model) => [model.id, model]));

export function subscriptionModels(auth: SubscriptionAuth): Model<'openai-responses'>[] {
  try {
    return auth.availableModels.map(({ id, name }) => {
      const known = knownOpenAIModels.get(id);
      return {
        id, name, provider: SUBSCRIPTION_PROVIDER, api: 'openai-responses', baseUrl: SUBSCRIPTION_URL,
        input: known?.input ?? ['text'], reasoning: known?.reasoning ?? false,
        contextWindow: known?.contextWindow ?? 32_768, maxTokens: known?.maxTokens ?? 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        thinkingLevelMap: known?.thinkingLevelMap,
        compat: { supportsMaxOutputTokens: false, supportsDeveloperRole: true, supportsLongCacheRetention: false },
      };
    });
  } catch {
    // Keep other providers and startup operational if the catalog is unavailable.
    return [];
  }
}

function subscriptionError(message: string | undefined, status: number | undefined): string {
  if (status === 401 || /invalid_token|subscription_sharing_reauthorization_required/i.test(message ?? '')) {
    return 'ChatGPT 订阅授权已失效，请在模型厂商中重新登录。';
  }
  if (/subscription_sharing_(?:workplace_individual_)?usage_limit_exceeded|insufficient_quota/i.test(message ?? '')) {
    return 'ChatGPT 订阅用量已用完，请在 ChatGPT 设置中查看用量。';
  }
  if (status === 403 || status === 404 || /model_not_found|subscription_sharing_(?:scope_missing|access_denied)/i.test(message ?? '')) {
    return '此 ChatGPT 账号无法使用所选模型，请重新获取账号模型列表并选择。';
  }
  if (/subscription_sharing_unsupported_capability/i.test(message ?? '')) {
    return '此 ChatGPT 订阅模型不支持当前请求中的功能。';
  }
  return 'ChatGPT 订阅请求未完成，请稍后重试。';
}

interface SubscriptionResponsesPayload {
  input: Array<{ role?: string }>;
  tools?: unknown[];
  reasoning?: unknown;
  include?: unknown;
}

function subscriptionPayload(model: string, payload: SubscriptionResponsesPayload) {
  // Pi uses system messages for non-reasoning models. The subscription endpoint
  // accepts the same instructions with the developer role.
  const input = payload.input.map((item) => item.role === 'system' ? { ...item, role: 'developer' } : item);
  // SIWC accepts function declarations within a developer additional_tools item.
  // This preserves the tool names used by Pi's stream parser and conversation history.
  const tools = payload.tools;
  return {
    model,
    input: tools?.length ? [{ type: 'additional_tools', role: 'developer', tools }, ...input] : input,
    stream: true,
    store: false,
    reasoning: payload.reasoning,
    include: payload.include,
  };
}

/** Use Pi's Responses encoding and stream parser with credentials dedicated to this instance. */
export function subscriptionProvider(auth: SubscriptionAuth): Provider<'openai-responses'> {
  const getModels = () => subscriptionModels(auth);
  const request = (model: Model<'openai-responses'>, context: TranscriptContext,
    options: SimpleStreamOptions | ApiStreamOptions<'openai-responses'> | undefined, simple: boolean) => {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      let status: number | undefined;
      let completed = false;
      try {
        const selected = getModels().find((entry) => entry.id === model.id);
        if (!selected) throw new ProviderAuthError(auth.connected ? 'catalog_unavailable' : 'reauthorization_required');
        options?.signal?.throwIfAborted();
        const safeOptions = {
          signal: options?.signal,
          timeoutMs: options?.timeoutMs,
          apiKey: SUBSCRIPTION_PROVIDER,
          maxRetries: 0,
          cacheRetention: 'none' as const,
          fetch: (async (input, init) => {
            const request = new Request(input, init);
            if (request.url !== `${SUBSCRIPTION_URL}/responses` || request.method !== 'POST') {
              throw new ProviderAuthError('service_unavailable');
            }
            const response = await auth.requestResponses(await request.text(), request.signal);
            status = response.status;
            return response;
          }) satisfies typeof fetch,
          onProviderStreamEvent: (event: unknown) => {
            if (!event || typeof event !== 'object' || !('type' in event)) return;
            if (event.type === 'response.completed') completed = true;
          },
          onPayload: (payload: unknown) => subscriptionPayload(selected.id, payload as SubscriptionResponsesPayload),
        };
        const upstream = simple
          ? subscriptionResponses.streamSimple(selected, context, { ...safeOptions, reasoning: (options as SimpleStreamOptions | undefined)?.reasoning })
          : subscriptionResponses.stream(selected, context, { ...safeOptions, reasoningEffort: (options as ApiStreamOptions<'openai-responses'> | undefined)?.reasoningEffort });
        for await (const event of upstream) {
          if (event.type === 'error') {
            stream.push({ ...event, error: { ...event.error, errorMessage: subscriptionError(event.error.errorMessage, status) } });
          } else if (event.type === 'done' && !completed) {
            stream.push({ type: 'error', reason: 'error', error: {
              ...event.message, stopReason: 'error', errorMessage: 'ChatGPT 订阅响应中断，未收到完成事件。',
            } });
          } else {
            stream.push(event);
          }
        }
        stream.end();
      } catch (error) {
        const reason = options?.signal?.aborted ? 'aborted' : 'error';
        stream.push({
          type: 'error', reason,
          error: {
            role: 'assistant', content: [], api: 'openai-responses', provider: SUBSCRIPTION_PROVIDER,
            model: model.id, stopReason: reason, timestamp: Date.now(),
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            errorMessage: error instanceof ProviderAuthError ? error.message : subscriptionError(undefined, status),
          },
        });
        stream.end();
      }
    })();
    return stream;
  };
  return {
    id: SUBSCRIPTION_PROVIDER,
    name: SUBSCRIPTION_NAME,
    baseUrl: SUBSCRIPTION_URL,
    getModels,
    auth: {
      // The transport owns OAuth resolution, and refresh.
      // Do not give a caller or a second credential store a general bearer credential.
      apiKey: {
        name: SUBSCRIPTION_NAME,
        check: async () => getModels().length ? { type: 'oauth', source: SUBSCRIPTION_NAME } : undefined,
        resolve: async () => ({ auth: {}, source: SUBSCRIPTION_NAME }),
      },
    },
    stream: (model, context, options) => request(model, context, options, false),
    streamSimple: (model, context, options) => request(model, context, options, true),
  };
}
