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
 */
export async function killOrphanProcessTree(pid: number | null | undefined): Promise<void> {
  if (!isProcessAlive(pid) || typeof pid !== 'number') return;

  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
    } catch {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
    return;
  }

  sendPosixTreeSignal(pid, 'SIGTERM');
  const termDeadline = Date.now() + ORPHAN_KILL_WAIT_MS;
  while (Date.now() < termDeadline && isProcessAlive(pid)) {
    await sleepMs(ORPHAN_KILL_POLL_MS);
  }
  if (isProcessAlive(pid)) {
    sendPosixTreeSignal(pid, 'SIGKILL');
    const killDeadline = Date.now() + ORPHAN_KILL_WAIT_MS;
    while (Date.now() < killDeadline && isProcessAlive(pid)) {
      await sleepMs(ORPHAN_KILL_POLL_MS);
    }
  }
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
  onSpawn?: (pid: number) => void;
  onOutput?: (chunk: string) => void;
}

/**
 * Execute a local background shell command while capturing its root PID immediately on spawn
 * (detached into its own POSIX process group so boot reconciliation can reliably kill orphans).
 */
export function executeLocalBackgroundCommand(
  options: LocalBackgroundExecOptions,
): Promise<Result<ShellExecResult, ExecutionError>> {
  return new Promise((resolve) => {
    const bashBin = resolveBashExecutable();
    const env = options.inheritEnv === false ? (options.env ?? {}) : options.env ? { ...process.env, ...options.env } : process.env;
    const child = spawn(bashBin, ['-c', options.command], {
      cwd: options.cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    if (typeof child.pid === 'number' && child.pid > 1) {
      options.onSpawn?.(child.pid);
    }

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const killTree = () => {
      const pid = child.pid;
      if (typeof pid !== 'number' || pid <= 1) return;
      if (process.platform === 'win32') {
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
      sendPosixTreeSignal(pid, 'SIGTERM');
      if (!graceTimer) {
        graceTimer = setTimeout(() => {
          sendPosixTreeSignal(pid, 'SIGKILL');
        }, ABORT_GRACE_MS);
        graceTimer.unref?.();
      }
    };

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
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
      timeoutTimer = setTimeout(() => {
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
      if (aborted) {
        finish({ ok: false, error: new ExecutionError('aborted', 'Command aborted') });
        return;
      }
      finish({ ok: false, error: new ExecutionError('spawn_error', err.message, err) });
    });

    child.once('close', (code, sig) => {
      const tailOut = stdoutDecoder.end();
      if (tailOut) options.onOutput?.(tailOut);
      const tailErr = stderrDecoder.end();
      if (tailErr) options.onOutput?.(tailErr);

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
    });
  });
}
