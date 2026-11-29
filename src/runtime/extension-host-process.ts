import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { ExtensionManifest, ExtensionStatus } from '../contracts/extensions.js';
import { isBlockedMcpProcessEnvVar } from '../domain/mcp-secrets.js';
import { createLogger } from '../log.js';
import type { EventBus } from './events.js';

const log = createLogger('extensions');

export const DEFAULT_STARTUP_TIMEOUT_MS = 5_000;
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_IDLE_CHECK_MS = 60_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 4_000;
export const DEFAULT_DAEMON_BACKOFF_MS = [1_000, 5_000, 30_000] as const;
const MAX_CONSECUTIVE_CRASHES = 3;
const MAX_LOG_LINES = 200;
const MAX_LOG_LINE_LEN = 1_000;

/**
 * 子进程启动时注入的随机数（#446 m6）。端口是 bind-close-reopen 拿到的，同机进程有机会抢先监听；子进程必须把
 * 这个值原样放进 `/health` 响应（`{ ok: true, nonce: process.env.PI_BOT_EXT_NONCE }`），父进程才认它。
 */
export const EXT_NONCE_ENV = 'PI_BOT_EXT_NONCE';
/** `/health` 回显的 nonce 对不上（端口被抢占）时，换端口 + 换 token 重试的次数（#446 m6）。 */
const MAX_SQUAT_RETRIES = 2;

export interface ExtensionProcessRecord {
  id: string;
  dir: string;
  manifest?: ExtensionManifest;
  status: ExtensionStatus;
  error?: string;
  logs: string[];
  crashCount: number;
  lastCrashAt: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

export interface RunningProcess {
  extId: string;
  child: ChildProcess;
  port: number;
  extToken: string;
  hostToken: string;
  lastUsedAt: number;
  inFlight: number;
  stopping: boolean;
}

export interface ExtensionProcessManagerDeps<R extends ExtensionProcessRecord = ExtensionProcessRecord> {
  records: Map<string, R>;
  isEnabled: (extId: string) => boolean;
  getRegistryConfig: (extId: string) => Record<string, unknown>;
  resolveConfig: (manifest: ExtensionManifest | undefined, stored: Record<string, unknown>) => Record<string, unknown>;
  ensureHostServer: () => Promise<void>;
  getHostPort: () => number;
  events: EventBus;
  startupTimeoutMs: number;
  shutdownTimeoutMs: number;
  idleTimeoutMs: number;
  daemonBackoffMs: readonly number[];
}

/** 端口被别人抢先监听：`/health` 回了 200，但回显的启动 nonce 不是我们这次生成的。 */
class PortOwnerMismatchError extends Error {}

/** `/health` 正文里的启动 nonce；不是 JSON 对象、没有该字段或解析失败时返回 `undefined`（老式扩展）。 */
async function readEchoedNonce(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as unknown;
    if (!body || typeof body !== 'object') return undefined;
    const raw = (body as { nonce?: unknown }).nonce;
    return typeof raw === 'string' ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 收掉整个扩展进程组（#446 m7）：子进程以 `detached: true` 启动（自成一组），只 SIGTERM 直接子进程会把它拉起的
 * 孙进程留在后台——扩展重启一次多一批孤儿。`process.kill(-pid, sig)` 把整组一起收掉，与
 * `NodeExecutionEnv` / pi-env 对命令的处理同一个做法（见 `plugins/tool-timeout.ts` 的注释）。Windows 没有进程组
 * 语义，退回单进程 kill。
 */
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // 进程组已经不存在（或根本没有成为组长）：落到单进程兜底。
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export class ExtensionProcessManager<R extends ExtensionProcessRecord = ExtensionProcessRecord> {
  readonly processes = new Map<string, RunningProcess>();
  readonly startingPromises = new Map<string, Promise<RunningProcess>>();
  readonly hostTokenToExtId = new Map<string, string>();
  stopping = false;
  private reaping = false;
  private idleTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly deps: ExtensionProcessManagerDeps<R>) {}

  startIdleReaper(intervalMs: number): void {
    this.stopIdleReaper();
    this.idleTimer = setInterval(() => {
      void this.reapIdleProcesses();
    }, intervalMs);
    this.idleTimer.unref?.();
  }

  stopIdleReaper(): void {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  /** Drain in-flight startups and stop every child under one shared deadline, then clear maps. */
  async shutdownAll(): Promise<void> {
    const inFlightStarts = [...this.startingPromises.values()];
    if (inFlightStarts.length > 0) {
      await Promise.race([
        Promise.allSettled(inFlightStarts),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 500);
          t.unref?.();
        }),
      ]);
    }

