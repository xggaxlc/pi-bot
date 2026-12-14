import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  client,
  ndJsonStream,
  type ClientConnection,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk/unstable';
import type {
  AcpAgentConfig,
  AcpOptionChoiceView,
  AcpPermissionMode,
  AcpUsageView,
} from '../../contracts/acp.js';
import { ACP_AUTH_REQUIRED_MESSAGE } from '../../domain/acp-config.js';
import { createLogger } from '../../log.js';
import { applyBundledAcpEnvDefaults, resolveAcpSpawnSpec } from './bundled-command.js';
// 路径归属判据只有一份（`delete-lockers/paths.ts`，只依赖 `node:path`）：Windows 的大小写/分隔符细节两边
// 各写一遍迟早会漂开，而这里判错的后果是「该关的 ACP 会话没关，删 Bot 还是 EPERM」。
import { isPathInside } from '../delete-lockers/paths.js';
import {
  AcpClientError,
  buildUsageCommandArgs,
  errorMessageOf,
  isAuthLikeText,
  isAuthRequiredError,
  parseAcpUsageJson,
  selectPermissionOutcome,
  tryParseUsageObject,
} from './protocol-options.js';
import { createTimeoutControl, runWithTimeout } from './turn-watchdog.js';

const log = createLogger('acp-manager');

export const DEFAULT_IDLE_TTL_MS = 15 * 60_000;
/** How many hot ACP sessions one manager keeps alive. Each is a whole external CLI process. */
export const DEFAULT_MAX_WARM_SESSIONS = 8;
const MAX_STDERR_BYTES = 4096;
const MAX_USAGE_STDOUT_BYTES = 256 * 1024;

/**
 * Environment keys that belong to the platform and must never reach an external ACP CLI. `PI_BOT_DATA` alone hands it
 * every bot's memory, the secrets vault and the runtime DB; `PI_MODELS_PATH` / `PI_ACP_CONFIG_PATH` are our config
 * pointers; `PI_BOT_EXT_*` are extension trust boundaries. Provider keys (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, …) are
 * deliberately kept: the CLI needs its own login. Pattern-matched so future `PI_BOT_*` additions are covered by default.
 */
export function isPlatformOnlyEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    upper === 'PI_BOT_DATA' ||
    upper.startsWith('PI_BOT_') ||
    upper === 'PI_MODELS_PATH' ||
    upper === 'PI_ACP_CONFIG_PATH' ||
    upper === 'PI_MCP_CONFIG_PATH'
  );
}

/** The child environment of every ACP process: our own env minus platform-only keys, then the agent's `env`. */
export function buildAcpChildEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!isPlatformOnlyEnvKey(key)) env[key] = value;
  }
  for (const [key, value] of Object.entries(extraEnv ?? {})) {
    if (!isPlatformOnlyEnvKey(key)) env[key] = value;
  }
  return env;
}

export type AcpChildProcess = ChildProcessByStdio<Writable, Readable, Readable>;

export interface WarmSessionEntry {
  key: string;
  agentId: string;
  sessionId: string;
  cwd: string;
  customPath?: string;
  child: AcpChildProcess;
  connection: ClientConnection;
  init: InitializeResponse;
  modelConfigId?: string;
  thinkingConfigId?: string;
  models: AcpOptionChoiceView[];
  thinkingLevels: AcpOptionChoiceView[];
  initialModel?: string;
  initialThinkingLevel?: string;
  appliedModel?: string;
  appliedThinkingLevel?: string;
  supportsCloseSession: boolean;
  pendingSystemPromptFallback?: string;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  tail: Promise<void>;
  activeListener?: (notification: SessionNotification) => void;
  activeActivity?: () => void;
  activePermissionHandler?: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
  permissionMode: AcpPermissionMode;
}

export interface SpawnedConnection {
  child: AcpChildProcess;
  connection: ClientConnection;
  init: InitializeResponse;
  stderrTail: () => string;
  close: () => Promise<void>;
}

function createSpawnErrorMessage(command: string, error: unknown, stderr: string): string {
  const errObj = error as { code?: string; message?: string };
  if (errObj?.code === 'ENOENT') {
    return `找不到命令 "${command}"，请确认对应 CLI 已安装并位于 PATH 中（或填写绝对路径）`;
  }
  const base = errorMessageOf(error);
  const tail = stderr.trim();
  return tail && !base.includes(tail) ? `${base} (${tail.slice(-300)})` : base;
}

