import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isPathInside } from '../domain/path-normalize.js';
import { decodeTextBytes, legacyEncoding } from '../domain/text-encoding.js';
import { SERVICE_PID_ENV } from '../runtime/runtime-lock.js';
import { checkHttpHealth, getRuntimeLock } from './status.js';
import type { HealthCheckResult, LockStatus } from './status.js';
import { findRepoRoot } from './update-git.js';
import { resolveSpawnCommand } from './spawn-command.js';
import { messageOf, waitForHealth } from './update-runner.js';

export interface DaemonConfig {
  dataDir: string;
  serviceNameMac?: string;
  serviceNameLinux?: string;
  /** Port the service listens on: the win32 health probe and the spawned child's `PI_BOT_PORT`. */
  port?: number;
  /** win32 only: how long `startDaemon` waits for `/health` before it calls the start a failure. */
  healthTimeoutMs?: number;
  /** win32 only: `/health` poll interval. */
  healthIntervalMs?: number;
  /** win32 only: repository root the service runs from; defaults to `findRepoRoot()`. */
  repoRoot?: string;
}

/**
 * Same value as `DEFAULTS.port` in `src/config.ts`, with no import of it.
 *
 * `config.js` resolves the data directory at module load and **throws** under `PI_BOT_TEST=1` when `PI_BOT_DATA` is
 * unset, so importing it here made `import('./cli/daemon.js')` fatal for any caller that only wants the restart/
 * start helpers (`test/daemon-import.test.ts`). The value is read from the environment exactly as `config.ts` does.
 */
const DEFAULT_PORT = Number.parseInt(process.env.PI_BOT_PORT ?? '', 10) || 3210;

/** How long Windows gets to close the service by itself (`taskkill` without `/F`) before the force kill. */
const WIN32_GRACEFUL_WAIT_MS = 3_000;

/**
 * How long a win32 start waits for `/health`.
 *
 * Startup is slow for the reason spelled out in `update.ts`: `Platform.reindexThreads` runs before the port is
 * listened on (60–97 s measured on a 196-thread database), so a shorter window would report a false failure on a
 * service that is merely still rebuilding.
 */
const DEFAULT_WIN32_HEALTH_TIMEOUT_MS = 180_000;

/** Probe interval while waiting for a freshly spawned win32 service. */
const WIN32_HEALTH_INTERVAL_MS = 1_000;

/** Smallest wait handed to `waitForLockRelease`, so an exhausted budget still observes one release check. */
const MIN_LOCK_WAIT_MS = 250;

export function getDefaultDaemonConfig(): DaemonConfig {
  return {
    dataDir: process.env.PI_BOT_DATA ?? path.join(os.homedir(), '.pi-bot'),
    serviceNameMac: 'com.pibot.live',
    serviceNameLinux: 'pi-bot',
  };
}

