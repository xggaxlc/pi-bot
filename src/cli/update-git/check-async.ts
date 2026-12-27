import fs from 'node:fs';
import path from 'node:path';
import { normalizeVersion } from '../changelog-notes.js';
import { execGitAsync, type AsyncGitRunner } from './async-git.js';
import {
  DEFAULT_MASTER_BRANCH,
  buildUnpublishedMasterInfo,
  emptyCheck,
  findRepoRoot,
  formatUnshallowFailure,
  formatUpdateAncestryError,
  noUpdateNotice,
  parseChangelogOutput,
  parseCurrentReleaseTag,
  parseLogLines,
  parsePackageVersionJson,
  parseStableTagsFromLsRemote,
  readPackageJsonVersionFallback,
  resolveUpgradePullTarget,
  selectRemoteStableTargetTag,
  type CheckUpdateOptions,
  type RefInspection,
  type UnpublishedMasterInfo,
  type UpdateCheckResult,
} from './core.js';
import { describeFetchFailure } from './diagnostics.js';

async function headCommitAsync(git: AsyncGitRunner, dir: string): Promise<string> {
  const res = await git(['rev-parse', 'HEAD'], { cwd: dir, timeout: 10000 });
  return res.code === 0 ? res.stdout.trim() : '';
}

async function readPackageVersionAtRefAsync(
  dir: string,
  ref: string,
  fallback: string,
  git: AsyncGitRunner,
): Promise<string> {
  const showPkg = await git(['show', `${ref}:package.json`], { cwd: dir });
  if (showPkg.code !== 0 || !showPkg.stdout) return fallback;
  return parsePackageVersionJson(showPkg.stdout, fallback);
}

async function currentReleaseTagVersionAsync(
  dir: string,
  git: AsyncGitRunner,
): Promise<string | undefined> {
  // `--exclude 'v*-*'` keeps pre-release tags from shadowing the latest stable release.
  const res = await git(['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', '--exclude', 'v*-*', 'HEAD'], {
    cwd: dir,
    timeout: 10000,
  });
  if (res.code !== 0 || !res.stdout) return undefined;
  return parseCurrentReleaseTag(res.stdout);
}

async function listRemoteStableReleaseTagsAsync(
  dir: string,
  remote: string,
  git: AsyncGitRunner,
  timeoutMs?: number,
): Promise<string[] | { error: string }> {
  const res = await git(['ls-remote', '--tags', remote], { cwd: dir, timeout: timeoutMs });
  if (res.code !== 0) {
    const failure = describeFetchFailure(res.stderr || res.stdout, remote, 'tags');
    return { error: failure.message };
  }
  return parseStableTagsFromLsRemote(res.stdout);
}

async function resolveRemoteStableTargetTagAsync(
  dir: string,
  remote: string,
  pinned: string | undefined,
  git: AsyncGitRunner,
  timeoutMs?: number,
): Promise<{ tag: string; latestTag: string | undefined } | { error: string }> {
  const tags = await listRemoteStableReleaseTagsAsync(dir, remote, git, timeoutMs);
  if ('error' in tags) {
    return { error: `无法列出远端 tag：${tags.error}` };
  }
  return selectRemoteStableTargetTag(tags, pinned);
}

async function inspectUpdateRefAsync(
  dir: string,
  ref: string,
  label: string,
  currentVersion: string,
  git: AsyncGitRunner,
): Promise<RefInspection | { error: string }> {
  const resolved = await git(['rev-parse', ref], { cwd: dir });
  if (resolved.code !== 0 || !resolved.stdout) {
    return { error: `找不到升级目标 ${label}` };
  }
  const commit = resolved.stdout.trim();
  const shortRes = await git(['rev-parse', '--short', ref], { cwd: dir });
  const shortCommit = shortRes.code === 0 && shortRes.stdout ? shortRes.stdout : commit.slice(0, 7);
  const logRes = await git(['log', '-1', '--format=%s', ref], { cwd: dir });
  const commitMessage = logRes.code === 0 ? logRes.stdout : '';
  const version = await readPackageVersionAtRefAsync(dir, ref, currentVersion, git);
  const behindRes = await git(['rev-list', '--count', `HEAD..${ref}`], { cwd: dir });
  const aheadRes = await git(['rev-list', '--count', `${ref}..HEAD`], { cwd: dir });
  const commitsBehind = behindRes.code === 0 ? parseInt(behindRes.stdout, 10) || 0 : 0;
  const commitsAhead = aheadRes.code === 0 ? parseInt(aheadRes.stdout, 10) || 0 : 0;
  const headIsAncestor = (await git(['merge-base', '--is-ancestor', 'HEAD', ref], { cwd: dir })).code === 0;
  const refIsAncestor = (await git(['merge-base', '--is-ancestor', ref, 'HEAD'], { cwd: dir })).code === 0;
  const equal = commit === (await headCommitAsync(git, dir)) || (commitsBehind === 0 && commitsAhead === 0 && headIsAncestor);
  const ancestryError = headIsAncestor ? undefined : formatUpdateAncestryError(label);
  return {
    commit,
    shortCommit,
    commitMessage,
    version,
    commitsBehind,
    commitsAhead,
    equal,
    headIsAncestor,
    refIsAncestor,
    ancestryError,
  };
}

