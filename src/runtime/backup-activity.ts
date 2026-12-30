/**
 * Tracks in-process backup rounds started outside `MaintenanceService` (currently pre-import backups).
 * `MaintenanceService` exposes its own `isRunning()`; both are checked before deleting backups from the API.
 */
let activeImportBackups = 0;

export function activeImportBackupCount(): number {
  return activeImportBackups;
}

export async function runWithImportBackupActivity<T>(fn: () => Promise<T>): Promise<T> {
  activeImportBackups += 1;
  try {
    return await fn();
  } finally {
    activeImportBackups -= 1;
  }
}