export async function waitForLockRelease(
  dataDir: string,
  timeoutMs = 10000,
  pollIntervalMs = 200,
): Promise<boolean> {
  const start = Date.now();
  const lockFile = path.join(path.resolve(dataDir), '.runtime.lock');

  while (Date.now() - start < timeoutMs) {
    if (!fs.existsSync(lockFile)) {
      return true;
    }
    // Check if the holding process has exited even if lock file wasn't cleanly unlinked yet
    const lock = getRuntimeLock(dataDir);
    if (!lock.running) {
      return true;
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  return !fs.existsSync(lockFile);
}

function execCommand(cmd: string, args: string[]): { code: number; stdout: string; stderr: string } {
  try {
    const res = child_process.spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });
    return {
      code: res.status ?? (res.error ? 1 : 0),
      stdout: res.stdout || '',
      stderr: res.stderr || (res.error ? res.error.message : ''),
    };
  } catch (err) {
    return {
      code: 1,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Windows variant of `execCommand`: no console window, and output decoded with the console code page.
 *
 * `taskkill` reports its refusals in GBK on a Chinese Windows ("只能强制终止该进程(带 /F 选项)"), which
 * `encoding: 'utf8'` turns into mojibake — unreadable exactly when the stop path is failing. Only the win32
 * branch uses this, so darwin/linux output stays byte-identical to before.
 */
function execCommandWin32(cmd: string, args: string[]): { code: number; stdout: string; stderr: string } {
  const decode = (buf: Buffer | undefined): string => {
    if (!buf || buf.length === 0) return '';
    // The console code page is the one that produced these bytes — `gb18030` is only what CP936 is. When the probe
    // finds no usable code page, `null` keeps the old lossy-UTF-8 behaviour instead of decoding GBK as UTF-8 anyway.
    return decodeTextBytes(buf, { legacy: legacyEncoding() ?? null })?.text ?? '';
  };
  try {
    const res = child_process.spawnSync(cmd, args, { encoding: 'buffer', windowsHide: true });
    return {
      code: res.status ?? (res.error ? 1 : 0),
      stdout: decode(res.stdout).trim(),
      stderr: decode(res.stderr).trim() || (res.error ? res.error.message : ''),
    };
  } catch (err) {
    return { code: 1, stdout: '', stderr: messageOf(err) };
  }
}

/** Result of one external command, as the platform branches see it. */
export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** How the current process was started, so a win32 restart can reproduce it instead of guessing `npm start`. */
export interface SelfProcessInfo {
  execPath: string;
  argv: readonly string[];
  execArgv: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}

/**
 * Every side effect the daemon helpers need, in one injectable object.
 *
 * Production uses `defaultDaemonRuntime()`; tests replace single entries so "did it spawn detached, did it escalate
 * to a force kill" can be asserted without starting a real service.
 */
export interface DaemonRuntime {
  platform: NodeJS.Platform;
  /**
   * This process's parent pid. A `taskkill /T` on the parent would take this process down with it, and the caller
   * of a win32 restart is usually the detached upgrade runner — whose parent *is* the service being replaced.
   */
  ppid: number | undefined;
  self: SelfProcessInfo;
  exec: (cmd: string, args: string[]) => ExecResult;
  spawn: (cmd: string, args: string[], options: child_process.SpawnOptions) => child_process.ChildProcess;
  kill: (pid: number, signal?: NodeJS.Signals) => void;
  /** Runtime lock reader; injected so tests can simulate 「新实例已写好锁」 without spawning anything. */
  readLock: (dataDir: string) => LockStatus;
  waitLock: (dataDir: string, timeoutMs: number) => Promise<boolean>;
  probeHealth: (port: number, timeoutMs?: number) => Promise<HealthCheckResult>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  openLogFd: (file: string) => number;
  closeFd: (fd: number) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function defaultDaemonRuntime(overrides: Partial<DaemonRuntime> = {}): DaemonRuntime {
  const platform = overrides.platform ?? process.platform;
  const base: DaemonRuntime = {
    platform,
    ppid: process.ppid,
    self: {
      execPath: process.execPath,
      argv: process.argv,
      execArgv: process.execArgv,
      env: process.env,
      cwd: process.cwd(),
    },
    exec: platform === 'win32' ? execCommandWin32 : execCommand,
    spawn: (cmd, args, options) => child_process.spawn(cmd, args, options),
    kill: (pid, signal) => {
      if (signal === undefined) process.kill(pid);
      else process.kill(pid, signal);
    },
    readLock: (dataDir) => getRuntimeLock(dataDir),
    waitLock: (dataDir, timeoutMs) => waitForLockRelease(dataDir, timeoutMs),
    probeHealth: checkHttpHealth,
    sleep,
    now: Date.now,
    openLogFd: (file) => fs.openSync(file, 'a'),
    closeFd: (fd) => fs.closeSync(fd),
  };
  return { ...base, ...overrides };
}

// ------------------------------------------------------------ win32 launch inference

/** Runtime flags worth carrying over to the replacement process; `--eval`, `--watch`, `--inspect` are not. */
const FORWARDED_EXEC_FLAGS = new Set(['--require', '-r', '--import', '--loader', '--experimental-loader']);

/** Flags that consume the *next* argv entry, so dropping a flag also has to drop its value. */
const EXEC_FLAGS_WITH_VALUE = new Set([
  '--require',
  '-r',
  '--import',
  '--loader',
  '--experimental-loader',
  '--eval',
  '-e',
  '--print',
  '-p',
  '--watch-path',
  '--inspect-port',
  '--title',
]);

/**
 * The loader/flags this process was started with, minus the ones that must not be inherited
 * (`--eval` would replace the script, `--watch` would re-exec forever, `--inspect` would squat a port).
 *
 * `tsx src/server.ts` runs node with absolute `--require …/tsx/dist/preflight.cjs --import file://…/tsx/dist/loader.mjs`;
 * copying those verbatim is what makes the replacement use the same tsx — and it still works when the repository path
 * contains spaces, because the loader reference is a percent-encoded file URL.
 */
export function forwardedExecArgv(execArgv: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < execArgv.length; i += 1) {
    const token = execArgv[i];
    if (!token.startsWith('-')) continue;
    const eq = token.indexOf('=');
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    if (FORWARDED_EXEC_FLAGS.has(flag)) {
      kept.push(token);
      if (eq < 0 && EXEC_FLAGS_WITH_VALUE.has(flag) && i + 1 < execArgv.length) {
        kept.push(execArgv[i + 1]);
        i += 1;
      }
      continue;
    }
    // Not forwarded: skip a separate value so it does not end up as a bare argument.
    if (eq < 0 && EXEC_FLAGS_WITH_VALUE.has(flag)) i += 1;
  }
  return kept;
}

export type Win32LaunchKind = 'tsx' | 'node' | 'npm' | 'cmd';

export interface Win32LaunchCommand {
  command: string;
  args: string[];
  /**
   * `true` → also pass `windowsVerbatimArguments: true`: `args` already hold a cmd.exe command line (only the
   * `cmd` fallback, whose last argument is the quoted `"npm start"`).
   */
  verbatim: boolean;
  /**
   * `false` only for the `cmd` fallback.
   *
   * A **detached** process that needs a console gets a brand-new one, and `windowsHide` does not reach a console
   * the child allocates for itself: that is the black `cmd` window with the `> pi-bot@0.40.19 start` banner users
   * saw on upgrade, produced by `detached: true` plus `shell: true`. A non-detached `cmd.exe` inherits the
   * parent's console — or, when the parent has none, gets a hidden one — so the fallback gives up detaching (on
   * Windows a child outlives its parent anyway) to stay invisible. Everything launched through `node.exe` keeps
   * `detached: true`: a detached node has no console to show.
   */
  detached: boolean;
  kind: Win32LaunchKind;
  /** One-line description for the start/stop messages and the upgrade report. */
  description: string;
  /** Directory the child runs in (the repository root). */
  cwd: string;
}

/** `src/server.ts`, `dist/server.js`, … — the only entries the inference trusts. */
const SERVER_ENTRY_RE = /(^|[\\/])server\.(?:ts|mts|cts|js|mjs|cjs)$/i;

/**
 * How to start the service again on Windows, inferred from how *this* process was started.
 *
 * Order of preference (the point is to reproduce the running instance, not to invent a way to start it):
 *
 *   1. `node <tsx loader args…> <script>` — `npm start` / `tsx src/server.ts`: the execArgv carries absolute paths
 *      into `node_modules/tsx`, so the replacement needs no PATH or package-specifier resolution.
 *   2. `node <script>` — a build artefact (dist) started as `node dist/server.js`.
 *   3. `node --require tsx/preflight.cjs --import tsx/loader.mjs <scripts.start file>` — an entry we cannot
 *      identify (`node bin/pi-bot.mjs upgrade`, which is how the upgrade runner starts): the repository's own start
 *      script, run without npm (the flags are the ones the `tsx` CLI itself would use, minus the extra process).
 *   4. `node <node dir>/node_modules/npm/bin/npm-cli.js start` — npm's JS entry, i.e. what `npm.cmd` runs.
 *   5. `cmd.exe /d /s /c "npm start"` — npm is installed somewhere we cannot see.
 *
 * Steps 3 and 4 are not sugar: `npm start` runs its script *through a shell*, and a shell spawned detached
 * allocates a console window. Every step from 1 to 4 is a direct `node.exe` spawn, which never shows one.
 *
 * A script that is not `server.*`, or lives outside the repository, is deliberately *not* used: `pi-bot start` run
 * from the CLI has `bin/pi-bot.mjs` in `argv[1]`, and spawning that would start the CLI (which prints help and exits).
 */
export function resolveWin32LaunchCommand(
  self: SelfProcessInfo,
  options: { repoRoot: string; exists?: (file: string) => boolean },
): Win32LaunchCommand {
  const exists = options.exists ?? ((file: string) => fs.existsSync(file));
  const repoRoot = path.resolve(options.repoRoot);
  const entry = self.argv[1] ? path.resolve(self.cwd, self.argv[1]) : undefined;

  if (entry && SERVER_ENTRY_RE.test(entry) && exists(entry) && isPathInside(repoRoot, entry)) {
    const execArgv = forwardedExecArgv(self.execArgv);
    const isTypeScript = /\.(?:ts|mts|cts)$/i.test(entry);
    if (!isTypeScript || execArgv.length > 0) {
      const relative = path.relative(repoRoot, entry) || entry;
      return {
        command: self.execPath,
        args: [...execArgv, entry],
        verbatim: false,
        detached: true,
        kind: isTypeScript ? 'tsx' : 'node',
        description: isTypeScript
          ? `tsx 运行时（node ${relative}）`
          : `node 入口（node ${relative}）`,
        cwd: repoRoot,
      };
    }
  }

  const startScript = resolveStartScript(self.execPath, repoRoot, exists);
  if (startScript) return { ...startScript, verbatim: false, detached: true, cwd: repoRoot };

  const npmCli = npmCliPath(self.execPath, exists);
  if (npmCli) {
    return {
      command: self.execPath,
      args: [npmCli, 'start'],
      verbatim: false,
      detached: true,
      kind: 'npm',
      description: 'npm start（node 直起 npm-cli.js，不经 shell）',
      cwd: repoRoot,
    };
  }

  // Last resort: only this one has to go through a shell, and only this one must not be detached (see `detached`).
  const wrapped = resolveSpawnCommand('npm', ['start'], { platform: 'win32', env: self.env, exists });
  return {
    command: wrapped.command,
    args: wrapped.args,
    verbatim: wrapped.verbatim === true,
    detached: false,
    kind: 'cmd',
    description: 'npm start（经 cmd.exe 回退）',
    cwd: repoRoot,
  };
}

/**
 * The repository's own `scripts.start`, when it is a plain `<tsx|node> <file>`.
 *
 * `tsx` comes from the repository itself (`node_modules/tsx/dist` holds the preflight/loader pair the `tsx`
 * CLI registers), so the replacement needs neither PATH nor npm on it. Anything fancier (`a && b`, flags, a file that is not
 * there) is left to npm: guessing wrong here starts something else than the service.
 */
function resolveStartScript(
  execPath: string,
  repoRoot: string,
  exists: (file: string) => boolean,
): { command: string; args: string[]; kind: Win32LaunchKind; description: string } | undefined {
  let start = '';
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    start = typeof manifest.scripts?.start === 'string' ? manifest.scripts.start.trim() : '';
  } catch {
    return undefined;
  }
  const parsed = /^(tsx|node)\s+(\S+)$/.exec(start);
  if (!parsed) return undefined;
  const runner = parsed[1]!;
  const relative = parsed[2]!;
  const file = path.resolve(repoRoot, relative);
  if (!isPathInside(repoRoot, file) || !exists(file)) return undefined;
  if (runner === 'node') {
    return {
      command: execPath,
      args: [file],
      kind: 'node',
      description: `node 入口（npm start 里的 node ${relative}）`,
    };
  }
  const tsxDist = path.join(repoRoot, 'node_modules', 'tsx', 'dist');
  const preflight = path.join(tsxDist, 'preflight.cjs');
  const loader = path.join(tsxDist, 'loader.mjs');
  if (!exists(preflight) || !exists(loader)) return undefined;
  return {
    command: execPath,
    // The flags the `tsx` CLI would run the script with — but as *our* child. Spawning the CLI instead makes it
    // start a second node process, and that child allocates a console window of its own (measured: the window the
    // upgrade used to pop up).
    args: ['--require', preflight, '--import', pathToFileURL(loader).href, file],
    kind: 'tsx',
    description: `tsx 运行时（node ${relative}）`,
  };
}

/**
 * `<node dir>/node_modules/npm/bin/npm-cli.js` — what `npm.cmd` invokes (a `node.exe` next to
 * `node_modules/npm/bin/npm-cli.js`), minus the batch shim and its console window. Absent when npm lives elsewhere
 * (volta, a corepack-only install), hence the `cmd.exe` fallback above.
 */
function npmCliPath(execPath: string, exists: (file: string) => boolean): string | undefined {
  const candidate = path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return exists(candidate) ? candidate : undefined;
}

// ------------------------------------------------------------ win32 start / stop

/** A freshly spawned process reports a tiny uptime; anything older than this cannot be the one we just started. */
const WIN32_UPTIME_SLACK_MS = 5_000;

interface StartVerification {
  /** Hard failures: the responding instance cannot be confirmed to be ours. */
  problems: string[];
  /** Soft findings worth surfacing without failing an otherwise healthy start. */
  warnings: string[];
  lockPid?: number;
  healthUptime?: number;
}

/**
 * Bind a successful `/health` answer to the instance *we* just spawned.
 *
 * HTTP 200 alone is not evidence: a predecessor that did not really stop (or a second instance on the same port)
 * answers just as happily, and the upgrade would report a green step for a service that is still running the old
 * code. The checks close that hole:
 *
 *   1. the runtime lock points at a live pid — a started instance always writes it;
 *   2. that pid is not the pid that held the lock before this start (stale lock file, or a survivor);
 *   3. `/health`'s `uptime` is not larger than the time elapsed since the spawn — an old process reports hours.
 *
 * (2) is a warning rather than a failure: Windows recycles pids, so an equal value is suspicious but not proof.
 * (1) and (3) are hard failures.
 */
export function verifyStartedInstance(params: {
  port: number;
  spawnedPid: number;
  previousPid?: number;
  lock: LockStatus;
  health: HealthCheckResult | undefined;
  elapsedMs: number;
}): StartVerification {
  const { port, spawnedPid, previousPid, lock, health, elapsedMs } = params;
  const problems: string[] = [];
  const warnings: string[] = [];

  if (!lock.running || !lock.pid) {
    problems.push(`运行时锁没有指向活着的实例（${lock.message}）`);
  }
  if (lock.pid !== undefined && previousPid !== undefined && lock.pid === previousPid) {
    warnings.push(`运行时锁里的 PID 仍是启动前的 ${previousPid}（可能是 PID 复用，也可能是旧实例没真的停）`);
  }
  const uptime = typeof health?.uptime === 'number' ? health.uptime : undefined;
  if (uptime !== undefined && uptime * 1000 > elapsedMs + WIN32_UPTIME_SLACK_MS) {
    problems.push(
      `端口 ${port} 的 /health 报告 uptime ${uptime}s，超过本次启动耗时 ${Math.round(elapsedMs / 1000)}s —— ` +
        '应答的可能是另一个实例（旧实例没停干净，或端口被别的实例占用）',
    );
  }
  if (!health) {
    problems.push(`探活没有返回可判定的结果，无法确认应答者就是新拉起的实例 (PID: ${spawnedPid})`);
  }

  return {
    problems,
    warnings,
    ...(lock.pid === undefined ? {} : { lockPid: lock.pid }),
    ...(uptime === undefined ? {} : { healthUptime: uptime }),
  };
}

/**
 * The port a service started by this module listens on: the caller's `port`, else `PI_BOT_PORT`, else 3210.
 * Exported for `test/daemon-import.test.ts`, which has to prove the default survived dropping the `config.js` import.
 */
export function resolvePort(config: DaemonConfig): number {
  return config.port ?? Number(process.env.PI_BOT_PORT ?? DEFAULT_PORT);
}

async function startDaemonWin32(
  config: DaemonConfig,
  rt: DaemonRuntime,
  previousPid: number | undefined,
): Promise<{ ok: boolean; message: string }> {
  const port = resolvePort(config);
  const repoRoot = path.resolve(config.repoRoot ?? findRepoRoot());
  const launch = resolveWin32LaunchCommand(rt.self, { repoRoot });
  const dataDir = path.resolve(config.dataDir);
  // The file `pi-bot logs` reads on Windows (`locateLogFile` falls back to `<data>/live.log`).
  const logFile = path.join(dataDir, 'live.log');

  // 前置步骤单独兜异常：数据目录不可写、`live.log` 被别的程序独占打开（Windows 上很常见）时，异常会一路
  // 冒到 `runUpgrade`，报告停在 `finished:false`，网页一直转「升级中」。这里转成结构化失败，让流水线能收尾。
  let logFd: number;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    logFd = rt.openLogFd(logFile);
  } catch (error) {
    return {
      ok: false,
      message:
        `启动失败: 无法准备日志文件 ${logFile}: ${messageOf(error)}` +
        '（数据目录是否可写？日志文件是否被别的程序占用？）',
    };
  }

  let child: child_process.ChildProcess;
  try {
    child = rt.spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      // Detached + file stdio + unref: the replacement must outlive the process that starts it (the upgrade runner
      // exits as soon as the probe passes). Inheriting the parent's pipes would cut its stdout when that happens.
      // `launch.detached` is false only for the cmd.exe fallback: a *detached* console process allocates a console
      // window of its own and `windowsHide` does not reach it (see `Win32LaunchCommand.detached`).
      detached: launch.detached,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      ...(launch.verbatim ? { windowsVerbatimArguments: true } : {}),
      // Full inheritance (PATH, tokens, model config) plus the two values that decide *which* instance this is.
      env: { ...rt.self.env, PI_BOT_DATA: dataDir, PI_BOT_PORT: String(port) },
    });
    child.unref();
  } catch (error) {
    return {
      ok: false,
      message: `启动命令执行失败 (${launch.description}): ${messageOf(error)}；日志: ${logFile}`,
    };
  } finally {
    rt.closeFd(logFd);
  }

  const pid = child.pid;
  if (pid === undefined) {
    return {
      ok: false,
      message: `启动命令没有返回进程号 (${launch.description})，请查看日志: ${logFile}`,
    };
  }

  const timeoutMs = config.healthTimeoutMs ?? DEFAULT_WIN32_HEALTH_TIMEOUT_MS;
  // 回退到 npm 时把原因带在结论里：升级 runner 的 argv[1] 是 bin/pi-bot.mjs，认不出服务入口。
  const fallbackNote =
    launch.kind === 'npm' || launch.kind === 'cmd' ? '（认不出当前实例的入口，回退 package.json 的 start 脚本）' : '';
  // 留下最后一次探活结果：它的 uptime 是「这个端口上的服务是不是刚起来的」的唯一证据。
  let lastHealth: HealthCheckResult | undefined;
  const probe = await waitForHealth(
    async (probePort, probeTimeout) => {
      const health = await rt.probeHealth(probePort, probeTimeout);
      lastHealth = health;
      return health;
    },
    port,
    timeoutMs,
    config.healthIntervalMs ?? WIN32_HEALTH_INTERVAL_MS,
  );
  if (probe.ok) {
    // 「HTTP 200」不等于「我拉起来的那个实例在应答」：可能是没停干净的旧实例。四联校验见 verifyStartedInstance。
    const verification = verifyStartedInstance({
      port,
      spawnedPid: pid,
      previousPid,
      lock: rt.readLock(dataDir),
      health: lastHealth,
      elapsedMs: probe.waitedMs,
    });
    if (verification.problems.length === 0) {
      // npm 回退时 `pid` 是包装进程（cmd.exe），真正持锁的是它的子孙：报锁里的那个才是运维要看的。
      const servicePid = verification.lockPid ?? pid;
      const pidText =
        servicePid === pid ? `PID: ${servicePid}` : `PID: ${servicePid}（npm 包装进程 ${pid}）`;
      return {
        ok: true,
        message:
          `已通过 ${launch.description} 启动服务 (${pidText})，` +
          `探活通过（端口 ${port}，uptime ${verification.healthUptime ?? '?'}s，` +
          `${probe.attempts} 次尝试 / ${Math.round(probe.waitedMs / 1000)}s），` +
          `运行时锁 PID: ${verification.lockPid ?? '?'}，日志: ${logFile}${fallbackNote}` +
          (verification.warnings.length > 0 ? `；注意: ${verification.warnings.join('；')}` : ''),
      };
    }

    // 探活「通过」但证据不闭合：当失败处理，别让升级拿着假绿灯往下走。
    const cleanup = await stopWin32Process(rt, pid, 5_000, dataDir);
    return {
      ok: false,
      message:
        `已通过 ${launch.description} 拉起服务 (PID: ${pid})，/health (端口 ${port}) 有响应，` +
        `但没能确认就是新实例：${verification.problems.join('；')}；` +
        `${cleanup.released ? '已结束这次拉起的进程，' : '结束这次拉起的进程失败(需手动检查)，'}` +
        `请查看日志 ${logFile}${fallbackNote}`,
    };
  }

  // A half-started instance keeps the runtime lock and the database handles, which would make the following
  // rollback restart wait up to 10 minutes for the lock: take it down before reporting the failure.
  const cleanup = await stopWin32Process(rt, pid, 5_000, dataDir);
  return {
    ok: false,
    message:
      `已通过 ${launch.description} 拉起服务 (PID: ${pid})，但 ${Math.round(timeoutMs / 1000)} 秒内 ` +
      `/health (端口 ${port}) 未通过: ${probe.error ?? '未知错误'}；` +
      `${cleanup.released ? '已结束这次拉起的进程，' : '结束这次拉起的进程失败(需手动检查)，'}` +
      `请查看日志 ${logFile}（端口是否与 PI_BOT_PORT 一致也要确认）${fallbackNote}`,
  };
}

