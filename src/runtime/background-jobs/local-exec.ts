import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { ExecutionError, type Result, type ShellExecResult } from '@earendil-works/pi-durable/env';
import { isConnectionLost } from '@earendil-works/pi-env';

const ABORT_GRACE_MS = 2000;
const ORPHAN_KILL_WAIT_MS = 300;
const ORPHAN_KILL_POLL_MS = 25;

const CONNECTION_LOST_RE =
  /pi-env connection (?:lost|timed out)|corrupt frame from pi-env|connection closed|connection lost|ssh disconnected|broken pipe|econnreset|epipe|ehostunreach|enetunreach/i;

/** A timer handle with Node's optional `unref()`; tests may return a plain object. */
export interface LocalTimerHandle {
  unref?: () => void;
}

/**
 * Test seams for local process control. Production callers pass nothing and get the real clock,
 * real signals, and the platform's process-identity probe.
 */
export interface LocalProcessHooks {
  platform?: NodeJS.Platform;
  spawnProcess?: typeof spawn;
  isAlive?: (pid: number) => boolean;
  signalTree?: (pid: number, signal: NodeJS.Signals) => void;
  readIdentity?: (pid: number) => string | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  setTimeout?: (fn: () => void, ms: number) => LocalTimerHandle;
  clearTimeout?: (timer: LocalTimerHandle) => void;
}

/**
 * Determine whether a failure returned/thrown by a remote ExecutionEnv indicates
 * that the underlying SSH / pi-env transport connection dropped rather than the remote
 * command itself exiting with a non-zero code or timing out on its execution budget.
 *
 * When a remote connection disappears, the platform loses control of the remote command,
 * so the job must be marked `interrupted` instead of `failed` or staying `running`.
 */
export function isRemoteConnectionLost(errOrMessage: unknown): boolean {
  if (isConnectionLost(errOrMessage)) return true;
  if (errOrMessage instanceof Error) {
    if (CONNECTION_LOST_RE.test(errOrMessage.message)) return true;
    const cause = (errOrMessage as Error & { cause?: unknown }).cause;
    if (cause && cause !== errOrMessage && isRemoteConnectionLost(cause)) return true;
  }
  if (typeof errOrMessage === 'string' && CONNECTION_LOST_RE.test(errOrMessage)) {
    return true;
  }
  return false;
}

function canSignalPid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Return true if a local OS process (or its POSIX process group) is still alive.
 * Rejects non-positive / init PIDs (<= 1) and the current server PID to prevent accidental self/init kills.
 */
export function isProcessAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
    return false;
  }
  if (canSignalPid(pid)) return true;
  if (process.platform !== 'win32') {
    return canSignalPid(-pid);
  }
  return false;
}

/**
 * Read an opaque identity for a live PID: its start time plus (on Linux) the boot id.
 * A PID reused after the original process exited gets a different start time, so comparing
 * this string with the value recorded at spawn tells us whether the PID still belongs to our job.
 *
 * Returns null when the identity cannot be established. Callers MUST treat null as "do not signal".
 */
export function readProcessIdentity(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === 'linux') {
    const fromProc = readLinuxProcessIdentity(pid);
    if (fromProc) return fromProc;
  }
  return readPsProcessIdentity(pid);
}

function readLinuxProcessIdentity(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const commEnd = stat.lastIndexOf(')');
    if (commEnd < 0) return null;
    // Field 3 is the state right after `) `; field 22 (starttime) is therefore index 19.
    const fields = stat.slice(commEnd + 2).trim().split(/\s+/);
    const starttime = fields[19];
    if (!starttime) return null;
    let bootId = '';
    try {
      bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } catch {
      try {
        bootId = /^btime\s+(\d+)/m.exec(fs.readFileSync('/proc/stat', 'utf8'))?.[1] ?? '';
      } catch {
        bootId = '';
      }
    }
    return `linux:${bootId}:${starttime}`;
  } catch {
    return null;
  }
}

function readPsProcessIdentity(pid: number): string | null {
  try {
    const res = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 2000,
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    });
    if (res.error || res.status !== 0) return null;
    const text = String(res.stdout ?? '').replace(/\s+/g, ' ').trim();
    return text ? `ps:${text}` : null;
  } catch {
    return null;
  }
}

