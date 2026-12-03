// Windows 守护分支的沙箱冒烟：第二实例（独立端口 + `scratch/` 下的独立数据目录）跑一遍
// `startDaemon` → `restartDaemon` → `stopDaemon`，每次都按「四联」判绿灯：
//   ① 新 PID 存在  ② 运行时锁里的 PID 与它一致  ③ 目标端口 /health 的 uptime 归零（是刚起的进程）
//   ④ 别的实例（生产）的 PID/uptime 不变（没被误杀、没被误重启）
//
//   npx tsx scripts/daemon-win32-smoke.ts
//   E2E_PORT=3402 E2E_DATA=scratch/qa/daemon-smoke/data E2E_PROD_PORT=3210 npx tsx scripts/daemon-win32-smoke.ts
//
// 为什么要有它：`pi-bot start|restart`（CLI，`argv[1]` 是 `bin/pi-bot.mjs`）只能覆盖「认不出入口 → 仓库自带 tsx」那条回退路径；
// 这里把 `self.argv` 换成「当前实例就是 tsx src/server.ts」，走的是「按当前实例的 tsx 运行时重启」那条推断，
// 其余（execPath / execArgv / env / cwd）全是真的。两条路径都验过，win32 分支才算验过。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { restartDaemon, startDaemon, stopDaemon } from '../src/cli/daemon.js';
import { checkHttpHealth, getRuntimeLock } from '../src/cli/status.js';

const repoRoot = path.resolve(import.meta.dirname, '..');
const port = Number(process.env.E2E_PORT ?? 3401);
const dataDir = path.resolve(process.env.E2E_DATA ?? path.join(repoRoot, 'scratch/qa/daemon-smoke/data'));
// 生产的端口：显式值或 config.ts 的默认 3210 / 常见的 3400，都不许拿来当沙箱。
const FORBIDDEN_PORTS = new Set([3210, 3400]);
const prodPort = Number(process.env.E2E_PROD_PORT ?? 3210);

// 这个脚本会 taskkill：数据目录必须在仓库 scratch/ 下，端口不许是生产端口。
const scratchRoot = path.join(repoRoot, 'scratch') + path.sep;
if (!dataDir.startsWith(scratchRoot)) {
  throw new Error(`拒绝在 ${dataDir} 上跑：数据目录必须在 ${scratchRoot} 下`);
}
if (FORBIDDEN_PORTS.has(port)) {
  throw new Error(`拒绝使用 ${port} 端口：那是生产实例的默认/常见端口`);
}
fs.mkdirSync(dataDir, { recursive: true });

if (process.platform !== 'win32') {
  console.warn(`⚠️ 当前平台 ${process.platform}：stop 需要 taskkill，预计会失败；本脚本只在 Windows 上有意义。`);
}

const config = { dataDir, port, repoRoot, healthTimeoutMs: 150_000, healthIntervalMs: 500 };
const runtime = {
  self: {
    execPath: process.execPath,
    argv: [process.execPath, path.join(repoRoot, 'src', 'server.ts')],
    execArgv: process.execArgv,
    env: process.env,
    cwd: repoRoot,
  },
};

const report: Record<string, unknown> = { platform: process.platform, node: process.version, port, dataDir, prodPort };
const failures: string[] = [];
const fail = (message: string): void => {
  failures.push(message);
};

/** 生产实例在场时的 pid/uptime：用来证明我们没碰它（pid 要不变，uptime 只许增长）。 */
async function snapshotProd(): Promise<{ ok: boolean; pid?: number; uptime?: number }> {
  const health = await checkHttpHealth(prodPort, 2_000);
  if (!health.ok) return { ok: false };
  // /api/system/version 比 /health 多一个 pid（本实例未设访问密码时可直接读）；读不到就只比 uptime。
  try {
    const res = await fetch(`http://127.0.0.1:${prodPort}/api/system/version`, { signal: AbortSignal.timeout(2_000) });
    if (res.ok) {
      const body = (await res.json()) as { pid?: number; uptime?: number };
      return {
        ok: true,
        ...(typeof body.pid === 'number' ? { pid: body.pid } : {}),
        ...(typeof body.uptime === 'number' ? { uptime: body.uptime } : health.uptime === undefined ? {} : { uptime: health.uptime }),
      };
    }
  } catch {
    // 版本接口不可用不影响结论：uptime 已经够判断「有没有被重启」。
  }
  return { ok: true, ...(health.uptime === undefined ? {} : { uptime: health.uptime }) };
}

