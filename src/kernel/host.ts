import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Context, type Fiber } from 'cordis';
import type { Registry } from '@earendil-works/pi-durable';
import { PATHS } from '../config.js';
import type { ExtensionConfigField, ExtensionScope } from '../contracts/extensions.js';
import type {
  KernelPluginClientEntry,
  KernelPluginClientsResponse,
  KernelPluginManifest,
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
} from '../domain/extensions-manifest.js';
import { createLogger } from '../log.js';
import type { PluginServices } from '../runtime/services.js';
import { KernelAcpService } from './acp-registry.js';
import { KernelChannelService } from './channel-service.js';
import { KernelClientBundler } from './client-bundler.js';
import { KernelHarnessService } from './harness-registry.js';
import { KernelHttpService } from './http-registry.js';
import {
  assertConfigSizeLimit,
  errorText,
  extractPluginEntry,
  invokePluginComponent,
  resolveConfigDefaults,
  resolveContainedPluginEntry,
  sanitizeConfigObject,
  type PluginModuleShape,
} from './loader-utils.js';
import { validateKernelPluginManifest } from './manifest.js';
import {
  installKernelModuleHooks,
  registerKernelPluginRoot,
  unregisterKernelPluginRoot,
} from './module-hooks.js';
import { KernelSecretsService } from './secrets-vault.js';
import { KernelStorageService } from './storage-service.js';
import type {
  CoreServicesBinding,
  KernelPluginHostApi,
  KernelPluginOptions,
  PiBotCoreServices,
} from './types.js';

const log = createLogger('kernel');
const KERNEL_PLUGIN_FIBER_PREFIX = 'kernel-plugin:';

interface LoadedKernelPlugin {
  id: string;
  dir: string;
  realDir?: string;
  builtin: boolean;
  manifest?: KernelPluginManifest;
  inject: string[];
  provides: string[];
  status: KernelPluginStatus;
  error?: string;
  missingServices: string[];
  fiber?: Fiber;
  /** True while we intentionally called `dispose()` for disable/reload/uninstall. */
  manualTeardown: boolean;
}

/**
 * Cordis-powered in-process Plugin Microkernel (`Platform.kernel`).
 *
 * Exposes Pi-Bot's core services on a shared Cordis root `Context`, allowing plugins to:
 * - Consume AND provide composable services with automatic `inject` dependency ordering;
 * - Register `pi-durable` extensions (tools, sections, hooks, wraps, durable tasks, namespaces);
 * - Register dynamic ACP Platform Bridge tools (with unified `evaluateCall` approval);
 * - Mount dynamic Hono API (`/api/p/:id/*`) and webhook (`/api/webhooks/p/:id/*`) routes;
 * - Access per-plugin isolated secrets (`secrets/plugins/<id>.json`) and SQLite DBs (`plugin-data/<id>/`);
 * - Hot-reload cleanly via Cordis fiber disposal with cascading teardown and zero leftover state.
 */
export class PluginKernel implements KernelPluginHostApi {
  readonly root: Context;
  readonly db: KernelPluginsDb;
  readonly http = new KernelHttpService();
  readonly harness = new KernelHarnessService();
  readonly acp = new KernelAcpService();
  readonly channels = new KernelChannelService();
  readonly clientBundler = new KernelClientBundler();
  readonly secrets = new KernelSecretsService();
  readonly storage: KernelStorageService;

  readonly pluginsDir: string;
  readonly builtinPluginsDir?: string;
  private readonly safeMode: boolean;
  private readonly onGlobalChange?: () => void;

  private readonly records = new Map<string, LoadedKernelPlugin>();
  private readonly coreServices = new Set<string>();
  private opChain: Promise<unknown> = Promise.resolve();
  private importSeq = 0;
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
    this.onGlobalChange = options.onGlobalChange;

    this.root = new Context();