    const running = [...this.processes.values()];
    if (running.length > 0) {
      await this.stopProcessesInParallel(running, this.deps.shutdownTimeoutMs);
    }
    this.processes.clear();
    this.startingPromises.clear();
    this.hostTokenToExtId.clear();
  }

  async ensureProcess(extId: string): Promise<RunningProcess> {
    const existing = this.processes.get(extId);
    if (existing && !existing.stopping) return existing;

    const inflight = this.startingPromises.get(extId);
    if (inflight) return inflight;

    const promise = this.spawnProcess(extId).finally(() => {
      if (this.startingPromises.get(extId) === promise) {
        this.startingPromises.delete(extId);
      }
    });
    this.startingPromises.set(extId, promise);
    return promise;
  }

  private async spawnProcess(extId: string): Promise<RunningProcess> {
    if (this.stopping) {
      throw new Error(`Extension host is stopping; refusing to spawn '${extId}'`);
    }
    const record = this.deps.records.get(extId);
    if (!record?.manifest || record.manifest.runtime !== 'node' || !record.manifest.entry) {
      throw new Error(`Extension '${extId}' is not a runnable node extension`);
    }
    if (record.status === 'tripped') {
      throw new Error(`Extension '${extId}' has tripped its crash circuit breaker`);
    }
    if (!this.deps.isEnabled(extId) || record.status === 'disabled') {
      throw new Error(`Extension '${extId}' is disabled`);
    }

    const entryPath = path.resolve(record.dir, record.manifest.entry);
    const relative = path.relative(record.dir, entryPath);
    if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(entryPath)) {
      record.status = 'error';
      record.error = `Entry file not found: ${record.manifest.entry}`;
      throw new Error(record.error);
    }

    // Resolve symlinks to ensure the real entry file stays strictly inside the extension directory.
    let realDir: string;
    let realEntry: string;
    try {
      realDir = fs.realpathSync(record.dir);
      realEntry = fs.realpathSync(entryPath);
      const realRel = path.relative(realDir, realEntry);
      if (realRel.startsWith('..') || path.isAbsolute(realRel) || !fs.statSync(realEntry).isFile()) {
        throw new Error('Entry escapes extension directory');
      }
    } catch {
      record.status = 'error';
      record.error = `Entry file invalid or escapes extension directory: ${record.manifest.entry}`;
      throw new Error(record.error);
    }

    const isCancelled = (proc?: RunningProcess): boolean =>
      this.stopping ||
      Boolean(proc?.stopping) ||
      this.deps.records.get(extId) !== record ||
      !this.deps.isEnabled(extId) ||
      record.status === 'disabled';

    await this.deps.ensureHostServer();
    if (isCancelled()) {
      throw new Error(`Extension '${extId}' cancelled before spawn`);
    }

    // 端口先 bind 再 close 交给子进程（`allocateFreePort`），中间有个窗口：同机其他进程可以抢先监听这个端口，
    // 随后在下面的 `/health` 探测里拿到 `Bearer <extToken>`，还能冒充扩展收下工具调用。因此子进程必须回显父进程
    // 生成的 nonce（`PI_BOT_EXT_NONCE`）：回显对不上就换端口 + 换 token 重来，别继续把 token 发给抢占者（#446 m6）。
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.startExtensionProcess(record, extId, realDir, realEntry, isCancelled);
      } catch (error) {
        if (!(error instanceof PortOwnerMismatchError)) throw error;
        if (attempt >= MAX_SQUAT_RETRIES) {
          record.status = 'crashed';
          record.error = `扩展端口连续 ${attempt + 1} 次被其他进程抢占（/health 回显的启动 nonce 不匹配）`;
          throw new Error(record.error);
        }
        log.warn(`extension ${extId} ${error.message}; retrying on a fresh port (#${attempt + 1})`);
      }
    }
  }

  /**
   * 一次启动尝试：拿端口 → `spawn` 子进程 → 轮询 `/health` 直到它就绪。
   *
   * `/health` 正文必须回显 `nonce`：只认 200 不够，端口可能被同机其他进程抢先监听（#446 m6）。不回显 nonce 的
   * 旧式扩展直接启动失败并给出改法——没有回显就没有任何办法把它和抢占者区分开。
   */
  private async startExtensionProcess(
    record: R,
    extId: string,
    realDir: string,
    realEntry: string,
    isCancelled: (proc?: RunningProcess) => boolean,
  ): Promise<RunningProcess> {
    const port = await allocateFreePort();
    if (isCancelled()) {
      throw new Error(`Extension '${extId}' cancelled before spawn`);
    }

    const extToken = crypto.randomBytes(32).toString('hex');
    const hostToken = crypto.randomBytes(32).toString('hex');
    // 子进程必须在 `/health` 正文里原样回显它；父进程据此确认监听端口的确实是自己的子进程（#446 m6）。
    const nonce = crypto.randomBytes(16).toString('hex');
    const config = this.deps.resolveConfig(record.manifest, this.deps.getRegistryConfig(extId));

    record.status = 'starting';
    record.error = undefined;

    // Scrub host secrets (PI_BOT_*, LLM API keys, cloud/git/npm tokens) before injecting extension env vars.
    const childEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (isBlockedMcpProcessEnvVar(k)) continue;
      childEnv[k] = v;
    }
    childEnv.PI_BOT_EXT_ID = extId;
    childEnv.PI_BOT_EXT_DIR = realDir;
    childEnv.PI_BOT_EXT_PORT = String(port);
    childEnv.PI_BOT_EXT_TOKEN = extToken;
    childEnv[EXT_NONCE_ENV] = nonce;
    childEnv.PI_BOT_HOST_URL = `http://127.0.0.1:${this.deps.getHostPort()}`;
    childEnv.PI_BOT_HOST_TOKEN = hostToken;
    childEnv.PI_BOT_EXT_CONFIG = JSON.stringify(config);

    // `detached: true` 让子进程自成进程组，停止时才能用 `process.kill(-pid)` 连孙进程一起收掉（#446 m7）。
    const child = spawn(process.execPath, [realEntry], {
      cwd: realDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: true,
    });

    const proc: RunningProcess = {
      extId,
      child,
      port,
      extToken,
      hostToken,
      lastUsedAt: Date.now(),
      inFlight: 0,
      stopping: false,
    };

    this.hostTokenToExtId.set(hostToken, extId);
    this.processes.set(extId, proc);

    const capture = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      const currentRecord = this.deps.records.get(extId) ?? record;
      const lines = chunk.toString('utf8').split(/\r?\n/).filter((l) => l.length > 0);
      for (const line of lines) {
        currentRecord.logs.push(`[${stream}] ${line.slice(0, MAX_LOG_LINE_LEN)}`);
        if (currentRecord.logs.length > MAX_LOG_LINES) {
          currentRecord.logs.splice(0, currentRecord.logs.length - MAX_LOG_LINES);
        }
      }
    };
    child.stdout?.on('data', (chunk: Buffer) => capture('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => capture('stderr', chunk));

    let exitedEarly = false;
    let exitInfo = '';
    let wakeWaiter: (() => void) | undefined;
    const handleTermination = (detail: string) => {
      if (exitedEarly) return;
      exitedEarly = true;
      exitInfo = detail;
      this.hostTokenToExtId.delete(hostToken);
      if (this.processes.get(extId) === proc) {
        this.processes.delete(extId);
      }
      // Clear inflight start slot before scheduling any daemon retry so fast backoffs spawn a fresh attempt.
      this.startingPromises.delete(extId);
      wakeWaiter?.();
      const currentRecord = this.deps.records.get(extId);
      if (!proc.stopping && !this.stopping && currentRecord === record) {
        this.handleUnexpectedExit(currentRecord, exitInfo);
      }
    };
    child.on('error', (err) => {
      handleTermination(`spawn error: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      handleTermination(`code=${String(code)} signal=${String(signal)}`);
    });

    const abortSpawned = async (reason: string): Promise<never> => {
      proc.stopping = true;
      this.hostTokenToExtId.delete(hostToken);
      if (this.processes.get(extId) === proc) {
        this.processes.delete(extId);
      }
      await this.stopProcessesInParallel([proc], this.deps.shutdownTimeoutMs);
      throw new Error(reason);
    };

    // Wait for /health to answer 200 OK
    const deadline = Date.now() + this.deps.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (exitedEarly) {
        throw new Error(`Extension '${extId}' exited before becoming healthy (${exitInfo})`);
      }
      if (isCancelled(proc)) {
        await abortSpawned(`Extension '${extId}' stopped during startup`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          headers: { authorization: `Bearer ${extToken}` },
          signal: AbortSignal.timeout(500),
        });
        if (res.ok) {
          if (isCancelled(proc)) {
            await abortSpawned(`Extension '${extId}' stopped right after startup`);
          }
          const echoed = await readEchoedNonce(res);
          // 先验 nonce 再用这个进程：200 可能来自抢占同一端口的其他进程。
          if (echoed !== nonce) {
            proc.stopping = true;
            this.hostTokenToExtId.delete(hostToken);
            if (this.processes.get(extId) === proc) this.processes.delete(extId);
            await this.stopProcessesInParallel([proc], this.deps.shutdownTimeoutMs);
            if (echoed === undefined) {
              throw new Error(
                `Extension '${extId}' /health 未回显启动 nonce：请在 /health 响应里返回 ` +
                  `{ "ok": true, "nonce": process.env.${EXT_NONCE_ENV} }（见 skills/plugin-author/references/host-protocol.md）`,
              );
            }
            throw new PortOwnerMismatchError(
              `/health answered 200 for extension '${extId}' but the startup nonce did not match`,
            );
          }
          record.status = 'running';
          record.crashCount = 0;
          record.error = undefined;
          return proc;
        }
      } catch (err) {
        if (err instanceof PortOwnerMismatchError) throw err;
        if (this.stopping || proc.stopping) throw err;
        // Still booting
      }
      if (exitedEarly) {
        throw new Error(`Extension '${extId}' exited before becoming healthy (${exitInfo})`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wakeWaiter = undefined;
          resolve();
        }, 40);
        wakeWaiter = () => {
          clearTimeout(timer);
          wakeWaiter = undefined;
          resolve();
        };
      });
    }

    proc.stopping = true;
    this.hostTokenToExtId.delete(hostToken);
    if (this.processes.get(extId) === proc) {
      this.processes.delete(extId);
    }
    this.startingPromises.delete(extId);
    await this.stopProcessesInParallel([proc], this.deps.shutdownTimeoutMs);
    const timeoutDetail = `startup health check timed out after ${this.deps.startupTimeoutMs}ms`;
    if (!this.stopping && this.deps.records.get(extId) === record && this.deps.isEnabled(extId)) {
      this.handleUnexpectedExit(record, timeoutDetail);
    } else {
      record.status = 'crashed';
      record.error = timeoutDetail;
    }
    throw new Error(record.error ?? timeoutDetail);
  }

  private handleUnexpectedExit(record: R, detail: string): void {
    record.crashCount += 1;
    record.lastCrashAt = Date.now();
    record.error = `Process exited unexpectedly (${detail})`;

    if (record.crashCount >= MAX_CONSECUTIVE_CRASHES) {
      record.status = 'tripped';
      log.error(`extension ${record.id} tripped circuit breaker after ${record.crashCount} crashes: ${detail}`);
      this.deps.events.publish({
        type: 'notice',
        data: {
          level: 'error',
          message: `扩展「${record.manifest?.name ?? record.id}」连续异常退出 ${record.crashCount} 次，已自动熔断暂停运行。`,
        },
      });
      return;
    }

    record.status = 'crashed';
    if (record.manifest?.daemon) {
      if (!this.deps.isEnabled(record.id)) return;
      const delay = this.deps.daemonBackoffMs[Math.min(record.crashCount - 1, this.deps.daemonBackoffMs.length - 1)] ?? 30_000;
      log.warn(`daemon extension ${record.id} crashed (#${record.crashCount}), restarting in ${delay}ms`);
      record.retryTimer = setTimeout(() => {
        record.retryTimer = undefined;
        if (this.stopping || this.deps.records.get(record.id) !== record) return;
        void this.ensureProcess(record.id).catch((error) => {
          log.warn(`daemon extension ${record.id} restart failed`, error);
        });
      }, delay);
      record.retryTimer.unref?.();
    }
  }

  async stopProcess(extId: string): Promise<void> {
    const existing = this.processes.get(extId);
    if (existing) {
      existing.stopping = true;
    }
    const starting = this.startingPromises.get(extId);
    if (starting) {
      await Promise.race([
        starting.catch(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 250);
          t.unref?.();
        }),
      ]);
    }
    const proc = this.processes.get(extId);
    if (!proc) return;
    await this.stopProcessesInParallel([proc], this.deps.shutdownTimeoutMs);
    if (this.processes.get(extId) === proc) {
      this.processes.delete(extId);
    }
    this.hostTokenToExtId.delete(proc.hostToken);
    const record = this.deps.records.get(extId);
    if (record && record.status === 'running') {
      record.status = 'idle';
    }
  }

  async stopProcessesInParallel(procs: RunningProcess[], deadlineMs: number): Promise<void> {
    if (procs.length === 0) return;
    const waits = procs.map(
      (proc) =>
        new Promise<void>((resolve) => {
          proc.stopping = true;
          if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
            resolve();
            return;
          }
          proc.child.once('exit', () => resolve());
          if (proc.child.exitCode !== null || proc.child.signalCode !== null) {
            resolve();
            return;
          }
          // 整个进程组一起停：孙进程不会因为父进程收到 SIGTERM 就跟着退出（#446 m7）。
          killProcessTree(proc.child, 'SIGTERM');
        }),
    );

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timeoutHandle = setTimeout(() => {
        for (const proc of procs) {
          if (proc.child.exitCode === null && proc.child.signalCode === null) {
            killProcessTree(proc.child, 'SIGKILL');
          }
        }
        resolve();
      }, deadlineMs);
      timeoutHandle.unref?.();
    });

    await Promise.race([Promise.all(waits), timeout]);
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }

  async reapIdleProcesses(): Promise<void> {
    if (this.stopping || this.reaping) return;
    this.reaping = true;
    try {
      const now = Date.now();
      for (const [extId, proc] of Array.from(this.processes.entries())) {
        const record = this.deps.records.get(extId);
        if (record?.manifest?.daemon) continue;
        if (proc.inFlight > 0) continue;
        if (now - proc.lastUsedAt >= this.deps.idleTimeoutMs) {
          log.info(`reaping idle extension subprocess ${extId}`);
          await this.stopProcess(extId);
        }
      }
    } finally {
      this.reaping = false;
    }
  }
}
