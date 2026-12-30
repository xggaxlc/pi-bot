import fs from 'node:fs';
import path from 'node:path';
import {
  lockfileFingerprints,
  type LockfileFingerprints,
  type UpgradeReport,
} from '../upgrade-guard.js';
import {
  currentReleaseTagVersion,
  describeFetchFailure,
  execGit,
  headCommit,
  inspectFetchedTarget,
  noUpdateNotice,
  packageVersion,
  readChangelogForRef,
  resolveRemoteStableTargetTag,
  resolveUpgradePullTarget,
} from '../update-git.js';
import {
  interruptedDependencyDirs,
  reconcilePostPullCheckpoint,
  restoreOrClearPullCheckpoint,
  transitionCheckpointAfterMerge,
  writeUpgradeCheckpoint,
  type UpgradeCheckpoint,
} from '../upgrade-checkpoint.js';
import { isWorktreeClean, recoverInterruptedUpgrade } from './recovery-guard.js';
import type { RunUpgradeOptions } from './options.js';
import type { UpgradeTracker } from './step-log.js';

export interface RunPullStepInput {
  targetDir: string;
  dataDir: string;
  headBefore: string;
  options: RunUpgradeOptions;
  git: typeof execGit;
  now: () => number;
  priorReport: UpgradeReport | null | undefined;
  priorCheckpoint: UpgradeCheckpoint | undefined;
  tracker: UpgradeTracker;
}

export type RunPullStepOutcome =
  | {
      ok: true;
      locksBefore: LockfileFingerprints;
      effectiveCheckpoint: UpgradeCheckpoint | undefined;
    }
  | {
      ok: false;
      message: string;
    };

