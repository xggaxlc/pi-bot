// 卡住的运行行（G-31）：`GET /api/system/stale-work`。
//
// 只在面板（设置 → 关于）和排查时读：返回的是一份完整清单（id + kind + 标题 + 年龄 + 判据 + 怎么清）。`/health`
// 里是同一份数据的裁剪版（快照、最多 5 条），两处都来自 `StaleWorkMonitor` / `WorkService.staleRunningWork()`，
// 不在这里重算判据。
import type { Context, Hono } from 'hono';
import type { StaleRunningReport } from '../runtime/stale-work.js';

export type StaleWorkProvider = () => Promise<StaleRunningReport> | StaleRunningReport;

/**
 * `GET /api/system/stale-work`
 *
 * 扫描失败不是「没有卡住的行」：返回 500 + `ok:false`，前端（`api()` 抛错）显示「查不到」而不是「一切正常」。
 * 200 只代表「这一轮真的查过了」。
 */
export function createStaleWorkHandler(provider: StaleWorkProvider) {
  return async (c: Context) => {
    try {
      const report = await provider();
      return c.json(report, report.ok ? 200 : 500);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json(
        { ok: false, checkedAt: null, minAgeMs: 0, total: 0, truncated: false, items: [], error: message },
        500,
      );
    }
  };
}

export function registerSystemStaleWork(app: Hono, options: { provider: StaleWorkProvider }): void {
  app.get('/api/system/stale-work', createStaleWorkHandler(options.provider));
}
