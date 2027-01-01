import fs from 'node:fs';
import path from 'node:path';
import type {
  KernelCreatorApplyResult,
  KernelPluginBackupInfo,
  KernelPluginValidationReport,
} from '../../contracts/kernel-plugins.js';
import type { ExtensionScope } from '../../contracts/plugin-shared.js';
import type { KernelPluginRegistryRow } from '../../db/kernel-plugins.js';
import { defaultExtensionScope, normalizeExtensionScope, normalizePlatformWidePluginState } from '../../domain/plugin-scope.js';
import { createLogger } from '../../log.js';
import { arePluginDepsMatching, isRegularDir } from './deps.js';
import type { PluginKernel } from '../host/host.js';
import {
  assertConfigSizeLimit,
  copyPluginDirectoryTree,
  errorText,
  isInsidePluginDir,
  sanitizeConfigObject,
  swapDirectoryAtomic,
} from '../host/loader-utils.js';

export interface PresetPluginStatePatch {
  enabled?: boolean;
  scope?: ExtensionScope;
  config?: Record<string, unknown>;
}

const log = createLogger('kernel-creator');

/** Host/db surface needed to undo an applyDraft that failed after swapping live code. */
export interface ApplyDraftStateHost {
  db: {
    getRegistry(pluginId: string): KernelPluginRegistryRow | undefined;
    deleteRegistry(pluginId: string): void;
    restoreRegistry(prev: KernelPluginRegistryRow): void;
  };
  reloadPluginUnlocked(id: string): Promise<unknown>;
  discardPluginRecordUnlocked(id: string): Promise<void>;
}

/** Snapshot registry row so later writes/restores never alias the db write-through cache object. */
export function cloneRegistryRow(row: KernelPluginRegistryRow | undefined): KernelPluginRegistryRow | undefined {
  return row ? structuredClone(row) : undefined;
}

/**
 * Internal signal thrown from `swapPluginDirectorySafely`'s `afterSwap` callback when the restored
 * backup loaded with `status: 'error'` and a previous live directory existed. Letting it propagate
 * through the swap failure boundary makes swapPluginDirectorySafely restore the previous live code
 * (and `.nm-hold-*` node_modules) before the rollback catch reports it.
 */
export class RollbackRestoreSignal extends Error {
  constructor(readonly backupError: string) {
    super(`backup failed to load after rollback: ${backupError}`);
    this.name = 'RollbackRestoreSignal';
  }
}

/**
 * Restore registry + host in-memory state after applyDraft failed inside the swap boundary.
 * swapPluginDirectorySafely has already restored the previous live directory (and its
 * node_modules) at this point. Never throws: callers rethrow the original error.
 */
export async function restoreApplyDraftStateAfterFailure(
  host: ApplyDraftStateHost,
  id: string,
  prevRegistry: KernelPluginRegistryRow | undefined,
  presetApplied: boolean,
): Promise<void> {
  if (!presetApplied) {
    // presetPluginStateUnlocked writes only at its final upsert; when it throws it wrote
    // nothing, so keep any existing registry row (including concurrent updates). Only a
    // first install may drop a row it raced to create — registry row only, never
    // deletePluginData (which would also wipe kernel_plugin_bot_config).
    if (!prevRegistry && host.db.getRegistry(id)) {
      try {
        host.db.deleteRegistry(id);
      } catch (cleanupErr) {
        log.warn(`Failed to clean first-install registry row after applyDraft failure for ${id}`, cleanupErr);
      }
    }
    return;
  }
  try {
    if (prevRegistry) {
      host.db.restoreRegistry(prevRegistry);
    } else {
      host.db.deleteRegistry(id);
    }
  } catch (restoreErr) {
    log.warn(`Failed to restore registry state after applyDraft failure for ${id}`, restoreErr);
  }
  try {
    if (prevRegistry) {
      // Reload the restored previous live directory so the host record/fiber reflect the
      // restored registry (enabled/scope/config) instead of the failed draft.
      await host.reloadPluginUnlocked(id);
    } else {
      // First install: the live directory is gone again; drop any stale in-memory record
      // without touching DB data (bot config / user data stay intact).
      await host.discardPluginRecordUnlocked(id);
    }
  } catch (resyncErr) {
    log.warn(`Failed to resync kernel plugin memory state after applyDraft failure for ${id}`, resyncErr);
  }
}

