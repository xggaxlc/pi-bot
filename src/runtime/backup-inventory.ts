import fs from 'node:fs';
import path from 'node:path';
import type { BackupListPayload, BackupSetInfo, BackupType } from '../contracts/backup.js';
import { isPathInside, realpathOf } from '../domain/path-normalize.js';
import { createLogger } from '../log.js';
import { dailyBackupStampOf } from './maintenance/prune.js';

const log = createLogger('backup-inventory');

export const BACKUP_TYPES: readonly BackupType[] = ['daily', 'upgrade', 'import'];

/** Flat upgrade database copy in `<data>/backups`: `<base>-<stamp>[-<n>].db`. */
export const UPGRADE_FILE_RE = /^([^/\\]+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-\d+)?\.db$/;
/** Pre-import backup directory `<data>/backups/import-<stamp>[-<6hex>]`. */
export const IMPORT_DIR_RE = /^import-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-[0-9a-f]{6})?)$/;

const DAILY_STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
const IMPORT_STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-[0-9a-f]{6})?$/;

/** Same 45-minute ceiling the upgrade concurrency guard uses for an unfinished `upgrade-status.json`. */
const STALE_UPGRADE_MS = 45 * 60_000;
/** Unfinished report with no `pid` yet (a few seconds between request and detach). */
const PIDLESS_UPGRADE_MS = 5 * 60_000;

export class BackupDeleteError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = 'BackupDeleteError';
  }
}

export interface ScannedBackupSet {
  info: BackupSetInfo;
  /** Complete enough for automatic space-driven cleanup (never partial leftovers). */
  complete: boolean;
  /** Absolute paths of regular files that belong to this set (never symlinks). */
  filePaths: string[];
  /** Absolute directory path for pre-import sets; undefined for daily / upgrade sets. */
  dirPath?: string;
}

export interface BackupScan {
  /** All deletable backup sets, newest first (`at` desc, then `timestamp` desc). */
  sets: ScannedBackupSet[];
  otherBytes: number;
  otherCount: number;
  /** Exact non-symlink-following size of everything under `<dataDir>/backups`. */
  totalBytes: number;
}

function lstatOrUndefined(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch {
    return undefined;
  }
}

function readdirOrEmpty(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Sum bytes under `full` using `lstat` only: symlinks count their own length and are NEVER traversed. */
export function sizeWithoutFollowingLinks(full: string, known?: fs.Stats): number {
  const st = known ?? lstatOrUndefined(full);
  if (!st) return 0;
  if (!st.isDirectory() || st.isSymbolicLink()) return st.size;
  let sum = 0;
  for (const child of readdirOrEmpty(full)) {
    sum += sizeWithoutFollowingLinks(path.join(full, child.name));
  }
  return sum;
}

function parseStampMs(stamp: string): number {
  const iso = stamp
    .slice(0, 24)
    .replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z');
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function validStampText(stamp: string): boolean {
  const iso = stamp
    .slice(0, 24)
    .replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z');
  return Number.isFinite(Date.parse(iso));
}

/** Bookkeeping file under `<dataDir>/backups` recording the last upgrade backup stamp that passed verification. */
export const UPGRADE_VERIFIED_MARKER_FILE = 'upgrade-verified.json';

/**
 * Atomically record `stamp` as the last verified upgrade backup set. Called after verification passes and
 * **before** pruning; a write failure only logs and never fails the upgrade.
 */
export function writeVerifiedUpgradeBackupMarker(dataDir: string, stamp: string): void {
  if (!DAILY_STAMP_RE.test(stamp) || !validStampText(stamp)) return;
  const backupsDir = path.join(path.resolve(dataDir), 'backups');
  const file = path.join(backupsDir, UPGRADE_VERIFIED_MARKER_FILE);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(backupsDir, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify({ stamp })}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort cleanup of the temporary marker file
    }
    log.warn(`升级备份：写入已校验时间戳标记 ${UPGRADE_VERIFIED_MARKER_FILE} 失败（不影响升级）`, error);
  }
}

