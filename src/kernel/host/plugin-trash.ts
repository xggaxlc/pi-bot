import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../config.js';
import { createLogger } from '../../log.js';
import { moveDirectory } from './loader-utils.js';

const log = createLogger('kernel-plugin-trash');

const DAY_MS = 24 * 60 * 60 * 1000;

export const KERNEL_PLUGINS_TRASH_DIRNAME = 'kernel-plugins-trash';
export const KERNEL_PLUGINS_TRASH_RETENTION_DAYS = 7;

const DATE_DIR_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PLUGIN_TRASH_ITEM_STAMP_RE = /^.+?-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-\d+)?$/;

export interface MigrateKernelPluginsTrashOptions {
  dataDir?: string;
  legacyDir?: string;
  targetDir?: string;
}

export interface MigrateKernelPluginsTrashResult {
  migrated: number;
  skipped: number;
  removedLegacyDir: boolean;
}

export interface PruneKernelPluginsTrashOptions {
  dataDir?: string;
  trashDir?: string;
  retentionDays?: number;
  now?: () => number;
}

export interface PruneKernelPluginsTrashResult {
  removed: string[];
  skipped: number;
}

function resolveTargetTrashDir(dataDir: string | undefined, explicitDir: string | undefined): string {
  if (explicitDir) return explicitDir;
  if (dataDir) return path.join(dataDir, KERNEL_PLUGINS_TRASH_DIRNAME);
  return PATHS.kernelPluginsTrash;
}

function parseDateDirBounds(name: string): { startMs: number; endMs: number } | undefined {
  const match = DATE_DIR_RE.exec(name);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const startMs = Date.UTC(year, month - 1, day);
  const check = new Date(startMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return undefined;
  }
  return { startMs, endMs: Date.UTC(year, month - 1, day + 1) };
}

function parsePluginTrashItemStampMs(name: string): number | undefined {
  const match = PLUGIN_TRASH_ITEM_STAMP_RE.exec(name);
  const stamp = match?.[1];
  if (!stamp) return undefined;
  const iso = stamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z');
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  // Reject rolled-over calendar dates such as 2026-02-31.
  const datePart = iso.slice(0, 10);
  if (!parseDateDirBounds(datePart)) return undefined;
  return ms;
}

