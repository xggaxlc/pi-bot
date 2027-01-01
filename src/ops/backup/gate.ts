import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { DEFAULT_UPGRADE_BACKUP_KEEP } from '../../contracts/backup.js';
import { createLogger } from '../../log.js';
import { formatUpgradeCopyFailure } from '../upgrade/options.js';
import type { UpgradeBackupGateInput, UpgradeBackupGateResult } from '../upgrade/options.js';
import { formatSpaceBytes, prepareUpgradeBackupSpace } from './space.js';
import type { UpgradeSpaceDecision } from './space.js';

export { formatUpgradeCopyFailure };
export type { UpgradeBackupGateInput, UpgradeBackupGateResult };

const log = createLogger('upgrade-backup-gate');
const UPGRADE_KEEP_KEY = 'backup.upgradeKeep';
const warnedValues = new Map<string, string>();

function safeRawTag(raw: unknown): string {
  try {
    return JSON.stringify(raw) ?? String(raw);
  } catch {
    return String(raw);
  }
}

function lookupKey(root: Record<string, unknown>, key: string): unknown {
  if (Object.prototype.hasOwnProperty.call(root, key)) return root[key];
  let node: unknown = root;
  for (const part of key.split('.')) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

/**
 * Read `backup.upgradeKeep` straight from `<dataDir>/settings.yaml` without importing `src/domain/settings.ts`
 * (which pulls in `src/config.ts` and would throw under `PI_BOT_TEST=1` with no `PI_BOT_DATA`).
 */
function readUpgradeKeepSetting(dataDir: string): { upgradeKeep: number; warnings: string[] } {
  const filePath = path.join(path.resolve(dataDir), 'settings.yaml');
  let parsed: { keys?: unknown } = {};
  try {
    if (fs.existsSync(filePath)) {
      const value = parseYaml(fs.readFileSync(filePath, 'utf-8'));
      if (value && typeof value === 'object') parsed = value as { keys?: unknown };
    }
  } catch {
    parsed = {};
  }
  const keys = parsed.keys && typeof parsed.keys === 'object' && !Array.isArray(parsed.keys)
    ? (parsed.keys as Record<string, unknown>)
    : {};
  const raw = lookupKey(keys, UPGRADE_KEEP_KEY);
  const warnings: string[] = [];
  if (raw === undefined || raw === null) {
    return { upgradeKeep: DEFAULT_UPGRADE_BACKUP_KEEP, warnings };
  }
  const num =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
  if (Number.isFinite(num) && Number.isInteger(num) && num >= 1) {
    return { upgradeKeep: Math.round(num), warnings };
  }
  const tag = safeRawTag(raw);
  const warning = `设置项 ${UPGRADE_KEEP_KEY} 的值 ${tag} 不合法（需为 ≥ 1 的整数），已回落默认值 ${DEFAULT_UPGRADE_BACKUP_KEEP}`;
  warnings.push(warning);
  const warnKey = `${filePath}:${UPGRADE_KEEP_KEY}`;
  if (warnedValues.get(warnKey) !== tag) {
    warnedValues.set(warnKey, tag);
    log.warn(warning);
  }
  return { upgradeKeep: DEFAULT_UPGRADE_BACKUP_KEEP, warnings };
}

/**
 * Pre-copy gate for upgrade step 2 (before `copyDatabasesForUpgrade` and before any git command):
 * resolves retention count and frees disk space by deleting oldest complete old backups if needed.
 * Pure filesystem / SQLite / statfs work — never runs git and never restarts anything.
 */
export async function prepareUpgradeBackupGate(input: UpgradeBackupGateInput): Promise<UpgradeBackupGateResult> {
  const logLines: string[] = [];
  let keep = input.keepBackups;
  if (keep === undefined) {
    const counts = readUpgradeKeepSetting(input.dataDir);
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
