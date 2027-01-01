import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger } from '../../log.js';
import { DEFAULT_UPGRADE_BACKUP_KEEP } from '../../contracts/backup.js';

const log = createLogger('upgrade-guard');

/** Default backup sets kept in `<dataDir>/backups`; shares the `backup.upgradeKeep` setting default (1). */
export const BACKUP_KEEP = DEFAULT_UPGRADE_BACKUP_KEEP;

/** The databases that hold state nothing can rebuild. `memory.db` is an index and is rebuilt on demand. */
export const BACKUP_TARGETS = ['bot.db', 'runtime.db', 'kernel-plugins.db', 'entry-telemetry.db'] as const;

/** Extensions `KernelStorageService.openDb` accepts (`DB_FILENAME_RE` in `kernel/storage-service.ts`). */
export const PLUGIN_DB_RE = /\.(?:db|sqlite|sqlite3)$/;
/** SQLite's 16-byte file header; a plugin may keep any other file under its `plugin-data/<id>/` directory. */
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

/** Whether `file` starts with SQLite's magic header; short or unreadable files are not databases. */
function hasSqliteHeader(file: string): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const header = Buffer.alloc(SQLITE_HEADER.length);
      const read = fs.readSync(fd, header, 0, header.length, 0);
      return read === header.length && header.equals(SQLITE_HEADER);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Plugin-owned databases live at `plugin-data/<pluginId>/<name>.{db,sqlite,sqlite3}` (`ctx.storage.openDb`), each
 * with state nothing can rebuild — e.g. the Feishu tables that moved out of `bot.db`. Discovered at backup time, so
 * a plugin database is covered without having to be listed in `BACKUP_TARGETS` or `DAILY_BACKUP_TARGETS`.
 */
export function discoverPluginDataTargets(dataDir: string): string[] {
  const root = path.join(dataDir, 'plugin-data');
  let plugins: fs.Dirent[];
  try {
    plugins = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const targets: string[] = [];
  for (const plugin of plugins.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!plugin.isDirectory()) continue;
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(path.join(root, plugin.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
      // `-wal` / `-shm` sidecars and symlinks are not databases; `VACUUM INTO` reads the live file through SQLite.
      if (!file.isFile() || !PLUGIN_DB_RE.test(file.name)) continue;
      const target = `plugin-data/${plugin.name}/${file.name}`;
      if (!hasSqliteHeader(path.join(root, plugin.name, file.name))) {
        // A plugin can put anything under its data directory; a non-SQLite file must not make every backup fail
        // (which would block upgrades forever). A real but corrupt SQLite file still reaches `VACUUM INTO`.
        log.warn(`skipping plugin database ${target}: no SQLite header`);
        continue;
      }
      targets.push(target);
    }
  }
  return targets;
}

/** The default upgrade backup set: `BACKUP_TARGETS` plus every plugin database currently under `plugin-data/`. */
export function resolveBackupTargets(dataDir: string): string[] {
  return [...BACKUP_TARGETS, ...discoverPluginDataTargets(dataDir)];
}

export interface BackupFile {
  target: string;
  file: string;
  bytes: number;
}

export interface BackupReport {
  /** `backups/` under the data directory. */
  dir: string;
  /** Timestamp tag shared by every file of one backup set (`2026-11-11T10-20-30-123Z`). */
  stamp: string;
  files: BackupFile[];
  /** Files removed by the retention pass of *this* run, oldest first. */
  removed: string[];
  /** How many backup sets are kept, this one included. */
  kept: number;
}

export interface BackupOptions {
  dataDir: string;
  /**
   * Where the copies go. Defaults to `<dataDir>/backups` (the upgrade backups). The daily pass passes
   * `<dataDir>/backups/daily` so the two retention policies cannot delete each other's files (`pruneBackups`
   * scans the whole directory it is given by timestamp tag).
   */
  dir?: string;
  /** Databases to back up; defaults to `resolveBackupTargets(dataDir)` (the static set plus `plugin-data/<id>/<name>.{db,sqlite,sqlite3}`). Missing files are skipped, not fatal. */
  targets?: readonly string[];
  /** Backup sets to keep, this one included. */
  keep?: number;
  /** Clock; tests pass a fixed one to make the timestamp tag deterministic. */
  now?: () => number;
  /**
   * Verification seam: tests inject a failure to prove the pipeline aborts before `git merge`.
   *
   * Production verification is the child's own `PRAGMA integrity_check` (see `vacuumIntoInChild`, G-36): running it
   * here as well would put the multi-hundred-millisecond scan of a large copy back on the main thread, i.e. undo the
   * whole point of moving the copy out. When this hook is provided it runs after the child and its verdict wins.
   */
  verify?: (file: string) => { ok: boolean; error?: string };
  /**
   * The copy step of one database: `VACUUM INTO` + `integrity_check` in a child process (G-36). A seam for tests,
   * which must not pay for a spawn per database.
   */
  vacuum?: (source: string, target: string) => Promise<VacuumCopy>;
  /** Same seam for `backupDatabasesSync`. Defaults to `vacuumIntoInChildSync`. */
  vacuumSync?: (source: string, target: string) => VacuumCopy;
  /**
   * Remove the files this run already wrote when it aborts.
   *
   * Off for the upgrade path on purpose: a corrupt upgrade backup is kept so a human can look at *how* it is
   * corrupt (`upgrade-guard.test.ts` pins that). On for the daily pass, where nobody inspects the directory and a
   * dead file would keep occupying one of the seven retention slots.
   */
  cleanupOnFailure?: boolean;
}

export interface BackupVerifyResult {
  ok: boolean;
  error?: string;
}

/**
 * What the copy step reports back: the size of the copy and SQLite's own verdict on it.
 */
export interface VacuumCopy {
  bytes: number;
  /** `PRAGMA integrity_check` verdict from the child; `'ok'` when the copy is restorable. */
  integrity?: string;
}

export function resolveDataDir(explicit?: string): string {
  if (explicit?.trim()) return path.resolve(explicit);
  const fromEnv = process.env.PI_BOT_DATA?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), '.pi-bot');
}

