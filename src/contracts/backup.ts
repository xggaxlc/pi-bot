import { coerceIntSettingValue, type SettingSpec } from './settings.js';

export const DEFAULT_DAILY_BACKUP_KEEP = 3;
export const DEFAULT_UPGRADE_BACKUP_KEEP = 1;

/** Canonical specs shared by `SETTINGS` and config-free readers (upgrade pre-copy gate). */
export const BACKUP_DAILY_KEEP_SPEC: SettingSpec = {
  key: 'backup.dailyKeep',
  group: 'data',
  label: '每日备份保留份数',
  hint: '每日备份保留最近 N 份（默认 3 份，至少 1 份整数），只按份数清理、不按天数删除。下次备份成功后按新份数清理。',
  type: 'int',
  unit: 'count',
  default: DEFAULT_DAILY_BACKUP_KEEP,
  overridable: false,
  min: 1,
  outOfRange: 'reject',
  integerOnly: true,
};

export const BACKUP_UPGRADE_KEEP_SPEC: SettingSpec = {
  key: 'backup.upgradeKeep',
  group: 'data',
  label: '升级备份保留份数',
  hint: '升级备份保留最近 N 份（默认 1 份，至少 1 份整数），只按份数清理。下次升级备份成功并通过校验后按新份数清理。',
  type: 'int',
  unit: 'count',
  default: DEFAULT_UPGRADE_BACKUP_KEEP,
  overridable: false,
  min: 1,
  outOfRange: 'reject',
  integerOnly: true,
};

export interface BackupRetentionCounts {
  dailyKeep: number;
  upgradeKeep: number;
  /** Warning messages for invalid stored values that fell back to the default (empty when all valid). */
  warnings: string[];
}

/** Remembers the last warned raw value per (file, key) so repeated reads warn once per distinct bad value. */
const backupKeepWarnedValues = new Map<string, string>();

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
 * Resolve daily and upgrade keep counts from parsed `settings.yaml` `keys` using the shared `SettingSpec` rules.
 * Non-integer or `< 1` values fall back to defaults and produce a warning in `warnings` (returned on every call);
 * `logWarn` fires at most once per distinct bad value per `(filePath, key)`.
 * Pure TS (no fs / config imports) so both `src/domain/settings.ts` and `src/ops/backup/gate.ts` can share it.
 */
export function backupRetentionFromKeys(
  keys: Record<string, unknown>,
  filePath: string,
  logWarn: (message: string) => void,
): BackupRetentionCounts {
  const warnings: string[] = [];
  const readOne = (spec: SettingSpec): number => {
    const raw = lookupKey(keys, spec.key);
    if (raw === undefined || raw === null) return Number(spec.default);
    try {
      return coerceIntSettingValue(spec, raw);
    } catch {
      const value = Number(spec.default);
      const tag = safeRawTag(raw);
      const warning = `设置项 ${spec.key} 的值 ${tag} 不合法（需为 ≥ ${spec.min ?? 1} 的整数），已回落默认值 ${value}`;
      warnings.push(warning);
      const warnKey = `${filePath}:${spec.key}`;
      if (backupKeepWarnedValues.get(warnKey) !== tag) {
        backupKeepWarnedValues.set(warnKey, tag);
        logWarn(warning);
      }
      return value;
    }
  };
  return {
    dailyKeep: readOne(BACKUP_DAILY_KEEP_SPEC),
    upgradeKeep: readOne(BACKUP_UPGRADE_KEEP_SPEC),
    warnings,
  };
}

export type BackupType = 'daily' | 'upgrade' | 'import';

export interface BackupFileEntry {
  /** File name only (never an absolute path or a path containing directories). */
  name: string;
  bytes: number;
}

export interface BackupSetInfo {
  type: BackupType;
  /** Unique set identifier within its type (`YYYY-MM-DDTHH-mm-ss-SSSZ` tag). */
  timestamp: string;
  /** Timestamp in epoch ms, for display and sorting. */
  at: number;
  bytes: number;
  files: BackupFileEntry[];
  /** Whether this is the most recent set of its own type. */
  isLatest: boolean;
  /** True when a pre-import directory contains subdirectories or non-regular entries not listed in `files`. */
  hasUnrecognized?: boolean;
}

/** `GET /api/system/backups`: deletable sets plus unrecognized usage and disk free space. */
export interface BackupListPayload {
  backups: BackupSetInfo[];
  /** Bytes under `backups/` that are not part of any deletable backup set. */
  otherBytes: number;
  otherCount: number;
  /** Total bytes used under `backups/` (`sum(backups.bytes) + otherBytes`). */
  totalBytes: number;
  /** Free bytes on the filesystem holding `backups/`, or `null` when statfs failed. */
  diskFreeBytes: number | null;
  /** True while a backup or an upgrade is in progress (deletion is refused then). */
  busy: boolean;
  retention: { dailyKeep: number; upgradeKeep: number };
}

export interface DeleteBackupPayload {
  ok: boolean;
  type: BackupType;
  timestamp: string;
  removedBytes: number;
  removedFiles: number;
}
