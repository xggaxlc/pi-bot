/**
 * 回滚前置闸门（G-30）。升级有 `checkInFlightWork()` 挡在途，手工回滚没有——退版本 + 重启时，旧版本会把在途
 * 分身判 `failed` + `orphaned(task_too_old)`，**父会话收不到任何通知**（C1-e 真进程演练；G-29）。所以回滚前必须
 * 用同一道判据确认「`runtime.db` 里没有非终态 harness 任务」。
 *
 * ```
 * npm run upgrade:rollback-check                       # 数据目录默认 PI_BOT_DATA，再默认 ~/.pi-bot
 * npm run upgrade:rollback-check -- --data <dir>       # 显式指定（多实例 / 演练副本）
 * ```
 *
 * **判据只有一份**：`checkInFlightWork()`（`src/cli/upgrade-guard.ts`，升级流水线的 preflight 用的就是它）。
 * 本脚本只加「回滚方向更严」的三处解释，不新写状态列表：
 *
 *   1. `runtime.db` 不存在 / 读不出来 → **退出 2（拒绝）**。升级那一步读失败会放行（D138：备份是剩下的保险），
 *      回滚没有备份兜底，读不到 ≠ 没有。踩过一次「数据目录给错 → 以为没在途 → 照回滚」就是不可逆的。
 *   2. 有在途 → 退出 1，逐条列出 id + kind + status + Bot + 标题，并给「怎么清」（取消 / 等结束）。
 *   3. 没有在途 → 退出 0，打印「可以回滚」和顺序提醒。
 *
 * 顺序很重要：**先停服务，再跑本命令，再回退 git**。停着不会有新任务进来；先查后停，两次之间新派的工作会把
 * 结论推翻。脚本检测到 `.runtime.lock` 里还是一个活进程时，会把这句话再说一遍（只是提醒，不拦——演练时也需要
 * 在服务开着的情况下先看一眼）。
 *
 * 进出码：`0` 可以回滚 / `1` 有在途工作 / `2` 无法确认（缺文件、读失败）。**不做**「跳过检查」的开关。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkInFlightWork, formatInFlightReport } from '../ops/upgrade-guard.js';
import type { InFlightReport, InFlightWorkItem } from '../ops/upgrade-guard.js';
import { getRuntimeLock } from './status.js';

/** 退出码。0 = 可以回滚；1 = 有在途工作；2 = 无法确认（缺文件 / 读失败）。 */
export const ROLLBACK_EXIT = { clear: 0, inFlight: 1, unknown: 2 } as const;

export type RollbackExitCode = (typeof ROLLBACK_EXIT)[keyof typeof ROLLBACK_EXIT];

export interface RollbackCheckResult {
  code: RollbackExitCode;
  /** 逐行输出，`main()` 原样打印。测试直接断言这些行，不用解析 stdout。 */
  lines: string[];
  /** 复用进来的在途报告（`unknown` 时是 `null`：判据没跑成）。 */
  report: InFlightReport | null;
}

/** 每类在途工作「怎么清」。与升级对话框同一句话，别写第二套口径。 */
const CLEAR_BY_KIND: Record<InFlightWorkItem['type'], string> = {
  task: '任务：在任务卡片上点「取消」',
  subagent: '分身：侧栏「分身」里取消',
  schedule: '定时任务：等这次执行跑完（或在定时任务里停掉下一次）',
  turn: '对话回合：等这一轮回答结束',
  runtime: '运行时任务：等它结束；不是本平台派出的任务不要手动清库',
};

export const USAGE = [
  'usage: npm run upgrade:rollback-check -- [--data <dir>]',
  '',
  '  --data <dir>   数据目录；默认 PI_BOT_DATA，再默认 ~/.pi-bot',
  '  -h, --help     显示这段说明',
  '',
  '退出码：0 可以回滚 / 1 有在途工作（先取消或等结束）/ 2 无法确认（缺 runtime.db 或读失败）。',
  '顺序：先停服务 → 跑本命令 → 回退代码 → 起旧版本。',
].join('\n');

interface ParsedArgs {
  dataDir?: string;
  help: boolean;
}

export function parseArgs(argv: readonly string[]): { ok: true; args: ParsedArgs } | { ok: false; error: string } {
  const args: ParsedArgs = { help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '-h' || arg === '--help') {
      args.help = true;
      continue;
    }
    if (arg === '--data' || arg === '--data-dir') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) return { ok: false, error: `${arg} 需要一个目录参数` };
      args.dataDir = value;
      index += 1;
      continue;
    }
    return { ok: false, error: `未知参数: ${arg}` };
  }
  return { ok: true, args };
}