/**
 * Whether `pid` is a process this one lives under, so `taskkill /T` on it would end this call too.
 *
 * Two cheap checks, no extra process:
 *
 *   1. `rt.ppid === pid` — the detached upgrade runner's parent *is* the service it replaces;
 *   2. `PI_BOT_SERVICE_PID === pid` — the service stamps its own pid into the environment when it takes the runtime
 *      lock, and every descendant inherits it. Without (2), a CLI started from the service's bash tool
 *      (`ppid` = bash, not the service) would tree-kill the service *and* itself, leaving the service stopped with
 *      nobody left to start it.
 */
function wouldKillSelfWithTree(rt: DaemonRuntime, pid: number): boolean {
  if (rt.ppid !== undefined && rt.ppid === pid) return true;
  const stamped = Number(rt.self.env[SERVICE_PID_ENV]);
  return Number.isSafeInteger(stamped) && stamped > 0 && stamped === pid;
}

/**
 * Stop one Windows process: graceful first, then a force kill, then `TerminateProcess` through node.
 *
 * `taskkill` without `/F` only posts `WM_CLOSE`, and a console process (`node` under `npm start`) answers
 * "只能强制终止该进程(带 /F 选项)". That refusal is expected — the escalation is what actually stops the service, and
 * every step is recorded in `trail` so a timeout can say what was tried.
 */
