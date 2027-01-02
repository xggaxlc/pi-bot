import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import type { Model, Api, AssistantMessageEvent } from '@earendil-works/pi-ai';
import { guardedFetch } from '../security/net-guard.js';

export const DIRECT = 'chatgpt-subscription';
export interface DirectCatalogEntry { id: string; name: string; selectable: boolean }
export class DirectConnection {
  entries: DirectCatalogEntry[] = [];
  status: 'empty' | 'available' | 'stale' = 'empty';
  private generation = 0;
  private allowed: Model<Api>[] = [];
  private readonly native: NonNullable<ReturnType<ModelRuntime['getProvider']>>;
  constructor(readonly runtime: ModelRuntime, private readonly fetchCatalog: typeof guardedFetch = guardedFetch) {
    const native = runtime.getProvider('openai');
    if (!native) throw Error('OpenAI provider unavailable');
    this.native = native;
    runtime.registerNativeProvider({ ...native, getModels: () => this.allowed, getAllModels: () => this.allowed });
  }
  private knownModels(): Map<string, Model<Api>> {
    return new Map(
      this.native.getModels()
        .filter(m => m.api === 'openai-responses')
        .map(m => [m.id, m]),
    );
  }
  clear(): void { this.generation++; this.entries = []; this.allowed = []; this.status = 'empty'; }
  async refresh(): Promise<void> {
    const epoch = this.generation;
    if (!this.runtime.isUsingSubscription('openai')) {
      this.status = 'empty';
      return;
    }
    try {
      const auth = await this.runtime.getAuth('openai');
      if (!auth?.auth.apiKey) throw Error();
      const result = await this.fetchCatalog('https://api.openai.com/v1/models', {
        headers: { authorization: `Bearer ${auth.auth.apiKey}` }, maxHops: 0,
      });
      if (!result.ok) throw Error();
      const data: unknown = JSON.parse(result.body);
      if (!data || typeof data !== 'object' || !('models' in data) || !Array.isArray(data.models)) throw Error();
      const known = this.knownModels();
      const entries: DirectCatalogEntry[] = [];
      const seen = new Set<string>();
      for (const item of data.models) {
        if (!item || typeof item !== 'object' || typeof item.slug !== 'string' || !item.slug.trim() || item.slug.length > 512) throw Error();
        if (seen.has(item.slug)) continue;
        seen.add(item.slug);
        entries.push({ id: item.slug, name: typeof item.display_name === 'string' ? item.display_name.slice(0, 512) : item.slug,
          selectable: known.has(item.slug) });
      }
      if (epoch !== this.generation) return;
      this.entries = entries;
      this.allowed = entries.flatMap(e => { const m = known.get(e.id); return m ? [m] : []; });
      this.status = 'available';
      await this.runtime.refresh({ allowNetwork: false });
    } catch { if (epoch === this.generation) this.status = 'stale'; }
  }
}

/** Application connection identity is decoded before native SDK lookup. Never mutate native models.
 * All Models operations from pi-ai 1.5.0 are dispatched explicitly; extra ModelRuntime APIs bind to base.
 */
