import { useEffect, useSyncExternalStore } from 'react';
import { api } from '../lib/api/client';
import { fetchKernelPluginClients } from '../lib/api/kernelPlugins';
import { isUnauthorizedError, onAuthRequired } from '../lib/auth';
import { slotRegistry, type SlotRegistry } from './slotRegistry';
import { toolLabelsRegistry, type ToolLabelsRegistry } from './toolLabelsRegistry';
import {
  commandRegistry,
  panelRegistry,
  type CommandRegistry,
  type PanelRegistry,
} from './workbenchRegistry';
import {
  beginPluginCssCapture,
  clearPluginCss,
  ensurePluginCssRegistrar,
  normalizeBundleModuleUrl,
  reconcilePluginCssCapture,
  releaseActivePluginCssCaptureForOwner,
  removeOwnedPluginCss,
  type PluginCssCapture,
} from './clientPluginCss';
import {
  EMPTY_STRING_ARRAY,
  formatStaleHostMissingExports,
  getStaleHostErrorInfo,
  isStaleHostError,
  recordStaleHostInfo,
  type StaleHostSharedModuleErrorInfo,
} from './clientStaleHost';
import {
  INITIAL_SYNC_STATE,
  computeStateKey,
  freezeClientConfigs,
  makeEmptyOutcome,
  type KernelClientPluginSyncState,
} from './clientSyncState';
import { createScopedPluginContext, resolvePluginApply } from './clientScopedRegistries';
import type {
  ClientPluginApi,
  ClientPluginModule,
  KernelPluginClientEntry,
  KernelPluginClientsResponse,
} from './types';

export {
  getStaleHostErrorInfo,
  isStaleHostError,
  type KernelClientPluginSyncState,
  type StaleHostSharedModuleErrorInfo,
};

interface ActiveClientPlugin {
  hash: string;
  bundleUrl: string;
  stateKey: string;
  dispose: () => void;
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
      ...makeEmptyOutcome(),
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
      return makeEmptyOutcome({ settled: true, failed: true });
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
      return makeEmptyOutcome({ settled: true, safeMode, clientIds, clientConfigs });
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
      return makeEmptyOutcome({
        settled: true,
        safeMode,
        failed: true,
        staleHost: Boolean(staleInfo),
        staleHostMissingExports: formatStaleHostMissingExports(staleBySpec),
        clientIds,
        clientConfigs,
      });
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

    return makeEmptyOutcome({
      settled: true,
      safeMode,
      failed: failedIds.length > 0,
      failedIds: failedIds.length > 0 ? Object.freeze(failedIds) : EMPTY_STRING_ARRAY,
      staleHost: staleHostIds.length > 0,
      staleHostIds: staleHostIds.length > 0 ? Object.freeze(staleHostIds.sort()) : EMPTY_STRING_ARRAY,
      staleHostMissingExports: formatStaleHostMissingExports(staleHostBySpec),
      clientIds,
      clientConfigs,
    });
  }

  private async loadPlugin(
    entry: KernelPluginClientEntry,
    gen: number,
  ): Promise<{ ok: boolean; staleHost: StaleHostSharedModuleErrorInfo | null }> {
    const ownedStyles = new Set<HTMLStyleElement>();
    const loadToken = {};
    let pluginDisposer: (() => void) | undefined;
    let contextCleanup: (() => void) | undefined;
    let disposed = false;

    const isCurrentLoad = (): boolean =>
      !disposed && gen === this.generation && this.loadTokens.get(entry.id) === loadToken;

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
      contextCleanup?.();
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

    if (gen !== this.generation) return { ok: false, staleHost: null };
    this.inFlightPluginIds.add(entry.id);
    this.loadTokens.set(entry.id, loadToken);
    try {
      ensurePluginCssRegistrar();
      clearPluginCss(entry.id);
      const capture: PluginCssCapture = {
        owner: this,
        pluginId: entry.id,
        bundleUrl: entry.bundleUrl,
        normalizedBundleUrl: normalizeBundleModuleUrl(entry.bundleUrl),
        gen,
        chunks: [],
        isActive: isCurrentLoad,
        onElement: (el) => {
          ownedStyles.add(el);
        },
      };
      const endCapture = beginPluginCssCapture(capture);
      let mod: ClientPluginModule;
      try {
        mod = await this.importer(entry.bundleUrl);
      } finally {
        endCapture();
      }
      if (!reconcilePluginCssCapture(entry.id, capture, ownedStyles, isCurrentLoad) || !isCurrentLoad()) {
        runCleanup();
        return { ok: false, staleHost: null };
      }

      const apply = resolvePluginApply(mod, entry.id);
      const stateKey = computeStateKey(entry);
      const handle = createScopedPluginContext({
        entry,
        registry: this.registry,
        panels: this.panels,
        commands: this.commands,
        toolLabels: this.toolLabels,
        apiClient: this.apiClient,
        isCurrentLoad,
        isDisposed: () => disposed,
        onError: this.onError,
      });
      contextCleanup = handle.cleanup;

      const returned = await apply(handle.ctx);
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