function appendBounded(current: string, chunk: string, maxLen: number): string {
  const next = current + chunk;
  return next.length > maxLen ? next.slice(-maxLen) : next;
}

/**
 * Signals the child's **whole process group**. Spawned with `detached: true` it is its own group leader, so `kill(-pid)`
 * reaches `npx`/shell wrappers and every process they forked — killing only the direct child used to leave the real
 * agent (and its file watchers) behind. Windows has no negative-pid semantics; there we fall back to the direct child.
 */
export function killAcpProcessGroup(
  child: { pid?: number; kill(signal?: NodeJS.Signals | number): boolean },
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (pid && process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // group already gone, or the child was not a group leader: fall through
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

/**
 * `taskkill /PID <pid> /T /F`：`/T` 连子进程树一起，`/F` 强制。
 *
 * Windows 没有负 pid 的进程组语义，`child.kill()` 只能结束直接子进程 —— 而 ACP 的真实 CLI 通常是 `npx`
 * 包装器 fork 出来的孙进程，它活下来就把工作目录顶在 Bot 目录里，删除时的 `rename` 一直 EPERM（规格 §3.2）。
 * 参数走数组、不拼 shell；失败（命令不在、权限不足）就当没发生，由调用方回落 `child.kill`。
 */
function killWindowsProcessTree(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        shell: false,
      });
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // 已经退出
      }
      finish(false);
    }, 3000);
    timer.unref?.();
    child.once('error', () => finish(false));
    child.once('exit', (code) => finish(code === 0));
  });
}

/** `terminateProcess` 的可注入项：默认值就是生产行为，测试用它换短时限 / 假平台 / 假信号。 */
export interface TerminateProcessOptions {
  /** 判定平台，默认 `process.platform`。 */
  platform?: NodeJS.Platform;
  /** win32 的整树结束，默认 `taskkill /PID <pid> /T /F`。 */
  killTree?: (pid: number) => Promise<boolean>;
  /** 给进程组 / 子进程发信号，默认 `killAcpProcessGroup`。 */
  killGroup?: (child: AcpChildProcess, signal: NodeJS.Signals) => void;
  /** 发完 graceful 信号之后等退出多久，默认 1000ms。 */
  termWaitMs?: number;
  /** 补了 SIGKILL 之后再等多久，默认 1000ms。 */
  killWaitMs?: number;
}

const DEFAULT_TERM_WAIT_MS = 1000;
const DEFAULT_KILL_WAIT_MS = 1000;

function hasExited(child: { exitCode: number | null; signalCode: NodeJS.Signals | null }): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * 等 `exit`，最多 `ms` 毫秒：事件先到就 `true`，到点还活着就 `false`。只挂自己的一次性监听、settle 时
 * 摘掉——`exit` 是共享事件（`register` 也挂着），不能吃掉也不能攒监听。
 */
async function waitForExit(child: AcpChildProcess, ms: number): Promise<boolean> {
  if (hasExited(child)) return true;
  if (ms <= 0) return hasExited(child);
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(ok);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(hasExited(child)), ms);
    timer.unref?.();
    child.once('exit', onExit);
  });
}

/**
 * 结束一个 ACP 子进程，并**确认它真的走了**（#878）：`true` = 看到了 exit（或本来已退出），`false` = 终止
 * 请求已发出但期限内没确认退出。以前这里 1 秒计时器到点就 resolve、`taskkill` 更是 fire-and-forget，
 * 「进程还活着」被当成「已结束」，删 Bot 时目录照样 EPERM。分阶段、总预算有界：先 graceful（win32 先
 * await `taskkill /T /F`，其余 SIGTERM）等 `termWaitMs`，还活着再补 SIGKILL 等 `killWaitMs`。
 */
