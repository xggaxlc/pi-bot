import child_process from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export interface PrimaryXorgDisplay {
  display: string;
  authFile?: string;
}

export interface DetectPrimaryXorgOptions {
  env?: NodeJS.ProcessEnv;
  uid?: number;
  homedir?: string;
  runUserDir?: string;
  x11SocketDir?: string;
  ignoreTestEnv?: boolean;
  probeUnixSocket?: (sockPath: string, timeoutMs?: number) => Promise<boolean>;
}

export interface NormalizedVncPassword {
  password?: string;
  warning?: string;
}

/**
 * Normalize `PI_BOT_DESKTOP_PASSWORD` consistently across `ensureManagedVncAuth()` and `getRfbPassword()`:
 * trim surrounding whitespace, validate printable ASCII, and truncate to VNC DES's 8-character limit.
 */
export function normalizeVncPassword(raw: string | undefined): NormalizedVncPassword {
  if (raw === undefined) return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (!/^[\x20-\x7e]+$/.test(trimmed)) {
    return {
      warning: 'PI_BOT_DESKTOP_PASSWORD 包含非 ASCII 可打印字符，已忽略并回退到自动生成密码',
    };
  }
  if (trimmed.length > 8) {
    return {
      password: trimmed.slice(0, 8),
      warning: 'PI_BOT_DESKTOP_PASSWORD 超过 8 位，VNC DES 鉴权仅使用前 8 个字符',
    };
  }
  return { password: trimmed };
}

export function parsePositivePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : fallback;
}

export function defaultWhichCommand(cmd: string): boolean {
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

export function defaultCheckPasswordlessSudo(platform: NodeJS.Platform): Promise<boolean> {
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

export function defaultProbeTcpPort(host: string, port: number, timeoutMs = 500): Promise<boolean> {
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

export function defaultProbeUnixSocket(sockPath: string, timeoutMs = 200): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };

    const socket = net.createConnection({ path: sockPath });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export function defaultVerifyManagedPid(pid: number): boolean {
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

function hasWaylandDisplaySocket(runUserDir: string): boolean {
  try {
    const entries = fs.readdirSync(runUserDir);
    for (const entry of entries) {
      if (!entry.startsWith('wayland-') || entry.endsWith('.lock')) continue;
      try {
        const stat = fs.statSync(path.join(runUserDir, entry));
        if (stat.isSocket() || stat.isFile()) return true;
      } catch {
        // ignore vanished entry
      }
    }
  } catch {
    // runUserDir absent or inaccessible
  }
  return false;
}

/**
 * Detect the logged-in user's active Linux Xorg display (`:0` / `:1` / `:2`) so
 * `x11vnc` can mirror the real primary desktop instead of spinning up `:99`.
 * Under Wayland (`wayland-*`), returns null unless forced because capturing Xwayland
 * yields a black screen. Verifies each X11 Unix socket is connectable so stale
 * dead sockets (e.g. leftover `:0`) are skipped.
 */
export async function defaultDetectPrimaryXorgDisplay(
  rawPlatform: NodeJS.Platform,
  options: DetectPrimaryXorgOptions = {},
): Promise<PrimaryXorgDisplay | null> {
  if (rawPlatform !== 'linux') return null;
  const env = options.env ?? process.env;
  if (!options.ignoreTestEnv && env.PI_BOT_TEST === '1') return null;
  if (env.PI_BOT_DESKTOP_MODE?.trim() === 'virtual') return null;

  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  if (uid < 0) return null;

  const runUserDir = options.runUserDir ?? `/run/user/${uid}`;
  if (env.PI_BOT_DESKTOP_FORCE_X11VNC !== '1' && hasWaylandDisplaySocket(runUserDir)) {
    return null;
  }

  const x11Dir = options.x11SocketDir ?? '/tmp/.X11-unix';
  const homedir = options.homedir ?? os.homedir();
  const probeSocket = options.probeUnixSocket ?? defaultProbeUnixSocket;

  for (const num of [0, 1, 2]) {
    const sockPath = path.join(x11Dir, `X${num}`);
    try {
      const stat = fs.statSync(sockPath);
      if (options.uid === undefined && stat.uid !== uid) continue;
      if (!options.probeUnixSocket && !stat.isSocket()) continue;

      const connectable = await probeSocket(sockPath);
      if (!connectable) continue;

      const candidates = [
        env.XAUTHORITY?.trim(),
        path.join(runUserDir, 'gdm', 'Xauthority'),
        path.join(homedir, '.Xauthority'),
      ].filter((p): p is string => Boolean(p));

      let authFile: string | undefined;
      for (const candidate of candidates) {
        try {
          fs.accessSync(candidate, fs.constants.R_OK);
          const authStat = fs.statSync(candidate);
          if (authStat.isFile() && authStat.size > 0) {
            authFile = candidate;
            break;
          }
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
