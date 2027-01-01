export {
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_UPGRADE_HEARTBEAT_MS,
  MAX_PROBE_TIMEOUT_MS,
  MIN_PROBE_TIMEOUT_MS,
  REQUIRED_UPGRADE_HOOKS,
  STALE_UPGRADE_REPORT_MS,
  parseProbeTimeoutMs,
  resolveProbeTimeoutMs,
  type HealthCheckResult,
  type RestartStage,
  type RunUpgradeOptions,
  type UpgradeBackupGateInput,
  type UpgradeBackupGateResult,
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
export { hasSystemdRun } from './runner.js';
