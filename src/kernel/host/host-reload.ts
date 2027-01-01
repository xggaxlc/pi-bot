import { createLogger } from '../../log.js';
import type { KernelClientBundler } from './client-bundler.js';
import {
  disposePluginRecord,
  loadPluginFromDir,
  settleAllPluginFibers,
  type KernelLoaderContext,
  type LoadedKernelPlugin,
} from './host-loader.js';
import { discoverPluginEntries, resolveDiscoveredPluginEntry } from './host-views.js';
import { installKernelModuleHooks, unregisterKernelPluginRoot } from './module-hooks.js';
import { withPluginLock } from './plugin-locks.js';

const log = createLogger('kernel');

export interface HostReloadDeps {
  pluginsDir: string;
  builtinPluginsDir?: string;
  clientBundler: KernelClientBundler;
  records: Map<string, LoadedKernelPlugin>;
  loaderCtx: KernelLoaderContext;
  disposeTimeoutMs: number;
  isSafeMode: () => boolean;
  isStopping: () => boolean;
  isStarted: () => boolean;
  withLock: <T>(fn: () => Promise<T>) => Promise<T>;
  onGlobalChange?: () => void;
}

/**
 * Full reload: snapshot the discovered plugin ids and reload each id under its own per-plugin
 * lock (lock order: per-plugin -> opChain). A failing plugin never aborts the remaining plugins.
 */
export async function reloadAllKernelPlugins(deps: HostReloadDeps): Promise<void> {
  if (deps.isSafeMode() || deps.isStopping()) return;
  installKernelModuleHooks();
  deps.clientBundler.clear();

  const discovered = discoverPluginEntries(deps.pluginsDir, deps.builtinPluginsDir);
  const existingIds = [...deps.records.keys()].sort((a, b) => a.localeCompare(b));

  // 1. Plugins whose directory disappeared: dispose + unregister + drop the in-memory record.
  for (const id of existingIds) {
    if (discovered.has(id)) continue;
    await withPluginLock(id, () =>
      deps.withLock(async () => {
        if (deps.isStopping()) return;
        if (resolveDiscoveredPluginEntry(deps.pluginsDir, deps.builtinPluginsDir, id)) return;
        const record = deps.records.get(id);
        if (!record) return;
        try {
          await disposePluginRecord(deps.loaderCtx, record, true, performance.now() + deps.disposeTimeoutMs);
        } catch (error) {
          log.warn(`kernel plugin '${id}' dispose error during full reload`, error);
        }
        if (record.realDir) unregisterKernelPluginRoot(record.realDir);
        deps.records.delete(id);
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
        deps.withLock(async () => {
          if (deps.isStopping()) return;
          const current = resolveDiscoveredPluginEntry(deps.pluginsDir, deps.builtinPluginsDir, id);
          const existing = deps.records.get(id);
          if (!current) {
            if (existing) {
              try {
                await disposePluginRecord(
                  deps.loaderCtx,
                  existing,
                  true,
                  performance.now() + deps.disposeTimeoutMs,
                );
              } catch (error) {
                log.warn(`kernel plugin '${id}' dispose error during full reload`, error);
              }
              if (existing.realDir) unregisterKernelPluginRoot(existing.realDir);
              deps.records.delete(id);
            }
            return;
          }
          if (existing) {
            try {
              await disposePluginRecord(
                deps.loaderCtx,
                existing,
                true,
                performance.now() + deps.disposeTimeoutMs,
              );
            } catch (error) {
              log.warn(`kernel plugin '${id}' dispose error before full reload`, error);
            }
          }
          await loadPluginFromDir(deps.loaderCtx, current.dir, id, current.builtin);
          await settleAllPluginFibers(deps.loaderCtx);
        }),
      );
    } catch (error) {
      log.warn(`kernel plugin '${id}' failed during full reload`, error);
    }
  }

  await deps.withLock(async () => {
    if (deps.isStopping()) return;
    await settleAllPluginFibers(deps.loaderCtx);
    if (deps.isStarted() && !deps.isStopping()) deps.onGlobalChange?.();
  });
}
