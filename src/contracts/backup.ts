export const DEFAULT_DAILY_BACKUP_KEEP = 3;
export const DEFAULT_UPGRADE_BACKUP_KEEP = 1;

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
