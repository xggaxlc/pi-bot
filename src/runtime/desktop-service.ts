import child_process from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  DesktopDependencyItem,
  DesktopPlatformKind,
  DesktopSetupProgress,
  DesktopStartResult,
  DesktopStatus,
} from '../contracts/desktop.js';
import { createLogger, type Logger } from '../log.js';

const defaultLog = createLogger('desktop-service');

function resolveDefaultDesktopDataDir(): string {
  const prodDataDir = path.resolve(path.join(os.homedir(), '.pi-bot'));
  const rawDataEnv = process.env.PI_BOT_DATA?.trim();

  if (process.env.PI_BOT_TEST === '1') {
    if (!rawDataEnv) {
      throw new Error('[FATAL] 测试运行严禁指向生产目录 ~/.pi-bot！必须配置独立 mktemp 目录。');
    }
    const resolved = path.resolve(rawDataEnv);
    const relative = path.relative(prodDataDir, resolved);
    const isInsideOrEqual = !relative.startsWith('..') && !path.isAbsolute(relative);
    if (resolved === prodDataDir || isInsideOrEqual) {
      throw new Error('[FATAL] 测试运行严禁指向生产目录 ~/.pi-bot！必须配置独立 mktemp 目录。');
    }
    return resolved;
  }

  return rawDataEnv ? path.resolve(rawDataEnv) : prodDataDir;
}

export const DESKTOP_INSTALL_COMMAND = 'pi-bot desktop setup';
export const DESKTOP_APT_COMMAND =
  'sudo apt-get update && sudo apt-get install -y tigervnc-standalone-server xfce4 xfce4-terminal dbus-x11 fonts-noto-cjk';
export const DESKTOP_NONINTERACTIVE_APT_COMMAND =
  'sudo -n apt-get update && sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y tigervnc-standalone-server xfce4 xfce4-terminal dbus-x11 fonts-noto-cjk';

const SETUP_LOG_MAX_LINES = 200;

export interface DesktopChildProcess {
  pid?: number;
  stdout?: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once?(event: string, listener: (...args: any[]) => void): unknown;
  kill?(signal?: NodeJS.Signals | number): boolean;
  unref?(): void;
}

export interface DesktopServiceDeps {
  platform?: NodeJS.Platform;
  whichCommand?: (cmd: string) => Promise<boolean> | boolean;
  checkPasswordlessSudo?: () => Promise<boolean> | boolean;
  probeTcpPort?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  spawnProcess?: (
    command: string,
    args: string[],
    options?: child_process.SpawnOptions,
  ) => DesktopChildProcess;
  runSetupCommand?: (
    command: string,
    onLine: (line: string) => void,
  ) => Promise<{ ok: boolean; error?: string }>;
  killProcess?: (pid: number, signal?: NodeJS.Signals | number) => void;
  dataDir?: string;
  host?: string;
  port?: number;
  display?: string;
  resolution?: string;
  readyTimeoutMs?: number;
  readyPollIntervalMs?: number;
  stopTimeoutMs?: number;
  logger?: Logger;
}

function defaultWhichCommand(cmd: string): boolean {
  if (!cmd) return false;
  if (cmd.includes('/')) {
    try {
      const stat = fs.statSync(cmd);
      if (!stat.isFile()) return false;
      fs.accessSync(cmd, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const pathEnv = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, cmd);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      // keep searching
    }
  }
  return false;
}

function defaultCheckPasswordlessSudo(platform: NodeJS.Platform): Promise<boolean> {
  if (platform !== 'linux') return Promise.resolve(false);
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    child_process.execFile('sudo', ['-n', 'true'], { timeout: 3000 }, (err) => {
      resolve(!err);
    });
  });
}

