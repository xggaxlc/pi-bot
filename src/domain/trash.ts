import fs from 'node:fs';
import path from 'node:path';
import { PATHS, ensureDir } from '../config.js';
import { createLogger } from '../log.js';
import { fsStamp } from '../util/files.js';

const log = createLogger('trash');

/**
 * Deleted bots go to `<data>/trash/`, not to `rm -rf` (G-5, D152).
 *
 * A bot directory is a persona plus its uploads; deleting it is trivially recoverable by hand only while the
 * bytes still exist somewhere. Moving is a single `rename` inside one filesystem (no copy, so a full disk
 * cannot produce half a bot), and the daily maintenance pass deletes what outlives the retention window.
 *
 * Name format: `<botId>--<fsStamp>`, i.e. `bots-7f3a--2026-11-12T03-00-00-000Z`. The stamp is parsed back out
 * of the *name* — never the directory mtime — because a `cp -a`, a restore, or a tar round trip rewrites mtimes.
 */
export const TRASH_DIRNAME = 'trash';

/** How long a deleted bot stays recoverable. `MaintenanceService` enforces it (see `pruneTrash`). */
export const TRASH_RETENTION_DAYS = 7;

/** The separator between id and stamp in a trash directory name. */
const TRASH_SEP = '--';

/** `<id>--<stamp>`, plus the optional `-<n>` suffix `moveBotToTrash` adds when the name is taken. */
const TRASH_NAME_RE = new RegExp(
  `^(.+?)${TRASH_SEP}(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z)(?:-\\d+)?$`,
);

export interface TrashEntry {
  /** The directory name under `trash/` — the handle the restore API takes. Never an absolute path. */
  dirname: string;
  botId: string;
  /** `2026-11-12T03-00-00-000Z`, the deletion time, from the directory name. */
  stamp: string;
  /** `stamp` parsed back to epoch ms, so retention and sorting never look at mtimes. */
  deletedAt: number;
}

export interface TrashOptions {
  /** Data directory; defaults to `PATHS.data`. Tests pass a temp dir. */
  dataDir?: string;
}

function dataDirOf(options: TrashOptions = {}): string {
  return options.dataDir ?? PATHS.data;
}

export function trashRoot(options: TrashOptions = {}): string {
  return path.join(dataDirOf(options), TRASH_DIRNAME);
}

/** `bots/` under the same data directory (`botDir()` in `config.ts` is pinned to `PATHS`, tests need a temp dir). */
function botsRoot(options: TrashOptions = {}): string {
  return path.join(dataDirOf(options), 'bots');
}

/**
 * A bot id that is safe to use as one path segment.
 *
 * `store.assertBotId` already rejects `/`; this is the belt-and-braces check on the *delete* path, where a bad
 * id would mean `rename(bots/../../etc, trash/...)`. Empty, `.`, `..` and anything with a separator is out.
 */
export function isSafeBotId(id: string): boolean {
  if (!id || id === '.' || id === '..') return false;
  if (id.includes('/') || id.includes('\\') || id.includes('\0')) return false;
  return path.basename(id) === id;
}

