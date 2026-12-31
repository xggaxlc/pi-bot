import child_process from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parkStamp, restoreParkedNodeModules } from './upgrade-deps.js';
import type { ParkedDep } from './upgrade-deps.js';
import { resolveSpawnCommand } from './spawn-command.js';
import type { ResolveSpawnOptions } from './spawn-command.js';
import type { HealthCheckResult } from './status.js';
import type { ProbeReport, RollbackReport, UpgradeReport } from './upgrade-guard.js';
import type { execGit } from './update-git.js';

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Execute command returning promise of success/failure.
 *
 * `options` is a test seam (platform / PATH / file probe): the win32 rules of `resolveSpawnCommand` are unit
 * tested without a Windows host, and the callers in `update.ts` keep their three-argument shape.
 */
export function runCommand(
  cmd: string,
  args: string[],
  cwd: string,
  options: ResolveSpawnOptions = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      // win32: `npm` is the `npm.cmd` batch shim and `spawn('npm')` is ENOENT there (while `spawn('npm.cmd')` is
      // EINVAL: Node refuses to run a batch file without a shell). The shim decides that once, so none of the three
      // npm calls in `update.ts` grows a `platform === 'win32'` branch.
      const target = resolveSpawnCommand(cmd, args, options);
      const child = child_process.spawn(target.command, target.args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        // The upgrade runner itself runs detached (no console), so a console child would allocate a fresh, visible
        // console window; `windowsHide` keeps that window from flashing on screen.
        windowsHide: true,
        ...(target.verbatim ? { windowsVerbatimArguments: true } : {}),
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (d) => { stdout += d.toString(); });
      child.stderr?.on('data', (d) => { stderr += d.toString(); });
      child.on('close', (code) => {
        resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
      });
      child.on('error', (err) => {
        resolve({ code: 1, stdout: '', stderr: err.message });
      });
    } catch (err: unknown) {
      resolve({ code: 1, stdout: '', stderr: messageOf(err) });
    }
  });
}

/**
 * Copy directory recursively.
 */
