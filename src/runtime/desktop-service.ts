import child_process from 'node:child_process';
import crypto from 'node:crypto';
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
import { encodeVncPasswordFile } from './desktop-rfb.js';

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
  'sudo apt-get update && sudo apt-get install -y tigervnc-standalone-server xfce4 xfce4-terminal dbus-x11 fonts-noto-cjk x11vnc';
export const DESKTOP_NONINTERACTIVE_APT_COMMAND =
  'sudo -n apt-get update && sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y tigervnc-standalone-server xfce4 xfce4-terminal dbus-x11 fonts-noto-cjk x11vnc';

const SETUP_LOG_MAX_LINES = 200;

export interface PrimaryXorgDisplay {
  display: string;
  authFile?: string;
}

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
  detectPrimaryXorgDisplay?: () => Promise<PrimaryXorgDisplay | null> | PrimaryXorgDisplay | null;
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
  verifyManagedPid?: (pid: number) => boolean;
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

function defaultVerifyManagedPid(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return false;
  }

  if (fs.existsSync('/proc')) {
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+/g, ' ');
      if (/\b(?:X(?:tiger)?vnc|x11vnc)\b/i.test(cmdline)) return true;
    } catch {
      // fall through
    }
    try {
      const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
      if (/^(?:X(?:tiger)?vnc|x11vnc)$/i.test(comm)) return true;
    } catch {
      // fall through
    }
    return false;
  }

  try {
    const out = child_process
      .execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
        encoding: 'utf8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      .trim();
    return /\b(?:X(?:tiger)?vnc|x11vnc)\b/i.test(out);
  } catch {
    return false;
  }
}

/**
 * Detect the logged-in user's active Linux Xorg display (`:0` / `:1` / `:2`) so
 * `x11vnc` can mirror the real primary desktop instead of spinning up `:99`.
 * Under Wayland (`wayland-0`), returns null unless forced because capturing Xwayland
 * yields a black screen.
 */
function defaultDetectPrimaryXorgDisplay(rawPlatform: NodeJS.Platform): PrimaryXorgDisplay | null {
  if (rawPlatform !== 'linux') return null;
  if (process.env.PI_BOT_TEST === '1') return null;
  if (process.env.PI_BOT_DESKTOP_MODE?.trim() === 'virtual') return null;

  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (uid < 0) return null;

  if (process.env.PI_BOT_DESKTOP_FORCE_X11VNC !== '1' && fs.existsSync(`/run/user/${uid}/wayland-0`)) {
    return null;
  }

  for (const num of [0, 1, 2]) {
    const sockPath = `/tmp/.X11-unix/X${num}`;
    try {
      const stat = fs.statSync(sockPath);
      if (stat.uid !== uid) continue;

      const candidates = [
        process.env.XAUTHORITY?.trim(),
        `/run/user/${uid}/gdm/Xauthority`,
        path.join(os.homedir(), '.Xauthority'),
      ].filter((p): p is string => Boolean(p));

      let authFile: string | undefined;
      for (const candidate of candidates) {
        try {
          fs.accessSync(candidate, fs.constants.R_OK);
          authFile = candidate;
          break;
        } catch {
          // try next Xauthority candidate
        }
      }

      return { display: `:${num}`, ...(authFile ? { authFile } : {}) };
    } catch {
      // socket absent or inaccessible
    }
  }

  return null;
}

const ISOLATED_DESKTOP_UNSET_KEYS = [
  'WAYLAND_DISPLAY',
  'SWAYSOCK',
  'I3SOCK',
  'SESSION_MANAGER',
  'DBUS_SESSION_BUS_ADDRESS',
  'GNOME_DESKTOP_SESSION_ID',
  'GNOME_SHELL_SESSION_MODE',
  'GNOME_SETUP_DISPLAY',
  'GNOME_TERMINAL_SCREEN',
  'GNOME_TERMINAL_SERVICE',
  'SYSTEMD_EXEC_PID',
  'INVOCATION_ID',
  'JOURNAL_STREAM',
  'MANAGERPID',
  'XDG_SESSION_ID',
  'XDG_SEAT',
  'XDG_VTNR',
  'AT_SPI_BUS_ADDRESS',
  'GTK_MODULES',
] as const;

function buildIsolatedDesktopOverrides(display: string, runtimeDir: string): Record<string, string> {
  return {
    DISPLAY: display,
    XDG_RUNTIME_DIR: runtimeDir,
    GDK_BACKEND: 'x11',
    QT_QPA_PLATFORM: 'xcb',
    SDL_VIDEODRIVER: 'x11',
    CLUTTER_BACKEND: 'x11',
    XDG_SESSION_TYPE: 'x11',
    XDG_CURRENT_DESKTOP: 'XFCE',
    XDG_SESSION_DESKTOP: 'xfce',
    DESKTOP_SESSION: 'xfce',
    NO_AT_BRIDGE: '1',
  };
}

