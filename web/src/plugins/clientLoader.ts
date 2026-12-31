import { useEffect, useSyncExternalStore } from 'react';
import {
  STALE_HOST_SHARED_MODULE_ERROR_CODE,
  STALE_HOST_SHARED_MODULE_ERROR_NAME,
} from '../../../src/contracts/kernel-client.js';
import { api } from '../lib/api/client';
import { fetchKernelPluginClients } from '../lib/api/kernelPlugins';
import { isUnauthorizedError, onAuthRequired } from '../lib/auth';
import { slotRegistry, type SlotRegistry } from './slotRegistry';
import {
  toolLabelsRegistry,
  type ScopedToolLabelsRegistry,
  type ToolLabelsRegistry,
} from './toolLabelsRegistry';
import {
  commandRegistry,
  panelRegistry,
  type CommandRegistry,
  type PanelRegistry,
  type ScopedCommandRegistry,
  type ScopedPanelRegistry,
} from './workbenchRegistry';
import type {
  ClientPluginApi,
  ClientPluginApply,
  ClientPluginContext,
  ClientPluginModule,
  KernelPluginClientEntry,
  KernelPluginClientsResponse,
  ScopedSlotRegistry,
} from './types';

import {
  beginPluginCssCapture,
  clearPluginCss,
  commitPluginCssCapture,
  ensurePluginCssRegistrar,
  flushPluginCssCaptureToCache,
  getPluginCssCacheEntry,
  mountPluginCss,
  normalizeBundleModuleUrl,
  releaseActivePluginCssCaptureForOwner,
  removeOwnedPluginCss,
  type PluginCssCapture,
} from './clientPluginCss';

interface ActiveClientPlugin {
  hash: string;
  bundleUrl: string;
  stateKey: string;
  dispose: () => void;
}

function computeStateKey(entry: KernelPluginClientEntry): string {
  return JSON.stringify({
    config: entry.config ?? {},
    botConfigs: entry.botConfigs ?? {},
    scope: entry.scope ?? { scope: 'global' },
  });
}

export interface StaleHostSharedModuleErrorInfo {
  specifier: string;
  missingExports: string[];
}

export function getStaleHostErrorInfo(error: unknown): StaleHostSharedModuleErrorInfo | null {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    try {
      const record = current as {
        name?: unknown;
        code?: unknown;
        specifier?: unknown;
        missingExports?: unknown;
        cause?: unknown;
      };
      if (
        record.code === STALE_HOST_SHARED_MODULE_ERROR_CODE
        || record.name === STALE_HOST_SHARED_MODULE_ERROR_NAME
      ) {
        const specifier =
          typeof record.specifier === 'string' && record.specifier.trim()
            ? record.specifier.trim()
            : 'pi-bot/client';
        const missingExports = Array.isArray(record.missingExports)
          ? record.missingExports.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          : [];
        return { specifier, missingExports };
      }
      current = record.cause;
    } catch {
      return null;
    }
  }
  return null;
}

export function isStaleHostError(error: unknown): boolean {
  return getStaleHostErrorInfo(error) !== null;
}

function formatStaleHostMissingExports(
  bySpecifier: Map<string, Set<string>>,
): readonly string[] {
  if (bySpecifier.size === 0) return EMPTY_STRING_ARRAY;
  const formatted: string[] = [];
  for (const specifier of [...bySpecifier.keys()].sort()) {
    const names = bySpecifier.get(specifier)!;
    formatted.push(names.size > 0 ? `${specifier} (${[...names].sort().join(', ')})` : specifier);
  }
  return Object.freeze(formatted);
}

function recordStaleHostInfo(
  bySpecifier: Map<string, Set<string>>,
  info: StaleHostSharedModuleErrorInfo,
): void {
  let set = bySpecifier.get(info.specifier);
  if (!set) {
    set = new Set<string>();
    bySpecifier.set(info.specifier, set);
  }
  for (const name of info.missingExports) {
    set.add(name);
  }
}

export interface KernelClientPluginSyncState {
  settled: boolean;
  safeMode: boolean;
  failed: boolean;
  failedIds: readonly string[];
  staleHost: boolean;
  staleHostIds: readonly string[];
  staleHostMissingExports: readonly string[];
  clientIds: readonly string[];
  clientConfigs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  syncing: boolean;
  seq: number;
}