function defaultProbeTcpPort(host: string, port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };

    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function defaultRunSetupCommand(
  spawnFn: (
    command: string,
    args: string[],
    options?: child_process.SpawnOptions,
  ) => DesktopChildProcess,
  command: string,
  onLine: (line: string) => void,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: { ok: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const child = spawnFn('sh', ['-c', command], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const attachReader = (stream: NodeJS.ReadableStream | null | undefined) => {
      if (!stream) return;
      let remainder = '';
      stream.on('data', (chunk: Buffer | string) => {
        const text = remainder + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
        const lines = text.split(/\r?\n/);
        remainder = lines.pop() ?? '';
        for (const line of lines) {
          if (line) onLine(line);
        }
      });
      stream.on('end', () => {
        if (remainder.trim()) {
          onLine(remainder.trimEnd());
          remainder = '';
        }
      });
    };

    attachReader(child.stdout);
    attachReader(child.stderr);

    child.on('error', (err: unknown) => {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
    });

    child.on('close', (code: number | null) => {
      if (code === 0) {
        finish({ ok: true });
      } else {
        finish({ ok: false, error: `安装命令退出码: ${code ?? 'unknown'}` });
      }
    });
  });
}

function parsePositivePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : fallback;
}

function buildXstartupScript(): string {
  return [
    '#!/bin/sh',
    'unset SESSION_MANAGER',
    'unset DBUS_SESSION_BUS_ADDRESS',
    'export LANG=C.UTF-8',
    'if command -v startxfce4 >/dev/null 2>&1; then',
    '  exec dbus-launch --exit-with-session startxfce4',
    'elif command -v openbox-session >/dev/null 2>&1; then',
    '  exec dbus-launch --exit-with-session openbox-session',
    'fi',
    'exit 1',
    '',
  ].join('\n');
}

export class DesktopService {
  private readonly rawPlatform: NodeJS.Platform;
  private readonly whichCommand: (cmd: string) => Promise<boolean> | boolean;
  private readonly checkPasswordlessSudoFn: () => Promise<boolean> | boolean;
  private readonly probeTcpPort: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  private readonly spawnProcess: (
    command: string,
    args: string[],
    options?: child_process.SpawnOptions,
  ) => DesktopChildProcess;
  private readonly runSetupCommandFn: (
    command: string,
    onLine: (line: string) => void,
  ) => Promise<{ ok: boolean; error?: string }>;
  private readonly customKillProcess: ((pid: number, signal?: NodeJS.Signals | number) => void) | undefined;
  private readonly dataDir: string;
  private readonly configuredHost: string | undefined;
  private readonly configuredPort: number | undefined;
  private readonly configuredDisplay: string | undefined;
  private readonly configuredResolution: string | undefined;
  private readonly readyTimeoutMs: number;
  private readonly readyPollIntervalMs: number;
  private readonly stopTimeoutMs: number;
  private readonly log: Logger;

  private trackedPid: number | undefined;
  private xvncChild: DesktopChildProcess | undefined;
  private xstartupChild: DesktopChildProcess | undefined;
  private startPromise: Promise<DesktopStartResult> | null = null;
  private setupPromise: Promise<DesktopSetupProgress> | null = null;
  private setupState: DesktopSetupProgress = { state: 'idle', logs: [] };

  constructor(deps: DesktopServiceDeps = {}) {
    this.rawPlatform = deps.platform ?? process.platform;
    this.whichCommand = deps.whichCommand ?? defaultWhichCommand;
    this.checkPasswordlessSudoFn =
      deps.checkPasswordlessSudo ?? (() => defaultCheckPasswordlessSudo(this.rawPlatform));
    this.probeTcpPort = deps.probeTcpPort ?? defaultProbeTcpPort;
    this.spawnProcess = deps.spawnProcess ?? ((cmd, args, opts) => child_process.spawn(cmd, args, opts ?? {}));
    this.runSetupCommandFn =
      deps.runSetupCommand ?? ((cmd, onLine) => defaultRunSetupCommand(this.spawnProcess, cmd, onLine));
    this.customKillProcess = deps.killProcess;
    this.dataDir = deps.dataDir ?? resolveDefaultDesktopDataDir();
    this.configuredHost = deps.host;
    this.configuredPort = deps.port;
    this.configuredDisplay = deps.display;
    this.configuredResolution = deps.resolution;
    this.readyTimeoutMs = deps.readyTimeoutMs ?? 5000;
    this.readyPollIntervalMs = deps.readyPollIntervalMs ?? 80;
    this.stopTimeoutMs = deps.stopTimeoutMs ?? 1500;
    this.log = deps.logger ?? defaultLog;
  }