/**
 * Strip host Wayland / GNOME / systemd-user session variables and enforce an
 * isolated X11 + XFCE environment so GUI apps render only inside Xvnc.
 */
export function buildIsolatedDesktopEnv(
  baseEnv: NodeJS.ProcessEnv,
  display: string,
  runtimeDir: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of ISOLATED_DESKTOP_UNSET_KEYS) {
    delete env[key];
  }
  return {
    ...env,
    ...buildIsolatedDesktopOverrides(display, runtimeDir),
  };
}

function escapeShellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildXstartupScript(runtimeDir: string): string {
  const unsetLines = ISOLATED_DESKTOP_UNSET_KEYS.map((key) => `unset ${key}`);
  const overrides = buildIsolatedDesktopOverrides('', runtimeDir);
  const exportLines = Object.entries(overrides)
    .filter(([key]) => key !== 'DISPLAY')
    .map(([key, value]) => `export ${key}=${key === 'XDG_RUNTIME_DIR' ? escapeShellSingleQuote(value) : value}`);

  return [
    '#!/bin/sh',
    ...unsetLines,
    ...exportLines,
    'export LANG=C.UTF-8',
    'mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR" 2>/dev/null || true',
    'if command -v xsetroot >/dev/null 2>&1; then',
    '  xsetroot -solid "#1e293b" >/dev/null 2>&1 || true',
    'fi',
    'run_session() {',
    '  if command -v dbus-run-session >/dev/null 2>&1; then',
    '    exec dbus-run-session -- "$@"',
    '  elif command -v dbus-launch >/dev/null 2>&1; then',
    '    exec dbus-launch --exit-with-session "$@"',
    '  else',
    '    exec "$@"',
    '  fi',
    '}',
    'if command -v startxfce4 >/dev/null 2>&1; then',
    '  run_session startxfce4',
    'elif command -v openbox-session >/dev/null 2>&1; then',
    '  run_session openbox-session',
    'fi',
    'exit 1',
    '',
  ].join('\n');
}

export class DesktopService {
  private readonly rawPlatform: NodeJS.Platform;
  private readonly whichCommand: (cmd: string) => Promise<boolean> | boolean;
  private readonly checkPasswordlessSudoFn: () => Promise<boolean> | boolean;
  private readonly detectPrimaryXorgDisplayFn: () => Promise<PrimaryXorgDisplay | null> | PrimaryXorgDisplay | null;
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
  private readonly verifyManagedPid: (pid: number) => boolean;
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
    this.detectPrimaryXorgDisplayFn =
      deps.detectPrimaryXorgDisplay ?? (() => defaultDetectPrimaryXorgDisplay(this.rawPlatform));
    this.probeTcpPort = deps.probeTcpPort ?? defaultProbeTcpPort;
    this.spawnProcess = deps.spawnProcess ?? ((cmd, args, opts) => child_process.spawn(cmd, args, opts ?? {}));
    this.runSetupCommandFn =
      deps.runSetupCommand ?? ((cmd, onLine) => defaultRunSetupCommand(this.spawnProcess, cmd, onLine));
    this.customKillProcess = deps.killProcess;
    this.verifyManagedPid = deps.verifyManagedPid ?? defaultVerifyManagedPid;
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

  private isExternalDesktopMode(): boolean {
    return this.rawPlatform === 'linux' && process.env.PI_BOT_DESKTOP_EXTERNAL?.trim() === '1';
  }

