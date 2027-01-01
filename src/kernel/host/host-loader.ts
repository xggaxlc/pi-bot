import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Context, type Fiber } from 'cordis';
import type {
  KernelPluginManifest,
  KernelPluginStatus,
} from '../../contracts/kernel-plugins.js';
import type { ExtensionConfigField } from '../../contracts/plugin-shared.js';
import type { KernelPluginsDb } from '../../db/kernel-plugins.js';
import { EXTENSION_ID_RE, normalizePlatformWidePluginState } from '../../domain/plugin-scope.js';
import { createLogger } from '../../log.js';
import type { KernelClientBundler } from './client-bundler.js';
import { onCordisFiberStatus, wrapCordisFiberDispose } from './cordis-compat.js';
import { isRegularDir } from '../creator/deps.js';
import {
  cleanupAttemptProvisions,
  createGuardedPluginContext,
  formatTimeoutSeconds,
  runDisposerSafely,
  withTimeout,
} from './lifecycle-guard.js';
import {
  errorText,
  extractPluginEntry,
  hasSymlinkInRelativePath,
  invokePluginComponent,
  isInsidePluginDir,
  resolveConfigDefaults,
  resolveContainedPluginEntry,
  type PluginModuleShape,
} from './loader-utils.js';
import { validateKernelPluginManifest } from '../manifest.js';
import { registerKernelPluginRoot } from './module-hooks.js';

const log = createLogger('kernel');
export const KERNEL_PLUGIN_FIBER_PREFIX = 'kernel-plugin:';

export interface PluginMountRun {
  cleaned: boolean;
  readonly disposers: Set<() => unknown>;
  readonly blockedOps: Set<string>;
}

export interface PluginLoadAttempt {
  readonly id: string;
  readonly seq: number;
  readonly record: LoadedKernelPlugin;
  mountBudgetMs: number;
  settleDeadlineMs?: number;
  cancelled: boolean;
  activeRun?: PluginMountRun;
  fiber?: Fiber;
  disposeFiber?: () => Promise<void>;
  unwatch?: () => void;
}

export interface LoadedKernelPlugin {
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
  attempt?: PluginLoadAttempt;
  /** True while we intentionally called `dispose()` for disable/reload/uninstall. */
  manualTeardown: boolean;
}

export interface KernelLoaderContext {
  readonly root: Context;
  readonly db: KernelPluginsDb;
  readonly clientBundler: KernelClientBundler;
  readonly records: Map<string, LoadedKernelPlugin>;
  readonly importedPluginIds: Set<string>;
  readonly importedPluginNodeModulesIds: Set<string>;
  readonly loadTimeoutMs: number;
  readonly disposeTimeoutMs: number;
  isStopping(): boolean;
  nextImportSeq(): number;
  nextAttemptSeq(): number;
  markUnsettledFiber(): void;
  hasUnsettledFiber(): boolean;
  setPluginBuiltin?(pluginId: string, builtin: boolean): void;
  cleanupPluginResources(pluginId: string): void;
  computeMissingServices(record: LoadedKernelPlugin): string[];
}

