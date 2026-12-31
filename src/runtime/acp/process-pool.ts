import { spawn, type ChildProcessByStdio } from 'node:child_process';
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
} from '../../contracts/acp.js';
import { createLogger } from '../../log.js';
import { applyBundledAcpEnvDefaults, resolveAcpSpawnSpec } from './bundled-command.js';
// 路径归属判据只有一份（`delete-lockers/paths.ts`，只依赖 `node:path`）：Windows 的大小写/分隔符细节两边
// 各写一遍迟早会漂开，而这里判错的后果是「该关的 ACP 会话没关，删 Bot 还是 EPERM」。
import { isPathInside } from '../delete-lockers/paths.js';
import {
  AcpClientError,
  errorMessageOf,
  isAuthRequiredError,
  selectPermissionOutcome,
} from './protocol-options.js';
import { createTimeoutControl, runWithTimeout } from './turn-watchdog.js';
import { redactSecretsInText, sliceRedactedTail } from './output-sanitize.js';
import { createProtocolTap, createStderrCapture } from './protocol-log.js';
import {
  acpElicitationKey,
  cancelAcpElicitations,
  createAcpElicitationHandlers,
  ACP_ELICITATION_CREATE,
  ACP_ELICITATION_COMPLETE,
} from './elicitation-handler.js';
import { resolveWorkingDir } from './usage-cli.js';
import type { AcpSessionModeState } from './manager/session-mode.js';

export { resolveWorkingDir, runUsageCliCommand } from './usage-cli.js';

const log = createLogger('acp-manager');

export const DEFAULT_IDLE_TTL_MS = 60 * 60_000;
/** How many hot ACP sessions one manager keeps alive. Each is a whole external CLI process. */
export const DEFAULT_MAX_WARM_SESSIONS = 12;
/** 待确认退出的进程超过这个数就提醒一次：只提示，不丢弃（丢了就等于从占用者列表里抹掉一个还活着的进程）。 */
const MAX_PENDING_TRACKED = 64;

/** 平台私有 env 一律不下发给 ACP CLI：`PI_BOT_*`（数据目录、扩展信任边界）与 `PI_MODELS_PATH` / `PI_*_CONFIG_PATH`；provider key 保留，CLI 要自己登录。 */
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
  supportsSteering?: boolean;
  activeTurnInFlight?: boolean;
  pendingSystemPromptFallback?: string;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  tail: Promise<void>;
  activeListener?: (notification: SessionNotification) => void;
  activeActivity?: () => void;
  activePermissionHandler?: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
  activeAllowElicitation?: boolean;
  activeSessionKind?: string;
  elicitationServerName?: string;
  permissionMode: AcpPermissionMode;
  /** Launch-time CLI permission key (e.g. `codex:agent-full-access`, `codebuddy:plan`, or `''`). */
  launchPermissionKey?: string;
  /** Tracked session mode state for Claude ACP engines (`cc-remote` / `claude-agent-acp`). */
  sessionModeState?: AcpSessionModeState;
}

export interface SpawnedConnection {
  child: AcpChildProcess;
  connection: ClientConnection;
  init: InitializeResponse;
  stderrTail: () => string;
  /** 本进程在 globalMcpElicitationManager 里的 pending key，关闭/驱逐时精确 cancel。 */
  elicitationServerName: string;
  close: () => Promise<void>;
}

function createSpawnErrorMessage(command: string, error: unknown, stderr: string): string {
  const errObj = error as { code?: string; message?: string };
  if (errObj?.code === 'ENOENT') {
    return `找不到命令 "${command}"，请确认对应 CLI 已安装并位于 PATH 中（或填写绝对路径）`;
  }
  const base = redactSecretsInText(errorMessageOf(error));
  // `stderr` 已截尾 + 脱敏（`createStderrCapture`）：外部 CLI 会把 `Bearer …`、登录链接写进 stderr，而这条消息会进会话条目与日志。
  const tail = stderr.trim();
  return tail && !base.includes(tail) ? `${base} (${sliceRedactedTail(tail, 300)})` : base;
}

