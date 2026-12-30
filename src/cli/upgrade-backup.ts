import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../log.js';
import { DEFAULT_UPGRADE_BACKUP_KEEP } from '../contracts/backup.js';

const log = createLogger('upgrade-guard');

/** Default backup sets kept in `<dataDir>/backups`; shares the `backup.upgradeKeep` setting default (1). */
export const BACKUP_KEEP = DEFAULT_UPGRADE_BACKUP_KEEP;

/** The databases that hold state nothing can rebuild. `memory.db` is an index and is rebuilt on demand. */
export const BACKUP_TARGETS = ['bot.db', 'runtime.db', 'kernel-plugins.db', 'entry-telemetry.db'] as const;

/** Extensions `KernelStorageService.openDb` accepts (`DB_FILENAME_RE` in `kernel/storage-service.ts`). */
const PLUGIN_DB_RE = /\.(?:db|sqlite|sqlite3)$/;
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

/** `openDb()`'s read-only half, without the `config.ts` import; `busy_timeout` keeps us waiting on a writer. */
export function openReadOnly(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return db;
  } catch (error) {
    try {
      db.close();
    } catch (closeError) {
      log.warn(`close after a failed open of ${file} failed`, closeError);
    }
    throw error;
  }
}

/** Read-only verification mmap budget (2 GiB; SQLite automatically caps to its build/platform limit). */
const VERIFY_MMAP_SIZE_BYTES = 2 * 1024 * 1024 * 1024;

/** A verified, complete backup: the file opens and SQLite's own consistency check says `ok`. */
export function verifyBackupFile(file: string): BackupVerifyResult {
  let db: DatabaseSync | undefined;
  try {
    db = openReadOnly(file);
    db.exec(`PRAGMA mmap_size = ${VERIFY_MMAP_SIZE_BYTES}`);
    const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
    const verdict = String(row?.integrity_check ?? '');
    if (verdict !== 'ok') return { ok: false, error: `integrity_check 返回 ${verdict || '空'}` };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    try {
      db?.close();
    } catch (error) {
      log.warn(`closing the backup just verified failed`, error);
    }
  }
}

/**
 * The copy step, as a **short-lived child process** (G-36).
 *
 * `VACUUM INTO` reads and rewrites the whole database synchronously: on a 156.6 MB `bot.db` one call stopped the
 * event loop for **748.7 ms** (QA, dev box; the whole round was 766 ms against a 10 ms heartbeat). The daily pass
 * runs *inside the server*, so that pause was a pause of every chat request, every SSE stream and every `/health`
 * answer — and it grows with the file. The same work in a `node -e` child costs one spawn (~40 ms measured) and
 * leaves the main thread free.
 *
 * The child also runs `PRAGMA integrity_check` on the copy: verifying a 156 MB file synchronously in the parent
 * would bring the pause back through the other door. Size and verdict come back as one JSON line on stdout; a
 * failure comes back as stderr plus a non-zero exit code, and the message is kept verbatim so the user still sees
 * *why* (a read-only directory, a full disk, a database that is not a database).
 *
 * Paths are passed as arguments and never through a shell, so a data directory with a quote or a space in it is
 * just a path. The child inherits the environment, which is what makes `node:sqlite` available without any tsx or
 * repo path: it is a builtin of the same `process.execPath`.
 */
const VACUUM_CHILD_SOURCE = `
'use strict';
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const [source, target, mode] = process.argv.slice(1);
try {
  const quoted = "'" + String(target).replace(/'/g, "''") + "'";
  const from = new DatabaseSync(source, { readOnly: true });
  try {
    from.exec('PRAGMA busy_timeout = 5000');
    from.exec('VACUUM INTO ' + quoted);
  } finally {
    from.close();
  }
  const bytes = fs.statSync(target).size;
  if (mode === 'copy-only') {
    process.stdout.write(JSON.stringify({ bytes }));
  } else {
    const copy = new DatabaseSync(target, { readOnly: true });
    let integrity = '';
    try {
      copy.exec('PRAGMA mmap_size = ${VERIFY_MMAP_SIZE_BYTES}');
      const row = copy.prepare('PRAGMA integrity_check').get();
      integrity = row && row.integrity_check != null ? String(row.integrity_check) : '';
    } finally {
      copy.close();
    }
    process.stdout.write(JSON.stringify({ bytes, integrity }));
  }
} catch (error) {
  process.stderr.write(String((error && error.stack) || error));
  process.exitCode = 1;
}
`;