export async function terminateProcess(
  child: AcpChildProcess,
  options: TerminateProcessOptions = {},
): Promise<boolean> {
  if (hasExited(child)) return true;
  const platform = options.platform ?? process.platform;
  const killTree = options.killTree ?? killWindowsProcessTree;
  const killGroup = options.killGroup ?? killAcpProcessGroup;
  const termWaitMs = options.termWaitMs ?? DEFAULT_TERM_WAIT_MS;
  const killWaitMs = options.killWaitMs ?? DEFAULT_KILL_WAIT_MS;

  try {
    child.stdin.end();
  } catch {
    // ignore
  }

  const pid = child.pid;
  // 没有 pid 就发不出信号（spawn 失败那条路径）：只能承认「没确认退出」。
  if (pid === undefined) return hasExited(child);

  if (platform === 'win32') {
    let killed = false;
    try {
      // 必须 await：`taskkill /T /F` 自己最多跑 3 秒，不等它就等于什么都没确认。
      killed = await killTree(pid);
    } catch {
      killed = false;
    }
    if (!killed && !hasExited(child)) killGroup(child, 'SIGTERM');
  } else {
    killGroup(child, 'SIGTERM');
  }
  if (await waitForExit(child, termWaitMs)) return true;
  killGroup(child, 'SIGKILL');
  return await waitForExit(child, killWaitMs);
}

/**
 * The working directory of an ACP child process. A configured path must exist and be a directory; a wrong path is an
 * error, never a silent `process.cwd()` (that used to hand the server's own repo to an external CLI). Only when
 * nothing is configured at all do we fall back to a neutral scratch dir — `session/new` requires one, and probing an
 * agent before its first edit must stay possible.
 */