function lstatOrUndefined(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function removeDirIfEmpty(dir: string): boolean {
  try {
    if (fs.readdirSync(dir).length !== 0) return false;
    fs.rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

function moveEntrySafely(src: string, dest: string): 'moved' | 'skipped' {
  const srcStat = lstatOrUndefined(src);
  if (!srcStat) return 'skipped';
  if (srcStat.isSymbolicLink()) {
    log.warn(`内核插件回收目录迁移：跳过符号链接 ${src}`);
    return 'skipped';
  }
  const destStat = lstatOrUndefined(dest);
  if (!destStat) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    moveDirectory(src, dest);
    return 'moved';
  }
  log.warn(`内核插件回收目录迁移：目标已存在，跳过 ${src}`);
  return 'skipped';
}

/**
 * One-time, idempotent migration from legacy `<data>/trash/kernel-plugins` to `<data>/kernel-plugins-trash`.
 *
 * Only inspects and moves entries under `trash/kernel-plugins`; never touches sibling bot trash directories.
 * Never throws so startup and uninstall remain resilient.
 */
export function migrateLegacyKernelPluginsTrash(
  options: MigrateKernelPluginsTrashOptions = {},
): MigrateKernelPluginsTrashResult {
  const result: MigrateKernelPluginsTrashResult = { migrated: 0, skipped: 0, removedLegacyDir: false };
  const dataDir = options.dataDir ?? PATHS.data;
  const legacyDir = options.legacyDir ?? path.join(dataDir, 'trash', 'kernel-plugins');
  const targetDir = resolveTargetTrashDir(options.dataDir, options.targetDir);

  if (path.resolve(legacyDir) === path.resolve(targetDir)) return result;

  try {
    const legacyStat = lstatOrUndefined(legacyDir);
    if (!legacyStat) return result;
    if (legacyStat.isSymbolicLink() || !legacyStat.isDirectory()) {
      log.warn(`内核插件回收目录迁移：旧路径不是普通目录，已跳过：${legacyDir}`);
      result.skipped += 1;
      return result;
    }

    for (const entry of fs.readdirSync(legacyDir)) {
      const srcPath = path.join(legacyDir, entry);
      const destPath = path.join(targetDir, entry);
      try {
        const srcStat = lstatOrUndefined(srcPath);
        if (!srcStat) continue;
        if (srcStat.isSymbolicLink()) {
          log.warn(`内核插件回收目录迁移：跳过符号链接 ${srcPath}`);
          result.skipped += 1;
          continue;
        }
        const destStat = lstatOrUndefined(destPath);
        if (srcStat.isDirectory() && destStat && !destStat.isSymbolicLink() && destStat.isDirectory()) {
          for (const child of fs.readdirSync(srcPath)) {
            const moved = moveEntrySafely(path.join(srcPath, child), path.join(destPath, child));
            if (moved === 'moved') result.migrated += 1;
            else result.skipped += 1;
          }
          removeDirIfEmpty(srcPath);
          continue;
        }
        const moved = moveEntrySafely(srcPath, destPath);
        if (moved === 'moved') result.migrated += 1;
        else result.skipped += 1;
      } catch (error) {
        log.warn(`内核插件回收目录迁移：处理 ${srcPath} 失败，已跳过`, error);
        result.skipped += 1;
      }
    }

    result.removedLegacyDir = removeDirIfEmpty(legacyDir);
    if (result.migrated > 0 || result.removedLegacyDir) {
      log.info(
        `内核插件回收目录迁移：已将 ${result.migrated} 个条目从 ${legacyDir} 迁至 ${targetDir}` +
          (result.skipped > 0 ? `（跳过 ${result.skipped} 个）` : ''),
      );
    }
  } catch (error) {
    log.warn('内核插件回收目录迁移失败，下次重试', error);
  }
  return result;
}

/**
 * Remove expired entries from `<data>/kernel-plugins-trash/<YYYY-MM-DD>/<plugin-id>-<stamp>/`.
 *
 * Conservative by design:
 * - Only walks non-symlink `<YYYY-MM-DD>` date directories that parse to valid calendar dates.
 * - Only removes non-symlink child entries whose `<fsStamp>` suffix parses and is older than `retentionDays`.
 * - Removes empty date directories only when their entire UTC day is older than `retentionDays` (or just emptied).
 * - Never touches unrecognized directories or entries without a valid timestamp.
 */
export function pruneKernelPluginsTrash(
  options: PruneKernelPluginsTrashOptions = {},
): PruneKernelPluginsTrashResult {
  const result: PruneKernelPluginsTrashResult = { removed: [], skipped: 0 };
  const trashDir = resolveTargetTrashDir(options.dataDir, options.trashDir);
  const retentionDays = Math.max(1, options.retentionDays ?? KERNEL_PLUGINS_TRASH_RETENTION_DAYS);
  const now = options.now ? options.now() : Date.now();
  const cutoff = now - retentionDays * DAY_MS;

  const rootStat = lstatOrUndefined(trashDir);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return result;

  let dateEntries: string[];
  try {
    dateEntries = fs.readdirSync(trashDir);
  } catch (error) {
    log.warn('内核插件回收目录清理：读取根目录失败', error);
    return result;
  }

  for (const dateName of dateEntries) {
    const dateDir = path.join(trashDir, dateName);
    const dateStat = lstatOrUndefined(dateDir);
    if (!dateStat) continue;
    if (dateStat.isSymbolicLink() || !dateStat.isDirectory()) {
      result.skipped += 1;
      continue;
    }
    const bounds = parseDateDirBounds(dateName);
    if (!bounds) {
      result.skipped += 1;
      continue;
    }
    if (bounds.startMs >= cutoff) continue;

    let items: string[];
    try {
      items = fs.readdirSync(dateDir);
    } catch (error) {
      log.warn(`内核插件回收目录清理：读取 ${dateDir} 失败`, error);
      result.skipped += 1;
      continue;
    }

    let removedInDateDir = 0;
    for (const itemName of items) {
      const itemPath = path.join(dateDir, itemName);
      const itemStat = lstatOrUndefined(itemPath);
      if (!itemStat) continue;
      if (itemStat.isSymbolicLink()) {
        result.skipped += 1;
        continue;
      }
      const stampMs = parsePluginTrashItemStampMs(itemName);
      if (stampMs === undefined) {
        result.skipped += 1;
        continue;
      }
      if (stampMs >= cutoff) continue;
      try {
        fs.rmSync(itemPath, { recursive: true, force: true });
        result.removed.push(path.posix.join(dateName, itemName));
        removedInDateDir += 1;
      } catch (error) {
        log.warn(`内核插件回收目录清理：删除 ${itemPath} 失败，下次再试`, error);
        result.skipped += 1;
      }
    }

    if (removedInDateDir > 0 || bounds.endMs <= cutoff) {
      removeDirIfEmpty(dateDir);
    }
  }

  if (result.removed.length > 0) {
    log.info(`内核插件回收目录：清理了 ${result.removed.length} 个过期条目（保留 ${retentionDays} 天）`);
  }
  return result;
}