const VERIFY_CHILD_SOURCE = `
'use strict';
const { DatabaseSync } = require('node:sqlite');
const [target] = process.argv.slice(1);
try {
  const copy = new DatabaseSync(target, { readOnly: true });
  let integrity = '';
  try {
    copy.exec('PRAGMA busy_timeout = 5000');
    copy.exec('PRAGMA mmap_size = ${VERIFY_MMAP_SIZE_BYTES}');
    const row = copy.prepare('PRAGMA integrity_check').get();
    integrity = row && row.integrity_check != null ? String(row.integrity_check) : '';
  } finally {
    copy.close();
  }
  process.stdout.write(JSON.stringify({ integrity }));
} catch (error) {
  process.stderr.write(String((error && error.stack) || error));
  process.exitCode = 1;
}
`;

function spawnVacuumChild(source: string, target: string, mode: 'copy-and-verify' | 'copy-only'): Promise<VacuumCopy> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', VACUUM_CHILD_SOURCE, source, target, mode], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // No shell, no cwd dependency: both paths are absolute by the time they get here.
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      // Bounded: a stack trace from a broken file is not worth megabytes of memory.
      if (out.length < 64 * 1024) out += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (err.length < 8000) err += chunk.toString('utf8');
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      reject(new Error(`备份子进程启动失败（${error.code ?? 'unknown'}）：${error.message}`));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `VACUUM INTO 子进程失败（退出码 ${code ?? 'unknown'}）：${err.trim() || out.trim() || '没有输出'}`,
          ),
        );
        return;
      }
      try {
        const parsed = JSON.parse(out) as VacuumCopy;
        if (typeof parsed.bytes !== 'number') throw new Error('bytes missing');
        resolve(parsed);
      } catch {
        reject(new Error(`VACUUM INTO 子进程输出无法解析：${out.slice(0, 200) || '空'}`));
      }
    });
  });
}

/** Run `VACUUM INTO` + `integrity_check` for one database in a child process. See `VACUUM_CHILD_SOURCE`. */
export function vacuumIntoInChild(source: string, target: string): Promise<VacuumCopy> {
  return spawnVacuumChild(source, target, 'copy-and-verify');
}

/** Run `VACUUM INTO` only (no `integrity_check`) in a child process; pair with `verifyBackupInChild`. */
export function vacuumCopyOnlyInChild(source: string, target: string): Promise<VacuumCopy> {
  return spawnVacuumChild(source, target, 'copy-only');
}

export interface VerifyChildOptions {
  signal?: AbortSignal;
  /** Test seam to observe the spawned verification child PID. */
  onSpawn?: (pid: number) => void;
}

/**
 * Run `PRAGMA mmap_size` + `PRAGMA integrity_check` on one backup file in a short-lived child process.
 * Resolves (never rejects) with `{ ok, error }`; aborting `signal` kills the child and waits for it to exit.
 */
