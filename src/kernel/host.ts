import fs from 'node:fs';
import path from 'node:path';
import { Context } from 'cordis';
import type { Registry } from '@earendil-works/pi-durable';
import { PATHS } from '../config.js';
import type { ExtensionConfigField, ExtensionScope } from '../contracts/plugin-shared.js';
import type {
  KernelPluginClientEntry,
  KernelPluginClientsResponse,
  KernelPluginsListResponse,
  KernelPluginStatus,
  KernelPluginView,
  KernelServiceSummary,
} from '../contracts/kernel-plugins.js';
import { KernelPluginsDb } from '../db/kernel-plugins.js';
import {
  EXTENSION_ID_RE,
  isExtensionEnabledForBot,
  normalizeExtensionScope,
  normalizePlatformWidePluginState,
} from '../domain/plugin-scope.js';
import { createLogger } from '../log.js';
import type { PluginServices } from '../runtime/services.js';
import { KernelAcpService } from './acp-registry.js';
import { KernelChannelService } from './channel-service.js';
import { KernelExternalMcpService } from './external-mcp-registry.js';
import { KernelClientBundler } from './client-bundler.js';
import {
  cordisServiceProviderFiberName,
  listCordisServiceImpls,
} from './cordis-compat.js';
import { computePresetPluginState } from './creator-state.js';
import { hasDeclaredDependencies, isRegularDir, isRegularFile } from './deps.js';
import { KernelHarnessService } from './harness-registry.js';
import {
  KERNEL_PLUGIN_FIBER_PREFIX,
  disposePluginRecord,
  disposeRootFiberBounded,
  loadPluginFromDir,
  readPluginManifestPlatformWide,
  settleAllPluginFibers,
  type KernelLoaderContext,
  type LoadedKernelPlugin,
} from './host-loader.js';
import { KernelHttpService } from './http-registry.js';
import { KernelLifecycleService } from './lifecycle-service.js';
import { KernelMediaService } from './media-service.js';
import {
  DEFAULT_KERNEL_DISPOSE_TIMEOUT_MS,
  DEFAULT_KERNEL_LOAD_TIMEOUT_MS,
  resolveTimeoutMs,
} from './lifecycle-guard.js';
import {
  assertConfigSizeLimit,
  errorText,
  resolveConfigDefaults,
  sanitizeConfigObject,
} from './loader-utils.js';
import {
  installKernelModuleHooks,
  unregisterKernelPluginRoot,
} from './module-hooks.js';
import { withPluginLock } from './plugin-locks.js';
import { KernelSecretsService } from './secrets-vault.js';
import { KernelStorageService } from './storage-service.js';
import { KernelUploadsService } from './uploads-service.js';
import type {
  CoreServicesBinding,
  KernelPluginHostApi,
  KernelPluginOptions,
  PiBotCoreServices,
} from './types.js';

const log = createLogger('kernel');

/**
 * Cordis-powered in-process Plugin Microkernel (`Platform.kernel`).
 *
 * Exposes Pi-Bot's core services on a shared Cordis root `Context`, allowing plugins to:
 * - Consume AND provide composable services with automatic `inject` dependency ordering;
 * - Register `pi-durable` extensions (tools, sections, hooks, wraps, durable tasks, namespaces);
 * - Register dynamic ACP Platform Bridge tools (with unified `evaluateCall` approval);
 * - Mount dynamic Hono API (`/api/p/:id/*`), webhook (`/api/webhooks/p/:id/*`), and WebSocket (`/api/p/:id/ws*`) routes;
 * - Use host media encoding/transcoding (`ctx.media`) without bundling native binaries;
 * - Access per-plugin isolated secrets (`secrets/plugins/<id>.json`) and SQLite DBs (`plugin-data/<id>/`);
 * - Hot-reload cleanly via Cordis fiber disposal with bounded timeouts and fenced late effects.
 */