async function stopWin32Process(
  rt: DaemonRuntime,
  pid: number,
  timeoutMs: number,
  dataDir: string,
): Promise<{ released: boolean; summary: string; trail: string }> {
  const started = rt.now();
  const budget = (): number => Math.max(MIN_LOCK_WAIT_MS, timeoutMs - (rt.now() - started));
  const trail: string[] = [];

  const graceful = rt.exec('taskkill', ['/PID', String(pid)]);
  trail.push(`taskkill /PID ${pid} → exit ${graceful.code}`);
  if (graceful.code === 0 && (await rt.waitLock(dataDir, Math.min(WIN32_GRACEFUL_WAIT_MS, budget())))) {
    return { released: true, summary: 'taskkill 优雅结束进程', trail: trail.join('；') };
  }

  // `/T` also takes the children (no orphaned MCP/bash subprocesses), but a tree kill of a process we live *under*
  // kills this process too: the detached upgrade runner has the service as its parent, and a CLI started from the
  // service's bash tool is its grandchild. In that case kill the service alone and let its wrappers (`cmd`, `npm`)
  // exit on their own.
  const tree = !wouldKillSelfWithTree(rt, pid);
  const hardArgs = tree ? ['/T', '/F', '/PID', String(pid)] : ['/F', '/PID', String(pid)];
  const hard = rt.exec('taskkill', hardArgs);
  trail.push(`taskkill ${hardArgs.join(' ')} → exit ${hard.code}`);
  if (await rt.waitLock(dataDir, budget())) {
    return {
      released: true,
      summary: tree
        ? 'taskkill /T /F 强制结束进程树'
        : 'taskkill /F 强制结束进程（当前进程是它的子进程/在它的进程树里，跳过 /T，否则会把当前进程一起结束）',
      trail: trail.join('；'),
    };
  }

  // `taskkill` unusable (missing, elevated process): go through node, which maps SIGTERM to TerminateProcess.
  try {
    rt.kill(pid, 'SIGTERM');
    trail.push(`process.kill(${pid}, SIGTERM)`);
  } catch (error) {
    trail.push(`process.kill(${pid}, SIGTERM) → ${messageOf(error)}`);
  }
  if (await rt.waitLock(dataDir, budget())) {
    return { released: true, summary: 'process.kill(SIGTERM) 强制结束进程', trail: trail.join('；') };
  }

  return { released: false, summary: '', trail: trail.join('；') };
}