export function verifyBackupInChild(file: string, options: VerifyChildOptions = {}): Promise<BackupVerifyResult> {
  const signal = options.signal;
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, error: '校验已取消' });
  }
  return new Promise((resolve) => {
    let settled = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: BackupVerifyResult): void => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const child = spawn(process.execPath, ['-e', VERIFY_CHILD_SOURCE, file], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (typeof child.pid === 'number') options.onSpawn?.(child.pid);

    let out = '';
    let err = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      if (out.length < 64 * 1024) out += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (err.length < 8000) err += chunk.toString('utf8');
    });

    const onAbort = (): void => {
      aborted = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // already exited
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
      }, 500);
      killTimer.unref();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({ ok: false, error: `校验子进程启动失败（${error.code ?? 'unknown'}）：${error.message}` });
    });
    child.on('close', (code, closeSignal) => {
      if (aborted || signal?.aborted) {
        finish({ ok: false, error: '校验已取消' });
        return;
      }
      if (code !== 0) {
        const detail = err.trim() || out.trim() || (closeSignal ? `信号 ${closeSignal}` : '没有输出');
        finish({ ok: false, error: `integrity_check 子进程失败（退出码 ${code ?? 'unknown'}）：${detail}` });
        return;
      }
      try {
        const parsed = JSON.parse(out) as { integrity?: unknown };
        const verdict = parsed.integrity != null ? String(parsed.integrity) : '';
        if (verdict !== 'ok') {
          finish({ ok: false, error: `integrity_check 返回 ${verdict || '空'}` });
          return;
        }
        finish({ ok: true });
      } catch {
        finish({ ok: false, error: `integrity_check 子进程输出无法解析：${out.slice(0, 200) || '空'}` });
      }
    });
  });
}

/**
 * Everything one backup round needs before it touches a file. Shared by the async (server) and sync (CLI) walks.
 */
interface BackupRound {
  dataDir: string;
  dir: string;
  stamp: string;
  targets: readonly string[];
  keep: number;
  verify?: (file: string) => { ok: boolean; error?: string };
  cleanupOnFailure: boolean;
}

function planBackupRound(options: BackupOptions): BackupRound {
  const dataDir = resolveDataDir(options.dataDir);
  const now = options.now ?? Date.now;
  return {
    dataDir,
    dir: options.dir ?? path.join(dataDir, 'backups'),
    stamp: backupStamp(now()),
    targets: options.targets ?? resolveBackupTargets(dataDir),
    keep: Math.max(1, options.keep ?? BACKUP_KEEP),
    verify: options.verify,
    cleanupOnFailure: options.cleanupOnFailure === true,
  };
}

/**
 * The flat file stem of one target: `plugin-data/feishu/feishu.db` → `plugin-data-feishu-feishu`. The copy is always
 * written as `.db` directly under the backup directory (no subdirectories to create); `file.target` keeps the
 * relative path so a rollback can still restore it to `path.join(dataDir, file.target)`.
 */
function backupFileBase(target: string): string {
  return target.replace(PLUGIN_DB_RE, '').replace(/[\\/]/g, '-');
}

/** Where one database's copy goes. Creates the backup directory on first use. */
function allocateBackupFile(round: BackupRound, target: string): string {
  fs.mkdirSync(round.dir, { recursive: true });
  const base = backupFileBase(target);
  let file = path.join(round.dir, `${base}-${round.stamp}.db`);
  // `VACUUM INTO` refuses an existing target. Two upgrades inside one millisecond is not a real
  // scenario, but a leftover file from a crashed run is: pick the next free suffix instead of failing.
  for (let suffix = 1; fs.existsSync(file); suffix += 1) {
    file = path.join(round.dir, `${base}-${round.stamp}-${suffix}.db`);
  }
  return file;
}

/** Record a finished copy, after checking what the child said about it (and what a test hook says). */
function recordCopy(round: BackupRound, files: BackupFile[], target: string, file: string, copy: VacuumCopy): void {
  // Recorded before verification so the failure path can remove a file that failed `integrity_check`.
  files.push({ target, file, bytes: copy.bytes });
  if (copy.integrity !== undefined && copy.integrity !== 'ok') {
    throw new Error(`备份校验失败: ${file} 无法通过 integrity_check（${copy.integrity || '空'}）`);
  }
  if (round.verify) {
    const verdict = round.verify(file);
    if (!verdict.ok) {
      throw new Error(`备份校验失败: ${file} 无法通过 integrity_check（${verdict.error ?? '原因未知'}）`);
    }
  }
}

