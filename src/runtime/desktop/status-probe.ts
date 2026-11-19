import type {
  DesktopDependencyItem,
  DesktopPlatformKind,
  DesktopSetupProgress,
  DesktopStatus,
} from '../../contracts/desktop.js';
import { parsePositivePort, type PrimaryXorgDisplay } from './env.js';
import { DESKTOP_APT_COMMAND, DESKTOP_INSTALL_COMMAND } from './setup-runner.js';

export interface DesktopStatusProbeContext {
  rawPlatform: NodeJS.Platform;
  platform: DesktopPlatformKind;
  isExternalDesktopMode: boolean;
  configuredHost: string | undefined;
  configuredPort: number | undefined;
  configuredDisplay: string | undefined;
  configuredResolution: string | undefined;
  setup: DesktopSetupProgress;
  whichCommand: (cmd: string) => Promise<boolean> | boolean;
  checkPasswordlessSudo: () => Promise<boolean> | boolean;
  detectPrimaryXorgDisplay: () => Promise<PrimaryXorgDisplay | null> | PrimaryXorgDisplay | null;
  probeTcpPort: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
  reconcileTrackedPid: (running: boolean) => number | undefined;
}

export async function probeDesktopStatus(ctx: DesktopStatusProbeContext): Promise<DesktopStatus> {
  const { platform, setup } = ctx;
  const host = ctx.configuredHost ?? '127.0.0.1';
  const resolution = ctx.configuredResolution ?? (process.env.PI_BOT_DESKTOP_RESOLUTION || '1280x800');

  if (platform === 'darwin') {
    const port = ctx.configuredPort ?? parsePositivePort(process.env.PI_BOT_DESKTOP_PORT, 5900);
    const running = await ctx.probeTcpPort(host, port);
    return {
      platform,
      mode: 'darwin',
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
    const port = ctx.configuredPort ?? parsePositivePort(process.env.PI_BOT_DESKTOP_PORT, 5999);
    return {
      platform,
      mode: 'unsupported',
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
      message: `当前平台 (${ctx.rawPlatform}) 暂不支持内置远程桌面`,
    };
  }

  // Linux
  if (ctx.isExternalDesktopMode) {
    const port = ctx.configuredPort ?? parsePositivePort(process.env.PI_BOT_DESKTOP_PORT, 5900);
    const running = await ctx.probeTcpPort(host, port);
    return {
      platform,
      mode: 'external',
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

  const port = ctx.configuredPort ?? parsePositivePort(process.env.PI_BOT_DESKTOP_PORT, 5999);

  const [primaryXorg, hasXvnc, hasXfce, hasOpenbox, hasDbus, hasX11vnc, passwordlessSudo, running] =
    await Promise.all([
      Promise.resolve(ctx.detectPrimaryXorgDisplay()),
      Promise.resolve(ctx.whichCommand('Xvnc')),
      Promise.resolve(ctx.whichCommand('startxfce4')),
      Promise.resolve(ctx.whichCommand('openbox-session')),
      Promise.resolve(ctx.whichCommand('dbus-launch')),
      Promise.resolve(ctx.whichCommand('x11vnc')),
      Promise.resolve(ctx.checkPasswordlessSudo()),
      ctx.probeTcpPort(host, port),
    ]);

  const pid = ctx.reconcileTrackedPid(running);

  if (primaryXorg && hasX11vnc) {
    const display = ctx.configuredDisplay ?? primaryXorg.display;
    return {
      platform,
      mode: 'primary-x11vnc',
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

  const display = ctx.configuredDisplay ?? (process.env.PI_BOT_DESKTOP_DISPLAY || ':99');
  const sessionInstalled = hasXfce || hasOpenbox;
  const dependencies: DesktopDependencyItem[] = [
    ...(primaryXorg && !hasX11vnc
      ? [
          {
            name: 'x11vnc (主桌面共享)',
            installed: false,
            command: 'x11vnc',
            packageHint: 'x11vnc',
          },
        ]
      : []),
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
  if (primaryXorg && !hasX11vnc) {
    if (!installed) {
      message = passwordlessSudo
        ? `检测到本机主桌面 (DISPLAY=${primaryXorg.display})，但缺少 x11vnc（可运行 pi-bot desktop primary 安装），且轻量虚拟桌面依赖尚未安装（可一键自动安装或运行 pi-bot desktop setup）`
        : `检测到本机主桌面 (DISPLAY=${primaryXorg.display})，但缺少 x11vnc（可运行 pi-bot desktop primary 安装），且轻量虚拟桌面依赖尚未安装（请在终端运行 pi-bot desktop setup）`;
    } else if (running) {
      message = `轻量桌面运行中 (${host}:${port}, DISPLAY=${display})；已检测到主桌面 (${primaryXorg.display}) 但未安装 x11vnc`;
    } else {
      message = `已检测到本机主桌面 (DISPLAY=${primaryXorg.display})，但未安装 x11vnc（运行 pi-bot desktop primary 可直连主桌面）；当前将使用虚拟桌面`;
    }
  } else if (!installed) {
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
    mode: 'virtual-xvnc',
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