export class PluginKernel implements KernelPluginHostApi {
  readonly root: Context;
  readonly db: KernelPluginsDb;
  readonly http = new KernelHttpService();
  readonly lifecycle = new KernelLifecycleService();
  readonly media = new KernelMediaService();
  readonly harness = new KernelHarnessService();
  readonly acp = new KernelAcpService();
  readonly externalMcp = new KernelExternalMcpService();
  readonly channels = new KernelChannelService();
  readonly clientBundler = new KernelClientBundler();
  readonly secrets = new KernelSecretsService();
  readonly storage: KernelStorageService;
  readonly uploads = new KernelUploadsService();

  readonly pluginsDir: string;
  readonly builtinPluginsDir?: string;
  private readonly safeMode: boolean;
  private readonly loadTimeoutMs: number;
  private readonly disposeTimeoutMs: number;
  private readonly onGlobalChange?: () => void;

  private readonly records = new Map<string, LoadedKernelPlugin>();
  private readonly importedPluginIds = new Set<string>();
  private readonly importedPluginNodeModulesIds = new Set<string>();
  private readonly coreServices = new Set<string>();
  private readonly loaderCtx: KernelLoaderContext;
  private opChain: Promise<unknown> = Promise.resolve();
  private importSeq = 0;
  private attemptSeq = 0;
  private hasUnsettledFibers = false;
  private started = false;
  private stopping = false;

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn);
    this.opChain = next.then(() => undefined, () => undefined);
    return next;
  }

  constructor(options: KernelPluginOptions = {}) {
    this.pluginsDir = options.pluginsDir ?? PATHS.kernelPlugins;
    this.builtinPluginsDir = options.builtinPluginsDir;
    this.storage = new KernelStorageService(options.dataDir ?? PATHS.kernelPluginData);
    this.db = new KernelPluginsDb(options.dbFile ?? PATHS.kernelPluginsDb);
    this.safeMode = options.safeMode ?? process.env.PI_BOT_SAFE_MODE === '1';
    this.loadTimeoutMs = resolveTimeoutMs(options.loadTimeoutMs, DEFAULT_KERNEL_LOAD_TIMEOUT_MS);
    this.disposeTimeoutMs = resolveTimeoutMs(options.disposeTimeoutMs, DEFAULT_KERNEL_DISPOSE_TIMEOUT_MS);
    this.onGlobalChange = options.onGlobalChange;

    this.root = new Context();

    this.loaderCtx = {
      root: this.root,
      db: this.db,
      clientBundler: this.clientBundler,
      records: this.records,
      importedPluginIds: this.importedPluginIds,
      importedPluginNodeModulesIds: this.importedPluginNodeModulesIds,
      loadTimeoutMs: this.loadTimeoutMs,
      disposeTimeoutMs: this.disposeTimeoutMs,
      isStopping: () => this.stopping,
      nextImportSeq: () => ++this.importSeq,
      nextAttemptSeq: () => ++this.attemptSeq,
      markUnsettledFiber: () => {
        this.hasUnsettledFibers = true;
      },
      hasUnsettledFiber: () => this.hasUnsettledFibers,
      setPluginBuiltin: (pluginId, builtin) => {
        this.harness.setPluginBuiltin(pluginId, builtin);
        this.acp.setPluginBuiltin(pluginId, builtin);
      },
      cleanupPluginResources: (pluginId) => this.cleanupPluginResources(pluginId),
      computeMissingServices: (record) => this.computeMissingServices(record),
    };

    // Wire visibility checks into registries before any plugin runs.
    this.acp.bindVisibility((pluginId, botId) => this.isEnabledForBot(pluginId, botId));

    // Provide built-in kernel infrastructure services immediately.
    this.provideCore('http', this.http);
    this.provideCore('lifecycle', this.lifecycle);
    this.provideCore('media', this.media);
    this.provideCore('harness', this.harness);
    this.provideCore('acp', this.acp);
    this.provideCore('externalMcp', this.externalMcp);
    this.provideCore('channels', this.channels);
    this.provideCore('secrets', this.secrets);
    this.provideCore('storage', this.storage);
    this.provideCore('uploads', this.uploads);
    this.provideCore('plugins', this);
    this.provideCore('logger', (name: string) => createLogger(`plugin:${name}`));
  }

  private provideCore<K extends keyof PiBotCoreServices & string>(name: K, value: PiBotCoreServices[K]): void {
    this.coreServices.add(name);
    this.root.provide(name as string, value);
  }

  bindCoreServices(services: CoreServicesBinding): void {
    for (const [key, value] of Object.entries(services)) {
      if (value === undefined) continue;
      if (this.coreServices.has(key)) {
        this.root.set(key as never, value as never);
      } else {
        this.provideCore(key as keyof PiBotCoreServices & string, value as never);
      }
    }
  }

  bindPluginServices(services: PluginServices): void {
    if (this.coreServices.has('pluginServices')) {
      this.root.set('pluginServices' as never, services as never);
    } else {
      this.provideCore('pluginServices', services);
    }
  }

  bindHarnessRuntime(deps: { registry: Registry; reservedToolNames?: Iterable<string> }): void {
    this.harness.bindRuntime({
      registry: deps.registry,
      isEnabledForBot: (pluginId, botId) => this.isEnabledForBot(pluginId, botId),
      reservedToolNames: deps.reservedToolNames,
    });
  }

  isSafeMode(): boolean {
    return this.safeMode;
  }

  getPluginsDir(): string {
    return this.pluginsDir;
  }

  getPluginLocation(id: string): { dir: string; builtin: boolean } | undefined {
    if (!EXTENSION_ID_RE.test(id)) return undefined;
    const record = this.records.get(id);
    if (record) return { dir: record.dir, builtin: record.builtin };
    if (this.builtinPluginsDir && fs.existsSync(path.join(this.builtinPluginsDir, id, 'plugin.json'))) {
      return { dir: path.join(this.builtinPluginsDir, id), builtin: true };
    }
    if (fs.existsSync(path.join(this.pluginsDir, id, 'plugin.json'))) {
      return { dir: path.join(this.pluginsDir, id), builtin: false };
    }
    return undefined;
  }

  async presetPluginState(
    id: string,
    patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown> },
    options?: { platformWide?: boolean },
  ): Promise<void> {
    await withPluginLock(id, () => this.presetPluginStateUnlocked(id, patch, options));
  }

  /**
   * @internal Caller MUST already hold `withPluginLock(id)` for this `id`.
   * Never called from a public locked method while the same per-plugin lock is held.
   */
  async presetPluginStateUnlocked(
    id: string,
    patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown> },
    options?: { platformWide?: boolean },
  ): Promise<void> {
    await this.withLock(async () => {
      if (!EXTENSION_ID_RE.test(id)) throw new Error(`Invalid kernel plugin id: '${id}'`);
      const loc = options?.platformWide === undefined ? this.getPluginLocation(id) : undefined;
      const platformWide = options?.platformWide ?? (loc ? readPluginManifestPlatformWide(loc.dir, id) : false);
      const next = computePresetPluginState(id, this.db.getRegistry(id), patch, { platformWide });
      if (!next) return;
      this.db.upsertRegistry({ pluginId: id, enabled: next.enabled, scope: next.scope, config: next.config });
    });
  }

  async removePlugin(id: string): Promise<void> {
    await withPluginLock(id, () => this.removePluginUnlocked(id));
  }

  /**
   * @internal Caller MUST already hold `withPluginLock(id)` for this `id`.
   */
  async removePluginUnlocked(id: string): Promise<void> {
    await this.withLock(async () => {
      if (this.records.get(id)?.builtin || this.getPluginLocation(id)?.builtin) {
        throw new Error(`Cannot remove built-in kernel plugin '${id}'`);
      }
      await this.disposeAndDropPluginRecord(id);
      this.db.deletePluginData(id);
      this.clientBundler.invalidate(id);
      this.onGlobalChange?.();
    });
  }

  /**
   * @internal Caller MUST already hold `withPluginLock(id)` for this `id`.
   * Drop the in-memory kernel plugin record and all per-plugin resources (fiber dispose, module
   * root unregister, HTTP/ACP/channel/harness/lifecycle registrations, plugin storage handles,
   * cached client bundle) WITHOUT touching the database. Used by creator first-install failure
   * cleanup, where `removePluginUnlocked` would over-delete persisted bot config / KV data.
   */
  async discardPluginRecordUnlocked(id: string): Promise<void> {
    await this.withLock(async () => {
      await this.disposeAndDropPluginRecord(id);
      this.clientBundler.invalidate(id);
      // Idempotent: disposePluginRecord may already have cleaned resources; a repeated call is a no-op.
      this.cleanupPluginResources(id);
      this.onGlobalChange?.();
    });
  }

  /** Dispose a loaded record's fiber and drop it from the in-memory map. Caller holds opChain. */
  private async disposeAndDropPluginRecord(id: string): Promise<void> {
    const record = this.records.get(id);
    if (!record) return;
    await disposePluginRecord(this.loaderCtx, record, true);
    if (record.realDir) unregisterKernelPluginRoot(record.realDir);
    this.records.delete(id);
  }

  isEnabledForBot(pluginId: string, botId: string): boolean {
    const record = this.records.get(pluginId);
    if (!record?.manifest) return false;
    const reg = this.db.getRegistry(pluginId);
    if (!reg) return false;
    return isExtensionEnabledForBot(reg.enabled, reg.scope, botId);
  }

  getBotConfig(pluginId: string, botId: string): Record<string, unknown> {
    const record = this.records.get(pluginId);
    const defaults = this.resolveConfig(record?.manifest?.botConfigSchema, {});
    const stored = this.db.getBotConfig(pluginId, botId) ?? {};
    return { ...defaults, ...stored };
  }

  async start(): Promise<void> {
    // Never hold the host opChain while acquiring per-plugin locks (lock order: per-plugin ->
    // opChain). Set the lifecycle flags under opChain, release it, then run the full reload
    // which locks each plugin id individually.
    await this.withLock(async () => {
      this.stopping = false;
      this.started = true;
      installKernelModuleHooks();
    });
    if (this.safeMode) {
      log.warn('PI_BOT_SAFE_MODE=1 enabled: skipping all kernel plugins');
      return;
    }
    await this.reloadAllPlugins();
  }

  async stop(): Promise<void> {
    await this.withLock(async () => {
      this.stopping = true;
      const disposeDeadline = performance.now() + this.disposeTimeoutMs;
      const records = Array.from(this.records.values());
      await Promise.allSettled(
        records.map((record) => disposePluginRecord(this.loaderCtx, record, true, disposeDeadline)),
      );
      for (const record of records) {
        if (record.realDir) unregisterKernelPluginRoot(record.realDir);
      }
      await disposeRootFiberBounded(this.loaderCtx, disposeDeadline);
      this.storage.closeAll();
      try {
        this.db.close();
      } catch (error) {
        log.warn('closing kernel-plugins.db failed', error);
      }
    });
  }

  async reload(): Promise<void> {
    await this.reloadAllPlugins();
  }

  private resolveDiscoveredPluginEntry(id: string): { dir: string; builtin: boolean } | undefined {
    if (this.builtinPluginsDir && fs.existsSync(path.join(this.builtinPluginsDir, id, 'plugin.json'))) {
      return { dir: path.join(this.builtinPluginsDir, id), builtin: true };
    }
    if (fs.existsSync(path.join(this.pluginsDir, id, 'plugin.json'))) {
      return { dir: path.join(this.pluginsDir, id), builtin: false };
    }
    return undefined;
  }

  private discoverPluginEntries(): Map<string, { dir: string; builtin: boolean }> {
    const discovered = new Map<string, { dir: string; builtin: boolean }>();
    const scanRoot = (rootDir: string | undefined, builtin: boolean) => {
      if (!rootDir || !fs.existsSync(rootDir)) return;
      for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const pluginDir = path.join(rootDir, entry.name);
        if (!fs.existsSync(path.join(pluginDir, 'plugin.json'))) continue;
        if (!builtin && discovered.get(entry.name)?.builtin) {
          log.error(`用户内核插件 '${entry.name}' 与内置插件同名，已忽略：${pluginDir}`);
          continue;
        }
        discovered.set(entry.name, { dir: pluginDir, builtin });
      }
    };

    scanRoot(this.builtinPluginsDir, true);
    scanRoot(this.pluginsDir, false);
    return discovered;
  }

  /**
   * Full reload: snapshot the discovered plugin ids and reload each id under its own per-plugin
   * lock (acquired and released per id; the host opChain is only the inner short critical
   * section). Never takes a global opChain around the whole pass and never waits for a
   * per-plugin lock while holding opChain.
   *
   * Partial-failure semantics are preserved: a failing plugin does not abort the remaining
   * plugins (per-plugin load failures are recorded as status 'error' by `loadPluginFromDir`,
   * and unexpected throws are logged and skipped).
   */
  private async reloadAllPlugins(): Promise<void> {
    if (this.safeMode || this.stopping) return;
    installKernelModuleHooks();
    this.clientBundler.clear();

    const discovered = this.discoverPluginEntries();
    const existingIds = [...this.records.keys()].sort((a, b) => a.localeCompare(b));

    // 1. Plugins whose directory disappeared: dispose + unregister + drop the in-memory record.
    for (const id of existingIds) {
      if (discovered.has(id)) continue;
      await withPluginLock(id, () =>
        this.withLock(async () => {
          if (this.stopping) return;
          // Re-check under the per-plugin lock so a plugin added after discovery is not dropped.
          if (this.resolveDiscoveredPluginEntry(id)) return;
          const record = this.records.get(id);
          if (!record) return;
          try {
            await disposePluginRecord(this.loaderCtx, record, true, performance.now() + this.disposeTimeoutMs);
          } catch (error) {
            log.warn(`kernel plugin '${id}' dispose error during full reload`, error);
          }
          if (record.realDir) unregisterKernelPluginRoot(record.realDir);
          this.records.delete(id);
        }),
      ).catch((error) => {
        log.warn(`kernel plugin '${id}' removal failed during full reload`, error);
      });
    }

    // 2. Sorted discovered plugins: each id independently locked, re-checked on disk, disposed and loaded fresh.
    const discoveredIds = [...discovered.keys()].sort((a, b) => a.localeCompare(b));
    for (const id of discoveredIds) {
      try {
        await withPluginLock(id, () =>
          this.withLock(async () => {
            if (this.stopping) return;
            const current = this.resolveDiscoveredPluginEntry(id);
            const existing = this.records.get(id);
            if (!current) {
              if (existing) {
                try {
                  await disposePluginRecord(
                    this.loaderCtx,
                    existing,
                    true,
                    performance.now() + this.disposeTimeoutMs,
                  );
                } catch (error) {
                  log.warn(`kernel plugin '${id}' dispose error during full reload`, error);
                }
                if (existing.realDir) unregisterKernelPluginRoot(existing.realDir);
                this.records.delete(id);
              }
              return;
            }
            if (existing) {
              try {
                await disposePluginRecord(
                  this.loaderCtx,
                  existing,
                  true,
                  performance.now() + this.disposeTimeoutMs,
                );
              } catch (error) {
                log.warn(`kernel plugin '${id}' dispose error before full reload`, error);
              }
            }
            await loadPluginFromDir(this.loaderCtx, current.dir, id, current.builtin);
            await settleAllPluginFibers(this.loaderCtx);
          }),
        );
      } catch (error) {
        log.warn(`kernel plugin '${id}' failed during full reload`, error);
      }
    }

    await this.withLock(async () => {
      if (this.stopping) return;
      await settleAllPluginFibers(this.loaderCtx);
      if (this.started && !this.stopping) this.onGlobalChange?.();
    });
  }

  hasImportedPlugin(id: string): boolean {
    return this.importedPluginIds.has(id);
  }

  hasImportedPluginWithNodeModules(id: string): boolean {
    return this.importedPluginNodeModulesIds.has(id);
  }

  async reloadPlugin(id: string): Promise<KernelPluginView | undefined> {
    return await withPluginLock(id, () => this.reloadPluginUnlocked(id));
  }

  /** @internal Caller MUST already hold `withPluginLock(id)` for this `id`. */
  async reloadPluginUnlocked(id: string): Promise<KernelPluginView | undefined> {
    return await this.withLock(async () => {
      // While stopping, storage/db may already be closed: skip instead of mounting against them.
      if (this.stopping) return undefined;
      if (this.safeMode) return this.getPlugin(id);
      installKernelModuleHooks();
      this.clientBundler.invalidate(id);
      const loc = this.getPluginLocation(id);
      if (!loc) return undefined;
      const existing = this.records.get(id);
      if (existing) await disposePluginRecord(this.loaderCtx, existing, true);
      await loadPluginFromDir(this.loaderCtx, loc.dir, id, loc.builtin);
      await settleAllPluginFibers(this.loaderCtx);
      this.onGlobalChange?.();
      return this.getPlugin(id);
    });
  }

  async updatePluginState(
    id: string,
    patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown>; botId?: string; botConfig?: Record<string, unknown> },
  ): Promise<KernelPluginView | undefined> {
    return await withPluginLock(id, () => this.updatePluginStateUnlocked(id, patch));
  }

  /** @internal Caller MUST already hold `withPluginLock(id)` for this `id`. */
  async updatePluginStateUnlocked(
    id: string,
    patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown>; botId?: string; botConfig?: Record<string, unknown> },
  ): Promise<KernelPluginView | undefined> {
    return await this.withLock(async () => {
      const record = this.records.get(id);
      if (!record || !record.manifest) return undefined;

      const current = this.db.getRegistry(id) ?? this.db.upsertRegistry({ pluginId: id, enabled: record.builtin });
      const rawNextScope = patch.scope ? normalizeExtensionScope(patch.scope) : current.scope;
      let nextEnabled = patch.enabled ?? current.enabled;
      let nextScope = rawNextScope;
      if (record.manifest.platformWide) {
        const normalized = normalizePlatformWidePluginState(current.enabled, rawNextScope, patch.enabled);
        nextEnabled = normalized.enabled;
        nextScope = normalized.scope;
      }
      const nextConfig = patch.config
        ? { ...sanitizeConfigObject(current.config), ...sanitizeConfigObject(patch.config) }
        : current.config;
      assertConfigSizeLimit(nextConfig, `Kernel plugin '${id}' config`);

      let nextBotConfig: Record<string, unknown> | undefined;
      if (patch.botId && patch.botConfig) {
        const existingBotCfg = this.db.getBotConfig(id, patch.botId) ?? {};
        nextBotConfig = { ...sanitizeConfigObject(existingBotCfg), ...sanitizeConfigObject(patch.botConfig) };
        assertConfigSizeLimit(nextBotConfig, `Kernel plugin '${id}' bot config`);
      }

      this.db.upsertRegistry({ pluginId: id, enabled: nextEnabled, scope: nextScope, config: nextConfig });
      if (patch.botId && nextBotConfig) {
        this.db.setBotConfig(id, patch.botId, nextBotConfig);
      }

      if (!nextEnabled) {
        await disposePluginRecord(this.loaderCtx, record, true);
        record.status = 'disabled';
        record.missingServices = [];
        record.error = undefined;
      } else if (patch.enabled === true || !current.enabled || patch.config !== undefined) {
        await disposePluginRecord(this.loaderCtx, record, true);
        if (this.started && !this.stopping && !this.safeMode) {
          await loadPluginFromDir(this.loaderCtx, record.dir, id, record.builtin);
          await settleAllPluginFibers(this.loaderCtx);
        }
      }

      this.onGlobalChange?.();
      return this.getPlugin(id);
    });
  }

  listPlugins(): KernelPluginView[] {
    const out: KernelPluginView[] = [];
    for (const record of this.records.values()) {
      out.push(this.toPluginView(record));
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Single shared view builder so `getPlugin(id)` is 100% deep-equal to `listPlugins().find(...)`. */
  private toPluginView(record: LoadedKernelPlugin): KernelPluginView {
    const reg = this.db.getRegistry(record.id);
    const manifest = record.manifest;
    const enabled = reg?.enabled ?? false;
    const scope = reg?.scope ?? { scope: 'global' };
    const config = this.resolveConfig(manifest?.configSchema, reg?.config ?? {});
    const botConfigs = manifest ? this.db.listBotConfigs(record.id) : {};

    const status: KernelPluginStatus = !manifest || record.status === 'error'
      ? 'error'
      : !enabled
        ? 'disabled'
        : record.status;

    const missingServices = status === 'pending' ? this.computeMissingServices(record) : [];

    const clientBundleHash = manifest?.clientEntry ? this.clientBundler.getCachedHash(record.id) : undefined;
    const hasPackageJson = isRegularFile(path.join(record.dir, 'package.json'));
    const hasDependencies = hasPackageJson && hasDeclaredDependencies(record.dir);
    const hasNodeModules = isRegularDir(path.join(record.dir, 'node_modules'));
    return {
      id: record.id,
      name: manifest?.name ?? record.id,
      version: manifest?.version ?? '0.0.0',
      description: manifest?.description ?? '',
      entry: manifest?.entry ?? '',
      ...(manifest?.clientEntry ? { clientEntry: manifest.clientEntry } : {}),
      ...(clientBundleHash ? { clientBundleHash } : {}),
      ...(record.builtin ? { builtin: true } : {}),
      ...(manifest?.platformWide ? { platformWide: true } : {}),
      ...(!record.builtin && reg?.sourceUrl ? { sourceUrl: reg.sourceUrl } : {}),
      enabled,
      scope,
      config,
      botConfigs,
      status,
      ...(record.error ? { error: record.error } : {}),
      inject: record.inject,
      provides: [...new Set([...record.provides, ...this.liveProvidesOf(record.id)])].sort(),
      missingServices,
      registeredTools: this.collectRegisteredTools(record.id),
      registeredRoutes: this.http.routesOf(record.id),
      ...(manifest?.configSchema ? { configSchema: manifest.configSchema } : {}),
      ...(manifest?.botConfigSchema ? { botConfigSchema: manifest.botConfigSchema } : {}),
      ...(hasPackageJson ? { hasPackageJson: true } : {}),
      ...(hasDependencies ? { hasDependencies: true } : {}),
      ...(hasNodeModules ? { hasNodeModules: true } : {}),
      installedAt: reg?.installedAt ?? 0,
      updatedAt: reg?.updatedAt ?? 0,
    };
  }

  /** O(1) lookup straight from the in-memory record map; no DB/disk reads beyond the shared view. */
  getPlugin(id: string): KernelPluginView | undefined {
    const record = this.records.get(id);
    if (!record) return undefined;
    return this.toPluginView(record);
  }

  listServices(): KernelServiceSummary[] {
    const out = new Map<string, string>();
    for (const coreName of this.coreServices) {
      out.set(coreName, 'core');
    }
    for (const impl of listCordisServiceImpls(this.root)) {
      const fiberName = cordisServiceProviderFiberName(impl);
      if (fiberName?.startsWith(KERNEL_PLUGIN_FIBER_PREFIX)) {
        out.set(impl.name, fiberName.slice(KERNEL_PLUGIN_FIBER_PREFIX.length));
      } else if (!out.has(impl.name)) {
        out.set(impl.name, 'core');
      }
    }
    return [...out.entries()]
      .map(([name, providerPluginId]) => ({ name, providerPluginId }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private liveProvidesOf(pluginId: string): string[] {
    const target = `${KERNEL_PLUGIN_FIBER_PREFIX}${pluginId}`;
    const names = new Set<string>();
    for (const impl of listCordisServiceImpls(this.root)) {
      if (cordisServiceProviderFiberName(impl) === target) names.add(impl.name);
    }
    return [...names].sort();
  }

  snapshot(): KernelPluginsListResponse {
    return {
      plugins: this.listPlugins(),
      services: this.listServices(),
      safeMode: this.safeMode,
    };
  }

  async listClientEntries(): Promise<KernelPluginClientsResponse> {
    if (this.safeMode) return { clients: [], safeMode: true };
    const clients: KernelPluginClientEntry[] = [];
    for (const record of [...this.records.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      const manifest = record.manifest;
      if (!manifest?.clientEntry || record.status === 'error') continue;
      const reg = this.db.getRegistry(record.id);
      if (!reg?.enabled || reg.scope?.scope === 'off') continue;
      try {
        const bundled = await this.clientBundler.bundle(record.id, record.dir, manifest.clientEntry);
        clients.push({
          id: record.id,
          name: manifest.name,
          version: manifest.version,
          clientEntry: manifest.clientEntry,
          bundleHash: bundled.hash,
          bundleUrl: `/api/kernel-plugins/${encodeURIComponent(record.id)}/client.js?h=${bundled.hash}`,
          scope: reg.scope ?? { scope: 'global' },
          config: this.resolveConfig(manifest.configSchema, reg.config ?? {}),
          botConfigs: this.db.listBotConfigs(record.id),
        });
      } catch (error) {
        log.warn(`kernel plugin '${record.id}' client bundle failed: ${errorText(error)}`);
      }
    }
    return { clients, safeMode: false };
  }

  async getClientBundle(id: string): Promise<{ code: string; hash: string } | undefined> {
    if (this.safeMode) return undefined;
    const record = this.records.get(id);
    if (!record?.manifest?.clientEntry || record.status === 'error') return undefined;
    const reg = this.db.getRegistry(id);
    if (!reg?.enabled || reg.scope?.scope === 'off') return undefined;
    const bundled = await this.clientBundler.bundle(id, record.dir, record.manifest.clientEntry);
    return { code: bundled.code, hash: bundled.hash };
  }

  private cleanupPluginResources(pluginId: string): void {
    this.http.removePlugin(pluginId);
    this.harness.removePlugin(pluginId);
    this.acp.removePlugin(pluginId);
    this.externalMcp.removePlugin(pluginId);
    this.channels.removePlugin(pluginId);
    this.lifecycle.removePlugin(pluginId);
    const approvals = this.root.get('approvals' as never) as { removeRequesterPlugin?: (id: string) => void } | undefined;
    approvals?.removeRequesterPlugin?.(pluginId);
    this.storage.closeForPlugin(pluginId);
  }

  private computeMissingServices(record: LoadedKernelPlugin): string[] {
    if (record.fiber) {
      const snap = record.fiber.snapshot;
      if (snap.state === 'PENDING') return [...snap.missing];
    }
    return record.inject.filter((dep) => this.root.get(dep as never) === undefined);
  }

  private collectRegisteredTools(pluginId: string): KernelPluginView['registeredTools'] {
    const byName = new Map<string, { name: string; risk: 'read' | 'write'; native: boolean; acp: boolean; externalMcp?: boolean }>();
    for (const t of this.harness.toolsOf(pluginId)) {
      byName.set(t.name, { name: t.name, risk: t.risk, native: true, acp: false });
    }
    for (const t of this.acp.toolsOf(pluginId)) {
      const existing = byName.get(t.name);
      if (existing) {
        existing.acp = true;
        if (t.risk === 'write') existing.risk = 'write';
      } else {
        byName.set(t.name, { name: t.name, risk: t.risk, native: false, acp: true });
      }
    }
    for (const t of this.externalMcp.toolsOf(pluginId)) {
      const existing = byName.get(t.name);
      if (existing) {
        existing.externalMcp = true;
        if (t.risk === 'write') existing.risk = 'write';
      } else {
        byName.set(t.name, { name: t.name, risk: t.risk, native: false, acp: false, externalMcp: true });
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private resolveConfig(schema: ExtensionConfigField[] | undefined, stored: Record<string, unknown>): Record<string, unknown> {
    return resolveConfigDefaults(schema, stored);
  }
}
