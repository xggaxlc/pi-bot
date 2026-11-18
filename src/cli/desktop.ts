import child_process from 'node:child_process';
import os from 'node:os';
import type { DesktopMode } from '../contracts/desktop.js';
import { DesktopService } from '../runtime/desktop/service.js';

export interface DesktopCliDeps {
  service?: DesktopService;
  runInteractiveCommand?: (command: string) => Promise<number> | number;
}

function resolveDesktopUsername(explicit?: string): string {
  const candidate = explicit ?? process.env.SUDO_USER;
  if (candidate) return candidate.trim();
  try {
    return os.userInfo().username.trim();
  } catch {
    return '';
  }
}

/**
 * Build a one-line Ubuntu command that installs `x11vnc` and configures GDM3
 * to run Xorg with automatic login so pi-bot can mirror the primary desktop.
 */
export function buildEnablePrimaryDesktopCommand(username?: string): string {
  const rawUser = resolveDesktopUsername(username);
  const safeUser = /^[a-z_][a-z0-9._-]*$/i.test(rawUser) && rawUser !== 'root' ? rawUser : '';
  const conf = '/etc/gdm3/custom.conf';
  const sedExprs = [
    's/^[#[:space:]]*WaylandEnable[[:space:]]*=.*/WaylandEnable=false/',
    ...(safeUser
      ? [
          's/^[#[:space:]]*AutomaticLoginEnable[[:space:]]*=.*/AutomaticLoginEnable=true/',
          `s/^[#[:space:]]*AutomaticLogin[[:space:]]*=.*/AutomaticLogin=${safeUser}/`,
        ]
      : []),
  ];
  const ensureChecks: Array<[string, string]> = [
    ['^WaylandEnable=false', 'WaylandEnable=false'],
    ...(safeUser
      ? ([
          ['^AutomaticLoginEnable=true', 'AutomaticLoginEnable=true'],
          [`^AutomaticLogin=${safeUser}`, `AutomaticLogin=${safeUser}`],
        ] as Array<[string, string]>)
      : []),
  ];
  const ensureParts = ensureChecks.map(
    ([pattern, line]) => `{ grep -q '${pattern}' ${conf} || sudo sed -i '/^\\[daemon\\]/a ${line}' ${conf}; }`,
  );

  return [
    'sudo apt-get update && sudo apt-get install -y x11vnc',
    `sudo sed -i.bak -E '${sedExprs.join('; ')}' ${conf}`,
    ...ensureParts,
  ].join(' && ');
}

export function formatDesktopModeLabel(mode: DesktopMode): string {
  switch (mode) {
    case 'primary-x11vnc':
      return '主桌面共享 (x11vnc)';
    case 'virtual-xvnc':
      return '托管虚拟桌面 (Xvnc)';
    case 'external':
      return '外部 VNC 桌面';
    case 'darwin':
      return 'macOS 屏幕共享';
    case 'unsupported':
      return '不可用';
  }
}

export function printDesktopHelp(): void {
  console.log(`
pi-bot desktop - 内置远程桌面环境管理

用法:
  pi-bot desktop [subcommand]

子命令:
  status        查看桌面环境与运行状态 (默认)
  setup         安装 Linux 轻量桌面依赖 (Xvnc + XFCE + dbus-x11 + x11vnc + 中文字体)
  primary       配置 Ubuntu 主桌面直连共享 (安装 x11vnc + 启用 Xorg 会话)
  start         启动托管远程桌面 (主桌面 x11vnc 或虚拟桌面 Xvnc)
  stop          停止由 pi-bot 启动的托管远程桌面
  restart       重启托管远程桌面 (主桌面 x11vnc 或虚拟桌面 Xvnc)

选项:
  -h, --help    显示帮助信息
`);
}

