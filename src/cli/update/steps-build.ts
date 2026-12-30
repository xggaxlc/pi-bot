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
  // 断电自愈（Y-2）：上一次 `npm ci` 中途被打断时 lockfile 已经不会再变，`changed` 恒为 `[]`，这一步
  // 就被跳过（判据与为什么不用「node_modules 长得像不像」见 `upgrade-checkpoint.ts`）。
  const interruptedDirs = interruptedDependencyDirs(effectiveCheckpoint);
  // 要装的目录 = lockfile 真变了的 + 上次没装完的。`changed` 仍然只记「lockfile 真的变了哪些」这个事实
  // （报告与回滚的日志都要按它说真话），强制重装的那几个只在 `toInstall` / `dirs` 里体现。
  const forced = interruptedDirs
    .map((dir) => (dir === '' ? 'package-lock.json' : `${dir}/package-lock.json`))
    .filter((lock) => !changed.includes(lock));
  const toInstall = [...changed, ...forced];
  // `reinstalled` 说的是「依赖可能已经不是升级前那套」，不是「装完了」：只要这一步真要动依赖，回滚就得按
  // 升级前的 lockfile 兜底。装到一半失败时，前面已经装好的目录已经是新版了——`#630` 就是根装好、web 失败，
  // 根目录留在新版依赖上、回滚却整段跳过。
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
    // 上一次升级没删掉的旧依赖目录（还被某个进程占着）在这里顺手清一下；只清足够老的，别误删另一次正在进行的升级。
    if (platform === 'win32') {
      for (const dir of [targetDir, path.join(targetDir, 'web')]) {
        await cleanupParkedNodeModules(dir, { minAgeMs: 6 * 60 * 60 * 1000, now: now() });
      }
    }
    // 断点标记必须在第一条 npm ci 之前写：`npm ci` 的第一步就是清空 node_modules（见 `upgrade-checkpoint.ts`）。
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
      // 一进循环就记账（不是装好之后才记）：这棵树从这一刻起就可能不再是升级前那套，回滚必须知道它被动过。
      tracker.report.dependencies.dirs.push(label === 'web' ? 'web' : '');
      // Windows：服务进程映射着 node_modules 里的原生库（sharp 的 libvips），npm ci 就地删不掉它，必然 EPERM。
      // 先把整棵目录改名挪走，再让 npm ci 装进一个空目录（见 upgrade-deps.ts）。挪不动就照旧就地装，至少不比今天差。
      const park = platform === 'win32' ? parkNodeModules(dir, stamp) : {};
      if (park.parked) parkedDirs[path.resolve(dir)] = { parked: park.parked, restored: false };
      const ciRes = await tracker.withHeartbeat(() => command('npm', ['ci'], dir));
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
    // 所有目录都装完了才划掉断点标记；循环里任何一次失败都会 `return`，标记留着，下一次升级据此强制重装。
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
    // 还没重启：代码退回旧 commit（服务本来就在跑旧代码），不留一棵半升级的树。
    if (!options.skipPull && headBefore) {
      // 还没重启：旧服务一直在跑旧代码，磁盘上的代码退回就够——不停服务、不换库（重启只会多一段没人应答的窗口）。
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
    // 失败的构建可能已经把 public/ 清空或写了一半：退回旧代码后重新编译一次，旧服务才继续有前端可用。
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
    tracker.addStep('sync', true, `已同步到部署目录 ${liveDir}`, { startedAt });
    return { ok: true };
  } catch (error) {
    const msg = `同步到部署目录失败: ${messageOf(error)}`;
    tracker.addStep('sync', false, msg, { startedAt });
    return { ok: false, message: `步骤 sync ${msg}` };
  }
}