export function copyDirSync(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Sync built frontend static assets (`public/assets` and `public/index.html`) from `targetDir` to `liveDir`.
 * Skips when `liveDir/public` is a symlink (even if dangling). Throws on copy errors or when `requireIndex`
 * is set and `targetDir/public/index.html` is missing.
 */
export function syncPublicAssets(
  targetDir: string,
  liveDir: string,
  options: { requireIndex?: boolean } = {},
): { skippedSymlink: boolean } {
  const livePublic = path.join(liveDir, 'public');
  let isPublicSymlink = false;
  try {
    isPublicSymlink = fs.lstatSync(livePublic).isSymbolicLink();
  } catch {
    isPublicSymlink = false;
  }
  if (isPublicSymlink) return { skippedSymlink: true };

  const srcAssets = path.join(targetDir, 'public/assets');
  const destAssets = path.join(livePublic, 'assets');
  const srcIndex = path.join(targetDir, 'public/index.html');
  const destIndex = path.join(livePublic, 'index.html');
  const hasSrcIndex = fs.existsSync(srcIndex);
  if (options.requireIndex && !hasSrcIndex) {
    throw new Error('重建后的 public/index.html 不存在，无法同步回部署目录');
  }

  if (fs.existsSync(srcAssets)) {
    if (fs.existsSync(destAssets)) {
      fs.rmSync(destAssets, { recursive: true, force: true });
    }
    copyDirSync(srcAssets, destAssets);
  } else if (hasSrcIndex && fs.existsSync(destAssets)) {
    fs.rmSync(destAssets, { recursive: true, force: true });
  }
  if (hasSrcIndex) {
    fs.mkdirSync(livePublic, { recursive: true });
    fs.copyFileSync(srcIndex, destIndex);
  }
  return { skippedSymlink: false };
}

/**
 * Check if systemd-run is available on Linux systems.
 */
export function hasSystemdRun(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const res = child_process.spawnSync('systemd-run', ['--version'], {
      encoding: 'utf8',
      timeout: 2000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Poll `/health` until it answers or the window closes.
 *
 * The clock here is real time on purpose: a test injects a fake `now` for timestamps, and a probe loop
 * that trusts it would spin forever.
 */
export async function waitForHealth(
  probe: (port: number, timeoutMs?: number) => Promise<HealthCheckResult>,
  port: number,
  timeoutMs: number,
  intervalMs: number,
): Promise<ProbeReport> {
  const started = Date.now();
  let attempts = 0;
  let lastError = '';
  for (;;) {
    attempts += 1;
    // A single attempt never eats the whole window: one slow answer must not hide a dead service.
    const health = await probe(port, Math.min(1500, Math.max(200, timeoutMs)));
    if (health.ok) return { ok: true, attempts, waitedMs: Date.now() - started };
    lastError = health.error ?? '服务未响应 /health';
    const elapsed = Date.now() - started;
    if (elapsed >= timeoutMs) return { ok: false, error: lastError, attempts, waitedMs: elapsed };
    await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(10, intervalMs), timeoutMs - elapsed)));
  }
}

export interface DetachedUpgradeLaunchInput {
  targetDir: string;
  liveDir: string;
  isSingleDir: boolean;
  port: number;
  dataDir: string;
  remote?: string;
  branch?: string;
  /** `latest` | `master` | `vX.Y.Z`. Used when remote/branch are not pinned. */
  target?: string;
  probeTimeoutMs?: number;
}


/** CLI flags pinned onto the detached `pi-bot upgrade --foreground` child. */
export function detachedUpgradeCliArgs(
  input: Pick<DetachedUpgradeLaunchInput, 'remote' | 'branch' | 'target' | 'probeTimeoutMs'>,
): string[] {
  const targetArgs: string[] = [];
  if (input.remote && input.branch) {
    targetArgs.push('--remote', input.remote, '--branch', input.branch);
  } else if (input.target) {
    targetArgs.push('--target', input.target);
  }
  if (input.probeTimeoutMs !== undefined) {
    const formatted =
      input.probeTimeoutMs % 1000 === 0
        ? String(input.probeTimeoutMs / 1000)
        : `${input.probeTimeoutMs}ms`;
    targetArgs.push('--probe-timeout', formatted);
  }
  return targetArgs;
}

export function launchDetachedUpgradeProcess(input: DetachedUpgradeLaunchInput): {
  pid: number | undefined;
  logFile: string;
  usedSystemdScope: boolean;
} {
  const scratchDir = path.join(input.targetDir, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logFile = path.join(scratchDir, `upgrade-${timestamp}.log`);

  const logFd = fs.openSync(logFile, 'a');
  const binScript = path.join(input.targetDir, 'bin/pi-bot.mjs');
  const targetArgs = detachedUpgradeCliArgs(input);
  let child: child_process.ChildProcess | undefined;
  let usedSystemdScope = false;

  const spawnDetached = (cmd: string, args: string[]) =>
    child_process.spawn(cmd, args, {
      cwd: input.targetDir,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      // detached 的 console 进程在 Windows 上会自己开一个新控制台，windowsHide 对它不保证生效；
      // 这里仍然传上，能隐藏的情况就隐藏（升级本身只在点「立即更新」时跑一次）。
      windowsHide: true,
      env: {
        ...process.env,
        ...(input.isSingleDir ? {} : { PI_BOT_LIVE_DIR: input.liveDir }),
        PI_BOT_PORT: String(input.port),
        PI_BOT_DATA: input.dataDir,
        PI_BOT_UPGRADE_LOG_FILE: path.basename(logFile),
      },
    });

  // Linux systemd cgroup 逃逸隔离：
  // 在 Linux 下如果检测到 systemd-run，使用 transient scope 逃逸隔离 pi-bot.service 的 cgroup
  if (hasSystemdRun()) {
    try {
      const unitName = `pibot-upgrade-${Date.now()}`;
      child = spawnDetached('systemd-run', [
        '--user',
        '--scope',
        `--unit=${unitName}`,
        // Suppress systemd-run's untimestamped "Running as unit: ..." line in upgrade-*.log.
        '--quiet',
        process.execPath,
        binScript,
        'upgrade',
        '--foreground',
        ...targetArgs,
      ]);
      usedSystemdScope = true;
    } catch {
      // fallback to regular detached spawn
    }
  }

  if (!child) {
    child = spawnDetached(process.execPath, [binScript, 'upgrade', '--foreground', ...targetArgs]);
  }

  child.unref();
  fs.closeSync(logFd);

  return {
    pid: child.pid,
    logFile,
    usedSystemdScope,
  };
}

export interface ExecuteRollbackParams {
  reason: string;
  headBefore: string;
  targetDir: string;
  liveDir: string;
  isSingleDir: boolean;
  dataDir: string;
  port: number;
  probeTimeoutMs: number;
  probeIntervalMs: number;
  report: UpgradeReport;
  /**
   * Whether the upgrade-prefix backups may overwrite `bot.db` / `runtime.db`. Default `true`.
   *
   * `false` is for the one stage where the new instance **never ran**: `restart` failed at `start`. The old service
   * kept serving (and writing) for the whole upgrade window, so its rows are newer than the backup; copying the
   * backup over them would delete real user data to "roll back" a version that never touched the database. The code
   * still goes back — that is what failed.
   */
  restoreDatabases?: boolean;
  /**
   * Node-module trees **this run** touched, keyed by the directory that owns them (absolute path). A record means
   * "the tree here may no longer be the one the old lockfile asked for", which is why the fallback `npm ci` is
   * driven by it. Only these are moved back: a `.tmp-pibot-parked-*` left behind by an earlier upgrade is not
   * "the tree before this upgrade", and restoring it over a live `node_modules` would swap in dependencies that
   * match no lockfile.
   */
  parked?: Record<string, ParkedDep>;
  /**
   * Whether the rollback restarts the service and probes it. Default `true`.
   *
   * `false` is for failures that happened **before** the pipeline ever touched the service (`npm ci`,
   * `typecheck`, `build`): the old instance ran the old code the whole time, so stopping it and starting it
   * again only adds a window where nothing is serving — plus one more way for the rollback itself to fail
   * (2026-12-04: the rollback restart could not come up on a half-wiped `node_modules`, and the service stayed
   * down). Disk code and dependencies go back; the running process was never changed.
   */
  restart?: boolean;
  /**
   * Re-run `npm run build:web` on the restored tree.
   *
   * Needed whenever the build step already ran: `public/` holds the **new** bundle while the code is back on
   * the old commit, and restarting the service does not rebuild static assets.
   */
  rebuildWeb?: boolean;
  git: typeof execGit;
  command: typeof runCommand;
  stopService: (config: { dataDir: string }) => Promise<{ ok: boolean; message: string }>;
  restartService: (config: { dataDir: string }) => Promise<{ ok: boolean; message: string }>;
  probeHealth: (port: number, timeoutMs?: number) => Promise<HealthCheckResult>;
}

/**
 * Put the tree, its dependencies and both databases back where they were (G-3).
 *
 * Called on a failed post-restart probe, and on a failing `npm ci` (which must leave the old commit).
 * Every failure inside is collected and reported with the manual steps: a rollback that half-worked is
 * worse than one that says what is still wrong.
 */
export async function executeUpgradeRollback(params: ExecuteRollbackParams): Promise<RollbackReport> {
  const {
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
    git,
    command,
    stopService,
    restartService,
    probeHealth,
  } = params;

  const result: RollbackReport = {
    attempted: true,
    ok: false,
    commit: headBefore,
    restored: [],
    message: '',
  };
  const problems: string[] = [];
  const notes: string[] = [];

  const resetTo = (dir: string, label: string): void => {
    const res = git(['reset', '--hard', headBefore], { cwd: dir, timeout: 30000 });
    if (res.code !== 0) {
      problems.push(`${label} git reset --hard ${headBefore} 失败: ${res.stderr || res.stdout || '未知错误'}`);
      return;
    }
    notes.push(`${label}已退回 ${headBefore.slice(0, 7)}`);
  };

  if (!headBefore) {
    problems.push('升级前没有记下 commit（不是 git 仓库？），无法自动回滚');
  } else {
    resetTo(targetDir, '代码');
    if (!isSingleDir) resetTo(liveDir, `部署目录 ${liveDir}`);
  }

  // Dependencies: on Windows the pre-upgrade tree was parked beside the live one (see upgrade-deps.ts), so
  // putting it back is a rename — no network, no reinstall, and it is exactly the set the old lockfile asked
  // for. `npm ci` stays as the fallback for the platforms that install in place and therefore have nothing parked.
  const restoredDepDirs = new Set<string>();
  const restoreFailures = new Map<string, string>();
  const parkedDirs = params.parked ?? {};
  for (const [dir, label] of [
    [targetDir, '.'],
    [path.join(targetDir, 'web'), 'web'],
  ] as const) {
    const recorded = parkedDirs[path.resolve(dir)];
    if (!recorded) continue;
    if (recorded.restored) {
      // 这次升级自己在 deps 步骤里就把旧树挪回原位了（`npm ci` 失败、rename 成功，#630）。现役的就是升级前
      // 那套：既没有再挪的东西，也没有要装的东西——就地重装只会白跑一轮，Windows 上还会再撞一次 EPERM。
      notes.push(`依赖已原样挪回 (${label}，未重装)`);
      restoredDepDirs.add(path.resolve(dir));
      continue;
    }
    // 旧树被外力移走（杀软隔离 / 人工清理）：没法挪回，交给下面的 `npm ci` 兜底。
    if (!fs.existsSync(recorded.parked)) continue;
    const restored = restoreParkedNodeModules(dir, parkStamp(Date.now()), recorded.parked);
    if (restored.ok) {
      notes.push(`依赖已原样挪回 (${label}，未重装)`);
      // Only a tree that really came back may skip the `npm ci` fallback below; a failed rename leaves the
      // directory short of dependencies, and skipping the reinstall there would turn a bad rollback into a broken one.
      restoredDepDirs.add(path.resolve(dir));
    } else {
      // 先记下，不直接当 problem：下面 `npm ci` 兜底成功的话，这只是「换了种方式恢复」，不是残留故障。
      restoreFailures.set(path.resolve(dir), `${label}: ${restored.message}`);
    }
  }
  if (report.dependencies?.reinstalled) {
    for (const dir of report.dependencies.dirs) {
      const absolute = dir ? path.join(targetDir, dir) : targetDir;
      if (restoredDepDirs.has(path.resolve(absolute))) continue;
      const res = await command('npm', ['ci'], absolute);
      if (res.code !== 0) {
        problems.push(`重装旧依赖失败 (${dir || '.'}): ${res.stderr || res.stdout}`);
      } else {
        const failedRestore = restoreFailures.get(path.resolve(absolute));
        if (failedRestore) {
          notes.push(`旧依赖目录没能挪回（${failedRestore}），已按旧 lockfile 重装 (${dir || '.'})`);
          restoreFailures.delete(path.resolve(absolute));
        } else {
          notes.push(`已按旧 lockfile 重装依赖 (${dir || '.'})`);
        }
      }
    }
  }
  // 没有兜底成功的 restore 失败仍然是问题：那棵旧树（或它所在的位置）需要人工确认。
  for (const [dir, message] of restoreFailures) problems.push(`恢复升级前的依赖失败（${dir}）: ${message}`);

  // `public/` holds whatever the last build wrote. Once the code is back on the old commit those assets belong
  // to a version that is no longer installed, and restarting the service does not rebuild them.
  let webRestoreFailed = false;
  if (params.rebuildWeb) {
    const res = await command('npm', ['run', 'build:web'], targetDir);
    if (res.code !== 0) {
      webRestoreFailed = true;
      problems.push(`回滚后重新编译前端失败: ${res.stderr || res.stdout}`);
    } else {
      notes.push('已按回滚后的代码重新编译前端静态资源');
      if (!isSingleDir) {
        try {
          const synced = syncPublicAssets(targetDir, liveDir, { requireIndex: true });
          if (synced.skippedSymlink) {
            notes.push(`部署目录 ${liveDir}/public 是符号链接，无需同步前端静态资源`);
          } else {
            notes.push(`已将回滚后的前端静态资源同步回部署目录 ${liveDir}`);
          }
        } catch (error) {
          webRestoreFailed = true;
          problems.push(`回滚后同步前端静态资源到部署目录 ${liveDir} 失败: ${messageOf(error)}`);
        }
      }
    }
  }

  // The database files must not be swapped under a live process, and a stale `-wal` next to a
  // restored image is a corrupt database: stop, move the journals aside, then copy.
  if (params.restoreDatabases === false) {
    // `restart` at `start` and every failure **before** the restart step get here: the replacement never ran, so
    // the databases are the ones the **old** service kept writing during the upgrade window. Overwriting them with
    // the pre-upgrade image would throw those rows away, and there is nothing to undo: the new code never opened a
    // database. Code only, no stop, no copy.
    notes.push(
      '只回退代码：新实例从未起来过（或这次失败发生在重启之前），升级窗口内旧服务仍在往数据库写入，' +
        '所以没有用升级前的备份覆盖它们',
    );
  } else {
    const stopRes = await stopService({ dataDir });
    if (!stopRes.ok) {
      problems.push(`停止服务失败（数据库文件可能仍被占用）: ${stopRes.message}`);
      // 活进程还握着 `runtime.db` 的句柄：这时覆写只会换来半个事务的库（或者干脆 EBUSY）。保留现状 + 手动
      // 步骤比「写一半」好，所以停不下来就跳过数据库恢复（这也是 `restart` 阶段失败的现场，见 `update.ts`）。
      notes.push('服务没有确认停止，已跳过数据库覆写（避免在活服务上换库）');
    } else {
      for (const file of report.backup?.files ?? []) {
        const target = path.join(dataDir, file.target);
        try {
          for (const suffix of ['-wal', '-shm']) {
            const journal = `${target}${suffix}`;
            if (fs.existsSync(journal)) fs.renameSync(journal, `${journal}.rolled-back-${Date.now()}`);
          }
          // Plugin databases live in a subdirectory (`plugin-data/feishu/feishu.db`); make sure it still exists.
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.copyFileSync(file.file, target);
          result.restored.push(target);
          notes.push(`已恢复 ${file.target}`);
        } catch (error) {
          problems.push(`恢复 ${file.target} 失败: ${messageOf(error)}`);
        }
      }
    }
    if ((report.backup?.files.length ?? 0) === 0) notes.push('本次升级没有生成备份，数据库未改动');
  }

  if (params.restart === false) {
    // The service was never stopped, so there is nothing to start and nothing to probe: the process in memory
    // is still the version that was running before this upgrade attempt.
    notes.push(
      '没有重启服务：磁盘上的代码与依赖已退回，运行中的进程仍是升级前的版本。' +
        '（依赖目录在安装窗口内被挪开过，进程若在那段时间懒加载新模块会缺文件——需要重启一次确认）',
    );
  } else {
    const restartRes = await restartService({ dataDir });
    if (!restartRes.ok) problems.push(`回滚后重启失败: ${restartRes.message}`);
    else notes.push('已重启服务');

    const probe = await waitForHealth(probeHealth, port, probeTimeoutMs, probeIntervalMs);
    // The rollback's own probe lives on the rollback report: `UpgradeReport.probe` keeps the failure that
    // *caused* the rollback, otherwise the dialog would show 「探活通过」 for a version that never came up.
    result.probe = probe;
    if (probe.ok) notes.push('回滚后探活通过');
    else problems.push(`回滚后探活仍失败: ${probe.error}`);
  }

  result.ok = problems.length === 0;
  if (result.ok) {
    result.message = `已回滚到 ${headBefore.slice(0, 7)}（原因：${reason}）。${notes.join('；')}`;
  } else {
    // A backup file's flat name differs from its data-dir target (`plugin-data-feishu-feishu-<stamp>.db` vs
    // `plugin-data/feishu/feishu.db`), so the manual steps show both sides of each copy.
    const backupPairs = (report.backup?.files ?? []).map((file) => `${file.file} → ${path.join(dataDir, file.target)}`);
    const dbStep =
      params.restoreDatabases === false
        ? '② 数据库没有被改动，不需要恢复；'
        : `② 停服务后删除 ${dataDir} 下的 *-wal / *-shm，` +
          (backupPairs.length > 0
            ? `再把备份文件复制回原位置：${backupPairs.join('，')}`
            : '（本次没有备份，无法恢复数据库）') +
          '；';
    const serviceStep =
      params.restart === false
        ? '③ 确认服务仍在运行（本次回滚没有重启它，但依赖目录在安装窗口内被挪开过）。'
        : '③ 重启服务并确认 /health 恢复。';
    const webStep = webRestoreFailed
      ? `④ 前端静态资源不在 git 跟踪内（git reset 不会恢复）：请在 ${targetDir} 确认代码已退回后执行 npm run build:web` +
        `${isSingleDir ? '' : `，再将 ${targetDir}/public 下的 index.html 与 assets 手动同步到 ${liveDir}/public`}。`
      : '';
    result.message =
      `自动回滚未完全成功，需要手动处理：${problems.join('；')}。\n` +
      `手动步骤：① 在 ${targetDir} 执行 git reset --hard ${headBefore || '<升级前的 commit>'}` +
      `${isSingleDir ? '' : `，并在 ${liveDir} 做同样的事`}；` +
      dbStep +
      serviceStep +
      webStep;
  }
  return result;
}