const EMPTY_STRING_ARRAY: readonly string[] = Object.freeze([]);
const EMPTY_CLIENT_CONFIGS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = Object.freeze({});

const INITIAL_SYNC_STATE: KernelClientPluginSyncState = Object.freeze({
  settled: false,
  safeMode: false,
  failed: false,
  failedIds: EMPTY_STRING_ARRAY,
  staleHost: false,
  staleHostIds: EMPTY_STRING_ARRAY,
  staleHostMissingExports: EMPTY_STRING_ARRAY,
  clientIds: EMPTY_STRING_ARRAY,
  clientConfigs: EMPTY_CLIENT_CONFIGS,
  syncing: false,
  seq: 0,
});

function freezeClientConfigs(
  desired: Map<string, KernelPluginClientEntry>,
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  if (desired.size === 0) return EMPTY_CLIENT_CONFIGS;
  const out: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const [id, entry] of desired.entries()) {
    out[id] = Object.freeze({ ...entry.config });
  }
  return Object.freeze(out);
}

export interface KernelClientPluginLoaderDeps {
  fetcher?: () => Promise<KernelPluginClientsResponse>;
  importer?: (bundleUrl: string) => Promise<ClientPluginModule>;
  registry?: SlotRegistry;
  panelRegistry?: PanelRegistry;
  commandRegistry?: CommandRegistry;
  toolLabelsRegistry?: ToolLabelsRegistry;
  installModules?: () => void | Promise<unknown>;
  apiClient?: ClientPluginApi;
  onError?: (pluginId: string, error: unknown) => void;
}

function resolvePluginApply(mod: ClientPluginModule, pluginId: string): ClientPluginApply {
  if (typeof mod === 'function') return mod;
  if (mod && typeof mod === 'object') {
    if (typeof mod.default === 'function') return mod.default;
    if (mod.default && typeof mod.default === 'object' && typeof mod.default.apply === 'function') {
      return mod.default.apply.bind(mod.default);
    }
    if (typeof mod.apply === 'function') return mod.apply;
  }
  throw new Error(`Client plugin "${pluginId}" does not export an apply(ctx) function`);
}

function defaultImporter(bundleUrl: string): Promise<ClientPluginModule> {
  return import(/* @vite-ignore */ bundleUrl) as Promise<ClientPluginModule>;
}

async function defaultInstallModules(): Promise<void> {
  const { installPlatformModules } = await import('./platformModules');
  installPlatformModules();
}

/**
 * Loads, diffs, hot-reloads, and disposes dynamic frontend client plugin bundles.
 */
export class KernelClientPluginLoader {
  private readonly fetcher: () => Promise<KernelPluginClientsResponse>;
  private readonly importer: (bundleUrl: string) => Promise<ClientPluginModule>;
  private readonly registry: SlotRegistry;
  private readonly panels: PanelRegistry;
  private readonly commands: CommandRegistry;
  private readonly toolLabels: ToolLabelsRegistry;
  private readonly installModules: () => void | Promise<unknown>;
  private readonly apiClient: ClientPluginApi;
  private readonly onError: (pluginId: string, error: unknown) => void;

  private active = new Map<string, ActiveClientPlugin>();
  private loadTokens = new Map<string, object>();
  private inFlightPluginIds = new Set<string>();
  private inFlight: Promise<void> | null = null;
  private inFlightGen = -1;
  private pendingResync = false;
  private generation = 0;
  private syncState: KernelClientPluginSyncState = INITIAL_SYNC_STATE;
  private syncListeners = new Set<() => void>();

  constructor(deps: KernelClientPluginLoaderDeps = {}) {
    this.fetcher = deps.fetcher ?? fetchKernelPluginClients;
    this.importer = deps.importer ?? defaultImporter;
    this.registry = deps.registry ?? slotRegistry;
    this.panels = deps.panelRegistry ?? panelRegistry;
    this.commands = deps.commandRegistry ?? commandRegistry;
    this.toolLabels = deps.toolLabelsRegistry ?? toolLabelsRegistry;
    this.installModules = deps.installModules ?? defaultInstallModules;
    this.apiClient = deps.apiClient ?? api;
    this.onError =
      deps.onError ??
      ((pluginId, err) => {
        if (isUnauthorizedError(err)) return;
        console.error(`[kernel-client-plugin:${pluginId}]`, err);
      });
  }