async function inspectFetchedTargetAsync(
  dir: string,
  target: { ref: string; label: string; remote: string; branch?: string; fetchArgs: readonly string[] },
  currentVersion: string,
  git: AsyncGitRunner,
): Promise<RefInspection | { error: string }> {
  const first = await inspectUpdateRefAsync(dir, target.ref, target.label, currentVersion, git);
  if ('error' in first || first.headIsAncestor || first.refIsAncestor) return first;
  const shallow = await git(['rev-parse', '--is-shallow-repository'], { cwd: dir });
  if (shallow.code !== 0 || shallow.stdout.trim() !== 'true') return first;
  // A shallow clone can hide the common ancestor; complete history once before calling it diverged.
  const unshallow = await git(['fetch', '--unshallow', ...target.fetchArgs], { cwd: dir, timeout: 30000 });
  if (unshallow.code !== 0) {
    return { error: formatUnshallowFailure(target.label, unshallow) };
  }
  return inspectUpdateRefAsync(dir, target.ref, target.label, currentVersion, git);
}

async function readChangelogForRefAsync(
  dir: string,
  ref: string,
  currentVersion: string,
  targetVersion: string,
  git: AsyncGitRunner,
): Promise<{ changelogText: string; changelog: string[] }> {
  const shown = await git(['show', `${ref}:CHANGELOG.md`], { cwd: dir });
  if (shown.code !== 0 || !shown.stdout) {
    return { changelogText: '', changelog: [] };
  }
  return parseChangelogOutput(shown.stdout, currentVersion, targetVersion);
}

async function inspectUnpublishedMasterAsync(
  dir: string,
  remote: string,
  currentVersion: string,
  git: AsyncGitRunner,
): Promise<UnpublishedMasterInfo | undefined> {
  const ref = `${remote}/${DEFAULT_MASTER_BRANCH}`;
  const exists = await git(['rev-parse', '--verify', '--quiet', ref], { cwd: dir });
  if (exists.code !== 0) return undefined;
  const inspection = await inspectUpdateRefAsync(dir, ref, ref, currentVersion, git);
  if ('error' in inspection) return undefined;
  return buildUnpublishedMasterInfo(inspection);
}