function defaultRunInteractiveCommand(command: string): Promise<number> {
  return new Promise((resolve) => {
    const child = child_process.spawn('sh', ['-c', command], { stdio: 'inherit' });
    child.on('error', () => resolve(1));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

export async function runDesktopCli(args: string[], deps: DesktopCliDeps = {}): Promise<void> {
  const subcommand = args[0] || 'status';

  if (subcommand === '-h' || subcommand === '--help' || subcommand === 'help') {
    printDesktopHelp();
    return;
  }

  const service = deps.service ?? new DesktopService();

  switch (subcommand) {
    case 'status': {
      const status = await service.status();
      console.log('--- pi-bot 远程桌面状态 ---');
      console.log(`平台:     ${status.platform} (${status.supported ? '支持' : '不支持'})`);
      console.log(`模式:     ${formatDesktopModeLabel(status.mode)}`);
      console.log(`安装状态: ${status.installed ? '✅ 已就绪' : '❌ 未安装'}`);
      console.log(
        `运行状态: ${
          status.running
            ? `🟢 运行中 (${status.host}:${status.port}${status.pid ? `, PID: ${status.pid}` : ''})`
            : `⚪ 未运行 (${status.host}:${status.port})`
        }`,
      );
      if (status.display) {
        console.log(`显示号:   ${status.display}`);
      }
      console.log(`分辨率:   ${status.resolution}`);
      if (status.platform === 'linux') {
        console.log(`免密sudo: ${status.passwordlessSudo ? '✅ 可用' : '❌ 不可用'}`);
      }
      if (status.dependencies.length > 0) {
        console.log('依赖检查:');
        for (const dep of status.dependencies) {
          console.log(`  - ${dep.installed ? '✅' : '❌'} ${dep.name} (${dep.command} / ${dep.packageHint})`);
        }
      }
      console.log(`状态说明: ${status.message}`);
      if (!status.installed && status.platform === 'linux') {
        console.log(`安装命令: ${status.aptCommand}`);
      }
      break;
    }

    case 'start': {
      const res = await service.start();
      if (res.ok) {
        const displayInfo = res.status.display ? `, DISPLAY=${res.status.display}` : '';
        console.log(`✅ 远程桌面已启动 (${res.status.host}:${res.status.port}${displayInfo})`);
      } else {
        console.error(`❌ ${res.status.message}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'stop': {
      const res = await service.stop();
      if (res.ok) {
        console.log('✅ 远程桌面已停止');
      } else {
        console.error(`❌ ${res.status.message}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'restart': {
      const res = await service.restart();
      if (res.ok) {
        const displayInfo = res.status.display ? `, DISPLAY=${res.status.display}` : '';
        console.log(`✅ 远程桌面已重启 (${res.status.host}:${res.status.port}${displayInfo})`);
      } else {
        console.error(`❌ ${res.status.message}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'setup': {
      const status = await service.status();
      if (status.platform !== 'linux') {
        if (!status.supported) {
          console.error(`❌ ${status.message}`);
          process.exitCode = 1;
        } else {
          console.log(`ℹ️  ${status.message}`);
        }
        break;
      }
      if (status.installed) {
        console.log('✅ 轻量桌面依赖已全部安装，无需重复安装。');
        break;
      }

      if (status.passwordlessSudo) {
        console.log('正在通过免密 sudo 安装轻量桌面依赖...');
        await service.runSetup();

        let printedCount = 0;
        const flushLogs = () => {
          const cur = service.getSetupProgress();
          while (printedCount < cur.logs.length) {
            console.log(cur.logs[printedCount]);
            printedCount += 1;
          }
          return cur;
        };

        let setupDone = false;
        const waitPromise = service.waitForSetup().finally(() => {
          setupDone = true;
        });

        while (!setupDone) {
          flushLogs();
          await Promise.race([waitPromise, new Promise((r) => setTimeout(r, 150))]);
        }

        const finalSetup = flushLogs();
        if (finalSetup.state === 'succeeded') {
          console.log('✅ 桌面环境安装完成！');
        } else {
          console.error(`❌ 桌面环境安装失败: ${finalSetup.error || '未知错误'}`);
          process.exitCode = 1;
        }
        break;
      }

      console.log('检测到需要 sudo 密码，请在终端交互确认安装...');
      console.log(`执行: ${status.aptCommand}`);
      const execInteractive = deps.runInteractiveCommand ?? defaultRunInteractiveCommand;
      const code = await execInteractive(status.aptCommand);
      if (code === 0) {
        console.log('✅ 桌面环境安装完成！');
      } else {
        console.error('❌ 安装未能完成。你也可以手动运行:');
        console.error(`   ${status.aptCommand}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'primary': {
      const status = await service.status();
      if (status.platform !== 'linux') {
        if (!status.supported) {
          console.error(`❌ ${status.message}`);
          process.exitCode = 1;
        } else {
          console.log(`ℹ️  ${status.message}`);
        }
        break;
      }

      const cmd = buildEnablePrimaryDesktopCommand();
      console.log('正在配置 Ubuntu 主桌面共享（安装 x11vnc 并启用 Xorg + 自动登录）...');
      console.log(`执行: ${cmd}`);
      const execInteractive = deps.runInteractiveCommand ?? defaultRunInteractiveCommand;
      const code = await execInteractive(cmd);
      if (code === 0) {
        console.log('✅ 已安装 x11vnc 并配置 Xorg 会话！');
        console.log('ℹ️  请执行 `sudo systemctl restart gdm3`（或重启电脑）使 Xorg 生效，之后在网页端打开桌面即可直连原桌面。');
      } else {
        console.error('❌ 主桌面共享配置未能完成。你也可以手动运行:');
        console.error(`   ${cmd}`);
        process.exitCode = 1;
      }
      break;
    }

    default: {
      console.error(`未知子命令: ${subcommand}。使用 pi-bot desktop --help 查看帮助。`);
      process.exitCode = 1;
    }
  }
}