// ------------------------------------------------------------ public API

export async function startDaemon(
  config = getDefaultDaemonConfig(),
  runtime: Partial<DaemonRuntime> = {},
): Promise<{ ok: boolean; message: string }> {
  const rt = defaultDaemonRuntime(runtime);
  const currentLock = rt.readLock(config.dataDir);
  if (currentLock.running) {
    return {
      ok: false,
      message: `服务已经在运行中 (PID: ${currentLock.pid})，无需重复启动。`,
    };
  }

  const platform = rt.platform;
  if (platform === 'darwin') {
    const uid = process.getuid ? process.getuid() : 501;
    const target = `gui/${uid}/${config.serviceNameMac}`;
    // Try kickstart
    const res = rt.exec('launchctl', ['kickstart', '-k', target]);
    if (res.code === 0) {
      return { ok: true, message: `已通过 launchctl 启动服务: ${target}` };
    }
    // Fallback: try legacy launchctl start
    const legacyRes = rt.exec('launchctl', ['start', config.serviceNameMac || 'com.pibot.live']);
    if (legacyRes.code === 0) {
      return { ok: true, message: `已通过 launchctl start 启动服务: ${config.serviceNameMac}` };
    }
    return {
      ok: false,
      message: `启动 launchctl 守护服务失败: ${res.stderr || legacyRes.stderr || '未安装 launchd 服务'}`,
    };
  } else if (platform === 'linux') {
    const serviceName = config.serviceNameLinux || 'pi-bot';
    const res = rt.exec('systemctl', ['--user', 'start', serviceName]);
    if (res.code === 0) {
      return { ok: true, message: `已通过 systemctl --user start 启动服务: ${serviceName}` };
    }
    return {
      ok: false,
      message: `启动 systemd 用户服务失败: ${res.stderr || '未安装 systemd 用户服务'}`,
    };
  } else if (platform === 'win32') {
    // `currentLock.pid` 是启动前的（僵尸）锁主人：新实例的锁 PID 必须与它不同。
    return startDaemonWin32(config, rt, currentLock.pid);
  }

  return {
    ok: false,
    message: `当前平台 (${platform}) 暂不支持自动系统守护启动，请在后台执行 npm start。`,
  };
}