export function setErrorRecord(
  loader: KernelLoaderContext,
  id: string,
  dir: string,
  builtin: boolean,
  error: string,
  manifest?: KernelPluginManifest,
): void {
  loader.records.set(id, {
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

function isCurrentAttempt(loader: KernelLoaderContext, attempt: PluginLoadAttempt): boolean {
  return !attempt.cancelled && loader.records.get(attempt.id) === attempt.record && attempt.record.attempt === attempt;
}

function cleanupRunResources(loader: KernelLoaderContext, attempt: PluginLoadAttempt, run: PluginMountRun): void {
  if (run.cleaned) return;
  run.cleaned = true;
  const disposers = Array.from(run.disposers);
  run.disposers.clear();
  for (const dispose of disposers.reverse()) {
    runDisposerSafely(dispose, (error) => {
      log.warn(`kernel plugin '${attempt.id}' cleanup warning`, error);
    });
  }
  if (attempt.activeRun === run) {
    cleanupAttemptProvisions(loader.root, attempt.fiber);
  }
}

function cleanupAttemptResources(loader: KernelLoaderContext, attempt: PluginLoadAttempt): void {
  if (attempt.activeRun) {
    cleanupRunResources(loader, attempt, attempt.activeRun);
  }
  cleanupAttemptProvisions(loader.root, attempt.fiber);
}

function failAttemptWithTimeout(
  loader: KernelLoaderContext,
  attempt: PluginLoadAttempt,
  phase: 'import' | 'mount',
): void {
  attempt.cancelled = true;
  loader.markUnsettledFiber();
  attempt.unwatch?.();
  const secs = formatTimeoutSeconds(loader.loadTimeoutMs);
  const message = phase === 'import'
    ? `插件导入超时（超过 ${secs} 秒）`
    : `插件导入与挂载超时（超过 ${secs} 秒）`;
  if (loader.records.get(attempt.id) === attempt.record && attempt.record.attempt === attempt) {
    attempt.record.status = 'error';
    attempt.record.error = message;
    attempt.record.missingServices = [];
    attempt.record.fiber = undefined;
  }
  cleanupAttemptResources(loader, attempt);
  if (attempt.disposeFiber) {
    void attempt.disposeFiber().catch((error) => {
      log.warn(`kernel plugin '${attempt.id}' timed-out fiber dispose warning`, error);
    });
  }
  log.error(`kernel plugin '${attempt.id}' timed out: ${message}`);
}

/** Read and validate `platformWide` from a plugin directory's `plugin.json` without trusting stale in-memory records. */
export function readPluginManifestPlatformWide(pluginDir: string, expectedId: string): boolean {
  if (hasSymlinkInRelativePath(pluginDir, 'plugin.json')) return false;
  const manifestFile = path.join(pluginDir, 'plugin.json');
  try {
    const realDir = fs.realpathSync(pluginDir);
    const realManifest = fs.realpathSync(manifestFile);
    if (!isInsidePluginDir(realDir, realManifest) || !fs.statSync(realManifest).isFile()) return false;
    const validated = validateKernelPluginManifest(JSON.parse(fs.readFileSync(realManifest, 'utf8')));
    return validated.ok && validated.manifest.id === expectedId && validated.manifest.platformWide === true;
  } catch {
    return false;
  }
}

export async function loadPluginFromDir(
  loader: KernelLoaderContext,
  pluginDir: string,
  dirName: string,
  builtin: boolean,
): Promise<void> {
  if (!EXTENSION_ID_RE.test(dirName)) {
    setErrorRecord(loader, dirName, pluginDir, builtin, `插件目录名 '${dirName}' 不符合 id 规范`);
    return;
  }

  const manifestFile = path.join(pluginDir, 'plugin.json');
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch (error) {
    setErrorRecord(loader, dirName, pluginDir, builtin, `plugin.json parse error: ${errorText(error)}`);
    return;
  }

  const validated = validateKernelPluginManifest(parsedRaw);
  if (!validated.ok) {
    setErrorRecord(loader, dirName, pluginDir, builtin, validated.errors.join('; '));
    return;
  }

  const manifest = validated.manifest;
  if (manifest.id !== dirName) {
    setErrorRecord(loader, dirName, pluginDir, builtin, `plugin.json id ('${manifest.id}') 必须与目录名 ('${dirName}') 一致`, manifest);
    return;
  }

  // Strict realpath containment check for entry file (reject symlinks escaping plugin dir).
  let realDir: string;
  let realEntry: string;
  try {
    ({ realDir, realEntry } = resolveContainedPluginEntry(pluginDir, manifest.entry));
  } catch (error) {
    setErrorRecord(loader, manifest.id, pluginDir, builtin, errorText(error), manifest);
    return;
  }

  // Newly discovered non-builtin plugins stay disabled until explicitly enabled; built-ins respect manifest.defaultEnabled (default true).
  const defaultEnabled = builtin && manifest.defaultEnabled !== false;
  let reg = loader.db.getRegistry(manifest.id) ?? loader.db.upsertRegistry({ pluginId: manifest.id, enabled: defaultEnabled });
  if (manifest.platformWide) {
    const normalized = normalizePlatformWidePluginState(reg.enabled, reg.scope);
    if (normalized.changed) {
      log.info(
        `kernel plugin '${manifest.id}' platformWide scope normalized from '${reg.scope.scope}' to 'global' (enabled=${normalized.enabled})`,
      );
      reg = loader.db.upsertRegistry({
        pluginId: manifest.id,
        enabled: normalized.enabled,
        scope: normalized.scope,
        config: reg.config,
      });
    }
  }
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
  loader.records.set(manifest.id, record);

  if (!reg.enabled) return;

  loader.setPluginBuiltin?.(manifest.id, builtin);

  const attempt: PluginLoadAttempt = {
    id: manifest.id,
    seq: loader.nextAttemptSeq(),
    record,
    mountBudgetMs: loader.loadTimeoutMs,
    cancelled: false,
  };
  record.attempt = attempt;

  let mod: PluginModuleShape;
  const importStartedAt = performance.now();
  try {
    registerKernelPluginRoot(realDir);
    loader.importedPluginIds.add(manifest.id);
    if (isRegularDir(path.join(realDir, 'node_modules'))) {
      loader.importedPluginNodeModulesIds.add(manifest.id);
    }
    const url = `${pathToFileURL(realEntry).href}?v=${loader.nextImportSeq()}`;
    const outcome = await withTimeout(import(url) as Promise<PluginModuleShape>, loader.loadTimeoutMs);
    if (outcome.timedOut) {
      failAttemptWithTimeout(loader, attempt, 'import');
      return;
    }
    mod = outcome.value;
  } catch (error) {
    attempt.cancelled = true;
    record.status = 'error';
    record.error = `Failed to import ${manifest.entry}: ${errorText(error)}`;
    log.error(`kernel plugin '${manifest.id}' import failed: ${record.error}`);
    return;
  }
  attempt.mountBudgetMs = Math.max(0, loader.loadTimeoutMs - (performance.now() - importStartedAt));

  let extracted: ReturnType<typeof extractPluginEntry>;
  try {
    extracted = extractPluginEntry(mod);
  } catch (error) {
    attempt.cancelled = true;
    record.status = 'error';
    record.error = errorText(error);
    log.error(`kernel plugin '${manifest.id}' invalid entry: ${record.error}`);
    return;
  }

  const mergedInject = [...new Set([...(manifest.inject ?? []), ...extracted.inject])];
  record.inject = mergedInject;
  const resolvedConfig = resolveConfigDefaults(manifest.configSchema as ExtensionConfigField[] | undefined, reg.config);

  const wrapperComponent = {
    name: `${KERNEL_PLUGIN_FIBER_PREFIX}${manifest.id}`,
    inject: mergedInject,
    apply: async (pluginCtx: Context, cfg: Record<string, unknown>) => {
      // Fresh mount run per apply() invocation so a healthy consumer re-activated after an
      // upstream provider reload gets a new active fencing scope on the same Cordis fiber.
      const run: PluginMountRun = {
        cleaned: false,
        disposers: new Set(),
        blockedOps: new Set(),
      };
      attempt.activeRun = run;
      const trackDisposer = (disposer: () => unknown) => {
        run.disposers.add(disposer);
        return () => {
          run.disposers.delete(disposer);
          disposer();
        };
      };

      pluginCtx.effect(() => () => {
        cleanupRunResources(loader, attempt, run);
        if (isCurrentAttempt(loader, attempt) && !record.manualTeardown && !loader.isStopping()) {
          record.status = 'pending';
          record.missingServices = loader.computeMissingServices(record);
        }
      }, `kernel-cleanup:${manifest.id}`);

      if (!isCurrentAttempt(loader, attempt) || attempt.activeRun !== run) return;
      record.error = undefined;
      record.missingServices = [];

      const guardedCtx = createGuardedPluginContext({
        pluginId: manifest.id,
        pluginCtx,
        isActive: () => isCurrentAttempt(loader, attempt) && attempt.activeRun === run && !run.cleaned,
        trackDisposer,
        onBlocked: (op) => {
          if (!run.blockedOps.has(op)) {
            run.blockedOps.add(op);
            log.warn(`kernel plugin '${manifest.id}' ignored late ${op} from stale attempt #${attempt.seq}`);
          }
        },
      });

      let awaited: unknown;
      try {
        awaited = await invokePluginComponent(extracted.component, guardedCtx, cfg);
      } catch (error) {
        if (!isCurrentAttempt(loader, attempt) || attempt.activeRun !== run) {
          log.warn(`kernel plugin '${manifest.id}' stale attempt #${attempt.seq} rejected after cancellation: ${errorText(error)}`);
          return;
        }
        throw error;
      }

      if (!isCurrentAttempt(loader, attempt) || attempt.activeRun !== run) {
        if (typeof awaited === 'function') {
          runDisposerSafely(awaited as () => unknown, (error) => {
            log.warn(`kernel plugin '${manifest.id}' late disposer warning`, error);
          });
        }
        return;
      }
      if (typeof awaited === 'function') {
        pluginCtx.effect(() => awaited as () => unknown, `kernel-plugin-dispose:${manifest.id}`);
      }
      record.status = 'active';
      record.error = undefined;
      record.missingServices = [];
    },
  };

  try {
    const fiber = loader.root.use(wrapperComponent, resolvedConfig);
    record.fiber = fiber;
    attempt.fiber = fiber;
    let unwatched = false;
    const rawUnwatch = onCordisFiberStatus(loader.root, (changedFiber) => {
      if (changedFiber !== fiber || !isCurrentAttempt(loader, attempt)) return;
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
        cleanupAttemptResources(loader, attempt);
        log.error(`kernel plugin '${manifest.id}' failed: ${record.error}`);
      }
    });
    const unwatch = () => {
      if (unwatched) return;
      unwatched = true;
      rawUnwatch();
    };
    attempt.unwatch = unwatch;
    const disposeFiber = wrapCordisFiberDispose(fiber, (previousDispose) => async () => {
      unwatch();
      await previousDispose();
    });
    attempt.disposeFiber = disposeFiber;
  } catch (error) {
    attempt.cancelled = true;
    record.status = 'error';
    record.error = errorText(error);
    cleanupAttemptResources(loader, attempt);
    log.error(`kernel plugin '${manifest.id}' mount failed: ${record.error}`);
  }
}

export async function settleAllPluginFibers(loader: KernelLoaderContext): Promise<void> {
  // Loop because activating one provider fiber wakes dependent PENDING fibers into LOADING.
  for (let pass = 0; pass < 16; pass += 1) {
    const settling: Array<Promise<void>> = [];
    for (const record of loader.records.values()) {
      const attempt = record.attempt;
      const fiber = record.fiber;
      if (!attempt || !fiber || !isCurrentAttempt(loader, attempt)) continue;
      const snap = fiber.snapshot;
      if (snap.state === 'LOADING' || snap.state === 'VALIDATING' || snap.state === 'UPDATING' || snap.state === 'UNLOADING') {
        attempt.settleDeadlineMs ??= performance.now() + attempt.mountBudgetMs;
        const remainingMs = Math.max(0, attempt.settleDeadlineMs - performance.now());
        settling.push(
          withTimeout(fiber.settle(), remainingMs).then(
            (outcome) => {
              if (outcome.timedOut && isCurrentAttempt(loader, attempt)) {
                failAttemptWithTimeout(loader, attempt, 'mount');
              }
            },
            (error) => {
              if (!isCurrentAttempt(loader, attempt)) return;
              attempt.cancelled = true;
              record.status = 'error';
              record.error = errorText(error);
              record.missingServices = [];
              cleanupAttemptResources(loader, attempt);
            },
          ),
        );
      }
    }
    if (settling.length === 0) break;
    await Promise.all(settling);
  }

  for (const record of loader.records.values()) {
    const attempt = record.attempt;
    const fiber = record.fiber;
    if (!attempt || !fiber || !isCurrentAttempt(loader, attempt)) continue;
    attempt.settleDeadlineMs = undefined;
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
      cleanupAttemptResources(loader, attempt);
    }
  }
}

export async function disposePluginRecord(
  loader: KernelLoaderContext,
  record: LoadedKernelPlugin,
  manual: boolean,
  deadlineMs?: number,
): Promise<void> {
  record.manualTeardown = manual;
  const attempt = record.attempt;
  const fiber = record.fiber;
  record.fiber = undefined;
  record.attempt = undefined;
  if (attempt) {
    attempt.cancelled = true;
    attempt.unwatch?.();
  }
  if (fiber) {
    const remainingMs = deadlineMs === undefined ? loader.disposeTimeoutMs : Math.max(0, deadlineMs - performance.now());
    try {
      const outcome = await withTimeout(fiber.dispose(), remainingMs);
      if (outcome.timedOut) {
        loader.markUnsettledFiber();
        log.warn(`kernel plugin '${record.id}' 卸载超时（超过 ${formatTimeoutSeconds(loader.disposeTimeoutMs)} 秒），已跳过等待并释放锁`);
      }
    } catch (error) {
      log.warn(`kernel plugin '${record.id}' dispose warning`, error);
    }
  }
  if (attempt) cleanupAttemptResources(loader, attempt);
  if (!loader.records.has(record.id) || loader.records.get(record.id) === record) {
    loader.cleanupPluginResources(record.id);
  }
  loader.clientBundler.invalidate(record.id);
  record.manualTeardown = false;
}

export async function disposeRootFiberBounded(
  loader: KernelLoaderContext,
  deadlineMs: number,
): Promise<void> {
  if (loader.hasUnsettledFiber()) {
    void loader.root.fiber.dispose().catch((error) => {
      log.warn('kernel root fiber dispose warning', error);
    });
    return;
  }
  const remainingMs = Math.max(0, deadlineMs - performance.now());
  try {
    const outcome = await withTimeout(loader.root.fiber.dispose(), remainingMs);
    if (outcome.timedOut) {
      loader.markUnsettledFiber();
      log.warn(`kernel root fiber 停止超时（超过 ${formatTimeoutSeconds(loader.disposeTimeoutMs)} 秒），已跳过等待`);
    }
  } catch (error) {
    log.warn('kernel root fiber dispose warning', error);
  }
}
