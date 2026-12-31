import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../log.js';
import { openDb } from '../util/db.js';
import {
  UPGRADE_FILE_RE,
  isUpgradeInProgress,
  readFailedUpgradeBackupStamps,
  readVerifiedUpgradeBackupStamp,
  removeScannedSetFiles,
  scanBackups,
} from './backup-inventory.js';
import type { ScannedBackupSet } from './backup-inventory.js';

const log = createLogger('backup-space');

export const ONE_GB_BYTES = 1024 * 1024 * 1024;
const ONE_MB_BYTES = 1024 * 1024;

/** Human-readable size for user-facing backup space messages (GB / MB, never raw byte counts). */
export function formatSpaceBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  if (bytes >= ONE_GB_BYTES) return `${Math.round((bytes / ONE_GB_BYTES) * 10) / 10} GB`;
  return `${Math.max(0.1, Math.round((bytes / ONE_MB_BYTES) * 10) / 10)} MB`;
}

/** Safety margin ratio on top of the estimated backup size; the margin is max(1 GB, 10% of estimate). */
export const SPACE_MARGIN_RATIO = 0.1;

export interface StatfsResult {
  bavail: number;
  bsize: number;
}

export type StatfsFn = (dir: string) => StatfsResult;

const defaultStatfs: StatfsFn = (dir) => {
  const st = fs.statfsSync(dir);
  return { bavail: Number(st.bavail), bsize: Number(st.bsize) };
};

/** Nearest existing directory (for statfs before `backups/daily` has been created; never creates directories). */
function nearestExistingDir(target: string): string {
  let current = path.resolve(target);
  for (let depth = 0; depth < 64; depth += 1) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(target);
}

/**
 * Free bytes (`bavail * bsize`) on the filesystem holding `probeDir`.
 * Returns `freeBytes: undefined` plus a `warning` when statfs cannot be read — callers proceed and warn only.
 */