export async function stopDaemon(
  config = getDefaultDaemonConfig(),
  timeoutMs = 10000,
  runtime: Partial<DaemonRuntime> = {},
): Promise<{ ok: boolean; message: string }> {
  const rt = defaultDaemonRuntime(runtime);
  const lock = rt.readLock(config.dataDir);
  if (!lock.running && !lock.exists) {
    return {
      ok: true,
      message: '服务未在运行，无需停止。',
    };
  }

  const platform = rt.platform;

  if (platform === 'win32') {
    // 僵尸锁（进程已经没了）绝不能开枪：Windows 会复用 pid，taskkill 可能打到无关的新进程上。
    // 锁文件本身由下一次启动的 acquireRuntimeLock 接管。
    if (!lock.running) {
      return {
        ok: true,
        message:
          `服务未在运行（${lock.message}），没有需要停止的进程。` +
          '若它是以管理员权限启动的，当前用户可能看不到它，需要手动结束。',
      };
    }
    if (!lock.pid) {
      return { ok: false, message: `运行时锁报告在运行但没有 PID（${lock.message}），无法停止。` };
    }
    const outcome = await stopWin32Process(rt, lock.pid, timeoutMs, config.dataDir);
    if (outcome.released) {
      return { ok: true, message: `服务已停止（${outcome.summary}），运行时锁已释放。` };
    }
    return {
      ok: false,
      message:
        `服务停止超时 (${timeoutMs}ms)，锁文件仍未释放。已尝试: ${outcome.trail}。` +
        `可能需要手动排查进程 (PID ${lock.pid})，或确认它没有以管理员权限运行。`,
    };
  }

  let signaled = false;

  if (platform === 'darwin') {
    const uid = process.getuid ? process.getuid() : 501;
    const target = `gui/${uid}/${config.serviceNameMac}`;
    const res = rt.exec('launchctl', ['kill', 'SIGTERM', target]);
    if (res.code === 0) {
      signaled = true;
    } else {
      const stopRes = rt.exec('launchctl', ['stop', config.serviceNameMac || 'com.pibot.live']);
      if (stopRes.code === 0) signaled = true;
    }
  } else if (platform === 'linux') {
    const serviceName = config.serviceNameLinux || 'pi-bot';
    const res = rt.exec('systemctl', ['--user', 'stop', serviceName]);
    if (res.code === 0) signaled = true;
  }

  // Fallback: directly signal PID if available and launchctl/systemctl was not effective
  if (!signaled && lock.pid && lock.running) {
    try {
      rt.kill(lock.pid, 'SIGTERM');
      signaled = true;
    } catch {
      // ignore
    }
  }

  // Wait for .runtime.lock to release cleanly
  const released = await rt.waitLock(config.dataDir, timeoutMs);
  if (released) {
    return {
      ok: true,
      message: '服务已成功停止，运行时锁已优雅释放。',
    };
  }

  return {
    ok: false,
    message: `服务停止超时 (${timeoutMs}ms)，锁文件仍未释放。可能需要手动排查进程。`,
  };
}