/**
 * 给子进程**整个进程组**发信号（`detached: true` 让它当组长）：`npx`/shell 包装器和它们 fork 的孙进程都要收到，
 * 只杀直接子进程会把真正的 CLI 留下。Windows 没有负 pid 语义，回落直接子进程。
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
 * `taskkill /PID <pid> /T /F`：`/T` 连子进程树一起，`/F` 强制。Windows 没有负 pid 的进程组语义，而 ACP 的真实 CLI
 * 通常是 `npx` 包装器 fork 出来的孙进程 —— 它活下来就把工作目录顶在 Bot 目录里，删除时 `rename` 一直 EPERM。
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
 * 结束一个 ACP 子进程，并**确认它真的走了**（#878）：`true` = 看到了 exit（或本来已退出），`false` = 终止请求已
 * 发出但期限内没确认退出。以前 1 秒计时器到点就 resolve、`taskkill` 更是 fire-and-forget，「还活着」被当成「已
 * 结束」，删 Bot 照样 EPERM。分阶段、总预算有界：先 graceful（win32 先 await `taskkill /T /F`，其余 SIGTERM）
 * 等 `termWaitMs`，还活着再补 SIGKILL 等 `killWaitMs`。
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
  } catch { /* ignore */ }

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

export async function spawnAndInitializeProcess(
  config: AcpAgentConfig,
  options: {
    cwd?: string;
    permissionMode?: AcpPermissionMode;
    /** Optional effective permission mode used only for CLI launch args/env (does not relax fallback outcome selection). */
    launchPermissionMode?: AcpPermissionMode;
    onUpdate?: (notification: SessionNotification) => void;
    onCustomNotification?: (method: string, params: unknown) => void;
    onPermissionRequest?: (sessionId: string) => void;
    handlePermissionRequest?: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse | undefined>;
    /** pending key 里用的 agentId（比 config.name 稳定、可读）。 */
    elicitationAgentId?: string;
    /** 只有交互主对话（dm）才弹窗提问；后台/无人值守会话一律自动 decline。 */
    allowElicitation?: boolean;
    /** 仅用于无人值守自动拒绝的 warn 日志。 */
    sessionKind?: string;
    /** 按当前轮次动态读取 elicitation 策略（热进程跨 sessionKind 复用时不沿用 spawn 时的旧值）。 */
    resolveElicitationPolicy?: () => { allowElicitation: boolean; sessionKind?: string };
    signal?: AbortSignal;
    timeoutMs?: number;
    clientVersion: string;
  },
): Promise<SpawnedConnection> {
  const cwd = resolveWorkingDir(options.cwd ?? config.cwd);
  const permissionMode = options.permissionMode ?? config.permissionMode ?? 'follow_policy';
  const launchPermissionMode = options.launchPermissionMode ?? permissionMode;
  const agentLabel = config.name || config.command;
  const elicitationServerName = acpElicitationKey(options.elicitationAgentId ?? agentLabel);
  const elicitationHandlers = createAcpElicitationHandlers({
    agentLabel,
    serverName: elicitationServerName,
    // 提供动态策略时由下方请求包装按轮次拦截，避免 spawn 时的旧策略把后续 dm 轮次锁死为 decline。
    allowElicitation: options.resolveElicitationPolicy ? true : options.allowElicitation === true,
    sessionKind: options.sessionKind,
  });
  const spec = resolveAcpSpawnSpec(config.command, config.args ?? [], launchPermissionMode);
  const child = spawn(spec.command, spec.args, {
    cwd,
    env: applyBundledAcpEnvDefaults(config, launchPermissionMode, buildAcpChildEnv(config.env)),
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    // Windows 上不加这个，每启动一次 ACP 子进程就弹一个控制台窗口。
    windowsHide: true,
    // Its own process group, so `terminateProcess` can kill a wrapper together with everything it forked.
    detached: process.platform !== 'win32',
  }) as AcpChildProcess;

  const stderr = createStderrCapture();
  child.stderr.on('data', (chunk: Buffer | string) => stderr.push(chunk));
  child.stdin.on('error', () => {
    // Ignore EPIPE when child exits mid-write
  });
  const spawnExitPromise = new Promise<never>((_resolve, reject) => {
    child.once('error', (err) => reject(err));
    child.once('exit', (code, signal) => {
      const tail = stderr.read();
      const suffix = tail ? `: ${sliceRedactedTail(tail, 300)}` : '';
      reject(new Error(`ACP 进程已提前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${suffix}`));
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
    .onRequest(ACP_ELICITATION_CREATE, async (ctx) => {
      if (options.resolveElicitationPolicy) {
        const policy = options.resolveElicitationPolicy();
        if (!policy.allowElicitation) {
          const scope = ctx.params as { sessionId?: unknown; requestId?: unknown; message?: unknown };
          const sid = typeof scope?.sessionId === 'string'
            ? scope.sessionId
            : typeof scope?.requestId === 'string'
              ? scope.requestId
              : '-';
          const msg = typeof scope?.message === 'string' ? scope.message : '';
          // oxlint-disable-next-line eslint/no-control-regex -- 日志字段清洗控制字符防止日志注入
          const summary = redactSecretsInText(msg).replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim().slice(0, 160);
          log.warn(
            // oxlint-disable-next-line eslint/no-control-regex -- 日志字段清洗控制字符防止伪造日志行
            `ACP agent "${agentLabel.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim()}" 在无人值守会话（${(policy.sessionKind ?? 'unknown').replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ')}）请求 elicitation，` +
            // oxlint-disable-next-line eslint/no-control-regex -- sessionId 清洗控制字符防止日志注入
            `已自动拒绝并跳过提问：sessionId=${sid.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').slice(0, 64)} message=${summary}`,
          );
          return { action: 'decline' as const };
        }
      }
      return await elicitationHandlers.onElicitationCreate(ctx);
    })
    .onNotification(CLIENT_METHODS.session_update, (ctx) => {
      options.onUpdate?.(ctx.params);
    })
    .onNotification(ACP_ELICITATION_COMPLETE, elicitationHandlers.onElicitationComplete)
    .onNotification('*', (ctx) => {
      options.onCustomNotification?.(ctx.method, ctx.params);
    });

  // 协议帧日志（默认全关，关着时原样透传同一个流，零解析）。
  const tap = createProtocolTap({ label: config.name || config.command });
  const stream = ndJsonStream(
    tap.output(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>),
    tap.input(Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>),
  );
  const connection = app.connect(stream);

  const close = async () => {
    cancelAcpElicitations(elicitationServerName);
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
          clientCapabilities: { auth: { terminal: true }, elicitation: { form: {} } },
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
      stderrTail: () => stderr.read(),
      elicitationServerName,
      close,
    };
  } catch (error) {
    await close();
    throw new AcpClientError(
      isAuthRequiredError(error) ? 'auth_required' : 'runtime',
      createSpawnErrorMessage(config.command, error, stderr.read()),
      { cause: error },
    );
  } finally {
    timeout?.clear();
  }
}

/** `WarmSessionPool` 的可注入项：只给测试（换掉真正的 `terminateProcess` 才能验「没确认退出」那条分支）。 */
export interface WarmSessionPoolOptions {
  /**
   * 怎么结束子进程并**确认**退出，默认 `terminateProcess`。测试里的子进程是假的，真实现会往
   * `process.kill(-pid)` 发信号，注入进来才能验「没确认退出」那条分支。
   */
  terminate?: (child: AcpChildProcess) => Promise<boolean>;
  /** 进程关闭/驱逐时取消该进程挂着的 elicitation，默认 `cancelAcpElicitations`。 */
  clearElicitations?: (serverName: string) => void;
}

export class WarmSessionPool {
  private readonly sessions = new Map<string, WarmSessionEntry>();

  /**
   * 「终止请求已发出、但没确认退出」的会话（#878）：key → pid → entry。它们已经离开 `sessions`（不能被新 turn
   * 复用），但进程可能还活着、cwd 还顶着 Bot 目录；丢掉它 = 409 扫描看不见这个占用者。按 **pid** 而不是按 key
   * 记账：同一条会话再发一条消息，新进程会落到同一个 key，一 key 一个槽位时新旧互相遮蔽（新的顶掉旧的、旧的又
   * 挡住新的），两个都能从列表里消失。只收 live（有 pid）的条目。
   */
  private readonly pendingExits = new Map<string, Map<number, WarmSessionEntry>>();
  /** 在途关闭：已离开 `sessions`、graceful / terminate 还没走完的条目 → 关闭 Promise（#896）。期间 `entries()` 仍带出它，并发关闭 await 同一个 Promise，流程结束（确认退出或转入 pending）`.finally` 摘掉。 */
  private readonly inFlightCloses = new Map<WarmSessionEntry, Promise<void>>();
  /** Number of queued/active callbacks submitted via `enqueue` so read-only helpers skip busy sessions even before `activeListener` is attached. */
  private readonly queuedCount = new WeakMap<WarmSessionEntry, number>();
  /** 积压超过 `MAX_PENDING_TRACKED` 已经提醒过；总数回落到 0 时重置，再来一波还能再提醒。 */
  private pendingOverflowWarned = false;

  private readonly terminate: (child: AcpChildProcess) => Promise<boolean>;
  private readonly clearElicitations: (serverName: string) => void;

  constructor(
    private readonly idleTtlMs: number,
    private readonly maxWarmSessions: number,
    private readonly now: () => number,
    options: WarmSessionPoolOptions = {},
  ) {
    this.terminate = options.terminate ?? ((child) => terminateProcess(child));
    this.clearElicitations = options.clearElicitations ?? cancelAcpElicitations;
  }

  warmKey(agentId: string, sessionId: string, sessionScope?: string): string {
    return sessionScope ? `${agentId}::${sessionScope}::${sessionId}` : `${agentId}::${sessionId}`;
  }

  get(key: string): WarmSessionEntry | undefined {
    return this.sessions.get(key);
  }

  isReusable(entry: WarmSessionEntry, cwd: string, launchPermissionKey?: string): boolean {
    if (entry.connection.signal.aborted || entry.child.exitCode !== null || entry.cwd !== cwd) {
      return false;
    }
    if (launchPermissionKey !== undefined && (entry.launchPermissionKey ?? '') !== launchPermissionKey) {
      return false;
    }
    return true;
  }

  armIdleTimer(entry: WarmSessionEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.lastUsedAt = this.now();
    entry.idleTimer = setTimeout(() => void this.evictWarmSession(entry.key), this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  /** 淘汰热会话：`session/close` → `connection.close()` → 终止确认。删 `sessions` 与登记在途关闭同步做完（#896）：
   *  在途期间 `entries()` / `sessionsUnderDir()` 仍看得见、并发关闭 await 同一 Promise；与同 key pending 重试并行。 */
  async evictWarmSession(key: string): Promise<void> {
    this.prunePending();
    const entry = this.sessions.get(key);
    const others = [...(this.pendingExits.get(key)?.values() ?? [])].filter((pending) => pending !== entry);
    // 关进程前先把本进程挂着的 ACP elicitation 全部 cancel，避免 UI 上留下永远没人回答的卡。
    if (entry?.elicitationServerName) this.clearElicitations(entry.elicitationServerName);
    for (const pending of others) {
      if (pending.elicitationServerName) this.clearElicitations(pending.elicitationServerName);
    }
    const work: Promise<void>[] = [];
    if (entry) {
      this.sessions.delete(key);
      if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; }
      const closing = this.closeThenTerminate(key, entry).finally(() => { if (this.inFlightCloses.get(entry) === closing) this.inFlightCloses.delete(entry); });
      this.inFlightCloses.set(entry, closing);
      work.push(closing);
    }
    // 同 key 别的在途条目（刚被淘汰的旧进程 / 被新进程顶掉的）：等同一份关闭流程，不重复发起。
    for (const [closing, inFlight] of this.inFlightCloses) if (closing.key === key && closing !== entry) work.push(inFlight);
    for (const pending of others) work.push(this.terminateTracked(key, pending));
    await Promise.all(work);
  }

  /** entry 自己那一段：先 graceful（`session/close` 要走完），再终止并确认退出。 */
  private async closeThenTerminate(key: string, entry: WarmSessionEntry): Promise<void> {
    await this.closeSessionGracefully(entry);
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

  /**
   * 终止并按结果决定要不要留在 pending；`terminate` 返回前条目仍在 `inFlightCloses`，未确认才转入 `pendingExits`。
   * 摘除按 entry **身份**：同 key 新旧进程互不连累，旧 pending 留着时新进程照样入册，新进程退出也不删旧的。
   */
  private async terminateTracked(key: string, entry: WarmSessionEntry): Promise<void> {
    const confirmed = await this.terminate(entry.child);
    const pid = entry.child.pid;
    // 确认退出，或者本来就没有可跟踪的 pid（spawn 失败）：不留档。
    if (confirmed || pid === undefined || !isLiveEntry(entry)) {
      this.untrackPending(key, entry);
      return;
    }
    const bucket = this.pendingExits.get(key) ?? new Map<number, WarmSessionEntry>();
    // 已在册：监听早挂好了，只重试终止（重挂监听会撞 MaxListeners）。
    if (bucket.get(pid) === entry) return;
    bucket.set(pid, entry);
    this.pendingExits.set(key, bucket);
    entry.child.once('exit', () => this.untrackPending(key, entry));
  }

  /** 按 entry 身份从该 key 的 bucket 里摘掉（pid 被复用时别动别人的槽位）。 */
  private untrackPending(key: string, entry: WarmSessionEntry): void {
    const bucket = this.pendingExits.get(key);
    const pid = entry.child.pid;
    if (!bucket || pid === undefined || bucket.get(pid) !== entry) return;
    bucket.delete(pid);
    if (bucket.size === 0) this.pendingExits.delete(key);
  }

  /** 摘掉已经不在的 pending（漏掉的 exit 事件、没起来的进程），积压太多时提示一次；回落到 0 之后重新计数。 */
  private prunePending(): void {
    let total = 0;
    for (const [key, bucket] of this.pendingExits) {
      for (const [pid, entry] of bucket) {
        if (!isLiveEntry(entry)) bucket.delete(pid);
      }
      if (bucket.size === 0) this.pendingExits.delete(key);
      else total += bucket.size;
    }
    if (total === 0) this.pendingOverflowWarned = false;
    if (total > MAX_PENDING_TRACKED && !this.pendingOverflowWarned) {
      this.pendingOverflowWarned = true;
      log.warn(`ACP 待确认退出的进程累计 ${total} 个（> ${MAX_PENDING_TRACKED}）：仍逐个列出与重试，不丢弃`);
    }
  }

  /** `sessions` + pending + 在途关闭，同一个 entry 只出现一次。 */
  private entries(): WarmSessionEntry[] {
    const buckets = [this.sessions.values(), ...[...this.pendingExits.values()].map((b) => b.values()), this.inFlightCloses.keys()];
    return [...new Set(buckets.flatMap((bucket) => [...bucket]))];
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
    if (this.sessions.size > this.maxWarmSessions) log.warn(`ACP warm sessions still ${this.sessions.size} > ${this.maxWarmSessions}: every candidate is busy`);
  }

  async register(key: string, entry: WarmSessionEntry): Promise<void> {
    if (this.sessions.has(key)) await this.evictWarmSession(key);
    this.sessions.set(key, entry);
    entry.child.once('exit', () => {
      if (this.sessions.get(key) === entry) {
        this.sessions.delete(key);
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
      }
    });
  }

  enqueue<T>(entry: WarmSessionEntry, fn: () => Promise<T>): Promise<T> {
    this.queuedCount.set(entry, (this.queuedCount.get(entry) ?? 0) + 1);
    const run = entry.tail.then(() => fn()).finally(() => {
      const next = (this.queuedCount.get(entry) ?? 1) - 1;
      if (next <= 0) this.queuedCount.delete(entry);
      else this.queuedCount.set(entry, next);
    });
    entry.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Return the most recently used live, idle session for `agentId` without blocking or interrupting active turns. */
  findIdleSession(
    agentId: string,
    predicate?: (entry: WarmSessionEntry) => boolean,
  ): WarmSessionEntry | undefined {
    let best: WarmSessionEntry | undefined;
    for (const entry of this.sessions.values()) {
      if (entry.agentId !== agentId) continue;
      if (
        entry.activeListener !== undefined ||
        entry.activeTurnInFlight === true ||
        (this.queuedCount.get(entry) ?? 0) > 0
      ) {
        continue;
      }
      if (entry.connection.signal.aborted || entry.child.exitCode !== null || entry.child.signalCode !== null) {
        continue;
      }
      if (predicate && !predicate(entry)) continue;
      if (!best || entry.lastUsedAt > best.lastUsedAt) {
        best = entry;
      }
    }
    return best;
  }

  async evictSession(agentId: string, sessionId: string, sessionScope?: string): Promise<void> {
    await this.evictWarmSession(this.warmKey(agentId, sessionId, sessionScope));
  }

  async closeSessionsForAgent(agentId: string): Promise<void> {
    // pending 与在途关闭也要收进来：agent 都删了，还顶着他目录的旧进程不能因为已经不在 `sessions` 里就漏掉。
    const keys = new Set<string>();
    for (const entry of this.entries()) {
      if (entry.agentId === agentId || entry.key.startsWith(`${agentId}::`)) keys.add(entry.key);
    }
    await Promise.all([...keys].map((key) => this.evictWarmSession(key)));
  }

  async closeAll(): Promise<void> {
    // 每个 key 一次 evict（evict 内部会把该 key 下所有 pending 各重试一次、并等在途关闭），不在这里循环等。
    const keys = [...new Set([...this.entries()].map((entry) => entry.key))];
    await Promise.all(keys.map((key) => this.evictWarmSession(key)));
  }

  /**
   * 还活着且 cwd 在这个目录里的会话（只读），**按 pid 去重**。cwd 占用没有文件句柄，Restart Manager 查不到，只有
   * 平台记着的会话进程能被指认；已发终止未确认（#878）与关闭在途（#896，仍在 `inFlightCloses`）的也要列：进程
   * 活着就还锁着目录。同一 key 下的新旧进程是两个进程，都要列。
   */
  sessionsUnderDir(dir: string): WarmSessionProcess[] {
    this.prunePending();
    const found = new Map<number, WarmSessionProcess>();
    for (const entry of this.entries()) {
      const pid = entry.child.pid;
      if (pid === undefined || found.has(pid) || !isLiveEntry(entry)) continue;
      if (!isPathInside(dir, entry.cwd)) continue;
      found.set(pid, { pid, cwd: entry.cwd, agentId: entry.agentId, sessionId: entry.sessionId });
    }
    return [...found.values()];
  }

  /**
   * 关掉 cwd 在这个目录里的会话，返回处理的**进程数**（同一 pid 只算一次）。走 `evictWarmSession`：先
   * `session/close`、再 `connection.close()`、最后 `terminateProcess`（win32 `taskkill /T /F` 连包装器与 CLI 一起退）
   * —— 少关一个，目录就还锁着。在途复用同一份 Promise，pending 按既有逻辑重试终止（不再重复 graceful）。
   */
  async closeSessionsUnderDir(dir: string): Promise<number> {
    this.prunePending();
    const pids = new Set<number>();
    const keys = new Set<string>();
    for (const entry of this.entries()) {
      const pid = entry.child.pid;
      if (pid === undefined || !isLiveEntry(entry) || !isPathInside(dir, entry.cwd)) continue;
      pids.add(pid);
      keys.add(entry.key);
    }
    await Promise.all([...keys].map((key) => this.evictWarmSession(key)));
    return pids.size;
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