  private desktopDir(): string {
    return path.join(this.dataDir, 'desktop');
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

  private ensureManagedVncAuth(): { password: string; passwdFile: string } {
    const dir = this.desktopDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore chmod errors on filesystems without POSIX permissions
    }

    const keyFile = this.vncKeyPath();
    const passwdFile = this.vncPasswdPath();
    let password = process.env.PI_BOT_DESKTOP_PASSWORD?.trim().slice(0, 8) || '';

    if (!password) {
      try {
        if (fs.existsSync(keyFile)) {
          const existing = fs.readFileSync(keyFile, 'utf8').trim();
          if (existing.length >= 6 && existing.length <= 8 && /^[\x21-\x7e]+$/.test(existing)) {
            password = existing;
          }
        }
      } catch {
        // generate new password below
      }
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
    const envPw = process.env.PI_BOT_DESKTOP_PASSWORD?.trim();
    if (envPw) return envPw;
    if (this.platformKind() === 'linux' && !this.isExternalDesktopMode()) {
      try {
        const keyFile = this.vncKeyPath();
        if (fs.existsSync(keyFile)) {
          const pw = fs.readFileSync(keyFile, 'utf8').trim();
          if (pw) return pw;
        }
      } catch {
        // ignore
      }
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
          : '未检测到本地 VNC 服务，请在「系统设置 → 通用 → 共享 → 屏幕共享」中开启，并在「电脑设置…」中勾选「VNC 显示器可以使用密码控制屏幕」（通过 PI_BOT_DESKTOP_PASSWORD 配置密码）',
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
    if (this.isExternalDesktopMode()) {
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
          ? `外部 VNC 桌面运行中 (${host}:${port})`
          : `未检测到本地 VNC 服务 (${host}:${port})，请在主桌面会话中开启本地 VNC/屏幕共享（可通过 PI_BOT_DESKTOP_PORT / PI_BOT_DESKTOP_PASSWORD 配置端口与密码）`,
      };
    }

    const port = this.configuredPort ?? parsePositivePort(process.env.PI_BOT_DESKTOP_PORT, 5999);

    const [primaryXorg, hasXvnc, hasXfce, hasOpenbox, hasDbus, hasX11vnc, passwordlessSudo, running] =
      await Promise.all([
        Promise.resolve(this.detectPrimaryXorgDisplayFn()),
        Promise.resolve(this.whichCommand('Xvnc')),
        Promise.resolve(this.whichCommand('startxfce4')),
        Promise.resolve(this.whichCommand('openbox-session')),
        Promise.resolve(this.whichCommand('dbus-launch')),
        Promise.resolve(this.whichCommand('x11vnc')),
        Promise.resolve(this.checkPasswordlessSudoFn()),
        this.probeTcpPort(host, port),
      ]);

    const pid = this.reconcileTrackedPid(running);

    if (primaryXorg && hasX11vnc) {
      const display = this.configuredDisplay ?? primaryXorg.display;
      return {
        platform,
        supported: true,
        installed: true,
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
        dependencies: [
          {
            name: 'x11vnc (主桌面共享)',
            installed: true,
            command: 'x11vnc',
            packageHint: 'x11vnc',
          },
        ],
        setup,
        message: running
          ? `主桌面共享运行中 (${host}:${port}, DISPLAY=${display})`
          : `已检测到本机主桌面 (DISPLAY=${display})，点击打开时将自动共享当前桌面`,
      };
    }

    const display = this.configuredDisplay ?? (process.env.PI_BOT_DESKTOP_DISPLAY || ':99');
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

    const { passwdFile } = this.ensureManagedVncAuth();
    const [primaryXorg, hasX11vnc] = await Promise.all([
      Promise.resolve(this.detectPrimaryXorgDisplayFn()),
      Promise.resolve(this.whichCommand('x11vnc')),
    ]);
    const usePrimaryX11vnc = Boolean(primaryXorg && hasX11vnc);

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
      exitedEarly = true;
      exitError = err instanceof Error ? err.message : String(err);
      if (this.xvncChild === vncChild) {
        this.xvncChild = undefined;
        this.trackedPid = undefined;
        this.removePidFile();
      }
    });

    vncChild.on('exit', (code: number | null, signal: string | null) => {
      exitedEarly = true;
      const detail = stderrSnippet.trim().replace(/\s+/g, ' ');
      exitError = `${serverCommand} 提前退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${detail ? `: ${detail}` : ''}`;
      if (this.xvncChild === vncChild) {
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

    if (vncChild.stderr) {
      try {
        vncChild.stderr.removeAllListeners();
        (vncChild.stderr as { destroy?: () => void }).destroy?.();
      } catch {
        // ignore
      }
    }

    if (!ready) {
      await this.stop();
      const failedStatus = await this.status();
      const detail = stderrSnippet.trim().replace(/\s+/g, ' ');
      return {
        ok: false,
        status: {
          ...failedStatus,
          message:
            exitError ||
            `${serverCommand} 启动超时（端口 ${current.port} 未就绪）${detail ? `: ${detail}` : ''}`,
        },
      };
    }

    if (xstartupFile) {
      const xstartupChild = this.spawnProcess(xstartupFile, [], {
        env: isolatedChildEnv,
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
  ): void {
    if (pid !== undefined && (pid <= 1 || pid === process.pid)) {
      return;
    }

    if (this.customKillProcess && pid !== undefined && pid > 1) {
      try {
        this.customKillProcess(pid, 'SIGTERM');
      } catch {
        // ignore ESRCH
      }
      return;
    }

    if (killProcessGroup && pid !== undefined && pid > 1) {
      try {
        process.kill(-pid, 'SIGTERM');
        return;
      } catch {
        // fall through to single-process termination if process group does not exist
      }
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
    if (this.isExternalDesktopMode() && !this.xvncChild && !this.xstartupChild) {
      const status = await this.status();
      return { ok: true, status };
    }

    const xstartupChild = this.xstartupChild;
    const xstartupPid = xstartupChild?.pid;
    if (xstartupChild || xstartupPid) {
      this.terminateTrackedChild(xstartupChild, xstartupPid, true);
    }

    let pid: number | undefined;
    let hadManagedProcess = false;
    if (this.xvncChild) {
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
