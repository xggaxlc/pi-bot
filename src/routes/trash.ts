// 回收站路由（G-5 / D152）：列出被删除的 Bot，把一个搬回 `bots/<id>`。
// 约定同 `routes/bots.ts`：这里只做参数校验与状态码，搬目录的逻辑在 `domain/trash.ts`。
import type { Hono } from 'hono';
import { obj, opt, unknown } from '@earendil-works/pi-schema';
import {
  TrashEntryNotFoundError,
  TrashPurgingError,
  TrashRestoreConflictError,
  TRASH_RETENTION_DAYS,
  listTrash,
  restoreFromTrash,
} from '../domain/trash.js';
import {
  UPLOADS_TRASH_RETENTION_DAYS,
  UploadsTrashEntryNotFoundError,
  UploadsTrashFragmentError,
  UploadsTrashRestoreConflictError,
  listTrashedUploads,
  restoreTrashedUpload,
} from '../domain/uploads-trash.js';
import { createLogger } from '../log.js';
import type { DomainStore } from '../domain/store.js';
import type { GlobalChange } from '../domain/types.js';
import { invalidateUploadsIndex, isStoredUploadPresent } from '../media/uploads-gc.js';
import { parseJsonBody } from './http.js';

export interface TrashRouteDeps {
  readonly store: Pick<DomainStore, 'getBot' | 'invalidateBotsListing' | 'invalidateBotCache'>;
  markGlobal(what: GlobalChange): void;
}

const log = createLogger('trash-route');

const restoreUploadSchema = obj(
  {
    bucket: opt(unknown()),
    botId: opt(unknown()),
    storedName: opt(unknown()),
  },
  { open: true },
);

export function registerTrash(app: Hono, platform: TrashRouteDeps): void {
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
   * 上传文件的回收站（P-e 后半，D180）：列出 `trash/uploads/` 里的文件，能一个个移回。
   *
   * 与 Bot 回收站保持同一形：只给 id / 名字 / 大小 / 时间，**不给绝对路径**。`bucket` 是「进回收站的时间」
   * 目录名，恢复时原样传回来（前端不拼路径）。`origin` / `restorable` 说出这个条目是什么、能不能恢复：
   * 未完成投递的残片不能（#490）。
   */
  app.get('/api/trash/uploads', (c) => {
    const entries = listTrashedUploads().map((entry) => ({
      bucket: entry.bucket,
      botId: entry.botId,
      storedName: entry.storedName,
      bytes: entry.bytes,
      trashedAt: entry.trashedAt,
      /**
       * `published` = 正式附件；`staging` = 未完成投递的残片（`uploads/.staging/` 里的半成品，#490）。
       * 前端不用自己猜：名字不可信（用户自己的 `<32 hex>.part` 是普通附件）。
       */
      origin: entry.origin,
      /** 能不能恢复；残片永远是 `false`，前端据此禁用按钮而不是等 409。 */
      restorable: entry.origin === 'published',
      /** 目标已经有一份同名文件：真则不能恢复，前端据此禁用按钮而不是等 409。 */
      taken: entry.origin === 'published' && isStoredUploadPresent(entry.botId, entry.storedName),
    }));
    return c.json({ entries, retentionDays: UPLOADS_TRASH_RETENTION_DAYS });
  });

  /**
   * 把一个上传文件从回收站移回 `bots/<botId>/uploads/`（物理删之前都能这么做）。
   * 目标已有同名文件 → 409（绝不覆盖）；投递残片 → 409 并拒绝恢复（#490：它从没被发布过，搬回去就是凭空造附件）；
   * 参数不合法或文件已不在 → 404；搬失败 → 500 且两边都不动。
   */
  app.post('/api/trash/uploads/restore', async (c) => {
    const body = await parseJsonBody(c, restoreUploadSchema, { fallback: {} });
    const bucket = typeof body.bucket === 'string' ? body.bucket : '';
    const botId = typeof body.botId === 'string' ? body.botId : '';
    const storedName = typeof body.storedName === 'string' ? body.storedName : '';
    if (!bucket || !botId || !storedName) {
      return c.json({ error: 'bucket / botId / storedName 都必须给' }, 400);
    }
    if (!platform.store.getBot(botId)) return c.json({ error: `Bot 不存在：${botId}` }, 404);
    try {
      const restored = restoreTrashedUpload({ bucket, botId, storedName });
      // 附件是否还在的那个索引缓存要立刻失效，否则历史消息里的附件要等 30 秒才重新出现。
      invalidateUploadsIndex(botId);
      return c.json({ ok: true, botId: restored.botId, storedName: restored.storedName });
    } catch (error) {
      if (error instanceof UploadsTrashEntryNotFoundError) return c.json({ error: error.message }, 404);
      if (error instanceof UploadsTrashFragmentError) {
        // 残片不是「冲突一下就能重试」的状态：给出稳定的 code，前端 / CLI 不用去 match 中文。
        return c.json({ error: error.message, code: 'uploads.trash.fragment' }, 409);
      }
      if (error instanceof UploadsTrashRestoreConflictError) return c.json({ error: error.message }, 409);
      log.error(`恢复附件失败 (${bucket}/${botId}/${storedName})`, error);
      return c.json({ error: '恢复失败，回收站里的文件没有改动' }, 500);
    }
  });

  /**
   * 恢复：把 `trash/<dirname>` 搬回 `bots/<botId>`。
   * 目标已存在 → 409（绝不覆盖）；`dirname` 不合法或不存在 → 404；搬失败 → 500 且两个目录都不动。
   */
  app.post('/api/trash/:dirname/restore', (c) => {
    const dirname = c.req.param('dirname');
    try {
      const entry = restoreFromTrash(dirname);
      // 搬回来的是磁盘上的 Bot：立即失效目录与配置缓存（粗粒度 mtime 文件系统上同秒内 rename 不一定推进 stamp），再广播给窗口。
      platform.store.invalidateBotsListing();
      platform.store.invalidateBotCache(entry.botId);
      platform.markGlobal('bots');
      return c.json({ ok: true, botId: entry.botId });
    } catch (error) {
      if (error instanceof TrashEntryNotFoundError) return c.json({ error: error.message }, 404);
      if (error instanceof TrashPurgingError) return c.json({ error: error.message }, 409);
      if (error instanceof TrashRestoreConflictError) return c.json({ error: error.message }, 409);
      log.error(`恢复 Bot 目录失败 (${dirname})`, error);
      return c.json({ error: '恢复失败，回收站里的目录没有改动' }, 500);
    }
  });

}