export function resolveWorkingDir(preferred?: string): string {
  const wanted = preferred?.trim();
  if (!wanted) {
    const fallback = path.join(os.tmpdir(), 'pi-bot-acp');
    try {
      fs.mkdirSync(fallback, { recursive: true });
    } catch {
      return os.tmpdir();
    }
    return fallback;
  }
  if (!path.isAbsolute(wanted)) {
    throw new AcpClientError('runtime', `ACP 工作目录必须是绝对路径：${wanted}`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(wanted);
  } catch {
    throw new AcpClientError('runtime', `ACP 工作目录不存在：${wanted}`);
  }
  if (!stat.isDirectory()) {
    throw new AcpClientError('runtime', `ACP 工作目录不是目录：${wanted}`);
  }
  return wanted;
}

export async function spawnAndInitializeProcess(
  config: AcpAgentConfig,
  options: {
    cwd?: string;
    permissionMode?: AcpPermissionMode;
    onUpdate?: (notification: SessionNotification) => void;
    onCustomNotification?: (method: string, params: unknown) => void;
    onPermissionRequest?: (sessionId: string) => void;
    handlePermissionRequest?: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse | undefined>;
    signal?: AbortSignal;
    timeoutMs?: number;
    clientVersion: string;
  },
): Promise<SpawnedConnection> {
  const cwd = resolveWorkingDir(options.cwd ?? config.cwd);
  const permissionMode = options.permissionMode ?? config.permissionMode ?? 'follow_policy';
  const spec = resolveAcpSpawnSpec(config.command, config.args ?? [], permissionMode);
  const child = spawn(spec.command, spec.args, {
    cwd,
    env: applyBundledAcpEnvDefaults(config, permissionMode, buildAcpChildEnv(config.env)),
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    // Windows 上不加这个，每启动一次 ACP 子进程就弹一个控制台窗口。
    windowsHide: true,
    // Its own process group, so `terminateProcess` can kill a wrapper together with everything it forked.
    detached: process.platform !== 'win32',
  }) as AcpChildProcess;

  let stderrBuf = '';
  child.stderr.on('data', (chunk: Buffer | string) => {
    stderrBuf = appendBounded(stderrBuf, chunk.toString(), MAX_STDERR_BYTES);
  });
  child.stdin.on('error', () => {
    // Ignore EPIPE when child exits mid-write
  });

  const spawnExitPromise = new Promise<never>((_resolve, reject) => {
    child.once('error', (err) => reject(err));
    child.once('exit', (code, signal) => {
      reject(
        new Error(
          `ACP 进程已提前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(-300)}` : ''}`,
        ),
      );
    });
  });
  // Prevent unhandled rejection if exit happens after init succeeds
  spawnExitPromise.catch(() => {});

  const app = client({ name: 'pi-bot-acp-client' })
    .onRequest(CLIENT_METHODS.session_request_permission, async (ctx) => {
      options.onPermissionRequest?.(ctx.params.sessionId);
      if (options.handlePermissionRequest) {
        const handled = await options.handlePermissionRequest(ctx.params);
        if (handled) return handled;
      }
      return selectPermissionOutcome(
        permissionMode,
        ctx.params.toolCall?.kind,
        ctx.params.options ?? [],
      );
    })
    .onNotification(CLIENT_METHODS.session_update, (ctx) => {
      options.onUpdate?.(ctx.params);
    })
    .onNotification('*', (ctx) => {
      options.onCustomNotification?.(ctx.method, ctx.params);
    });

  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );
  const connection = app.connect(stream);

  const close = async () => {
    try {
      connection.close();
    } catch {
      // ignore
    }
    await terminateProcess(child);
  };

  const timeout =
    options.timeoutMs !== undefined ? createTimeoutControl(options.timeoutMs) : undefined;
  const combinedSignal =
    options.signal && timeout
      ? AbortSignal.any([options.signal, timeout.signal])
      : options.signal ?? timeout?.signal;

  try {
    const init = await Promise.race([
      connection.agent.request(
        AGENT_METHODS.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { auth: { terminal: true } },
          clientInfo: { name: 'pi-bot', version: options.clientVersion },
        },
        combinedSignal ? { cancellationSignal: combinedSignal, stopWaitingOnCancel: true } : undefined,
      ),
      spawnExitPromise,
    ]);
    return {
      child,
      connection,
      init,
      stderrTail: () => stderrBuf,
      close,
    };
  } catch (error) {
    await close();
    throw new AcpClientError(
      isAuthRequiredError(error) ? 'auth_required' : 'runtime',
      createSpawnErrorMessage(config.command, error, stderrBuf),
      { cause: error },
    );
  } finally {
    timeout?.clear();
  }
}

export async function runUsageCliCommand(
  id: string,
  config: AcpAgentConfig,
  probeTimeoutMs: number,
  now: () => number,
): Promise<AcpUsageView> {
  const cwd = resolveWorkingDir(config.cwd);
  const usageArgs = buildUsageCommandArgs(config.args ?? []);
  const env = { ...process.env, ...config.env };

  return await new Promise<AcpUsageView>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(config.command, usageArgs, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        reject(new AcpClientError('runtime', `找不到命令 "${config.command}"，请确认已安装并在 PATH 中`, { cause: err }));
      } else {
        reject(new AcpClientError('runtime', errorMessageOf(err), { cause: err }));
      }
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const killChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      const forceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 800);
      forceTimer.unref?.();
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killChild();
      settled = true;
      reject(new AcpClientError('timeout', `查询 ACP 订阅额度超时 (${Math.round(probeTimeoutMs / 1000)}s)`));
    }, probeTimeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length >= MAX_USAGE_STDOUT_BYTES) return;
      stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stdout.length > MAX_USAGE_STDOUT_BYTES) {
        stdout = stdout.slice(0, MAX_USAGE_STDOUT_BYTES);
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length >= MAX_STDERR_BYTES) return;
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderr.length > MAX_STDERR_BYTES) {
        stderr = stderr.slice(-MAX_STDERR_BYTES);
      }
    });

    child.once('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (err.code === 'ENOENT') {
        reject(new AcpClientError('runtime', `找不到命令 "${config.command}"，请确认已安装并在 PATH 中`, { cause: err }));
      } else {
        reject(new AcpClientError('runtime', errorMessageOf(err), { cause: err }));
      }
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (timedOut) return;

      const trimmedErr = stderr.trim();
      if (code !== 0) {
        // Even with non-zero exit code, check if stdout still carries structured error/auth info
        const parsedObj = tryParseUsageObject(stdout);
        if (parsedObj && parsedObj.status === 'SUCCESS') {
          try {
            resolve(parseAcpUsageJson(id, stdout, now()));
            return;
          } catch {
            // fall through to error handling below
          }
        }
        if (isAuthLikeText(`${trimmedErr}\n${stdout}`)) {
          reject(new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE));
          return;
        }
        reject(
          new AcpClientError(
            'runtime',
            trimmedErr || `查询额度命令退出码 ${code ?? 'unknown'}`,
          ),
        );
        return;
      }

      try {
        resolve(parseAcpUsageJson(id, stdout, now()));
      } catch (err) {
        reject(err);
      }
    });
  });
}

/** `WarmSessionPool` 的可注入项：只给测试。 */
export interface WarmSessionPoolOptions {
  /**
   * 怎么结束子进程并**确认**退出，默认 `terminateProcess`。测试里的子进程是假的，真实现会往
   * `process.kill(-pid)` 发信号，注入进来才能验「没确认退出」那条分支。
   */
  terminate?: (child: AcpChildProcess) => Promise<boolean>;
}

export class WarmSessionPool {
  private readonly sessions = new Map<string, WarmSessionEntry>();

  /**
   * 「终止请求已发出、但没确认退出」的会话（#878），key 同 `sessions`。淘汰时条目必须先离开 `sessions`
   * （不能被新 turn 复用），但进程可能还活着、cwd 还顶着 Bot 目录；丢掉它 = 409 扫描看不见这个占用者，
   * 删除流程只能看到一个「没人占着」的 EPERM。留档后：`sessionsUnderDir` 会列出来，
   * `closeSessionsUnderDir` 会再试一次，真退出时由一次性 `exit` 监听摘掉。不计入 `sessions.size`。
   */
  private readonly pendingExits = new Map<string, WarmSessionEntry>();

  private readonly terminate: (child: AcpChildProcess) => Promise<boolean>;

  constructor(
    private readonly idleTtlMs: number,
    private readonly maxWarmSessions: number,
    private readonly now: () => number,
    options: WarmSessionPoolOptions = {},
  ) {
    this.terminate = options.terminate ?? ((child) => terminateProcess(child));
  }

  warmKey(agentId: string, sessionId: string, sessionScope?: string): string {
    return sessionScope ? `${agentId}::${sessionScope}::${sessionId}` : `${agentId}::${sessionId}`;
  }

  get(key: string): WarmSessionEntry | undefined {
    return this.sessions.get(key);
  }

  isReusable(entry: WarmSessionEntry, cwd: string): boolean {
    return (
      !entry.connection.signal.aborted &&
      entry.child.exitCode === null &&
      entry.cwd === cwd
    );
  }

  armIdleTimer(entry: WarmSessionEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.lastUsedAt = this.now();
    entry.idleTimer = setTimeout(() => {
      void this.evictWarmSession(entry.key);
    }, this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  async evictWarmSession(key: string): Promise<void> {
    const entry = this.sessions.get(key);
    if (!entry) {
      // 只有 pending：上一轮已经发过终止、没确认退出，这次只重试终止，不再重复 `session/close` 与
      // `connection.close()`（第一次已经做过了）。
      const pending = this.pendingExits.get(key);
      if (pending) await this.terminateTracked(key, pending);
      return;
    }
    this.sessions.delete(key);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    // 首次淘汰才做 graceful；同一个 key 还挂在 pending 上时说明这两步已经走过一遍。
    if (!this.pendingExits.has(key)) await this.closeSessionGracefully(entry);
    await this.terminateTracked(key, entry);
  }

  /** 一次性清理：`session/close` + `connection.close()`，失败都吞掉（淘汰路径不因对端不客气而抛）。 */
  private async closeSessionGracefully(entry: WarmSessionEntry): Promise<void> {
    if (entry.supportsCloseSession) {
      try {
        await runWithTimeout(1500, (signal) =>
          entry.connection.agent.request(
            AGENT_METHODS.session_close,
            { sessionId: entry.sessionId },
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          ),
        );
      } catch {
        // ignore close failure on eviction
      }
    }
    try {
      entry.connection.close();
    } catch {
      // ignore
    }
  }

  /** 终止并按结果决定要不要留在 `pendingExits`；摘除一律按身份，同一 key 已有新进程时不连累新条目。 */
  private async terminateTracked(key: string, entry: WarmSessionEntry): Promise<void> {
    const confirmed = await this.terminate(entry.child);
    const tracked = this.pendingExits.get(key);
    // 确认退出，或者本来就没有可跟踪的 pid（spawn 失败）：不留档。
    if (confirmed || !isLiveEntry(entry)) {
      if (tracked === entry) this.pendingExits.delete(key);
      return;
    }
    // 已在册：监听早挂好了，只重试终止（重挂监听会撞 MaxListeners）。
    if (tracked === entry) return;
    if (tracked) {
      log.warn(
        `ACP 进程未确认退出，但 ${key} 已有待退出进程 pid=${String(tracked.child.pid)}：pid=${String(entry.child.pid)} 不再跟踪`,
      );
      return;
    }
    this.pendingExits.set(key, entry);
    entry.child.once('exit', () => {
      if (this.pendingExits.get(key) === entry) this.pendingExits.delete(key);
    });
  }

  async enforceWarmSessionLimit(keepKey?: string): Promise<void> {
    if (this.sessions.size <= this.maxWarmSessions) return;
    // Busy sessions are never evicted mid-turn: their `tail` promise is what the caller is awaiting.
    const candidates = [...this.sessions.values()]
      .filter((entry) => entry.key !== keepKey && entry.activeListener === undefined)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    while (this.sessions.size > this.maxWarmSessions && candidates.length > 0) {
      const victim = candidates.shift();
      if (!victim) break;
      log.info(
        `ACP warm session limit (${this.maxWarmSessions}) reached: evicting ${victim.agentId}/${victim.sessionId}`,
      );
      await this.evictWarmSession(victim.key);
    }
    if (this.sessions.size > this.maxWarmSessions) {
      log.warn(
        `ACP warm sessions still ${this.sessions.size} > ${this.maxWarmSessions}: every candidate is busy`,
      );
    }
  }

  async register(key: string, entry: WarmSessionEntry): Promise<void> {
    const previous = this.sessions.get(key);
    if (previous) {
      await this.evictWarmSession(key);
    }
    this.sessions.set(key, entry);
    entry.child.once('exit', () => {
      if (this.sessions.get(key) === entry) {
        this.sessions.delete(key);
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
      }
    });
  }

  enqueue<T>(entry: WarmSessionEntry, fn: () => Promise<T>): Promise<T> {
    const run = entry.tail.then(() => fn());
    entry.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async evictSession(agentId: string, sessionId: string, sessionScope?: string): Promise<void> {
    await this.evictWarmSession(this.warmKey(agentId, sessionId, sessionScope));
  }

  async closeSessionsForAgent(agentId: string): Promise<void> {
    const keys = [...this.sessions.values()]
      .filter((entry) => entry.agentId === agentId)
      .map((entry) => entry.key);
    await Promise.all(keys.map((key) => this.evictWarmSession(key)));
  }

  async closeAll(): Promise<void> {
    // pending 也再试一次（关服务时多一次机会），但每个 key 只做一次尝试，不在这里循环等。
    const keys = [...new Set([...this.sessions.keys(), ...this.pendingExits.keys()])];
    await Promise.all(keys.map((key) => this.evictWarmSession(key)));
  }

  /**
   * 还活着、且 cwd 落在这个目录里的会话（只读）。「cwd 在目录里」这种占用**没有文件句柄**，Restart Manager
   * 查不到，只有平台自己记着的会话进程能被指认（规格 §3.2）；已发终止但没确认退出的也要列（#878）：
   * 进程还活着就还锁着目录，从列表里消失只会让用户看到一个没有任何占用者的 EPERM。
   */
  sessionsUnderDir(dir: string): WarmSessionProcess[] {
    const found = new Map<string, WarmSessionProcess>();
    for (const entry of [...this.sessions.values(), ...this.pendingExits.values()]) {
      if (found.has(entry.key)) continue;
      if (!isLiveEntry(entry)) continue;
      if (!isPathInside(dir, entry.cwd)) continue;
      found.set(entry.key, { pid: entry.child.pid as number, cwd: entry.cwd, agentId: entry.agentId, sessionId: entry.sessionId });
    }
    return [...found.values()];
  }

  /**
   * 关掉 cwd 落在这个目录里的会话，返回处理的会话数。
   *
   * 走 `evictWarmSession`：先 `session/close`、再 `connection.close()`、最后 `terminateProcess`。Windows 上
   * 最后一步是 `taskkill /T /F`，`npx` 包装器和它 fork 出来的真正的 CLI 会一起退出 —— 少关一个，目录就还锁着。
   * pending 里的条目也会再试一次终止（不再重复 graceful）。
   */
  async closeSessionsUnderDir(dir: string): Promise<number> {
    const keys = new Set<string>();
    for (const entry of [...this.sessions.values(), ...this.pendingExits.values()]) {
      if (!isLiveEntry(entry)) continue;
      if (!isPathInside(dir, entry.cwd)) continue;
      keys.add(entry.key);
    }
    await Promise.all([...keys].map((key) => this.evictWarmSession(key)));
    return keys.size;
  }
}

/** 一个还活着、且 cwd 落在某个 Bot 目录里的热会话进程。 */
export interface WarmSessionProcess {
  pid: number;
  cwd: string;
  agentId: string;
  sessionId: string;
}

function isLiveEntry(entry: WarmSessionEntry): boolean {
  return entry.child.pid !== undefined && entry.child.exitCode === null && entry.child.signalCode === null;
}
