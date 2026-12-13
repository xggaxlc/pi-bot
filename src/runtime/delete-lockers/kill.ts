/**
 * 结束占用进程（规格 §2.3 / §3.3）。
 *
 * 三条硬规则都在这里，路由与界面都不许各写一份：
 *
 * 1. **只结束「新扫描里出现且 `canKill`」的 pid** —— 客户端那份列表只用来挑候选，永远不是授权。
 * 2. **self / pid ≤ 4 / 自身祖先链永不结束**：杀了它们等于把 pi-bot 自己打断，用户看到的会是「删除之后
 *    什么都连不上了」而不是「进程结束失败」。
 * 3. 命令参数走数组（`taskkill /PID <pid> /T /F`），不拼 shell；一次最多 20 个。
 */
import { spawn } from 'node:child_process';
import { createLogger } from '../../log.js';
import { scanBotDirLockers, type ScanDeps } from './scan.js';
import type { BotDirLocker, KillLockerFailure, KillLockersResult } from './types.js';

const log = createLogger('bot-dir-lockers');

export const MAX_KILL_PIDS = 20;
/** 结束之后等进程消失：4s、50ms 轮询（规格 §2.3）。 */
export const KILL_WAIT_TIMEOUT_MS = 4_000;
export const KILL_POLL_INTERVAL_MS = 50;
/** 单次 `taskkill` 自己的超时（规格 §3.3：3s）。 */
export const TASKKILL_TIMEOUT_MS = 3_000;
/** 一次 kill 请求的整体预算（规格 §3.3：整体最多 10s）：用完就收手，剩下的逐项报超时。 */
export const KILL_TOTAL_TIMEOUT_MS = 10_000;

export interface KillDeps extends ScanDeps {
  killProcessTree: (pid: number) => Promise<boolean>;
  isAlive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
}

export type ParsedKillPids = { ok: true; pids: number[] } | { ok: false; message: string };

/**
 * `POST /dir-lockers/kill` 的 body 校验：1–20 个正整数，去重保序。
 *
 * 刻意不宽松：`"1234"`、`1.5`、`0`、空数组一律拒 —— 这些只可能是拼错的请求，而这里动的是别人的进程。
 */
export function parseKillPids(raw: unknown): ParsedKillPids {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, message: 'pids 必须是非空数组' };
  }
  const pids: number[] = [];
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item <= 0) {
      return { ok: false, message: 'pids 里只能放正整数 pid' };
    }
    if (!pids.includes(item)) pids.push(item);
  }
  if (pids.length > MAX_KILL_PIDS) {
    return { ok: false, message: `一次最多结束 ${MAX_KILL_PIDS} 个进程` };
  }
  return { ok: true, pids };
}

/** `kill(pid, 0)`：活着或没权限（EPERM）都算「还在」。 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * `taskkill /PID <pid> /T /F`：`/T` 连子进程树一起，`/F` 强制。
 *
 * 为什么不是 `child.kill()`：Windows 上 `TerminateProcess` 只结束直接子进程，而 ACP 的真实 CLI 通常是
 * `npx` 包装器 fork 出来的孙进程 —— 孙进程还活着，目录就还锁着（规格 §3.2）。
 */
export function taskkillProcessTree(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        shell: false,
      });
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // 已经退出
      }
      done(false);
    }, TASKKILL_TIMEOUT_MS);
    timer.unref?.();
    child.once('error', () => done(false));
    child.once('exit', (code) => done(code === 0));
  });
}

async function waitForProcessExit(pid: number, deps: KillDeps, overallDeadline: number): Promise<boolean> {
  const deadline = Math.min(overallDeadline, deps.now() + KILL_WAIT_TIMEOUT_MS);
  for (;;) {
    if (!deps.isAlive(pid)) return true;
    if (deps.now() >= deadline) return false;
    await deps.sleep(KILL_POLL_INTERVAL_MS);
  }
}

