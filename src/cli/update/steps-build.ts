import fs from 'node:fs';
import path from 'node:path';
import {
  changedLockfiles,
  lockfileFingerprints,
  type LockfileFingerprints,
  type RollbackReport,
} from '../upgrade-guard.js';
import type { execGit } from '../update-git.js';
import { copyDirSync, messageOf, type runCommand } from '../update-runner.js';
import {
  cleanupParkedNodeModules,
  parkNodeModules,
  restoreParkedNodeModules,
  type ParkedDep,
} from '../upgrade-deps.js';
import {
  clearUpgradeCheckpoint,
  interruptedDependencyDirs,
  writeUpgradeCheckpoint,
  type UpgradeCheckpoint,
} from '../upgrade-checkpoint.js';
import type { RunUpgradeOptions } from './options.js';
import type { UpgradeTracker } from './step-log.js';

export type RollbackExecutor = (
  reason: string,
  opts?: { restoreDatabases?: boolean; restart?: boolean; rebuildWeb?: boolean },
) => Promise<RollbackReport>;

export interface StepFailure {
  ok: false;
  message: string;
}

export type StepOutcome = { ok: true } | StepFailure;

export async function runDepsStep(input: {
  targetDir: string;
  dataDir: string;
  headBefore: string;
  platform: NodeJS.Platform;
  stamp: string;
  locksBefore: LockfileFingerprints;
  effectiveCheckpoint: UpgradeCheckpoint | undefined;
  parkedDirs: Record<string, ParkedDep>;
  command: typeof runCommand;
  now: () => number;
  tracker: UpgradeTracker;
  runRollback: RollbackExecutor;
}): Promise<StepOutcome> {
  const {
    targetDir,
    dataDir,
    headBefore,
    platform,
    stamp,
    locksBefore,
    effectiveCheckpoint,
    parkedDirs,
    command,
    now,
    tracker,
    runRollback,
  } = input;

  const locksAfter = lockfileFingerprints(targetDir);
  const changed = changedLockfiles(locksBefore, locksAfter);
  const interruptedDirs = interruptedDependencyDirs(effectiveCheckpoint);
  const forced = interruptedDirs
    .map((dir) => (dir === '' ? 'package-lock.json' : `${dir}/package-lock.json`))
    .filter((lock) => !changed.includes(lock));
  const toInstall = [...changed, ...forced];
  tracker.report.dependencies = { reinstalled: toInstall.length > 0, changed, dirs: [] };
  const postMergeInterrupted = effectiveCheckpoint?.stage === 'post-merge';
  const depsStartedAt = tracker.progress(
    'deps',
    toInstall.length === 0
      ? '依赖无变化，跳过 npm ci'
      : `依赖${changed.length > 0 ? `有变化 (${changed.join(', ')})` : postMergeInterrupted ? '上次合并后未安装' : '上次没装完'}，执行 npm ci...`,
  );

  if (interruptedDirs.length > 0) {
    tracker.addStep(
      'deps',
      true,
      postMergeInterrupted
        ? `上一次升级在代码合并完成后、启动 npm ci 之前被打断（${interruptedDirs.map((dir) => dir || '.').join(' / ')}）：` +
            'lockfile 已经不会再变化，只看「lockfile 变了没」会跳过这一步，把旧依赖留在盘上' +
            '（类型检查可能恰好通过，把问题留到重启之后）。所以这一次强制重装那几棵目录。'
        : `上一次升级在 npm ci 中途被打断（${interruptedDirs.map((dir) => dir || '.').join(' / ')}）：` +
            'lockfile 已经不会再变化，只看「lockfile 变了没」会跳过这一步，把半装的 node_modules 留在盘上' +
            '（旧服务靠内存里已加载的模块还能跑，等下一次重启才炸）。所以这一次强制重装那几棵目录。',
      { startedAt: depsStartedAt },
    );
  }

  if (toInstall.length > 0) {
    if (platform === 'win32') {
      for (const dir of [targetDir, path.join(targetDir, 'web')]) {
        await cleanupParkedNodeModules(dir, { minAgeMs: 6 * 60 * 60 * 1000, now: now() });
      }
    }
    const depsDirs = toInstall.map((lock) => (lock.startsWith('web/') ? 'web' : ''));
    writeUpgradeCheckpoint(dataDir, {
      phase: 'deps',
      pid: process.pid,
      startedAt: now(),
      dirs: depsDirs,
      stage: 'install',
    });

    for (const lock of toInstall) {
      const dir = lock.startsWith('web/') ? path.join(targetDir, 'web') : targetDir;
      const label = lock.startsWith('web/') ? 'web' : '.';
      const itemStartedAt = now();
      tracker.report.dependencies.dirs.push(label === 'web' ? 'web' : '');
      const park = platform === 'win32' ? parkNodeModules(dir, stamp) : {};
      if (park.parked) parkedDirs[path.resolve(dir)] = { parked: park.parked, restored: false };
      const ciRes = await tracker.withHeartbeat(() => command('npm', ['ci'], dir));
      if (ciRes.code !== 0) {
        const restored = park.parked ? restoreParkedNodeModules(dir, stamp, park.parked) : undefined;
        if (restored?.ok) {
          const record = parkedDirs[path.resolve(dir)];
          if (record) record.restored = true;
        }
        const errOutput = ciRes.stderr || ciRes.stdout;
        tracker.addStep('deps', false, `npm ci 失败 (${label}): ${errOutput}`, { startedAt: itemStartedAt });
        const failure = await runRollback(`npm ci 失败 (${label}): ${errOutput}`, {
          restoreDatabases: false,
          restart: false,
        });
        return {
          ok: false,
          message:
            `步骤 deps 依赖安装失败: npm ci 在 ${dir} 未通过，已中止升级并保留原 commit ${headBefore.slice(0, 7)}\n` +
            `${errOutput}\n` +
            (restored
              ? `${restored.ok ? '升级前的依赖目录已原样挪回（未重装）' : `升级前的依赖目录没能挪回：${restored.message}`}\n`
              : '') +
            (park.note ? `（${park.note}）\n` : '') +
            failure.message,
        };
      }
      tracker.addStep(
        'deps',
        true,
        `npm ci 完成 (${label})` +
          (park.parked ? '（升级前的依赖目录已挪到一旁，新实例探活通过后删除）' : '') +
          (park.note ? `（${park.note}）` : ''),
        { startedAt: itemStartedAt },
      );
    }
    clearUpgradeCheckpoint(dataDir, process.pid);
  } else {
    tracker.addStep('deps', true, 'lockfile 与前一份一致，跳过 npm ci', { startedAt: depsStartedAt });
  }

  return { ok: true };
}

