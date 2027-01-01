import { prepareUpgradeBackupGate } from '../backup/gate.js';
import { writeFailedUpgradeBackupStamp, writeVerifiedUpgradeBackupMarker } from '../backup/inventory.js';
import { cleanupUpgradeStampFiles } from '../backup/space.js';
import { checkHttpHealth, restartDaemon, stopDaemon } from '../service-control/index.js';
import type { RunUpgradeOptions, UpgradeResult } from './options.js';
import { runUpgrade } from './run.js';

/**
 * Fully wired upgrade entry shared by CLI (`src/cli/update/run.ts`) and HTTP route (`src/routes/system-upgrade.ts`).
 * Wraps `src/ops/upgrade/run.ts` with all required safety callbacks so the underlying pipeline keeps its
 * fail-closed contract intact while `src/routes/` no longer imports from `src/cli/`.
 */
export function runWiredUpgrade(options: RunUpgradeOptions = {}): Promise<UpgradeResult> {
  return runUpgrade({
    ...options,
    probeHealth: options.probeHealth ?? checkHttpHealth,
    restartService: options.restartService ?? ((config) => restartDaemon(config)),
    stopService: options.stopService ?? ((config) => stopDaemon(config)),
    prepareBackupGate: options.prepareBackupGate ?? prepareUpgradeBackupGate,
    cleanupStampFiles: options.cleanupStampFiles ?? cleanupUpgradeStampFiles,
    markVerifiedBackup: options.markVerifiedBackup ?? writeVerifiedUpgradeBackupMarker,
    markFailedBackup: options.markFailedBackup ?? writeFailedUpgradeBackupStamp,
  });
}
