// 升级保险（P-h / G-3 / G-10a）：网页的升级入口与进度查询。
//
// 为什么把这两条从 `src/server.ts` 搬出来：`POST /api/system/upgrade` 的实现在 `runUpgrade()`（CLI 与网页
// 共用同一条路径），而「拒绝升级」「备份位置」「是否回滚」这些结果要能单独测——不需要起整个 Platform、
// 也不需要真的升级。这里只做路由注册：真正的准入与回滚在 `src/ops/upgrade/` + `src/ops/upgrade-guard.ts`。
import type { Context, Hono } from 'hono';
import { findRepoRoot, validateUpgradeTarget } from '../ops/update-git/index.js';
import { readUpgradeLogTail } from '../ops/upgrade/index.js';
import type { RunUpgradeOptions, UpgradeResult } from '../ops/upgrade/index.js';
// 默认走完整注入的 wired 包装器（注入磁盘空间门、备份标记、守护进程启停与探活），与 CLI 共用同一函数引用；
// 不能引用 src/ops/upgrade/run.ts 的裸流水线（ops 层缺必需回调会 fail-closed 拒绝执行）。
import { runWiredUpgrade } from '../ops/upgrade/wired.js';
import { readUpgradeReport } from '../ops/upgrade-guard.js';
import type { UpgradeReport } from '../ops/upgrade-guard.js';
import { PATHS } from '../config.js';

export type UpgradeRunner = (options: RunUpgradeOptions) => Promise<UpgradeResult>;

/** 网页升级默认入口：完整注入的 `runWiredUpgrade`（与 CLI `runUpgrade` 为同一引用，供测试核对默认绑定）。 */
export const defaultUpgradeRunner: UpgradeRunner = runWiredUpgrade;

export interface SystemUpgradeOptions {
  /** 真正跑流水线的函数；测试注入假实现，默认就是 CLI 用的那个 `runUpgrade()`。 */
  run?: UpgradeRunner;
  /** 数据目录（`upgrade-status.json` 的位置）；默认本进程的 `PATHS.data`。 */
  dataDir?: string;
  /** 仓库目录（`scratch/upgrade-*.log` 的位置）；默认 `findRepoRoot()`。 */
  repoDir?: string;
}

/**
 * `POST /api/system/upgrade`
 *
 * 拒绝升级不是服务器错误：HTTP 仍然 200，前端看 `ok === false` + `inFlight` 渲染清单。用 4xx 会把
 * 「有在途工作」和「接口坏了」混成同一类，前端没法区分该提示用户取消工作还是提示修服务。
 */
export async function parseUpgradeRequestTarget(
  c: Context,
): Promise<{ target?: string } | { error: string }> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return { error: '升级请求正文不是合法 JSON' };
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: '升级请求正文必须是对象' };
  }
  const target = (body as { target?: unknown }).target;
  if (target === undefined || target === null || target === '') return {};
  if (typeof target !== 'string') {
    return { error: '升级目标不合法：target 必须是字符串' };
  }
  const invalid = validateUpgradeTarget(target);
  if (invalid) return { error: invalid };
  return { target };
}

export function createUpgradeHandler(run: UpgradeRunner = defaultUpgradeRunner) {
  return async (c: Context) => {
    const parsed = await parseUpgradeRequestTarget(c);
    if ('error' in parsed) {
      return c.json({ ok: false, message: parsed.error, finished: true, steps: [], startedAt: Date.now() }, 400);
    }
    return c.json(await run({ detach: true, ...(parsed.target ? { target: parsed.target } : {}) }));
  };
}

/**
 * `GET /api/system/upgrade-status`
 *
 * 网页升级是 `detach: true`：请求立刻返回，真正的流水线在子进程里跑（备份、依赖、重启、探活、回滚）。
 * 对话框靠这个接口轮询子进程写下的 `upgrade-status.json`，没有它就只能靠假的时间轴猜进度。
 */
export function createUpgradeStatusHandler(dataDir: string = PATHS.data) {
  return (c: Context) => {
    const report: UpgradeReport | null = readUpgradeReport(dataDir);
    return c.json({ report });
  };
}

/**
 * `GET /api/system/upgrade-log`
 *
 * 返回最近一次升级日志尾部（最多 64KB）。文件名只取自 `upgrade-status.json` 并严格校验
 * `upgrade-*.log` 格式，不接受客户端传路径，响应不含服务器绝对路径前缀。
 */
export function createUpgradeLogHandler(
  dataDir: string = PATHS.data,
  repoDir: string = findRepoRoot(),
) {
  return (c: Context) => c.json(readUpgradeLogTail(repoDir, dataDir));
}

export function registerSystemUpgrade(app: Hono, options: SystemUpgradeOptions = {}): void {
  app.post('/api/system/upgrade', createUpgradeHandler(options.run));
  app.get('/api/system/upgrade-status', createUpgradeStatusHandler(options.dataDir));
  app.get('/api/system/upgrade-log', createUpgradeLogHandler(options.dataDir, options.repoDir));
}
