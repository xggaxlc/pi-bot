import { runUpgrade as runOpsUpgrade } from '../../ops/upgrade/run.js';
import type { RunUpgradeOptions, UpgradeResult } from '../../ops/upgrade/options.js';
import { writeFailedUpgradeBackupStamp, writeVerifiedUpgradeBackupMarker } from '../../runtime/backup-inventory.js';
import { cleanupUpgradeStampFiles } from '../../runtime/backup-space.js';
import { restartDaemon, stopDaemon } from '../daemon.js';
import { checkHttpHealth } from '../status.js';
import { prepareUpgradeBackupGate } from './backup-gate.js';

/**
 * CLI wrapper around `src/ops/upgrade/run.ts`: supplies daemon, health-probe, backup space gate,
 * and backup marker defaults so `src/ops/` stays free of `src/cli/`, `src/runtime/`, and `src/config.ts`.
 */
export function runUpgrade(options: RunUpgradeOptions = {}): Promise<UpgradeResult> {
  return runOpsUpgrade({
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
