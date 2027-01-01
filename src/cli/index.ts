import os from 'node:os';
import path from 'node:path';
import { runDoctor } from './doctor.js';
import { checkHttpHealth, formatUptime, getRuntimeLock } from './status.js';
import { restartDaemon, startDaemon, stopDaemon } from './daemon.js';
import { locateLogFile, tailLogs } from './logs.js';
import {
  checkUpdate,
  formatLocalLogTimestamp,
  isValidUpgradeLogName,
  parseProbeTimeoutMs,
  runUpgrade,
  validateUpdateRef,
  validateUpgradeTarget,
} from './update.js';
import { MISSING_CHANGELOG_MESSAGE } from '../ops/changelog-notes.js';
import { runBotCli } from './bot.js';

export const CLI_VERSION = '0.1.1';

export function printHelp(): void {
  console.log(`
pi-bot CLI - 生产运维与多平台守护管理工具 (v${CLI_VERSION})

用法:
  pi-bot <command> [options]

命令:
  status               查看当前服务运行状态、进程锁与健康检查结果
  doctor               自检 Node 引擎版本、sharp 库、数据目录权限与核心数据库
  logs [options]       查看运行日志
                       选项:
                         -f, --follow     实时跟踪新增日志
                         -n <number>      显示末尾行数 (默认: 50)
                         --work <id>      只看该任务 / 会话的日志（匹配日志行里的
                                          taskId / conversationId 键值，不匹配消息正文）
  start                通过平台守护启动服务 (macOS launchctl / Linux systemd / Windows 后台进程)
  stop                 停止服务并等待运行时锁优雅释放
  restart              优雅重启服务
  update [options]     检查是否有新的稳定发版（默认对照最新 vMAJOR.MINOR.PATCH tag）
                       选项:
                         --check          仅检查是否有新版本（与无子命令相同）
                         --target latest|master|vX.Y.Z
                                          检查目标（默认 latest＝最新稳定发版 tag）
                         --remote <name> --branch <name>  显式跟踪分支（高级路径，upgrade 同样适用）
  upgrade [options]    执行原生全自动平滑升级流水线（默认快进到最新稳定发版 tag）
                       选项:
                         --detach                   脱钩在后台执行升级（不阻塞当前进程）
                         --probe-timeout <seconds>  重启后 /health 探活超时秒数（默认: 300）
                         --target latest|master|vX.Y.Z
                                          升级目标（默认 latest；master 为未发布分支，高级路径）
                         --yes, -y                  保留兼容，无实际作用
                         --remote <name> --branch <name>  显式跟踪分支（高级路径，update 同样适用）
                       环境变量 PI_BOT_UPGRADE_PROBE_TIMEOUT 同义（秒或 ms），优先级：
                         --probe-timeout > PI_BOT_UPGRADE_PROBE_TIMEOUT > 300s；
                         环境变量非法时只告警并回退 300s，不会中止升级
  bot <subcommand>     智能体管理 (list, create)

全局选项:
  -h, --help           显示此帮助信息
  -v, --version        查看 CLI 版本
`);
}

