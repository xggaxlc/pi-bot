import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../config.js';
import { fsStamp } from '../../util/files.js';
import { BotTransferError } from './errors.js';
import { log } from './internal.js';

/** 导入备份保留份数（m4）：整库副本，留最近 10 份够回滚几次，又不至于永久堆积。 */
export const IMPORT_BACKUP_KEEP = 10;

/**
 * 这一轮的备份目录：`<data>/backups/import-<ts>`。
 *
 * 同一毫秒内两次 commit 会撞名（`fsStamp` 到毫秒）：撞上了就加一个随机后缀顺延（n6）。
 * `VACUUM INTO` 的目标文件已存在会失败，所以不能指望目录能复用。
 */
export function allocateImportBackupDir(at: number): string {
  const root = path.join(PATHS.data, 'backups');
  const base = path.join(root, `import-${fsStamp(at)}`);
  if (!fs.existsSync(base)) return base;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = `${base}-${randomBytes(3).toString('hex')}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new BotTransferError('backup_failed', '导入前的备份失败，一只都没有建：备份目录连续撞名', 500);
}

/**
 * `backups/` 下本程序生成的导入备份目录名：`import-<fsStamp>` 加可选的撞名后缀（`-<6 hex>`）。
 *
 * 必须**锚定整名**（NI-3）：`startsWith('import-')` 会把用户手放的 `backups/import-2025-receipts/`
 * 当旧备份删掉。`fsStamp` 的形状是 `2026-12-01T08-00-00-123Z`（ISO 的 `:` / `.` 换成 `-`）。
 */
const IMPORT_BACKUP_NAME_RE = /^import-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(-[0-9a-f]{6})?$/;

/**
 * `backups/` 下本程序导入备份的保留策略：只留最新 {@link IMPORT_BACKUP_KEEP} 份。
 *
 * 只认 {@link IMPORT_BACKUP_NAME_RE} 的**目录**：用户手放在 `backups/` 里的东西（归档、笔记、旧库、
 * 自己叫 `import-*` 的目录）一个都不碰。排序用目录名（里面就是 `fsStamp` 的时间，字典序 = 时间序），
 * 撞名的随机后缀也排得对。
 * 返回删掉的目录名（测试与日志用）。
 */
export function pruneImportBackups(keep = IMPORT_BACKUP_KEEP): string[] {
  const root = path.join(PATHS.data, 'backups');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const ours = entries
    .filter((entry) => entry.isDirectory() && IMPORT_BACKUP_NAME_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)); // 新 → 旧
  const removed: string[] = [];
  for (const name of ours.slice(Math.max(0, keep))) {
    const abs = path.join(root, name);
    try {
      fs.rmSync(abs, { recursive: true, force: true });
      removed.push(name);
    } catch (error) {
      log.warn(`清理旧导入备份失败：${abs}`, error);
    }
  }
  if (removed.length > 0) log.info(`导入备份保留 ${keep} 份：删掉 ${removed.length} 份旧备份`);
  return removed;
}
