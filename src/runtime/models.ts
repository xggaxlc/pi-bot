import fs from 'node:fs';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { clampThinkingLevel as clampToModelThinking, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { Model } from '@earendil-works/pi-ai';
import type { Api } from '@earendil-works/pi-ai';
import { THINKING_LEVELS } from '../domain/types.js';
import type { ModelInfo, ModelRef, ThinkingLevel } from '../domain/types.js';
import { readGlobalSettings } from '../domain/settings.js';
import { resolveModelsJsonPath } from '../domain/providers.js';
import { createLogger } from '../log.js';
import { SUBSCRIPTION_PROVIDER } from '../contracts/provider-auth.js';
import { ProviderAuthError, type SubscriptionAuth } from './provider-auth.js';
import { subscriptionModels, subscriptionProvider } from './subscription-model.js';

const log = createLogger('models');

/**
 * 没有任何厂商可用时 `sendUserMessage` 抛这个（G-14，D152）。
 *
 * 一个类型而不是一句话：路由要把开 `code: 'no_model'` 给前端，前端按码显示引导文案。文案同时留在后端，
 * 所以 CLI / 脚本 / 未来的 caller 拿到的也是同一个句子，不需要各自抄一份。
 */
export const NO_MODEL_MESSAGE = '还没有可用的模型。请先在设置里添加模型厂商。';

export class NoModelConfiguredError extends Error {
  readonly code = 'no_model';
  constructor() {
    super(NO_MODEL_MESSAGE);
    this.name = 'NoModelConfiguredError';
  }
}

interface ModelsJsonMeta {
  providers: Set<string> | null;
  thinkingLevels: Map<string, string[]>;
}

interface ModelsJsonCacheEntry extends ModelsJsonMeta {
  path: string;
  mtimeMs: number;
  size: number;
}

/**
 * Model catalog. `ModelRuntime` implements pi-ai's `Models`, so it plugs straight into the Harness,
 * and it reads the same `~/.pi/agent/models.json` the Pi CLI uses. No provider heuristics: a bot's
 * model comes from `bot.yaml`, and `defaultModelRef()` only picks a fallback when a bot has none.
 */
export class ModelManager {
  private runtime: ModelRuntime | undefined;
  private initialized = false;
  private modelsJsonCache: ModelsJsonCacheEntry | null = null;
  private _catalogVersion = 0;

  constructor(private readonly subscription?: SubscriptionAuth) {
    subscription?.watchCatalog(() => {
      this.registerSubscription();
      this._catalogVersion += 1;
    });
  }

  private registerSubscription(): void {
    if (this.subscription) this.runtime?.registerNativeProvider(subscriptionProvider(this.subscription));
  }

  private subscriptionModel(id: string): Model<'openai-responses'> | undefined {
    return this.subscription && subscriptionModels(this.subscription).find((model) => model.id === id);
  }

  requireSubscriptionModel(ref: ModelRef | undefined): void {
    if (ref?.provider !== SUBSCRIPTION_PROVIDER) return;
    if (!this.subscription?.connected) throw new ProviderAuthError('reauthorization_required');
    if (!this.subscriptionModel(ref.modelId)) throw new ProviderAuthError('catalog_unavailable');
  }

  get catalogVersion(): number {
    return this._catalogVersion;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    const modelsPath = resolveModelsJsonPath();
    try {
      this.runtime = await ModelRuntime.create({
        modelsPath: fs.existsSync(modelsPath) ? modelsPath : undefined,
      } as never);
      this.registerSubscription();
      log.info(`loaded ${this.list().length} models`);
    } catch (error) {
      log.warn('models.json unavailable, falling back to built-in catalog', error);
      try {
        this.runtime = await ModelRuntime.create();
        this.registerSubscription();
      } catch (fallbackError) {
        log.error('no model catalog available', fallbackError);
      }
    }
    this._catalogVersion += 1;
    this.initialized = true;
  }

  /**
   * Recreates the ModelRuntime instance from models.json and hot-reloads the catalog
   * without needing to restart the server.
   */
  async reload(): Promise<void> {
    this.modelsJsonCache = null;
    const modelsPath = resolveModelsJsonPath();
    const newRuntime = await ModelRuntime.create({
      modelsPath: fs.existsSync(modelsPath) ? modelsPath : undefined,
    } as never);
    this.runtime = newRuntime;
    this.registerSubscription();
    this._catalogVersion += 1;
    log.info(`hot-reloaded ${this.list().length} models`);
  }

  get models(): ModelRuntime {
    if (!this.runtime) throw new Error('ModelManager 未初始化');
    return this.runtime;
  }

  /**
   * Chat models the user actually configured in `models.json`.
   *
   * The built-in catalog (Claude, Gemini, GPT, …) stays available to `resolve()` only, never to the picker:
   * listing 1592 models a user never configured is what made a fresh install choose `amazon-bedrock` and answer
   * every message with an English provider error (G-14, D152). No `models.json`, or a `providers` object with no
   * keys, means **nothing is configured**, so the list is empty and the UI shows the guide card instead of a
   * picker. A file we cannot *read* is different: we fall back to the full catalog rather than pretend the user
   * configured nothing when the truth is that we could not tell.
   */
  list(): ModelInfo[] {
    if (!this.runtime) return [];
    const allowed = this.configuredProviderIds();
    const configured = this.runtime.getModels().filter((model) =>
      model.provider !== SUBSCRIPTION_PROVIDER && (allowed === null || allowed.has(model.provider)));
    const subscribed = this.subscription ? subscriptionModels(this.subscription) : [];
    return [...configured, ...subscribed].map((model) => this.toInfo(model));
  }

  private toInfo(model: Model<Api>): ModelInfo {
    return {
      id: model.id,
      name: model.name ?? model.id,
      provider: model.provider,
      reasoning: 'reasoning' in model ? Boolean(model.reasoning) : false,
      contextWindow: 'contextWindow' in model ? Number(model.contextWindow) : undefined,
      thinkingLevels: this.resolveThinkingLevels(model),
    };
  }

  /**
   * Context window of a configured model, when the catalog knows it.
   *
   * `getModel(provider, id)` misses ids that carry a provider prefix (a bot.yaml model keeps the full
   * catalog id, e.g. `remote-magpie/opencode-go/…`), while `list()` reads the same catalog and does
   * resolve them. So the direct lookup comes first and the catalog is the fallback: exact first, then a
   * prefix-tolerant match, then the id alone.
   */
  contextWindow(ref: ModelRef | undefined): number | undefined {
    if (!this.runtime || !ref) return undefined;
    if (ref.provider === SUBSCRIPTION_PROVIDER) return this.subscriptionModel(ref.modelId)?.contextWindow;
    const direct = this.runtime.getModel(ref.provider, ref.modelId);
    const directSize = direct && 'contextWindow' in direct ? Number(direct.contextWindow) : 0;
    if (directSize > 0) return directSize;

    const catalog = this.list();
    const usable = (model: ModelInfo | undefined) =>
      model?.contextWindow && Number.isFinite(model.contextWindow) && model.contextWindow > 0
        ? model.contextWindow
        : undefined;

    const exact = usable(catalog.find((model) => model.provider === ref.provider && model.id === ref.modelId));
    if (exact) return exact;

    const prefixed = usable(
      catalog.find(
        (model) =>
          model.provider === ref.provider &&
          (model.id.endsWith(`/${ref.modelId}`) || ref.modelId.endsWith(`/${model.id}`)),
      ),
    );
    if (prefixed) return prefixed;

    // Last resort: the id alone, when the provider in the bot config is stale.
    return usable(catalog.find((model) => model.id === ref.modelId));
  }

  /**
   * Thinking levels the referenced model actually accepts, in pi-ai's order.
   *
   * An unresolvable ref returns **all** levels rather than none: a stale `bot.yaml` must not silently strip
   * the control down to nothing — the request then fails at the provider, which is the honest outcome.
   */
  supportedThinkingLevels(ref: ModelRef | string | undefined): ThinkingLevel[] {
    const model = this.findModel(ref);
    if (!model) return [...THINKING_LEVELS];
    return this.resolveThinkingLevels(model);
  }

  /** Snap a level onto what the model supports (pi-ai's nearest-level rule). Unresolvable ref: unchanged. */
  clampThinkingLevel(ref: ModelRef | string | undefined, level: ThinkingLevel): ThinkingLevel {
    const model = this.findModel(ref);
    if (!model) return level;
    const supported = this.supportedThinkingLevels(ref);
    if (supported.includes(level)) return level;
    const clamped = clampToModelThinking(model, level) as ThinkingLevel;
    if (supported.includes(clamped)) return clamped;
    const order: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    const idx = order.indexOf(level);
    if (idx === -1) return supported[0] ?? 'off';
    for (let i = idx; i < order.length; i++) {
      if (supported.includes(order[i])) return order[i];
    }
    for (let i = idx - 1; i >= 0; i--) {
      if (supported.includes(order[i])) return order[i];
    }
    return supported[0] ?? 'off';
  }

  private resolveThinkingLevels(model: Model<Api>): ThinkingLevel[] {
    const isReasoning = 'reasoning' in model ? Boolean(model.reasoning) : false;
    if (!isReasoning) {
      return ['off'];
    }
    const customLevels =
      'thinkingLevels' in model && Array.isArray(model.thinkingLevels)
        ? model.thinkingLevels.filter((l): l is string => typeof l === 'string')
        : undefined;
    if (customLevels && customLevels.length > 0) {
      return [
        'off',
        ...customLevels.filter((l) => l.toLowerCase() !== 'off'),
      ] as ThinkingLevel[];
    }
    if (model.provider === SUBSCRIPTION_PROVIDER) return getSupportedThinkingLevels(model) as ThinkingLevel[];
    const thinkingLevels = this.configuredModelsThinkingLevels();
    const configured =
      thinkingLevels.get(`${model.provider}/${model.id}`) ??
      thinkingLevels.get(model.id);
    if (Array.isArray(configured) && configured.length > 0) {
      return [
        'off',
        ...configured.filter((l: string) => l.toLowerCase() !== 'off'),
      ] as ThinkingLevel[];
    }
    return getSupportedThinkingLevels(model) as ThinkingLevel[];
  }

  private readModelsJsonMeta(): ModelsJsonMeta {
    const modelsPath = resolveModelsJsonPath();
    let stat: fs.Stats;
    try {
      stat = fs.statSync(modelsPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.modelsJsonCache = null;
        return { providers: new Set(), thinkingLevels: new Map() };
      }
      log.warn('could not stat models.json', error);
      return { providers: null, thinkingLevels: new Map() };
    }

    if (
      this.modelsJsonCache &&
      this.modelsJsonCache.path === modelsPath &&
      this.modelsJsonCache.mtimeMs === stat.mtimeMs &&
      this.modelsJsonCache.size === stat.size
    ) {
      return this.modelsJsonCache;
    }

    try {
      const raw = JSON.parse(fs.readFileSync(modelsPath, 'utf8')) as {
        providers?: Record<string, { models?: Array<{ id: string; thinkingLevels?: string[] }> }>;
      } | null;
      const providers = new Set(Object.keys(raw?.providers ?? {}));
      const thinkingLevels = new Map<string, string[]>();
      for (const [providerId, provider] of Object.entries(raw?.providers ?? {})) {
        for (const m of provider?.models ?? []) {
          if (m?.id && Array.isArray(m.thinkingLevels)) {
            thinkingLevels.set(`${providerId}/${m.id}`, m.thinkingLevels);
            thinkingLevels.set(m.id, m.thinkingLevels);
          }
        }
      }
      this.modelsJsonCache = {
        path: modelsPath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        providers,
        thinkingLevels,
      };
      return this.modelsJsonCache;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.modelsJsonCache = null;
        return { providers: new Set(), thinkingLevels: new Map() };
      }
      log.warn('could not read models.json providers', error);
      this.modelsJsonCache = {
        path: modelsPath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        providers: null,
        thinkingLevels: new Map(),
      };
      return this.modelsJsonCache;
    }
  }

  private configuredModelsThinkingLevels(): Map<string, string[]> {
    return this.readModelsJsonMeta().thinkingLevels;
  }

  /**
   * Catalog entry behind a model ref, resolved like `contextWindow()` resolves it: direct lookup first, then
   * exact provider+id in the catalog, then prefix-tolerant (a `bot.yaml` keeps the full catalog id, e.g.
   * `remote-magpie/opencode-go/…`, while its provider is `magpie`), then the bare id.
   */
  findModel(ref: ModelRef | string | undefined): Model<Api> | undefined {
    if (!this.runtime || !ref) return undefined;
    const chat = this.runtime.getModels().filter((model) => model.provider !== SUBSCRIPTION_PROVIDER);
    if (typeof ref === 'string') {
      const trimmed = ref.trim();
      if (!trimmed) return undefined;
      if (trimmed.startsWith(`${SUBSCRIPTION_PROVIDER}/`)) return this.subscriptionModel(trimmed.slice(SUBSCRIPTION_PROVIDER.length + 1));
      return chat.find((model) => `${model.provider}/${model.id}` === trimmed || model.id === trimmed);
    }
    if (ref.provider === SUBSCRIPTION_PROVIDER) return this.subscriptionModel(ref.modelId);
    return (
      this.runtime.getModel(ref.provider, ref.modelId) ??
      chat.find((model) => model.provider === ref.provider && model.id === ref.modelId) ??
      chat.find(
        (model) =>
          model.provider === ref.provider &&
          (model.id.endsWith(`/${ref.modelId}`) || ref.modelId.endsWith(`/${model.id}`)),
      ) ??
      chat.find((model) => model.id === ref.modelId)
    );
  }

  /**
   * Provider ids declared in `models.json`.
   *
   * `null` ("cannot tell") is reserved for a file we failed to parse. A **missing** file and a `providers` object
   * with no keys both mean "nothing configured" and return an empty set — that distinction is the whole point of
   * G-14: before D152 both cases fell through to the full built-in catalog, which is how a fresh install ended up
   * calling a provider the user never configured.
   */
  private configuredProviderIds(): Set<string> | null {
    return this.readModelsJsonMeta().providers;
  }

  resolve(ref: ModelRef | string | undefined): ModelRef | undefined {
    if (!ref) return undefined;
    if (typeof ref === 'string') {
      const trimmed = ref.trim();
      if (!trimmed) return undefined;
      if (trimmed.startsWith(`${SUBSCRIPTION_PROVIDER}/`)) {
        return this.resolve({ provider: SUBSCRIPTION_PROVIDER, modelId: trimmed.slice(SUBSCRIPTION_PROVIDER.length + 1) });
      }
      const all = this.runtime?.getAllModels().filter((model) => model.provider !== SUBSCRIPTION_PROVIDER) ?? [];
      const exact = all.find((m) => `${m.provider}/${m.id}` === trimmed || m.id === trimmed);
      return exact ? { provider: exact.provider, modelId: exact.id } : undefined;
    }
    if (ref.provider === SUBSCRIPTION_PROVIDER) return this.subscriptionModel(ref.modelId) ? ref : undefined;
    const found = this.runtime?.getAllModels().find((model) => model.provider === ref.provider && model.id === ref.modelId);
    return found ? { provider: found.provider, modelId: found.id } : undefined;
  }

  /** The last `model.default` value that did not resolve, so one bad setting warns once, not per request. */
  private warnedModelDefault: string | undefined;

  /**
   * The model a conversation with no model of its own gets: the `model.default` setting, then `PI_BOT_MODEL`, then
   * one of the **configured** models. Read from `settings.yaml` on every call (a small synchronous yaml read): a
   * saved change must apply to the next conversation without a restart, so there is no cache to invalidate.
   *
   * No built-in fallback (G-14, D152): if nothing is configured and nothing resolves, this returns `undefined` and
   * `sendUserMessage` refuses with `NoModelConfiguredError`. Inventing a catalog entry here is what turned
   * "no provider configured" into a paid call to an unrelated provider plus an English error card.
   */
  defaultModelRef(): ModelRef | undefined {
    const configured = String(readGlobalSettings()['model.default'] ?? '').trim();
    if (configured) {
      const fromSettings = this.resolve(configured);
      if (fromSettings) return fromSettings;
      if (configured.startsWith(`${SUBSCRIPTION_PROVIDER}/`)) {
        return { provider: SUBSCRIPTION_PROVIDER, modelId: configured.slice(SUBSCRIPTION_PROVIDER.length + 1) };
      }
      // A model that is no longer in the catalog must not break startup or a thread create: warn once, fall through.
      if (this.warnedModelDefault !== configured) {
        this.warnedModelDefault = configured;
        log.warn(`model.default「${configured}」不在模型目录里，改用环境变量/自动挑选`);
      }
    }
    const fromEnv = process.env.PI_BOT_MODEL;
    if (fromEnv?.includes('/')) {
      const [provider, ...rest] = fromEnv.split('/');
      const ref = { provider, modelId: rest.join('/') };
      const resolved = this.resolve(ref);
      if (resolved) return resolved;
      if (provider === SUBSCRIPTION_PROVIDER) return ref;
    }
    // `list()` is configured models only, so this preference chain can never reach into the built-in catalog.
    const all = this.list().filter((model) => model.provider !== SUBSCRIPTION_PROVIDER);
    const preferred =
      all.find((model) => model.provider === 'magpie' && /glm-5\.3/i.test(model.id)) ??
      all.find((model) => model.provider === 'magpie' && /flash/i.test(model.id)) ??
      all.find((model) => model.provider === 'magpie') ??
      all.find((model) => /gpt/i.test(model.id)) ??
      all[0];
    return preferred ? { provider: preferred.provider, modelId: preferred.id } : undefined;
  }
}
