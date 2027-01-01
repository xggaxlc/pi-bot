import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../../log.js';
import {
  BACKUP_KEEP,
  PLUGIN_DB_RE,
  backupStamp,
  pruneBackups,
  resolveBackupTargets,
  resolveDataDir,
} from './targets.js';
import type {
  BackupFile,
  BackupOptions,
  BackupReport,
  BackupRoundVerifyOutcome,
  BackupVerifyFileOutcome,
  BackupVerifyResult,
  BackupVerifyTask,
  StartBackupVerificationOptions,
  VacuumCopy,
} from './targets.js';
import { vacuumCopyOnlyInChild, vacuumIntoInChild, vacuumIntoInChildSync, verifyBackupInChild } from './sqlite-child.js';

const log = createLogger('upgrade-guard');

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
