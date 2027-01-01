import type { execGit } from '../update-git/index.js';
import type { BackupVerifyResult, UpgradeReport, VacuumCopy, VerifyChildOptions } from '../upgrade-guard.js';

export type RestartStage = 'stop' | 'start' | 'verify';

export interface HealthCheckResult {
  ok: boolean;
  uptime?: number;
  version?: string;
  timestamp?: string;
  error?: string;
}

export interface UpgradeBackupGateInput {
  /** Upgrade's resolved data directory — settings and backups are both read under this directory. */
  dataDir: string;
  targets: readonly string[];
  /** Explicit `options.keepBackups` from CLI caller; when omitted, reads `backup.upgradeKeep` from `dataDir`. */
  keepBackups?: number;
  statfs?: (dir: string) => { bavail: number; bsize: number };
}

export type UpgradeBackupGateResult =
  | { ok: true; keep: number; stepNote: string; logLines: string[] }
  | { ok: false; message: string; logLines: string[] };

/** Hooks that `src/ops/upgrade/run.ts` refuses to default: omitting any of them is a hard error before side effects. */
export const REQUIRED_UPGRADE_HOOKS = [
  'probeHealth',
  'restartService',
  'stopService',
  'prepareBackupGate',
  'cleanupStampFiles',
  'markVerifiedBackup',
  'markFailedBackup',
] as const;

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface RunUpgradeOptions {
  detach?: boolean;
  liveDir?: string;
  port?: number;
  targetDir?: string;
  skipPull?: boolean;
  remote?: string;
  branch?: string;
  /** `latest` (default) | `master` | `vMAJOR.MINOR.PATCH`. Ignored when remote/branch is set. */
  target?: string;
  skipTypecheck?: boolean;
  skipBuild?: boolean;
  skipRestart?: boolean;
  skipHealthProbe?: boolean;
  onProgress?: (step: number, total: number, message: string) => void;
  /** Called after fetch, before merge, with the raw CHANGELOG range (may be empty). CLI prints this and continues. */
  onChangelog?: (text: string) => void;
  /** Data directory holding `bot.db`, `runtime.db` and `backups/`; defaults to `PI_BOT_DATA`, then `~/.pi-bot`. */
  dataDir?: string;
  /** Skip the in-flight gate (troubleshooting only: it is the thing that keeps a restart from killing work). */
  skipPreflight?: boolean;
  /** Skip the automatic `VACUUM INTO` backup before the merge (troubleshooting / tests only). */
  skipBackup?: boolean;
  /** Backup sets to keep, this one included. Defaults to `backup.upgradeKeep` read from `dataDir` (default 1). */
  keepBackups?: number;
  /** Disk free-space probe for the pre-copy space gate; defaults to `fs.statfsSync`. */
  statfs?: (dir: string) => { bavail: number; bsize: number };
  /** Copy seam forwarded to `copyDatabasesForUpgrade` (tests inject mid-copy failures); default `vacuumCopyOnlyInChild`. */
  vacuum?: (source: string, target: string) => Promise<VacuumCopy>;
  /** How long the post-restart health probe may take; defaults to 300s (5m, `G-3`). */
  probeTimeoutMs?: number;
  /** Delay between health probe attempts; defaults to 1s. */
  probeIntervalMs?: number;
  /** Where a degraded-input warning goes (bad `PI_BOT_UPGRADE_PROBE_TIMEOUT`); stderr by default. */
  onWarning?: (message: string) => void;
  // ---- Seams. Wrapper callers may omit these (wrapper supplies production defaults); ----
  // ---- calling ops `runUpgrade` directly requires ALL REQUIRED_UPGRADE_HOOKS (fail-closed). ----
  execGit?: typeof execGit;
  runCommand?: (cmd: string, args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>;
  probeHealth?: (port: number, timeoutMs?: number) => Promise<HealthCheckResult>;
  restartService?: (config: { dataDir: string }) => Promise<{ ok: boolean; message: string; stage?: RestartStage }>;
  stopService?: (config: { dataDir: string }) => Promise<{ ok: boolean; message: string }>;
  /** Pre-copy disk-space & retention gate; required when calling ops `runUpgrade` directly (CLI wrapper injects `prepareUpgradeBackupGate`). */
  prepareBackupGate?: (input: UpgradeBackupGateInput) => Promise<UpgradeBackupGateResult>;
  /** Leftover-stamp cleanup after a mid-copy abort; required when calling ops `runUpgrade` directly (CLI wrapper injects `cleanupUpgradeStampFiles`). */
  cleanupStampFiles?: (dir: string, stamp: string) => string[];
  /** Marker recording a verified upgrade backup stamp; required when calling ops `runUpgrade` directly. */
  markVerifiedBackup?: (dataDir: string, stamp: string) => void;
  /** Marker recording a failed upgrade backup stamp; required when calling ops `runUpgrade` directly. */
  markFailedBackup?: (dataDir: string, stamp: string) => void;
  verifyBackup?: (file: string) => { ok: boolean; error?: string };
  /** Seam replacing `verifyBackupInChild` (tests verify cancellation / slow parallel verification). */
  verifyBackupChild?: (file: string, options: VerifyChildOptions) => Promise<BackupVerifyResult>;
  /** Seam to observe spawned verification child PIDs. */
  onVerifyChildSpawn?: (pid: number) => void;
  now?: () => number;
  /** Write `upgrade-status.json` so the web dialog can follow a detached upgrade; on by default. */
  writeStatus?: boolean;
  /** Write `scratch/upgrade-*.log`; defaults to `writeStatus !== false`. */
  writeLog?: boolean;
  /** 长命令（`npm ci`）期间多久落一次心跳；默认 `DEFAULT_UPGRADE_HEARTBEAT_MS`（60s），测试可调小。 */
  heartbeatMs?: number;
  /** Platform the pipeline believes it runs on; tests inject `win32` to exercise the node_modules parking. */
  platform?: NodeJS.Platform;
}

/**
 * 长命令期间的心跳间隔。前端的「按进展判超时」把「报告不动」当卡死，而 `npm ci` 在 Windows 上可以跑十几
 * 分钟（比 10 分钟的 STALL 窗口更久），所以跑长命令时每 60 秒落一次心跳。
 */
export const DEFAULT_UPGRADE_HEARTBEAT_MS = 60_000;

export const DEFAULT_PROBE_TIMEOUT_MS = 300_000;
export const MIN_PROBE_TIMEOUT_MS = 1_000;
export const MAX_PROBE_TIMEOUT_MS = 3_600_000;

/**
 * Parse `--probe-timeout` / `PI_BOT_UPGRADE_PROBE_TIMEOUT` into milliseconds.
 * Bare numbers are treated as seconds (matching the CLI `--probe-timeout <seconds>` help);
 * optional `s` or `ms` suffixes are accepted as well.
 */
export function parseProbeTimeoutMs(raw: string): number {
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?)(ms|s)?$/i.exec(trimmed);
  if (!match) {
    throw new Error(
      `--probe-timeout 需要 1–3600 秒之间的正数（例如 --probe-timeout 180 或 --probe-timeout 180s），收到: "${raw}"`,
    );
  }
  const value = Number(match[1]);
  const unit = (match[2] ?? 's').toLowerCase();
  const ms = unit === 'ms' ? Math.round(value) : Math.round(value * 1000);
  if (!Number.isFinite(ms) || ms < MIN_PROBE_TIMEOUT_MS || ms > MAX_PROBE_TIMEOUT_MS) {
    throw new Error(
      `--probe-timeout 需要 1–3600 秒之间的正数（例如 --probe-timeout 180 或 --probe-timeout 180s），收到: "${raw}"`,
    );
  }
  return ms;
}

