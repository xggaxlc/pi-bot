import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../config.js';
import type { Capability, Decision, SecurityPreset } from '../contracts/settings.js';
import { createLogger } from '../log.js';
import { readYaml, writeYaml } from '../util/files.js';
import { ALWAYS_ASK, CAPABILITIES, SECURITY_PRESETS, loadSecurityPolicy } from './security.js';

const log = createLogger('migrate-approval-mode');

export interface LegacyApprovalMigrationResult {
  scanned: number;
  migrated: number;
  removedFieldOnly: number;
  backedUp: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * `approvalMode: 'off'` modified the resolved rules: an `ask` became `allow`, an explicit `deny` stayed `deny`.
 * D219's `ALWAYS_ASK` capabilities were settled before that modifier, so they stayed `ask` (or `deny` when denied).
 *
 * Mapping the flag to `preset: 'open'` turns every `deny` into `allow` — silent privilege expansion. Materialize the
 * legacy effective decisions as an explicit rules table instead.
 *
 * `globalPreset` is the policy in force when the migration runs. Under a global `open`, the legacy evaluator
 * short-circuited bot overrides except an explicit `deny` on an `ALWAYS_ASK` capability (D79), so only those
 * overrides carry over here.
 */
function materializeLegacyOffRules(
  globalPreset: SecurityPreset,
  existingRules: Record<string, unknown> | undefined,
): Record<Capability, Decision> {
  const base: Record<Capability, Decision> = { ...SECURITY_PRESETS[globalPreset] };
  if (globalPreset === 'open') {
    for (const capability of ALWAYS_ASK) {
      if (existingRules?.[capability] === 'deny') base[capability] = 'deny';
    }
  } else if (existingRules) {
    for (const capability of CAPABILITIES) {
      const decision = existingRules[capability];
      if (decision === 'allow' || decision === 'ask' || decision === 'deny') base[capability] = decision;
    }
  }

  const rules = {} as Record<Capability, Decision>;
  for (const capability of CAPABILITIES) {
    const decision = base[capability];
    if (ALWAYS_ASK.has(capability)) {
      // D219: the old "no prompt" flag can never silence promote / delegate.
      rules[capability] = decision === 'allow' ? 'ask' : decision;
    } else {
      rules[capability] = decision === 'ask' ? 'allow' : decision;
    }
  }
  return rules;
}

/**
 * 一次性将各 Bot `bot.yaml` 里遗留的 `approvalMode` 迁入统一的 `security` 覆盖模型（D24）：
 * - 不含 `approvalMode` 键的 `bot.yaml` 一律跳过、绝不重写原文件；
 * - 含 `approvalMode` 时先备份原文件到 `<backupsRoot>/<botId>-bot.yaml`（已存在备份不覆盖）；
 * - `approvalMode === 'off'` 且尚未显式设置 `security.preset` 时，把当时的有效规则固化成显式
 *   `security.rules`：`ask` 改为 `allow`，显式 `deny` 与 `ALWAYS_ASK` 能力保持不变；
 * - 删除 `approvalMode` 字段并写回。
 */
export function migrateLegacyApprovalMode(
  botsRoot: string = PATHS.bots,
  backupsRoot: string = path.join(PATHS.data, 'backups', 'migrations', 'approval-mode'),
  globalPreset: SecurityPreset = loadSecurityPolicy().preset,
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
        const currentSec = isPlainRecord(next.security) ? { ...next.security } : {};
        if (!currentSec.preset) {
          delete currentSec.preset;
          currentSec.rules = materializeLegacyOffRules(
            globalPreset,
            isPlainRecord(currentSec.rules) ? currentSec.rules : undefined,
          );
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
