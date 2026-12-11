import { execFile, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { PATHS } from '../config.js';
import { expandHome, getEnvironment, type RemoteEnvironmentConfig } from '../domain/environments.js';
import { createLogger } from '../log.js';
import type { BrowserExtAssetRecord, BrowserExtTokenStore } from './browser-ext-tokens.js';

const log = createLogger('browser-ext-tunnels');

/** 远程映射端口池：只用于目标机 127.0.0.1，避开平台自身端口与常见服务端口。 */
export const BROWSER_EXT_TUNNEL_PORT_MIN = 9300;
export const BROWSER_EXT_TUNNEL_PORT_MAX = 9399;
export const BROWSER_EXT_TUNNEL_BACKOFF_BASE_MS = 1_000;
export const BROWSER_EXT_TUNNEL_BACKOFF_MAX_MS = 30_000;
export const BROWSER_EXT_TUNNEL_ESTABLISH_FALLBACK_MS = 4_000;
export const BROWSER_EXT_TUNNEL_STOP_GRACE_MS = 3_000;

export type BrowserExtTunnelPhase = 'disabled' | 'connecting' | 'established' | 'failed';

export interface BrowserExtTunnelStatus {
  phase: BrowserExtTunnelPhase;
  port?: number;
  attempts: number;
  lastError?: string;
}

export interface BrowserExtTunnelManagerOptions {
  tokens: BrowserExtTokenStore;
  /** 当前实例的 HTTP/WS 端口（测试实例 3214，不写死 3210）。 */
  platformPort: number;
  /** 平台数据目录（known_hosts 与 pi-env 共用）。 */
  dataDir?: string;
  /** ssh 可执行文件；测试可注入假件。 */
  sshBin?: string;
  portRange?: { min: number; max: number };
  /** 远程机器查找（默认读 environments.yaml）；测试可注入。 */
  envLookup?: (machineId: string) => RemoteEnvironmentConfig | undefined;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  establishFallbackMs?: number;
  stopGraceMs?: number;
}

interface TunnelRuntime {
  phase: BrowserExtTunnelPhase;
  child?: ChildProcess;
  port?: number;
  timer?: NodeJS.Timeout;
  establishTimer?: NodeJS.Timeout;
  attempts: number;
  stopping: boolean;
  stderrTail: string;
  envKey?: string;
  lastError?: string;
  lastLoggedError?: string;
}

/**
 * 构造反向隧道 ssh 参数（数组，execFile 直接执行，不经 shell）。
 *
 * 关键点：
 * - `-R 127.0.0.1:<remotePort>:127.0.0.1:<platformPort>` 显式绑定目标侧 loopback，
 *   不监听目标机非本机网卡。
 * - `BatchMode=yes` + `ExitOnForwardFailure=yes` + `ServerAliveInterval` 保证无人值守
 *   和端口占用时快速失败。
 * - `UserKnownHostsFile` / `HostKeyAlias` 与平台 pi-env 的 known_hosts 口径一致，
 *   复用用户在「远程机器」里核对过的指纹，不另造信任链。
 */
export function buildBrowserExtTunnelSshArgs(input: {
  env: RemoteEnvironmentConfig;
  remotePort: number;
  platformPort: number;
  knownHostsFile: string;
}): string[] {
  const { env, remotePort, platformPort, knownHostsFile } = input;
  const args = [
    '-N',
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    `UserKnownHostsFile=${knownHostsFile}`,
    '-o',
    `HostKeyAlias=pi-env-${env.id}`,
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    '-o',
    'NumberOfPasswordPrompts=0',
    '-v',
    '-R',
    `127.0.0.1:${remotePort}:127.0.0.1:${platformPort}`,
  ];
  if (env.port && env.port !== 22) args.push('-p', String(env.port));
  if (env.identityFile) args.push('-i', expandHome(env.identityFile));
  args.push(`${env.user}@${env.host}`);
  return args;
}

/** 端口池分配：取区间内最小空闲端口；跳过平台自身端口与已占用端口。 */
export function allocateBrowserExtTunnelPort(
  usedPorts: Iterable<number>,
  range: { min: number; max: number } = { min: BROWSER_EXT_TUNNEL_PORT_MIN, max: BROWSER_EXT_TUNNEL_PORT_MAX },
  platformPort?: number,
): number | undefined {
  const used = new Set<number>();
  for (const port of usedPorts) {
    if (Number.isInteger(port)) used.add(port);
  }
  for (let port = range.min; port <= range.max; port += 1) {
    if (port === platformPort) continue;
    if (!used.has(port)) return port;
  }
  return undefined;
}

/** 从 ssh stderr 里取一条用户可读的错误（过滤 debug 行，不保留整段输出）。 */
function sshErrorMessage(stderr: string): string | undefined {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith('debug1:') && !line.startsWith('OpenSSH_') && !line.startsWith('Warning: Permanently added'));
  const last = lines[lines.length - 1];
  return last ? last.slice(0, 240) : undefined;
}

