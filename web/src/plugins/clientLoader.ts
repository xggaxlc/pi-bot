import { useEffect } from 'react';
import { api } from '../lib/api/client';
import { fetchKernelPluginClients } from '../lib/api/kernelPlugins';
import { isUnauthorizedError, onAuthRequired } from '../lib/auth';
import { store } from '../store/state';
import { slotRegistry, type SlotRegistry } from './slotRegistry';
import type {
  ClientPluginApi,
  ClientPluginApply,
  ClientPluginContext,
  ClientPluginModule,
  KernelPluginClientEntry,
  KernelPluginClientsResponse,
} from './types';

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

export interface KernelClientPluginLoaderDeps {
  fetcher?: () => Promise<KernelPluginClientsResponse>;
  importer?: (bundleUrl: string) => Promise<ClientPluginModule>;
  registry?: SlotRegistry;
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
  private readonly installModules: () => void | Promise<unknown>;
  private readonly apiClient: ClientPluginApi;
  private readonly onError: (pluginId: string, error: unknown) => void;

  private active = new Map<string, ActiveClientPlugin>();
  private inFlight: Promise<void> | null = null;
  private pendingResync = false;
  private generation = 0;

  constructor(deps: KernelClientPluginLoaderDeps = {}) {
    this.fetcher = deps.fetcher ?? fetchKernelPluginClients;
    this.importer = deps.importer ?? defaultImporter;
    this.registry = deps.registry ?? slotRegistry;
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

  public sync(): Promise<void> {
    if (this.inFlight) {
      this.pendingResync = true;
      return this.inFlight;
    }
    this.inFlight = this.runSyncLoop().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  public disposeAll(): void {
    this.generation += 1;
    this.pendingResync = false;
    for (const pluginId of Array.from(this.active.keys())) {
      this.disposePlugin(pluginId);
    }
  }

  private async runSyncLoop(): Promise<void> {
    do {
      this.pendingResync = false;
      await this.syncOnce();
    } while (this.pendingResync);
  }

  private async syncOnce(): Promise<void> {
    const gen = this.generation;
    let payload: KernelPluginClientsResponse;
    try {
      payload = await this.fetcher();
    } catch (err) {
      this.onError('__loader__', err);
      return;
    }

    if (gen !== this.generation) return;

    const clients: KernelPluginClientEntry[] = payload.safeMode ? [] : payload.clients ?? [];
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

    // 2. Keep PLATFORM_MODULES lazy: do nothing when zero client plugins are active.
    if (desired.size === 0) return;

    try {
      await this.installModules();
    } catch (err) {
      this.onError('__platform_modules__', err);
      return;
    }

    if (gen !== this.generation) return;

    // 3. Load newly added or changed plugins.
    for (const entry of desired.values()) {
      if (gen !== this.generation) return;
      if (this.active.has(entry.id)) continue;
      await this.loadPlugin(entry, gen);
    }
  }

  private async loadPlugin(entry: KernelPluginClientEntry, gen: number): Promise<void> {
    const effectCleanups: Array<() => void> = [];
    let pluginDisposer: (() => void) | undefined;
    let disposed = false;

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
      this.registry.removePlugin(entry.id);
    };

    try {
      const mod = await this.importer(entry.bundleUrl);
      if (gen !== this.generation) {
        return;
      }

      const apply = resolvePluginApply(mod, entry.id);
      const stateKey = computeStateKey(entry);
      const ctx: ClientPluginContext = {
        pluginId: entry.id,
        slots: this.registry.forPlugin(entry.id, entry.scope),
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

      if (gen !== this.generation) {
        runCleanup();
        return;
      }

      this.active.set(entry.id, {
        hash: entry.bundleHash,
        bundleUrl: entry.bundleUrl,
        stateKey,
        dispose: runCleanup,
      });
    } catch (err) {
      runCleanup();
      this.onError(entry.id, err);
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

/**
 * Fetches and keeps kernel client plugins in sync on mount and whenever `state.session.extensions` changes.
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
    let prevExtensions = store.get().session.extensions;
    void kernelClientPluginLoader.sync();

    const unsubStore = store.subscribe(() => {
      const nextExtensions = store.get().session.extensions;
      if (nextExtensions !== prevExtensions) {
        prevExtensions = nextExtensions;
        void kernelClientPluginLoader.sync();
      }
    });

    return () => {
      offAuth();
      unsubStore();
    };
  }, [enabled]);
}
