import fs from 'node:fs';
import path from 'node:path';
import type {
  KernelCreatorRollbackResult,
  KernelPluginBackupInfo,
} from '../../contracts/kernel-plugins.js';
import { realpathIfExists } from '../../domain/path-normalize.js';
import type { PluginKernel } from '../host/host.js';
import {
  assertSafePluginId,
  copyPluginDirectoryTree,
  errorText,
  findPluginSymlinksRecursive,
  isInsidePluginDir,
} from '../host/loader-utils.js';
import { withPluginLock } from '../host/plugin-locks.js';
import {
  RollbackRestoreSignal,
  discardPluginBackupIfOverCap,
  prunePluginBackups,
  swapPluginDirectorySafely,
} from './creator-state.js';
import { arePluginDepsMatching, hasDeclaredDependencies } from './deps.js';

export interface CreatorRollbackDeps {
  kernel: PluginKernel;
  pluginsDir: string;
  backupsDir: string;
  maxBackupsPerPlugin: number;
  listBackups: (rawId: string) => KernelPluginBackupInfo[];
  backupLiveDirectory: (id: string, liveDir: string, options?: { prune?: boolean }) => string | undefined;
  assertNotBuiltin: (id: string, action: string) => void;
}

export async function rollbackKernelPlugin(
  deps: CreatorRollbackDeps,
  rawId: string,
  stamp?: string,
): Promise<KernelCreatorRollbackResult> {
  const id = assertSafePluginId(rawId);
  return await withPluginLock(id, async () => {
    deps.assertNotBuiltin(id, 'rollback');
    const backups = deps.listBackups(id);
    if (backups.length === 0) return { ok: false, id, error: `No backups found for kernel plugin '${id}'` };

    let chosen: KernelPluginBackupInfo | undefined;
    if (stamp) {
      const cleaned = stamp.trim();
      if (!cleaned || cleaned.includes('/') || cleaned.includes('\\') || cleaned.includes('..') || cleaned.includes('\0')) {
        return { ok: false, id, error: `Invalid backup stamp: ${stamp}` };
      }
      chosen = backups.find((b) => b.stamp === cleaned);
      if (!chosen) return { ok: false, id, error: `Backup '${cleaned}' not found for kernel plugin '${id}'` };
    } else {
      chosen = backups[0];
    }

    const backupDir = path.join(deps.backupsDir, id, chosen!.stamp);
    const backupsRoot = realpathIfExists(path.join(deps.backupsDir, id));
    const realBackupDir = realpathIfExists(backupDir);
    if (!backupsRoot || !realBackupDir || !isInsidePluginDir(backupsRoot, realBackupDir)) {
      return { ok: false, id, error: `Backup directory is missing or invalid: ${chosen!.stamp}` };
    }
    const stat = fs.lstatSync(backupDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { ok: false, id, error: `Backup entry is not a regular directory: ${chosen!.stamp}` };
    }
    const symlinks = findPluginSymlinksRecursive(backupDir);
    if (symlinks.length > 0) {
      return { ok: false, id, error: `Backup contains forbidden symlink(s): ${symlinks.join(', ')}` };
    }

    const liveDir = path.join(deps.pluginsDir, id);
    const hadLiveDir = fs.existsSync(liveDir);
    const depsMatch = arePluginDepsMatching(liveDir, backupDir);
    const backupDeclaresDeps = hasDeclaredDependencies(backupDir);
    fs.mkdirSync(deps.pluginsDir, { recursive: true });
    const stagingDir = fs.mkdtempSync(path.join(deps.pluginsDir, `.rollback-${id}-`));
    let backupId: string | undefined;
    let reloadedPlugin: KernelCreatorRollbackResult['plugin'];
    try {
      copyPluginDirectoryTree(backupDir, stagingDir);
      backupId = await swapPluginDirectorySafely({
        id,
        pluginsDir: deps.pluginsDir,
        backupsDir: deps.backupsDir,
        liveDir,
        stagingDir,
        backupLiveDirectory: (target) => deps.backupLiveDirectory(id, target, { prune: false }),
        onBackupRestoreSucceeded: (createdBackupId) =>
          discardPluginBackupIfOverCap(
            deps.backupsDir,
            id,
            createdBackupId,
            deps.listBackups(id).length,
            deps.maxBackupsPerPlugin,
          ),
        afterSwap: async () => {
          reloadedPlugin = await deps.kernel.reloadPluginUnlocked(id);
          if (hadLiveDir && reloadedPlugin?.status === 'error' && (depsMatch || !backupDeclaresDeps)) {
            throw new RollbackRestoreSignal(reloadedPlugin.error ?? 'Restored plugin failed to load');
          }
        },
      });
    } catch (error) {
      if (error instanceof RollbackRestoreSignal) {
        const backupError = error.backupError;
        let previousPlugin: KernelCreatorRollbackResult['plugin'];
        let reloadError: unknown;
        try {
          previousPlugin = await deps.kernel.reloadPluginUnlocked(id);
        } catch (reloadErr) {
          reloadError = reloadErr;
        }
        const previousNote = reloadError
          ? `Previous live version could not be restored: ${errorText(reloadError)}`
          : previousPlugin?.status === 'error'
            ? `Previous live version was restored but also fails to load: ${previousPlugin.error ?? backupError}`
            : 'Previous live version was restored and reloaded.';
        return {
          ok: false,
          id,
          ...(previousPlugin ? { plugin: previousPlugin } : {}),
          error: `Backup '${chosen!.stamp}' failed to load after rollback (${backupError}). ${previousNote}`,
        };
      }
      try {
        await deps.kernel.reloadPluginUnlocked(id);
      } catch {
        // best-effort reload of restored previous live version
      }
      return { ok: false, id, error: `Rollback failed: ${errorText(error)}` };
    }

    if (backupId) prunePluginBackups(deps.backupsDir, id, deps.listBackups(id), deps.maxBackupsPerPlugin);
    const plugin = reloadedPlugin ?? (await deps.kernel.reloadPluginUnlocked(id));
    if (plugin?.status === 'error') {
      if (depsMatch || !backupDeclaresDeps) {
        const backupError = plugin.error ?? 'Restored plugin failed to load';
        fs.rmSync(liveDir, { recursive: true, force: true });
        await deps.kernel.discardPluginRecordUnlocked(id);
        return {
          ok: false,
          id,
          error: `Backup '${chosen!.stamp}' failed to load after rollback (${backupError}). No previous live version was present; the failed backup was removed from live.`,
        };
      }
      const hint =
        'Dependencies changed in this backup and do not match the previous node_modules; run install-deps to install matching dependencies and recover. ';
      return {
        ok: false,
        id,
        restoredFrom: chosen!.stamp,
        ...(backupId ? { backupId } : {}),
        plugin,
        error: `${hint}${plugin.error ?? 'Restored plugin failed to load'}`,
      };
    }
    const depsNotice =
      !depsMatch && backupDeclaresDeps
        ? 'Dependencies in this backup do not match the previous node_modules; run install-deps to ensure dependencies match.'
        : undefined;
    return {
      ok: true,
      id,
      restoredFrom: chosen!.stamp,
      ...(backupId ? { backupId } : {}),
      ...(plugin ? { plugin } : {}),
      ...(depsNotice ? { warning: depsNotice } : {}),
    };
  });
}