/** True only when the live PID still has the exact identity recorded at spawn. */
export function processIdentityMatches(
  pid: number,
  expected: string | null | undefined,
  readIdentity: (pid: number) => string | null = readProcessIdentity,
): boolean {
  if (typeof expected !== 'string' || expected.length === 0) return false;
  const current = readIdentity(pid);
  return current !== null && current === expected;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendPosixTreeSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // process already gone
    }
  }
}

/**
 * Kill a surviving local orphan process tree from a previous server run before marking its DB row `interrupted`.
 *
 * The PID stored in the DB may have been reused by an unrelated process since the previous server died, so the
 * kill only happens when the live PID still carries the identity recorded at spawn. Unknown or mismatched
 * identities are left alone (the caller still marks the row `interrupted`).
 *
 * Returns true when a signal sequence was attempted, false when the process was not ours / not alive.
 */
export async function killOrphanProcessTree(
  pid: number | null | undefined,
  expectedIdentity?: string | null,
  hooks: LocalProcessHooks = {},
): Promise<boolean> {
  const isAlive = hooks.isAlive ?? isProcessAlive;
  if (typeof pid !== 'number' || !isAlive(pid)) return false;

  const readIdentity = hooks.readIdentity ?? readProcessIdentity;
  if (!processIdentityMatches(pid, expectedIdentity, readIdentity)) {
    return false;
  }

  const platform = hooks.platform ?? process.platform;
  const signalTree = hooks.signalTree ?? sendPosixTreeSignal;
  const sleep = hooks.sleep ?? sleepMs;
  const now = hooks.now ?? Date.now;

  if (platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
    } catch {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
    return true;
  }

  signalTree(pid, 'SIGTERM');
  const termDeadline = now() + ORPHAN_KILL_WAIT_MS;
  while (now() < termDeadline && isAlive(pid)) {
    await sleep(ORPHAN_KILL_POLL_MS);
  }
  if (isAlive(pid)) {
    signalTree(pid, 'SIGKILL');
    const killDeadline = now() + ORPHAN_KILL_WAIT_MS;
    while (now() < killDeadline && isAlive(pid)) {
      await sleep(ORPHAN_KILL_POLL_MS);
    }
  }
  return true;
}