/**
 * 客户端传来的 pid 集合 → 允许结束的那些。
 *
 * 返回的 `rejected` 是逐项的（规格 §2.3：「每个 pid …否则进 `failed`」），调用方原样回给前端，界面就能
 * 逐行显示「这个为什么没结束」。
 */
export function validateKillTargets(
  pids: number[],
  lockers: BotDirLocker[],
  selfPid: number,
): { accepted: BotDirLocker[]; rejected: KillLockerFailure[] } {
  const accepted: BotDirLocker[] = [];
  const rejected: KillLockerFailure[] = [];
  for (const pid of pids) {
    const locker = lockers.find((candidate) => candidate.pid === pid);
    if (!locker) {
      rejected.push({ pid, message: '不在当前的占用列表里，可能已经退出' });
      continue;
    }
    if (pid === selfPid || locker.kind === 'self') {
      rejected.push({ pid, message: '这是 pi-bot 自己或它的祖先进程，结束它会中断服务' });
      continue;
    }
    if (pid <= 4) {
      rejected.push({ pid, message: '系统进程不能结束' });
      continue;
    }
    if (!locker.canKill) {
      rejected.push({ pid, message: '这个进程不能结束' });
      continue;
    }
    accepted.push(locker);
  }
  return { accepted, rejected };
}

/**
 * 结束 `pids` 里允许结束的那些，返回逐项结果。
 *
 * **重新扫描**在前：客户端那份列表可能已经过时（用户点确定时那个编辑器其实已经关了），也可能是伪造的。
 * 扫描本身失败（`supported:false`）时不会放行任何 pid —— 没有新证据就没有授权。
 */
export async function killBotDirLockers(
  dir: string,
  pids: number[],
  deps: KillDeps,
): Promise<KillLockersResult> {
  const scan = await scanBotDirLockers(dir, deps);
  // 枚举整个失败（非 Windows / PowerShell 挂了）且一个占用者都列不出来：没有新证据就没有授权，逐个回人话。
  // 枚举只失败一半（系统层查不了、平台会话还在）时仍然放行平台会话那些 pid。
  const enumerationFailed = !scan.supported && scan.lockers.length === 0;
  const { accepted, rejected } = enumerationFailed
    ? {
        accepted: [] as BotDirLocker[],
        rejected: pids.map((pid) => ({ pid, message: '没能列出现在占用进程（枚举失败），不敢结束任何进程' })),
      }
    : validateKillTargets(pids, scan.lockers, deps.selfPid);
  const failures = new Map<number, string>();
  for (const failure of rejected) failures.set(failure.pid, failure.message);

  const killed: number[] = [];
  const overallDeadline = deps.now() + KILL_TOTAL_TIMEOUT_MS;
  for (const locker of accepted) {
    // 一次请求最多 10s：杀掉几个进程就够验证了，剩下的让用户再点一次 —— 比让请求挂上百秒好。
    if (deps.now() >= overallDeadline) {
      failures.set(locker.pid, '整体结束超时，请重试');
      continue;
    }
    let signalled = false;
    try {
      signalled = await deps.killProcessTree(locker.pid);
    } catch (error) {
      log.warn(`结束进程 ${locker.pid} 失败：${error instanceof Error ? error.message : String(error)}`);
      failures.set(locker.pid, '结束进程失败');
      continue;
    }
    if (await waitForProcessExit(locker.pid, deps, overallDeadline)) {
      killed.push(locker.pid);
      continue;
    }
    failures.set(locker.pid, signalled ? '进程没有退出，可能仍在结束中' : '权限不足或进程受保护');
  }

  // 逐项结果按请求里的顺序：界面按 pid 逐行回填，顺序飘了就成了「这条失败标到了那一行」。
  const failed: KillLockerFailure[] = [];
  for (const pid of pids) {
    const message = failures.get(pid);
    if (message) failed.push({ pid, message });
  }
  return { ok: failed.length === 0, killed, failed };
}
