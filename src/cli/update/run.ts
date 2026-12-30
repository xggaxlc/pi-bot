import fs from 'node:fs';
import path from 'node:path';
import { checkHttpHealth } from '../status.js';
import { restartDaemon, stopDaemon, type RestartStage } from '../daemon.js';
import {
  BACKUP_TARGETS,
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
import { execGit, findRepoRoot, headCommit, packageVersion, resolveUpdateTarget } from '../update-git.js';
import {
  executeUpgradeRollback,
  launchDetachedUpgradeProcess,
  messageOf,
  runCommand,
  waitForHealth,
} from '../update-runner.js';
import { cleanupParkedNodeModules, parkStamp } from '../upgrade-deps.js';
import type { ParkedDep } from '../upgrade-deps.js';
import { readUpgradeCheckpoint } from '../upgrade-checkpoint.js';
import {
  DEFAULT_UPGRADE_HEARTBEAT_MS,
  STALE_UPGRADE_REPORT_MS,
  defaultWarn,
  isProcessAlive,
  resolveProbeTimeoutMs,
} from './options.js';
import type { RunUpgradeOptions, UpgradeResult } from './options.js';
import { createUpgradeTracker, isValidUpgradeLogName } from './step-log.js';
import { runPullStep } from './steps-pull.js';
import { runBuildStep, runDepsStep, runSyncStep, runTypecheckStep } from './steps-build.js';

function formatVerifySummary(outcome: BackupRoundVerifyOutcome, kept?: number, removedCount?: number): string {
  const details = outcome.checked.map((c) => `${path.basename(c.file)} ${c.ok ? 'ok' : 'fail'} (${c.durationMs}ms)`);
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
 * Order is the whole insurance policy (P-h / G-3):
 *   1. 在途检查 before anything touches git.
 *   2. VACUUM INTO copy before git merge (point of no return).
 *   3. Background `PRAGMA integrity_check` overlaps pull/deps/typecheck/build/sync; `restart` awaits it.
 *      Pruning old backups waits until verification passes.
 *   4. Failed verification or health probe rolls back safely (never restoring an unverified backup).
 */
export async function runUpgrade(options: RunUpgradeOptions = {}): Promise<UpgradeResult> {
  const targetDir = findRepoRoot(options.targetDir);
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
  const probeHealth = options.probeHealth ?? checkHttpHealth;
  const restartService = options.restartService ?? ((config: { dataDir: string }) => restartDaemon(config));
  const stopService = options.stopService ?? ((config: { dataDir: string }) => stopDaemon(config));
  const notify = options.onProgress ?? (() => {});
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

  // Read prior state BEFORE writing anything.
  const priorReport = readUpgradeReport(dataDir);
  const priorCheckpoint = readUpgradeCheckpoint(dataDir);

  // Concurrency guard MUST run before touching status or log files.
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

  // Handle detached execution request after preflight passes.
  if (options.detach) {
    report.version = packageVersion(targetDir);
    try {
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
  let verifyOutcome: BackupRoundVerifyOutcome | undefined;
  let verifySettled = false;
  let verifyRecorded = false;

  const recordVerifyIfReady = (outcome: BackupRoundVerifyOutcome): void => {
    if (verifyRecorded || outcome.cancelled) return;
    verifyRecorded = true;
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
      try {
        copiedBackup = await copyDatabasesForUpgrade({
          dataDir,
          keep: options.keepBackups,
          now,
        });
        const names = copiedBackup.files.map((file) => path.basename(file.file));
        tracker.addStep(
          'backup',
          true,
          `已复制 ${names.join(', ')} → ${path.join(copiedBackup.dir)}（后台校验与后续步骤并行进行）`,
          { startedAt: backupStartedAt },
        );
      } catch (error) {
        const message = `备份失败，已中止升级（代码未改动、服务未重启）：${messageOf(error)}`;
        tracker.addStep('backup', false, message, { startedAt: backupStartedAt });
        return tracker.finish(false, message);
      }

      // Start background verification right after copy completes.
      // `report.backup` stays unset until verification passes so rollback can NEVER restore unverified files.
      verifyTask = startBackupVerification(copiedBackup, {
        verify: options.verifyBackup,
        verifyChild: options.verifyBackupChild,
        onSpawn: options.onVerifyChildSpawn,
        now,
      });
      tracker.beginBackgroundStep('verify', `后台校验 ${copiedBackup.files.length} 个备份文件 (integrity_check)`, verifyTask.startedAt);
      void verifyTask.promise.then((outcome) => {
        verifyOutcome = outcome;
        verifySettled = true;
        if (outcome.cancelled) {
          tracker.finishBackgroundStep('verify');
          tracker.logLine(`[verify] cancelled (${outcome.durationMs}ms)`);
          return;
        }
        recordVerifyIfReady(outcome);
      });
    }
  }

  const headBefore = headCommit(git, targetDir);
  if (headBefore) report.fromCommit = headBefore.slice(0, 7);
  const parkedDirs: Record<string, ParkedDep> = {};

  const runRollback = async (
    reason: string,
    opts: { restoreDatabases?: boolean; restart?: boolean; rebuildWeb?: boolean } = {},
  ): Promise<RollbackReport> => {
    const rbStartedAt = tracker.progress('rollback', `自动回滚到 ${headBefore ? headBefore.slice(0, 7) : '旧版本'}...`);
    // Double guard: never restore databases unless this run's backup actually passed verification.
    const allowRestore = opts.restoreDatabases !== false && Boolean(report.backup);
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
      restoreDatabases: allowRestore,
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
    if (!verifyTask || verifySettled || cancelledVerify) return;
    cancelledVerify = true;
    tracker.logLine('[verify] cancelling background verification after earlier step failure');
    await verifyTask.cancel();
  };
  const finishFail = async (message: string): Promise<typeof report> => {
    await ensureVerifyCancelled();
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
      const outcome = verifyOutcome ?? (await verifyTask.promise);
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
      const removed = pruneBackups(copiedBackup.dir, copiedBackup.kept);
      report.backup = { ...copiedBackup, removed };
      tracker.updateLatestStepMessage('verify', formatVerifySummary(outcome, copiedBackup.kept, removed.length));
    }

    // ----------------------------------------------------------------
    // 步骤 8: 平滑重启服务
    // ----------------------------------------------------------------
    const restartStartedAt = tracker.progress('restart', '执行脱钩平滑重启...');
    if (!options.skipRestart) {
      let restartRes: { ok: boolean; message: string; stage?: RestartStage };
      try {
        restartRes = await restartService({ dataDir });
      } catch (error) {
        restartRes = { ok: false, message: `重启调用抛出异常: ${messageOf(error)}` };
      }
      if (!restartRes.ok) {
        tracker.addStep('restart', false, restartRes.message, { startedAt: restartStartedAt });
        const backupPaths = (report.backup?.files ?? []).map((file) => file.file);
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
        if (!options.skipPull && headBefore) {
          const codeOnly = restartRes.stage === 'start';
          const rolled = await runRollback(`重启失败: ${restartRes.message}`, {
            restoreDatabases: !codeOnly,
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