function resolveBashExecutable(): string {
  if (process.platform === 'win32') {
    const candidates = [
      process.env.SHELL,
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ];
    for (const candidate of candidates) {
      if (candidate && candidate.toLowerCase().endsWith('bash.exe') && fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return 'bash.exe';
  }
  return fs.existsSync('/bin/bash') ? '/bin/bash' : 'bash';
}

export interface LocalBackgroundExecOptions {
  command: string;
  cwd: string;
  env?: Record<string, string>;
  inheritEnv?: boolean;
  timeoutMs: number;
  signal: AbortSignal;
  onSpawn?: (pid: number, identity: string | null) => void;
  onOutput?: (chunk: string) => void;
}

/**
 * Execute a local background shell command while capturing its root PID immediately on spawn
 * (detached into its own POSIX process group so boot reconciliation can reliably kill orphans).
 *
 * Abort / timeout cleanup deliberately outlives the root process: the shell may exit on SIGTERM while
 * children in its process group ignore it. The returned promise therefore settles only after the whole
 * group is gone (SIGTERM → grace → SIGKILL → poll), not when the root's `close` fires.
 */
export function executeLocalBackgroundCommand(
  options: LocalBackgroundExecOptions,
  hooks: LocalProcessHooks = {},
): Promise<Result<ShellExecResult, ExecutionError>> {
  return new Promise((resolve) => {
    const platform = hooks.platform ?? process.platform;
    const spawnProcess = hooks.spawnProcess ?? spawn;
    const isAlive = hooks.isAlive ?? isProcessAlive;
    const signalTree = hooks.signalTree ?? sendPosixTreeSignal;
    const now = hooks.now ?? Date.now;
    const setTimer =
      hooks.setTimeout ?? ((fn: () => void, ms: number): LocalTimerHandle => setTimeout(fn, ms));
    const clearTimer =
      hooks.clearTimeout ?? ((timer: LocalTimerHandle) => clearTimeout(timer as ReturnType<typeof setTimeout>));

    const bashBin = resolveBashExecutable();
    const env = options.inheritEnv === false ? (options.env ?? {}) : options.env ? { ...process.env, ...options.env } : process.env;
    const child = spawnProcess(bashBin, ['-c', options.command], {
      cwd: options.cwd,
      env,
      detached: platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    if (typeof child.pid === 'number' && child.pid > 1) {
      const readIdentity = hooks.readIdentity ?? readProcessIdentity;
      options.onSpawn?.(child.pid, readIdentity(child.pid));
    }

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let timeoutTimer: LocalTimerHandle | undefined;
    let groupTimer: LocalTimerHandle | undefined;
    let groupCleanup: Promise<void> | undefined;

    /**
     * One cleanup sequence per process group. It is intentionally independent of the root's `close`:
     * the group can outlive the shell, and SIGKILL must still be sent after the grace window.
     */
    const ensureGroupCleanup = (pid: number): Promise<void> => {
      if (groupCleanup) return groupCleanup;
      groupCleanup = new Promise<void>((resolveGroup) => {
        const startedAt = now();
        let killSent = false;
        const poll = () => {
          groupTimer = undefined;
          if (!isAlive(pid)) {
            resolveGroup();
            return;
          }
          const elapsed = now() - startedAt;
          if (!killSent && elapsed >= ABORT_GRACE_MS) {
            signalTree(pid, 'SIGKILL');
            killSent = true;
          }
          if (elapsed >= ABORT_GRACE_MS + ORPHAN_KILL_WAIT_MS) {
            resolveGroup();
            return;
          }
          groupTimer = setTimer(poll, ORPHAN_KILL_POLL_MS);
          groupTimer.unref?.();
        };
        poll();
      });
      return groupCleanup;
    };

    const killTree = () => {
      const pid = child.pid;
      if (typeof pid !== 'number' || pid <= 1) return;
      if (platform === 'win32') {
        try {
          spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        return;
      }
      signalTree(pid, 'SIGTERM');
      void ensureGroupCleanup(pid);
    };

    const cleanup = () => {
      if (timeoutTimer) clearTimer(timeoutTimer);
      if (groupTimer) clearTimer(groupTimer);
      options.signal.removeEventListener('abort', onAbort);
    };

    const finish = (res: Result<ShellExecResult, ExecutionError>) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const onAbort = () => {
      aborted = true;
      killTree();
    };

    if (options.signal.aborted) {
      aborted = true;
      killTree();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
      timeoutTimer = setTimer(() => {
        timedOut = true;
        killTree();
      }, options.timeoutMs);
      timeoutTimer.unref?.();
    }

    child.stdout?.on('data', (buf: Buffer) => {
      const text = stdoutDecoder.write(buf);
      if (text) options.onOutput?.(text);
    });
    child.stderr?.on('data', (buf: Buffer) => {
      const text = stderrDecoder.write(buf);
      if (text) options.onOutput?.(text);
    });

    child.once('error', (err) => {
      const settle = () => {
        if (aborted) {
          finish({ ok: false, error: new ExecutionError('aborted', 'Command aborted') });
          return;
        }
        finish({ ok: false, error: new ExecutionError('spawn_error', err.message, err) });
      };
      if (groupCleanup) void groupCleanup.then(settle);
      else settle();
    });

    child.once('close', (code, sig) => {
      const tailOut = stdoutDecoder.end();
      if (tailOut) options.onOutput?.(tailOut);
      const tailErr = stderrDecoder.end();
      if (tailErr) options.onOutput?.(tailErr);

      const settle = () => {
        if (aborted) {
          finish({ ok: false, error: new ExecutionError('aborted', 'Command aborted') });
          return;
        }
        if (timedOut) {
          finish({
            ok: false,
            error: new ExecutionError('timeout', `Command timed out after ${Math.round(options.timeoutMs / 1000)}s`),
          });
          return;
        }
        const exitCode = typeof code === 'number' ? code : sig ? 128 : 1;
        finish({ ok: true, value: { exitCode } });
      };
      // The root process closing says nothing about the rest of its process group.
      if (groupCleanup) void groupCleanup.then(settle);
      else settle();
    });
  });
}