/** A finished round: retention by count runs here, exactly as it always has. */
function finishBackupRound(round: BackupRound, files: BackupFile[]): BackupReport {
  if (files.length === 0) {
    throw new Error(`没有可备份的数据库（${round.targets.join(' / ')} 都不在 ${round.dataDir}）`);
  }
  const removed = pruneBackups(round.dir, round.keep);
  return { dir: round.dir, stamp: round.stamp, files, removed, kept: round.keep };
}

/** Clean up after a failed round (opt-in) and rethrow. See `cleanupOnFailure`. */
function failBackupRound(round: BackupRound, files: BackupFile[], error: unknown): never {
  // A file that failed `integrity_check` is worse than no file at all in a directory whose retention counts
  // files, because it looks restorable.
  if (round.cleanupOnFailure) {
    for (const file of files) {
      try {
        fs.rmSync(file.file, { force: true });
      } catch (cleanupError) {
        log.warn(`removing the failed backup ${file.file} failed`, cleanupError);
      }
    }
  }
  throw error;
}

/**
 * The same child, waited for. For `backupDatabasesSync`: a short-lived CLI has nothing to keep responsive, and
 * blocking it on the child is exactly as expensive as doing the work in-process — but there is still only one
 * implementation of the copy + `integrity_check`.
 */