/** A trash directory name is one path segment, and must parse as `<id>--<stamp>`. */
export function isSafeTrashName(name: string): boolean {
  if (!name || name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false;
  return path.basename(name) === name && TRASH_NAME_RE.test(name);
}

export function parseTrashName(name: string): TrashEntry | undefined {
  const match = TRASH_NAME_RE.exec(name);
  if (!match) return undefined;
  const [, botId, stamp] = match;
  if (!botId || !stamp || !isSafeBotId(botId)) return undefined;
  const deletedAt = Date.parse(stamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z'));
  if (!Number.isFinite(deletedAt)) return undefined;
  return { dirname: name, botId, stamp, deletedAt };
}

/**
 * Move `bots/<id>` to `trash/<id>--<stamp>`.
 *
 * A failure throws and leaves the bot where it was: the route turns that into a 500 and nothing is lost. The
 * one thing that must never happen here is a copy-then-delete fallback — a copy that dies halfway leaves two
 * half-bots and no way to tell which one is real.
 */
export function moveBotToTrash(
  botId: string,
  options: TrashOptions & { now?: () => number } = {},
): TrashEntry {
  if (!isSafeBotId(botId)) throw new Error(`Bot ID 不合法，拒绝删除：${botId}`);
  const source = path.join(botsRoot(options), botId);
  if (!fs.existsSync(source)) throw new Error(`Bot 目录不存在：${botId}`);
  const root = ensureDir(trashRoot(options));
  const stamp = fsStamp((options.now ?? Date.now)());
  // Two deletes of the same id in one millisecond is not a real scenario; a leftover from a crashed run is.
  // Pick the next free suffix instead of overwriting a directory that may still hold a recoverable bot.
  let dirname = `${botId}${TRASH_SEP}${stamp}`;
  for (let suffix = 1; fs.existsSync(path.join(root, dirname)); suffix += 1) {
    if (suffix > 100) throw new Error(`回收站里已有太多同名条目：${botId}`);
    dirname = `${botId}${TRASH_SEP}${stamp}-${suffix}`;
  }
  fs.renameSync(source, path.join(root, dirname));
  const entry = parseTrashName(dirname);
  if (!entry) {
    // Renamed already, so undo rather than leave a directory nothing can read back.
    fs.renameSync(path.join(root, dirname), source);
    throw new Error(`回收站目录名不合法：${dirname}`);
  }
  log.info(`Bot ${botId} 已移入回收站：${dirname}（保留 ${TRASH_RETENTION_DAYS} 天）`);
  return entry;
}

/** Everything currently in `trash/`, newest first. Unparsable entries are skipped, not deleted. */
export function listTrash(options: TrashOptions = {}): TrashEntry[] {
  const root = trashRoot(options);
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const entries: TrashEntry[] = [];
  for (const name of names) {
    const entry = parseTrashName(name);
    if (entry) entries.push(entry);
    else log.warn(`回收站里有一个无法解析的目录，忽略：${name}`);
  }
  return entries.sort((a, b) => b.deletedAt - a.deletedAt || a.dirname.localeCompare(b.dirname));
}

/** Refuse to restore over an existing bot: `bots/<id>` wins, never the trash copy. */
export class TrashRestoreConflictError extends Error {
  constructor(readonly botId: string) {
    super(`Bot「${botId}」已存在，不能从回收站恢复并覆盖`);
    this.name = 'TrashRestoreConflictError';
  }
}

export class TrashEntryNotFoundError extends Error {
  constructor(readonly dirname: string) {
    super(`回收站里没有这一项：${dirname}`);
    this.name = 'TrashEntryNotFoundError';
  }
}

/** Move `trash/<dirname>` back to `bots/<id>`. Throws (never overwrites) when the id is taken. */
export function restoreFromTrash(dirname: string, options: TrashOptions = {}): TrashEntry {
  if (!isSafeTrashName(dirname)) throw new TrashEntryNotFoundError(dirname);
  const entry = parseTrashName(dirname);
  if (!entry) throw new TrashEntryNotFoundError(dirname);
  const source = path.join(trashRoot(options), dirname);
  if (!fs.existsSync(source)) throw new TrashEntryNotFoundError(dirname);
  const target = path.join(botsRoot(options), entry.botId);
  if (fs.existsSync(target)) throw new TrashRestoreConflictError(entry.botId);
  ensureDir(botsRoot(options));
  fs.renameSync(source, target);
  log.info(`已从回收站恢复 Bot ${entry.botId}：${dirname}`);
  return entry;
}

export interface TrashPruneResult {
  removed: string[];
  kept: number;
  removedBytes: number;
}

/**
 * Delete trash entries older than `retentionDays`, by the stamp in the name.
 *
 * A failure on one entry is reported and the rest continue: a read-only entry must not keep the other
 * expired bots on disk forever.
 */
export function trashCutoff(
  options: TrashOptions & { now?: () => number; retentionDays?: number } = {},
): number {
  const now = options.now ? options.now() : Date.now();
  const retentionDays = options.retentionDays ?? TRASH_RETENTION_DAYS;
  return now - retentionDays * 24 * 60 * 60 * 1000;
}

/** 过期判据只有这一处：名字里的 stamp（不是 mtime）早于 / 等于 `cutoff`。 */
function isExpired(entry: TrashEntry, cutoff: number): boolean {
  return entry.deletedAt <= cutoff;
}

/**
 * 已经过期、下一轮会被 `pruneTrash()` 删掉的条目（R-17 段 2 / D204）。
 *
 * 为什么要在删目录**之前**单独取一遍：过期清理现在要「目录 + 库行」一起处理，而库行那一步需要 `botId`
 * 与删除时间（`deletedAt`），`pruneTrash()` 只回目录名。判据与 `pruneTrash()` 共用同一个 `cutoff`。
 */
export function expiredTrashEntries(
  options: TrashOptions & { now?: () => number; retentionDays?: number } = {},
): TrashEntry[] {
  const cutoff = trashCutoff(options);
  return listTrash(options).filter((entry) => isExpired(entry, cutoff));
}

export interface TrashPruneOptions extends TrashOptions {
  now?: () => number;
  retentionDays?: number;
  /**
   * 收窄候选（R-17 段 2 / D204）：返回 `false` 的条目不删，记进 `kept`。
   *
   * 调用方用它把「库行这一轮没处理完」的条目留在原处当重试的令牌——目录一旦删了，库行就再也没有第二次机会。
   */
  filter?: (entry: TrashEntry) => boolean;
}

export function pruneTrash(options: TrashPruneOptions = {}): TrashPruneResult {
  const cutoff = trashCutoff(options);
  const retentionDays = options.retentionDays ?? TRASH_RETENTION_DAYS;
  const result: TrashPruneResult = { removed: [], kept: 0, removedBytes: 0 };
  for (const entry of listTrash(options)) {
    if (!isExpired(entry, cutoff) || (options.filter !== undefined && !options.filter(entry))) {
      result.kept += 1;
      continue;
    }
    const dir = path.join(trashRoot(options), entry.dirname);
    try {
      const bytes = directoryBytes(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      result.removed.push(entry.dirname);
      result.removedBytes += bytes;
      log.info(
        `回收站：删除 ${entry.dirname}（删除于 ${entry.stamp}，超过 ${retentionDays} 天保留期，释放 ${bytes} 字节）`,
      );
    } catch (error) {
      log.warn(`回收站：删除 ${entry.dirname} 失败，下次再试`, error);
    }
  }
  return result;
}

/** Recursive size of a directory; `0` when it cannot be read (the caller only logs it). */
export function directoryBytes(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += directoryBytes(file);
    } else if (entry.isFile()) {
      try {
        total += fs.statSync(file).size;
      } catch {
        /* vanished under us */
      }
    }
  }
  return total;
}

const EXT_TRASH_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Prune `<data>/trash/extensions/<YYYY-MM-DD>/` directories whose date is strictly older than
 * `retentionDays` (default 7 days). Ignores symlinks and non-date directory names.
 */
export function pruneExtensionTrash(
  options: TrashOptions & { now?: () => number; retentionDays?: number } = {},
): TrashPruneResult {
  const cutoff = trashCutoff(options);
  const retentionDays = options.retentionDays ?? TRASH_RETENTION_DAYS;
  const root = path.join(trashRoot(options), 'extensions');
  const result: TrashPruneResult = { removed: [], kept: 0, removedBytes: 0 };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!EXT_TRASH_DATE_RE.test(entry.name)) {
      result.kept += 1;
      continue;
    }
    const dayEndMs = Date.parse(`${entry.name}T23:59:59.999Z`);
    if (!Number.isFinite(dayEndMs) || dayEndMs > cutoff) {
      result.kept += 1;
      continue;
    }
    const dir = path.join(root, entry.name);
    try {
      const bytes = directoryBytes(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      result.removed.push(`extensions/${entry.name}`);
      result.removedBytes += bytes;
      log.info(`扩展回收站：删除 ${entry.name}（超过 ${retentionDays} 天保留期，释放 ${bytes} 字节）`);
    } catch (error) {
      log.warn(`扩展回收站：删除 ${entry.name} 失败，下次再试`, error);
    }
  }
  return result;
}