export function runPullStep(input: RunPullStepInput): RunPullStepOutcome {
  const { targetDir, dataDir, headBefore, options, git, now, priorReport, priorCheckpoint, tracker } = input;
  const pullStartedAt = tracker.progress('pull', '拉取最新代码 (git fetch & merge --ff-only)...');
  const failPull = (message: string, stepMessage = message): RunPullStepOutcome => {
    tracker.addStep('pull', false, stepMessage, { startedAt: pullStartedAt });
    return { ok: false, message };
  };

  if (options.skipPull) {
    const locksBefore = lockfileFingerprints(targetDir);
    tracker.addStep('pull', true, '按参数跳过代码拉取（skipPull）', { startedAt: pullStartedAt });
    return { ok: true, locksBefore, effectiveCheckpoint: priorCheckpoint };
  }

  const isGitRepo = fs.existsSync(path.join(targetDir, '.git'));
  if (!isGitRepo) {
    return failPull('步骤 pull 代码快进拉取失败: 当前运行环境非 Git 仓库，无法执行 git pull');
  }

  const resolved = resolveUpgradePullTarget(targetDir, options, git);
  if ('error' in resolved) {
    return failPull(`步骤 pull 拒绝升级：${resolved.error}`);
  }

  // 断电自愈（Y-1）：上次 merge 中途被打断会留下半更新的工作树 + 没人持有的 `.git/index.lock`。
  const recovery = recoverInterruptedUpgrade({
    targetDir,
    priorReport,
    priorCheckpoint,
    resolved,
    git,
    now,
  });
  if (recovery.kind === 'refused') {
    return failPull(recovery.message);
  }
  for (const note of recovery.notes) {
    tracker.addStep('pull', true, note, { startedAt: pullStartedAt });
  }
  const effectiveCheckpoint = reconcilePostPullCheckpoint({
    dataDir,
    targetDir,
    priorCheckpoint,
    git,
    now,
  });
  // 守卫已确认工作树干净（原本干净或半合并现场已恢复）：此刻取基线，才是「合并前的干净树」（#714）。
  const locksBefore = lockfileFingerprints(targetDir);

  const fetchStartedAt = recovery.notes.length > 0 ? now() : pullStartedAt;
  const fetchRes = git(['fetch', ...resolved.fetchArgs], { cwd: targetDir, timeout: 30000 });
  if (fetchRes.code !== 0) {
    const failure = describeFetchFailure(
      fetchRes.stderr || fetchRes.stdout,
      resolved.remote,
      resolved.branch ?? 'tags',
    );
    return failPull(
      `步骤 pull 代码拉取失败: git fetch ${resolved.fetchArgs.join(' ')} 未能成功\n${failure.message}`,
    );
  }

  let mergeRef = resolved.mergeRef;
  let label = resolved.label;
  if (resolved.kind === 'latest' || resolved.kind === 'tag') {
    const pinned = resolved.kind === 'tag' ? resolved.mergeRef : undefined;
    const selected = resolveRemoteStableTargetTag(targetDir, resolved.remote, pinned, git, 30000);
    if ('error' in selected) {
      return failPull(
        `步骤 pull 拒绝升级：${selected.error.endsWith('。') ? selected.error : `${selected.error}。`}已保留当前代码，未执行合并或重启。`,
      );
    }
    mergeRef = selected.tag;
    label = selected.tag;
  }

  // 当前版本以本地最近稳定 tag 为准，package.json 只在没有 tag 时兜底。
  const currentVersion = currentReleaseTagVersion(targetDir) ?? packageVersion(targetDir);
  const inspection = inspectFetchedTarget(
    targetDir,
    {
      ref: mergeRef,
      label,
      remote: resolved.remote,
      branch: resolved.branch,
      fetchArgs: resolved.fetchArgs,
    },
    currentVersion,
    git,
  );
  if ('error' in inspection) {
    return failPull(`步骤 pull 拒绝升级：${inspection.error}`);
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
    if (inspection.shortCommit) tracker.report.toCommit = inspection.shortCommit;
    tracker.addStep('pull', true, `已是目标 ${label}，无需拉取`, { startedAt: fetchStartedAt });
  } else if (inspection.refIsAncestor && !inspection.headIsAncestor) {
    if (inspection.shortCommit) tracker.report.toCommit = headCommit(git, targetDir).slice(0, 7);
    const channel = resolved.kind === 'branch' || resolved.kind === 'master' ? 'branch' : 'stable';
    tracker.addStep('pull', true, `${noUpdateNotice(channel, label)}，未回退`, { startedAt: fetchStartedAt });
  } else if (inspection.ancestryError) {
    return failPull(inspection.ancestryError);
  } else {
    const mergeTargetSha = git(['rev-parse', '--verify', `${mergeRef}^{commit}`], { cwd: targetDir });
    const priorDepsDirs = interruptedDependencyDirs(effectiveCheckpoint);
    writeUpgradeCheckpoint(dataDir, {
      phase: 'pull',
      pid: process.pid,
      startedAt: now(),
      fromCommit: headCommit(git, targetDir) || (headBefore ?? ''),
      ...(mergeTargetSha.code === 0 && mergeTargetSha.stdout
        ? { targetCommit: mergeTargetSha.stdout.split('\n')[0]!.trim() }
        : {}),
      ...(priorDepsDirs.length > 0 ? { dirs: priorDepsDirs } : {}),
    });
    const mergeRes = git(['merge', '--ff-only', mergeRef], { cwd: targetDir });
    if (mergeRes.code !== 0) {
      if (isWorktreeClean(targetDir, git)) {
        restoreOrClearPullCheckpoint({
          dataDir,
          priorDirs: priorDepsDirs,
          priorStage: effectiveCheckpoint?.stage,
          now,
        });
      }
      return failPull(
        `步骤 pull 代码快进合并失败: git merge --ff-only ${mergeRef} 未能快进合并\n${mergeRes.stderr || mergeRes.stdout}`,
      );
    }
    transitionCheckpointAfterMerge({
      dataDir,
      targetDir,
      locksBefore,
      priorDirs: priorDepsDirs,
      priorStage: effectiveCheckpoint?.stage,
      now,
    });
    const headAfter = headCommit(git, targetDir);
    if (headAfter) tracker.report.toCommit = headAfter.slice(0, 7);
    tracker.addStep('pull', true, `代码已快进到 ${label}（${tracker.report.toCommit ?? mergeRef}）`, {
      startedAt: fetchStartedAt,
    });
  }

  return { ok: true, locksBefore, effectiveCheckpoint };
}
