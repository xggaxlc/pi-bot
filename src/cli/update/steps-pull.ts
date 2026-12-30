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
    // 不拉代码时基线就是当前工作树：与后面的 `locksAfter` 同一时刻、同一口径，依赖不会被误判为有变化。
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

  // 断电自愈（Y-1）：上次 merge 中途被打断会留下半更新的工作树 + 没人持有的 `.git/index.lock`，
  // 之后闸门永远拒绝、连 reset --hard 都撞同一个 lock。判据与恢复步骤见 `recovery-guard.ts`。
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
  // 守卫放行说明工作树已确认干净（含原本干净或已完成半合并恢复）：把未落地的 pull 检查点划掉；
  // 若 HEAD 已快进过起点且 lockfile 有变，则原子转为 deps 断点以免漏掉依赖重装。
  const effectiveCheckpoint = reconcilePostPullCheckpoint({
    dataDir,
    targetDir,
    priorCheckpoint,
    git,
    now,
  });
  // `locksBefore` 必须描述**合并前的干净树**：它和合并后的指纹之差决定要不要 `npm ci`。所以基线在 pull
  // 分支里、`recoverInterruptedUpgrade()` 确认（或恢复出）干净树之后才取——在这里先取会读到上一次合并中途
  // 被杀留下的现场（工作树里已是目标 lockfile，HEAD 还停在旧 commit）：恢复并重新合并后前后两次取样都是
  // 目标版本，`changedLockfiles` 为空，`npm ci` 被整段跳过（#714）。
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

  // 「当前版本」以 HEAD 的最近发版 tag 为准，工作树 package.json 只在没有 tag 时兜底：
  // 部署常带着改过版本号的定制提交，拿工作树版本当区间起点会把已经包含的版本段过滤掉。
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
    // HEAD already contains the target: the latest release tag, or (explicit --remote/--branch /
    // --target master) a branch tip, plus unpublished commits. Fast-forward is a no-op, so this is a
    // success on both channels; never roll back to an older tag.
    if (inspection.shortCommit) tracker.report.toCommit = headCommit(git, targetDir).slice(0, 7);
    const channel = resolved.kind === 'branch' || resolved.kind === 'master' ? 'branch' : 'stable';
    tracker.addStep('pull', true, `${noUpdateNotice(channel, label)}，未回退`, { startedAt: fetchStartedAt });
  } else if (inspection.ancestryError) {
    return failPull(inspection.ancestryError);
  } else {
    // 断电自愈（Y-1）的断点标记：**合并开始之前**写到盘上，合并成功后按需切换或划掉。
    // 它是「工作树此刻是干净的」这句话的唯一书面证据——没有它，下一次升级只会看到一棵脏树，分不清是
    // 用户改了代码还是上一次 `git merge --ff-only` 写了一半。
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
      // fast-forward 未修改工作树就失败时，不存在半合并现场，顺手清理这次写的 pull 检查点（若有待装目录则保留）。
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