/** The stamp recorded by {@link writeVerifiedUpgradeBackupMarker}, or `undefined` when missing/unreadable/invalid. */
export function readVerifiedUpgradeBackupStamp(dataDir: string): string | undefined {
  try {
    const file = path.join(path.resolve(dataDir), 'backups', UPGRADE_VERIFIED_MARKER_FILE);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { stamp?: unknown } | null;
    const stamp = typeof parsed?.stamp === 'string' ? parsed.stamp : '';
    return DAILY_STAMP_RE.test(stamp) && validStampText(stamp) ? stamp : undefined;
  } catch {
    return undefined;
  }
}

/** Validate `{ type, timestamp }` from a client; throws `BackupDeleteError` (400) on anything malformed. */
export function parseBackupSelector(type: unknown, timestamp: unknown): { type: BackupType; timestamp: string } {
  if (typeof type !== 'string' || !(BACKUP_TYPES as readonly string[]).includes(type)) {
    throw new BackupDeleteError('不支持的备份类型（只支持 daily / upgrade / import）', 'invalid_backup_type', 400);
  }
  const typed = type as BackupType;
  if (typeof timestamp !== 'string' || timestamp.length === 0) {
    throw new BackupDeleteError('缺少备份时间戳标识 timestamp', 'invalid_backup_timestamp', 400);
  }
  const re = typed === 'import' ? IMPORT_STAMP_RE : DAILY_STAMP_RE;
  if (!re.test(timestamp) || !validStampText(timestamp)) {
    throw new BackupDeleteError('备份时间戳格式不合法', 'invalid_backup_timestamp', 400);
  }
  return { type: typed, timestamp };
}

/**
 * Enumerate recognized backup sets under `<dataDir>/backups` and account for every other byte as `other`.
 *
 * - `daily`: `<backups>/daily/<base>-<stamp>.{db,tar}` grouped by `<stamp>`.
 * - `upgrade`: `<backups>/<base>-<stamp>.db` grouped by `<stamp>`.
 * - `import`: `<backups>/import-<stamp>[-hex]/` directories.
 * - The internal verified-stamp marker (`UPGRADE_VERIFIED_MARKER_FILE`) counts in `totalBytes` only, never `other`.
 * - Symlinks, unrecognized files and unknown directories are never part of a set; their bytes still count
 *   in `otherBytes` and `totalBytes`. Symlinks are never followed.
 */
