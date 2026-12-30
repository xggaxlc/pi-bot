export {
  checkUpdate,
  describeDirtyTree,
  describeFetchFailure,
  execGit,
  findRepoRoot,
  readChangelogForRef,
  resolveRemoteStableTargetTag,
  resolveUpdateTarget,
  resolveUpgradePullTarget,
  validateUpdateRef,
  validateUpgradeTarget,
  type CheckUpdateOptions,
  type FetchFailure,
  type UpdateCheckResult,
} from '../update-git.js';
export { hasSystemdRun } from '../update-runner.js';
export {
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_UPGRADE_HEARTBEAT_MS,
  MAX_PROBE_TIMEOUT_MS,
  MIN_PROBE_TIMEOUT_MS,
  STALE_UPGRADE_REPORT_MS,
  parseProbeTimeoutMs,
  resolveProbeTimeoutMs,
  type RunUpgradeOptions,
  type UpgradeResult,
} from './options.js';
export {
  UPGRADE_LOG_FILENAME_RE,
  UPGRADE_LOG_MAX_BYTES,
  UPGRADE_STEPS,
  formatLocalLogTimestamp,
  formatLogDuration,
  isValidUpgradeLogName,
  readUpgradeLogTail,
} from './step-log.js';
export { runUpgrade } from './run.js';
