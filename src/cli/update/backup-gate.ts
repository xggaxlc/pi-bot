import { readBackupRetentionCounts } from '../../domain/settings.js';
import { formatSpaceBytes, prepareUpgradeBackupSpace } from '../../runtime/backup-space.js';
import type { StatfsFn, UpgradeSpaceDecision } from '../../runtime/backup-space.js';

export interface UpgradeBackupGateInput {
  /** Upgrade's resolved data directory — settings and backups are both read under this directory. */
  dataDir: string;
  targets: readonly string[];
  /** Explicit `options.keepBackups` from CLI caller; when omitted, reads `backup.upgradeKeep` from `dataDir`. */
  keepBackups?: number;
  statfs?: StatfsFn;
}

export type UpgradeBackupGateResult =
  | { ok: true; keep: number; stepNote: string; logLines: string[] }
  | { ok: false; message: string; logLines: string[] };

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

/** Failure text for a mid-copy abort; `cleanedFiles` were removed for this round's real `stamp`. */
export function formatUpgradeCopyFailure(
  error: unknown,
  cleanedFiles: readonly string[],
  stamp: string,
): string {
  const detail = error instanceof Error ? error.message : String(error);
  const base = `备份失败，已中止升级（代码未改动、服务未重启）：${detail}`;
  const cleaned =
    cleanedFiles.length > 0
      ? `；已按本轮 stamp ${stamp} 清理残留/未完成备份文件 ${cleanedFiles.length} 个：${cleanedFiles.join(', ')}`
      : '';
  return `${base}${cleaned}`;
}