export function vacuumIntoInChildSync(source: string, target: string): VacuumCopy {
  const result = spawnSync(process.execPath, ['-e', VACUUM_CHILD_SOURCE, source, target], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) {
    throw new Error(`备份子进程启动失败：${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `VACUUM INTO 子进程失败（退出码 ${result.status ?? 'unknown'}）：${(result.stderr ?? '').trim() || '没有输出'}`,
    );
  }
  let parsed: VacuumCopy;
  try {
    parsed = JSON.parse(result.stdout) as VacuumCopy;
  } catch {
    throw new Error(`VACUUM INTO 子进程输出无法解析：${(result.stdout ?? '').slice(0, 200) || '空'}`);
  }
  if (typeof parsed.bytes !== 'number') throw new Error('VACUUM INTO 子进程输出无法解析：缺 bytes');
  return parsed;
}

/**
 * Copy live databases through SQLite itself, not with `copyFileSync`.
 *
 * `copyFileSync` on a WAL database copies the main file without the `-wal`, i.e. everything committed
 * since the last checkpoint is missing — half a transaction, and a *valid-looking* file (AGENTS §6.3).
 * `VACUUM INTO` reads through SQLite, so WAL content is included and the output is a defragmented,
 * self-consistent database. The source is opened read-only: `runtime.db` belongs to pi-durable.
 *
 * **The copy runs in a child process** (G-36). See `vacuumIntoInChild`; `options.vacuum` exists so tests can
 * replace it. Making this function `async` is the price: nothing here was ever CPU-bounded on purpose.
 * Short-lived CLIs use `backupDatabasesSync` (same child, same checks) so their synchronous code stays synchronous.
 */
export async function backupDatabases(options: BackupOptions): Promise<BackupReport> {
  const round = planBackupRound(options);
  const vacuum = options.vacuum ?? vacuumIntoInChild;
  const files: BackupFile[] = [];
  try {
    for (const target of round.targets) {
      const source = path.join(round.dataDir, target);
      if (!fs.existsSync(source)) {
        log.warn(`skipping backup of ${target}: ${source} does not exist`);
        continue;
      }
      const file = allocateBackupFile(round, target);
      recordCopy(round, files, target, file, await vacuum(source, file));
    }
    return finishBackupRound(round, files);
  } catch (error) {
    throw failBackupRound(round, files, error);
  }
}

/**
 * The same round for **synchronous callers** — `pi-bot`'s migration CLI (`runMigrate`) is a short-lived,
 * single-threaded process with nothing to keep responsive, and making it async would ripple through its design.
 *
 * It still runs `VACUUM INTO` in a child (blocking this process while it waits, exactly like an in-process call
 * would), so both flavours share one implementation of the copy + `integrity_check` and one set of checks.
 */
export function backupDatabasesSync(options: BackupOptions): BackupReport {
  const round = planBackupRound(options);
  const vacuum = options.vacuumSync ?? vacuumIntoInChildSync;
  const files: BackupFile[] = [];
  try {
    for (const target of round.targets) {
      const source = path.join(round.dataDir, target);
      if (!fs.existsSync(source)) {
        log.warn(`skipping backup of ${target}: ${source} does not exist`);
        continue;
      }
      const file = allocateBackupFile(round, target);
      recordCopy(round, files, target, file, vacuum(source, file));
    }
    return finishBackupRound(round, files);
  } catch (error) {
    throw failBackupRound(round, files, error);
  }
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

/**
 * Copy-only phase for the upgrade pipeline: runs `VACUUM INTO` in child processes without
 * `integrity_check` and without pruning old backups. Pair with `startBackupVerification` so
 * verification overlaps with pull/deps/typecheck/build and pruning waits until verification passes.
 */
export async function copyDatabasesForUpgrade(options: BackupOptions): Promise<BackupReport> {
  const round = planBackupRound(options);
  const vacuum = options.vacuum ?? vacuumCopyOnlyInChild;
  const files: BackupFile[] = [];
  try {
    for (const target of round.targets) {
      const source = path.join(round.dataDir, target);
      if (!fs.existsSync(source)) {
        log.warn(`skipping backup of ${target}: ${source} does not exist`);
        continue;
      }
      const file = allocateBackupFile(round, target);
      const copy = await vacuum(source, file);
      files.push({ target, file, bytes: copy.bytes });
    }
    if (files.length === 0) {
      throw new Error(`没有可备份的数据库（${round.targets.join(' / ')} 都不在 ${round.dataDir}）`);
    }
    return { dir: round.dir, stamp: round.stamp, files, removed: [], kept: round.keep };
  } catch (error) {
    throw failBackupRound(round, files, error);
  }
}

/**
 * Start background verification for a copied upgrade backup set.
 * Runs sequentially across files to avoid starving CPU/IO during parallel typecheck/build.
 * Never rejects; cancelling kills the active child process and waits for it to exit.
 */
export function startBackupVerification(
  copied: BackupReport,
  options: StartBackupVerificationOptions = {},
): BackupVerifyTask {
  const now = options.now ?? Date.now;
  const verifyChild = options.verifyChild ?? verifyBackupInChild;
  const controller = new AbortController();
  const startedAt = now();

  const promise: Promise<BackupRoundVerifyOutcome> = (async () => {
    const checked: BackupVerifyFileOutcome[] = [];
    for (const entry of copied.files) {
      if (controller.signal.aborted) {
        const finishedAt = now();
        return {
          ok: false,
          cancelled: true,
          checked,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
        };
      }
      const fileStart = now();
      let verdict: BackupVerifyResult;
      try {
        verdict = await verifyChild(entry.file, {
          signal: controller.signal,
          onSpawn: options.onSpawn,
        });
      } catch (error) {
        verdict = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (controller.signal.aborted) {
        const finishedAt = now();
        return {
          ok: false,
          cancelled: true,
          checked,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
        };
      }
      if (verdict.ok && options.verify) {
        try {
          verdict = options.verify(entry.file);
        } catch (error) {
          verdict = { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }
      const fileDurationMs = Math.max(0, now() - fileStart);
      checked.push({
        target: entry.target,
        file: entry.file,
        ok: verdict.ok,
        ...(verdict.error !== undefined ? { error: verdict.error } : {}),
        durationMs: fileDurationMs,
      });
      if (!verdict.ok) {
        const finishedAt = now();
        return {
          ok: false,
          error: `备份校验失败: ${entry.file} 无法通过 integrity_check（${verdict.error ?? '原因未知'}）`,
          checked,
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
        };
      }
    }
    const finishedAt = now();
    return {
      ok: true,
      checked,
      startedAt,
      finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
    };
  })();

  return {
    startedAt,
    promise,
    async cancel(): Promise<void> {
      if (!controller.signal.aborted) {
        controller.abort();
      }
      await promise;
    },
  };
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