  public getActiveIds(): string[] {
    return [...this.active.keys()];
  }

  public getActiveHash(pluginId: string): string | undefined {
    return this.active.get(pluginId)?.hash;
  }

  public getSyncState(): KernelClientPluginSyncState {
    return this.syncState;
  }

  public subscribeSyncState(listener: () => void): () => void {
    this.syncListeners.add(listener);
    return () => {
      this.syncListeners.delete(listener);
    };
  }

  private setSyncState(next: KernelClientPluginSyncState): void {
    this.syncState = Object.freeze(next);
    for (const listener of Array.from(this.syncListeners)) {
      try {
        listener();
      } catch {
        // Ignore subscriber error so loader keeps syncing.
      }
    }
  }

  public sync(): Promise<void> {
    if (this.inFlight && this.inFlightGen === this.generation) {
      this.pendingResync = true;
      if (!this.syncState.syncing || this.syncState.settled) {
        this.setSyncState({
          ...this.syncState,
          syncing: true,
          settled: false,
          seq: this.syncState.seq + 1,
        });
      }
      return this.inFlight;
    }
    const gen = this.generation;
    this.pendingResync = false;
    this.setSyncState({
      ...this.syncState,
      syncing: true,
      settled: false,
      seq: this.syncState.seq + 1,
    });
    let loopPromise!: Promise<void>;
    loopPromise = this.runSyncLoop(gen).finally(() => {
      if (this.inFlight === loopPromise) {
        this.inFlight = null;
        this.inFlightGen = -1;
      }
      if (gen === this.generation && this.syncState.syncing) {
        this.setSyncState({
          ...this.syncState,
          syncing: false,
          seq: this.syncState.seq + 1,
        });
      }
    });
    this.inFlight = loopPromise;
    this.inFlightGen = gen;
    return loopPromise;
  }

  public disposeAll(): void {
    this.generation += 1;
    this.pendingResync = false;
    releaseActivePluginCssCaptureForOwner(this);
    for (const pluginId of Array.from(this.active.keys())) {
      this.disposePlugin(pluginId);
      clearPluginCss(pluginId);
    }
    for (const pluginId of Array.from(this.inFlightPluginIds)) {
      this.inFlightPluginIds.delete(pluginId);
      this.loadTokens.delete(pluginId);
      this.registry.removePlugin(pluginId);
      this.panels.removePlugin(pluginId);
      this.commands.removePlugin(pluginId);
      this.toolLabels.removePlugin(pluginId);
      clearPluginCss(pluginId);
    }
    this.setSyncState({
      settled: false,
      safeMode: false,
      failed: false,
      failedIds: EMPTY_STRING_ARRAY,
      staleHost: false,
      staleHostIds: EMPTY_STRING_ARRAY,
      staleHostMissingExports: EMPTY_STRING_ARRAY,
      clientIds: EMPTY_STRING_ARRAY,
      clientConfigs: EMPTY_CLIENT_CONFIGS,
      syncing: false,
      seq: this.syncState.seq + 1,
    });
  }

  private async runSyncLoop(gen: number): Promise<void> {
    let finalState: Omit<KernelClientPluginSyncState, 'seq'> | null = null;
    do {
      if (gen !== this.generation) return;
      this.pendingResync = false;
      const outcome = await this.syncOnce(gen);
      if (gen !== this.generation) return;
      finalState = outcome;
    } while (this.pendingResync && gen === this.generation);

    if (gen === this.generation && finalState) {
      this.setSyncState({
        ...finalState,
        syncing: false,
        seq: this.syncState.seq + 1,
      });
    }
  }

