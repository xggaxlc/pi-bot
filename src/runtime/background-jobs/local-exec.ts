import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { win32 as win32Path } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { ExecutionError, type Result, type ShellExecResult } from '@earendil-works/pi-durable/env';
import { isConnectionLost } from '@earendil-works/pi-env';
import { decodeConsoleOutput, resolveGitExecutable } from '../../cli/git-executable.js';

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
  /** Injectable shell-resolution probe; absent = real host probe (cached). */
  shellProbe?: LocalBackgroundShellProbe;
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
 *
 * Windows limitation: `readPsProcessIdentity` shells out to `ps -o lstart=`, which Windows
 * does not provide, so on win32 this always returns null and the `pidIdentity` recorded at
 * spawn is always null. The #782/#784 "identity must match before signalling" guard therefore
 * degenerates on Windows to "never kill orphans" (`killOrphanProcessTree` returns false for a
 * null expected identity): boot reconciliation after a server restart can never clean up a
 * win32 orphan process tree. Known limitation — do not "fix" it by signalling unverified PIDs.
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

/**
 * How the command reaches bash: `argv` (`bash -c <command>`) or `env`
 * (Windows: the command travels in PI_BASH_COMMAND and argv carries only the
 * fixed runner below).
 */
export type LocalBackgroundShellTransport = 'argv' | 'env';

export interface LocalBackgroundShellResolution {
  path: string | null;
  transport: LocalBackgroundShellTransport;
  /** Human-readable reason when `path` is null (includes attempted locations). */
  reason?: string;
}

/** Result of a synchronous probe exec (`where …` / `git var …`). */
export interface LocalBackgroundShellExecResult {
  stdout?: string | Buffer | null;
  status?: number | null;
}

/**
 * Injectable seams for shell resolution. Production passes nothing and gets
 * `process.env` / `fs.existsSync` / `spawnSync` (`where`, `git var`); tests
 * inject fakes so win32 resolution never touches the host running the test.
 */
export interface LocalBackgroundShellProbe {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  exec?: (file: string, args: string[]) => LocalBackgroundShellExecResult;
  /**
   * Registry PATH reader (default `reg query`, machine + user keys); injected by tests
   * so the registry tier never touches the host. Forwarded to `resolveGitExecutable`.
   */
  readRegistryPath?: (env: NodeJS.ProcessEnv) => string[];
}

/**
 * Fixed argv runner for Windows bash. Keep in sync with
 * `@earendil-works/pi-durable/dist/env/node.js` (WINDOWS_ENV_COMMAND_RUNNER):
 * the Cygwin/MSYS runtime truncates quoted argv around 8 KB and splits at
 * newlines (upstream #12340), so the real command travels whole in the
 * PI_BASH_COMMAND environment variable and is unset before `eval`.
 * Size ceiling: the whole environment block is limited to 32767 characters, so the
 * command shares that budget with the inherited environment (`inheritEnv` already
 * spends a few KB on PATH and the like). Past the limit CreateProcess fails before
 * bash starts and the job surfaces `spawn_error` with the libuv code (`EINVAL` /
 * `ENOMEM`) — never a silently truncated command.
 */
export const WINDOWS_ENV_COMMAND_RUNNER =
  ': "${PI_BASH_COMMAND?pi: the command was not passed in PI_BASH_COMMAND}"; eval -- "unset PI_BASH_COMMAND; $PI_BASH_COMMAND"';

const SHELL_PROBE_TIMEOUT_MS = 2000;

function defaultShellExec(file: string, args: string[]): LocalBackgroundShellExecResult {
  try {
    // No `encoding: 'utf8'`: `where` / `git` write in the console code page
    // (936 on Chinese Windows), so a non-ASCII install path read as utf8 would
    // mojibake and the whole resolution chain would miss. Take the Buffer and
    // decode it the same way git-executable.ts decodes reg.exe output.
    const res = spawnSync(file, args, { timeout: SHELL_PROBE_TIMEOUT_MS, windowsHide: true });
    if (res.error) return { stdout: '', status: null };
    const stdout = res.stdout ? decodeConsoleOutput(res.stdout) : '';
    return { stdout, status: res.status };
  } catch {
    return { stdout: '', status: null };
  }
}

/** Windows absolute path: drive-letter (`C:\…` / `C:/…`) or UNC (`\\server\…`). */
function isWindowsAbsolutePath(candidate: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(candidate) || candidate.startsWith('\\\\');
}

