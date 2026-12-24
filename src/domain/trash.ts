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

/** Sidecar marker written atomically before purging DB rows for a trash entry. */
export const TRASH_PURGING_SUFFIX = '.purging';

/** The separator between id and stamp in a trash directory name. */
const TRASH_SEP = '--';

/** In-process guard so two overlapping sweeps never purge the same trash entry concurrently. */
const activePurges = new Set<string>();

/** `<id>--<stamp>`, plus the optional `-<n>` suffix `moveBotToTrash` adds when the name is taken. */
const TRASH_NAME_RE = new RegExp(
  `^(.+?)${TRASH_SEP}(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z)(?:-(\\d+))?$`,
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
  for (
    let suffix = 1;
    fs.existsSync(path.join(root, dirname)) || pathExistsStrict(trashPurgingMarkerPath(dirname, options));
    suffix += 1
  ) {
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

/** Raised when `trash/` exists (or cannot be stat'ed) and cannot be read; never leaks paths. */
export class TrashReadError extends Error {
  constructor(message = '无法读取回收站目录，请稍后重试或检查目录权限。', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'TrashReadError';
  }
}

/** Raised when restoring a trash entry whose permanent cleanup has already started. */
export class TrashPurgingError extends Error {
  constructor(readonly dirname: string) {
    super('这个回收站条目正在清除中，无法恢复。');
    this.name = 'TrashPurgingError';
  }
}

export type TrashPurgeClaim =
  | { status: 'claimed'; release: () => void }
  | { status: 'missing' }
  | { status: 'busy' };

function pathExistsStrict(target: string): boolean {
  return fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined;
}

export function trashPurgingMarkerPath(dirname: string, options: TrashOptions = {}): string {
  return path.join(trashRoot(options), `${dirname}${TRASH_PURGING_SUFFIX}`);
}

function activePurgeKey(dirname: string, options: TrashOptions = {}): string {
  return path.resolve(trashPurgingMarkerPath(dirname, options));
}

function isTrashEntryActivelyPurging(dirname: string, options: TrashOptions = {}): boolean {
  return activePurges.has(activePurgeKey(dirname, options));
}

export function isTrashEntryPurging(dirname: string, options: TrashOptions = {}): boolean {
  return isSafeTrashName(dirname) && pathExistsStrict(trashPurgingMarkerPath(dirname, options));
}

function isPurgingMarkerName(name: string): boolean {
  return name.endsWith(TRASH_PURGING_SUFFIX) && parseTrashName(name.slice(0, -TRASH_PURGING_SUFFIX.length)) !== undefined;
}

function parseTrashedBotId(name: string): string | undefined {
  if (name === 'uploads' || name === 'extensions') return undefined;
  const base = name.endsWith(TRASH_PURGING_SUFFIX) ? name.slice(0, -TRASH_PURGING_SUFFIX.length) : name;
  return parseTrashName(base)?.botId;
}

/**
 * Read raw entry names in `trash/` strictly: ENOENT returns `undefined`, while any other
 * stat/readdir failure throws `TrashReadError` so callers fail closed.
 */
function readTrashNamesStrict(options: TrashOptions = {}): string[] | undefined {
  const root = trashRoot(options);
  let stat: fs.BigIntStats | undefined;
  try {
    stat = fs.statSync(root, { bigint: true, throwIfNoEntry: false });
  } catch (error) {
    throw new TrashReadError(undefined, { cause: error });
  }
  if (!stat) return undefined;
  if (!stat.isDirectory()) {
    throw new TrashReadError(undefined, { cause: new Error('trash root is not a directory') });
  }
  try {
    return fs.readdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new TrashReadError(undefined, { cause: error });
  }
}

function trashEntrySuffix(dirname: string): number {
  const match = TRASH_NAME_RE.exec(dirname);
  return match?.[3] ? Number(match[3]) : 0;
}

function compareTrashRecency(a: TrashEntry, b: TrashEntry): number {
  return (
    a.deletedAt - b.deletedAt ||
    trashEntrySuffix(a.dirname) - trashEntrySuffix(b.dirname) ||
    a.dirname.localeCompare(b.dirname)
  );
}

/**
 * Read bot IDs reserved in `trash/` (including entries marked `.purging`).
 * Missing `trash/` (ENOENT) is empty; any other error throws `TrashReadError`.
 */
export function readTrashedBotIds(options: TrashOptions = {}): Set<string> {
  const names = readTrashNamesStrict(options);
  if (!names) return new Set();
  const ids = new Set<string>();
  for (const name of names) {
    const botId = parseTrashedBotId(name);
    if (botId) ids.add(botId);
  }
  return ids;
}

/**
 * Strictly check whether `trash/` contains another entry for the same `botId` deleted later than `entry`
 * (same-millisecond collisions break ties by numeric `-<n>` suffix, then dirname).
 * Non-ENOENT read errors throw `TrashReadError` so callers fail closed instead of deleting data.
 */
export function hasNewerTrashEntry(entry: TrashEntry, options: TrashOptions = {}): boolean {
  const names = readTrashNamesStrict(options);
  if (!names) return false;
  for (const name of names) {
    if (name === 'uploads' || name === 'extensions' || name === entry.dirname) continue;
    if (isPurgingMarkerName(name)) continue;
    const other = parseTrashName(name);
    if (!other || other.botId !== entry.botId) continue;
    if (compareTrashRecency(other, entry) > 0) return true;
  }
  return false;
}

/**
 * Atomically claim a trash entry for DB/directory cleanup via a persistent `.purging` sidecar marker.
 *
 * The marker stays on disk after `release()` so crashes, deferred runs, and failures keep blocking restore
 * (and keep reserving the bot ID) until `pruneTrash` removes the entry and marker together.
 */
export function claimTrashEntryForPurge(dirname: string, options: TrashOptions = {}): TrashPurgeClaim {
  if (!isSafeTrashName(dirname)) return { status: 'missing' };
  const source = path.join(trashRoot(options), dirname);
  const marker = trashPurgingMarkerPath(dirname, options);
  const key = activePurgeKey(dirname, options);
  if (activePurges.has(key)) return { status: 'busy' };
  if (!pathExistsStrict(source)) return { status: 'missing' };
  let created = false;
  try {
    const fd = fs.openSync(marker, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${Date.now()}\n`);
      fs.fsyncSync(fd);
    } catch (error) {
      fs.closeSync(fd);
      fs.rmSync(marker, { force: true });
      throw error;
    }
    fs.closeSync(fd);
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // Existing marker belongs to a previous crashed/deferred/failed purge (not active in this process).
    if (!pathExistsStrict(source)) return { status: 'missing' };
  }
  if (created && !pathExistsStrict(source)) {
    fs.rmSync(marker, { force: true });
    return { status: 'missing' };
  }
  activePurges.add(key);
  let released = false;
  return {
    status: 'claimed',
    release: () => {
      if (released) return;
      released = true;
      activePurges.delete(key);
    },
  };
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
    if (isPurgingMarkerName(name)) continue;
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

/** Move `trash/<dirname>` back to `bots/<id>`. Throws (never overwrites) when the id is taken or purging. */
export function restoreFromTrash(dirname: string, options: TrashOptions = {}): TrashEntry {
  if (!isSafeTrashName(dirname)) throw new TrashEntryNotFoundError(dirname);
  const entry = parseTrashName(dirname);
  if (!entry) throw new TrashEntryNotFoundError(dirname);
  const marker = trashPurgingMarkerPath(dirname, options);
  if (isTrashEntryActivelyPurging(dirname, options) || pathExistsStrict(marker)) {
    throw new TrashPurgingError(dirname);
  }
  const source = path.join(trashRoot(options), dirname);
  if (!pathExistsStrict(source)) throw new TrashEntryNotFoundError(dirname);
  const target = path.join(botsRoot(options), entry.botId);
  if (pathExistsStrict(target)) throw new TrashRestoreConflictError(entry.botId);
  ensureDir(botsRoot(options));
  try {
    fs.renameSync(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new TrashEntryNotFoundError(dirname);
    throw error;
  }
  // Cross-process guard: if a purge marker appeared between the check and rename, roll back and refuse.
  if (isTrashEntryActivelyPurging(dirname, options) || pathExistsStrict(marker)) {
    try {
      fs.renameSync(target, source);
    } catch (rollbackError) {
      log.error(`回收站恢复回滚失败：${dirname}`, rollbackError);
    }
    throw new TrashPurgingError(dirname);
  }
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
  return listTrash(options).filter((entry) => isExpired(entry, cutoff) || isTrashEntryPurging(entry.dirname, options));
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

function sweepOrphanPurgingMarkers(options: TrashOptions): void {
  const root = trashRoot(options);
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (!isPurgingMarkerName(name)) continue;
    const base = name.slice(0, -TRASH_PURGING_SUFFIX.length);
    if (isTrashEntryActivelyPurging(base, options)) continue;
    const source = path.join(root, base);
    const marker = path.join(root, name);
    try {
      if (pathExistsStrict(source)) continue;
      fs.rmSync(marker, { force: true });
      log.info(`回收站：清理孤立的清理标记 ${name}`);
    } catch (error) {
      log.warn(`回收站：清理孤立的清理标记 ${name} 失败，下次再试`, error);
    }
  }
}

export function pruneTrash(options: TrashPruneOptions = {}): TrashPruneResult {
  const cutoff = trashCutoff(options);
  const retentionDays = options.retentionDays ?? TRASH_RETENTION_DAYS;
  const result: TrashPruneResult = { removed: [], kept: 0, removedBytes: 0 };
  for (const entry of listTrash(options)) {
    const purging = isTrashEntryPurging(entry.dirname, options);
    if ((!isExpired(entry, cutoff) && !purging) || (options.filter !== undefined && !options.filter(entry))) {
      result.kept += 1;
      continue;
    }
    if (isTrashEntryActivelyPurging(entry.dirname, options)) {
      result.kept += 1;
      continue;
    }
    const dir = path.join(trashRoot(options), entry.dirname);
    try {
      const bytes = directoryBytes(dir);
      fs.rmSync(dir, { recursive: true, force: true });
      if (purging) fs.rmSync(trashPurgingMarkerPath(entry.dirname, options), { force: true });
      result.removed.push(entry.dirname);
      result.removedBytes += bytes;
      log.info(
        `回收站：删除 ${entry.dirname}（删除于 ${entry.stamp}，超过 ${retentionDays} 天保留期，释放 ${bytes} 字节）`,
      );
    } catch (error) {
      log.warn(`回收站：删除 ${entry.dirname} 失败，下次再试`, error);
    }
  }
  sweepOrphanPurgingMarkers(options);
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