export function connectModels(base: ModelRuntime, connection: DirectConnection): ModelRuntime {
  const direct = connection.runtime;
  const outward = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(outward);
    if (!value || typeof value !== 'object') return value;
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(Object.entries(obj).map(([key, v]) => [key,
      (key === 'provider' || key === 'providerId') && v === 'openai' ? DIRECT : outward(v)]));
  };
  const native = (value: unknown): unknown => {
    if (value === DIRECT) return 'openai';
    if (value && typeof value === 'object' && 'provider' in value && value.provider === DIRECT) return { ...value, provider: 'openai' };
    return value;
  };
  const lists = new Set(['getModels', 'getAllModels', 'getAvailable', 'getAllAvailable', 'getAvailableSnapshot', 'listCredentials']);
  const typedLists = new Set(['getModelsOfType', 'getAllAvailableOfType', 'getAvailableOfType']);
  const single = new Set(['getModel', 'getModelOfType', 'getPhysicalModel', 'getProvider', 'getAuth', 'checkAuth', 'login', 'logout', 'isUsingOAuth', 'isUsingSubscription', 'hasConfiguredAuth', 'getProviderAuthStatus', 'getRegisteredProviderConfig', 'getRegisteredNativeProvider', 'setRuntimeApiKey', 'removeRuntimeApiKey']);
  const operations = new Set(['stream', 'complete', 'streamSimple', 'completeSimple', 'streamDeferred', 'fetchDeferred', 'cancelDeferred', 'generateImages', 'classify', 'resolveModel']);
  const streamMethods = new Set(['stream', 'streamSimple', 'streamDeferred']);
  const invoke = (runtime: ModelRuntime, name: string, args: unknown[]): unknown => {
    const fn = Reflect.get(runtime, name) as (...args: unknown[]) => unknown;
    return fn.apply(runtime, args);
  };
  const mapped = (value: unknown): unknown => value instanceof Promise ? value.then(outward) : outward(value);
  const facade = Object.create(base) as ModelRuntime;
  const connected: ModelRuntime = new Proxy(facade, { get(target, prop) {
    if (Object.hasOwn(target, prop)) return Reflect.get(target, prop);
    if (typeof prop !== 'string') return Reflect.get(base, prop);
    const publicProvider = () => ({ ...direct.getProvider('openai')!, id: DIRECT, name: 'ChatGPT 订阅',
      auth: { oauth: direct.getProvider('openai')!.auth.oauth },
      getModels: () => connected.getModels(DIRECT), getAllModels: () => connected.getAllModels(DIRECT),
      stream: connected.stream.bind(connected), streamSimple: connected.streamSimple.bind(connected),
    });
    if (prop === 'getProviders') return () => [...base.getProviders(), publicProvider()];
    if (prop === 'getProvider') return (id: string) => id === DIRECT ? publicProvider() : base.getProvider(id);
    if (prop === 'dispose') {
      return async () => {
        const results = await Promise.allSettled([base.dispose(), direct.dispose()]);
        const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
        if (rejected) throw rejected.reason;
      };
    }
    if (prop === 'refresh') return async (options?: Parameters<ModelRuntime['refresh']>[0]) => {
      const a = await base.refresh(options && { ...options, providers: options.providers?.filter(p => p !== DIRECT) });
      if (!options?.providers || options.providers.includes(DIRECT)) {
        const b = await direct.refresh({ ...options, providers: ['openai'], allowNetwork: options?.allowNetwork ?? false });
        if (options?.allowNetwork && direct.isUsingSubscription('openai')) {
          await connection.refresh();
        }
        return { aborted: a.aborted || b.aborted, errors: new Map([...a.errors, ...[...b.errors].map(([id, e]) => [id === 'openai' ? DIRECT : id, e] as const)]) };
      }
      return a;
    };
    if (lists.has(prop) || typedLists.has(prop)) return (...args: unknown[]) => {
      const index = typedLists.has(prop) ? 1 : 0;
      const provider = args[index];
      if (provider === DIRECT) { const routed = [...args]; routed[index] = 'openai'; return mapped(invoke(direct, prop, routed)); }
      if (provider !== undefined) return invoke(base, prop, args);
      const left = invoke(base, prop, args);
      const rightArgs = [...args];
      if (prop !== 'listCredentials' && prop !== 'getAvailableSnapshot') rightArgs[index] = 'openai';
      const right = invoke(direct, prop, rightArgs);
      const merge = (a: unknown, b: unknown) => [...a as unknown[], ...outward(b) as unknown[]];
      return left instanceof Promise || right instanceof Promise ? Promise.all([left, right]).then(([a,b]) => merge(a,b)) : merge(left,right);
    };
    if (single.has(prop) || operations.has(prop)) return (...args: unknown[]) => {
      const providerIndex = prop === 'getModelOfType' ? 1 : 0;
      const first = args[providerIndex];
      const routed = first === DIRECT || (!!first && typeof first === 'object' && 'provider' in first && first.provider === DIRECT);
      if (!routed) return invoke(base, prop, args);
      if ((operations.has(prop) || prop === 'getAuth') && !direct.isUsingSubscription('openai')) {
        if (prop === 'getAuth') return Promise.resolve(undefined);
        throw new Error('ChatGPT 订阅未连接，请重新授权；不会改用 API key。');
      }
      const routedArgs = [...args]; routedArgs[providerIndex] = native(first);
      const result = invoke(direct, prop, routedArgs);
      if (streamMethods.has(prop)) {
        const stream = createAssistantMessageEventStream();
        void (async () => {
          try { for await (const event of result as AsyncIterable<AssistantMessageEvent>) stream.push(outward(event) as AssistantMessageEvent); }
          catch {
            const model = args[0] as Model<Api>;
            stream.push({ type: 'error', reason: 'error', error: {
              role: 'assistant', content: [], api: model.api, provider: DIRECT, model: model.id,
              stopReason: 'error', errorMessage: 'ChatGPT 订阅响应中断，请重试。', timestamp: Date.now(),
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            } });
          }
          finally { stream.end(); }
        })();
        return stream;
      }
      return mapped(result);
    };
    const value: unknown = Reflect.get(base, prop);
    return typeof value === 'function' ? value.bind(base) : value;
  } });
  return connected;
}
