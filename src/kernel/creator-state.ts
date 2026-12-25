import fs from 'node:fs';
import path from 'node:path';
import type { ExtensionScope } from '../contracts/plugin-shared.js';
import { normalizeExtensionScope } from '../domain/plugin-scope.js';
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
