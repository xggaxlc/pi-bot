export {
  execGitAsync,
  spawnGitAsync,
  type AsyncGitRunner,
  type GitCommandOptions,
  type GitCommandResult,
} from './async-git.js';
export { checkUpdate } from './check-async.js';
export { describeDirtyTree, describeFetchFailure, type FetchFailure } from './diagnostics.js';
export {
  currentReleaseTagVersion,
  execGit,
  findRepoRoot,
  headCommit,
  inspectFetchedTarget,
  inspectUpdateRef,
  latestRemoteStableReleaseTag,
  latestStableReleaseTag,
  listRemoteStableReleaseTags,
  listStableReleaseTags,
  noUpdateNotice,
  packageVersion,
  readChangelogForRef,
  remoteTagNameFromLsRemoteLine,
  resolveRemoteStableTargetTag,
  resolveUpdateTarget,
  resolveUpgradePullTarget,
  updateAncestryError,
  validateUpdateRef,
  validateUpgradeTarget,
  type CheckUpdateOptions,
  type RefInspection,
  type ResolvedUpgradeTarget,
  type UnpublishedMasterInfo,
  type UpdateCheckResult,
  type UpgradeTargetKind,
} from './core.js';
export {
  MISSING_CHANGELOG_MESSAGE,
  isStableReleaseTag,
  joinChangelogRange,
  normalizeVersion,
  sortStableReleaseTagsNewestFirst,
} from '../changelog-notes.js';
