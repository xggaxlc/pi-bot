// 备份管理路由：列出每日 / 升级 / 导入前备份与磁盘剩余空间，按「类型 + 时间戳」删除一整份。
// 鉴权与写请求闸门沿用 `server.ts` 的全局 `authGuard` / `writeGuard`（与其它 `/api/*` 一致）。
// 安全口径：只按服务端枚举到的集合匹配，不接受任何路径参数；不跟随符号链接；响应不含绝对路径。
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { PATHS } from '../config.js';
import { readBackupRetentionCounts } from '../domain/settings.js';
import { createLogger } from '../log.js';
import {
  BackupDeleteError,
  buildBackupListPayload,
  deleteBackupSet,
  isUpgradeInProgress,
  scanBackups,
} from '../runtime/backup-inventory.js';
import { readDiskFreeBytes } from '../runtime/backup-space.js';
import type { StatfsFn } from '../runtime/backup-space.js';
import { parseJsonBody } from './http.js';

const log = createLogger('backups-route');

export interface BackupsRouteOptions {
  /** 默认 `PATHS.data`。 */
  dataDir?: string;
  /** 测试注入的 statfs；默认 `fs.statfsSync`。 */
  statfs?: StatfsFn;
  /** 正在执行备份（每日备份或导入前备份）；默认由 server.ts 传入。 */
  isBackupRunning?: () => boolean;
  /** 正在执行升级；默认读 `<dataDir>/upgrade-status.json`。 */
  isUpgradeRunning?: () => boolean;
}

export function registerBackups(app: Hono, options: BackupsRouteOptions = {}): void {
  const dataDirOf = () => options.dataDir ?? PATHS.data;
  const backupRunning = () => options.isBackupRunning?.() ?? false;
  const upgradeRunning = () => options.isUpgradeRunning?.() ?? isUpgradeInProgress(dataDirOf());

  app.get('/api/system/backups', (c) => {
    const dataDir = dataDirOf();
    try {
      const scan = scanBackups(dataDir);
      const probed = readDiskFreeBytes(path.join(dataDir, 'backups'), options.statfs);
      if (probed.warning) log.warn(probed.warning);
      const counts = readBackupRetentionCounts(dataDir);
      return c.json(
        buildBackupListPayload(scan, {
          diskFreeBytes: probed.freeBytes ?? null,
          busy: backupRunning() || upgradeRunning(),
          retention: { dailyKeep: counts.dailyKeep, upgradeKeep: counts.upgradeKeep },
        }),
      );
    } catch (error) {
      log.error('列出备份失败', error);
      return c.json({ error: '读取备份列表失败，请稍后重试', code: 'backup_list_failed' }, 500);
    }
  });

  const handleDelete = async (c: Context) => {
    const body = (await parseJsonBody<Record<string, unknown>>(c, {})) as Record<string, unknown>;
    const record = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    for (const key of ['path', 'dir', 'file', 'dirPath', 'filePath', 'name']) {
      if (record[key] !== undefined) {
        return c.json({ error: '不接受文件路径参数，只能按 type 和 timestamp 删除备份', code: 'backup_path_not_allowed' }, 400);
      }
    }

    // 类型与时间戳先做严格校验（路径穿越、斜杠、未知类型一律 400）。
    try {
      if (backupRunning()) {
        return c.json({ error: '正在执行备份，请等备份完成后再删除', code: 'backup_in_progress' }, 409);
      }
      if (upgradeRunning()) {
        return c.json({ error: '正在执行升级，请等升级完成后再删除备份', code: 'upgrade_in_progress' }, 409);
      }
      const removed = deleteBackupSet({
        dataDir: dataDirOf(),
        type: record.type,
        timestamp: record.timestamp,
      });
      return c.json({
        ok: true,
        type: removed.type,
        timestamp: removed.timestamp,
        removedBytes: removed.removedBytes,
        removedFiles: removed.removedFiles,
      });
    } catch (error) {
      if (error instanceof BackupDeleteError) {
        return c.json({ error: error.message, code: error.code }, error.status);
      }
      log.error('删除备份失败', error);
      return c.json({ error: '删除备份失败，请查看服务端日志', code: 'backup_delete_failed' }, 500);
    }
  };

  app.delete('/api/system/backups', handleDelete);
  app.post('/api/system/backups/delete', handleDelete);
}
