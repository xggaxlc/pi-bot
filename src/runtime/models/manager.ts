import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from '../../config.js';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { connectModels, DirectConnection, DIRECT } from '../direct-models.js';
import { clampThinkingLevel as clampToModelThinking, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { Model } from '@earendil-works/pi-ai';
import type { Api, AuthInteraction, AuthType, LoginOptions, AuthOperationOptions } from '@earendil-works/pi-ai';
import { THINKING_LEVELS } from '../../domain/types.js';
import type { ModelInfo, ModelRef, ThinkingLevel } from '../../domain/types.js';
import { readGlobalSettings } from '../../domain/settings.js';
import { pruneCatalogBackedModels } from '../../domain/catalog-coverage.js';
import { resolveModelsJsonPath } from '../../domain/providers.js';
import { createLogger } from '../../log.js';
import {
  credentialAttemptError,
  SubscriptionUnavailableError,
  type AuthOperation,
} from './errors.js';

const log = createLogger('models');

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
  private directConnection: DirectConnection | undefined;

  get directStatus() {
    const c = this.directConnection;
    return { connected: c?.runtime.isUsingSubscription('openai') ?? false,
      catalog: c?.status ?? 'empty', models: c?.entries ?? [] };
  }

  private get canUseRemoteCatalog(): boolean {
    return process.env.PI_BOT_TEST !== '1' && process.env.PI_OFFLINE === undefined;
  }

  refreshDirect(): Promise<void> {
    return this.update(async () => {
      if (this.canUseRemoteCatalog && this.directConnection) {
        await this.directConnection.runtime.refresh({
          allowNetwork: true,
          providers: ['openai'],
          force: true,
          signal: AbortSignal.timeout(5000),
        }).catch(() => {});
      }
      await this.directConnection?.refresh();
      await this.synchronizeAuth(this.models);
    });
  }

  private scheduleBackgroundCatalogRefresh(runtime: ModelRuntime): void {
    if (this.disposed || this.runtime !== runtime) return;
    if (!this.canUseRemoteCatalog) {
      if (this.directStatus.connected) void this.refreshDirect().catch(() => {});
      return;
    }
    void this.update(async () => {
      if (this.disposed || this.runtime !== runtime) return;
      await runtime.refresh({ allowNetwork: true, signal: AbortSignal.timeout(5000) });
      await this.synchronizeAuth(runtime);
      // The catalog this refresh just persisted may now describe models an older build degraded into
      // ID-only entries (#487): heal the file and pick it up without waiting for a restart.
      if (this.disposed || this.runtime !== runtime) return;
      if (this.healCatalogThinModels() > 0) await this.rebuildRuntime();
    }).catch((error) => {
      log.warn('background remote catalog refresh failed', error);
    });
  }

  /**
   * 同步在线模型目录（pi.dev 远程增量目录 + 已连接的 ChatGPT 订阅账号目录）。
   * 测试或离线模式（`PI_BOT_TEST=1` / `PI_OFFLINE`）下只走本地同步，不发外网请求。
   */
  syncRemoteCatalogs(): Promise<{ modelCount: number }> {
    return this.update(async () => {
      const runtime = this.models;
      const result = await runtime.refresh({
        allowNetwork: this.canUseRemoteCatalog,
        force: true,
        signal: AbortSignal.timeout(8000),
      });
      await this.synchronizeAuth(runtime);
      if (result.aborted) {
        throw new Error('同步在线模型目录超时或已取消');
      }
      if (result.errors.size > 0) {
        const summary = [...result.errors.entries()]
          .map(([providerId, err]) => `${providerId}: ${err.message}`)
          .slice(0, 3)
          .join('；');
        throw new Error(`部分模型目录同步失败：${summary}`);
      }
      if (this.canUseRemoteCatalog && this.directStatus.connected && this.directConnection?.status === 'stale') {
        throw new Error('ChatGPT 订阅账号模型目录刷新失败，已保留原目录');
      }
      // Same healing as the background refresh: a manual sync must also repair an upgraded instance.
      if (this.healCatalogThinModels() > 0) await this.rebuildRuntime();
      return { modelCount: this.list().length };
    });
  }
  private runtime: ModelRuntime | undefined;
  private baseRuntime: ModelRuntime | undefined;
  private disposed = false;
  private initialized = false;
  private modelsJsonCache: ModelsJsonCacheEntry | null = null;
  private _catalogVersion = 0;
  private authenticatedModels: readonly Model<Api>[] = [];
  private updates: Promise<unknown> = Promise.resolve();
  private subscriptionPreflight: 'unchecked' | 'ready' | 'unavailable' = 'unchecked';

  /** Memory-only, no credentials or account identifiers. Health never initiates OAuth/network. */
  get subscriptionHealth(): { preflight: 'unchecked' | 'ready' | 'unavailable' } {
    return { preflight: this.subscriptionPreflight };
  }

  /** Fail closed before submitting user input. SDK still owns locked refresh/request auth. */
  async assertSubscriptionAvailable(ref: ModelRef | undefined): Promise<void> {
    if (ref?.provider !== DIRECT && ref?.provider !== 'openai-codex') return;
    try {
      if (!this.models.getModel(ref.provider, ref.modelId) || !(await this.models.getAuth(ref.provider))) throw new Error('Unavailable');
      this.subscriptionPreflight = 'ready';
    } catch {
      this.subscriptionPreflight = 'unavailable';
      throw new SubscriptionUnavailableError();
    }
  }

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
   * Failures leave as a sanitized AuthOperationError; signals (`AuthOperationOptions.signal`) still abort raw,
   * before anything is attempted.
   */
  login(providerId: string, type: AuthType, interaction: AuthInteraction, options?: LoginOptions): Promise<void> {
    return this.update(() => {
      interaction.signal?.throwIfAborted();
      const runtime = this.models;
      // The public legacy Codex provider offers browser + device flows. This product
      // supports device flow only: no callback port/listener on a LAN server.
      // Keep native provider/model identities and independent SDK credential keys.
      const loginInteraction: AuthInteraction = providerId === 'openai-codex' && type === 'oauth' ? {
        signal: interaction.signal,
        notify: interaction.notify,
        prompt: async (prompt) => {
          if (prompt.type === 'select' && prompt.options.some((option) => option.id === 'device_code')) return 'device_code';
          throw new Error('Unsupported Codex login interaction');
        },
      } : interaction;
      return this.commitCredential('login', providerId, runtime, () => runtime.login(providerId, type, loginInteraction, {
        ...options, agentName: 'pi-bot', getDeviceId: () => this.deviceId(),
      }));
    });
  }

  /** Stable installation identity, never shared with the CLI or another instance. */
  private deviceId(): string {
    const file = path.join(DATA_DIR, 'model-runtime', 'device-id');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try { fs.writeFileSync(file, randomUUID(), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const id = fs.readFileSync(file, 'utf8').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      throw new Error('Invalid instance device identity');
    }
    return id;
  }

  logout(providerId: string, options?: AuthOperationOptions): Promise<void> {
    return this.update(() => {
      options?.signal?.throwIfAborted();
      const runtime = this.models;
      if (providerId === DIRECT) this.directConnection?.clear();
      return this.commitCredential('logout', providerId, runtime, () => runtime.logout(providerId, options));
    });
  }

  /**
   * One credential attempt, then one catalog synchronization — both failures collected, not raced.
   *
   * pi-coding-agent reports "credential committed, snapshot not synchronized" as a
   * CredentialSynchronizationError, and that is the only signal that a credential may already be on disk.
   * A `finally { await this.synchronizeAuth() }` let a later synchronization error replace it: the caller saw
   * a generic catalog error and the "verify auth.json" hint disappeared. So the attempt error stays primary
   * (message and `cause`) and the synchronization error rides along, redacted, in one AuthOperationError.
   */
  private async commitCredential(
    operation: AuthOperation,
    providerId: string,
    runtime: ModelRuntime,
    mutate: () => Promise<unknown>,
  ): Promise<void> {
    let failure: unknown;
    try {
      await mutate();
    } catch (error) {
      failure = error;
    }
    let synchronizationFailure: unknown;
    try {
      if (providerId === DIRECT && operation === 'login' && failure === undefined) {
        // 只在登录真的成功后才换目录：以前在发起登录时就 `clear()`，用户中途取消会留下「已连接但没有任何
        // 模型 chips」的空目录，直到下次刷新或重启。失败/取消时保持原账号目录（与 stale 保留策略一致）。
        this.directConnection?.clear();
        await this.directConnection?.refresh();
      }
      await this.synchronizeAuth(runtime);
    } catch (error) {
      synchronizationFailure = error;
    }
    if (providerId === 'openai-codex') this.subscriptionPreflight = 'unchecked';
    if (failure === undefined && synchronizationFailure === undefined) return;
    throw credentialAttemptError({ operation, providerId, failure, synchronizationFailure });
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

  /**
   * The subscription side of the runtime.
   *
   * Its own models.json is `{}`: the account catalog exists in memory only (the slugs
   * `api.openai.com/v1/models` returned, mapped onto the native catalog), and only `login`/`logout` own its
   * lifecycle (`clear()` + `refresh()`). Anything that rebuilds the models.json runtime therefore has to keep
   * this instance — see `rebuildRuntime` (#495).
   */
  private async createDirectConnection(): Promise<DirectConnection> {
    const dir = path.join(DATA_DIR, 'model-runtime', 'direct');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const config = path.join(dir, 'models.json');
    try { fs.writeFileSync(config, '{}', { flag: 'wx', mode: 0o600 }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    const direct = await ModelRuntime.create({ modelsPath: config,
      authPath: path.join(dir, 'auth.json'), modelsStorePath: path.join(dir, 'models-store.json') });
    return new DirectConnection(direct);
  }

  private async disposeRuntime(runtime: ModelRuntime | undefined, label: string): Promise<void> {
    if (!runtime) return;
    try {
      await runtime.dispose();
    } catch (error) {
      log.warn(`failed to dispose ${label}`, error);
    }
  }

  /**
   * Stop background catalog refreshes and auth resolution for the active runtimes, waiting for any
   * in-progress credential writes to settle so shutdown does not lose rotated OAuth tokens (#11692).
   * Runs immediately (without waiting behind queued refreshes) so in-flight refreshes abort right away.
   * Safe to call multiple times.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    const prevBase = this.baseRuntime;
    const prevDirect = this.directConnection;
    this.runtime = undefined;
    this.baseRuntime = undefined;
    this.directConnection = undefined;
    await Promise.all([
      this.disposeRuntime(prevBase, 'base runtime'),
      this.disposeRuntime(prevDirect?.runtime, 'direct runtime'),
    ]);
  }

  /** Keep mutable runtime state instance-local, even when models.json is shared with the CLI.
   *
   * `connection` reuses a subscription runtime the caller already owns instead of building a new one.
   */
  private async createRuntime(
    modelsPath: string | null,
    connection?: DirectConnection,
  ): Promise<{ runtime: ModelRuntime; base: ModelRuntime; directConnection: DirectConnection }> {
    const base = await ModelRuntime.create({
      modelsPath,
      authPath: path.join(DATA_DIR, 'model-runtime', 'auth.json'),
      modelsStorePath: path.join(DATA_DIR, 'model-runtime', 'models-store.json'),
    });
    let directConnection: DirectConnection;
    try {
      directConnection = connection ?? await this.createDirectConnection();
    } catch (error) {
      await this.disposeRuntime(base, 'orphan base runtime');
      throw error;
    }
    return {
      runtime: connectModels(base, directConnection),
      base,
      directConnection,
    };
  }

  /**
   * Heals models.json for instances upgraded from a build that stored ID-only catalog entries (#487).
   *
   * A dropped entry is answered by the catalog itself; a backfilled one keeps the fields the user put
   * there and only gains the capability the catalog declares. Best effort on purpose: an unreadable or
   * read-only models.json must never block startup.
   */
  private healCatalogThinModels(): number {
    try {
      const { removed, filled } = pruneCatalogBackedModels();
      if (removed === 0 && filled === 0) return 0;
      this.modelsJsonCache = null;
      log.info(`healed catalog-backed model entries: dropped ${removed}, backfilled ${filled}`);
      return removed + filled;
    } catch (error) {
      log.warn('could not heal catalog-backed model entries', error);
      return 0;
    }
  }

  /**
   * Rebuilds the runtime after models.json changed underneath it (persisted catalogs are restored).
   *
   * Only the models.json side is rebuilt. The subscription runtime never reads that file, and its account
   * catalog lives in memory: a replacement would publish an empty `chatgpt-subscription` group until the next
   * catalog refresh, which a heal does not schedule (#495). The caller's connection is reused and the swap is
   * one assignment, so no model set is empty in between.
   */
  private async rebuildRuntime(): Promise<void> {
    const prevBase = this.baseRuntime;
    const prevDirect = this.directConnection;
    const created = await this.createRuntime(resolveModelsJsonPath(), prevDirect);
    let available: readonly Model<Api>[];
    try {
      available = await this.authenticatedCatalog(created.runtime);
    } catch (error) {
      await this.disposeRuntime(created.base, 'failed rebuild base runtime');
      if (created.directConnection !== prevDirect) {
        await this.disposeRuntime(created.directConnection.runtime, 'failed rebuild direct runtime');
      }
      throw error;
    }
    if (this.disposed) {
      await this.disposeRuntime(created.base, 'post-dispose rebuild base runtime');
      if (created.directConnection !== prevDirect) {
        await this.disposeRuntime(created.directConnection.runtime, 'post-dispose rebuild direct runtime');
      }
      return;
    }
    this.runtime = created.runtime;
    this.baseRuntime = created.base;
    this.directConnection = created.directConnection;
    this.authenticatedModels = available;
    this.modelsJsonCache = null;
    this._catalogVersion += 1;
    // Only the models.json side is retired: `prevDirect` was reused when it existed.
    await this.disposeRuntime(prevBase, 'retired base runtime');
  }

  init(): Promise<void> {
    return this.update(() => this.initialize());
  }

  private async initialize(): Promise<void> {
    if (this.initialized || this.disposed) return;
    const modelsPath = resolveModelsJsonPath();
    // Before the runtime reads models.json: an upgraded instance must not keep showing the capability an
    // earlier build erased (#487), and the runtime has to be built from the healed file.
    this.healCatalogThinModels();
    try {
      const created = await this.createRuntime(modelsPath);
      this.runtime = created.runtime;
      this.baseRuntime = created.base;
      this.directConnection = created.directConnection;
      log.info(`loaded ${this.list().length} models`);
    } catch (error) {
      log.warn('models.json unavailable, falling back to built-in catalog', error);
      try {
        // null explicitly disables config loading; undefined would re-read the CLI default.
        const created = await this.createRuntime(null);
        this.runtime = created.runtime;
        this.baseRuntime = created.base;
        this.directConnection = created.directConnection;
      } catch (fallbackError) {
        log.error('no model catalog available', fallbackError);
      }
    }
    if (this.disposed) {
      await this.dispose();
      return;
    }
    if (this.runtime) {
      try {
        this.authenticatedModels = await this.authenticatedCatalog(this.runtime);
      } catch (error) {
        const failedBase = this.baseRuntime;
        const failedDirect = this.directConnection;
        this.runtime = undefined;
        this.baseRuntime = undefined;
        this.directConnection = undefined;
        await Promise.all([
          this.disposeRuntime(failedBase, 'failed init base runtime'),
          this.disposeRuntime(failedDirect?.runtime, 'failed init direct runtime'),
        ]);
        throw error;
      }
    }
    this._catalogVersion += 1;
    this.initialized = true;
    if (this.runtime) this.scheduleBackgroundCatalogRefresh(this.runtime);
  }

  /**
   * Recreates the ModelRuntime instance from models.json and hot-reloads the catalog
   * without needing to restart the server.
   */
  reload(): Promise<void> {
    return this.update(async () => {
      if (this.disposed) return;
      const modelsPath = resolveModelsJsonPath();
      this.healCatalogThinModels();
      const prevBase = this.baseRuntime;
      const prevDirect = this.directConnection;
      const created = await this.createRuntime(modelsPath);
      let available: readonly Model<Api>[];
      try {
        available = await this.authenticatedCatalog(created.runtime);
      } catch (error) {
        await Promise.all([
          this.disposeRuntime(created.base, 'failed reload base runtime'),
          this.disposeRuntime(created.directConnection.runtime, 'failed reload direct runtime'),
        ]);
        throw error;
      }
      if (this.disposed) {
        await Promise.all([
          this.disposeRuntime(created.base, 'post-dispose reload base runtime'),
          this.disposeRuntime(created.directConnection.runtime, 'post-dispose reload direct runtime'),
        ]);
        return;
      }
      this.runtime = created.runtime;
      this.baseRuntime = created.base;
      this.directConnection = created.directConnection;
      this.authenticatedModels = available;
      this.modelsJsonCache = null;
      this._catalogVersion += 1;
      await Promise.all([
        this.disposeRuntime(prevBase, 'retired base runtime'),
        prevDirect && prevDirect !== created.directConnection
          ? this.disposeRuntime(prevDirect.runtime, 'retired direct runtime')
          : Promise.resolve(),
      ]);
      log.info(`hot-reloaded ${this.list().length} models`);
      this.scheduleBackgroundCatalogRefresh(created.runtime);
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
    if (
      (typeof ref === 'string' && ref.trim().toLowerCase().startsWith('acp:')) ||
      (typeof ref === 'object' && ref.provider?.trim().toLowerCase().startsWith('acp:'))
    ) {
      return undefined;
    }
    const chat = this.runtime.getModels();
    if (typeof ref === 'string') {
      const trimmed = ref.trim();
      if (!trimmed) return undefined;
      // Match full `provider/id` before bare `id` so another provider's colliding model id cannot shadow it.
      const full = (model: Model<Api>) => `${model.provider}/${model.id}` === trimmed;
      const bare = (model: Model<Api>) => model.id === trimmed;
      const suffix = (model: Model<Api>) => model.id.endsWith(`/${trimmed}`);
      return chat.find(full) ?? chat.find(bare) ?? chat.find(suffix);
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
      // Match full `provider/id` before bare `id` so another provider's colliding model id cannot shadow it.
      const exact =
        all.find((m) => `${m.provider}/${m.id}` === trimmed) ??
        all.find((m) => m.id === trimmed);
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
      // Old subscription references need an explicit reviewed mapping, never a
      // silent paid/default fallback when switching from a customized deployment.
      if (/^(?:chatgpt-subscription|openai-codex)\//.test(configured)) {
        const [provider, ...id] = configured.split('/');
        return { provider, modelId: id.join('/') };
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
      const resolved = this.resolve({ provider, modelId: rest.join('/') });
      if (resolved) return resolved;
      if (provider === 'chatgpt-subscription' || provider === 'openai-codex') return { provider, modelId: rest.join('/') };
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
