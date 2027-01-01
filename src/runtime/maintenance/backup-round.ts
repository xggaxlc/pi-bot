import fs from 'node:fs';
import path from 'node:path';
import { readBackupRetentionCounts } from '../../domain/settings.js';
import type { BackupFile } from '../../ops/backup/index.js';
import { backupDatabases, discoverPluginDataTargets } from '../../ops/backup/index.js';
import { fsStamp } from '../../util/files.js';
import { prepareDailyBackupSpace } from '../backup-space.js';
import { planBotsArchive } from './bots-archive.js';
import {
  archiveBotsDirectory,
  measureBotsDirectory,
  readUploadsUsageSnapshot,
  sweepArchiveTemps,
  type BotsFsDeps,
} from './bots-fs.js';
import {
  DAILY_BACKUP_TARGETS,
  DAILY_RETRY_MS,
  DEFAULT_DAILY_KEEP,
  log,
} from './constants.js';
import { dailyBackupStampOf, pruneDailyDir } from './prune.js';
import { sweepExpiredTrash, sweepKernelPluginsTrashNow } from './sweeps.js';
import { TarError } from './tar.js';
import type { DailyBackupState } from './types.js';
import type { DailyBackupResult, MaintenanceDeps } from './service.js';

export interface RunDailyBackupRoundContext {
  dataDir: string;
  dailyDir: string;
  uploadsArchiveMaxBytes: number;
  now: number;
  started: number;
  state: DailyBackupState | null;
  deps: MaintenanceDeps;
  writeState: (state: DailyBackupState) => void;
}