  private async syncOnce(gen: number): Promise<Omit<KernelClientPluginSyncState, 'seq'> | null> {
    let payload: KernelPluginClientsResponse;
    try {
      payload = await this.fetcher();
    } catch (err) {
      this.onError('__loader__', err);
      if (gen !== this.generation || isUnauthorizedError(err)) {
        return null;
      }
      return {
        settled: true,
        safeMode: false,
        failed: true,
        failedIds: EMPTY_STRING_ARRAY,
        staleHost: false,
        staleHostIds: EMPTY_STRING_ARRAY,
        staleHostMissingExports: EMPTY_STRING_ARRAY,
        clientIds: EMPTY_STRING_ARRAY,
        clientConfigs: EMPTY_CLIENT_CONFIGS,
        syncing: false,
      };
    }

    if (gen !== this.generation) return null;

    const safeMode = Boolean(payload.safeMode);
    const clients: KernelPluginClientEntry[] = safeMode ? [] : payload.clients ?? [];
    const desired = new Map<string, KernelPluginClientEntry>();
    for (const entry of clients) {
      if (entry?.id) {
        desired.set(entry.id, entry);
      }
    }

    // 1. Dispose removed or hash/url/state-changed plugins before loading replacements.
    for (const [pluginId, current] of Array.from(this.active.entries())) {
      const next = desired.get(pluginId);
      if (
        !next ||
        next.bundleHash !== current.hash ||
        next.bundleUrl !== current.bundleUrl ||
        computeStateKey(next) !== current.stateKey
      ) {
        this.disposePlugin(pluginId);
      }
    }

    const clientIds = Object.freeze([...desired.keys()]);
    const clientConfigs = freezeClientConfigs(desired);

    // Expose fetched clientIds & configs while keeping syncing=true / settled=false so gates see server defaults immediately.
    if (desired.size > 0 && gen === this.generation) {
      this.setSyncState({
        ...this.syncState,
        safeMode,
        clientIds,
        clientConfigs,
        syncing: true,
        settled: false,
        seq: this.syncState.seq + 1,
      });
    }

    // 2. Keep PLATFORM_MODULES lazy: do nothing when zero client plugins are active.
    if (desired.size === 0) {
      return {
        settled: true,
        safeMode,
        failed: false,
        failedIds: EMPTY_STRING_ARRAY,
        staleHost: false,
        staleHostIds: EMPTY_STRING_ARRAY,
        staleHostMissingExports: EMPTY_STRING_ARRAY,
        clientIds,
        clientConfigs,
        syncing: false,
      };
    }

    ensurePluginCssRegistrar();
    try {
      await this.installModules();
    } catch (err) {
      this.onError('__platform_modules__', err);
      if (gen !== this.generation) return null;
      const staleInfo = getStaleHostErrorInfo(err);
      const staleBySpec = new Map<string, Set<string>>();
      if (staleInfo) recordStaleHostInfo(staleBySpec, staleInfo);
      return {
        settled: true,
        safeMode,
        failed: true,
        failedIds: EMPTY_STRING_ARRAY,
        staleHost: Boolean(staleInfo),
        staleHostIds: EMPTY_STRING_ARRAY,
        staleHostMissingExports: formatStaleHostMissingExports(staleBySpec),
        clientIds,
        clientConfigs,
        syncing: false,
      };
    }

    if (gen !== this.generation) return null;

    // 3. Load newly added or changed plugins.
    const failedIds: string[] = [];
    const staleHostIds: string[] = [];
    const staleHostBySpec = new Map<string, Set<string>>();
    for (const entry of desired.values()) {
      if (gen !== this.generation) return null;
      if (this.active.has(entry.id)) continue;
      const result = await this.loadPlugin(entry, gen);
      if (gen !== this.generation) return null;
      if (!result.ok) {
        failedIds.push(entry.id);
        if (result.staleHost) {
          staleHostIds.push(entry.id);
          recordStaleHostInfo(staleHostBySpec, result.staleHost);
        }
      }
    }

    const frozenFailedIds = failedIds.length > 0 ? Object.freeze(failedIds) : EMPTY_STRING_ARRAY;
    const frozenStaleHostIds = staleHostIds.length > 0 ? Object.freeze(staleHostIds.sort()) : EMPTY_STRING_ARRAY;
    return {
      settled: true,
      safeMode,
      failed: failedIds.length > 0,
      failedIds: frozenFailedIds,
      staleHost: staleHostIds.length > 0,
      staleHostIds: frozenStaleHostIds,
      staleHostMissingExports: formatStaleHostMissingExports(staleHostBySpec),
      clientIds,
      clientConfigs,
      syncing: false,
    };
  }

