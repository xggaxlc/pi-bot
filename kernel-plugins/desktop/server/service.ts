import child_process from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  DesktopLogger,
  DesktopPlatformKind,
  DesktopSetupProgress,
  DesktopStartResult,
  DesktopStatus,
} from '../shared/types.js';
import {
  buildIsolatedDesktopEnv,
  buildXstartupScript,
  defaultCheckPasswordlessSudo,
  defaultDetectPrimaryXorgDisplay,
  defaultProbeTcpPort,
  defaultVerifyManagedPid,
  defaultWhichCommand,
  normalizeVncPassword,
  parsePositivePort,
  type DetectPrimaryXorgOptions,
  type NormalizedVncPassword,
  type PrimaryXorgDisplay,
} from './env.js';
import { encodeVncPasswordFile } from './rfb.js';
import {
  DESKTOP_APT_COMMAND,
  DESKTOP_INSTALL_COMMAND,
  DESKTOP_NONINTERACTIVE_APT_COMMAND,
  DesktopSetupRunner,
  defaultRunSetupCommand,
  type DesktopChildProcess,
  type DesktopRunSetupCommandFn,
  type DesktopSpawnFn,
} from './setup-runner.js';
import { migrateLegacyDesktopState } from './migrate.js';
import { probeDesktopStatus } from './status-probe.js';

export {
  DESKTOP_APT_COMMAND,
  DESKTOP_INSTALL_COMMAND,
  DESKTOP_NONINTERACTIVE_APT_COMMAND,
  buildIsolatedDesktopEnv,
  buildXstartupScript,
  defaultDetectPrimaryXorgDisplay,
  defaultVerifyManagedPid,
  normalizeVncPassword,
  type DesktopChildProcess,
  type DetectPrimaryXorgOptions,
  type NormalizedVncPassword,
  type PrimaryXorgDisplay,
};

const noopLogger: DesktopLogger = {
  info() {},
  warn() {},
};

export interface DesktopServiceDeps {
  platform?: NodeJS.Platform;
  whichCommand?: (cmd: string) => Promise<boolean> | boolean;
  checkPasswordlessSudo?: () => Promise<boolean> | boolean;
  detectPrimaryXorgDisplay?: () => Promise<PrimaryXorgDisplay | null> | PrimaryXorgDisplay | null;
  probeTcpPort?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  spawnProcess?: DesktopSpawnFn;
  runSetupCommand?: DesktopRunSetupCommandFn;
  killProcess?: (pid: number, signal?: NodeJS.Signals | number) => void;
  verifyManagedPid?: (pid: number) => boolean;
  desktopDir?: string;
  legacyDesktopDir?: string;
  dataDir?: string;
  host?: string;
  port?: number;
  display?: string;
  resolution?: string;
  readyTimeoutMs?: number;
  readyPollIntervalMs?: number;
  stopTimeoutMs?: number;
  logger?: DesktopLogger;
}

export class DesktopService {
  private readonly rawPlatform: NodeJS.Platform;
  private readonly whichCommand: (cmd: string) => Promise<boolean> | boolean;
  private readonly checkPasswordlessSudoFn: () => Promise<boolean> | boolean;
  private readonly detectPrimaryXorgDisplayFn: () => Promise<PrimaryXorgDisplay | null> | PrimaryXorgDisplay | null;
  private readonly probeTcpPort: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  private readonly spawnProcess: DesktopSpawnFn;
  private readonly setupRunner: DesktopSetupRunner;
  private readonly customKillProcess: ((pid: number, signal?: NodeJS.Signals | number) => void) | undefined;
  private readonly verifyManagedPid: (pid: number) => boolean;
  private readonly resolvedDesktopDir: string;
  private readonly legacyDesktopDir: string | undefined;
  private legacyKeyMigrationError: string | undefined;
  private readonly configuredHost: string | undefined;
  private readonly configuredPort: number | undefined;
  private readonly configuredDisplay: string | undefined;
  private readonly configuredResolution: string | undefined;
  private readonly readyTimeoutMs: number;
  private readonly readyPollIntervalMs: number;
  private readonly stopTimeoutMs: number;
  private readonly log: DesktopLogger;

