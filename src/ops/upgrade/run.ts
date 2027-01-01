import fs from 'node:fs';
import path from 'node:path';
// Daemon/status/backup-space/backup-inventory hooks are injected by CLI facade (src/cli/update/run.ts).
import {
  BACKUP_TARGETS,
  backupStamp,
  checkInFlightWork,
  copyDatabasesForUpgrade,
  formatInFlightReport,
  pruneBackups,
  readUpgradeNotes,
  readUpgradeReport,
  resolveBackupTargets,
  resolveDataDir,
  startBackupVerification,
} from '../upgrade-guard.js';
import type {
  BackupReport,
  BackupRoundVerifyOutcome,
  BackupVerifyTask,
  RollbackReport,
} from '../upgrade-guard.js';
import { execGit, findRepoRoot, headCommit, packageVersion, resolveUpdateTarget } from '../update-git/index.js';
import {
  executeUpgradeRollback,
  launchDetachedUpgradeProcess,
  messageOf,
  runCommand,
  waitForHealth,
} from './runner.js';
import { cleanupParkedNodeModules, parkStamp } from './deps.js';

import type { ParkedDep } from './deps.js';
import { readUpgradeCheckpoint } from './checkpoint.js';
import {
  DEFAULT_UPGRADE_HEARTBEAT_MS,
  REQUIRED_UPGRADE_HOOKS,
  STALE_UPGRADE_REPORT_MS,
  defaultWarn,
  formatUpgradeCopyFailure,
  isProcessAlive,
  resolveProbeTimeoutMs,
} from './options.js';
import type { RestartStage, RunUpgradeOptions, UpgradeResult } from './options.js';
import { createUpgradeTracker, formatLogDuration, isValidUpgradeLogName } from './step-log.js';
import { runPullStep } from './steps-pull.js';
import { runBuildStep, runDepsStep, runSyncStep, runTypecheckStep } from './steps-build.js';

function formatVerifySummary(outcome: BackupRoundVerifyOutcome, kept?: number, removedCount?: number): string {
  const details = outcome.checked.map(
    (c) => `${path.basename(c.file)} ${c.ok ? 'ok' : 'fail'} (${formatLogDuration(c.durationMs)})`,
  );
  if (!outcome.ok) {
    return `${outcome.error ?? '备份校验失败'}${details.length > 0 ? `\n${details.join('，')}` : ''}`;
  }
  const retention =
    kept !== undefined
      ? `；保留最近 ${kept} 份${removedCount ? `，本次清理旧备份 ${removedCount} 个` : ''}`
      : '';
  return `integrity_check ok${retention}${details.length > 0 ? `\n${details.join('，')}` : ''}`;
}

/**
 * Run smooth automated upgrade pipeline.
 *
 * Order is the whole insurance policy (P-h / G-3), and it has to stay this way:
 *
 *   1. **在途检查** before anything touches git: a restart interrupts every non-terminal harness task.
 *   2. **VACUUM INTO 复制** before the merge: the call that changes the code is the point of no return.
 *   3. **后台 `PRAGMA integrity_check`** overlaps `pull` / `deps` / `typecheck` / `build` / `sync`; `restart`
 *      awaits it, and old backups are pruned only after verification passes.
 *   4. **lockfile 变化才 npm ci**: a lockfile change means the new code needs different dependencies.
 *   5. **校验或探活失败自动回滚**: never restore an unverified backup; probe failure rolls back to the
 *      pre-upgrade commit, restores databases when backed up, restarts, and probes again.
 *
 * Both entry points land here — `pi-bot upgrade` (CLI) and `POST /api/system/upgrade` (web) — so the
 * gate cannot be bypassed by picking the other door.
 */