export async function main(
  args: string[],
  deps: { runUpgrade?: typeof runUpgrade } = {},
): Promise<void> {
  const execUpgrade = deps.runUpgrade ?? runUpgrade;
  const cmd = args[0] || 'status';

  if (cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return;
  }

  if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
    console.log(`pi-bot v${CLI_VERSION}`);
    return;
  }

  const dataDir = process.env.PI_BOT_DATA ?? path.join(os.homedir(), '.pi-bot');
  const port = Number(process.env.PI_BOT_PORT ?? 3210);
  const updateTarget: { remote?: string; branch?: string; target?: string } = {};
  let probeTimeoutMs: number | undefined;
  if (cmd === 'update' || cmd === 'upgrade') {
    for (const key of ['remote', 'branch'] as const) {
      const index = args.indexOf(`--${key}`);
      if (index < 0) continue;
      const value = args[index + 1];
      if (!value || value.startsWith('-')) throw new Error(`--${key} requires a value`);
      // 非法 ref 名（`..`、`//`、`@{`、结尾 `/`、`.lock` 等）在这里就拒掉：
      // 否则它会一路走到 git fetch，只换来一句难懂的 `invalid refspec`。
      const invalid = validateUpdateRef(key, value);
      if (invalid) throw new Error(invalid);
      updateTarget[key] = value;
    }
    const targetIndex = args.indexOf('--target');
    if (targetIndex >= 0) {
      const value = args[targetIndex + 1];
      if (!value || value.startsWith('-')) throw new Error('--target requires a value');
      const invalid = validateUpgradeTarget(value);
      if (invalid) throw new Error(invalid);
      updateTarget.target = value;
    }
  }
  // --yes / -y 保留为空操作，兼容旧脚本与旧脱钩参数，不再是必需项。
  if (cmd === 'upgrade') {
    for (let i = 1; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === '--probe-timeout') {
        const value = args[i + 1];
        // 缺值只有两种：什么都没了，或下一个又是选项。负值（`-1`）交给 parseProbeTimeoutMs 报越界——
        // 把一个数值越界的错报成「requires a value」只会让人去查参数个数。
        if (value === undefined || value === '' || value.startsWith('--')) {
          throw new Error('--probe-timeout requires a value');
        }
        probeTimeoutMs = parseProbeTimeoutMs(value);
        i += 1;
      } else if (arg.startsWith('--probe-timeout=')) {
        const value = arg.slice('--probe-timeout='.length);
        if (!value) throw new Error('--probe-timeout requires a value');
        probeTimeoutMs = parseProbeTimeoutMs(value);
      }
    }
  }

  switch (cmd) {
    case 'status': {
      console.log('--- pi-bot 运行状态 ---');
      const lock = getRuntimeLock(dataDir);
      if (lock.running) {
        console.log(`[运行时锁] 🟢 运行中 (PID: ${lock.pid})`);
      } else if (lock.exists) {
        console.log(`[运行时锁] 🟡 异常锁文件 (${lock.message})`);
      } else {
        console.log(`[运行时锁] ⚪ 未运行 (未找到 .runtime.lock)`);
      }

      console.log(`[数据目录] ${path.resolve(dataDir)}`);

      const health = await checkHttpHealth(port, 1500);
      if (health.ok) {
        const uptimeStr = health.uptime !== undefined ? formatUptime(health.uptime) : '未知';
        console.log(`[HTTP探活] 🟢 正常运行 (端口: ${port}, 运行时间: ${uptimeStr}, 版本: v${health.version || 'unknown'})`);
      } else {
        console.log(`[HTTP探活] 🔴 未响应 (端口: ${port}, 原因: ${health.error || '连接拒绝'})`);
      }
      break;
    }

    case 'doctor': {
      console.log('--- pi-bot 系统自检 (Doctor) ---\n');
      const result = await runDoctor({ dataDir, port });

      // Node version
      if (result.node.ok) {
        console.log(`✅ [Node.js] ${result.node.message}`);
      } else {
        console.error(`❌ [Node.js] ${result.node.message}`);
      }

      // sharp native
      if (result.sharp.ok) {
        console.log(`✅ [Sharp]   ${result.sharp.message}`);
      } else {
        console.error(`❌ [Sharp]   ${result.sharp.message}`);
      }

      // Data directory & databases
      if (result.dataDir.ok) {
        console.log(`✅ [数据目录] ${result.dataDir.message}`);
        for (const [db, info] of Object.entries(result.dataDir.databases)) {
          if (info.exists) {
            const kb = info.sizeBytes !== undefined ? `${(info.sizeBytes / 1024).toFixed(1)} KB` : '已存在';
            console.log(`   - ${db}: 正常 (${kb})`);
          } else {
            console.log(`   - ${db}: 尚未创建 (将在初次运行建立)`);
          }
        }
      } else {
        console.error(`❌ [数据目录] ${result.dataDir.message}`);
      }

      // Port
      if (result.port.ok) {
        console.log(`ℹ️  [网络端口] ${result.port.message}`);
      } else {
        console.error(`❌ [网络端口] ${result.port.message}`);
      }

      console.log('');
      if (result.allOk) {
        console.log('🎉 恭喜！当前环境全部自检项通过，可稳定运行 pi-bot。');
      } else {
        console.warn('⚠️  发现部分配置或环境项存在隐患，请根据上述提示处理。');
      }
      break;
    }

    case 'logs': {
      let lines = 50;
      let follow = false;
      let work: string | undefined;

      for (let i = 1; i < args.length; i++) {
        if (args[i] === '-f' || args[i] === '--follow') {
          follow = true;
        } else if (args[i] === '-n' && args[i + 1]) {
          const n = parseInt(args[i + 1], 10);
          if (!Number.isNaN(n)) lines = n;
          i++;
        } else if (args[i] === '--work' && args[i + 1]) {
          work = args[i + 1];
          i++;
        }
      }

      const logPath = locateLogFile();
      const scopeText = work ? `，只看 --work ${work}` : '';
      console.log(`--- pi-bot 日志追踪 [${logPath ?? '未指定'}]${scopeText} ---`);
      await tailLogs({ lines, follow, work });
      if (follow) {
        // Keep process alive for tail
        await new Promise(() => {});
      }
      break;
    }

    case 'start': {
      console.log('正在启动 pi-bot 服务...');
      const res = await startDaemon();
      if (res.ok) {
        console.log(`✅ ${res.message}`);
      } else {
        console.error(`❌ ${res.message}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'stop': {
      console.log('正在优雅停止 pi-bot 服务 (等待运行时锁释放)...');
      const res = await stopDaemon();
      if (res.ok) {
        console.log(`✅ ${res.message}`);
      } else {
        console.error(`❌ ${res.message}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'restart': {
      console.log('正在重启 pi-bot 服务...');
      const res = await restartDaemon();
      if (res.ok) {
        console.log(`✅ ${res.message}`);
      } else {
        console.error(`❌ ${res.message}`);
        process.exitCode = 1;
      }
      break;
    }

    case 'update': {
      console.log('--- pi-bot 检查更新 ---');
      const update = await checkUpdate(updateTarget);
      console.log(`当前版本: v${update.currentVersion} (${update.currentCommit})`);
      if (update.error) {
        console.warn(`⚠️  ${update.error}`);
        break;
      }
      const targetLabel = update.targetRef ?? `v${update.latestVersion}`;
      console.log(`目标: ${targetLabel}（${update.channel === 'branch' ? '分支通道' : '稳定发版'}，${update.latestCommit}）`);
      if (update.hasUpdate) {
        console.log(`\n🎉 发现新版本 v${update.latestVersion}（落后 ${update.commitsBehind} 个提交）`);
        printChangelog(update.changelogText, update.changelog);
        console.log('\n运行 "pi-bot upgrade" 或在 Web 端【关于】面板升级。');
      } else if (update.notice) {
        // notice 由 checkUpdate 按通道生成：稳定通道说「已是最新发版」，分支通道说「已是最新 origin/master」。
        console.log(`🟢 ${update.notice}`);
        if (update.unpublishedMaster?.available) {
          console.log(
            `   另有 ${update.unpublishedMaster.commitsBehind} 个未发布的 master 提交（版本号可能仍是 v${update.unpublishedMaster.version}）。` +
              '如需跟踪，使用 --target master（高级路径）。',
          );
        }
      } else if (update.channel === 'branch') {
        console.log(`🟢 当前已是最新 ${update.targetRef ?? 'origin/master'}，无需更新。`);
      } else {
        console.log(`🟢 当前已是最新发版 v${update.latestVersion}，无需更新。`);
      }
      break;
    }

    case 'upgrade': {
      const isDetach = args.includes('--detach');
      const isForeground = args.includes('--foreground');
      const timeoutOpt = probeTimeoutMs !== undefined ? { probeTimeoutMs } : {};

      if (isDetach && !isForeground) {
        console.log('--- pi-bot 脱钩平滑升级 ---');
        const res = await execUpgrade({ detach: true, ...updateTarget, ...timeoutOpt });
        if (res.inFlight?.error) {
          console.warn(`⚠️  在途检查未能读取 runtime.db（${res.inFlight.error}），已按无在途工作继续并依赖备份兜底`);
        }
        if (res.ok) {
          console.log(`✅ ${res.message}`);
        } else {
          console.error(`❌ ${res.message}`);
          process.exitCode = 1;
        }
        break;
      }

      // 脱钩子进程的 stdout/stderr 直接重定向到同一个 upgrade-*.log：跳过 CLI 的无时间戳进度/横幅/收尾输出，
      // 避免与 tracker 写入的时间戳行重复；前台终端执行时保持原样。
      const isDetachedLogMode = isForeground && isValidUpgradeLogName(process.env.PI_BOT_UPGRADE_LOG_FILE);
      if (!isDetachedLogMode) {
        console.log('--- pi-bot 原生全自动平滑升级 ---');
      }
      const res = await execUpgrade({
        detach: false,
        ...updateTarget,
        ...timeoutOpt,
        ...(isDetachedLogMode
          ? {
              onWarning: (msg) => {
                console.warn(`[${formatLocalLogTimestamp(Date.now())}] WARN ${msg}`);
              },
            }
          : {
              onChangelog: (body) => printChangelog(body),
              onProgress: (step, total, msg) => {
                console.log(`[${step}/${total}] ${msg}`);
              },
            }),
      });
      if (!isDetachedLogMode && res.inFlight?.error) {
        console.warn(`⚠️  在途检查未能读取 runtime.db（${res.inFlight.error}），已按无在途工作继续并依赖备份兜底`);
      }

      if (res.ok) {
        if (!isDetachedLogMode) {
          console.log(`\n🎉 ${res.message}`);
          if (res.version) {
            console.log(`当前运行版本: v${res.version}`);
          }
        }
      } else {
        if (!isDetachedLogMode) {
          console.error(`\n❌ 升级失败: ${res.message}`);
        }
        process.exitCode = 1;
      }
      break;
    }

    case 'bot': {
      await runBotCli(args.slice(1));
      break;
    }

    default:
      console.error(`未知命令: "${cmd}"。输入 "pi-bot --help" 查看支持的命令。`);
      process.exitCode = 1;
  }
}

function printChangelog(text?: string, fallback: string[] = []): void {
  const body = (text && text.trim()) || fallback.join('\n').trim();
  console.log('');
  console.log(body || MISSING_CHANGELOG_MESSAGE);
  console.log('');
}
