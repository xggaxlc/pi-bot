import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import { createLogger } from '../log.js';
import { readYaml, writeYaml } from '../util/files.js';

const log = createLogger('migrate-approval-mode');

export interface LegacyApprovalMigrationResult {
  scanned: number;
  migrated: number;
  removedFieldOnly: number;
  backedUp: number;
}

/**
 * 一次性将各 Bot `bot.yaml` 里遗留的 `approvalMode` 迁入统一的 `security` 覆盖模型（D24）：
 * - 不含 `approvalMode` 键的 `bot.yaml` 一律跳过、绝不重写原文件；
 * - 含 `approvalMode` 时先备份原文件到 `<backupsRoot>/<botId>-bot.yaml`（已存在备份不覆盖）；
 * - `approvalMode === 'off'` 且尚未显式设置 `security.preset` 时，写入 `security.preset = 'open'`；
 * - 删除 `approvalMode` 字段并写回。
 */
export function migrateLegacyApprovalMode(
  botsRoot: string = PATHS.bots,
  backupsRoot: string = path.join(PATHS.data, 'backups', 'migrations', 'approval-mode'),
): LegacyApprovalMigrationResult {
  const result: LegacyApprovalMigrationResult = {
    scanned: 0,
    migrated: 0,
    removedFieldOnly: 0,
    backedUp: 0,
  };
  if (!fs.existsSync(botsRoot)) return result;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(botsRoot, { withFileTypes: true });
  } catch (error) {
    log.warn(`reading bots dir for approvalMode migration failed: ${String(error)}`);
    return result;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const botId = entry.name;
    const file = path.join(botsRoot, botId, 'bot.yaml');
    if (!fs.existsSync(file)) continue;
    result.scanned += 1;

    const raw = readYaml<Record<string, unknown>>(file, {});
    if (!raw || typeof raw !== 'object' || !('approvalMode' in raw)) continue;

    try {
      fs.mkdirSync(backupsRoot, { recursive: true, mode: 0o700 });
      const backupFile = path.join(backupsRoot, `${botId}-bot.yaml`);
      if (!fs.existsSync(backupFile)) {
        fs.copyFileSync(file, backupFile);
        result.backedUp += 1;
      }

      const next: Record<string, unknown> = { ...raw };
      const mode = next.approvalMode;
      delete next.approvalMode;

      if (mode === 'off') {
        const currentSec =
          next.security && typeof next.security === 'object' && !Array.isArray(next.security)
            ? ({ ...(next.security as Record<string, unknown>) })
            : {};
        if (!currentSec.preset) {
          currentSec.preset = 'open';
          next.security = currentSec;
          result.migrated += 1;
        } else {
          result.removedFieldOnly += 1;
        }
      } else {
        result.removedFieldOnly += 1;
      }

      writeYaml(file, next);
    } catch (error) {
      log.warn(`migrating legacy approvalMode for bot "${botId}" failed:`, error);
    }
  }

  if (result.migrated > 0 || result.removedFieldOnly > 0) {
    log.info(
      `legacy approvalMode migration completed (migrated=${result.migrated}, cleaned=${result.removedFieldOnly}, backedUp=${result.backedUp})`,
    );
  }
  return result;
}