export function scanBackups(dataDir: string): BackupScan {
  const rootDir = path.resolve(dataDir);
  const backupsRoot = path.join(rootDir, 'backups');
  const dailyRoot = path.join(backupsRoot, 'daily');
  const botsSourceExists = fs.existsSync(path.join(rootDir, 'bots'));

  const dailyGroups = new Map<string, { files: Array<{ name: string; bytes: number }>; filePaths: string[]; hasDb: boolean; hasTar: boolean }>();
  const upgradeGroups = new Map<string, { files: Array<{ name: string; bytes: number }>; filePaths: string[]; hasBytes: boolean }>();
  const importSets: ScannedBackupSet[] = [];
  let otherBytes = 0;
  let otherCount = 0;
  let totalBytes = 0;

  for (const entry of readdirOrEmpty(backupsRoot)) {
    const full = path.join(backupsRoot, entry.name);
    const st = lstatOrUndefined(full);
    if (!st) continue;
    const entryTotal = sizeWithoutFollowingLinks(full, st);
    totalBytes += entryTotal;

    if (st.isFile() && !st.isSymbolicLink()) {
      if (entry.name === UPGRADE_VERIFIED_MARKER_FILE) continue; // internal marker, not user-visible "other"
      const match = UPGRADE_FILE_RE.exec(entry.name);
      if (match) {
        const stamp = match[2]!;
        const group = upgradeGroups.get(stamp) ?? { files: [], filePaths: [], hasBytes: false };
        group.files.push({ name: entry.name, bytes: st.size });
        group.filePaths.push(full);
        if (st.size > 0) group.hasBytes = true;
        upgradeGroups.set(stamp, group);
      } else {
        otherBytes += entryTotal;
        otherCount += 1;
      }
      continue;
    }

    if (st.isDirectory() && !st.isSymbolicLink() && entry.name === 'daily') {
      let consumedDaily = 0;
      for (const child of readdirOrEmpty(dailyRoot)) {
        const childFull = path.join(dailyRoot, child.name);
        const childStat = lstatOrUndefined(childFull);
        if (!childStat) continue;
        const stamp = childStat.isFile() && !childStat.isSymbolicLink() ? dailyBackupStampOf(child.name) : undefined;
        if (stamp) {
          const group = dailyGroups.get(stamp) ?? { files: [], filePaths: [], hasDb: false, hasTar: false };
          group.files.push({ name: child.name, bytes: childStat.size });
          group.filePaths.push(childFull);
          if (child.name.endsWith('.db')) group.hasDb = true;
          if (child.name === `bots-${stamp}.tar`) group.hasTar = true;
          dailyGroups.set(stamp, group);
          consumedDaily += childStat.size;
        } else {
          otherCount += 1;
        }
      }
      // Bytes inside `daily/` that did not enter any set (temp files, symlinks, stray notes, subdirectories).
      otherBytes += Math.max(0, entryTotal - consumedDaily);
      continue;
    }

    if (st.isDirectory() && !st.isSymbolicLink()) {
      const importMatch = IMPORT_DIR_RE.exec(entry.name);
      if (importMatch) {
        const files: Array<{ name: string; bytes: number }> = [];
        let consumedImport = 0;
        for (const child of readdirOrEmpty(full)) {
          const childFull = path.join(full, child.name);
          const childStat = lstatOrUndefined(childFull);
          if (!childStat) continue;
          if (childStat.isFile() && !childStat.isSymbolicLink()) {
            files.push({ name: child.name, bytes: childStat.size });
            consumedImport += childStat.size;
          } else {
            otherCount += 1;
          }
        }
        files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const stamp = importMatch[1]!;
        otherBytes += Math.max(0, entryTotal - consumedImport);
        importSets.push({
          info: {
            type: 'import',
            timestamp: stamp,
            at: parseStampMs(stamp),
            bytes: consumedImport,
            files,
            isLatest: false,
          },
          complete: files.some((file) => file.name === 'manifest.json'),
          filePaths: files.map((file) => path.join(full, file.name)),
          dirPath: full,
        });
        continue;
      }
    }

    // Symlinks, unknown directories, sockets, etc.: counted in total usage, never listed as deletable.
    otherBytes += entryTotal;
    otherCount += 1;
  }

  const sets: ScannedBackupSet[] = [...importSets];
  for (const [stamp, group] of dailyGroups) {
    group.files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const bytes = group.files.reduce((sum, file) => sum + file.bytes, 0);
    sets.push({
      info: { type: 'daily', timestamp: stamp, at: parseStampMs(stamp), bytes, files: group.files, isLatest: false },
      complete: group.hasDb && (group.hasTar || !botsSourceExists),
      filePaths: group.filePaths,
    });
  }
  for (const [stamp, group] of upgradeGroups) {
    group.files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const bytes = group.files.reduce((sum, file) => sum + file.bytes, 0);
    sets.push({
      info: { type: 'upgrade', timestamp: stamp, at: parseStampMs(stamp), bytes, files: group.files, isLatest: false },
      complete: group.hasBytes,
      filePaths: group.filePaths,
    });
  }

  sets.sort((a, b) => (a.info.at !== b.info.at ? b.info.at - a.info.at : a.info.timestamp < b.info.timestamp ? 1 : -1));
  for (const type of BACKUP_TYPES) {
    const first = sets.find((set) => set.info.type === type);
    if (first) first.info.isLatest = true;
  }

  return { sets, otherBytes, otherCount, totalBytes };
}