  private trackedPid: number | undefined;
  private xvncChild: DesktopChildProcess | undefined;
  private xstartupChild: DesktopChildProcess | undefined;
  private readonly stoppingChildren = new WeakSet<DesktopChildProcess>();
  private lifecycleLock: Promise<void> = Promise.resolve();
  private lifecycleEpoch = 0;

  constructor(deps: DesktopServiceDeps = {}) {
    this.rawPlatform = deps.platform ?? process.platform;
    this.whichCommand = deps.whichCommand ?? defaultWhichCommand;
    this.checkPasswordlessSudoFn =
      deps.checkPasswordlessSudo ?? (() => defaultCheckPasswordlessSudo(this.rawPlatform));
    this.detectPrimaryXorgDisplayFn =
      deps.detectPrimaryXorgDisplay ?? (() => defaultDetectPrimaryXorgDisplay(this.rawPlatform));
    this.probeTcpPort = deps.probeTcpPort ?? defaultProbeTcpPort;
    this.spawnProcess = deps.spawnProcess ?? ((cmd, args, opts) => child_process.spawn(cmd, args, opts ?? {}));
    const runSetupCommandFn =
      deps.runSetupCommand ?? ((cmd, onLine) => defaultRunSetupCommand(this.spawnProcess, cmd, onLine));
    this.setupRunner = new DesktopSetupRunner(runSetupCommandFn);
    this.customKillProcess = deps.killProcess;
    this.verifyManagedPid = deps.verifyManagedPid ?? defaultVerifyManagedPid;
    this.resolvedDesktopDir =
      deps.desktopDir ?? (deps.dataDir ? path.join(deps.dataDir, 'desktop') : path.join(os.tmpdir(), 'pi-bot-desktop'));
    this.legacyDesktopDir =
      deps.legacyDesktopDir ?? (deps.dataDir ? path.join(deps.dataDir, 'desktop') : undefined);
    this.configuredHost = deps.host;
    this.configuredPort = deps.port;
    this.configuredDisplay = deps.display;
    this.configuredResolution = deps.resolution;
    this.readyTimeoutMs = deps.readyTimeoutMs ?? 5000;
    this.readyPollIntervalMs = deps.readyPollIntervalMs ?? 80;
    this.stopTimeoutMs = deps.stopTimeoutMs ?? 1500;
    this.log = deps.logger ?? noopLogger;
    this.legacyKeyMigrationError = migrateLegacyDesktopState({
      legacyDir: this.legacyDesktopDir,
      newDir: this.resolvedDesktopDir,
      log: this.log,
    });
  }

