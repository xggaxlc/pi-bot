import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../../log.js';
import type { BackupVerifyResult, VacuumCopy, VerifyChildOptions } from './targets.js';

const log = createLogger('upgrade-guard');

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

