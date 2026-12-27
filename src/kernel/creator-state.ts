import fs from 'node:fs';
import path from 'node:path';
import type { ExtensionScope } from '../contracts/plugin-shared.js';
import type { KernelPluginRegistryRow } from '../db/kernel-plugins.js';
import { normalizeExtensionScope } from '../domain/plugin-scope.js';
import { createLogger } from '../log.js';
import { arePluginDepsMatching, isRegularDir } from './deps.js';
import {
  assertConfigSizeLimit,
  copyPluginDirectoryTree,
  errorText,
  sanitizeConfigObject,
  swapDirectoryAtomic,
} from './loader-utils.js';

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
): { enabled: boolean; scope: ExtensionScope | undefined; config: Record<string, unknown> } | undefined {
  const hasPatch = patch.enabled !== undefined || patch.scope !== undefined || patch.config !== undefined;
  if (current && !hasPatch) return undefined;
  const enabled = patch.enabled ?? current?.enabled ?? true;
  const scope = patch.scope ? normalizeExtensionScope(patch.scope) : current?.scope;
  const config = patch.config
    ? { ...sanitizeConfigObject(current?.config ?? {}), ...sanitizeConfigObject(patch.config) }
    : (current?.config ?? {});
  assertConfigSizeLimit(config, `Kernel plugin '${id}' config`);
  return { enabled, scope, config };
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
 * Restore `liveDir` to the code stored in backup `backupId` while keeping the live
 * `node_modules` directory intact: backups exclude node_modules, so it is moved aside into a
 * private `.nm-hold-*` dir and put back after the swap. Never deletes the only remaining copy
 * of node_modules; on failure the hold dir is kept and its path reported in the error.
 */
export function restoreLiveDirectoryKeepingNodeModules(
  backupsDir: string,
  pluginsDir: string,
  id: string,
  backupId: string | undefined,
): void {
  const liveDir = path.join(pluginsDir, id);
  const liveNm = path.join(liveDir, 'node_modules');
  let holdDir: string | undefined;
  let holdNm: string | undefined;
  if (isRegularDir(liveNm)) {
    holdDir = fs.mkdtempSync(path.join(pluginsDir, `.nm-hold-${id}-`));
    holdNm = path.join(holdDir, 'node_modules');
    fs.renameSync(liveNm, holdNm);
  }
  try {
    restoreLiveDirectoryFromBackup(backupsDir, pluginsDir, id, backupId);
  } catch (error) {
    let restoredNm = false;
    if (holdNm && isRegularDir(holdNm) && isRegularDir(liveDir) && !fs.existsSync(liveNm)) {
      try {
        fs.renameSync(holdNm, liveNm);
        restoredNm = true;
      } catch {
        restoredNm = false;
      }
    }
    if (holdDir && restoredNm) {
      fs.rmSync(holdDir, { recursive: true, force: true });
      throw error;
    }
    if (holdDir && holdNm) {
      throw new Error(`${errorText(error)} (previous node_modules preserved at ${holdNm})`);
    }
    throw error;
  }
  if (holdNm && isRegularDir(holdNm)) {
    if (isRegularDir(liveDir) && !fs.existsSync(liveNm)) {
      fs.renameSync(holdNm, liveNm);
    } else {
      // Never delete the last copy of node_modules: keep the hold dir when liveDir is gone.
      throw new Error(`Previous node_modules preserved at ${holdNm}`);
    }
  }
  if (holdDir) fs.rmSync(holdDir, { recursive: true, force: true });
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