/** Shared merge + size validation for presetPluginState so applyDraft can pre-check before touching disk. */
export function computePresetPluginState(
  id: string,
  current: { enabled: boolean; scope?: ExtensionScope; config: Record<string, unknown> } | undefined,
  patch: PresetPluginStatePatch,
  options?: { platformWide?: boolean },
): { enabled: boolean; scope: ExtensionScope | undefined; config: Record<string, unknown> } | undefined {
  const hasPatch = patch.enabled !== undefined || patch.scope !== undefined || patch.config !== undefined;
  const platformWide = options?.platformWide === true;
  if (current && !hasPatch) {
    if (!platformWide) return undefined;
    const normalized = normalizePlatformWidePluginState(
      current.enabled,
      current.scope ?? defaultExtensionScope(),
    );
    if (!normalized.changed) return undefined;
    return { enabled: normalized.enabled, scope: normalized.scope, config: current.config };
  }
  const rawNextScope = patch.scope ? normalizeExtensionScope(patch.scope) : current?.scope;
  let enabled = patch.enabled ?? current?.enabled ?? true;
  let scope = rawNextScope;
  if (platformWide) {
    const normalized = normalizePlatformWidePluginState(
      current?.enabled ?? true,
      rawNextScope ?? defaultExtensionScope(),
      patch.enabled,
    );
    enabled = normalized.enabled;
    scope = normalized.scope;
  }
  const config = patch.config
    ? { ...sanitizeConfigObject(current?.config ?? {}), ...sanitizeConfigObject(patch.config) }
    : (current?.config ?? {});
  assertConfigSizeLimit(config, `Kernel plugin '${id}' config`);
  return { enabled, scope, config };
}

/** List backup directories for one plugin, newest stamp first (directories only, ignoring dot dirs). */
export function listPluginBackups(backupsDir: string, id: string): KernelPluginBackupInfo[] {
  const dir = path.join(backupsDir, id);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const items: KernelPluginBackupInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    let version: string | undefined;
    let name: string | undefined;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, entry.name, 'plugin.json'), 'utf8')) as {
        version?: unknown;
        name?: unknown;
      };
      if (typeof raw.version === 'string') version = raw.version;
      if (typeof raw.name === 'string') name = raw.name;
    } catch {
      // ignore unreadable manifest
    }
    items.push({ id, stamp: entry.name, version, name });
  }
  return items.sort((a, b) => b.stamp.localeCompare(a.stamp));
}

export function prunePluginBackups(
  backupsDir: string,
  id: string,
  backups: readonly { stamp: string }[],
  maxBackups: number,
): void {
  const extBackupsRoot = path.join(backupsDir, id);
  for (const stale of backups.slice(maxBackups)) {
    try {
      fs.rmSync(path.join(extBackupsRoot, stale.stamp), { recursive: true, force: true });
    } catch (error) {
      log.warn(`Failed to prune stale kernel plugin backup ${id}/${stale.stamp}`, error);
    }
  }
}

export function discardPluginBackupIfOverCap(
  backupsDir: string,
  id: string,
  backupId: string,
  backupCount: number,
  maxBackups: number,
): void {
  if (!backupId || backupId.includes('/') || backupId.includes('\\') || backupId === '.' || backupId === '..') {
    return;
  }
  if (backupCount <= maxBackups) return;
  const extBackupsRoot = path.join(backupsDir, id);
  const dest = path.join(extBackupsRoot, backupId);
  if (!isInsidePluginDir(extBackupsRoot, dest)) return;
  try {
    fs.rmSync(dest, { recursive: true, force: true });
  } catch (error) {
    log.warn(`Failed to discard transient kernel plugin backup ${id}/${backupId}`, error);
  }
}