  private async loadPlugin(
    entry: KernelPluginClientEntry,
    gen: number,
  ): Promise<{ ok: boolean; staleHost: StaleHostSharedModuleErrorInfo | null }> {
    const effectCleanups: Array<() => void> = [];
    const registrationCleanups: Array<() => void> = [];
    const ownedStyles = new Set<HTMLStyleElement>();
    const loadToken = {};
    let pluginDisposer: (() => void) | undefined;
    let disposed = false;

    const isCurrentLoad = (): boolean =>
      !disposed && gen === this.generation && this.loadTokens.get(entry.id) === loadToken;

    const trackRegistrationCleanup = (cleanup: unknown): (() => void) => {
      if (typeof cleanup !== 'function') {
        return () => {};
      }
      const off = cleanup as () => void;
      if (!isCurrentLoad()) {
        try {
          off();
        } catch (err) {
          this.onError(entry.id, err);
        }
        return () => {};
      }
      registrationCleanups.push(off);
      return off;
    };

    const runCleanup = () => {
      if (disposed) return;
      disposed = true;
      if (typeof pluginDisposer === 'function') {
        try {
          pluginDisposer();
        } catch (err) {
          this.onError(entry.id, err);
        }
      }
      for (let i = effectCleanups.length - 1; i >= 0; i -= 1) {
        try {
          effectCleanups[i]!();
        } catch (err) {
          this.onError(entry.id, err);
        }
      }
      effectCleanups.length = 0;
      for (let i = registrationCleanups.length - 1; i >= 0; i -= 1) {
        try {
          registrationCleanups[i]!();
        } catch (err) {
          this.onError(entry.id, err);
        }
      }
      registrationCleanups.length = 0;
      // Only remove by pluginId when this load still owns the plugin slot; otherwise
      // per-registration disposers above have already cleared this load's entries without
      // touching a newer generation's registrations.
      if (this.loadTokens.get(entry.id) === loadToken) {
        this.loadTokens.delete(entry.id);
        this.registry.removePlugin(entry.id);
        this.panels.removePlugin(entry.id);
        this.commands.removePlugin(entry.id);
        this.toolLabels.removePlugin(entry.id);
      }
      removeOwnedPluginCss(entry.id, ownedStyles);
    };

    const trackOwnedCss = (el: HTMLStyleElement): void => {
      ownedStyles.add(el);
    };

    if (gen !== this.generation) return { ok: false, staleHost: null };
    this.inFlightPluginIds.add(entry.id);
    this.loadTokens.set(entry.id, loadToken);
    try {
      ensurePluginCssRegistrar();
      clearPluginCss(entry.id);
      const normBundleUrl = normalizeBundleModuleUrl(entry.bundleUrl);
      const capture: PluginCssCapture = {
        owner: this,
        pluginId: entry.id,
        bundleUrl: entry.bundleUrl,
        normalizedBundleUrl: normBundleUrl,
        gen,
        chunks: [],
        isActive: isCurrentLoad,
        onElement: trackOwnedCss,
      };
      const endCapture = beginPluginCssCapture(capture);
      let mod: ClientPluginModule;
      try {
        mod = await this.importer(entry.bundleUrl);
      } finally {
        endCapture();
      }
      if (capture.chunks.length > 0) {
        if (isCurrentLoad()) {
          const committed = commitPluginCssCapture(capture);
          if (committed.hadPrefix) {
            removeOwnedPluginCss(entry.id, ownedStyles);
            for (const css of committed.chunks) {
              if (!isCurrentLoad()) {
                runCleanup();
                return { ok: false, staleHost: null };
              }
              const el = mountPluginCss(entry.id, css);
              if (el) trackOwnedCss(el);
            }
          }
        } else {
          flushPluginCssCaptureToCache(capture, true);
        }
      } else {
        const reusable = getPluginCssCacheEntry(entry.id, normBundleUrl);
        if (isCurrentLoad()) {
          if (reusable && reusable.chunks.length > 0) {
            reusable.committed = true;
            reusable.latestCaptureId = undefined;
            for (const css of reusable.chunks) {
              if (!isCurrentLoad()) {
                runCleanup();
                return { ok: false, staleHost: null };
              }
              const el = mountPluginCss(entry.id, css);
              if (el) trackOwnedCss(el);
            }
          }
        } else {
          flushPluginCssCaptureToCache(capture, true);
        }
      }
      if (!isCurrentLoad()) {
        runCleanup();
        return { ok: false, staleHost: null };
      }

      const apply = resolvePluginApply(mod, entry.id);
      const stateKey = computeStateKey(entry);
      const rawSlots = this.registry.forPlugin(entry.id, entry.scope);
      const rawPanels = this.panels.forPlugin(entry.id, entry.scope);
      const rawCommands = this.commands.forPlugin(entry.id, entry.scope);
      const rawToolLabels = this.toolLabels.forPlugin(entry.id);
      const slots: ScopedSlotRegistry = {
        ...rawSlots,
        register: (options) =>
          isCurrentLoad() ? trackRegistrationCleanup(rawSlots.register(options)) : () => {},
        registerSingle: (slot, component, options) =>
          isCurrentLoad()
            ? trackRegistrationCleanup(rawSlots.registerSingle(slot, component, options))
            : () => {},
        registerList: (slot, component, options) =>
          isCurrentLoad()
            ? trackRegistrationCleanup(rawSlots.registerList(slot, component, options))
            : () => {},
        registerKeyed: (slot, key, component, options) =>
          isCurrentLoad()
            ? trackRegistrationCleanup(rawSlots.registerKeyed(slot, key, component, options))
            : () => {},
        registerChain: (slot, component, options) =>
          isCurrentLoad()
            ? trackRegistrationCleanup(rawSlots.registerChain(slot, component, options))
            : () => {},
      };
      const panels: ScopedPanelRegistry = {
        ...rawPanels,
        register: (panel) =>
          isCurrentLoad() ? trackRegistrationCleanup(rawPanels.register(panel)) : () => {},
      };
      const commands: ScopedCommandRegistry = {
        ...rawCommands,
        register: (command) =>
          isCurrentLoad() ? trackRegistrationCleanup(rawCommands.register(command)) : () => {},
      };
      const toolLabels: ScopedToolLabelsRegistry = {
        ...rawToolLabels,
        register: (toolName, labels) =>
          isCurrentLoad()
            ? trackRegistrationCleanup(rawToolLabels.register(toolName, labels))
            : () => {},
      };
      const ctx: ClientPluginContext = {
        pluginId: entry.id,
        slots,
        panels,
        commands,
        toolLabels,
        scope: entry.scope ?? { scope: 'global' },
        config: entry.config ?? {},
        botConfigs: entry.botConfigs ?? {},
        api: this.apiClient,
        effect: (fn) => {
          const cleanup = fn();
          if (typeof cleanup === 'function') {
            if (disposed) {
              try {
                cleanup();
              } catch (err) {
                this.onError(entry.id, err);
              }
            } else {
              effectCleanups.push(cleanup);
            }
          }
        },
      };

      const returned = await apply(ctx);
      if (typeof returned === 'function') {
        pluginDisposer = returned;
      }

      if (!isCurrentLoad()) {
        runCleanup();
        return { ok: false, staleHost: null };
      }

      this.active.set(entry.id, {
        hash: entry.bundleHash,
        bundleUrl: entry.bundleUrl,
        stateKey,
        dispose: runCleanup,
      });
      return { ok: true, staleHost: null };
    } catch (err) {
      runCleanup();
      this.onError(entry.id, err);
      return { ok: false, staleHost: getStaleHostErrorInfo(err) };
    } finally {
      if (gen === this.generation) {
        this.inFlightPluginIds.delete(entry.id);
      }
    }
  }

  private disposePlugin(pluginId: string): void {
    const current = this.active.get(pluginId);
    if (!current) return;
    this.active.delete(pluginId);
    try {
      current.dispose();
    } catch (err) {
      this.onError(pluginId, err);
    }
  }
}

export const kernelClientPluginLoader = new KernelClientPluginLoader();

export function useKernelPluginSyncState(
  loader: KernelClientPluginLoader = kernelClientPluginLoader,
): KernelClientPluginSyncState {
  return useSyncExternalStore(
    (listener) => loader.subscribeSyncState(listener),
    () => loader.getSyncState(),
    () => loader.getSyncState(),
  );
}

/**
 * Fetches and keeps kernel client plugins in sync on mount (live reloads are triggered by SSE `global` events).
 */
export function useKernelPluginClients(options: { enabled?: boolean } = {}): void {
  const enabled = options.enabled !== false;

  useEffect(() => {
    if (!enabled) {
      kernelClientPluginLoader.disposeAll();
      return undefined;
    }

    const offAuth = onAuthRequired(() => {
      kernelClientPluginLoader.disposeAll();
    });
    void kernelClientPluginLoader.sync();

    return () => {
      offAuth();
    };
  }, [enabled]);
}