    // Wire visibility checks into registries before any plugin runs.
    this.acp.bindVisibility((pluginId, botId) => this.isEnabledForBot(pluginId, botId));

    // Provide built-in kernel infrastructure services immediately.
    this.provideCore('http', this.http);
    this.provideCore('harness', this.harness);
    this.provideCore('acp', this.acp);
    this.provideCore('channels', this.channels);
    this.provideCore('secrets', this.secrets);
    this.provideCore('storage', this.storage);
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
  ): Promise<void> {
    await this.withLock(async () => {
      if (!EXTENSION_ID_RE.test(id)) throw new Error(`Invalid kernel plugin id: '${id}'`);
      const current = this.db.getRegistry(id);
      const nextEnabled = patch.enabled ?? current?.enabled ?? true;
      const nextScope = patch.scope ? normalizeExtensionScope(patch.scope) : current?.scope;
      const nextConfig = patch.config
        ? { ...sanitizeConfigObject(current?.config ?? {}), ...sanitizeConfigObject(patch.config) }
        : (current?.config ?? {});
      assertConfigSizeLimit(nextConfig, `Kernel plugin '${id}' config`);
      this.db.upsertRegistry({ pluginId: id, enabled: nextEnabled, scope: nextScope, config: nextConfig });
    });
  }

  async removePlugin(id: string): Promise<void> {
    await this.withLock(() => this.removePluginUnlocked(id));
  }

  private async removePluginUnlocked(id: string): Promise<void> {
    if (this.records.get(id)?.builtin || this.getPluginLocation(id)?.builtin) {
      throw new Error(`Cannot remove built-in kernel plugin '${id}'`);
    }
    const record = this.records.get(id);
    if (record) {
      await this.disposeRecord(record, true);
      if (record.realDir) unregisterKernelPluginRoot(record.realDir);
      this.records.delete(id);
    }
    this.db.deletePluginData(id);
    this.clientBundler.invalidate(id);
    this.onGlobalChange?.();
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
    await this.withLock(async () => {
      this.stopping = false;
      this.started = true;
      installKernelModuleHooks();
      if (this.safeMode) {
        log.warn('PI_BOT_SAFE_MODE=1 enabled: skipping all kernel plugins');
        return;
      }
      await this.reloadUnlocked();
    });
  }

  async stop(): Promise<void> {
    await this.withLock(async () => {
      this.stopping = true;
      for (const record of Array.from(this.records.values())) {
        await this.disposeRecord(record, true);
        if (record.realDir) unregisterKernelPluginRoot(record.realDir);
      }
      try { await this.root.fiber.dispose(); } catch (error) { log.warn('kernel root fiber dispose warning', error); }
      this.storage.closeAll();
      try { this.db.close(); } catch (error) { log.warn('closing kernel-plugins.db failed', error); }
    });
  }

  async reload(): Promise<void> {
    await this.withLock(() => this.reloadUnlocked());
  }

  private async reloadUnlocked(): Promise<void> {
    if (this.safeMode) return;
    installKernelModuleHooks();
    this.clientBundler.clear();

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

    // Unload plugins whose directories were removed.
    for (const existingId of Array.from(this.records.keys())) {
      if (!discovered.has(existingId)) {
        const rec = this.records.get(existingId)!;
        await this.disposeRecord(rec, true);
        if (rec.realDir) unregisterKernelPluginRoot(rec.realDir);
        this.records.delete(existingId);
      }
    }

    const sortedEntries = [...discovered.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [id] of sortedEntries) {
      const prev = this.records.get(id);
      if (prev) await this.disposeRecord(prev, true);
    }
    for (const [id, info] of sortedEntries) {
      await this.loadFromDir(info.dir, id, info.builtin);
    }

    await this.settleAllFibers();
    if (this.started && !this.stopping) this.onGlobalChange?.();
  }

  async reloadPlugin(id: string): Promise<KernelPluginView | undefined> {
    return await this.withLock(() => this.reloadPluginUnlocked(id));
  }

  private async reloadPluginUnlocked(id: string): Promise<KernelPluginView | undefined> {
    if (this.safeMode) return this.getPlugin(id);
    installKernelModuleHooks();
    this.clientBundler.invalidate(id);
    const loc = this.getPluginLocation(id);
    if (!loc) return undefined;
    const existing = this.records.get(id);
    if (existing) await this.disposeRecord(existing, true);
    await this.loadFromDir(loc.dir, id, loc.builtin);
    await this.settleAllFibers();
    this.onGlobalChange?.();
    return this.getPlugin(id);
  }

  async updatePluginState(
    id: string,
    patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown>; botId?: string; botConfig?: Record<string, unknown> },
  ): Promise<KernelPluginView | undefined> {
    return await this.withLock(() => this.updatePluginStateUnlocked(id, patch));
  }

  private async updatePluginStateUnlocked(
    id: string,
    patch: { enabled?: boolean; scope?: ExtensionScope; config?: Record<string, unknown>; botId?: string; botConfig?: Record<string, unknown> },
  ): Promise<KernelPluginView | undefined> {
    const record = this.records.get(id);
    if (!record || !record.manifest) return undefined;

    const current = this.db.getRegistry(id) ?? this.db.upsertRegistry({ pluginId: id, enabled: true });
    const nextEnabled = patch.enabled ?? current.enabled;
    const nextScope = patch.scope ? normalizeExtensionScope(patch.scope) : current.scope;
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
      await this.disposeRecord(record, true);
      record.status = 'disabled';
      record.missingServices = [];
      record.error = undefined;
    } else if (patch.enabled === true || patch.config !== undefined) {
      await this.disposeRecord(record, true);
      if (this.started && !this.stopping && !this.safeMode) {
        await this.loadFromDir(record.dir, id, record.builtin);
        await this.settleAllFibers();
      }
    }

    this.onGlobalChange?.();
    return this.getPlugin(id);
  }

  listPlugins(): KernelPluginView[] {
    const out: KernelPluginView[] = [];
    for (const record of this.records.values()) {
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
      out.push({
        id: record.id,
        name: manifest?.name ?? record.id,
        version: manifest?.version ?? '0.0.0',
        description: manifest?.description ?? '',
        entry: manifest?.entry ?? '',
        ...(manifest?.clientEntry ? { clientEntry: manifest.clientEntry } : {}),
        ...(clientBundleHash ? { clientBundleHash } : {}),
        ...(record.builtin ? { builtin: true } : {}),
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
        installedAt: reg?.installedAt ?? 0,
        updatedAt: reg?.updatedAt ?? 0,
      });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  getPlugin(id: string): KernelPluginView | undefined {
    return this.listPlugins().find((p) => p.id === id);
  }

  listServices(): KernelServiceSummary[] {
    const out = new Map<string, string>();
    for (const coreName of this.coreServices) {
      out.set(coreName, 'core');
    }
    const store = this.root[Context.services].store as Record<symbol, { name?: string; ctx?: Context }>;
    for (const key of Reflect.ownKeys(store)) {
      const impl = store[key as symbol];
      if (!impl || typeof impl.name !== 'string') continue;
      const fiberName = impl.ctx?.fiber?.name;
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
    const store = this.root[Context.services].store as Record<symbol, { name?: string; ctx?: Context }>;
    const names = new Set<string>();
    for (const key of Reflect.ownKeys(store)) {
      const impl = store[key as symbol];
      if (!impl || typeof impl.name !== 'string') continue;
      if (impl.ctx?.fiber?.name === target) names.add(impl.name);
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

  // ── Internal loading & Cordis lifecycle management ────────────────────────

  private setErrorRecord(
    id: string,
    dir: string,
    builtin: boolean,
    error: string,
    manifest?: KernelPluginManifest,
  ): void {
    this.records.set(id, {
      id,
      dir,
      builtin,
      ...(manifest ? { manifest } : {}),
      inject: manifest?.inject ?? [],
      provides: manifest?.provides ?? [],
      status: 'error',
      error,
      missingServices: [],
      manualTeardown: false,
    });
  }

  private async loadFromDir(pluginDir: string, dirName: string, builtin: boolean): Promise<void> {
    if (!EXTENSION_ID_RE.test(dirName)) {
      this.setErrorRecord(dirName, pluginDir, builtin, `插件目录名 '${dirName}' 不符合 id 规范`);
      return;
    }

    const manifestFile = path.join(pluginDir, 'plugin.json');
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch (error) {
      this.setErrorRecord(dirName, pluginDir, builtin, `plugin.json parse error: ${errorText(error)}`);
      return;
    }

    const validated = validateKernelPluginManifest(parsedRaw);
    if (!validated.ok) {
      this.setErrorRecord(dirName, pluginDir, builtin, validated.errors.join('; '));
      return;
    }

    const manifest = validated.manifest;
    if (manifest.id !== dirName) {
      this.setErrorRecord(dirName, pluginDir, builtin, `plugin.json id ('${manifest.id}') 必须与目录名 ('${dirName}') 一致`, manifest);
      return;
    }

    // Strict realpath containment check for entry file (reject symlinks escaping plugin dir).
    let realDir: string;
    let realEntry: string;
    try {
      ({ realDir, realEntry } = resolveContainedPluginEntry(pluginDir, manifest.entry));
    } catch (error) {
      this.setErrorRecord(manifest.id, pluginDir, builtin, errorText(error), manifest);
      return;
    }

    const reg = this.db.getRegistry(manifest.id) ?? this.db.upsertRegistry({ pluginId: manifest.id, enabled: true });
    const record: LoadedKernelPlugin = {
      id: manifest.id,
      dir: pluginDir,
      realDir,
      builtin,
      manifest,
      inject: [...(manifest.inject ?? [])],
      provides: [...(manifest.provides ?? [])],
      status: reg.enabled ? 'pending' : 'disabled',
      missingServices: [],
      manualTeardown: false,
    };
    this.records.set(manifest.id, record);

    if (!reg.enabled) return;

    let mod: PluginModuleShape;
    try {
      registerKernelPluginRoot(realDir);
      const url = `${pathToFileURL(realEntry).href}?v=${++this.importSeq}`;
      mod = (await import(url)) as PluginModuleShape;
    } catch (error) {
      record.status = 'error';
      record.error = `Failed to import ${manifest.entry}: ${errorText(error)}`;
      log.error(`kernel plugin '${manifest.id}' import failed: ${record.error}`);
      return;
    }

    let extracted: ReturnType<typeof extractPluginEntry>;
    try {
      extracted = extractPluginEntry(mod);
    } catch (error) {
      record.status = 'error';
      record.error = errorText(error);
      log.error(`kernel plugin '${manifest.id}' invalid entry: ${record.error}`);
      return;
    }

    const mergedInject = [...new Set([...(manifest.inject ?? []), ...extracted.inject])];
    record.inject = mergedInject;
    const resolvedConfig = this.resolveConfig(manifest.configSchema, reg.config);

    const wrapperComponent = {
      name: `${KERNEL_PLUGIN_FIBER_PREFIX}${manifest.id}`,
      inject: mergedInject,
      apply: async (pluginCtx: Context, cfg: Record<string, unknown>) => {
        pluginCtx.effect(() => () => {
          this.cleanupPluginResources(manifest.id);
          if (!record.manualTeardown && !this.stopping) {
            record.status = 'pending';
            record.missingServices = this.computeMissingServices(record);
          }
        }, `kernel-cleanup:${manifest.id}`);
        record.error = undefined;
        record.missingServices = [];
        const awaited = await invokePluginComponent(extracted.component, pluginCtx, cfg);
        if (typeof awaited === 'function') {
          pluginCtx.effect(() => awaited as () => unknown, `kernel-plugin-dispose:${manifest.id}`);
        }
        record.status = 'active';
        record.error = undefined;
        record.missingServices = [];
      },
    };

    try {
      const fiber = this.root.use(wrapperComponent, resolvedConfig);
      record.fiber = fiber;

      // Also track fiber status changes triggered by upstream service reloads.
      const unwatch = this.root[Context.components].on('status', (changedFiber) => {
        if (changedFiber !== fiber) return;
        const snap = fiber.snapshot;
        if (snap.state === 'ACTIVE') {
          record.status = 'active';
          record.error = undefined;
          record.missingServices = [];
        } else if (snap.state === 'PENDING') {
          if (!record.manualTeardown) {
            record.status = 'pending';
            record.missingServices = [...snap.missing];
          }
        } else if (snap.state === 'FAILED') {
          record.status = 'error';
          record.error = errorText(snap.reason);
          record.missingServices = [];
          this.cleanupPluginResources(manifest.id);
          log.error(`kernel plugin '${manifest.id}' failed: ${record.error}`);
        }
      });
      // Unwatch when the fiber is permanently disposed.
      const prevDispose = fiber.dispose;
      Object.defineProperty(fiber, 'dispose', {
        configurable: true,
        value: async () => {
          unwatch();
          await prevDispose();
        },
      });
    } catch (error) {
      record.status = 'error';
      record.error = errorText(error);
      this.cleanupPluginResources(manifest.id);
      log.error(`kernel plugin '${manifest.id}' mount failed: ${record.error}`);
    }
  }

  private async settleAllFibers(): Promise<void> {
    // Loop because activating one provider fiber wakes dependent PENDING fibers into LOADING.
    for (let pass = 0; pass < 16; pass += 1) {
      const pending: Promise<unknown>[] = [];
      for (const record of this.records.values()) {
        const fiber = record.fiber;
        if (!fiber) continue;
        const snap = fiber.snapshot;
        if (snap.state === 'LOADING' || snap.state === 'VALIDATING' || snap.state === 'UPDATING' || snap.state === 'UNLOADING') {
          pending.push(fiber.settle());
        }
      }
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }

    for (const record of this.records.values()) {
      const fiber = record.fiber;
      if (!fiber) continue;
      const snap = fiber.snapshot;
      if (snap.state === 'ACTIVE') {
        record.status = 'active';
        record.error = undefined;
        record.missingServices = [];
      } else if (snap.state === 'PENDING') {
        record.status = 'pending';
        record.missingServices = [...snap.missing];
      } else if (snap.state === 'FAILED') {
        record.status = 'error';
        record.error = errorText(snap.reason);
        record.missingServices = [];
        this.cleanupPluginResources(record.id);
      }
    }
  }

  private async disposeRecord(record: LoadedKernelPlugin, manual: boolean): Promise<void> {
    record.manualTeardown = manual;
    const fiber = record.fiber;
    record.fiber = undefined;
    if (fiber) {
      try {
        await fiber.dispose();
      } catch (error) {
        log.warn(`kernel plugin '${record.id}' dispose warning`, error);
      }
    }
    this.cleanupPluginResources(record.id);
    this.clientBundler.invalidate(record.id);
    record.manualTeardown = false;
  }

  private cleanupPluginResources(pluginId: string): void {
    this.http.removePlugin(pluginId);
    this.harness.removePlugin(pluginId);
    this.acp.removePlugin(pluginId);
    this.channels.removePlugin(pluginId);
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
    const byName = new Map<string, { name: string; risk: 'read' | 'write'; native: boolean; acp: boolean }>();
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
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  private resolveConfig(schema: ExtensionConfigField[] | undefined, stored: Record<string, unknown>): Record<string, unknown> {
    return resolveConfigDefaults(schema, stored);
  }
}