export async function runDailyBackupRound(
  ctx: RunDailyBackupRoundContext,
): Promise<DailyBackupResult> {
  const { dataDir, dailyDir, now, started, state, deps, writeState } = ctx;
  const result: DailyBackupResult = {
    ok: false,
    outcome: 'failed',
    stamp: fsStamp(now),
    at: now,
    durationMs: 0,
    dir: dailyDir,
    databases: [],
    removed: [],
    trashRemoved: [],
  };
  const botsFsDeps: BotsFsDeps = {
    dataDir,
    dailyDir,
    uploadsArchiveMaxBytes: ctx.uploadsArchiveMaxBytes,
    now: () => now,
    botIds: deps.botIds,
    quotaMb: deps.quotaMb,
    dirOf: deps.dirOf,
    statfs: deps.statfs,
    tar: deps.tar,
  };

  try {
    try {
      await deps.workItemRetention?.();
    } catch (error) {
      log.warn('P-e 保留扫描（任务 / 分身回收站）失败，这一轮跳过，下次再试', error);
    }
    result.removed.push(...sweepArchiveTemps(dailyDir, now));
    const keep = Math.max(
      1,
      Math.floor(deps.dailyKeep ? deps.dailyKeep() : readBackupRetentionCounts(dataDir).dailyKeep) ||
        DEFAULT_DAILY_KEEP,
    );
    const targets = [...DAILY_BACKUP_TARGETS, ...discoverPluginDataTargets(dataDir)];
    const sizes = await measureBotsDirectory(dataDir);
    const usage = readUploadsUsageSnapshot(botsFsDeps);
    const archivePlan = planBotsArchive({
      sizes,
      uploadsTotalBytes: usage.totalBytes,
      quotaMb: usage.quotaMb,
      uploadsArchiveMaxBytes: ctx.uploadsArchiveMaxBytes,
    });
    const space = await prepareDailyBackupSpace({
      dataDir,
      dailyDir,
      targets,
      bots: { fullBytes: archivePlan.normalArchiveBytes, metadataBytes: sizes.metadataOnly },
      ...(deps.statfs ? { statfs: deps.statfs } : {}),
    });
    result.removed.push(...space.removedFiles);
    if (space.action === 'skip') {
      result.outcome = 'skipped';
      result.note = space.reason ?? '磁盘空间不足，本次备份已跳过';
      result.durationMs = Math.round(performance.now() - started);
      writeState({
        at: state?.at ?? null,
        ok: false,
        attemptAt: now,
        note: result.note,
        includesUploads: state?.includesUploads,
        ...(state?.uploadsOmittedReason ? { uploadsOmittedReason: state.uploadsOmittedReason } : {}),
        errorCode: 'insufficient_space',
        space: {
          requiredBytes: space.requiredBytes,
          freeBytes: space.freeBytes ?? 0,
          maxFreeAfterCleanup: space.maxFreeAfterCleanup ?? space.freeBytes ?? 0,
        },
      });
      return result;
    }

    const backup = await (deps.backup ?? backupDatabases)({
      dataDir,
      dir: dailyDir,
      targets,
      keep: Number.MAX_SAFE_INTEGER,
      cleanupOnFailure: true,
      now: () => now,
    });
    result.databases = backup.files as BackupFile[];
    result.bots = await archiveBotsDirectory(
      botsFsDeps,
      result.stamp,
      space.mode === 'metadata' ? (space.reason ?? '磁盘空间不足，已降级') : undefined,
      sizes,
      space.statfsOk,
    );
    result.removed.push(...pruneDailyDir({ dir: dailyDir, keep }).removed);
    result.trashRemoved = await sweepExpiredTrash(dataDir, now, deps.botRetention);
    const kplugTrashRemoved = sweepKernelPluginsTrashNow(dataDir, now);
    if (kplugTrashRemoved.length > 0) result.kernelPluginsTrashRemoved = kplugTrashRemoved;

    try {
      const pruned = (await deps.telemetryRetention?.()) as { telemetry?: number } | undefined;
      if (pruned) {
        result.telemetryRetention = { telemetry: Number(pruned.telemetry ?? 0) };
      }
    } catch (error) {
      log.warn('消息性能指标保留扫描失败，这一轮跳过，下次再试', error);
    }
    try {
      await deps.backgroundJobRetention?.();
    } catch (error) {
      log.warn('后台命令历史保留扫描失败，这一轮跳过，下次再试', error);
    }
    try {
      const retention = (await deps.uploadsRetention?.()) as
        | { trashed?: number; purged?: number; deferred?: number; ok?: boolean }
        | undefined;
      if (retention) {
        result.uploadsRetention = {
          trashed: Number(retention.trashed ?? 0),
          purged: Number(retention.purged ?? 0),
          deferred: Number(retention.deferred ?? 0),
          ok: retention.ok !== false,
        };
      }
    } catch (error) {
      log.warn('uploads 保留（回收站）失败，这一轮跳过，下次再试', error);
    }

    result.ok = true;
    result.outcome = 'done';
    result.durationMs = Math.round(performance.now() - started);
    const bytes = backup.files.reduce((sum, file) => sum + file.bytes, 0) + (result.bots?.bytes ?? 0);
    log.info(
      `每日备份：完成 ${result.stamp} — ${backup.files.length} 个库，共 ${bytes} 字节（含归档），` +
        `删掉 ${result.removed.length} 个旧文件、${result.trashRemoved.length} 个回收站条目；` +
        `保留最近 ${keep} 份`,
    );
    writeState({
      at: now,
      ok: true,
      attemptAt: now,
      note: result.bots?.reason,
      includesUploads: result.bots?.includesUploads === true,
      ...(result.bots?.uploadsOmittedReason ? { uploadsOmittedReason: result.bots.uploadsOmittedReason } : {}),
    });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stderr = error instanceof TarError && error.stderr ? `（${error.stderr}）` : '';
    result.error = `${message}${stderr}`;
    result.durationMs = Math.round(performance.now() - started);
    log.error(`每日备份：失败 — ${result.error}；${Math.round(DAILY_RETRY_MS / 60000)} 分钟后重试`, error);

    const orphaned = result.databases.length;
    try {
      for (const name of fs.readdirSync(dailyDir)) {
        if (dailyBackupStampOf(name) !== result.stamp) continue;
        try {
          fs.rmSync(path.join(dailyDir, name), { force: true });
        } catch (cleanupError) {
          log.warn(`每日备份：删除本轮未完成的副本 ${name} 失败，下次再试`, cleanupError);
        }
      }
    } catch {
      // daily 目录不存在时无可清理
    }
    result.databases = [];
    try {
      if (!result.bots) {
        for (const suffix of ['.tar.tmp', '.tar']) {
          try {
            fs.rmSync(path.join(dailyDir, `bots-${result.stamp}${suffix}`), { force: true });
          } catch {
            // best effort
          }
        }
      }
      result.removed.push(...sweepArchiveTemps(dailyDir, now));
      result.trashRemoved = await sweepExpiredTrash(dataDir, now, deps.botRetention);
      const kplugTrashRemoved = sweepKernelPluginsTrashNow(dataDir, now);
      if (kplugTrashRemoved.length > 0) result.kernelPluginsTrashRemoved = kplugTrashRemoved;
    } catch (cleanupError) {
      log.warn('每日备份：失败后清理旧文件也失败了，下次再试', cleanupError);
    }
    if (orphaned > 0) {
      log.warn(`每日备份：删掉本轮已写的 ${orphaned} 个库副本（没有归档的不算一份备份）`);
    }
    writeState({
      at: state?.at ?? null,
      ok: false,
      attemptAt: now,
      note: `备份失败：${message}`.slice(0, 300),
      includesUploads: state?.includesUploads,
      ...(state?.uploadsOmittedReason ? { uploadsOmittedReason: state.uploadsOmittedReason } : {}),
      errorCode: 'backup_failed',
    });
    return result;
  }
}
