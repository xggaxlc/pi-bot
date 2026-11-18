import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.js';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { clampThinkingLevel as clampToModelThinking, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { Model } from '@earendil-works/pi-ai';
import type { Api, AuthInteraction, AuthType, LoginOptions, AuthOperationOptions } from '@earendil-works/pi-ai';
import { THINKING_LEVELS } from '../domain/types.js';
import type { ModelInfo, ModelRef, ThinkingLevel } from '../domain/types.js';
import { readGlobalSettings } from '../domain/settings.js';
import { resolveModelsJsonPath } from '../domain/providers.js';
import { createLogger } from '../log.js';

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
 * and it reads the same `~/.pi/agent/models.json` the Pi CLI uses, but keeps credentials and catalog
 * caches in this instance's data directory. No provider heuristics: a bot's
 * model comes from `bot.yaml`, and `defaultModelRef()` only picks a fallback when a bot has none.
 */
export class ModelManager {
  private runtime: ModelRuntime | undefined;
  private initialized = false;
  private modelsJsonCache: ModelsJsonCacheEntry | null = null;
  private _catalogVersion = 0;
  private authenticatedModels: readonly Model<Api>[] = [];
  private updates: Promise<unknown> = Promise.resolve();

  // Serialize refresh/reload in invocation order. A failed operation must neither poison the
  // queue nor publish half of a new runtime/catalog pair.
  private update<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.updates.then(operation);
    this.updates = result.catch(() => {});
    return result;
  }

  private async authenticatedCatalog(runtime: ModelRuntime): Promise<readonly Model<Api>[]> {
    // Only deliberate instance credentials extend the configured catalog. getAvailable() alone
    // also admits ambient API keys, and rejects explicitly configured keyless local providers.
    const credentials = await runtime.listCredentials();
    const catalogs = await Promise.all(credentials.map(({ providerId }) => runtime.getAvailable(providerId)));
    return catalogs.flat();
  }

  /** Call after successful login/logout (also after CredentialSynchronizationError recovery).
   * Synchronous readers keep the previous snapshot until this operation succeeds.
   */
  refreshAvailability(): Promise<void> {
    return this.update(async () => {
      const runtime = this.models;
      const models = await this.authenticatedCatalog(runtime);
      this.authenticatedModels = models;
      this._catalogVersion += 1;
    });
  }

  /** Own the entire credential lifecycle on the same queue as reload. Never return credentials.
   * Cancellation does not release this queue until the provider settles: a late write must not race reload.
   */
  login(providerId: string, type: AuthType, interaction: AuthInteraction, options?: LoginOptions): Promise<void> {
    return this.update(async () => {
      interaction.signal?.throwIfAborted();
      const runtime = this.models;
      try {
        await runtime.login(providerId, type, interaction, options);
      } finally {
        await this.synchronizeAuth(runtime);
      }
    });
  }

  logout(providerId: string, options?: AuthOperationOptions): Promise<void> {
    return this.update(async () => {
      options?.signal?.throwIfAborted();
      const runtime = this.models;
      try {
        await runtime.logout(providerId, options);
      } finally {
        await this.synchronizeAuth(runtime);
      }
    });
  }

  private async synchronizeAuth(runtime: ModelRuntime): Promise<void> {
    try {
      this.authenticatedModels = await this.authenticatedCatalog(runtime);
    } catch (error) {
      // A credential may already have changed (CredentialSynchronizationError). Do not keep stale
      // authenticated picker entries on failure. Explicit keyless models remain unaffected.
      this.authenticatedModels = [];
      throw error;
    } finally {
      this._catalogVersion += 1;
    }
  }

  get catalogVersion(): number {
    return this._catalogVersion;
  }

  /** Keep mutable runtime state instance-local, even when models.json is shared with the CLI. */
  private createRuntime(modelsPath: string | null): Promise<ModelRuntime> {
    return ModelRuntime.create({
      modelsPath,
      authPath: path.join(DATA_DIR, 'model-runtime', 'auth.json'),
      modelsStorePath: path.join(DATA_DIR, 'model-runtime', 'models-store.json'),
    });
  }

  init(): Promise<void> {
    return this.update(() => this.initialize());
  }

  private async initialize(): Promise<void> {
    if (this.initialized) return;
    const modelsPath = resolveModelsJsonPath();
    try {
      this.runtime = await this.createRuntime(modelsPath);
      log.info(`loaded ${this.list().length} models`);
    } catch (error) {
      log.warn('models.json unavailable, falling back to built-in catalog', error);
      try {
        // null explicitly disables config loading; undefined would re-read the CLI default.
        this.runtime = await this.createRuntime(null);
      } catch (fallbackError) {
        log.error('no model catalog available', fallbackError);
      }
    }
    if (this.runtime) this.authenticatedModels = await this.authenticatedCatalog(this.runtime);
    this._catalogVersion += 1;
    this.initialized = true;
  }

  /**
   * Recreates the ModelRuntime instance from models.json and hot-reloads the catalog
   * without needing to restart the server.
   */
  reload(): Promise<void> {
    return this.update(async () => {
      const modelsPath = resolveModelsJsonPath();
      const newRuntime = await this.createRuntime(modelsPath);
      const available = await this.authenticatedCatalog(newRuntime);
      this.runtime = newRuntime;
      this.authenticatedModels = available;
      this.modelsJsonCache = null;
      this._catalogVersion += 1;
      log.info(`hot-reloaded ${this.list().length} models`);
    });
  }

  get models(): ModelRuntime {
    if (!this.runtime) throw new Error('ModelManager 未初始化');
    return this.runtime;
  }

  /**
   * Explicitly configured chat models plus the last successfully refreshed instance-authenticated catalog.
   *
   * The built-in catalog (Claude, Gemini, GPT, …) stays available to `resolve()` only, never to the picker:
   * listing 1592 models a user never configured is what made a fresh install choose `amazon-bedrock` and answer
   * every message with an English provider error (G-14, D152). No `models.json`, or a `providers` object with no
   * keys, means no explicit models; without stored instance credentials the list stays empty. Authenticated
   * extras are a synchronous snapshot, refreshed via refreshAvailability() after login/logout. Explicit models
   * are never auth-filtered: a manually configured local server may intentionally need no key.
   * A file we cannot *read* is different: we fall back to the full catalog rather than pretend the user
   * configured nothing when the truth is that we could not tell.
   */
  list(): ModelInfo[] {
    if (!this.runtime) return [];
    const allowed = this.configuredProviderIds();
    const chat = this.runtime.getModels();
    if (allowed === null) {
      return chat.map((model) => this.toInfo(model));
    }
    const combined = new Map<string, Model<Api>>();
    for (const model of [...chat.filter((model) => allowed.has(model.provider)), ...this.authenticatedModels]) {
      const key = JSON.stringify([model.provider, model.id]);
      if (!combined.has(key)) combined.set(key, model);
    }
    return [...combined.values()].map((model) => this.toInfo(model));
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
    const chat = this.runtime.getModels();
    if (typeof ref === 'string') {
      const trimmed = ref.trim();
      if (!trimmed) return undefined;
      return chat.find((model) => `${model.provider}/${model.id}` === trimmed || model.id === trimmed);
    }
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
      const all = this.runtime?.getAllModels() ?? [];
      const exact = all.find((m) => `${m.provider}/${m.id}` === trimmed || m.id === trimmed);
      return exact ? { provider: exact.provider, modelId: exact.id } : undefined;
    }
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
      // A model that is no longer in the catalog must not break startup or a thread create: warn once, fall through.
      if (this.warnedModelDefault !== configured) {
        this.warnedModelDefault = configured;
        log.warn(`model.default「${configured}」不在模型目录里，改用环境变量/自动挑选`);
      }
    }
    const fromEnv = process.env.PI_BOT_MODEL;
    if (fromEnv?.includes('/')) {
      const [provider, ...rest] = fromEnv.split('/');
      const resolved = this.resolve({ provider, modelId: rest.join('/') });
      if (resolved) return resolved;
    }
    // `list()` admits explicit configuration and deliberate instance credentials, not ambient-only builtins.
    const all = this.list();
    const preferred =
      all.find((model) => model.provider === 'magpie' && /glm-5\.3/i.test(model.id)) ??
      all.find((model) => model.provider === 'magpie' && /flash/i.test(model.id)) ??
      all.find((model) => model.provider === 'magpie') ??
      all.find((model) => /gpt/i.test(model.id)) ??
      all[0];
    return preferred ? { provider: preferred.provider, modelId: preferred.id } : undefined;
  }
}
