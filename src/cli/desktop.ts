import child_process from 'node:child_process';
import { DesktopService } from '../runtime/desktop-service.js';

export interface DesktopCliDeps {
  service?: DesktopService;
  runInteractiveCommand?: (command: string) => Promise<number> | number;
}

export function printDesktopHelp(): void {
  console.log(`
pi-bot desktop - 内置远程桌面环境管理

用法:
  pi-bot desktop [subcommand]

子命令:
  status        查看桌面环境与运行状态 (默认)
  setup         安装 Linux 轻量桌面依赖 (Xvnc + XFCE + dbus-x11 + 中文字体)
  start         启动托管远程桌面 (Linux Xvnc)
  stop          停止由 pi-bot 启动的托管远程桌面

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
      console.log(`模式:     ${status.managed ? '托管虚拟桌面 (Xvnc)' : status.supported ? '本机屏幕共享' : '不可用'}`);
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

    default: {
      console.error(`未知子命令: ${subcommand}。使用 pi-bot desktop --help 查看帮助。`);
      process.exitCode = 1;
    }
  }
}
