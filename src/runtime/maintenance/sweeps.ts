import { TRASH_RETENTION_DAYS, expiredTrashEntries, pruneTrash } from '../../domain/trash.js';
import type { TrashEntry } from '../../domain/trash.js';
import { KERNEL_PLUGINS_TRASH_RETENTION_DAYS, pruneKernelPluginsTrash } from '../../kernel/host/plugin-trash.js';
import { log } from './constants.js';

/**
 * 回收站的过期清理：**先库行、后目录**（R-17 段 2 / D204）。
 *
 * 库行那一步失败 / 有条目被 `blocked`（还有轮次在跑）时**这一轮一个目录都不删**，`pruneTrash` 的
 * `filter` 把那些条目留在原处当重试令牌。成功路径与失败路径都用它：一条目录都不允许在没有库行结论的
 * 情况下消失。
 */
export async function sweepExpiredTrash(
  dataDir: string,
  now: number,
  botRetention?: (entries: readonly TrashEntry[]) => Promise<unknown> | unknown,
): Promise<string[]> {
  const expired = expiredTrashEntries({
    dataDir,
    now: () => now,
    retentionDays: TRASH_RETENTION_DAYS,
  });
  const blocked = new Set<string>();
  if (expired.length > 0 && botRetention) {
    try {
      const outcome = (await botRetention(expired)) as
        | { ok?: boolean; purged?: number; blocked?: string[]; failures?: string[] }
        | undefined;
      for (const dirname of outcome?.blocked ?? []) blocked.add(dirname);
      if (outcome?.ok === false || blocked.size > 0) {
        log.warn(
          `回收站：${expired.length} 个过期条目里有 ${blocked.size} 个库行没处理完，` +
            `这一轮先不删它们的目录（下次再试）：${(outcome?.failures ?? []).join('；').slice(0, 300)}`,
        );
      }
    } catch (error) {
      log.warn('回收站：过期条目的库行清理失败，这一轮一个目录都不删，下次再试', error);
      return [];
    }
  }
  return pruneTrash({
    dataDir,
    now: () => now,
    retentionDays: TRASH_RETENTION_DAYS,
    filter: (entry) => !blocked.has(entry.dirname),
  }).removed;
}

export function sweepKernelPluginsTrashNow(dataDir: string, now: number): string[] {
  try {
    return pruneKernelPluginsTrash({
      dataDir,
      now: () => now,
      retentionDays: KERNEL_PLUGINS_TRASH_RETENTION_DAYS,
    }).removed;
  } catch (error) {
    log.warn('内核插件回收目录清理失败，这一轮跳过，下次再试', error);
    return [];
  }
}