/**
 * 远程浏览器隧道管理器。
 *
 * 只对「用户手动添加、绑定远程机器且启用」的资产动作；没有这类资产时
 * `start()` 不会启动任何子进程，也不读取/探测任何机器。每个资产独立持有
 * ChildProcess 句柄，停止时只 kill 自己的进程，不按进程名全局清扫。
 */
export class BrowserExtTunnelManager {
  private readonly tokens: BrowserExtTokenStore;
  private readonly platformPort: number;
  private readonly knownHostsFile: string;
  private readonly sshBin: string;
  private readonly portRange: { min: number; max: number };
  private readonly envLookup: (machineId: string) => RemoteEnvironmentConfig | undefined;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly establishFallbackMs: number;
  private readonly stopGraceMs: number;
  private readonly runtimes = new Map<string, TunnelRuntime>();
  /** 目标机上已被占用、本进程内不再尝试的端口（按机器隔离）。 */
  private readonly blockedPorts = new Map<string, Set<number>>();
  private started = false;

  constructor(options: BrowserExtTunnelManagerOptions) {
    this.tokens = options.tokens;
    this.platformPort = options.platformPort;
    this.knownHostsFile = path.join(options.dataDir ?? PATHS.data, 'ssh', 'known_hosts');
    this.sshBin = options.sshBin ?? process.env.PI_BOT_SSH_BIN ?? 'ssh';
    this.portRange = options.portRange ?? { min: BROWSER_EXT_TUNNEL_PORT_MIN, max: BROWSER_EXT_TUNNEL_PORT_MAX };
    this.envLookup = options.envLookup ?? getEnvironment;
    this.backoffBaseMs = options.backoffBaseMs ?? BROWSER_EXT_TUNNEL_BACKOFF_BASE_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? BROWSER_EXT_TUNNEL_BACKOFF_MAX_MS;
    this.establishFallbackMs = options.establishFallbackMs ?? BROWSER_EXT_TUNNEL_ESTABLISH_FALLBACK_MS;
    this.stopGraceMs = options.stopGraceMs ?? BROWSER_EXT_TUNNEL_STOP_GRACE_MS;
  }