/** `2026-11-11T10-20-30-123Z` — sortable, filename-safe, and readable in a directory listing. */
export function backupStamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

const STAMP_RE = /^(.+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.db$/;


export interface VerifyChildOptions {
  signal?: AbortSignal;
  /** Test seam to observe the spawned verification child PID. */
  onSpawn?: (pid: number) => void;
}

export interface BackupVerifyFileOutcome {
  target: string;
  file: string;
  ok: boolean;
  error?: string;
  durationMs: number;
}

export interface BackupRoundVerifyOutcome {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
  checked: BackupVerifyFileOutcome[];
  startedAt: number;
  finishedAt: number;
  durationMs: number;
}

export interface BackupVerifyTask {
  readonly startedAt: number;
  readonly promise: Promise<BackupRoundVerifyOutcome>;
  cancel(): Promise<void>;
}

export interface StartBackupVerificationOptions {
  /** Optional test hook invoked after the child check passes. */
  verify?: (file: string) => BackupVerifyResult;
  /** Optional seam replacing `verifyBackupInChild`. */
  verifyChild?: (file: string, options: VerifyChildOptions) => Promise<BackupVerifyResult>;
  /** Optional observer for the spawned verification child PID. */
  onSpawn?: (pid: number) => void;
  /** Clock for step timings (defaults to `Date.now`). */
  now?: () => number;
}

/** Delete backup sets beyond the newest `keep`; a set is every file sharing one timestamp tag. */
export function pruneBackups(dir: string, keep: number): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const stamps = new Set<string>();
  for (const name of entries) {
    const match = STAMP_RE.exec(name);
    if (match) stamps.add(match[2]!);
  }
  // Newest first: the tag is an ISO timestamp, so string order is time order.
  const ordered = [...stamps].sort().reverse();
  const doomed = new Set(ordered.slice(Math.max(0, keep)));
  const removed: string[] = [];
  for (const name of entries.sort()) {
    const match = STAMP_RE.exec(name);
    if (!match || !doomed.has(match[2]!)) continue;
    const file = path.join(dir, name);
    try {
      fs.rmSync(file, { force: true });
      removed.push(file);
    } catch (error) {
      log.warn(`removing the old backup ${file} failed`, error);
    }
  }
  return removed;
}