export async function runUpgrade(options: RunUpgradeOptions = {}): Promise<UpgradeResult> {
  // Fail-closed before any side effect (no status write, no preflight query, no git/fetch):
  // ops layer never substitutes disk-space gate skips, no-op markers or fake service callbacks.
  const missingHooks = REQUIRED_UPGRADE_HOOKS.filter((name) => typeof options[name] !== 'function');
  if (missingHooks.length > 0) {
    throw new Error(
      `runUpgrade 缺少必需回调注入：${missingHooks.join('、')}。` +
        'ops 层不提供跳过空间门/空标记/假探活重启等默认值，请通过完整注入的 CLI 包装器（src/cli/update/run.ts）调用。',
    );
  }
  const targetDir = findRepoRoot(options.targetDir);
  // 仅当 options.liveDir 显式传入或 process.env.PI_BOT_LIVE_DIR 显式设置，且该目录真实存在时，才视为独立 live worktree
  const explicitLiveDir =
    options.liveDir ?? (process.env.PI_BOT_LIVE_DIR ? path.resolve(process.env.PI_BOT_LIVE_DIR) : undefined);
  const isSingleDir =
    !explicitLiveDir || !fs.existsSync(explicitLiveDir) || path.resolve(explicitLiveDir) === path.resolve(targetDir);
  const liveDir = isSingleDir ? targetDir : path.resolve(explicitLiveDir!);
  const port = options.port ?? Number(process.env.PI_BOT_PORT ?? 3210);
  const dataDir = resolveDataDir(options.dataDir);
  const now = options.now ?? Date.now;
  const git = options.execGit ?? execGit;
  const command = options.runCommand ?? runCommand;
  const probeHealth = options.probeHealth!;
  const restartService = options.restartService!;
  const stopService = options.stopService!;
  const prepareBackupGate = options.prepareBackupGate!;
  const cleanupStampFiles = options.cleanupStampFiles!;
  const markVerifiedBackup = options.markVerifiedBackup!;
  const markFailedBackup = options.markFailedBackup!;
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
  const platform = options.platform ?? process.platform;
  const stamp = parkStamp(now());
  const writeStatus = options.writeStatus !== false;
  const writeLog = options.writeLog ?? writeStatus;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_UPGRADE_HEARTBEAT_MS;

  // ----------------------------------------------------------------
  // 上一次升级的现场（必须在第一次 `persist()` 之前读）
  // ----------------------------------------------------------------
  // 「断电自愈」要判断的是**上一次**升级有没有在合并 / 装依赖中途被打断，所以证据必须在本次升级写下任何东西
  // 之前取走：`progress()` 一调用就会把 `current` 与 `fromCommit` 覆盖成本次的值，此后读到的都是自己（这正是
  // 并发守卫那段注释里记的同一个坑）。
  //
  // 两个来源缺一不可：`upgrade-status.json` 是**旧版本留下的现场**（本版本之前没有断点标记），断点标记
  // （`upgrade-checkpoint.ts`）是**本版本自己的账**，它只由对应步骤清，比报告耐得住「先被拒两次再重试」。
  const priorReport = readUpgradeReport(dataDir);
  const priorCheckpoint = readUpgradeCheckpoint(dataDir);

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
    const running = priorReport;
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
        ok: false,
        finished: true,
        startedAt: now(),
        finishedAt: now(),
        pid: process.pid,
        steps: [],
        message:
          `上一次升级还在进行中（PID ${running.pid}，开始于 ${new Date(running.startedAt).toISOString()}），` +
          '两个升级同时改同一棵树会把代码、依赖与数据库搅乱，所以本次不启动。' +
          '请等它结束（进度见「升级进度」）；确认它已经卡死时，先结束那个进程再重试。',
      };
    }
  }

  const inheritedLog = process.env.PI_BOT_UPGRADE_LOG_FILE;
  // 读取后立刻清除：非 systemd 部署时，升级拉起的新服务会继承它，后续前台执行 `pi-bot upgrade` 会写进旧日志。
  delete process.env.PI_BOT_UPGRADE_LOG_FILE;
  const tracker = createUpgradeTracker({
    targetDir,
    dataDir,
    now,
    writeStatus,
    // For detached launcher itself, `launchDetachedUpgradeProcess` creates the log file the child will write to.
    writeLog: options.detach ? false : writeLog,
    heartbeatMs,
    notify,
    existingLogFile: !options.detach && isValidUpgradeLogName(inheritedLog) ? inheritedLog : undefined,
    headerInfo: `target=${options.target ?? options.branch ?? 'latest'}, port=${port}`,
  });
  const { report } = tracker;

  // ----------------------------------------------------------------
  // 步骤 1: 在途工作检查（前置闸门，必须早于 git fetch）
  // ----------------------------------------------------------------
  if (!options.skipPreflight) {
    const preflightStartedAt = tracker.progress(
      'preflight',
      '检查在途工作（harness 任务非终态：running / waiting / sleeping 都算）...',
    );
    const inFlight = checkInFlightWork({ dataDir });
    report.inFlight = inFlight;
    if (inFlight.blocked) {
      const lines = formatInFlightReport(inFlight);
      tracker.addStep('preflight', false, lines.join('\n'), { startedAt: preflightStartedAt });
      return tracker.finish(false, `拒绝升级：${lines.join('\n')}`);
    }
    const preflightMsg = inFlight.error
      ? `⚠️ ${inFlight.message}（原因：${inFlight.error}）`
      : inFlight.message;
    if (inFlight.error) tracker.progress('preflight', preflightMsg, { keepStart: true });
    tracker.addStep('preflight', true, preflightMsg, { startedAt: preflightStartedAt });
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
      tracker.setLogFile(path.basename(launched.logFile));
      const scopeInfo = launched.usedSystemdScope ? ' (systemd transient scope)' : '';
      const launchMessage =
        `平滑升级任务已脱钩在后台启动 (PID: ${launched.pid}${scopeInfo})，日志路径: ${launched.logFile}；` +
        '合并前的在途复核、数据库备份与探活回滚都在后台进程里继续，结果见「升级进度」';
      // 落盘的 upgrade-status.json 必须保持 finished: false，避免前端轮询在子进程写下第一步之前误判为已完成。
      report.current = 'preflight';
      report.message = launchMessage;
      tracker.persist();
      return { ...report, ok: true };
    } catch (err: unknown) {
      return tracker.finish(false, `脱钩启动平滑升级失败: ${messageOf(err)}`);
    }
  }

  // ----------------------------------------------------------------
  // 步骤 2: 自动备份（仅 VACUUM INTO 复制，必须早于 git merge）
  // ----------------------------------------------------------------
  const backupStartedAt = tracker.progress(
    'backup',
    `备份数据库到 ${path.join(dataDir, 'backups')} (VACUUM INTO)...`,
  );
  const stateTargets = resolveBackupTargets(dataDir).filter((target) => fs.existsSync(path.join(dataDir, target)));
  let copiedBackup: BackupReport | undefined;
  let verifyTask: BackupVerifyTask | undefined;
  let verifyDonePromise: Promise<BackupRoundVerifyOutcome> | undefined;
  let verifyOutcome: BackupRoundVerifyOutcome | undefined;
  let verifySettled = false;
  let verifyRecorded = false;

  const recordVerifyIfReady = (outcome: BackupRoundVerifyOutcome): void => {
    if (verifyRecorded || outcome.cancelled) return;
    verifyRecorded = true;
    if (!outcome.ok && copiedBackup) {
      markFailedBackup(dataDir, copiedBackup.stamp);
    }
    tracker.addStep('verify', outcome.ok, formatVerifySummary(outcome), {
      startedAt: outcome.startedAt,
      finishedAt: outcome.finishedAt,
      durationMs: outcome.durationMs,
    });
  };

  if (!options.skipBackup) {
    if (stateTargets.length === 0) {
      tracker.addStep(
        'backup',
        true,
        `数据目录 ${dataDir} 里还没有数据库（${BACKUP_TARGETS.join(' / ')} 或 plugin-data/*/*.db），跳过备份`,
        { startedAt: backupStartedAt },
      );
    } else {
      // 空间门在复制与任何 git 命令之前：不够且全删可清理旧备份仍不够时不删任何备份、直接中止。
      const gate = await prepareBackupGate({
        dataDir,
        targets: stateTargets,
        ...(options.keepBackups !== undefined ? { keepBackups: options.keepBackups } : {}),
        ...(options.statfs ? { statfs: options.statfs } : {}),
      });
      for (const line of gate.logLines) tracker.logLine(line);
      if (!gate.ok) {
        tracker.addStep('backup', false, gate.message, { startedAt: backupStartedAt });
        return tracker.finish(false, gate.message);
      }
      // 只取一次时钟固定本轮 stamp：复制内部与失败清理共用同一 stamp，绝不重新生成。
      const roundNowMs = now();
      const roundStamp = backupStamp(roundNowMs);
      try {
        // 大库慢盘时 VACUUM INTO 复制可能超过前端 10 分钟的 STALL 窗口：复制期间持续落心跳。
        copiedBackup = await tracker.withHeartbeat(() =>
          copyDatabasesForUpgrade({
            dataDir,
            targets: stateTargets,
            keep: gate.keep,
            now: () => roundNowMs,
            ...(options.vacuum ? { vacuum: options.vacuum } : {}),
          }),
        );
      } catch (error) {
        // copyDatabasesForUpgrade 未返回 report 时拿不到别的 stamp；roundStamp 就是本轮传入 now 算出的真实 stamp。
        const cleaned = cleanupStampFiles(path.join(dataDir, 'backups'), roundStamp);
        for (const name of cleaned) tracker.logLine(`[backup] 清理本轮失败残留文件 ${name}（stamp ${roundStamp}）`);
        const message = formatUpgradeCopyFailure(error, cleaned, roundStamp);
        tracker.addStep('backup', false, message, { startedAt: backupStartedAt });
        return tracker.finish(false, message);
      }
      const names = copiedBackup.files.map((file) => path.basename(file.file));
      tracker.addStep(
        'backup',
        true,
        `已复制 ${names.join(', ')} → ${path.join(copiedBackup.dir)}（后台校验与后续步骤并行进行）${gate.stepNote}`,
        { startedAt: backupStartedAt },
      );

      // Start background verification right after copy completes.
      // `report.backup` stays unset until verification passes so rollback can NEVER restore unverified files.
      verifyTask = startBackupVerification(copiedBackup, {
        verify: options.verifyBackup,
        verifyChild: options.verifyBackupChild,
        onSpawn: options.onVerifyChildSpawn,
        now,
      });
      tracker.beginBackgroundStep('verify', `后台校验 ${copiedBackup.files.length} 个备份文件 (integrity_check)`, verifyTask.startedAt);
      verifyDonePromise = verifyTask.promise.then((outcome) => {
        verifyOutcome = outcome;
        verifySettled = true;
        if (outcome.cancelled) {
          tracker.finishBackgroundStep('verify');
          tracker.logLine(`[verify] cancelled (${formatLogDuration(outcome.durationMs)})`);
          return outcome;
        }
        recordVerifyIfReady(outcome);
        return outcome;
      });
    }
  }

  const headBefore = headCommit(git, targetDir);
  if (headBefore) report.fromCommit = headBefore.slice(0, 7);
  // 本次升级挪开的依赖目录（绝对路径 → 挪到哪）。回滚只恢复这里记录的：上一次升级残留的 `.tmp-pibot-parked-*`
  // 不是「这次升级前的树」，拿它覆盖 node_modules 会换上一套与当前 lockfile 无关的依赖。
  const parkedDirs: Record<string, ParkedDep> = {};

  const runRollback = async (
    reason: string,
    opts: { restoreDatabases?: boolean; restart?: boolean; rebuildWeb?: boolean } = {},
  ): Promise<RollbackReport> => {
    const rbStartedAt = tracker.progress('rollback', `自动回滚到 ${headBefore ? headBefore.slice(0, 7) : '旧版本'}...`);
    const rolled = await executeUpgradeRollback({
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
      restoreDatabases: opts.restoreDatabases,
      restart: opts.restart,
      rebuildWeb: opts.rebuildWeb,
      parked: parkedDirs,
      git,
      command,
      stopService,
      restartService,
      probeHealth,
    });
    report.rollback = rolled;
    tracker.addStep('rollback', rolled.ok, rolled.message, { startedAt: rbStartedAt });
    return rolled;
  };

  let cancelledVerify = false;
  const ensureVerifyCancelled = async (): Promise<void> => {
    if (!verifyTask) return;
    if (!verifySettled && !cancelledVerify) {
      cancelledVerify = true;
      tracker.logLine('[verify] cancelling background verification after earlier step failure');
      await verifyTask.cancel();
    }
    if (verifyDonePromise) {
      await verifyDonePromise;
    }
  };
  const cleanupBackupOnEarlyFailure = (outcome: BackupRoundVerifyOutcome | undefined): void => {
    if (!copiedBackup) return;
    if (outcome?.cancelled) {
      // 未通过/未完成的校验副本没有保留价值（代码已退回、数据库未动）：只删本次复制的文件，不动旧备份。
      let removedCount = 0;
      for (const entry of copiedBackup.files) {
        try {
          fs.rmSync(entry.file, { force: true });
          removedCount += 1;
        } catch (error) {
          tracker.logLine(
            `[backup] failed to remove cancelled backup ${path.basename(entry.file)}: ${messageOf(error)}`,
          );
        }
      }
      tracker.logLine(
        `[backup] removed ${removedCount}/${copiedBackup.files.length} unverified backup file(s) after cancelled verify`,
      );
    } else if (outcome?.ok) {
      // Marker first, then prune: space protection must see this verified set before old backups go.
      markVerifiedBackup(dataDir, copiedBackup.stamp);
      const removed = pruneBackups(copiedBackup.dir, copiedBackup.kept);
      report.backup = { ...copiedBackup, removed };
      tracker.updateLatestStepMessage('verify', formatVerifySummary(outcome, copiedBackup.kept, removed.length));
    }
    // 校验已明确失败（!ok && !cancelled）：保留副本供排查，不清理旧备份。
  };
  const finishFail = async (message: string): Promise<typeof report> => {
    await ensureVerifyCancelled();
    cleanupBackupOnEarlyFailure(verifyOutcome);
    return tracker.finish(false, message);
  };

  try {
    // ----------------------------------------------------------------
    // 步骤 3: 拉取代码（与后台 verify 并行）
    // ----------------------------------------------------------------
    const pullOutcome = runPullStep({
      targetDir,
      dataDir,
      headBefore,
      options,
      git,
      now,
      priorReport,
      priorCheckpoint,
      tracker,
    });
    if (!pullOutcome.ok) return await finishFail(pullOutcome.message);

    // ----------------------------------------------------------------
    // 步骤 4: 依赖安装（与后台 verify 并行）
    // ----------------------------------------------------------------
    const depsOutcome = await runDepsStep({
      targetDir,
      dataDir,
      headBefore,
      platform,
      stamp,
      locksBefore: pullOutcome.locksBefore,
      effectiveCheckpoint: pullOutcome.effectiveCheckpoint,
      parkedDirs,
      command,
      now,
      tracker,
      runRollback,
    });
    if (!depsOutcome.ok) return await finishFail(depsOutcome.message);

    // ----------------------------------------------------------------
    // 步骤 5: 类型检查（与后台 verify 并行）
    // ----------------------------------------------------------------
    const typecheckOutcome = await runTypecheckStep({
      targetDir,
      headBefore,
      options,
      command,
      tracker,
      runRollback,
    });
    if (!typecheckOutcome.ok) return await finishFail(typecheckOutcome.message);

    // ----------------------------------------------------------------
    // 步骤 6: 前端构建（与后台 verify 并行）
    // ----------------------------------------------------------------
    const buildOutcome = await runBuildStep({
      targetDir,
      headBefore,
      options,
      command,
      tracker,
      runRollback,
    });
    if (!buildOutcome.ok) return await finishFail(buildOutcome.message);

    // ----------------------------------------------------------------
    // 步骤 7: 代码同步与部署目录适配（与后台 verify 并行）
    // ----------------------------------------------------------------
    const syncOutcome = runSyncStep({ targetDir, liveDir, isSingleDir, git, tracker });
    if (!syncOutcome.ok) return await finishFail(syncOutcome.message);

    // ----------------------------------------------------------------
    // 同步闸门: restart 前必须等后台校验完成并全部通过；通过后才 prune 旧备份
    // ----------------------------------------------------------------
    if (verifyTask && copiedBackup) {
      if (!verifySettled) {
        tracker.progress('verify', '等待后台备份校验完成...', { keepStart: true });
      }
      // 大库慢盘时等待后台校验完成可能超过前端 10 分钟的 STALL 窗口：等待期间持续落心跳。
      const outcome = verifyOutcome ?? (await tracker.withHeartbeat(() => verifyDonePromise!));
      verifySettled = true;
      recordVerifyIfReady(outcome);
      if (!outcome.ok) {
        const failReason = outcome.error ?? '备份校验失败';
        const keptFiles = copiedBackup.files.map((file) => path.basename(file.file)).join(', ');
        let rolled: RollbackReport | undefined;
        if (!options.skipPull && headBefore) {
          rolled = await runRollback(failReason, {
            restoreDatabases: false,
            restart: false,
            rebuildWeb: !options.skipBuild,
          });
        }
        return tracker.finish(
          false,
          `备份校验失败，已中止升级（未重启服务、未清理旧备份、未使用未通过校验的备份覆盖数据库）：${failReason}` +
            (keptFiles ? `\n保留待排查副本: ${keptFiles}` : '') +
            (rolled ? `\n${rolled.message}` : ''),
        );
      }
      markVerifiedBackup(dataDir, copiedBackup.stamp);
      const removed = pruneBackups(copiedBackup.dir, copiedBackup.kept);
      report.backup = { ...copiedBackup, removed };
      tracker.updateLatestStepMessage('verify', formatVerifySummary(outcome, copiedBackup.kept, removed.length));
    }

    // ----------------------------------------------------------------
    // 步骤 8: 平滑重启服务
    // ----------------------------------------------------------------
    const restartStartedAt = tracker.progress('restart', '执行脱钩平滑重启...');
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
        tracker.addStep('restart', false, restartRes.message, { startedAt: restartStartedAt });
        const backupPaths = (report.backup?.files ?? []).map((file) => file.file);
        // 「停不下来」和「停下来但没起来」是两种现场，不能同等对待：前者旧实例还在跑（权限不足、taskkill 被拒），
        // 这时候 git reset --hard / npm ci / 覆写数据库都是在活服务身上动手；后者服务确实停着，必须回滚。
        if (restartRes.stage === 'stop') {
          return tracker.finish(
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
          const rolled = await runRollback(`重启失败: ${restartRes.message}`, {
            restoreDatabases: !codeOnly,
            // 构建跑过才需要重建：public/ 里是新版本的静态资源，而代码已经退回旧 commit。
            rebuildWeb: !options.skipBuild,
          });
          return tracker.finish(
            false,
            `步骤 restart 守护进程重启失败: ${restartRes.message}\n` +
              `${rolled.ok ? '已自动回滚到升级前的版本' : '自动回滚未完全成功，需要手动处理'}` +
              `${codeOnly ? `（只退了代码：新实例从未起来过，升级窗口内旧服务仍在写数据库，所以没有用备份覆盖 ${(report.backup?.files ?? []).map((file) => file.target).join(' / ') || BACKUP_TARGETS.join(' / ')}）` : ''}` +
              `：${rolled.message}`,
          );
        }
        return tracker.finish(
          false,
          `步骤 restart 守护进程重启失败: ${restartRes.message}` +
            `\n代码已在新 commit (${report.toCommit ?? '?'})，服务未确认启动；` +
            (backupPaths.length > 0 ? `升级前备份在 ${backupPaths.join(', ')}。` : '本次没有生成备份。') +
            `可以手动重启服务，或 git reset --hard ${headBefore.slice(0, 7)} 后重启退回旧版本。`,
        );
      }
      tracker.addStep('restart', true, restartRes.message, { startedAt: restartStartedAt });
    }

    // ----------------------------------------------------------------
    // 步骤 9: 探活核验，失败自动回滚（G-3）
    // ----------------------------------------------------------------
    if (!options.skipHealthProbe) {
      const probeStartedAt = tracker.progress(
        'probe',
        `探活核验 (端口 ${port} /health，最多等待 ${Math.round(probeTimeoutMs / 1000)} 秒)...`,
      );
      const probe = await waitForHealth(probeHealth, port, probeTimeoutMs, probeIntervalMs);
      report.probe = probe;
      if (!probe.ok) {
        tracker.addStep('probe', false, `探活失败: ${probe.error}`, { startedAt: probeStartedAt });
        const rolled = await runRollback(probe.error ?? '新版本探活失败', { rebuildWeb: !options.skipBuild });
        return tracker.finish(
          false,
          `步骤 probe 探活失败，${rolled.ok ? '已自动回滚' : '自动回滚未完全成功'}：` +
            `${rolled.message}\n探活错误: ${probe.error}`,
        );
      }
      tracker.addStep('probe', true, `探活通过（${probe.attempts} 次尝试，${Math.round(probe.waitedMs / 1000)}s）`, {
        startedAt: probeStartedAt,
      });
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
    return tracker.finish(true, `平滑升级成功并已通过健康探活 (v${version})${keptNote}`);
  } finally {
    await ensureVerifyCancelled();
  }
}