  private platformKind(): DesktopPlatformKind {
    if (this.rawPlatform === 'linux') return 'linux';
    if (this.rawPlatform === 'darwin') return 'darwin';
    return 'unsupported';
  }

  private desktopDir(): string {
    return path.join(this.dataDir, 'desktop');
  }

  private pidFilePath(): string {
    return path.join(this.desktopDir(), 'xvnc.pid');
  }

  private xstartupPath(): string {
    return path.join(this.desktopDir(), 'xstartup');
  }

  private readPidFile(): number | undefined {
    try {
      const text = fs.readFileSync(this.pidFilePath(), 'utf8').trim();
      if (!/^\d+$/.test(text)) return undefined;
      const pid = Number(text);
      return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
    } catch {
      return undefined;
    }
  }

  private writePidFile(pid: number): void {
    fs.mkdirSync(this.desktopDir(), { recursive: true });
    fs.writeFileSync(this.pidFilePath(), `${pid}\n`, 'utf8');
  }

  private removePidFile(): void {
    try {
      fs.rmSync(this.pidFilePath(), { force: true });
    } catch {
      // ignore cleanup errors
    }
  }

  getSetupProgress(): DesktopSetupProgress {
    return {
      ...this.setupState,
      logs: [...this.setupState.logs],
    };
  }

  async waitForSetup(): Promise<DesktopSetupProgress> {
    if (this.setupPromise) {
      return this.setupPromise;
    }
    return this.getSetupProgress();
  }

  async status(): Promise<DesktopStatus> {
    const platform = this.platformKind();
    const host = this.configuredHost ?? '127.0.0.1';
    const resolution = this.configuredResolution ?? (process.env.PI_BOT_DESKTOP_RESOLUTION || '1280x800');
    const setup = this.getSetupProgress();

    if (platform === 'darwin') {
      const port = this.configuredPort ?? parsePositivePort(process.env.PI_BOT_DESKTOP_PORT, 5900);
      const running = await this.probeTcpPort(host, port);
      return {
        platform,
        supported: true,
        installed: true,
        running,
        managed: false,
        host,
        port,
        resolution,
        passwordlessSudo: false,
        installCommand: DESKTOP_INSTALL_COMMAND,
        aptCommand: DESKTOP_APT_COMMAND,
        dependencies: [],
        setup,
        message: running
          ? `macOS 屏幕共享运行中 (${host}:${port})`
          : '未检测到本地 VNC 服务，请在「系统设置 → 通用 → 共享 → 屏幕共享」中开启',
      };
    }

    if (platform === 'unsupported') {
      const port = this.configuredPort ?? parsePositivePort(process.env.PI_BOT_DESKTOP_PORT, 5999);
      return {
        platform,
        supported: false,
        installed: false,
        running: false,
        managed: false,
        host,
        port,
        resolution,
        passwordlessSudo: false,
        installCommand: DESKTOP_INSTALL_COMMAND,
        aptCommand: DESKTOP_APT_COMMAND,
        dependencies: [],
        setup,
        message: `当前平台 (${this.rawPlatform}) 暂不支持内置远程桌面`,
      };
    }

    // Linux
    const port = this.configuredPort ?? parsePositivePort(process.env.PI_BOT_DESKTOP_PORT, 5999);
    const display = this.configuredDisplay ?? (process.env.PI_BOT_DESKTOP_DISPLAY || ':99');

    const [hasXvnc, hasXfce, hasOpenbox, hasDbus, passwordlessSudo, running] = await Promise.all([
      Promise.resolve(this.whichCommand('Xvnc')),
      Promise.resolve(this.whichCommand('startxfce4')),
      Promise.resolve(this.whichCommand('openbox-session')),
      Promise.resolve(this.whichCommand('dbus-launch')),
      Promise.resolve(this.checkPasswordlessSudoFn()),
      this.probeTcpPort(host, port),
    ]);

    const sessionInstalled = hasXfce || hasOpenbox;
    const dependencies: DesktopDependencyItem[] = [
      {
        name: 'Xvnc (TigerVNC)',
        installed: hasXvnc,
        command: 'Xvnc',
        packageHint: 'tigervnc-standalone-server',
      },
      {
        name: '桌面会话 (XFCE / Openbox)',
        installed: sessionInstalled,
        command: hasXfce ? 'startxfce4' : hasOpenbox ? 'openbox-session' : 'startxfce4',
        packageHint: 'xfce4',
      },
      {
        name: 'D-Bus 会话总线',
        installed: hasDbus,
        command: 'dbus-launch',
        packageHint: 'dbus-x11',
      },
    ];

    const installed = hasXvnc && sessionInstalled && hasDbus;
    const diskPid = this.trackedPid ?? this.readPidFile();
    if (!running && !this.xvncChild && diskPid !== undefined) {
      this.removePidFile();
    }
    const pid = running ? diskPid : undefined;

    let message: string;
    if (!installed) {
      message = passwordlessSudo
        ? '尚未安装轻量桌面依赖，可一键自动安装或运行 pi-bot desktop setup'
        : '尚未安装轻量桌面依赖，请在终端运行 pi-bot desktop setup';
    } else if (running) {
      message = `轻量桌面运行中 (${host}:${port}, DISPLAY=${display})`;
    } else {
      message = '轻量桌面依赖已就绪，点击打开时将自动启动';
    }

    return {
      platform,
      supported: true,
      installed,
      running,
      managed: true,
      host,
      port,
      display,
      resolution,
      ...(pid !== undefined ? { pid } : {}),
      passwordlessSudo,
      installCommand: DESKTOP_INSTALL_COMMAND,
      aptCommand: DESKTOP_APT_COMMAND,
      dependencies,
      setup,
      message,
    };
  }