/** Which half of a restart failed. */
export type RestartStage = 'stop' | 'start';

/**
 * Outcome of `restartDaemon`.
 *
 * `stage` separates two very different failure scenes: `stop` means the old instance is **still running** (kill
 * refused — typically an elevated process), `start` means the old one is gone and the replacement did not come up.
 * The upgrade pipeline rolls back on `start` only: resetting code and overwriting the databases under a live
 * service is worse than leaving it alone and asking a human to look.
 */
export interface RestartResult {
  ok: boolean;
  message: string;
  /** Set only when `ok` is false. */
  stage?: RestartStage;
}

export async function restartDaemon(
  config = getDefaultDaemonConfig(),
  timeoutMs = 10000,
  runtime: Partial<DaemonRuntime> = {},
): Promise<RestartResult> {
  const rt = defaultDaemonRuntime(runtime);
  const platform = rt.platform;

  // On Linux: if managed by systemd user service, use atomic native restart
  if (platform === 'linux') {
    const serviceName = config.serviceNameLinux || 'pi-bot';
    if (isSystemdManaged(serviceName, rt)) {
      const res = rt.exec('systemctl', ['--user', 'restart', serviceName]);
      if (res.code === 0) {
        return {
          ok: true,
          message: `已通过 systemctl --user restart 原子化重启服务: ${serviceName}`,
        };
      }
      // If native atomic restart returned error, fall back to stop & start
    }
  }

  // win32 lands here too: there is no supervisor to ask, so it is `taskkill` → detached spawn → `/health`.
  const stopResult = await stopDaemon(config, timeoutMs, rt);
  if (!stopResult.ok) {
    return {
      ok: false,
      stage: 'stop',
      message: `重启失败: 停止旧实例超时 (${stopResult.message})`,
    };
  }

  // Brief pause before starting up
  await rt.sleep(500);

  const startResult = await startDaemon(config, rt);
  if (!startResult.ok) {
    return {
      ok: false,
      stage: 'start',
      message: `重启失败: 旧实例已停止，但新实例没有起来 (${startResult.message})`,
    };
  }
  return {
    ok: true,
    message: `重启完成：${stopResult.message} ${startResult.message}`,
  };
}

/**
 * Check if the specified service is managed by systemd user daemon (Linux only).
 */
export function isSystemdManaged(serviceName = 'pi-bot', runtime: Partial<DaemonRuntime> = {}): boolean {
  const rt = defaultDaemonRuntime(runtime);
  if (rt.platform !== 'linux') return false;
  const activeRes = rt.exec('systemctl', ['--user', 'is-active', serviceName]);
  if (activeRes.code === 0) return true;
  const enabledRes = rt.exec('systemctl', ['--user', 'is-enabled', serviceName]);
  return enabledRes.code === 0;
}
