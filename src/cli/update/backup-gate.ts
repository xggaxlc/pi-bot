import { readBackupRetentionCounts } from '../../domain/settings.js';
import { formatUpgradeCopyFailure } from '../../ops/upgrade/options.js';
import type { UpgradeBackupGateInput, UpgradeBackupGateResult } from '../../ops/upgrade/options.js';
import { formatSpaceBytes, prepareUpgradeBackupSpace } from '../../runtime/backup-space.js';
import type { UpgradeSpaceDecision } from '../../runtime/backup-space.js';

export { formatUpgradeCopyFailure };
export type { UpgradeBackupGateInput, UpgradeBackupGateResult };

/**
 * Pre-copy gate for upgrade step 2 (before `copyDatabasesForUpgrade` and before any git command):
 * resolves retention count and frees disk space by deleting oldest complete old backups if needed.
 * Pure filesystem / SQLite / statfs work — never runs git and never restarts anything.
 */
export async function prepareUpgradeBackupGate(input: UpgradeBackupGateInput): Promise<UpgradeBackupGateResult> {
  const logLines: string[] = [];
  let keep = input.keepBackups;
  if (keep === undefined) {
    const counts = readBackupRetentionCounts(input.dataDir);
    keep = counts.upgradeKeep;
    for (const warning of counts.warnings) logLines.push(`[backup] 保留份数设置告警：${warning}`);
  }

  const space: UpgradeSpaceDecision = await prepareUpgradeBackupSpace({
    dataDir: input.dataDir,
    targets: input.targets,
    ...(input.statfs ? { statfs: input.statfs } : {}),
  });
  for (const warning of space.warnings) logLines.push(`[backup] 空间检查告警：${warning}`);

  if (!space.ok) {
    logLines.push(`[backup] ${space.message}`);
    return { ok: false, message: space.message, logLines };
  }

  let stepNote = '';
  if (space.removedSets.length > 0) {
    const setsText = space.removedSets
      .map((s) => `${s.type === 'daily' ? '每日' : '升级'}备份 ${s.timestamp}（${formatSpaceBytes(s.bytes)}）`)
      .join('、');
    const filesText = space.removedFiles.map((f) => f.file).join('、');
    logLines.push(`[backup] 为腾出磁盘空间先删除 ${space.removedSets.length} 份旧备份：${setsText}；文件：${filesText}`);
    for (const file of space.removedFiles) {
      logLines.push(`[backup] 删除 ${file.file}：${file.reason}`);
    }
    stepNote = `；为腾出磁盘空间已先删除 ${space.removedSets.length} 份旧备份（${setsText}；文件：${filesText}）`;
  }
  logLines.push(`[backup] ${space.message}`);
  logLines.push(
    `[backup] 保留份数 ${keep}（来源：${input.keepBackups !== undefined ? 'keepBackups 参数' : `设置 backup.upgradeKeep（${input.dataDir}）`}）`,
  );
  return { ok: true, keep, stepNote, logLines };
}
