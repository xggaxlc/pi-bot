import type { DailyBackupState } from './types.js';

/** Parse `daily-state.json` (or legacy `last.json`) content defensively into a `DailyBackupState`. */
export function parseDailyBackupState(raw: Partial<DailyBackupState> | null): DailyBackupState | null {
  if (!raw || typeof raw !== 'object') return null;
  const omitted =
    raw.uploadsOmittedReason === 'quota' ||
    raw.uploadsOmittedReason === 'archive_cap' ||
    raw.uploadsOmittedReason === 'degraded'
      ? raw.uploadsOmittedReason
      : undefined;
  const errorCode =
    raw.errorCode === 'backup_failed' || raw.errorCode === 'insufficient_space' ? raw.errorCode : undefined;
  const spaceRaw = raw.space as Partial<{ requiredBytes: number; freeBytes: number; maxFreeAfterCleanup: number }> | undefined;
  const space =
    spaceRaw && typeof spaceRaw === 'object' && typeof spaceRaw.requiredBytes === 'number' && typeof spaceRaw.freeBytes === 'number'
      ? {
          requiredBytes: spaceRaw.requiredBytes,
          freeBytes: spaceRaw.freeBytes,
          maxFreeAfterCleanup:
            typeof spaceRaw.maxFreeAfterCleanup === 'number' && Number.isFinite(spaceRaw.maxFreeAfterCleanup)
              ? spaceRaw.maxFreeAfterCleanup
              : spaceRaw.freeBytes,
        }
      : undefined;
  return {
    at: typeof raw.at === 'number' ? raw.at : null,
    ok: raw.ok === true,
    attemptAt: typeof raw.attemptAt === 'number' ? raw.attemptAt : null,
    note: typeof raw.note === 'string' ? raw.note : undefined,
    includesUploads: raw.includesUploads === true,
    ...(omitted ? { uploadsOmittedReason: omitted } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(space ? { space } : {}),
  };
}