const prodBefore = await snapshotProd();
report.prodBefore = prodBefore;

/** 四联里的 ①②③：新 PID、锁 PID、目标端口的 uptime 归零。 */
async function assertFreshInstance(label: string, message: string, previousPid?: number): Promise<number | undefined> {
  const lock = getRuntimeLock(dataDir);
  if (!lock.running || !lock.pid) {
    fail(`${label}: ①运行时锁没有指向活着的实例（${lock.message}）`);
    return undefined;
  }
  const pid = lock.pid;
  if (previousPid !== undefined && pid === previousPid) {
    fail(`${label}: ②新 PID (${pid}) 与旧实例相同，可能没真的重启`);
  }
  if (!message.includes(`运行时锁 PID: ${pid}`)) {
    fail(`${label}: ②结论里的 PID 与锁不一致（锁 ${pid}）: ${message}`);
  }
  const health = await checkHttpHealth(port, 2_000);
  if (!health.ok) {
    fail(`${label}: ③端口 ${port} 的 /health 未通过: ${health.error}`);
    return pid;
  }
  if (typeof health.uptime !== 'number' || health.uptime > 120) {
    fail(`${label}: ③/health uptime 是 ${health.uptime}s，看起来不是刚起的实例`);
  }
  report[`${label}Health`] = { uptime: health.uptime, version: health.version };
  return pid;
}

/** Runs one step, records it, and hands back its message so the ①②③ checks can read the reported pids. */
const step = async (name: string, run: () => Promise<{ ok: boolean; message: string }>): Promise<string> => {
  const startedAt = Date.now();
  const result = await run();
  report[name] = result;
  report[`${name}Ms`] = Date.now() - startedAt;
  if (!result.ok) fail(`${name}: ${result.message}`);
  return result.message;
};

const startMessage = await step('start', () => startDaemon(config, runtime));
const firstPid = await assertFreshInstance('start', startMessage);

const restartMessage = await step('restart', () => restartDaemon(config, 20_000, runtime));
const secondPid = await assertFreshInstance('restart', restartMessage, firstPid);

await step('stop', () => stopDaemon({ dataDir }, 20_000, runtime));
{
  const lock = getRuntimeLock(dataDir);
  if (lock.running) fail(`stop: 运行时锁仍指向活着的进程 (PID: ${lock.pid})`);
  const health = await checkHttpHealth(port, 2_000);
  if (health.ok) fail(`stop: 端口 ${port} 仍有响应，服务没停下来`);
  report.pidAfterStop = secondPid;
}

// ④ 生产实例没被碰过：仍然健康，且 uptime 没有归零（归零就说明它被重启了）。
const prodAfter = await snapshotProd();
report.prodAfter = prodAfter;
if (prodBefore.ok) {
  if (!prodAfter.ok) {
    fail(`④生产实例 (端口 ${prodPort}) 在验证期间停止响应了`);
  } else {
    if (prodBefore.pid !== undefined && prodAfter.pid !== undefined && prodBefore.pid !== prodAfter.pid) {
      fail(`④生产实例 PID 从 ${prodBefore.pid} 变成 ${prodAfter.pid}：它被重启了`);
    }
    if ((prodAfter.uptime ?? 0) < (prodBefore.uptime ?? 0)) {
      fail(`④生产实例 uptime 从 ${prodBefore.uptime}s 变成 ${prodAfter.uptime}s：它被重启了`);
    }
  }
} else {
  report.prodNote = `端口 ${prodPort} 上没有实例，④ 跳过`;
}

// 收尾：脚本中途失败时只杀这批数据目录的锁主人，别的进程一概不碰。
const leftover = getRuntimeLock(dataDir);
if (leftover.running && leftover.pid) {
  spawnSync('taskkill', ['/T', '/F', '/PID', String(leftover.pid)], { encoding: 'utf8' });
  report.leftoverKilled = leftover.pid;
}

console.log(JSON.stringify(report, null, 2));
if (failures.length > 0) {
  console.error(`\n❌ 失败 ${failures.length} 项:\n${failures.join('\n')}`);
  process.exitCode = 1;
} else {
  console.log('\n✅ start / restart / stop 三步全部通过（四联：新 PID / 锁 PID / uptime 归零 / 生产实例未变）');
}