export async function runTypecheckStep(input: {
  targetDir: string;
  headBefore: string;
  options: RunUpgradeOptions;
  command: typeof runCommand;
  tracker: UpgradeTracker;
  runRollback: RollbackExecutor;
}): Promise<StepOutcome> {
  const { targetDir, headBefore, options, command, tracker, runRollback } = input;
  const startedAt = tracker.progress('typecheck', '执行 TypeScript 质量门禁检查 (npm run typecheck)...');
  if (options.skipTypecheck) return { ok: true };

  const typecheckRes = await command('npm', ['run', 'typecheck'], targetDir);
  if (typecheckRes.code !== 0) {
    const errOutput = typecheckRes.stderr || typecheckRes.stdout;
    tracker.addStep('typecheck', false, `npm run typecheck 未通过\n${errOutput}`, { startedAt });
    let rolled: RollbackReport | undefined;
    if (!options.skipPull && headBefore) {
      rolled = await runRollback('npm run typecheck 未通过', { restoreDatabases: false, restart: false });
    }
    return {
      ok: false,
      message:
        `步骤 typecheck 质量门禁检查失败: npm run typecheck 未通过\n${errOutput}` +
        (rolled ? `\n${rolled.message}` : ''),
    };
  }
  tracker.addStep('typecheck', true, 'npm run typecheck 通过', { startedAt });
  return { ok: true };
}

export async function runBuildStep(input: {
  targetDir: string;
  headBefore: string;
  options: RunUpgradeOptions;
  command: typeof runCommand;
  tracker: UpgradeTracker;
  runRollback: RollbackExecutor;
}): Promise<StepOutcome> {
  const { targetDir, headBefore, options, command, tracker, runRollback } = input;
  const startedAt = tracker.progress('build', '编译生产前端静态资源 (npm run build:web)...');
  if (options.skipBuild) return { ok: true };

  const buildRes = await command('npm', ['run', 'build:web'], targetDir);
  if (buildRes.code !== 0) {
    const errOutput = buildRes.stderr || buildRes.stdout;
    tracker.addStep('build', false, `npm run build:web 未通过\n${errOutput}`, { startedAt });
    let rolled: RollbackReport | undefined;
    if (!options.skipPull && headBefore) {
      rolled = await runRollback('npm run build:web 未通过', {
        restoreDatabases: false,
        restart: false,
        rebuildWeb: true,
      });
    }
    return {
      ok: false,
      message:
        `步骤 build 编译前端失败: npm run build:web 未通过\n${errOutput}` +
        (rolled ? `\n${rolled.message}` : ''),
    };
  }
  const publicIndex = path.join(targetDir, 'public/index.html');
  if (!fs.existsSync(publicIndex)) {
    const msg = 'public/index.html 未生成';
    tracker.addStep('build', false, msg, { startedAt });
    return { ok: false, message: `步骤 build 编译前端失败: ${msg}` };
  }
  tracker.addStep('build', true, '前端静态资源已生成', { startedAt });
  return { ok: true };
}

export function runSyncStep(input: {
  targetDir: string;
  liveDir: string;
  isSingleDir: boolean;
  git: typeof execGit;
  tracker: UpgradeTracker;
}): StepOutcome {
  const { targetDir, liveDir, isSingleDir, git, tracker } = input;
  if (isSingleDir) {
    const startedAt = tracker.progress(
      'sync',
      `单目录部署环境 (${targetDir})，代码与静态资源已就地就绪，跳过外部目录同步...`,
    );
    tracker.addStep('sync', true, '单目录部署环境，跳过外部目录同步', { startedAt });
    return { ok: true };
  }

  const startedAt = tracker.progress('sync', `代码同步，更新部署目录 (${liveDir})...`);
  try {
    const ffRes = git(['merge', '--ff-only', 'master'], { cwd: liveDir });
    if (ffRes.code !== 0) {
      git(['status', '--porcelain'], { cwd: liveDir });
    }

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
    tracker.addStep('sync', true, `已同步到部署目录 ${liveDir}`, { startedAt });
    return { ok: true };
  } catch (error) {
    const msg = `同步到部署目录失败: ${messageOf(error)}`;
    tracker.addStep('sync', false, msg, { startedAt });
    return { ok: false, message: `步骤 sync ${msg}` };
  }
}