export const defaultWarn = (message: string): void => console.warn(message);

/** `kill(pid, 0)` only probes: true when the process is still there. `EPERM` means it is there but not ours. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 超过这个年龄的 unfinished 报告不再算「上一次还在跑」。
 *
 * 报告可能因为断电 / 强杀留在 `finished:false`，而它记的 pid 已经被系统分配给无关进程——光靠
 * `kill(pid,0)` 会把升级入口永久锁死（网页上也没有清除入口）。四十五分钟足够覆盖任何一次真升级。
 */
export const STALE_UPGRADE_REPORT_MS = 45 * 60_000;

/**
 * Resolve the post-restart health probe window: `--probe-timeout` > `PI_BOT_UPGRADE_PROBE_TIMEOUT` > 300s.
 *
 * The env var is only consulted when the CLI did **not** give a value, and a malformed env var degrades to the
 * default with a warning instead of throwing. Both halves are deliberate: an unconditional parse used to make
 * `PI_BOT_UPGRADE_PROBE_TIMEOUT=garbage pi-bot upgrade --probe-timeout 45` **fail the upgrade** — the operator
 * passed a valid flag and an unrelated environment variable killed the run.
 */
export function resolveProbeTimeoutMs(
  cliValue: number | undefined,
  rawEnv: string | undefined,
  warn: (message: string) => void = defaultWarn,
): number {
  if (cliValue !== undefined) return cliValue;
  const raw = rawEnv?.trim();
  if (!raw) return DEFAULT_PROBE_TIMEOUT_MS;
  try {
    return parseProbeTimeoutMs(raw);
  } catch (error) {
    warn(
      `⚠️ 忽略非法的 PI_BOT_UPGRADE_PROBE_TIMEOUT="${raw}"（${messageOf(error)}）；改用默认 ${DEFAULT_PROBE_TIMEOUT_MS / 1000} 秒探活超时`,
    );
    return DEFAULT_PROBE_TIMEOUT_MS;
  }
}

/**
 * What `runUpgrade()` hands back: the two legacy fields the CLI and the route already read (`ok`, `message`,
 * `version`) plus the structured report the dialog renders (in-flight list, backup paths, deps, probe, rollback).
 */
export type UpgradeResult = UpgradeReport;

/** Failure text for a mid-copy abort; `cleanedFiles` were removed for this round's real `stamp`. */
export function formatUpgradeCopyFailure(
  error: unknown,
  cleanedFiles: readonly string[],
  stamp: string,
): string {
  const detail = error instanceof Error ? error.message : String(error);
  const base = `备份失败，已中止升级（代码未改动、服务未重启）：${detail}`;
  const cleaned =
    cleanedFiles.length > 0
      ? `；已按本轮 stamp ${stamp} 清理残留/未完成备份文件 ${cleanedFiles.length} 个：${cleanedFiles.join(', ')}`
      : '';
  return `${base}${cleaned}`;
}