export function readDiskFreeBytes(
  probeDir: string,
  statfs?: StatfsFn,
): { freeBytes?: number; warning?: string } {
  try {
    const dir = nearestExistingDir(probeDir);
    const st = (statfs ?? defaultStatfs)(dir);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(freeBytes) || freeBytes < 0) {
      return { warning: `statfs 返回了无效的剩余空间数值（${String(freeBytes)}），跳过磁盘空间保护检查` };
    }
    return { freeBytes };
  } catch (error) {
    return {
      warning: `读取磁盘剩余空间（statfs）失败，照常备份、跳过空间保护检查：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Effective bytes a `VACUUM INTO` copy of `file` will occupy: `(page_count - freelist_count) * page_size`.
 * Free pages inside the source database are not copied by VACUUM. Falls back to the file size when unreadable.
 */
export function estimateDatabaseBytes(file: string): number {
  let db: ReturnType<typeof openDb> | undefined;
  try {
    db = openDb(file, { readOnly: true, busyTimeoutMs: 5000 });
    const pageCount = Number((db.prepare('PRAGMA page_count').get() as Record<string, unknown> | undefined)?.page_count ?? 0);
    const freelistCount = Number(
      (db.prepare('PRAGMA freelist_count').get() as Record<string, unknown> | undefined)?.freelist_count ?? 0,
    );
    const pageSize = Number((db.prepare('PRAGMA page_size').get() as Record<string, unknown> | undefined)?.page_size ?? 0);
    if (pageSize > 0 && pageCount >= 0 && Number.isFinite(pageCount) && Number.isFinite(freelistCount)) {
      return Math.max(0, pageCount - freelistCount) * pageSize;
    }
  } catch (error) {
    log.warn(`读取数据库页统计失败（${path.basename(file)}），按文件体积估算`, error);
  } finally {
    try {
      db?.close();
    } catch {
      // best effort
    }
  }
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** Sum of `estimateDatabaseBytes` over existing targets relative to `dataDir`. */
export function estimateDatabasesBytes(dataDir: string, targets: readonly string[]): number {
  let sum = 0;
  for (const target of targets) {
    const source = path.join(dataDir, target);
    try {
      if (!fs.existsSync(source) || !fs.statSync(source).isFile()) continue;
    } catch {
      continue;
    }
    sum += estimateDatabaseBytes(source);
  }
  return sum;
}

/** Safety margin: max(1 GB, 10% of estimated required bytes). */
export function safetyMarginBytes(requiredBytes: number): number {
  return Math.max(ONE_GB_BYTES, Math.ceil(Math.max(0, requiredBytes) * SPACE_MARGIN_RATIO));
}

interface CleanupAttempt {
  enough: boolean;
  /** Free bytes after this cleanup (initial `freeBytes` + bytes actually unlinked). */
  freeAfterBytes: number;
  /**
   * Estimated free bytes if every eligible old backup candidate were deleted (initial free + candidate bytes).
   * Equals `freeAfterBytes` when no cleanup was needed.
   */
  maxFreeAfterCleanup: number;
  removedSets: Array<{ type: 'daily' | 'upgrade'; timestamp: string; bytes: number }>;
  removedFiles: Array<{ file: string; reason: string }>;
  /** Count of upgrade backup sets protected only because no verified marker exists (unknown provenance). */
  protectedUnverifiedUpgradeCount: number;
}

/**
 * Free disk space for a new backup by deleting the **oldest complete** daily and upgrade backup sets.
 *
 * Rules:
 * - Never touches pre-import sets, unrecognized files, symlinks, or incomplete daily sets.
 * - Daily sets always protect at least the newest set and newest complete set.
 * - Upgrade sets:
 *   - Known-failed sets (`upgrade-failed.json`) are never protected and are deleted first.
 *   - With a valid verified marker (`upgrade-verified.json`) pointing to an existing non-failed set, protect
 *     that verified set and allow all other upgrade sets as candidates (failed/incomplete first, then unverified).
 *   - Without a usable verified marker (missing, dangling, corrupt, or failed), do NOT guess by recency:
 *     protect every unknown-provenance upgrade set so an irreplaceable copy is never deleted automatically.
 * - **Computes first**: if deleting every eligible candidate still cannot reach `neededBytes`, returns
 *   `enough: false` and deletes **nothing**.
 * - Otherwise deletes candidates until `free + freed >= neededBytes`, logging each file and the reason.
 */
function freeSpaceByDeletingOldBackups(options: {
  dataDir: string;
  neededBytes: number;
  freeBytes: number;
  excludeUpgradeSets?: boolean;
}): CleanupAttempt {
  const { dataDir, neededBytes, excludeUpgradeSets } = options;
  let freeAfter = options.freeBytes;
  const removedSets: CleanupAttempt['removedSets'] = [];
  const removedFiles: CleanupAttempt['removedFiles'] = [];
  if (freeAfter >= neededBytes) {
    return {
      enough: true,
      freeAfterBytes: freeAfter,
      maxFreeAfterCleanup: freeAfter,
      removedSets,
      removedFiles,
      protectedUnverifiedUpgradeCount: 0,
    };
  }

  const scan = scanBackups(dataDir);
  const protectedKeys = new Set<string>();
  const dailySets = scan.sets.filter((set) => set.info.type === 'daily');
  if (dailySets[0]) protectedKeys.add(`daily:${dailySets[0].info.timestamp}`);
  const newestDailyComplete = dailySets.find((set) => set.complete);
  if (newestDailyComplete) protectedKeys.add(`daily:${newestDailyComplete.info.timestamp}`);

  const upgradeSets = scan.sets.filter((set) => set.info.type === 'upgrade');
  const failedStamps = readFailedUpgradeBackupStamps(dataDir);
  const markerStamp = readVerifiedUpgradeBackupStamp(dataDir);
  const markerSet =
    markerStamp && !failedStamps.has(markerStamp)
      ? upgradeSets.find((set) => set.info.timestamp === markerStamp)
      : undefined;
  let protectedUnverifiedUpgradeCount = 0;
  if (markerSet) {
    protectedKeys.add(`upgrade:${markerSet.info.timestamp}`);
  } else {
    for (const set of upgradeSets) {
      if (failedStamps.has(set.info.timestamp)) continue;
      protectedKeys.add(`upgrade:${set.info.timestamp}`);
      protectedUnverifiedUpgradeCount += 1;
    }
  }

  const candidates: ScannedBackupSet[] = scan.sets
    .filter((set) => {
      if (protectedKeys.has(`${set.info.type}:${set.info.timestamp}`)) return false;
      if (set.info.type === 'daily') return set.complete;
      if (set.info.type === 'upgrade') {
        if (excludeUpgradeSets) return false;
        return markerSet !== undefined || failedStamps.has(set.info.timestamp);
      }
      return false;
    })
    // Priority: known-failed / incomplete upgrade copies (0) before other unverified upgrade copies (1)
    // before daily backups (2); oldest first (`at` ascending, timestamp tie-break) within each tier.
    .sort((a, b) => {
      const oldest = a.info.at !== b.info.at ? a.info.at - b.info.at : a.info.timestamp < b.info.timestamp ? -1 : 1;
      const rank = (set: ScannedBackupSet): number => {
        if (set.info.type === 'upgrade') {
          if (failedStamps.has(set.info.timestamp) || !set.complete) return 0;
          return 1;
        }
        return 2;
      };
      return rank(a) !== rank(b) ? rank(a) - rank(b) : oldest;
    });

  const maxFreeAfterCleanup = candidates.reduce((sum, set) => sum + set.info.bytes, freeAfter);
  if (maxFreeAfterCleanup < neededBytes) {
    // All deletable candidates together are still not enough: do not delete a single one.
    log.warn(
      `备份空间保护：即使删掉全部可清理的旧备份（预计可用 ${maxFreeAfterCleanup} 字节）仍不够 ${neededBytes} 字节，` +
        '本次不删除任何备份',
    );
    return {
      enough: false,
      freeAfterBytes: freeAfter,
      maxFreeAfterCleanup,
      removedSets,
      removedFiles,
      protectedUnverifiedUpgradeCount,
    };
  }

  const reason = `为备份腾出磁盘空间（本次需可用 ${neededBytes} 字节，写入前剩余 ${options.freeBytes} 字节）`;
  for (const set of candidates) {
    if (freeAfter >= neededBytes) break;
    const isFailedUpgrade = set.info.type === 'upgrade' && failedStamps.has(set.info.timestamp);
    const label = set.info.type === 'daily' ? '每日备份' : isFailedUpgrade ? '升级备份（校验失败）' : '升级备份';
    try {
      const result = removeScannedSetFiles(set);
      freeAfter += result.removedBytes;
      removedSets.push({ type: set.info.type as 'daily' | 'upgrade', timestamp: set.info.timestamp, bytes: result.removedBytes });
      for (const name of result.names) {
        removedFiles.push({ file: name, reason: `${label} ${set.info.timestamp}：${reason}` });
        log.info(`备份空间保护：删除 ${name}（${label} ${set.info.timestamp}，${reason}）`);
      }
      if (result.names.length === 0) {
        log.info(`备份空间保护：删除空备份目录（${label} ${set.info.timestamp}，${reason}）`);
      }
    } catch (error) {
      log.warn(`备份空间保护：删除旧${label} ${set.info.timestamp} 失败，跳过这一份继续尝试`, error);
    }
  }

  return {
    enough: freeAfter >= neededBytes,
    freeAfterBytes: freeAfter,
    maxFreeAfterCleanup,
    removedSets,
    removedFiles,
    protectedUnverifiedUpgradeCount,
  };
}

export interface DailySpaceDecision {
  action: 'proceed' | 'skip';
  /** `full` = normal archive; `metadata` = degrade archive to metadata only. */
  mode: 'full' | 'metadata';
  statfsOk: boolean;
  /** Estimated bytes needed including the safety margin for the chosen tier (or last attempted tier on skip). */
  requiredBytes: number;
  estimateBytes: number;
  marginBytes: number;
  /** Free bytes on disk before this gate's cleanup (or current free on skip). */
  freeBytes: number | null;
  /** Estimated free bytes available after cleanup (before writing the new backup). */
  availableBytes: number | null;
  /** Estimated free bytes after deleting all eligible old backups (equals freeBytes when no cleanup is needed). */
  maxFreeAfterCleanup: number | null;
  /** Bytes still missing after `maxFreeAfterCleanup` on skip/abort (0 on proceed). */
  shortfallBytes: number;
  removedSets: Array<{ type: 'daily' | 'upgrade'; timestamp: string; bytes: number }>;
  removedFiles: Array<{ file: string; reason: string }>;
  warnings: string[];
  /** Human-readable reason when skipping or degrading (contains needed and free numbers, no paths). */
  reason?: string;
}

/**
 * Pre-backup disk-space gate for the daily pass.
 *
 * Order:
 * 1. `statfs` unreadable → proceed normally, warn only.
 * 2. Enough for full estimate + max(1GB, 10%) → proceed full.
 * 3. Free oldest complete daily/upgrade sets (keeping ≥ 1 per type) until enough → proceed full; if freeing
 *    all eligible sets still would not suffice, nothing is deleted. While an upgrade is in progress
 *    (`isUpgradeInProgress`), neither attempt touches upgrade sets — only old daily sets are eligible.
 * 4. Still short → degrade to metadata-only bots archive (retrying old-backup cleanup against the smaller
 *    metadata requirement); if that also cannot fit, **skip this round** (`action: 'skip'`) and report how
 *    much is needed and how much is left. On skip nothing was deleted by this gate (in normal operation).
 */
export async function prepareDailyBackupSpace(options: {
  dataDir: string;
  targets: readonly string[];
  dailyDir?: string;
  bots?: { fullBytes: number; metadataBytes: number };
  statfs?: StatfsFn;
}): Promise<DailySpaceDecision> {
  const { dataDir, targets } = options;
  const dbBytes = estimateDatabasesBytes(dataDir, targets);
  const botsFull = Math.max(0, options.bots?.fullBytes ?? 0);
  const botsMeta = Math.max(0, options.bots?.metadataBytes ?? 0);

  const fullEstimate = dbBytes + botsFull;
  const fullMargin = safetyMarginBytes(fullEstimate);
  const fullNeeded = fullEstimate + fullMargin;

  const probeDir = options.dailyDir ?? path.join(dataDir, 'backups', 'daily');
  const probed = readDiskFreeBytes(probeDir, options.statfs);
  if (probed.freeBytes === undefined) {
    const warning = probed.warning ?? '读取磁盘剩余空间失败';
    log.warn(`每日备份：${warning}`);
    return {
      action: 'proceed',
      mode: 'full',
      statfsOk: false,
      requiredBytes: fullNeeded,
      estimateBytes: fullEstimate,
      marginBytes: fullMargin,
      freeBytes: null,
      availableBytes: null,
      maxFreeAfterCleanup: null,
      shortfallBytes: 0,
      removedSets: [],
      removedFiles: [],
      warnings: [warning],
    };
  }

  const freeBytes = probed.freeBytes;
  // An in-progress upgrade may still be writing or verifying an unverified upgrade backup; leave all upgrade
  // sets alone in both daily attempts. The upgrade's own space gate still cleans old upgrade sets.
  const excludeUpgradeSets = isUpgradeInProgress(dataDir);
  const fullTry = freeSpaceByDeletingOldBackups({ dataDir, neededBytes: fullNeeded, freeBytes, excludeUpgradeSets });
  if (fullTry.enough) {
    return {
      action: 'proceed',
      mode: 'full',
      statfsOk: true,
      requiredBytes: fullNeeded,
      estimateBytes: fullEstimate,
      marginBytes: fullMargin,
      freeBytes,
      availableBytes: fullTry.freeAfterBytes,
      maxFreeAfterCleanup: fullTry.maxFreeAfterCleanup,
      shortfallBytes: 0,
      removedSets: fullTry.removedSets,
      removedFiles: fullTry.removedFiles,
      warnings: [],
    };
  }

  // Degrade to metadata-only bots archive (second tier).
  const metaEstimate = dbBytes + botsMeta;
  const metaMargin = safetyMarginBytes(metaEstimate);
  const metaNeeded = metaEstimate + metaMargin;
  const metaTry = freeSpaceByDeletingOldBackups({
    dataDir,
    neededBytes: metaNeeded,
    freeBytes: fullTry.freeAfterBytes,
    excludeUpgradeSets,
  });
  const removedSets = [...fullTry.removedSets, ...metaTry.removedSets];
  const removedFiles = [...fullTry.removedFiles, ...metaTry.removedFiles];

  if (metaTry.enough) {
    const reason =
      `磁盘剩余空间不足，无法完整备份（完整备份需 ${formatSpaceBytes(fullNeeded)} 含安全余量，` +
      `当前可用约 ${formatSpaceBytes(metaTry.freeAfterBytes)}）`;
    log.warn(`每日备份：无法完整备份，完整需 ${fullNeeded} 字节，当前可用约 ${metaTry.freeAfterBytes} 字节，降级仅元数据`);
    return {
      action: 'proceed',
      mode: 'metadata',
      statfsOk: true,
      requiredBytes: metaNeeded,
      estimateBytes: metaEstimate,
      marginBytes: metaMargin,
      freeBytes,
      availableBytes: metaTry.freeAfterBytes,
      maxFreeAfterCleanup: metaTry.maxFreeAfterCleanup,
      shortfallBytes: 0,
      removedSets,
      removedFiles,
      warnings: [],
      reason,
    };
  }

  const maxFreeAfterCleanup = metaTry.maxFreeAfterCleanup;
  const shortfallBytes = Math.max(0, metaNeeded - maxFreeAfterCleanup);
  const reason =
    `磁盘空间不足，本次每日备份已跳过：需要 ${formatSpaceBytes(metaNeeded)}（含安全余量 ${formatSpaceBytes(metaMargin)}），` +
    `当前磁盘剩余 ${formatSpaceBytes(freeBytes)}（最多可清理到 ${formatSpaceBytes(maxFreeAfterCleanup)}，还差 ${formatSpaceBytes(shortfallBytes)}）。` +
    '请在「设置 → 数据」中删除部分旧备份或释放磁盘空间。';
  log.warn(
    `每日备份：${reason}（原始字节：需要 ${metaNeeded}，余量 ${metaMargin}，当前剩余 ${freeBytes}，最多可清理到 ${maxFreeAfterCleanup}）`,
  );
  return {
    action: 'skip',
    mode: 'metadata',
    statfsOk: true,
    requiredBytes: metaNeeded,
    estimateBytes: metaEstimate,
    marginBytes: metaMargin,
    freeBytes,
    availableBytes: maxFreeAfterCleanup,
    maxFreeAfterCleanup,
    shortfallBytes,
    removedSets,
    removedFiles,
    warnings: [],
    reason,
  };
}

export interface UpgradeSpaceDecision {
  ok: boolean;
  action: 'proceed' | 'abort';
  code?: 'insufficient_space';
  statfsOk: boolean;
  requiredBytes: number;
  estimateBytes: number;
  marginBytes: number;
  freeBytes: number | null;
  availableBytes: number | null;
  /** Estimated free bytes after deleting all eligible old backups. */
  maxFreeAfterCleanup: number | null;
  /** Bytes still missing after `maxFreeAfterCleanup` on abort (0 on proceed). */
  shortfallBytes: number;
  removedSets: Array<{ type: 'daily' | 'upgrade'; timestamp: string; bytes: number }>;
  removedFiles: Array<{ file: string; reason: string }>;
  warnings: string[];
  message: string;
}

/**
 * Remove leftover files of one failed upgrade backup round by its exact timestamp tag (`stamp`).
 *
 * `backupDatabases` only tracks files after `vacuum` resolves, so a `VACUUM INTO` child killed by ENOSPC can
 * leave a half-written `<base>-<stamp>.db` behind even with `cleanupOnFailure`. Only plain, non-symlink files
 * directly inside `dir` with this exact stamp are unlinked; other stamps and symlinks are untouched.
 * Exposed for wiring into the upgrade backup step (`src/cli/update/`) in the second stage.
 */
export function cleanupUpgradeStampFiles(dir: string, stamp: string): string[] {
  const removed: string[] = [];
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(stamp)) return removed;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    const match = UPGRADE_FILE_RE.exec(name);
    if (!match || match[2] !== stamp) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      fs.unlinkSync(full);
      removed.push(name);
      log.info(`升级备份：删除本轮失败留下的未完成副本 ${name}`);
    } catch (error) {
      log.warn(`升级备份：删除未完成副本 ${name} 失败`, error);
    }
  }
  return removed;
}

/**
 * Pre-backup disk-space gate for upgrades. Runs **before any code change** (in the upgrade backup step).
 * On insufficient space (`ok: false`) it deletes nothing extra when all eligible sets cannot fit and
 * returns a message stating how much space is short so the caller can abort cleanly.
 * Wired into `src/cli/update/` in the follow-up change after PR A lands.
 */
export async function prepareUpgradeBackupSpace(options: {
  dataDir: string;
  targets: readonly string[];
  statfs?: StatfsFn;
}): Promise<UpgradeSpaceDecision> {
  const { dataDir, targets } = options;
  const estimateBytes = estimateDatabasesBytes(dataDir, targets);
  const marginBytes = safetyMarginBytes(estimateBytes);
  const requiredBytes = estimateBytes + marginBytes;

  const probed = readDiskFreeBytes(path.join(dataDir, 'backups'), options.statfs);
  if (probed.freeBytes === undefined) {
    const warning = probed.warning ?? '读取磁盘剩余空间失败';
    log.warn(`升级备份：${warning}`);
    return {
      ok: true,
      action: 'proceed',
      statfsOk: false,
      requiredBytes,
      estimateBytes,
      marginBytes,
      freeBytes: null,
      availableBytes: null,
      maxFreeAfterCleanup: null,
      shortfallBytes: 0,
      removedSets: [],
      removedFiles: [],
      warnings: [warning],
      message: warning,
    };
  }

  const freeBytes = probed.freeBytes;
  const attempt = freeSpaceByDeletingOldBackups({ dataDir, neededBytes: requiredBytes, freeBytes });
  if (attempt.enough) {
    return {
      ok: true,
      action: 'proceed',
      statfsOk: true,
      requiredBytes,
      estimateBytes,
      marginBytes,
      freeBytes,
      availableBytes: attempt.freeAfterBytes,
      maxFreeAfterCleanup: attempt.maxFreeAfterCleanup,
      shortfallBytes: 0,
      removedSets: attempt.removedSets,
      removedFiles: attempt.removedFiles,
      warnings: [],
      message: `磁盘空间检查通过（需要 ${formatSpaceBytes(requiredBytes)} 含安全余量，可用约 ${formatSpaceBytes(attempt.freeAfterBytes)}）`,
    };
  }

  const maxFreeAfterCleanup = attempt.maxFreeAfterCleanup;
  const shortfallBytes = Math.max(0, requiredBytes - maxFreeAfterCleanup);
  const unverifiedHint =
    attempt.protectedUnverifiedUpgradeCount > 0
      ? `（因缺少有效的已校验升级备份标记，已跳过 ${attempt.protectedUnverifiedUpgradeCount} 份来历不明的升级备份）`
      : '';
  const message =
    `磁盘空间不足，升级在备份前中止（代码未改动）：需要 ${formatSpaceBytes(requiredBytes)}（含安全余量 ${formatSpaceBytes(marginBytes)}），` +
    `当前磁盘剩余 ${formatSpaceBytes(freeBytes)}，最多可清理到 ${formatSpaceBytes(maxFreeAfterCleanup)}，还差 ${formatSpaceBytes(shortfallBytes)}。` +
    `${unverifiedHint}请先释放磁盘空间或手动清理旧备份。`;
  log.warn(`${message}（原始字节：需要 ${requiredBytes}，当前剩余 ${freeBytes}，最多可清理到 ${maxFreeAfterCleanup}）`);
  return {
    ok: false,
    action: 'abort',
    code: 'insufficient_space',
    statfsOk: true,
    requiredBytes,
    estimateBytes,
    marginBytes,
    freeBytes,
    availableBytes: maxFreeAfterCleanup,
    maxFreeAfterCleanup,
    shortfallBytes,
    removedSets: attempt.removedSets,
    removedFiles: attempt.removedFiles,
    warnings: [],
    message,
  };
}