  /** 平台启动时恢复所有已启用远程资产的隧道；没有这类资产时一个进程都不起。 */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    for (const record of this.tokens.list()) {
      if (record.machineId == null || record.enabled === false || record.tunnelDesired === 'down') continue;
      try {
        await this.startAsset(record.assetId);
      } catch (err) {
        this.failAsset(record.assetId, err instanceof Error ? err.message : String(err), { retry: true });
      }
    }
  }

  get isStarted(): boolean {
    return this.started;
  }

  /** 启动/重启单个资产隧道；调用方无需等待子进程建立。 */
  async startAsset(assetId: string): Promise<void> {
    const record = this.tokens.get(assetId);
    if (!record || record.machineId == null || record.enabled === false || record.tunnelDesired === 'down') return;
    const existing = this.runtimes.get(assetId);
    if (existing?.child && !existing.stopping) return;
    if (existing?.child) {
      existing.stopping = true;
      await this.killChild(existing);
    }
    if (existing?.timer) {
      clearTimeout(existing.timer);
      existing.timer = undefined;
    }

    const env = this.envLookup(record.machineId);
    if (!env || env.enabled === false) {
      this.failAsset(assetId, '绑定机器不存在或已停用，无法建立远程浏览器隧道。', { retry: false });
      return;
    }
    const port = this.ensurePort(record);
    if (port == null) {
      this.failAsset(assetId, '没有可用的远程映射端口，请停用后重新启用该资产再试。', { retry: false });
      return;
    }
    this.spawnTunnel(assetId, record, env, port);
  }

  /** 停用/删除/撤销：杀掉该资产的 ssh 进程并等待退出，释放映射端口。 */
  async stopAsset(assetId: string, options: { clearPort?: boolean } = {}): Promise<void> {
    const runtime = this.runtimes.get(assetId);
    if (runtime?.timer) {
      clearTimeout(runtime.timer);
      runtime.timer = undefined;
    }
    if (runtime?.establishTimer) {
      clearTimeout(runtime.establishTimer);
      runtime.establishTimer = undefined;
    }
    if (runtime?.child) {
      runtime.stopping = true;
      await this.killChild(runtime);
    }
    this.runtimes.delete(assetId);
    if (options.clearPort !== false) {
      this.tokens.setTunnelPort(assetId, undefined);
      this.tokens.setLastError(assetId, undefined);
    }
  }

  /** 平台退出：停掉全部隧道（不释放持久化端口，下次启动按原端口恢复）。 */
  async stop(): Promise<void> {
    this.started = false;
    await Promise.all(
      [...this.runtimes.keys()].map(async (assetId) => {
        await this.stopAsset(assetId, { clearPort: false });
      }),
    );
  }

  /**
   * 远程机器新增/修改/删除后对齐绑定资产：启用的机器拉起缺失隧道，
   * 停用/删除的机器停掉并释放端口。只遍历已有资产，不扫描机器列表。
   */
  async reconcileMachine(machineId: string): Promise<void> {
    const env = this.envLookup(machineId);
    for (const record of this.tokens.list()) {
      if (record.machineId !== machineId) continue;
      try {
        if (record.enabled === false || record.tunnelDesired === 'down') {
          await this.stopAsset(record.assetId);
          continue;
        }
        if (!env || env.enabled === false) {
          await this.stopAsset(record.assetId);
          this.failAsset(record.assetId, env ? '绑定机器已停用，隧道已停止。' : '绑定的远程机器已删除，隧道已停止。', {
            retry: false,
          });
          continue;
        }
        const runtime = this.runtimes.get(record.assetId);
        const key = this.envKey(env);
        if (runtime?.child && !runtime.stopping && runtime.envKey === key) continue;
        if (runtime?.child && !runtime.stopping) await this.stopAsset(record.assetId, { clearPort: false });
        await this.startAsset(record.assetId);
      } catch (err) {
        this.failAsset(record.assetId, err instanceof Error ? err.message : String(err), { retry: false });
      }
    }
  }

  /** 按目标机映射端口找可用的预建资产（供远程平台页一键配对绑定）。 */
  assetByHostPort(port: number | undefined): { assetId: string; label: string } | undefined {
    if (port == null || !Number.isInteger(port)) return undefined;
    const record = this.knownAssetByHostPort(port);
    if (!record || record.enabled === false || record.tunnelDesired === 'down') return undefined;
    return { assetId: record.assetId, label: record.label };
  }

  /** 端口是否落在远程映射端口池内（用于拒绝把隧道端口误当成本机配对来源）。 */
  isTunnelPort(port: number | undefined): boolean {
    return (
      port != null &&
      port !== this.platformPort &&
      Number.isInteger(port) &&
      port >= this.portRange.min &&
      port <= this.portRange.max
    );
  }

  /** 按端口查任意远程资产（含停用/已撤销），用于给出明确的配对拒绝原因。 */
  knownAssetByHostPort(port: number | undefined): BrowserExtAssetRecord | undefined {
    if (port == null || !Number.isInteger(port)) return undefined;
    return this.tokens
      .list({ includeRevoked: true })
      .find((a) => a.machineId != null && a.tunnelPort === port);
  }

  statusFor(assetId: string): BrowserExtTunnelStatus | undefined {
    const record = this.tokens.get(assetId, { includeRevoked: true });
    if (!record || record.machineId == null) return undefined;
    const runtime = this.runtimes.get(assetId);
    if (runtime) {
      return {
        phase: runtime.phase,
        port: runtime.port ?? record.tunnelPort,
        attempts: runtime.attempts,
        ...(runtime.lastError ? { lastError: runtime.lastError } : {}),
      };
    }
    if (record.enabled === false || record.tunnelDesired === 'down') return { phase: 'disabled', port: record.tunnelPort, attempts: 0 };
    if (record.revokedAt != null) return { phase: 'disabled', port: record.tunnelPort, attempts: 0 };
    return {
      phase: record.tunnelPort != null ? 'connecting' : 'failed',
      port: record.tunnelPort,
      attempts: 0,
      ...(record.lastError ? { lastError: record.lastError } : {}),
    };
  }

  private ensurePort(record: BrowserExtAssetRecord): number | undefined {
    const used = this.tokens
      .list({ includeRevoked: true })
      .filter((a) => a.assetId !== record.assetId)
      .map((a) => a.tunnelPort)
      .filter((port): port is number => port != null);
    for (const port of this.blockedPorts.get(record.machineId ?? '') ?? []) used.push(port);
    const existing = record.tunnelPort;
    if (
      existing != null &&
      existing >= this.portRange.min &&
      existing <= this.portRange.max &&
      existing !== this.platformPort &&
      !used.includes(existing)
    ) {
      return existing;
    }
    const port = allocateBrowserExtTunnelPort(used, this.portRange, this.platformPort);
    if (port == null) return undefined;
    this.tokens.setTunnelPort(record.assetId, port);
    return port;
  }

  private envKey(env: RemoteEnvironmentConfig): string {
    return JSON.stringify([env.host, env.port, env.user, env.identityFile ?? '', env.enabled !== false]);
  }

  private spawnTunnel(
    assetId: string,
    record: BrowserExtAssetRecord,
    env: RemoteEnvironmentConfig,
    port: number,
  ): void {
    const previous = this.runtimes.get(assetId);
    const runtime: TunnelRuntime = {
      phase: 'connecting',
      port,
      attempts: previous?.attempts ?? 0,
      stopping: false,
      stderrTail: '',
      envKey: this.envKey(env),
      lastError: previous?.lastError,
      lastLoggedError: previous?.lastLoggedError,
    };
    this.runtimes.set(assetId, runtime);
    this.tokens.setLastError(assetId, undefined);

    const args = buildBrowserExtTunnelSshArgs({
      env,
      remotePort: port,
      platformPort: this.platformPort,
      knownHostsFile: this.knownHostsFile,
    });
    let child: ChildProcess;
    try {
      child = execFile(this.sshBin, args, { windowsHide: true });
    } catch (err) {
      this.failAsset(assetId, `启动 ssh 隧道失败：${err instanceof Error ? err.message : String(err)}`, {
        retry: true,
      });
      return;
    }
    runtime.child = child;
    if (child.pid) log.info(`tunnel connecting for asset ${assetId} (pid ${child.pid}, remote port ${port})`);

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      runtime.stderrTail = `${runtime.stderrTail}${text}`.slice(-4096);
      if (runtime.phase === 'connecting' && /remote forward success/i.test(text)) {
        this.markEstablished(assetId, runtime);
      }
    });

    child.once('error', (err) => {
      runtime.child = undefined;
      this.failAsset(assetId, `ssh 隧道启动失败：${err.message}`, { retry: true });
    });

    child.once('exit', (code, signal) => {
      runtime.child = undefined;
      this.clearTimers(runtime);
      const latest = this.tokens.get(assetId, { includeRevoked: true });
      if (runtime.stopping || latest?.enabled === false || latest?.revokedAt != null) {
        runtime.phase = 'disabled';
        return;
      }
      const portConflict = /remote port forwarding failed|address already in use/i.test(runtime.stderrTail);
      if (portConflict && runtime.port != null && latest?.machineId != null) {
        // 目标机端口被别的进程占了：记住它，下一轮分配给区间内的其它端口。
        const blocked = this.blockedPorts.get(latest.machineId) ?? new Set<number>();
        blocked.add(runtime.port);
        this.blockedPorts.set(latest.machineId, blocked);
        this.tokens.setTunnelPort(assetId, undefined);
        runtime.port = undefined;
      }
      const reason =
        sshErrorMessage(runtime.stderrTail) ??
        `ssh 隧道已退出（${code != null ? `code ${code}` : signal ? `signal ${signal}` : '未知原因'}）。`;
      this.failAsset(assetId, reason, { retry: true });
    });

    runtime.establishTimer = setTimeout(() => {
      runtime.establishTimer = undefined;
      if (runtime.child && runtime.phase === 'connecting') this.markEstablished(assetId, runtime);
    }, this.establishFallbackMs);
    runtime.establishTimer.unref?.();
  }

  private markEstablished(assetId: string, runtime: TunnelRuntime): void {
    if (runtime.phase !== 'connecting') return;
    runtime.phase = 'established';
    runtime.attempts = 0;
    runtime.lastError = undefined;
    if (runtime.establishTimer) {
      clearTimeout(runtime.establishTimer);
      runtime.establishTimer = undefined;
    }
    this.tokens.setLastError(assetId, undefined);
    log.info(`tunnel established for asset ${assetId} (remote port ${runtime.port})`);
  }

  private failAsset(assetId: string, message: string, options: { retry: boolean }): void {
    const runtime = this.runtimes.get(assetId) ?? {
      phase: 'failed' as const,
      attempts: 0,
      stopping: false,
      stderrTail: '',
    };
    const statusChanged = runtime.phase !== 'failed' || runtime.lastError !== message;
    const logNeeded = runtime.lastLoggedError !== message;
    runtime.phase = 'failed';
    runtime.lastError = message;
    this.runtimes.set(assetId, runtime);
    if (statusChanged) this.tokens.setLastError(assetId, message);
    if (logNeeded) {
      runtime.lastLoggedError = message;
      log.warn(`tunnel failed for asset ${assetId}: ${message}`);
    }
    if (runtime.timer) {
      clearTimeout(runtime.timer);
      runtime.timer = undefined;
    }
    if (options.retry) this.scheduleRetry(assetId, runtime);
  }

  private scheduleRetry(assetId: string, runtime: TunnelRuntime): void {
    if (runtime.timer || !this.started) return;
    const record = this.tokens.get(assetId);
    if (!record || record.enabled === false || record.tunnelDesired === 'down') return;
    runtime.attempts += 1;
    const delay = Math.min(this.backoffBaseMs * 2 ** Math.min(runtime.attempts - 1, 10), this.backoffMaxMs);
    runtime.timer = setTimeout(() => {
      runtime.timer = undefined;
      void this.startAsset(assetId);
    }, delay);
    runtime.timer.unref?.();
  }

  private async killChild(runtime: TunnelRuntime): Promise<void> {
    const child = runtime.child;
    if (!child) return;
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode != null || child.signalCode != null) {
        resolve();
        return;
      }
      child.once('exit', () => resolve());
    });
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    const graceful = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), this.stopGraceMs);
        timer.unref?.();
      }),
    ]);
    if (!graceful && runtime.child) {
      try {
        runtime.child.kill('SIGKILL');
      } catch {
        // ignore
      }
      await exited;
    }
    runtime.child = undefined;
  }

  private clearTimers(runtime: TunnelRuntime): void {
    if (runtime.timer) {
      clearTimeout(runtime.timer);
      runtime.timer = undefined;
    }
    if (runtime.establishTimer) {
      clearTimeout(runtime.establishTimer);
      runtime.establishTimer = undefined;
    }
  }
}