/** Restore a previously backed-up live directory into pluginsDir/id without pruning backups. */
export function restoreLiveDirectoryFromBackup(
  backupsDir: string,
  pluginsDir: string,
  id: string,
  backupId: string | undefined,
): void {
  const liveDir = path.join(pluginsDir, id);
  const savedDir = backupId ? path.join(backupsDir, id, backupId) : undefined;
  if (!savedDir || !fs.existsSync(savedDir)) {
    fs.rmSync(liveDir, { recursive: true, force: true });
    return;
  }
  const staging = fs.mkdtempSync(path.join(pluginsDir, `.restore-${id}-`));
  try {
    copyPluginDirectoryTree(savedDir, staging);
    swapDirectoryAtomic(staging, liveDir);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Atomically swaps a staged plugin directory into `liveDir` (calling optional `afterSwap` inside
 * the failure boundary) while guaranteeing the original `node_modules` survives any failure:
 * - backs up live and swaps AFTER moving original node_modules into a separate hold dir
 *   (never inside stagingDir, so `swapDirectoryAtomic` never sees or deletes it);
 * - on failure before or after swap, restores original code (from backup if swapped) and puts
 *   the exact original node_modules back into liveDir;
 * - on backup/swap/state-write failure, cleans all staging/hold temp directories;
 * - if restoration itself fails, never deletes the remaining copy of original node_modules and
 *   reports its location in the thrown error.
 */
export async function swapPluginDirectorySafely(options: {
  id: string;
  pluginsDir: string;
  backupsDir: string;
  liveDir: string;
  stagingDir: string;
  backupLiveDirectory: (liveDir: string) => string | undefined;
  onBackupRestoreSucceeded?: (backupId: string) => void;
  afterSwap?: () => Promise<void>;
}): Promise<string | undefined> {
  const { id, pluginsDir, backupsDir, liveDir, stagingDir } = options;
  const holdDir = fs.mkdtempSync(path.join(pluginsDir, `.nm-hold-${id}-`));
  const holdNm = path.join(holdDir, 'node_modules');
  const liveNm = path.join(liveDir, 'node_modules');
  const stagedNm = path.join(stagingDir, 'node_modules');
  // Carry node_modules across only when declared dependencies match.
  const carryMatch = arePluginDepsMatching(liveDir, stagingDir);
  // Move (not copy) live node_modules into holdDir so there is always exactly one copy.
  try {
    if (isRegularDir(liveNm)) {
      fs.renameSync(liveNm, holdNm);
    }
  } catch (error) {
    fs.rmSync(holdDir, { recursive: true, force: true });
    throw error;
  }

  let backupId: string | undefined;
  let swapped = false;
  try {
    if (carryMatch && isRegularDir(holdNm) && !fs.existsSync(stagedNm)) {
      fs.renameSync(holdNm, stagedNm);
    }
    backupId = options.backupLiveDirectory(liveDir);
    swapDirectoryAtomic(stagingDir, liveDir);
    swapped = true;
    await options.afterSwap?.();
  } catch (error) {
    let restoreFailed: unknown;
    try {
      // Rescue node_modules from liveDir or stagingDir into holdNm before backup restore,
      // regardless of which directory currently holds it (location may have changed above).
      if (!isRegularDir(holdNm)) {
        if (swapped && isRegularDir(liveNm)) {
          fs.renameSync(liveNm, holdNm);
        } else if (!swapped && isRegularDir(stagedNm)) {
          fs.renameSync(stagedNm, holdNm);
        }
      }

      if (swapped) {
        restoreLiveDirectoryFromBackup(backupsDir, pluginsDir, id, backupId);
      }

      // Restore original node_modules back into liveDir/node_modules.
      if (!fs.existsSync(liveNm)) {
        const origNm = isRegularDir(holdNm) ? holdNm : (isRegularDir(stagedNm) ? stagedNm : undefined);
        if (origNm && isRegularDir(liveDir)) {
          fs.renameSync(origNm, liveNm);
        }
      }
    } catch (restoreError) {
      restoreFailed = restoreError;
    }

    const orphanedNmInHold = isRegularDir(holdNm);
    const orphanedNmInStaging = !swapped && isRegularDir(stagedNm);
    const preservedAt = orphanedNmInHold ? holdNm : (orphanedNmInStaging ? stagedNm : undefined);

    if (!restoreFailed) {
      if (backupId) {
        try {
          options.onBackupRestoreSucceeded?.(backupId);
        } catch (cleanupErr) {
          log.warn(`Failed to clean backup ${id}/${backupId} after swap rollback`, cleanupErr);
        }
      }
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.rmSync(holdDir, { recursive: true, force: true });
      throw error;
    }

    if (!preservedAt) {
      // No node_modules exist to preserve (plugin had none or it was already restored).
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.rmSync(holdDir, { recursive: true, force: true });
      throw new Error(`${errorText(error)} (state restoration failed: ${errorText(restoreFailed)})`);
    }

    // Recovery failed and a last copy of node_modules still exists: keep that directory untouched.
    if (!orphanedNmInHold) fs.rmSync(holdDir, { recursive: true, force: true });
    if (!orphanedNmInStaging) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } else {
      // Remove staged code but never delete staged node_modules.
      for (const entry of fs.readdirSync(stagingDir)) {
        if (entry === 'node_modules') continue;
        fs.rmSync(path.join(stagingDir, entry), { recursive: true, force: true });
      }
    }
    throw new Error(
      `${errorText(error)} (state restoration failed: ${errorText(restoreFailed)}; previous node_modules preserved at ${preservedAt})`,
    );
  }

  fs.rmSync(holdDir, { recursive: true, force: true });
  return backupId;
}

/**
 * Shared atomic apply core used by both `applyDraft` and one-click GitHub updates (the latter
 * passes an isolated staging directory so user drafts and sidecars are never touched).
 * Caller must already hold `withPluginLock(id)`.
 */
export async function applyPluginDirectoryUnlocked(input: {
  kernel: PluginKernel;
  id: string;
  sourceDir: string;
  pluginsDir: string;
  backupsDir: string;
  report: KernelPluginValidationReport;
  presetPatch: PresetPluginStatePatch;
  copyOptions: Parameters<typeof copyPluginDirectoryTree>[2];
  backupLiveDirectory: (target: string) => string | undefined;
  verifyClientBundle: (id: string, liveDir: string, report: KernelPluginValidationReport) => Promise<string | undefined>;
  onSuccess: () => void;
}): Promise<KernelCreatorApplyResult> {
  const { kernel, id, sourceDir, pluginsDir, backupsDir, report, presetPatch, copyOptions } = input;
  const platformWide = report.manifest?.platformWide === true;
  const prevRegistry = cloneRegistryRow(kernel.db.getRegistry(id));
  // Pre-check merged state/config size against the staged manifest before touching disk.
  computePresetPluginState(id, prevRegistry, presetPatch, { platformWide });

  fs.mkdirSync(pluginsDir, { recursive: true });
  const liveDir = path.join(pluginsDir, id);
  const stagingDir = fs.mkdtempSync(path.join(pluginsDir, `.staging-${id}-`));
  let backupId: string | undefined;
  let presetApplied = false;
  let reloadedPlugin: KernelCreatorApplyResult['plugin'];
  try {
    copyPluginDirectoryTree(sourceDir, stagingDir, copyOptions);
    backupId = await swapPluginDirectorySafely({
      id,
      pluginsDir,
      backupsDir,
      liveDir,
      stagingDir,
      backupLiveDirectory: input.backupLiveDirectory,
      afterSwap: async () => {
        // Runs while holding the per-plugin lock so first-time installs default to enabled
        // while overwrites without explicit patch keep their existing registry state.
        await kernel.presetPluginStateUnlocked(id, presetPatch, { platformWide });
        presetApplied = true;
        // Reload inside the swap failure boundary: if it throws, swapPluginDirectorySafely
        // restores the previous live directory (and its node_modules) before rethrowing.
        reloadedPlugin = await kernel.reloadPluginUnlocked(id);
      },
    });
  } catch (error) {
    // Do NOT rmSync(stagingDir) here: swapPluginDirectorySafely cleans staging when safe and
    // intentionally preserves it (with node_modules) when the last dependency copy is inside.
    await restoreApplyDraftStateAfterFailure(kernel, id, prevRegistry, presetApplied);
    throw error;
  }

  const safeMode = kernel.isSafeMode();
  const plugin = reloadedPlugin;
  const reloaded = !safeMode && Boolean(plugin);
  const failed = plugin?.status === 'error';
  const bundleError = !failed
    ? await input.verifyClientBundle(id, kernel.getPluginLocation(id)?.dir ?? liveDir, report)
    : undefined;
  if (bundleError) {
    return {
      ok: false, id, code: 'client_bundle_failed', reloaded, ...(safeMode ? { safeMode: true } : {}),
      ...(backupId ? { backupId } : {}), ...(plugin ? { plugin } : {}),
      errors: [bundleError], ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
    };
  }
  if (!failed) input.onSuccess();
  return {
    ok: !failed, id, reloaded, ...(safeMode ? { safeMode: true } : {}),
    ...(backupId ? { backupId } : {}), ...(plugin ? { plugin } : {}),
    ...(failed && plugin?.error ? { errors: [plugin.error] } : {}),
    ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
  };
}