  private runWithLifecycleLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lifecycleLock;
    let release!: () => void;
    this.lifecycleLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(fn).finally(() => {
      release();
    });
  }

  private platformKind(): DesktopPlatformKind {
    if (this.rawPlatform === 'linux') return 'linux';
    if (this.rawPlatform === 'darwin') return 'darwin';
    return 'unsupported';
  }

  private isExternalDesktopMode(): boolean {
    return this.rawPlatform === 'linux' && process.env.PI_BOT_DESKTOP_EXTERNAL?.trim() === '1';
  }

  private desktopDir(): string {
    return this.resolvedDesktopDir;
  }

  private runtimeDir(): string {
    return path.join(this.desktopDir(), 'runtime');
  }

  private pidFilePath(): string {
    return path.join(this.desktopDir(), 'xvnc.pid');
  }

  private xstartupPath(): string {
    return path.join(this.desktopDir(), 'xstartup');
  }

  private vncKeyPath(): string {
    return path.join(this.desktopDir(), 'vnc.key');
  }

  private vncPasswdPath(): string {
    return path.join(this.desktopDir(), 'vnc.passwd');
  }

  private readManagedKeyFile(): string | undefined {
    try {
      const keyFile = this.vncKeyPath();
      if (fs.existsSync(keyFile)) {
        const existing = fs.readFileSync(keyFile, 'utf8').trim();
        if (existing.length >= 6 && existing.length <= 8 && /^[\x21-\x7e]+$/.test(existing)) {
          return existing;
        }
      }
    } catch {
      // ignore read errors
    }
    return undefined;
  }

  private ensureManagedVncAuth(): { password: string; passwdFile: string } {
    if (this.legacyKeyMigrationError && !normalizeVncPassword(process.env.PI_BOT_DESKTOP_PASSWORD).password) {
      throw new Error(this.legacyKeyMigrationError);
    }
    const dir = this.desktopDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore chmod errors on filesystems without POSIX permissions
    }

    const keyFile = this.vncKeyPath();
    const passwdFile = this.vncPasswdPath();
    const envNormalized = normalizeVncPassword(process.env.PI_BOT_DESKTOP_PASSWORD);
    if (envNormalized.warning) {
      this.log.warn(envNormalized.warning);
    }

    let password = envNormalized.password ?? '';

    if (!password) {
      password = this.readManagedKeyFile() ?? '';
    }

    if (!password) {
      password = crypto.randomBytes(9).toString('base64url').slice(0, 8);
      fs.writeFileSync(keyFile, `${password}\n`, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.chmodSync(keyFile, 0o600);
      } catch {
        // ignore
      }
    }

    const obfuscated = encodeVncPasswordFile(password);
    fs.writeFileSync(passwdFile, obfuscated, { mode: 0o600 });
    try {
      fs.chmodSync(passwdFile, 0o600);
    } catch {
      // ignore
    }

    return { password, passwdFile };
  }

  getRfbPassword(): string | undefined {
    const envNormalized = normalizeVncPassword(process.env.PI_BOT_DESKTOP_PASSWORD);
    if (envNormalized.password) return envNormalized.password;
    if (this.legacyKeyMigrationError) return undefined;
    if (this.platformKind() === 'linux' && !this.isExternalDesktopMode()) {
      return this.readManagedKeyFile();
    }
    return undefined;
  }

  private cleanupStaleDisplayLock(display: string): void {
    if (this.rawPlatform !== 'linux' || this.customKillProcess) return;
    const match = /^:(\d+)$/.exec(display.trim());
    if (!match) return;
    const num = match[1];
    const lockFile = `/tmp/.X${num}-lock`;
    const sockFile = `/tmp/.X11-unix/X${num}`;
    try {
      if (!fs.existsSync(lockFile)) return;
      const content = fs.readFileSync(lockFile, 'utf8').trim();
      const lockPid = Number(content);
      if (Number.isSafeInteger(lockPid) && lockPid > 1 && this.verifyManagedPid(lockPid)) {
        return;
      }
      fs.rmSync(lockFile, { force: true });
      fs.rmSync(sockFile, { force: true });
    } catch {
      // ignore cleanup failures
    }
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
    return this.setupRunner.getProgress();
  }

  async waitForSetup(): Promise<DesktopSetupProgress> {
    return this.setupRunner.waitForSetup();
  }

  async status(): Promise<DesktopStatus> {
    return probeDesktopStatus({
      rawPlatform: this.rawPlatform,
      platform: this.platformKind(),
      isExternalDesktopMode: this.isExternalDesktopMode(),
      configuredHost: this.configuredHost,
      configuredPort: this.configuredPort,
      configuredDisplay: this.configuredDisplay,
      configuredResolution: this.configuredResolution,
      setup: this.getSetupProgress(),
      whichCommand: this.whichCommand,
      checkPasswordlessSudo: this.checkPasswordlessSudoFn,
      detectPrimaryXorgDisplay: this.detectPrimaryXorgDisplayFn,
      probeTcpPort: this.probeTcpPort,
      reconcileTrackedPid: (running) => this.reconcileTrackedPid(running),
    });
  }

  private reconcileTrackedPid(running: boolean): number | undefined {
    let diskPid = this.trackedPid ?? this.readPidFile();
    if (!this.xvncChild && diskPid !== undefined) {
      if (!running || !this.verifyManagedPid(diskPid)) {
        this.removePidFile();
        diskPid = undefined;
      }
    }
    return running ? diskPid : undefined;
  }

  start(): Promise<DesktopStartResult> {
    const targetEpoch = this.lifecycleEpoch;
    return this.runWithLifecycleLock(() => this.doStart(targetEpoch));
  }

  private async doStart(epoch: number): Promise<DesktopStartResult> {
    const current = await this.status();
    if (!current.supported || !current.installed) {
      return { ok: false, status: current };
    }
    if (!current.managed) {
      return { ok: current.running, status: current };
    }
    if (epoch !== this.lifecycleEpoch) {
      return { ok: false, status: { ...current, message: '桌面启动已取消' } };
    }
    if (current.running) {
      return { ok: true, status: current };
    }

    let passwdFile: string;
    try {
      ({ passwdFile } = this.ensureManagedVncAuth());
    } catch (err) {
      const message = err instanceof Error ? err.message : '桌面 VNC 密码准备失败';
      return { ok: false, status: { ...current, message } };
    }
    const [primaryXorg, hasX11vnc] = await Promise.all([
      Promise.resolve(this.detectPrimaryXorgDisplayFn()),
      Promise.resolve(this.whichCommand('x11vnc')),
    ]);
    const usePrimaryX11vnc = Boolean(primaryXorg && hasX11vnc);

    if (epoch !== this.lifecycleEpoch) {
      return { ok: false, status: { ...current, message: '桌面启动已取消' } };
    }

    let serverCommand: string;
    let serverArgs: string[];
    let serverSpawnEnv: NodeJS.ProcessEnv | undefined;
    let xstartupFile: string | undefined;
    let isolatedChildEnv: NodeJS.ProcessEnv | undefined;
    let display: string;

    if (usePrimaryX11vnc && primaryXorg) {
      display = this.configuredDisplay ?? primaryXorg.display;
      serverCommand = 'x11vnc';
      serverArgs = [
        '-display',
        display,
        '-auth',
        primaryXorg.authFile ?? 'guess',
        '-localhost',
        '-rfbauth',
        passwdFile,
        '-rfbport',
        String(current.port),
        '-forever',
        '-shared',
        '-noxdamage',
      ];
    } else {
      display = current.display ?? ':99';
      const dir = this.desktopDir();
      const runtimeDir = this.runtimeDir();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(runtimeDir, 0o700);
      } catch {
        // ignore chmod errors on filesystems without POSIX permissions
      }
      xstartupFile = this.xstartupPath();
      fs.writeFileSync(xstartupFile, buildXstartupScript(runtimeDir), { encoding: 'utf8', mode: 0o755 });
      fs.chmodSync(xstartupFile, 0o755);

      this.cleanupStaleDisplayLock(display);
      isolatedChildEnv = buildIsolatedDesktopEnv(process.env, display, runtimeDir);
      serverSpawnEnv = isolatedChildEnv;
      serverCommand = 'Xvnc';
      serverArgs = [
        display,
        '-localhost',
        '-nolisten',
        'tcp',
        '-SecurityTypes',
        'VncAuth',
        '-rfbauth',
        passwdFile,
        '-AlwaysShared',
        '-AcceptSetDesktopSize=1',
        '-geometry',
        current.resolution,
        '-depth',
        '24',
        '-rfbport',
        String(current.port),
      ];
    }

    let exitedEarly = false;
    let exitError = '';
    let stderrSnippet = '';
    const vncChild = this.spawnProcess(serverCommand, serverArgs, {
      ...(serverSpawnEnv ? { env: serverSpawnEnv } : {}),
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    vncChild.unref?.();

    if (vncChild.stderr) {
      vncChild.stderr.on('data', (chunk: Buffer | string) => {
        if (stderrSnippet.length >= 512) return;
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        stderrSnippet = (stderrSnippet + text).slice(0, 512);
      });
    }

    this.xvncChild = vncChild;
    this.trackedPid = typeof vncChild.pid === 'number' && vncChild.pid > 0 ? vncChild.pid : undefined;
    if (this.trackedPid !== undefined) {
      this.writePidFile(this.trackedPid);
    }

    vncChild.on('error', (err: unknown) => {
      if (!this.stoppingChildren.has(vncChild)) {
        exitedEarly = true;
        exitError = err instanceof Error ? err.message : String(err);
      }
      if (this.xvncChild === vncChild) {
        this.xvncChild = undefined;
        this.trackedPid = undefined;
        this.removePidFile();
      }
    });

    vncChild.on('exit', (code: number | null, signal: string | null) => {
      if (!this.stoppingChildren.has(vncChild)) {
        exitedEarly = true;
        const detail = stderrSnippet.trim().replace(/\s+/g, ' ');
        exitError = `${serverCommand} 提前退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${detail ? `: ${detail}` : ''}`;
      }
      if (this.xvncChild === vncChild) {
        this.xvncChild = undefined;
        this.trackedPid = undefined;
        this.removePidFile();
      }
    });

    const deadline = Date.now() + this.readyTimeoutMs;
    let ready = false;
    let cancelled = false;
    while (Date.now() < deadline) {
      if (epoch !== this.lifecycleEpoch) {
        cancelled = true;
        break;
      }
      if (exitedEarly) break;
      if (await this.probeTcpPort(current.host, current.port)) {
        if (epoch !== this.lifecycleEpoch) {
          cancelled = true;
          break;
        }
        ready = true;
        break;
      }
      if (epoch !== this.lifecycleEpoch) {
        cancelled = true;
        break;
      }
      await new Promise((r) => setTimeout(r, this.readyPollIntervalMs));
    }

    if (vncChild.stderr) {
      try {
        vncChild.stderr.removeAllListeners();
        (vncChild.stderr as { destroy?: () => void }).destroy?.();
      } catch {
        // ignore
      }
    }

    if (!ready || cancelled) {
      const capturedEarlyExit = exitedEarly ? exitError : '';
      const timedOut = !ready && !exitedEarly && !cancelled;
      const detail = stderrSnippet.trim().replace(/\s+/g, ' ');
      const stopRes = await this.doStop();
      const failureMessage = capturedEarlyExit
        ? capturedEarlyExit
        : cancelled
          ? `${serverCommand} 启动已取消`
          : timedOut
            ? `${serverCommand} 启动超时（端口 ${current.port} 未就绪）${detail ? `: ${detail}` : ''}`
            : `${serverCommand} 启动失败`;
      return {
        ok: false,
        status: {
          ...stopRes.status,
          message: failureMessage,
        },
      };
    }

    if (xstartupFile) {
      let xstartupExitedEarly = false;
      let xstartupExitError = '';
      let xstartupStderr = '';
      const xstartupChild = this.spawnProcess(xstartupFile, [], {
        env: isolatedChildEnv,
        detached: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      xstartupChild.unref?.();
      this.xstartupChild = xstartupChild;

      if (xstartupChild.stderr) {
        (xstartupChild.stderr as { unref?: () => void }).unref?.();
        xstartupChild.stderr.on('data', (chunk: Buffer | string) => {
          if (xstartupStderr.length >= 512) return;
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          xstartupStderr = (xstartupStderr + text).slice(0, 512);
        });
      }

      xstartupChild.on('error', (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!this.stoppingChildren.has(xstartupChild)) {
          xstartupExitedEarly = true;
          xstartupExitError = `xstartup 启动失败: ${msg}`;
          this.log.warn(xstartupExitError);
        }
        if (this.xstartupChild === xstartupChild) this.xstartupChild = undefined;
      });

      xstartupChild.on('exit', (code: number | null, signal: string | null) => {
        if (this.xstartupChild === xstartupChild) this.xstartupChild = undefined;
        if (xstartupChild.stderr) {
          try {
            xstartupChild.stderr.removeAllListeners();
            (xstartupChild.stderr as { destroy?: () => void }).destroy?.();
          } catch {
            // ignore
          }
        }
        if (!this.stoppingChildren.has(xstartupChild) && code !== 0) {
          const detail = xstartupStderr.trim().replace(/\s+/g, ' ');
          xstartupExitedEarly = true;
          xstartupExitError = `xstartup 提前退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${detail ? `: ${detail}` : ''}`;
          this.log.warn(xstartupExitError);
        }
      });

      const checkDelayMs = Math.min(this.readyPollIntervalMs, 20);
      await new Promise((r) => setTimeout(r, checkDelayMs));

      if (xstartupExitedEarly || epoch !== this.lifecycleEpoch) {
        const stopRes = await this.doStop();
        return {
          ok: false,
          status: {
            ...stopRes.status,
            message: xstartupExitError || `${serverCommand} 启动已取消`,
          },
        };
      }
    }

    const status = await this.status();
    this.log.info(
      `desktop started (${serverCommand}) on ${status.host}:${status.port} (display=${display}, pid=${status.pid ?? 'unknown'})`,
    );
    return { ok: status.running, status };
  }

  private terminateTrackedChild(
    child: DesktopChildProcess | undefined,
    pid: number | undefined,
    killProcessGroup = false,
    signal: NodeJS.Signals | number = 'SIGTERM',
  ): void {
    if (pid !== undefined && (pid <= 1 || pid === process.pid)) {
      return;
    }

    if (this.customKillProcess && pid !== undefined && pid > 1) {
      try {
        this.customKillProcess(pid, signal);
      } catch {
        // ignore ESRCH
      }
      return;
    }

    if (killProcessGroup && pid !== undefined && pid > 1) {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // fall through
      }
    }

    if (child && typeof child.kill === 'function') {
      try {
        child.kill(signal);
      } catch {
        // ignore
      }
      return;
    }

    if (pid !== undefined && pid > 1) {
      try {
        process.kill(pid, signal);
      } catch {
        // ignore ESRCH / EPERM
      }
    }
  }

  stop(): Promise<DesktopStartResult> {
    this.lifecycleEpoch += 1;
    return this.runWithLifecycleLock(() => this.doStop());
  }

  private async doStop(): Promise<DesktopStartResult> {
    if (this.isExternalDesktopMode() && !this.xvncChild && !this.xstartupChild) {
      const status = await this.status();
      return { ok: true, status };
    }

    const xstartupChild = this.xstartupChild;
    const xstartupPid = xstartupChild?.pid;
    if (xstartupChild) {
      this.stoppingChildren.add(xstartupChild);
    }
    if (xstartupChild || xstartupPid) {
      this.terminateTrackedChild(xstartupChild, xstartupPid, true, 'SIGTERM');
    }

    const xvncChild = this.xvncChild;
    let pid: number | undefined;
    let hadManagedProcess = false;
    if (xvncChild) {
      this.stoppingChildren.add(xvncChild);
      pid = this.trackedPid ?? this.readPidFile();
      hadManagedProcess = true;
    } else {
      const diskPid = this.trackedPid ?? this.readPidFile();
      if (diskPid !== undefined && diskPid > 1 && diskPid !== process.pid && this.verifyManagedPid(diskPid)) {
        pid = diskPid;
        hadManagedProcess = true;
      }
    }
    if (hadManagedProcess) {
      this.terminateTrackedChild(xvncChild, pid, false, 'SIGTERM');
    }

    if (hadManagedProcess && this.platformKind() === 'linux') {
      const host = this.configuredHost ?? '127.0.0.1';
      const port = this.configuredPort ?? parsePositivePort(process.env.PI_BOT_DESKTOP_PORT, 5999);
      const deadline = Date.now() + this.stopTimeoutMs;
      let stillRunning = await this.probeTcpPort(host, port);
      while (stillRunning && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, this.readyPollIntervalMs));
        stillRunning = await this.probeTcpPort(host, port);
      }

      if (stillRunning && !this.customKillProcess) {
        const isManaged = Boolean(xvncChild) || (pid !== undefined && this.verifyManagedPid(pid));
        if (isManaged) {
          this.log.warn(
            `desktop process did not exit within ${this.stopTimeoutMs}ms after SIGTERM; sending SIGKILL (pid=${pid ?? 'unknown'})`,
          );
          if (xstartupChild || xstartupPid) {
            this.terminateTrackedChild(xstartupChild, xstartupPid, true, 'SIGKILL');
          }
          this.terminateTrackedChild(xvncChild, pid, true, 'SIGKILL');

          const killDeadline = Date.now() + Math.min(this.stopTimeoutMs, 500);
          stillRunning = await this.probeTcpPort(host, port);
          while (stillRunning && Date.now() < killDeadline) {
            await new Promise((r) => setTimeout(r, this.readyPollIntervalMs));
            stillRunning = await this.probeTcpPort(host, port);
          }
        }
      }
    }

    this.xstartupChild = undefined;
    this.xvncChild = undefined;
    this.trackedPid = undefined;
    this.removePidFile();

    const status = await this.status();
    return { ok: true, status };
  }

  restart(): Promise<DesktopStartResult> {
    const targetEpoch = ++this.lifecycleEpoch;
    return this.runWithLifecycleLock(async () => {
      await this.doStop();
      return this.doStart(targetEpoch);
    });
  }

  async runSetup(): Promise<DesktopSetupProgress> {
    return this.setupRunner.run();
  }
}
