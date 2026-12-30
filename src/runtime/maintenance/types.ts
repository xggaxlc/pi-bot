export type UploadsOmittedReason = 'quota' | 'archive_cap' | 'degraded';

export interface DailyBackupState {
  /** Epoch ms of the last **successful** backup; `null` when none ever succeeded. */
  at: number | null;
  /** Whether the most recent attempt succeeded. */
  ok: boolean;
  /** Epoch ms of the most recent attempt (success or failure). Drives the retry window. */
  attemptAt: number | null;
  /** One short human line for the last attempt: what was left out, or why it failed. Never a path. */
  note?: string;
  /** Whether `bots/` in the newest archive contains `uploads/`. */
  includesUploads?: boolean;
  /** Why `uploads/` was omitted when `includesUploads === false`. */
  uploadsOmittedReason?: UploadsOmittedReason;
  /** Machine-readable reason when the latest attempt did not produce a backup. */
  errorCode?: 'backup_failed' | 'insufficient_space';
  /** Byte numbers for `insufficient_space`: required (with safety margin), free at skip, and max free after cleaning all eligible old backups. */
  space?: { requiredBytes: number; freeBytes: number; maxFreeAfterCleanup: number };
}

export interface BotsArchive {
  file: string;
  bytes: number;
  includesUploads: boolean;
  /** Why uploads were left out (over quota / archive cap / degraded), for the log and `daily-state.json`. */
  reason?: string;
  uploadsOmittedReason?: UploadsOmittedReason;
}
