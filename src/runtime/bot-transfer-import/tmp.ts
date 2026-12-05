import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../config.js';
import { log } from './internal.js';

/** 单次上传的临时目录：`<data>/tmp/import/`。用完即删，过期也删。 */
export function transferTmpDir(): string {
  return path.join(PATHS.data, 'tmp', 'import');
}

/**
 * 启动时清空 `<data>/tmp/import/`（m7）。
 *
 * token 只活在进程内存里（`TransferSessions.pending`），重启后一个都不认了 —— 上一轮留下的包全是垃圾，
 * 而且它们里面是**解压前的会话明文**。`sweep()` 只在 preview / commit 入口跑，用户之后不再打开这个页签，
 * 文件就一直在那里；所以启动时无条件清一次。
 *
 * 返回删掉的条目数（测试与日志用）。
 */
export function sweepTransferTmpOnStartup(): number {
  const dir = transferTmpDir();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0; // 目录还没建：没有可清的
  }
  let removed = 0;
  for (const name of names) {
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      log.warn(`启动清理导入临时目录失败：${path.join(dir, name)}`, error);
    }
  }
  if (removed > 0) log.info(`启动清理：删掉 ${removed} 个过期的导入临时文件`);
  return removed;
}
