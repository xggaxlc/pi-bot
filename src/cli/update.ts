import fs from 'node:fs';
import path from 'node:path';
import { checkHttpHealth } from './status.js';
import type { HealthCheckResult } from './status.js';
import { restartDaemon, stopDaemon, type RestartStage } from './daemon.js';
import {
  BACKUP_TARGETS,
  backupDatabases,
  changedLockfiles,
  checkInFlightWork,
  formatInFlightReport,
  lockfileFingerprints,
  readUpgradeNotes,
  readUpgradeReport,
  resolveDataDir,
  writeUpgradeReport,
} from './upgrade-guard.js';
import type {
  BackupReport,
  RollbackReport,
  UpgradeReport,
} from './upgrade-guard.js';
import {
  checkUpdate,
  describeDirtyTree,
  describeFetchFailure,
  execGit,
  findRepoRoot,
  headCommit,
  inspectUpdateRef,
  packageVersion,
  readChangelogForRef,
  resolveRemoteStableTargetTag,
  resolveUpgradePullTarget,
  resolveUpdateTarget,
  validateUpdateRef,
  validateUpgradeTarget,
  currentReleaseTagVersion,
  noUpdateNotice,
  type CheckUpdateOptions,
  type FetchFailure,
  type UpdateCheckResult,
} from './update-git.js';
import {
  copyDirSync,
  executeUpgradeRollback,
  hasSystemdRun,
  launchDetachedUpgradeProcess,
  messageOf,
  runCommand,
  waitForHealth,
} from './update-runner.js';
import {
  cleanupParkedNodeModules,
  parkNodeModules,
  parkStamp,
  restoreParkedNodeModules,
} from './upgrade-deps.js';
import type { ParkedDep } from './upgrade-deps.js';

export {
  checkUpdate,
  describeDirtyTree,
  describeFetchFailure,
  execGit,
  findRepoRoot,
  hasSystemdRun,
  readChangelogForRef,
  resolveRemoteStableTargetTag,
  resolveUpgradePullTarget,
  resolveUpdateTarget,
  validateUpdateRef,
  validateUpgradeTarget,
  type CheckUpdateOptions,
  type FetchFailure,
  type UpdateCheckResult,
};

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
  /** Backup sets to keep, this one included. */
  keepBackups?: number;
  /** How long the post-restart health probe may take; defaults to 300s (5m, `G-3`). */
  probeTimeoutMs?: number;
  /** Delay between health probe attempts; defaults to 1s. */
  probeIntervalMs?: number;
  /** Where a degraded-input warning goes (bad `PI_BOT_UPGRADE_PROBE_TIMEOUT`); stderr by default. */
  onWarning?: (message: string) => void;
  // ---- Seams. Production uses the defaults; tests inject fakes so nothing touches a real service. ----
  execGit?: typeof execGit;
  runCommand?: typeof runCommand;
  probeHealth?: (port: number, timeoutMs?: number) => Promise<HealthCheckResult>;
  restartService?: (config: { dataDir: string }) => Promise<{ ok: boolean; message: string; stage?: RestartStage }>;
  stopService?: (config: { dataDir: string }) => Promise<{ ok: boolean; message: string }>;
  verifyBackup?: (file: string) => { ok: boolean; error?: string };
  now?: () => number;
  /** Write `upgrade-status.json` so the web dialog can follow a detached upgrade; on by default. */
  writeStatus?: boolean;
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

const defaultWarn = (message: string): void => console.warn(message);