/**
 * WSL launchers (`<SystemRoot>\System32\bash.exe`, `Sysnative`, WindowsApps `bash.exe`
 * aliases) start WSL: they do not run Windows binaries/env the way Git Bash does,
 * so they are never usable for tracked local background spawns.
 */
function isWslLauncherPath(candidate: string): boolean {
  const segments = win32Path.normalize(candidate).toLowerCase().split('\\');
  return segments.includes('system32') || segments.includes('sysnative') || segments.includes('windowsapps');
}

let cachedShellResolution: LocalBackgroundShellResolution | undefined;
/** Negative cache with a short TTL: see resolveLocalBackgroundShell. */
let cachedShellMiss: { at: number; result: LocalBackgroundShellResolution } | undefined;
const SHELL_MISS_TTL_MS = 30_000;

/**
 * Resolve the bash used for tracked local background spawns.
 *
 * POSIX keeps the historical behaviour (`/bin/bash` if present, else `bash`, argv).
 * Windows tries, in order: a usable `$SHELL`, Git for Windows under Program Files,
 * the Git installation found via `resolveGitExecutable()` (registry PATH, per-user
 * install, Scoop/Chocolatey — see step c below) or `where git.exe`, then
 * `git var GIT_SHELL_PATH` (covers non-default install dirs such as `D:\Programs\Git`,
 * whose `cmd` dir on PATH contains no `bash.exe`), then `where bash.exe` minus WSL launchers.
 * Any Windows hit uses the `env` transport; a total miss returns `path: null`
 * with a readable `reason` instead of a bare `bash.exe` that only fails at spawn.
 *
 * With no probe a *positive* result is cached for the process lifetime (shell installs do
 * not change under a running server). A negative result (`path: null`) is cached for
 * SHELL_MISS_TTL_MS (30 s) only: re-probing `reg.exe` / `where` on every miss can block a
 * background-command launch for seconds while no bash exists at all, so within the TTL the
 * miss is served from cache, and past it the next call re-probes — installing Git Bash after
 * the server started takes effect within at most 30 s without a restart instead of wedging
 * on `shell_unavailable` forever. An injected probe bypasses both caches so tests simulating
 * another platform stay isolated from each other and the host.
 */
export function resolveLocalBackgroundShell(
  probe?: LocalBackgroundShellProbe,
): LocalBackgroundShellResolution {
  if (probe === undefined) {
    if (cachedShellResolution !== undefined) return cachedShellResolution;
    // Negative cache (30 s TTL): repeated misses within the window skip the synchronous
    // reg.exe/where probes; past it we re-probe, so a Git Bash installed after startup is
    // picked up within at most 30 s without a restart.
    if (cachedShellMiss && Date.now() - cachedShellMiss.at < SHELL_MISS_TTL_MS) {
      return cachedShellMiss.result;
    }
  }
  const result = resolveLocalBackgroundShellUncached(probe ?? {});
  if (probe === undefined) {
    if (result.path !== null) {
      cachedShellMiss = undefined;
      cachedShellResolution = result;
    } else {
      cachedShellMiss = { at: Date.now(), result };
    }
  }
  return result;
}

