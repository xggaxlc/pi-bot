import fs from 'node:fs';
import path from 'node:path';

/**
 * One process owns `runtime.db`, and a pid file is what enforces it.
 *
 * pi-durable reads `durable_metadata.next_id` once in `SqliteStorage.open` and never re-reads it: it keeps
 * the value in memory and only ever writes `max(stored, own batch)` back. A process that opens while
 * another one can still commit therefore keeps a stale `nextId` forever, and its first write dies with
 * `ID <n> already belongs to <type>`. That poisons the whole harness (`SessionFailed`), so every read
 * route returns 500 and every bot looks empty until someone restarts the process (D63, D65).
 *
 * `launchctl kickstart -k` is exactly that race: it SIGTERMs the old process and starts the replacement
 * immediately, while the old one may still be sitting in a model call and commit minutes later. Waiting
 * therefore has to happen here, in the starting process, not in the release script.
 */

/** How the lock file is written and what the wait looks like. */
export interface RuntimeLockOptions {
  /** Absolute path of the pid file. */
  file: string;
  /** Longest wait for a live owner before the lock is taken over anyway. Defaults to 10 minutes. */
  waitMs?: number;
  /** Poll interval while waiting. Defaults to 1s. */
  pollMs?: number;
  /** Called every `pollMs` while a live owner holds the lock, so a slow start is visible in the log. */
  onWait?: (owner: number, waitedMs: number) => void;
  /** Clock source for wait deadlines (injectable for deterministic tests). Defaults to `Date.now`. */
  now?: () => number;
  /** Sleep function between polls (injectable for deterministic tests). Defaults to `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RuntimeLock {
  /** Remove the file if this process still owns it. Safe to call twice. */
  release(): void;
}

/**
 * Environment variable the running service stamps with its own pid.
 *
 * Descendants inherit it, which is how a CLI started from *inside* the service (the Bot's bash tool, a scheduled
 * maintenance job) can tell that a `taskkill /T` on the service would end the caller too — see
 * `wouldKillSelfWithTree` in `cli/daemon.ts`.
 */
export const SERVICE_PID_ENV = 'PI_BOT_SERVICE_PID';

/**
 * Replace `SERVICE_PID_ENV` with this process's pid; called once, when the service takes the runtime lock.
 *
 * Written only on **Windows**, the only reader (`stopDaemon`'s `taskkill /T` guard): on Linux/macOS the variable is
 * pure pollution that every `bash` child inherits and can read, and nothing consumes it.
 *
 * Overwriting an inherited value matters on Windows: the upgrade runner inherits the *old* service's pid, and the
 * replacement service it spawns inherits it from the runner — keeping an inherited value would point at a process
 * that is already gone.
 */
export function markServiceProcess(
  pid: number = process.pid,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const value = String(pid);
  if (platform === 'win32') env[SERVICE_PID_ENV] = value;
  return value;
}

const DEFAULT_WAIT_MS = 10 * 60_000;
const DEFAULT_POLL_MS = 1_000;

/**
 * Whether `pid` names a running process. `EPERM` means the pid exists but belongs to another user, which
 * still counts as alive; any other failure (typically `ESRCH`) means the pid is gone.
 */
function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readOwner(file: string): number | undefined {
  try {
    const value = Number.parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Take the pid file, waiting for a live owner to go away first. A stale file (dead pid, empty, unreadable)
 * is replaced at once — that is the crash case, where nobody is left to release it.
 *
 * The wait is bounded on purpose: when the owner is wedged in a model call it may never return, and a
 * service that refuses to start is worse than one that starts with a small chance of the id clash. The
 * caller decides what to do with a timed-out takeover (we log it), and the harness still has the
 * session-failure path as the second line of defence.
 */
export async function acquireRuntimeLock(options: RuntimeLockOptions): Promise<RuntimeLock> {
  const {
    file,
    waitMs = DEFAULT_WAIT_MS,
    pollMs = DEFAULT_POLL_MS,
    onWait,
    now = Date.now,
    sleep: sleepFn = sleep,
  } = options;
  const started = now();
  const deadline = started + waitMs;

  fs.mkdirSync(path.dirname(file), { recursive: true });

  for (;;) {
    try {
      // `wx` fails when the file exists, which makes the create-or-take decision atomic between processes.
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const owner = readOwner(file);
    if (owner === undefined || !pidAlive(owner)) {
      // Stale: the previous process died without releasing (SIGKILL, crash) or left an empty file.
      try {
        fs.unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      continue;
    }

    // The owner is alive. It may be a shutdown that is still draining, or a live instance we must not overlap.
    const current = now();
    if (current >= deadline) break;
    onWait?.(owner, current - started);
    await sleepFn(pollMs);
  }

  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      try {
        if (readOwner(file) === process.pid) fs.unlinkSync(file);
      } catch {
        // A missing or unreadable file needs no cleanup; the next start treats it as stale anyway.
      }
    },
  };
}

/**
 * Whether `error` is the unusable-harness failure pi-durable raises after a storage error. It carries the
 * name `SessionFailed` and the message "Session failed after a storage error; close and reopen it".
 */
export function isStorageFailure(error: unknown): boolean {
  if (error === null || error === undefined) return false;
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  return name === 'SessionFailed' || /storage error/i.test(message);
}

/**
 * Whether this process already restarted itself inside `windowMs`. The guard turns a data problem that fails
 * on every start into one failed start instead of a restart storm.
 */
export function recentSelfRestart(file: string, windowMs = 3 * 60_000, now: () => number = Date.now): boolean {
  try {
    const at = Number.parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
    return Number.isSafeInteger(at) && now() - at < windowMs;
  } catch {
    return false;
  }
}

/** Record the self-restart so the next start sees it in `recentSelfRestart`. */
export function markSelfRestart(file: string, now: () => number = Date.now): void {
  try {
    fs.writeFileSync(file, String(now()), 'utf8');
  } catch {
    // The guard is best effort: failing to write it only weakens loop protection, it must not block the exit.
  }
}