/** Check for updates asynchronously against the same target used by runUpgrade. */
export async function checkUpdate(options: CheckUpdateOptions = {}): Promise<UpdateCheckResult> {
  const targetDir = findRepoRoot(options.targetDir);
  const timeoutMs = options.timeoutMs ?? 10000;
  const git = options.execGitAsync ?? execGitAsync;

  const packageJsonVersion = readPackageJsonVersionFallback(targetDir);
  const currentVersion = (await currentReleaseTagVersionAsync(targetDir, git)) ?? packageJsonVersion;

  const isGitRepo = fs.existsSync(path.join(targetDir, '.git'));
  if (!isGitRepo) {
    return {
      currentVersion,
      currentCommit: 'unknown',
      currentCommitMessage: '',
      latestVersion: currentVersion,
      latestCommit: 'unknown',
      latestCommitMessage: '',
      hasUpdate: false,
      commitsBehind: 0,
      changelog: [],
      isGitRepo: false,
      error: '当前运行环境非 Git 仓库，无法通过 Git 进行增量更新',
    };
  }

  const headRev = await git(['rev-parse', '--short', 'HEAD'], { cwd: targetDir });
  const currentCommit = headRev.code === 0 && headRev.stdout ? headRev.stdout : 'unknown';
  const headLog = await git(['log', '-1', '--format=%s'], { cwd: targetDir });
  const currentCommitMessage = headLog.code === 0 ? headLog.stdout : '';

  const resolved = resolveUpgradePullTarget(targetDir, options);
  if ('error' in resolved) {
    return emptyCheck(currentVersion, currentCommit, currentCommitMessage, { error: `检查更新失败: ${resolved.error}` });
  }

  const fetchRes = await git(['fetch', ...resolved.fetchArgs], { cwd: targetDir, timeout: timeoutMs });
  if (fetchRes.code !== 0) {
    const failure = describeFetchFailure(
      fetchRes.stderr || fetchRes.stdout,
      resolved.remote,
      resolved.branch ?? (resolved.kind === 'latest' || resolved.kind === 'tag' ? 'tags' : DEFAULT_MASTER_BRANCH),
    );
    return emptyCheck(currentVersion, currentCommit, currentCommitMessage, {
      channel: resolved.kind === 'branch' || resolved.kind === 'master' ? 'branch' : 'stable',
      targetRef: resolved.label,
      error: `检查更新失败: ${failure.message}`,
    });
  }

  if (resolved.kind === 'latest' || resolved.kind === 'tag') {
    const pinned = resolved.kind === 'tag' ? resolved.mergeRef : undefined;
    const selected = await resolveRemoteStableTargetTagAsync(targetDir, resolved.remote, pinned, git, timeoutMs);
    if ('error' in selected) {
      return emptyCheck(currentVersion, currentCommit, currentCommitMessage, {
        channel: 'stable',
        latestTag: null,
        targetRef: pinned,
        error: `检查更新失败: ${selected.error}`,
      });
    }
    const targetTag = selected.tag;
    const latestTag = selected.latestTag;

    const inspection = await inspectFetchedTargetAsync(
      targetDir,
      { ref: targetTag, label: targetTag, remote: resolved.remote, branch: resolved.branch, fetchArgs: resolved.fetchArgs },
      currentVersion,
      git,
    );
    if ('error' in inspection) {
      return emptyCheck(currentVersion, currentCommit, currentCommitMessage, {
        channel: 'stable',
        latestTag: latestTag ?? null,
        targetRef: targetTag,
        error: `检查更新失败: ${inspection.error}`,
      });
    }

    const aheadOfLatestRelease = inspection.refIsAncestor && !inspection.equal;
    const targetVersion = normalizeVersion(inspection.version || targetTag);
    const { changelogText, changelog } = await readChangelogForRefAsync(
      targetDir,
      targetTag,
      currentVersion,
      targetVersion,
      git,
    );
    // Never treat "same version, master has more commits" as an update.
    const hasUpdate = !inspection.ancestryError && inspection.headIsAncestor && !inspection.equal && inspection.commitsBehind > 0;

    return {
      currentVersion,
      currentCommit,
      currentCommitMessage,
      latestVersion: targetVersion,
      latestCommit: inspection.shortCommit,
      latestCommitMessage: inspection.commitMessage,
      hasUpdate,
      error: inspection.ancestryError && !aheadOfLatestRelease ? inspection.ancestryError : undefined,
      commitsBehind: hasUpdate ? inspection.commitsBehind : 0,
      changelog: hasUpdate ? changelog : [],
      changelogText: hasUpdate ? changelogText : undefined,
      isGitRepo: true,
      channel: 'stable',
      targetRef: targetTag,
      latestTag: latestTag ?? null,
      aheadOfLatestRelease,
      aheadOfTarget: aheadOfLatestRelease,
      notice: aheadOfLatestRelease ? noUpdateNotice('stable', targetTag) : undefined,
      unpublishedMaster: await inspectUnpublishedMasterAsync(targetDir, resolved.remote, currentVersion, git),
    };
  }

  // Branch / master path: follow FETCH_HEAD (same as the historical lightweight fetch).
  const remoteTarget = 'FETCH_HEAD';
  const inspection = await inspectFetchedTargetAsync(
    targetDir,
    { ref: remoteTarget, label: resolved.label, remote: resolved.remote, branch: resolved.branch, fetchArgs: resolved.fetchArgs },
    currentVersion,
    git,
  );
  if ('error' in inspection) {
    return emptyCheck(currentVersion, currentCommit, currentCommitMessage, {
      channel: 'branch',
      targetRef: resolved.label,
      error: `检查更新失败: ${inspection.error}`,
    });
  }
  const targetVersion = inspection.version;
  const notes = await readChangelogForRefAsync(targetDir, remoteTarget, currentVersion, targetVersion, git);
  let changelog = notes.changelog;
  let changelogText = notes.changelogText;
  if (changelog.length === 0 && inspection.commitsBehind > 0) {
    const logRes = await git(['log', '--format=%h %s', '-n', '20', `HEAD..${remoteTarget}`], { cwd: targetDir });
    if (logRes.code === 0 && logRes.stdout) {
      const fallback = parseLogLines(logRes.stdout);
      changelog = fallback.changelog;
      changelogText = fallback.changelogText;
    }
  }
  const aheadOfTarget = inspection.refIsAncestor && !inspection.headIsAncestor;
  const ancestryError = inspection.ancestryError && !aheadOfTarget ? inspection.ancestryError : undefined;
  const hasUpdate = !inspection.ancestryError && inspection.commitsBehind > 0;
  return {
    currentVersion,
    currentCommit,
    currentCommitMessage,
    latestVersion: targetVersion,
    latestCommit: inspection.shortCommit,
    latestCommitMessage: inspection.commitMessage,
    hasUpdate,
    error: ancestryError,
    commitsBehind: inspection.commitsBehind,
    changelog: hasUpdate ? changelog : [],
    changelogText: hasUpdate ? changelogText : undefined,
    isGitRepo: true,
    channel: 'branch',
    targetRef: resolved.label,
    aheadOfTarget,
    notice: !ancestryError && aheadOfTarget ? noUpdateNotice('branch', resolved.label) : undefined,
  };
}