  async start(): Promise<DesktopStartResult> {
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<DesktopStartResult> {
    const current = await this.status();
    if (!current.supported || !current.installed) {
      return { ok: false, status: current };
    }
    if (!current.managed) {
      return { ok: current.running, status: current };
    }
    if (current.running) {
      return { ok: true, status: current };
    }

    const dir = this.desktopDir();
    fs.mkdirSync(dir, { recursive: true });
    const xstartupFile = this.xstartupPath();
    fs.writeFileSync(xstartupFile, buildXstartupScript(), { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(xstartupFile, 0o755);

    const display = current.display ?? ':99';
    const xvncArgs = [
      display,
      '-localhost',
      '-SecurityTypes',
      'None',
      '-AlwaysShared',
      '-AcceptSetDesktopSize=1',
      '-geometry',
      current.resolution,
      '-depth',
      '24',
      '-rfbport',
      String(current.port),
    ];

    let exitedEarly = false;
    let exitError = '';
    const xvncChild = this.spawnProcess('Xvnc', xvncArgs, {
      detached: true,
      stdio: 'ignore',
    });
    xvncChild.unref?.();

    this.xvncChild = xvncChild;
    this.trackedPid = typeof xvncChild.pid === 'number' && xvncChild.pid > 0 ? xvncChild.pid : undefined;
    if (this.trackedPid !== undefined) {
      this.writePidFile(this.trackedPid);
    }

    xvncChild.on('error', (err: unknown) => {
      exitedEarly = true;
      exitError = err instanceof Error ? err.message : String(err);
      if (this.xvncChild === xvncChild) {
        this.xvncChild = undefined;
        this.trackedPid = undefined;
        this.removePidFile();
      }
    });

    xvncChild.on('exit', (code: number | null, signal: string | null) => {
      exitedEarly = true;
      exitError = `Xvnc 提前退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      if (this.xvncChild === xvncChild) {
        this.xvncChild = undefined;
        this.trackedPid = undefined;
        this.removePidFile();
      }
    });

    const deadline = Date.now() + this.readyTimeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      if (exitedEarly) break;
      if (await this.probeTcpPort(current.host, current.port)) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, this.readyPollIntervalMs));
    }

    if (!ready) {
      await this.stop();
      const failedStatus = await this.status();
      return {
        ok: false,
        status: {
          ...failedStatus,
          message: exitError || `Xvnc 启动超时（端口 ${current.port} 未就绪）`,
        },
      };
    }

    const xstartupChild = this.spawnProcess(xstartupFile, [], {
      env: { ...process.env, DISPLAY: display },
      detached: true,
      stdio: 'ignore',
    });
    xstartupChild.unref?.();
    this.xstartupChild = xstartupChild;
    xstartupChild.on('error', () => {
      if (this.xstartupChild === xstartupChild) this.xstartupChild = undefined;
    });
    xstartupChild.on('exit', () => {
      if (this.xstartupChild === xstartupChild) this.xstartupChild = undefined;
    });

    const status = await this.status();
    this.log.info(`desktop started on ${status.host}:${status.port} (display=${display}, pid=${status.pid ?? 'unknown'})`);
    return { ok: status.running, status };
  }

  private terminateTrackedChild(child: DesktopChildProcess | undefined, pid: number | undefined): void {
    if (this.customKillProcess && pid !== undefined && pid > 1) {
      try {
        this.customKillProcess(pid, 'SIGTERM');
      } catch {
        // ignore ESRCH
      }
      return;
    }

    if (child && typeof child.kill === 'function') {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      return;
    }

    if (pid !== undefined && pid > 1) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // ignore ESRCH / EPERM
      }
    }
  }

  async stop(): Promise<DesktopStartResult> {
    const xstartupChild = this.xstartupChild;
    const xstartupPid = xstartupChild?.pid;
    if (xstartupChild || xstartupPid) {
      this.terminateTrackedChild(xstartupChild, xstartupPid);
    }

    const pid = this.trackedPid ?? this.readPidFile();
    const hadManagedProcess = Boolean(this.xvncChild || (pid !== undefined && pid > 1));
    if (hadManagedProcess) {
      this.terminateTrackedChild(this.xvncChild, pid);
    }

    this.xstartupChild = undefined;
    this.xvncChild = undefined;
    this.trackedPid = undefined;
    this.removePidFile();

    if (hadManagedProcess && this.platformKind() === 'linux') {
      const host = this.configuredHost ?? '127.0.0.1';
      const port = this.configuredPort ?? parsePositivePort(process.env.PI_BOT_DESKTOP_PORT, 5999);
      const deadline = Date.now() + this.stopTimeoutMs;
      while (Date.now() < deadline) {
        if (!(await this.probeTcpPort(host, port))) break;
        await new Promise((r) => setTimeout(r, this.readyPollIntervalMs));
      }
    }

    const status = await this.status();
    return { ok: true, status };
  }

  async restart(): Promise<DesktopStartResult> {
    await this.stop();
    return this.start();
  }

  async runSetup(): Promise<DesktopSetupProgress> {
    if (this.setupState.state === 'running') {
      return this.getSetupProgress();
    }

    this.setupState = {
      state: 'running',
      logs: [],
      startedAt: Date.now(),
    };

    const appendLine = (line: string) => {
      const cleaned = line.replace(/\r$/, '');
      if (!cleaned) return;
      this.setupState.logs.push(cleaned);
      if (this.setupState.logs.length > SETUP_LOG_MAX_LINES) {
        this.setupState.logs = this.setupState.logs.slice(-SETUP_LOG_MAX_LINES);
      }
    };

    this.setupPromise = (async () => {
      try {
        const res = await this.runSetupCommandFn(DESKTOP_NONINTERACTIVE_APT_COMMAND, appendLine);
        if (res.ok) {
          this.setupState = {
            ...this.setupState,
            state: 'succeeded',
            finishedAt: Date.now(),
          };
        } else {
          this.setupState = {
            ...this.setupState,
            state: 'failed',
            error: res.error || '桌面依赖安装失败',
            finishedAt: Date.now(),
          };
        }
      } catch (err) {
        this.setupState = {
          ...this.setupState,
          state: 'failed',
          error: err instanceof Error ? err.message : String(err),
          finishedAt: Date.now(),
        };
      }
      return this.getSetupProgress();
    })();

    return this.getSetupProgress();
  }
}
