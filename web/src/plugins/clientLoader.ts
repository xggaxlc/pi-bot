import { useEffect } from 'react';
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
import type {
  ClientPluginApi,
  ClientPluginApply,
  ClientPluginContext,
  ClientPluginModule,
  KernelPluginClientEntry,
  KernelPluginClientsResponse,
} from './types';

declare global {
  // eslint-disable-next-line no-var
  var __PI_BOT_REGISTER_PLUGIN_CSS__: ((pluginId: string, css: string) => void) | undefined;
}

const pluginStyleElements = new Map<string, HTMLStyleElement[]>();
const pluginCssCache = new Map<string, { bundleUrl: string; chunks: string[] }>();
let activeCssCapture: { pluginId: string; chunks: string[] } | null = null;

function mountPluginCss(pluginId: string, css: string): void {
  if (!pluginId || !css || typeof document === 'undefined' || !document.head) return;
  const style = document.createElement('style');
  style.setAttribute('data-kernel-plugin-css', pluginId);
  style.textContent = css;
  document.head.appendChild(style);
  let list = pluginStyleElements.get(pluginId);
  if (!list) {
    list = [];
    pluginStyleElements.set(pluginId, list);
  }
  list.push(style);
}

function registerPluginCss(pluginId: string, css: string): void {
  if (!pluginId || !css) return;
  if (activeCssCapture && activeCssCapture.pluginId === pluginId) {
    activeCssCapture.chunks.push(css);
  }
  mountPluginCss(pluginId, css);
}

function clearPluginCss(pluginId: string): void {
  const list = pluginStyleElements.get(pluginId);
  if (list) {
    pluginStyleElements.delete(pluginId);
    for (const el of list) {
      el.remove();
    }
  }
  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    const escaped = pluginId.replace(/"/g, '\\"');
    for (const el of document.querySelectorAll(`style[data-kernel-plugin-css="${escaped}"]`)) {
      el.remove();
    }
  }
}

function ensurePluginCssRegistrar(): void {
  globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__ = registerPluginCss;
}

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
  private inFlight: Promise<void> | null = null;
  private pendingResync = false;
  private generation = 0;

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

    ensurePluginCssRegistrar();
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
      this.panels.removePlugin(entry.id);
      this.commands.removePlugin(entry.id);
      this.toolLabels.removePlugin(entry.id);
      clearPluginCss(entry.id);
    };

    try {
      ensurePluginCssRegistrar();
      clearPluginCss(entry.id);
      const cachedCss = pluginCssCache.get(entry.id);
      if (cachedCss && cachedCss.bundleUrl !== entry.bundleUrl) {
        pluginCssCache.delete(entry.id);
      }
      const capture = { pluginId: entry.id, chunks: [] as string[] };
      activeCssCapture = capture;
      let mod: ClientPluginModule;
      try {
        mod = await this.importer(entry.bundleUrl);
      } finally {
        if (activeCssCapture === capture) {
          activeCssCapture = null;
        }
      }
      if (capture.chunks.length > 0) {
        pluginCssCache.set(entry.id, { bundleUrl: entry.bundleUrl, chunks: capture.chunks });
      } else {
        const reusable = pluginCssCache.get(entry.id);
        if (reusable && reusable.bundleUrl === entry.bundleUrl) {
          for (const css of reusable.chunks) {
            mountPluginCss(entry.id, css);
          }
        }
      }
      if (gen !== this.generation) {
        clearPluginCss(entry.id);
        return;
      }

      const apply = resolvePluginApply(mod, entry.id);
      const stateKey = computeStateKey(entry);
      const ctx: ClientPluginContext = {
        pluginId: entry.id,
        slots: this.registry.forPlugin(entry.id, entry.scope),
        panels: this.panels.forPlugin(entry.id, entry.scope),
        commands: this.commands.forPlugin(entry.id, entry.scope),
        toolLabels: this.toolLabels.forPlugin(entry.id),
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