function resolveLocalBackgroundShellUncached(
  probe: LocalBackgroundShellProbe,
): LocalBackgroundShellResolution {
  const platform = probe.platform ?? process.platform;
  const env = probe.env ?? process.env;
  const exists = probe.exists ?? ((path: string) => fs.existsSync(path));
  const exec = probe.exec ?? defaultShellExec;
  const tried: string[] = [];

  if (platform !== 'win32') {
    return { path: exists('/bin/bash') ? '/bin/bash' : 'bash', transport: 'argv' };
  }

  const runProbe = (file: string, args: string[]): LocalBackgroundShellExecResult => {
    try {
      return exec(file, args);
    } catch {
      return { stdout: '', status: null };
    }
  };
  const parseLines = (stdout: string | Buffer | null | undefined): string[] =>
    String(stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

  // a. $SHELL: only a real Windows bash.exe (never POSIX form), existing, not a WSL launcher.
  const shellEnv = env.SHELL;
  if (shellEnv) {
    tried.push(`SHELL=${shellEnv}`);
    if (
      shellEnv.toLowerCase().endsWith('bash.exe') &&
      isWindowsAbsolutePath(shellEnv) &&
      !isWslLauncherPath(shellEnv) &&
      exists(shellEnv)
    ) {
      return { path: shellEnv, transport: 'env' };
    }
  }

  // b. Git for Windows under Program Files.
  for (const root of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
    if (!root) continue;
    const candidate = win32Path.join(root, 'Git', 'bin', 'bash.exe');
    tried.push(candidate);
    if (exists(candidate)) return { path: candidate, transport: 'env' };
  }

  // c. Git installation: <root>\usr\bin\sh.exe -> <root>\bin\bash.exe.
  // Prefer resolveGitExecutable() first (allowlisted in scripts/check-arch.mjs): it covers
  // registry PATH, per-user %LOCALAPPDATA%\Programs\Git, Scoop and Chocolatey — the common
  // case where Git is installed but the server process PATH snapshot lacks Git's cmd dir, so
  // `where git.exe` misses. It may return the bare name 'git' when nothing was found; only an
  // absolute Windows path is usable for `git var`, anything else falls through to `where`.
  const gitSuffix = '\\usr\\bin\\sh.exe';
  const gitExes: string[] = [];
  try {
    const git = resolveGitExecutable({
      platform,
      env,
      exists,
      ...(probe.readRegistryPath ? { readRegistryPath: probe.readRegistryPath } : {}),
    });
    if (isWindowsAbsolutePath(git)) gitExes.push(git);
  } catch {
    // Fall through to `where git.exe` below.
  }
  const gitWhere = runProbe('where', ['git.exe']);
  tried.push('where git.exe');
  if (gitWhere.status === 0) {
    for (const gitExe of parseLines(gitWhere.stdout)) {
      if (!gitExes.includes(gitExe)) gitExes.push(gitExe);
    }
  }
  for (const gitExe of gitExes) {
    tried.push(gitExe);
    const gitVar = runProbe(gitExe, ['var', 'GIT_SHELL_PATH']);
    if (gitVar.status !== 0) continue;
    const gitShellLine = parseLines(gitVar.stdout)[0];
    if (!gitShellLine) continue;
    const gitShell = win32Path.normalize(gitShellLine);
    // MSYS2-family git may print a POSIX path (/usr/bin/sh.exe) here; slicing that
    // would fabricate a relative `bin\bash.exe`, so only Windows-absolute paths proceed.
    if (!isWindowsAbsolutePath(gitShell)) continue;
    if (!gitShell.toLowerCase().endsWith(gitSuffix)) continue;
    const candidate = win32Path.join(gitShell.slice(0, -gitSuffix.length), 'bin', 'bash.exe');
    tried.push(candidate);
    if (exists(candidate)) return { path: candidate, transport: 'env' };
  }

  // d. bash.exe on PATH: first existing, non-WSL hit.
  const bashWhere = runProbe('where', ['bash.exe']);
  tried.push('where bash.exe');
  if (bashWhere.status === 0) {
    for (const candidate of parseLines(bashWhere.stdout)) {
      tried.push(candidate);
      if (!isWslLauncherPath(candidate) && exists(candidate)) {
        return { path: candidate, transport: 'env' };
      }
    }
  }

  return {
    path: null,
    transport: 'argv',
    reason: `未找到 bash.exe，无法启动 Windows 本地后台命令（已尝试：${tried.join('；')}）`,
  };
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

    const shellProbe: LocalBackgroundShellProbe | undefined = hooks.shellProbe
      ? { ...hooks.shellProbe, platform: hooks.shellProbe.platform ?? platform }
      : hooks.platform !== undefined
        ? { platform }
        : undefined;
    const shell = resolveLocalBackgroundShell(shellProbe);
    if (shell.path === null) {
      resolve({
        ok: false,
        error: new ExecutionError(
          'shell_unavailable',
          shell.reason ?? '未找到可用的 bash，无法启动本地后台命令',
        ),
      });
      return;
    }
    const bashBin = shell.path;
    const baseEnv =
      options.inheritEnv === false
        ? (options.env ?? {})
        : options.env
          ? { ...process.env, ...options.env }
          : process.env;
    // Windows: the command travels in PI_BASH_COMMAND (never argv — see
    // WINDOWS_ENV_COMMAND_RUNNER); other platforms keep `bash -c <command>`.
    // Copy before adding so process.env / the caller's env object is never mutated.
    const env = shell.transport === 'env' ? { ...baseEnv, PI_BASH_COMMAND: options.command } : baseEnv;
    const spawnArgs = shell.transport === 'env' ? ['-c', WINDOWS_ENV_COMMAND_RUNNER] : ['-c', options.command];
    const child = spawnProcess(bashBin, spawnArgs, {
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
        finish({
          ok: false,
          error: new ExecutionError('spawn_error', `failed to spawn ${bashBin}: ${err.message}`, err),
        });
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