export function buildBackupListPayload(
  scan: BackupScan,
  extras: {
    diskFreeBytes: number | null;
    busy: boolean;
    retention: { dailyKeep: number; upgradeKeep: number };
  },
): BackupListPayload {
  return {
    backups: scan.sets.map((set) => ({
      type: set.info.type,
      timestamp: set.info.timestamp,
      at: set.info.at,
      bytes: set.info.bytes,
      files: set.info.files.map((file) => ({ ...file })),
      isLatest: set.info.isLatest,
    })),
    otherBytes: scan.otherBytes,
    otherCount: scan.otherCount,
    totalBytes: scan.totalBytes,
    diskFreeBytes: extras.diskFreeBytes,
    busy: extras.busy,
    retention: extras.retention,
  };
}

function assertContainedRealPath(rootDir: string, target: string): void {
  const realRoot = realpathOf(rootDir);
  const realTarget = realpathOf(target);
  if (!realRoot || !realTarget || !isPathInside(realRoot, realTarget) || realTarget === realRoot) {
    throw new BackupDeleteError('备份路径不在备份目录内，已拒绝删除', 'backup_unsafe_path', 400);
  }
}

/**
 * Delete an enumerated set without ever following a symlink. Throws (touching nothing that was not verified)
 * if a symlink appears inside the targets. Used by both the HTTP API and space-protection cleanup.
 */
export function removeScannedSetFiles(set: ScannedBackupSet): { removedBytes: number; removedFiles: number; names: string[] } {
  const expectedParent = set.dirPath
    ? path.dirname(set.dirPath)
    : set.filePaths[0]
      ? path.dirname(set.filePaths[0])
      : '';
  if (!expectedParent) {
    throw new BackupDeleteError('这份备份没有可删除的文件', 'backup_not_found', 404);
  }

  if (set.dirPath) {
    // Pre-import directory: walk with `lstat` first so a symlink anywhere aborts before any deletion.
    const stack = [set.dirPath];
    while (stack.length > 0) {
      const current = stack.pop()!;
      for (const child of readdirOrEmpty(current)) {
        const childFull = path.join(current, child.name);
        const st = lstatOrUndefined(childFull);
        if (!st || st.isSymbolicLink()) {
          throw new BackupDeleteError('备份中包含符号链接或无法确认的文件，已拒绝删除', 'backup_symlink', 400);
        }
        if (st.isDirectory()) stack.push(childFull);
      }
    }
    assertContainedRealPath(expectedParent, set.dirPath);
    return removeTreeNoFollow(set.dirPath);
  }

  // Flat daily / upgrade files: re-check each with `lstat` right before unlink.
  let removedBytes = 0;
  let removedFiles = 0;
  const names: string[] = [];
  for (const filePath of set.filePaths) {
    if (path.dirname(filePath) !== expectedParent) {
      throw new BackupDeleteError('备份文件路径越界，已拒绝删除', 'backup_unsafe_path', 400);
    }
    const st = lstatOrUndefined(filePath);
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new BackupDeleteError('备份中包含符号链接或非普通文件，已拒绝删除', 'backup_symlink', 400);
    }
    assertContainedRealPath(expectedParent, filePath);
    fs.unlinkSync(filePath);
    removedBytes += st.size;
    removedFiles += 1;
    names.push(path.basename(filePath));
  }
  return { removedBytes, removedFiles, names };
}

/** Recursive removal that only ever calls `unlinkSync` on non-directories and `rmdirSync` on directories. */
function removeTreeNoFollow(dir: string): { removedBytes: number; removedFiles: number; names: string[] } {
  let removedBytes = 0;
  let removedFiles = 0;
  const names: string[] = [];
  for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, child.name);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new BackupDeleteError('删除过程中发现符号链接，已停止', 'backup_symlink', 400);
    }
    if (st.isDirectory()) {
      const sub = removeTreeNoFollow(full);
      removedBytes += sub.removedBytes;
      removedFiles += sub.removedFiles;
      names.push(...sub.names);
    } else {
      fs.unlinkSync(full);
      removedBytes += st.size;
      removedFiles += 1;
      names.push(child.name);
    }
  }
  fs.rmdirSync(dir);
  return { removedBytes, removedFiles, names };
}