/** `PI_BOT_DATA` → `~/.pi-bot`，与 CLI 其余命令同一条默认链。 */
export function resolveRollbackDataDir(explicit?: string): string {
  const fromEnv = process.env.PI_BOT_DATA && process.env.PI_BOT_DATA.trim() ? process.env.PI_BOT_DATA : undefined;
  return path.resolve(explicit ?? fromEnv ?? path.join(os.homedir(), '.pi-bot'));
}

/**
 * 跑一次闸门。纯读：只开 `runtime.db` 的只读连接（`checkInFlightWork()` 内部），不写任何文件。
 */
export function runRollbackCheck(options: { dataDir: string }): RollbackCheckResult {
  const dataDir = path.resolve(options.dataDir);
  const lines: string[] = [`数据目录: ${dataDir}`];
  const runtimeDb = path.join(dataDir, 'runtime.db');

  // 服务还开着：这次结论可能被两次检查之间新派的工作推翻。只提醒（演练也要能看到），不拦。
  const lock = getRuntimeLock(dataDir);
  if (lock.running) {
    lines.push(
      `⚠ 服务还在运行（PID ${lock.pid}）：检查通过之后仍可能有新工作进来。` +
        '稳妥顺序是先停服务，再跑一次本命令。',
    );
  }

  if (!fs.existsSync(runtimeDb)) {
    lines.push(
      '✗ 无法确认：没有找到 runtime.db。',
      '  目录给错了？服务从来没在这台机器上跑过？回滚闸门要的是「确认没有在途工作」，读不到 ≠ 没有。',
      '  先确认 --data / PI_BOT_DATA，再重跑。',
    );
    return { code: ROLLBACK_EXIT.unknown, lines, report: null };
  }

  const report = checkInFlightWork({ dataDir });
  if (report.error != null) {
    // 升级那一步读失败会放行（还有备份兜底）；回滚没有兜底，所以这里必须拒绝。
    lines.push(
      `✗ 无法确认：在途检查没能读取 runtime.db（${report.error}）。`,
      '  升级读失败会放行（D138：备份是剩下的保险）；回滚没有保险，所以这里拒绝。',
      '  先让数据库可读（文件权限 / 磁盘），再重跑。',
    );
    return { code: ROLLBACK_EXIT.unknown, lines, report };
  }

  if (!report.blocked) {
    lines.push(
      `✓ 可以回滚：${report.message}。`,
      '',
      '顺序：① 先停服务（不再接新活）→ ② 再跑一次本命令确认仍是通过 → ③ git 回退 → ④ 起旧版本。',
      '回滚后旧版本不认识新版本写下的数据结构，别在回滚期间重新开工再回滚第二次。',
    );
    return { code: ROLLBACK_EXIT.clear, lines, report };
  }

  lines.push('✗ 现在不能回滚：还有在途工作，旧版本会把它们判失败并丢掉结果（G-29 / G-30）。');
  lines.push(...formatInFlightReport(report));
  const kinds = [...new Set(report.items.map((item) => item.type))];
  lines.push('', '怎么清：');
  const allKinds: InFlightWorkItem['type'][] = ['task', 'subagent', 'schedule', 'turn', 'runtime'];
  for (const kind of allKinds) {
    if (!kinds.includes(kind)) continue;
    lines.push(`  - ${CLEAR_BY_KIND[kind]}`);
  }
  lines.push('', '清完重跑本命令；通过之后再回退代码。');
  return { code: ROLLBACK_EXIT.inFlight, lines, report };
}

/** 可直接 `await` 的入口：返回退出码，调用方决定 `process.exitCode`（测试不退出进程）。 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  io: { log: (line: string) => void; error: (line: string) => void } = { log: console.log, error: console.error },
): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed.ok === false) {
    io.error(parsed.error);
    io.error('');
    io.error(USAGE);
    return ROLLBACK_EXIT.unknown;
  }
  if (parsed.args.help) {
    io.log(USAGE);
    return ROLLBACK_EXIT.clear;
  }
  const result = runRollbackCheck({ dataDir: resolveRollbackDataDir(parsed.args.dataDir) });
  for (const line of result.lines) io.log(line);
  return result.code;
}
