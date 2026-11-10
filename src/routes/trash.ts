// 回收站路由（G-5 / D152）：列出被删除的 Bot，把一个搬回 `bots/<id>`。
// 约定同 `routes/bots.ts`：这里只做参数校验与状态码，搬目录的逻辑在 `domain/trash.ts`。
import type { Hono } from 'hono';
import {
  TrashEntryNotFoundError,
  TrashRestoreConflictError,
  TRASH_RETENTION_DAYS,
  listTrash,
  restoreFromTrash,
} from '../domain/trash.js';
import type { Platform } from '../runtime/platform.js';

export function registerTrash(app: Hono, platform: Platform): void {
  /**
   * 设置「数据」页用：id + 删除时间，**不返回绝对路径**（与 `/api/system/backup` 同一条口径）。
   * `retentionDays` 一并给出，前端不用再猜保留期。
   */
  app.get('/api/trash', (c) => {
    const entries = listTrash().map((entry) => ({
      dirname: entry.dirname,
      botId: entry.botId,
      // `stamp` 是删除时间，原样给（`2026-11-12T03-00-00-000Z`），前端自己决定怎么显示。
      deletedAt: entry.deletedAt,
      /** 目录还在不在 `bots/<id>`：真则不能恢复，前端据此禁用按钮而不是等 409。 */
      idTaken: platform.store.getBot(entry.botId) !== undefined,
    }));
    return c.json({ entries, retentionDays: TRASH_RETENTION_DAYS });
  });

  /**
   * 恢复：把 `trash/<dirname>` 搬回 `bots/<botId>`。
   * 目标已存在 → 409（绝不覆盖）；`dirname` 不合法或不存在 → 404；搬失败 → 500 且两个目录都不动。
   */
  app.post('/api/trash/:dirname/restore', (c) => {
    const dirname = c.req.param('dirname');
    try {
      const entry = restoreFromTrash(dirname);
      // 搬回来的是磁盘上的 Bot；让所有窗口立刻看到它，而不是等下一次轮询（`markGlobal` 与 store 的写入口同一套事件）。
      platform.markGlobal('bots');
      return c.json({ ok: true, botId: entry.botId });
    } catch (error) {
      if (error instanceof TrashEntryNotFoundError) return c.json({ error: error.message }, 404);
      if (error instanceof TrashRestoreConflictError) return c.json({ error: error.message }, 409);
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: `恢复失败，回收站里的目录没有改动：${message}` }, 500);
    }
  });
}