/**
 * Delete one whole backup set matched by server-side enumeration, never by a client-supplied path.
 * Refuses path traversal, symlinks, unknown identifiers and sets that vanished since listing.
 */
export function deleteBackupSet(options: {
  dataDir: string;
  type: unknown;
  timestamp: unknown;
}): { type: BackupType; timestamp: string; removedBytes: number; removedFiles: number } {
  const { type, timestamp } = parseBackupSelector(options.type, options.timestamp);
  const rootDir = path.resolve(options.dataDir);
  const backupsRoot = path.join(rootDir, 'backups');
  const backupsStat = lstatOrUndefined(backupsRoot);
  if (backupsStat?.isSymbolicLink()) {
    throw new BackupDeleteError('backups 目录是符号链接，拒绝删除备份', 'backup_symlink', 400);
  }

  const scan = scanBackups(rootDir);
  const found = scan.sets.find((set) => set.info.type === type && set.info.timestamp === timestamp);

  // Even when no deletable set matched, a symlink sitting at a matching backup name is called out explicitly.
  if (!found || type !== 'import') {
    const searchDir = type === 'daily' ? path.join(backupsRoot, 'daily') : backupsRoot;
    const dirStat = lstatOrUndefined(searchDir);
    if (dirStat?.isSymbolicLink()) {
      throw new BackupDeleteError('备份目录是符号链接，拒绝删除', 'backup_symlink', 400);
    }
    for (const entry of readdirOrEmpty(searchDir)) {
      if (!entry.name.includes(timestamp)) continue;
      const st = lstatOrUndefined(path.join(searchDir, entry.name));
      if (st?.isSymbolicLink()) {
        throw new BackupDeleteError('该备份标识对应符号链接，拒绝删除', 'backup_symlink', 400);
      }
    }
  }

  if (!found) {
    throw new BackupDeleteError('没有找到这份备份（标识未知或已被清理）', 'backup_not_found', 404);
  }

  const removed = removeScannedSetFiles(found);
  log.info(`备份删除：已删除 ${type} 备份 ${timestamp}（${removed.removedFiles} 项，${removed.removedBytes} 字节）`);
  return { type, timestamp, removedBytes: removed.removedBytes, removedFiles: removed.removedFiles };
}
function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * True while an upgrade pipeline is still running, read straight from `<dataDir>/upgrade-status.json`
 * (no `src/cli` import: server/runtime code must not depend on CLI modules).
 *
 * An unfinished report only counts when its pid is alive (or, before a pid is recorded, it is very recent)
 * and its last activity (`heartbeatAt` / `startedAt`) is within the 45-minute staleness window — a power-cut
 * leftover `finished: false` never blocks backup management forever.
 */
export function isUpgradeInProgress(
  dataDir: string,
  now: number = Date.now(),
  pidAlive: (pid: number) => boolean = defaultPidAlive,
): boolean {
  try {
    const file = path.join(path.resolve(dataDir), 'upgrade-status.json');
    if (!fs.existsSync(file)) return false;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || raw.finished !== false) return false;
    const startedAt = typeof raw.startedAt === 'number' ? raw.startedAt : 0;
    const heartbeatAt = typeof raw.heartbeatAt === 'number' ? raw.heartbeatAt : 0;
    const lastActivity = Math.max(startedAt, heartbeatAt);
    if (lastActivity <= 0 || now - lastActivity > STALE_UPGRADE_MS) return false;
    if (typeof raw.pid === 'number' && raw.pid > 0) {
      return pidAlive(raw.pid);
    }
    return now - lastActivity <= PIDLESS_UPGRADE_MS;
  } catch (error) {
    log.warn('读取 upgrade-status.json 失败，删除备份前按无升级处理', error);
    return false;
  }
}