/** `kill(pid, 0)` only probes: true when the process is still there. `EPERM` means it is there but not ours. */
function isProcessAlive(pid: number): boolean {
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

/**
 * Steps of one upgrade, in the order the report and the CLI print them.
 *
 * `rollback` is last on purpose: it only runs after `probe` failed, and the web dialog uses this order
 * to lay the timeline out.
 */
const UPGRADE_STEPS = ['preflight', 'backup', 'pull', 'deps', 'typecheck', 'build', 'sync', 'restart', 'probe', 'rollback'] as const;
type UpgradeStepName = (typeof UPGRADE_STEPS)[number];

/**
 * Run smooth automated upgrade pipeline.
 *
 * Order is the whole insurance policy (P-h / G-3), and it has to stay this way:
 *
 *   1. **在途检查** before anything touches git: a restart interrupts every non-terminal harness task.
 *   2. **VACUUM INTO 备份** before the merge: the call that changes the code is the point of no return.
 *   3. **lockfile 变化才 npm ci**: a lockfile change means the new code needs different dependencies.
 *   4. **探活失败自动回滚**: back to the pre-upgrade commit, restore both databases, restart, probe again.
 *
 * Both entry points land here — `pi-bot upgrade` (CLI) and `POST /api/system/upgrade` (web) — so the
 * gate cannot be bypassed by picking the other door.
 */
export async function runUpgrade(options: RunUpgradeOptions = {}): Promise<UpgradeResult> {
  const targetDir = findRepoRoot(options.targetDir);
  // 仅当 options.liveDir 显式传入或 process.env.PI_BOT_LIVE_DIR 显式设置，且该目录真实存在时，才视为独立 live worktree
  const explicitLiveDir = options.liveDir ?? (process.env.PI_BOT_LIVE_DIR ? path.resolve(process.env.PI_BOT_LIVE_DIR) : undefined);
  const isSingleDir = !explicitLiveDir || !fs.existsSync(explicitLiveDir) || path.resolve(explicitLiveDir) === path.resolve(targetDir);
  const liveDir = isSingleDir ? targetDir : path.resolve(explicitLiveDir!);
  const port = options.port ?? Number(process.env.PI_BOT_PORT ?? 3210);
  const dataDir = resolveDataDir(options.dataDir);
  const now = options.now ?? Date.now;
  const git = options.execGit ?? execGit;
  const command = options.runCommand ?? runCommand;
  const probeHealth = options.probeHealth ?? checkHttpHealth;
  const restartService = options.restartService ?? ((config: { dataDir: string }) => restartDaemon(config));
  const stopService = options.stopService ?? ((config: { dataDir: string }) => stopDaemon(config));
  const notify = options.onProgress ?? (() => {});
  // 探活窗口要能覆盖「服务真的启动完」：启动耗时随存量数据增长，且召回索引重建
  // （`Platform.reindexThreads`）跑在端口监听之前——生产 196 个 thread 的库实测要 60–97 秒，
  // 90 秒窗口正好卡在边界，表现为「探活失败 → 自动回滚」的假失败。放到 5 分钟留足余量；
  // 根治（索引重建挪到监听之后 / probe-timeout 可配）另单跟进。
  // 优先级：`--probe-timeout` > `PI_BOT_UPGRADE_PROBE_TIMEOUT` > 300s，且 env 只在没有 CLI 参数时才解析
  // ——见 `resolveProbeTimeoutMs`：非法 env 只降级告警，绝不让它否掉一条合法的 CLI 参数。
  const probeTimeoutMs = resolveProbeTimeoutMs(
    options.probeTimeoutMs,
    process.env.PI_BOT_UPGRADE_PROBE_TIMEOUT,
    options.onWarning ?? defaultWarn,
  );
  const probeIntervalMs = options.probeIntervalMs ?? 1000;
  const totalSteps = UPGRADE_STEPS.length;
  const platform = options.platform ?? process.platform;
  const stamp = parkStamp(now());

  // `pid` is what lets the next request tell「上一次升级还在跑」from「上一次升级死了」：两个升级同时改同一棵
  // 树（2026-12-04 两次网页升级隔 17 分钟叠在一起）会把彼此的 node_modules 和 git 状态搅乱。
  const report: UpgradeReport = { ok: false, message: '', finished: false, startedAt: now(), steps: [], pid: process.pid };
  const persist = (): void => {
    if (options.writeStatus !== false) writeUpgradeReport(dataDir, report);
  };
  const addStep = (step: string, ok: boolean, message: string): void => {
    report.steps.push({ step, ok, message });
    persist();
  };
  const progress = (step: UpgradeStepName, message: string): void => {
    report.current = step;
    notify(UPGRADE_STEPS.indexOf(step) + 1, totalSteps, message);
    persist();
  };
  const finish = (ok: boolean, message: string): UpgradeResult => {
    report.ok = ok;
    report.message = message;
    report.finished = true;
    report.finishedAt = now();
    delete report.current;
    persist();
    return report;
  };
  // 长命令期间报告一个字都不写，而前端的「按进展判超时」把「报告不动」当卡死：`npm ci` 在 Windows 上可以
  // 跑十几分钟，后台明明在装依赖，弹窗已经判失败。所以长命令跑的时候每 `heartbeatMs` 落一次心跳——
  // 只动 `heartbeatAt`，不改 `current` / `steps`，前端的进度指纹会跟着变。
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_UPGRADE_HEARTBEAT_MS;
  const withHeartbeat = async <T>(run: () => Promise<T>): Promise<T> => {
    if (options.writeStatus === false || heartbeatMs <= 0) return run();
    const timer = setInterval(() => {
      report.heartbeatAt = now();
      persist();
    }, heartbeatMs);
    timer.unref();
    try {
      return await run();
    } finally {
      clearInterval(timer);
    }
  };

  // ----------------------------------------------------------------
  // 并发守卫（必须在第一次 `persist()` 之前）
  // ----------------------------------------------------------------
  // 两个升级同时改同一棵树会把彼此的 node_modules、git 状态和数据库搅乱（2026-12-04 两次网页升级隔 17
  // 分钟叠在一起，后一次在回滚里把前一次刚装的依赖又搅了一遍）。
  //
  // 读盘必须早于第一次 `persist()`：`progress('preflight', …)` → `persist()` 会先把 `report.pid =
  // process.pid` 写到盘上，之后再读盘读到的就是**本次请求自己**，`previous.pid !== process.pid` 永远为假，
  // 守卫形同虚设。网页升级走的正是这条路径（`src/routes/system-upgrade.ts` 用 `detach`，且不跳过 preflight）。
  // 拒绝时**一个字节都不写盘**：盘上的 `upgrade-status.json` 属于正在跑的那次升级。
  if (options.detach) {
    const running = readUpgradeReport(dataDir);
    if (
      running &&
      running.finished === false &&
      typeof running.pid === 'number' &&
      running.pid !== process.pid &&
      now() - running.startedAt <= STALE_UPGRADE_REPORT_MS &&
      isProcessAlive(running.pid)
    ) {
      // 不调 `finish()`：那也会写盘，把正在跑的那次升级的进度盖成 finished:true。
      return {
        ...report,
        ok: false,
        finished: true,
        finishedAt: now(),
        message:
          `上一次升级还在进行中（PID ${running.pid}，开始于 ${new Date(running.startedAt).toISOString()}），` +
          '两个升级同时改同一棵树会把代码、依赖与数据库搅乱，所以本次不启动。' +
          '请等它结束（进度见「升级进度」）；确认它已经卡死时，先结束那个进程再重试。',
      };
    }
  }

  // ----------------------------------------------------------------
  // 步骤 1: 在途工作检查（前置闸门，必须早于 git fetch）
  // ----------------------------------------------------------------
  if (!options.skipPreflight) {
    progress('preflight', '检查在途工作（harness 任务非终态：running / waiting / sleeping 都算）...');
    const inFlight = checkInFlightWork({ dataDir });
    report.inFlight = inFlight;
    if (inFlight.blocked) {
      const lines = formatInFlightReport(inFlight);
      addStep('preflight', false, lines.join('\n'));
      const detail = lines.map((line) => (line.startsWith('  ') ? line : `${line}`)).join('\n');
      return finish(false, `拒绝升级：${detail}`);
    }
    const preflightMsg = inFlight.error
      ? `⚠️ ${inFlight.message}（原因：${inFlight.error}）`
      : inFlight.message;
    if (inFlight.error) {
      progress('preflight', preflightMsg);
    }
    addStep('preflight', true, preflightMsg);
  }

  // Handle detached execution request. The gate above already ran, so a refusal never leaves a stray
  // process behind; the child repeats the check (and does the backup) as the process that really merges.
  if (options.detach) {
    report.version = packageVersion(targetDir);
    try {
      // Pin the selected target across the detached CLI handoff.
      // Default (latest tag / --target) must NOT be rewritten as --remote/--branch,
      // or the child would follow the branch tip again.
      const launched = launchDetachedUpgradeProcess({
        targetDir,
        liveDir,
        isSingleDir,
        port,
        dataDir,
        ...(options.remote || options.branch
          ? resolveUpdateTarget(targetDir, options, git)
          : { target: options.target ?? 'latest' }),
        ...(options.probeTimeoutMs !== undefined ? { probeTimeoutMs: options.probeTimeoutMs } : {}),
      });

      report.pid = launched.pid ?? process.pid;

      const scopeInfo = launched.usedSystemdScope ? ' (systemd transient scope)' : '';
      const launchMessage =
        `平滑升级任务已脱钩在后台启动 (PID: ${launched.pid}${scopeInfo})，日志路径: ${launched.logFile}；` +
        '合并前的在途复核、数据库备份与探活回滚都在后台进程里继续，结果见「升级进度」';
      // 落盘的 upgrade-status.json 必须保持 finished: false，避免前端轮询在子进程写下第一步之前误判为已完成。
      report.current = 'preflight';
      report.message = launchMessage;
      persist();
      return {
        ...report,
        ok: true,
      };
    } catch (err: unknown) {
      return finish(false, `脱钩启动平滑升级失败: ${messageOf(err)}`);
    }
  }

  // ----------------------------------------------------------------
  // 步骤 2: 自动备份（VACUUM INTO，合并之前）
  // ----------------------------------------------------------------
  progress('backup', `备份数据库到 ${path.join(dataDir, 'backups')} (VACUUM INTO)...`);
  const stateTargets = BACKUP_TARGETS.filter((target) => fs.existsSync(path.join(dataDir, target)));
  if (!options.skipBackup) {
    if (stateTargets.length === 0) {
      addStep('backup', true, `数据目录 ${dataDir} 里还没有数据库（${BACKUP_TARGETS.join(' / ')}），跳过备份`);
    } else {
      let backup: BackupReport | undefined;
      try {
        backup = await backupDatabases({
          dataDir,
          keep: options.keepBackups,
          now,
          verify: options.verifyBackup,
        });
        report.backup = backup;
        const names = backup.files.map((file) => path.basename(file.file));
        addStep(
          'backup',
          true,
          `已备份 ${names.join(', ')} → ${path.join(backup.dir)}\n` +
            `校验: integrity_check ok；保留最近 ${backup.kept} 份` +
            (backup.removed.length > 0 ? `，本次清理旧备份 ${backup.removed.length} 个` : ''),
        );
      } catch (error) {
        const message = `备份失败，已中止升级（代码未改动、服务未重启）：${messageOf(error)}`;
        addStep('backup', false, message);
        return finish(false, message);
      }
    }
  }

  // Lockfile fingerprints must come from the tree *before* the merge: that difference is what decides
  // whether the new code needs `npm ci`.
  const locksBefore = lockfileFingerprints(targetDir);
  const headBefore = headCommit(git, targetDir);
  if (headBefore) report.fromCommit = headBefore.slice(0, 7);

  // 本次升级挪开的依赖目录（绝对路径 → 挪到哪）。回滚只恢复这里记录的：上一次升级残留的 `.tmp-pibot-parked-*`
  // 不是「这次升级前的树」，拿它覆盖 node_modules 会换上一套与当前 lockfile 无关的依赖。
  const parkedDirs: Record<string, ParkedDep> = {};

  const rollback = (
    reason: string,
    options: { restoreDatabases?: boolean; restart?: boolean; rebuildWeb?: boolean } = {},
  ): Promise<RollbackReport> =>
    executeUpgradeRollback({
      reason,
      headBefore,
      targetDir,
      liveDir,
      isSingleDir,
      dataDir,
      port,
      probeTimeoutMs,
      probeIntervalMs,
      report,
      restoreDatabases: options.restoreDatabases,
      restart: options.restart,
      rebuildWeb: options.rebuildWeb,
      parked: parkedDirs,
      git,
      command,
      stopService,
      restartService,
      probeHealth,
    });

  // ----------------------------------------------------------------
  // 步骤 3: 代码快进拉取 (git pull)
  // ----------------------------------------------------------------
  progress('pull', '拉取最新代码 (git fetch & merge --ff-only)...');
  if (!options.skipPull) {
    const isGitRepo = fs.existsSync(path.join(targetDir, '.git'));
    if (!isGitRepo) {
      return finish(false, '步骤 pull 代码快进拉取失败: 当前运行环境非 Git 仓库，无法执行 git pull');
    }

    const resolved = resolveUpgradePullTarget(targetDir, options, git);
    if ('error' in resolved) {
      return finish(false, `步骤 pull 拒绝升级：${resolved.error}`);
    }
    const dirty = git(['status', '--porcelain'], { cwd: targetDir });
    if (dirty.code !== 0 || dirty.stdout) {
      // 只报前几条脏文件：维护者要知道「去看什么」，不是要读整份 git status。
      return finish(
        false,
        `拒绝升级：${describeDirtyTree(dirty)}；请先由维护者检查并保存改动，代码未合并、服务未重启。`,
      );
    }

    const fetchRes = git(['fetch', ...resolved.fetchArgs], { cwd: targetDir, timeout: 30000 });
    if (fetchRes.code !== 0) {
      const failure = describeFetchFailure(
        fetchRes.stderr || fetchRes.stdout,
        resolved.remote,
        resolved.branch ?? 'tags',
      );
      return finish(
        false,
        `步骤 pull 代码拉取失败: git fetch ${resolved.fetchArgs.join(' ')} 未能成功\n${failure.message}`,
      );
    }

    let mergeRef = resolved.mergeRef;
    let label = resolved.label;
    if (resolved.kind === 'latest' || resolved.kind === 'tag') {
      const pinned = resolved.kind === 'tag' ? resolved.mergeRef : undefined;
      const selected = resolveRemoteStableTargetTag(targetDir, resolved.remote, pinned, git, 30000);
      if ('error' in selected) {
        return finish(
          false,
          `步骤 pull 拒绝升级：${selected.error.endsWith('。') ? selected.error : `${selected.error}。`}已保留当前代码，未执行合并或重启。`,
        );
      }
      mergeRef = selected.tag;
      label = selected.tag;
    }

    // 「当前版本」以 HEAD 的最近发版 tag 为准，工作树 package.json 只在没有 tag 时兜底：
    // 部署常带着改过版本号的定制提交，拿工作树版本当区间起点会把已经包含的版本段过滤掉。
    const currentVersion = currentReleaseTagVersion(targetDir) ?? packageVersion(targetDir);
    const inspection = inspectUpdateRef(targetDir, mergeRef, label, currentVersion, git);
    if ('error' in inspection) {
      return finish(false, `步骤 pull 拒绝升级：${inspection.error}`);
    }
    const willMerge =
      !inspection.equal &&
      !(inspection.refIsAncestor && !inspection.headIsAncestor) &&
      !inspection.ancestryError &&
      inspection.headIsAncestor &&
      inspection.commitsBehind > 0;
    if (willMerge && options.onChangelog) {
      const notes = readChangelogForRef(
        targetDir,
        mergeRef,
        currentVersion,
        inspection.version || currentVersion,
        git,
      );
      let text = notes.changelogText;
      if (!text && resolved.kind !== 'latest' && resolved.kind !== 'tag') {
        const logRes = git(['log', '--format=%h %s', '-n', '20', `HEAD..${mergeRef}`], { cwd: targetDir });
        if (logRes.code === 0 && logRes.stdout) text = logRes.stdout.trim();
      }
      options.onChangelog(text);
    }

    if (inspection.equal) {
      if (inspection.shortCommit) report.toCommit = inspection.shortCommit;
      addStep('pull', true, `已是目标 ${label}，无需拉取`);
    } else if (inspection.refIsAncestor && !inspection.headIsAncestor) {
      // HEAD already contains the target: the latest release tag, or (explicit --remote/--branch /
      // --target master) a branch tip, plus unpublished commits. Fast-forward is a no-op, so this is a
      // success on both channels; never roll back to an older tag.
      if (inspection.shortCommit) report.toCommit = headCommit(git, targetDir).slice(0, 7);
      const channel = resolved.kind === 'branch' || resolved.kind === 'master' ? 'branch' : 'stable';
      addStep('pull', true, `${noUpdateNotice(channel, label)}，未回退`);
    } else if (inspection.ancestryError) {
      return finish(false, inspection.ancestryError);
    } else {
      const mergeRes = git(['merge', '--ff-only', mergeRef], { cwd: targetDir });
      if (mergeRes.code !== 0) {
        return finish(
          false,
          `步骤 pull 代码快进合并失败: git merge --ff-only ${mergeRef} 未能快进合并\n${mergeRes.stderr || mergeRes.stdout}`,
        );
      }
      const headAfter = headCommit(git, targetDir);
      if (headAfter) report.toCommit = headAfter.slice(0, 7);
      addStep('pull', true, `代码已快进到 ${label}（${report.toCommit ?? mergeRef}）`);
    }

  } else {
    addStep('pull', true, '按参数跳过代码拉取（skipPull）');
  }

  // ----------------------------------------------------------------
  // 步骤 4: 依赖（lockfile 变了才 npm ci）
  // ----------------------------------------------------------------
  const locksAfter = lockfileFingerprints(targetDir);
  const changed = changedLockfiles(locksBefore, locksAfter);
  // `reinstalled` 说的是「依赖可能已经不是升级前那套」，不是「装完了」：只要这一步真要动依赖，回滚就得按
  // 升级前的 lockfile 兜底。装到一半失败时，前面已经装好的目录已经是新版了——`#630` 就是根装好、web 失败，
  // 根目录留在新版依赖上、回滚却整段跳过。
  report.dependencies = { reinstalled: changed.length > 0, changed, dirs: [] };
  progress('deps', changed.length > 0 ? `依赖有变化 (${changed.join(', ')})，执行 npm ci...` : '依赖无变化，跳过 npm ci');
  if (changed.length > 0) {
    // 上一次升级没删掉的旧依赖目录（还被某个进程占着）在这里顺手清一下；只清足够老的，别误删另一次正在进行的升级。
    if (platform === 'win32') {
      for (const dir of [targetDir, path.join(targetDir, 'web')]) {
        await cleanupParkedNodeModules(dir, { minAgeMs: 6 * 60 * 60 * 1000, now: now() });
      }
    }
    for (const lock of changed) {
      const dir = lock.startsWith('web/') ? path.join(targetDir, 'web') : targetDir;
      const label = lock.startsWith('web/') ? 'web' : '.';
      // 一进循环就记账（不是装好之后才记）：这棵树从这一刻起就可能不再是升级前那套，回滚必须知道它被动过。
      report.dependencies.dirs.push(label === 'web' ? 'web' : '');
      // Windows：服务进程映射着 node_modules 里的原生库（sharp 的 libvips），npm ci 就地删不掉它，必然 EPERM。
      // 先把整棵目录改名挪走，再让 npm ci 装进一个空目录（见 upgrade-deps.ts）。挪不动就照旧就地装，至少不比今天差。
      const park = platform === 'win32' ? parkNodeModules(dir, stamp) : {};
      if (park.parked) parkedDirs[path.resolve(dir)] = { parked: park.parked, restored: false };
      const ciRes = await withHeartbeat(() => command('npm', ['ci'], dir));
      if (ciRes.code !== 0) {
        // npm ci 失败时树可能已经被删了一半：把挪走的那棵原样挪回，不联网、不重装（旧服务没有重启，
        // 它自己映射着的那几个文件从头到尾没被删过）。
        const restored = park.parked ? restoreParkedNodeModules(dir, stamp, park.parked) : undefined;
        // 旧树挪回成功也**不**删这条记录：它是「本轮动过这棵树」的凭据，回滚要靠它决定去哪几个目录兜底
        // （#630：根目录装成新版、web 失败时，根目录同样被动过）。挪回成功只标记成 `restored`，回滚据此
        // 跳过那次重装——树已经在位，Windows 上就地重装还会再撞一次 EPERM。
        // 没挪回（没 park / park 失败 / restore 失败）：树可能已经被删了一半，回滚不能只退代码，否则半棵树
        // 会一直留到下一次重启才暴露（现在 `restart:false`，不会自己暴露），所以保持 `restored: false`，
        // 让回滚按升级前的 lockfile 重装一次（不是重试刚才那条命令，而是用旧 lockfile）。
        if (restored?.ok) {
          const record = parkedDirs[path.resolve(dir)];
          if (record) record.restored = true;
        }
        const failure = await rollback(`npm ci 失败 (${label}): ${ciRes.stderr || ciRes.stdout}`, {
          restoreDatabases: false,
          restart: false,
        });
        report.rollback = failure;
        return finish(
          false,
          `步骤 deps 依赖安装失败: npm ci 在 ${dir} 未通过，已中止升级并保留原 commit ${headBefore.slice(0, 7)}\n` +
            `${ciRes.stderr || ciRes.stdout}\n` +
            (restored
              ? `${restored.ok ? '升级前的依赖目录已原样挪回（未重装）' : `升级前的依赖目录没能挪回：${restored.message}`}\n`
              : '') +
            (park.note ? `（${park.note}）\n` : '') +
            failure.message,
        );
      }
      addStep(
        'deps',
        true,
        `npm ci 完成 (${label})` +
          (park.parked ? '（升级前的依赖目录已挪到一旁，新实例探活通过后删除）' : '') +
          (park.note ? `（${park.note}）` : ''),
      );
    }
  } else {
    addStep('deps', true, 'lockfile 与前一份一致，跳过 npm ci');
  }

  // ----------------------------------------------------------------
  // 步骤 5: 质量门禁检查 npm run typecheck
  // ----------------------------------------------------------------
  progress('typecheck', '执行 TypeScript 质量门禁检查 (npm run typecheck)...');
  if (!options.skipTypecheck) {
    const typecheckRes = await command('npm', ['run', 'typecheck'], targetDir);
    if (typecheckRes.code !== 0) {
      // 还没重启：代码退回旧 commit（服务本来就在跑旧代码），不留一棵半升级的树。
      if (!options.skipPull && headBefore) {
        // 还没重启：旧服务一直在跑旧代码，磁盘上的代码退回就够——不停服务、不换库（重启只会多一段没人应答的窗口）。
        report.rollback = await rollback('npm run typecheck 未通过', { restoreDatabases: false, restart: false });
      }
      return finish(
        false,
        `步骤 typecheck 质量门禁检查失败: npm run typecheck 未通过\n${typecheckRes.stderr || typecheckRes.stdout}` +
          (report.rollback ? `\n${report.rollback.message}` : ''),
      );
    }
    addStep('typecheck', true, 'npm run typecheck 通过');
  }

  // ----------------------------------------------------------------
  // 步骤 6: 编译生产前端静态资源 npm run build:web
  // ----------------------------------------------------------------
  progress('build', '编译生产前端静态资源 (npm run build:web)...');
  if (!options.skipBuild) {
    const buildRes = await command('npm', ['run', 'build:web'], targetDir);
    if (buildRes.code !== 0) {
      // 失败的构建可能已经把 public/ 清空或写了一半：退回旧代码后重新编译一次，旧服务才继续有前端可用。
      if (!options.skipPull && headBefore) {
        report.rollback = await rollback('npm run build:web 未通过', {
          restoreDatabases: false,
          restart: false,
          rebuildWeb: true,
        });
      }
      return finish(
        false,
        `步骤 build 编译前端失败: npm run build:web 未通过\n${buildRes.stderr || buildRes.stdout}` +
          (report.rollback ? `\n${report.rollback.message}` : ''),
      );
    }
    const publicIndex = path.join(targetDir, 'public/index.html');
    if (!fs.existsSync(publicIndex)) {
      return finish(false, '步骤 build 编译前端失败: public/index.html 未生成');
    }
    addStep('build', true, '前端静态资源已生成');
  }

  // ----------------------------------------------------------------
  // 步骤 7: 代码同步与生产目录适配
  // ----------------------------------------------------------------
  if (isSingleDir) {
    progress('sync', `单目录生产环境 (${targetDir})，代码与静态资源已就地就绪，跳过外部目录同步...`);
    addStep('sync', true, '单目录生产环境，跳过外部目录同步');
  } else {
    progress('sync', `代码同步，更新生产目录 (${liveDir})...`);
    // Merge master ff-only if possible
    const ffRes = git(['merge', '--ff-only', 'master'], { cwd: liveDir });
    if (ffRes.code !== 0) {
      // If ff failed, check if it's already up to date or log warning
      git(['status', '--porcelain'], { cwd: liveDir });
    }

    // Sync frontend static files
    const livePublic = path.join(liveDir, 'public');
    const isPublicSymlink = fs.existsSync(livePublic) && fs.lstatSync(livePublic).isSymbolicLink();
    if (!isPublicSymlink) {
      const srcAssets = path.join(targetDir, 'public/assets');
      const destAssets = path.join(livePublic, 'assets');
      const srcIndex = path.join(targetDir, 'public/index.html');
      const destIndex = path.join(livePublic, 'index.html');

      if (fs.existsSync(srcAssets)) {
        if (fs.existsSync(destAssets)) {
          fs.rmSync(destAssets, { recursive: true, force: true });
        }
        copyDirSync(srcAssets, destAssets);
      }
      if (fs.existsSync(srcIndex)) {
        fs.mkdirSync(livePublic, { recursive: true });
        fs.copyFileSync(srcIndex, destIndex);
      }
    }
    addStep('sync', true, `已同步到生产目录 ${liveDir}`);
  }

  // ----------------------------------------------------------------
  // 步骤 8: 平滑重启服务
  // ----------------------------------------------------------------
  progress('restart', '执行脱钩平滑重启...');
  if (!options.skipRestart) {
    // 重启调用自己抛异常（例如日志目录不可写）也必须算 restart 失败：漏出去就是报告停在 finished:false、
    // 网页永远显示「升级中」，这正是 `startDaemon` 把前置异常转成 `{ ok:false }` 想避免的那种收不了尾。
    let restartRes: { ok: boolean; message: string; stage?: RestartStage };
    try {
      restartRes = await restartService({ dataDir });
    } catch (error) {
      restartRes = { ok: false, message: `重启调用抛出异常: ${messageOf(error)}` };
    }
    if (!restartRes.ok) {
      addStep('restart', false, restartRes.message);
      const backupPaths = (report.backup?.files ?? []).map((file) => file.file);
      // 「停不下来」和「停下来但没起来」是两种现场，不能同等对待：前者旧实例还在跑（权限不足、taskkill 被拒），
      // 这时候 git reset --hard / npm ci / 覆写数据库都是在活服务身上动手；后者服务确实停着，必须回滚。
      if (restartRes.stage === 'stop') {
        return finish(
          false,
          `步骤 restart 守护进程停止失败: ${restartRes.message}\n` +
            '旧实例没有确认停止，可能仍在运行；为了不在活服务上改代码和换数据库，本次没有执行自动回滚。' +
            `磁盘上的代码是新 commit (${report.toCommit ?? '?'})，进程里可能还是旧代码，两者暂时不一致。` +
            (backupPaths.length > 0 ? `升级前备份在 ${backupPaths.join(', ')}。` : '本次没有生成备份。') +
            '请先排查它为什么停不下来（提权进程 / 端口占用 / 权限不足），手动停止后再执行 pi-bot start；' +
            `确实要退回旧版本时，再手动 git reset --hard ${headBefore.slice(0, 7)} 并恢复备份。`,
        );
      }
      // 重启失败 = 新代码在这台机器上起不来，和「探活失败」是同一类故障，而且更严重：此刻服务正停着。
      // 什么都不做就是把用户留在「停了没起来」，所以这里走和探活失败同一条回滚路径（旧 commit + 旧数据库
      // + 再重启 + 再探活）。唯一例外是这次根本没动 git（`skipPull` / 不是 git 仓库）：那时没有「旧版本」可退。
      //
      // 但 `start` 与探活失败不同：新实例**从未起来过**，升级窗口里旧服务一直在正常写 bot.db / runtime.db，
      // 那些行比升级前的备份新。所以这里只退代码，不换数据库（`restoreDatabases: false`）：换备份等于删掉
      // 用户在窗口里的真实写入，而新版本根本没碰过库。
      if (!options.skipPull && headBefore) {
        const codeOnly = restartRes.stage === 'start';
        progress('rollback', `重启失败，自动回滚到 ${headBefore.slice(0, 7)}...`);
        const rolled = await rollback(`重启失败: ${restartRes.message}`, {
          restoreDatabases: !codeOnly,
          // 构建跑过才需要重建：public/ 里是新版本的静态资源，而代码已经退回旧 commit。
          rebuildWeb: !options.skipBuild,
        });
        report.rollback = rolled;
        addStep('rollback', rolled.ok, rolled.message);
        return finish(
          false,
          `步骤 restart 守护进程重启失败: ${restartRes.message}\n` +
            `${rolled.ok ? '已自动回滚到升级前的版本' : '自动回滚未完全成功，需要手动处理'}` +
            `${codeOnly ? '（只退了代码：新实例从未起来过，升级窗口内旧服务仍在写数据库，所以没有用备份覆盖 bot.db / runtime.db）' : ''}` +
            `：${rolled.message}`,
        );
      }
      return finish(
        false,
        `步骤 restart 守护进程重启失败: ${restartRes.message}` +
          `\n代码已在新 commit (${report.toCommit ?? '?'})，服务未确认启动；` +
          (backupPaths.length > 0 ? `升级前备份在 ${backupPaths.join(', ')}。` : '本次没有生成备份。') +
          `可以手动重启服务，或 git reset --hard ${headBefore.slice(0, 7)} 后重启退回旧版本。`,
      );
    }
    addStep('restart', true, restartRes.message);
  }

  // ----------------------------------------------------------------
  // 步骤 9: 探活核验，失败自动回滚（G-3）
  // ----------------------------------------------------------------
  if (!options.skipHealthProbe) {
    progress('probe', `探活核验 (端口 ${port} /health，最多等待 ${Math.round(probeTimeoutMs / 1000)} 秒)...`);
    const probe = await waitForHealth(probeHealth, port, probeTimeoutMs, probeIntervalMs);
    report.probe = probe;
    if (!probe.ok) {
      addStep('probe', false, `探活失败: ${probe.error}`);
      progress('rollback', `探活失败，自动回滚到 ${headBefore.slice(0, 7)}...`);
      const rolled = await rollback(probe.error ?? '新版本探活失败', { rebuildWeb: !options.skipBuild });
      report.rollback = rolled;
      addStep('rollback', rolled.ok, rolled.message);
      return finish(
        false,
        `步骤 probe 探活失败，${rolled.ok ? '已自动回滚' : '自动回滚未完全成功'}：` +
          `${rolled.message}\n探活错误: ${probe.error}`,
      );
    }
    addStep('probe', true, `探活通过（${probe.attempts} 次尝试，${Math.round(probe.waitedMs / 1000)}s）`);
  }

  const version = packageVersion(targetDir);
  report.version = version;
  const notes = readUpgradeNotes(targetDir, version);
  if (notes.found) report.notes = notes;
  // 旧依赖目录留到此刻才删：新实例已经通过探活、旧进程已经死了，删得掉（进程还活着时删是 EPERM）。
  // 只删本次 stamp 的容器与 discarded：别的一次升级留下的 `.tmp-pibot-discarded-*` 可能正等人手工换回。
  const keptParked: string[] = [];
  for (const dir of [targetDir, path.join(targetDir, 'web')]) {
    keptParked.push(...(await cleanupParkedNodeModules(dir, { onlyStamps: [stamp] })).kept);
  }
  const keptNote =
    keptParked.length > 0
      ? `；注意：升级前的依赖目录仍被占用没能删除（${keptParked.join(', ')}），下次升级会再清`
      : '';
  return finish(true, `平滑升级成功并已通过健康探活 (v${version})${keptNote}`);
}
