import child_process from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isStableReleaseTag,
  joinChangelogRange,
  MISSING_CHANGELOG_MESSAGE,
  normalizeVersion,
  sortStableReleaseTagsNewestFirst,
} from './changelog-notes.js';
import { resolveGitExecutable } from './git-executable.js';

export interface CheckUpdateOptions {
  timeoutMs?: number;
  targetDir?: string;
  remote?: string;
  branch?: string;
  /**
   * Upgrade / check target when `--remote` / `--branch` are not set.
   * `latest` (default) = newest stable `vMAJOR.MINOR.PATCH` tag;
   * `master` = `origin/master` (unpublished, advanced);
   * `vX.Y.Z` = that stable tag.
   */
  target?: string;
}

export interface UnpublishedMasterInfo {
  /** True only when origin/master is a strict descendant of HEAD (can fast-forward). */
  available: boolean;
  commitsBehind: number;
  commit: string;
  commitMessage?: string;
  /** package.json version at the master tip; may equal the current release. */
  version: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  currentCommit: string;
  currentCommitMessage?: string;
  latestVersion: string;
  latestCommit: string;
  latestCommitMessage?: string;
  hasUpdate: boolean;
  commitsBehind: number;
  changelog: string[];
  isGitRepo?: boolean;
  error?: string;
  /** `stable` = a release tag; `branch` = explicit `--remote`/`--branch` or `--target master`. */
  channel?: 'stable' | 'branch';
  /** Tag (`v0.38.16`) or `origin/master` (or other remote/branch) actually compared. */
  targetRef?: string;
  /** Newest stable tag after fetch, when known. */
  latestTag?: string | null;
  /**
   * HEAD already contains the latest stable tag plus unpublished commits.
   * The stable channel has no update and must not roll back.
   */
  aheadOfLatestRelease?: boolean;
  /**
   * HEAD 已包含比较目标（稳定通道的最新发版 tag / 分支通道的分支尖）外加未发布提交。
   * 两个通道都填这个字段：都是「无法快进，但也没有更新可拉」，不该一个报错一个成功。
   */
  aheadOfTarget?: boolean;
  /**
   * 无更新且不该报错时给用户看的一句话。稳定通道说「已是最新发版 vX」，分支通道只说「已是最新 origin/master」。
   * `checkUpdate()` 与 `runUpgrade()` 共用 `noUpdateNotice()` 生成，措辞不在两处各写一套。
   */
  notice?: string;
  /** Raw CHANGELOG text for the selected version range (left-open, right-closed), when present. */
  changelogText?: string;
  /** Advanced path: unreleased commits on origin/master. Omitted on the explicit branch channel. */
  unpublishedMaster?: UnpublishedMasterInfo;
}

/**
 * Locate the root of the pi-bot repository.
 */
export function findRepoRoot(startDir?: string): string {
  if (startDir && fs.existsSync(startDir)) {
    return path.resolve(startDir);
  }
  if (process.env.PI_BOT_REPO_ROOT && fs.existsSync(process.env.PI_BOT_REPO_ROOT)) {
    return path.resolve(process.env.PI_BOT_REPO_ROOT);
  }
  try {
    const currentFile = fileURLToPath(import.meta.url);
    let dir = path.dirname(currentFile);
    while (dir && dir !== path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, '.git'))) {
        return dir;
      }
      dir = path.dirname(dir);
    }
    dir = path.dirname(currentFile);
    while (dir && dir !== path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        return dir;
      }
      dir = path.dirname(dir);
    }
  } catch {
    // fallback to cwd
  }
  return process.cwd();
}

/**
 * Synchronous git command runner with timeout and error handling.
 */
export function execGit(
  args: string[],
  options?: { cwd?: string; timeout?: number },
): { code: number; stdout: string; stderr: string } {
  try {
    // 命令名不能写死：Windows 上服务进程的 PATH 是启动那一刻的快照，Git 装在系统里但不在这个快照上时，
    // `spawnSync('git')` 只会回 `spawnSync git ENOENT`。`resolveGitExecutable()` 再试注册表 PATH 与
    // 常见安装目录，POSIX 下原样返回 `git`（行为与以前一致）。
    const res = child_process.spawnSync(resolveGitExecutable(), args, {
      cwd: options?.cwd ?? process.cwd(),
      timeout: options?.timeout ?? 10000,
      encoding: 'utf8',
      // Windows 上不加这个，每条 git 命令都会弹一个控制台窗口：检查更新会连着跑 fetch / rev-parse / tag list。
      windowsHide: true,
      // git 的 stderr 必须与下面的英文分类表（MISSING_REMOTE_REF_PATTERNS / UNREACHABLE_PATTERNS）解耦：
      // 用户 locale 是 zh_CN 时 git 打印「无法找到远程引用」，英文正则匹配不到，
      // 会把「远端分支被删」误报成网络/笼统失败。固定 C locale 让分类只依赖英文文案。
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    });
    return {
      code: res.status ?? (res.error ? 1 : 0),
      stdout: res.stdout ? res.stdout.trim() : '',
      stderr: res.stderr ? res.stderr.trim() : (res.error?.message ?? ''),
    };
  } catch (err: unknown) {
    return {
      code: 1,
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Use an explicit target, otherwise the configured upstream; untracked/detached installs keep master. */
export function resolveUpdateTarget(
  dir: string,
  options: Pick<CheckUpdateOptions, 'remote' | 'branch'> = {},
  git = execGit,
): { remote: string; branch: string } {
  if (options.remote || options.branch) {
    return { remote: options.remote || 'origin', branch: options.branch || 'master' };
  }
  const current = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: dir });
  if (current.code === 0 && current.stdout) {
    const remote = git(['config', '--get', `branch.${current.stdout}.remote`], { cwd: dir });
    const merge = git(['config', '--get', `branch.${current.stdout}.merge`], { cwd: dir });
    if (remote.code === 0 && remote.stdout && merge.code === 0 && merge.stdout.startsWith('refs/heads/')) {
      return { remote: remote.stdout, branch: merge.stdout.slice('refs/heads/'.length) };
    }
  }
  return { remote: 'origin', branch: 'master' };
}

// ----------------------------------------------------------------
// 更新目标的诊断文本：三种病因分开说，别把「分支没了」写成「网络不通」
// ----------------------------------------------------------------

/** 这些报错说明远端根本没有要 fetch 的分支（分支被删 / 改名 / 打错），与网络无关。 */
const MISSING_REMOTE_REF_PATTERNS = [/couldn't find remote ref/i, /remote ref does not exist/i];

/** 进程里根本没有 git：这不是网络问题，也不是分支问题，要单独说人话。 */
const GIT_MISSING_PATTERNS = [/spawnSync git ENOENT/i, /^git: (?:command )?not found$/im];

/** 这些报错才是真的连不上：域名/端口/鉴权/仓库路径不对。 */
const UNREACHABLE_PATTERNS = [
  /unable to access/i,
  /could not resolve host/i,
  /could not read from remote repository/i,
  /does not appear to be a git repository/i,
  /repository ['"].*['"] does not exist/i,
  /permission denied/i,
  /authentication failed/i,
  /host key verification failed/i,
  /connection (?:refused|reset|timed out)/i,
  /network is unreachable/i,
  /operation timed out/i,
  /ssh: connect to host/i,
  /returned error: 40[13]/i,
];

/** 取 git 的第一条有效错误行：fetch 失败后面常跟一大段 hint，只有第一行是病因。 */
function firstGitErrorLine(raw: string): string {
  const lines = raw.split('\n').map((line) => line.trim());
  return lines.find((line) => line && !line.startsWith('hint:')) ?? '';
}

export interface FetchFailure {
  /** missing-ref：远端没有这个分支；unreachable：网络/鉴权/地址不通；git-missing：进程里没有 git；other：其它，只报原文。 */
  reason: 'missing-ref' | 'unreachable' | 'git-missing' | 'other';
  /** 面向人的中文结论；`unreachable` 与 `other` 都带上 git 的原始错误行。 */
  message: string;
  /** git 打印的第一条有效错误行（已并入 message）。 */
  detail: string;
}

/**
 * 给 `git fetch` 的失败分类，别一律说「无法连接远程更新源」——
 * 部署 upstream 指向的分支在远端被删掉时也会 fetch 失败，那句提示会把人引去查网络。
 */
export function describeFetchFailure(stderr: string, remote: string, branch: string): FetchFailure {
  const raw = (stderr || '').trim();
  const detail = firstGitErrorLine(raw);
  const suffix = detail ? `（${detail}）` : '';
  if (MISSING_REMOTE_REF_PATTERNS.some((pattern) => pattern.test(raw))) {
    return {
      reason: 'missing-ref',
      detail,
      message:
        `部署 upstream 指向的分支在远端不存在：${remote}/${branch}${suffix}。` +
        `请检查分支名 ${branch} 是否已被删除或改名，或改用 --branch 指定正确的分支。`,
    };
  }
  if (GIT_MISSING_PATTERNS.some((pattern) => pattern.test(raw))) {
    return {
      reason: 'git-missing',
      detail,
      message:
        '这台机器上的 pi-bot 进程找不到 git 命令（检查更新和升级都要用它）。' +
        '请安装 Git for Windows，或把 git.exe 所在目录加进系统/用户 PATH 后重启 pi-bot；' +
        '也可以在启动 pi-bot 的环境里设置 PI_BOT_GIT，直接指向 git.exe。',
    };
  }
  if (UNREACHABLE_PATTERNS.some((pattern) => pattern.test(raw))) {
    return {
      reason: 'unreachable',
      detail,
      message: `无法连接远程更新源 ${remote}${suffix || '（网络超时或连接失败）'}`,
    };
  }
  return {
    reason: 'other',
    detail,
    message: detail || `git fetch ${remote} ${branch} 失败，且 git 未输出错误信息`,
  };
}

/** 脏工作树提示里最多列几条：目的是让人知道该去看什么，不是让他读整份 `git status`。 */
const DIRTY_TREE_PREVIEW_LINES = 5;

/** 把 `git status --porcelain` 的结果压成一句中文：前 5 条 + 「等 N 个文件」。 */
export function describeDirtyTree(result: { code: number; stdout: string; stderr: string }): string {
  if (result.code !== 0) {
    const detail = firstGitErrorLine(result.stderr) || '未知错误';
    return `无法确认工作树干净（git status --porcelain 执行失败：${detail}）`;
  }
  const entries = result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  if (entries.length === 0) return '无法确认工作树干净';
  const preview = entries.slice(0, DIRTY_TREE_PREVIEW_LINES).join('、');
  const more = entries.length > DIRTY_TREE_PREVIEW_LINES ? ` 等 ${entries.length} 个文件` : '';
  return `无法确认工作树干净，检测到未提交改动：${preview}${more}`;
}

// ----------------------------------------------------------------
// `--remote` / `--branch` 的 ref 名校验
// ----------------------------------------------------------------

/**
 * 保守白名单：只放行紧凑的 ref / remote 名。
 * 拒绝 `..`、`//`、`@{`、首尾 `/`、`.lock` 结尾这些 git 自己也不接受（或会造成歧义）的形态，
 * 免得非法值一路走到 `git fetch` 才报一句难懂的 `invalid refspec`，或者被拼进参数里当选项。
 */
const UPDATE_REF_RULES: Array<{ why: string; reject: (value: string) => boolean }> = [
  { why: '不允许以 - 开头（会被 git 当成选项）', reject: (value) => value.startsWith('-') },
  { why: '不允许包含 ..', reject: (value) => value.includes('..') },
  { why: '不允许出现连续斜杠 //', reject: (value) => value.includes('//') },
  { why: '不允许包含 @{', reject: (value) => value.includes('@{') },
  { why: '不允许以 / 开头或结尾', reject: (value) => value.startsWith('/') || value.endsWith('/') },
  { why: '不允许以 .lock 结尾', reject: (value) => value.endsWith('.lock') },
  { why: '只允许字母、数字与 . _ / -', reject: (value) => !/^[A-Za-z0-9._/-]+$/.test(value) },
];

/** 合法返回 undefined，非法返回中文错误（`kind` 只影响提示里的字眼）。 */
export function validateUpdateRef(kind: 'remote' | 'branch', value: string): string | undefined {
  const label = kind === 'branch' ? '分支名' : '远端名';
  const rule = UPDATE_REF_RULES.find((item) => item.reject(value));
  if (!rule) return undefined;
  return `--${kind} 的值不是合法的${label}：${value}（${rule.why}）`;
}

export function updateAncestryError(
  dir: string,
  targetLabel: string,
  git: typeof execGit = execGit,
  ref = 'FETCH_HEAD',
): string | undefined {
  const result = git(['merge-base', '--is-ancestor', 'HEAD', ref], { cwd: dir });
  if (result.code === 0) return undefined;
  return `无法安全快进更新到 ${targetLabel}：当前 HEAD 含目标未包含的提交，或无法确认提交祖先关系。` +
    '已保留当前代码，未执行合并或重启。请维护者核对部署分支及其 upstream，确认包含现有定制的已审核目标；' +
    'detached HEAD 或无 upstream 时默认检查最新稳定发版 tag。不要在生产直接 merge、rebase 或 reset。';
}

/** Full commit hash of `dir`, or `''` when it is not a git tree. */
export function headCommit(git: typeof execGit, dir: string): string {
  const res = git(['rev-parse', 'HEAD'], { cwd: dir, timeout: 10000 });
  return res.code === 0 ? res.stdout.trim() : '';
}

/** `package.json` version of the tree as it is *now* (after the merge, on success). */
export function packageVersion(dir: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export type UpgradeTargetKind = 'latest' | 'master' | 'tag' | 'branch';

export interface ResolvedUpgradeTarget {
  kind: UpgradeTargetKind;
  /** `origin` (or `--remote`) for fetch. */
  remote: string;
  /**
   * What `git merge --ff-only` should receive: a tag name, or `FETCH_HEAD` for the branch path.
   */
  mergeRef: string;
  /** Human label for errors and reports (`v0.38.16` or `origin/master`). */
  label: string;
  /** Branch name when `kind` is `branch` or `master`. */
  branch?: string;
  /** Arguments for `git fetch` (timeout is passed separately). */
  fetchArgs: string[];
}

const DEFAULT_REMOTE = 'origin';
const DEFAULT_MASTER_BRANCH = 'master';

/**
 * Validate `--target` / POST body: only `latest`, `master`, or a stable `vMAJOR.MINOR.PATCH` tag.
 * Returns a Chinese error, or `undefined` when the value is allowed.
 */
export function validateUpgradeTarget(value: string): string | undefined {
  if (value === 'latest' || value === 'master') return undefined;
  if (isStableReleaseTag(value)) return undefined;
  return `升级目标不合法：${value}（只允许 latest、master，或已存在的稳定发版 tag vMAJOR.MINOR.PATCH）`;
}

function readPackageVersionAtRef(
  dir: string,
  ref: string,
  fallback: string,
  git: typeof execGit,
): string {
  const showPkg = git(['show', `${ref}:package.json`], { cwd: dir });
  if (showPkg.code !== 0 || !showPkg.stdout) return fallback;
  try {
    const parsed = JSON.parse(showPkg.stdout) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : fallback;
  } catch {
    return fallback;
  }
}

/** Parse a `git ls-remote --tags` line into a tag name. Peels (`^{}`) and non-tag lines are ignored. */
export function remoteTagNameFromLsRemoteLine(line: string): string | undefined {
  const ref = line.trim().split(/[\t ]+/).pop() ?? '';
  if (!ref.startsWith('refs/tags/') || ref.endsWith('^{}')) return undefined;
  return ref.slice('refs/tags/'.length);
}

/**
 * Stable `vMAJOR.MINOR.PATCH` tags that still exist on `remote`, newest first.
 * Local-only tags are ignored. Does not delete local tags (no `--prune-tags`).
 */
export function listRemoteStableReleaseTags(
  dir: string,
  remote: string,
  git: typeof execGit = execGit,
  timeoutMs?: number,
): string[] | { error: string } {
  const res = git(['ls-remote', '--tags', remote], { cwd: dir, timeout: timeoutMs });
  if (res.code !== 0) {
    const failure = describeFetchFailure(res.stderr || res.stdout, remote, 'tags');
    return { error: failure.message };
  }
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const line of (res.stdout || '').split('\n')) {
    const name = remoteTagNameFromLsRemoteLine(line);
    if (!name || !isStableReleaseTag(name) || seen.has(name)) continue;
    seen.add(name);
    tags.push(name);
  }
  return sortStableReleaseTagsNewestFirst(tags);
}

export function latestRemoteStableReleaseTag(
  dir: string,
  remote: string,
  git: typeof execGit = execGit,
  timeoutMs?: number,
): string | undefined | { error: string } {
  const tags = listRemoteStableReleaseTags(dir, remote, git, timeoutMs);
  if ('error' in tags) return tags;
  return tags[0];
}

/** Local tag listing (tests / diagnostics only). Do not use this to pick an upgrade target. */
export function listStableReleaseTags(dir: string, git: typeof execGit = execGit): string[] {
  const res = git(['tag', '-l', 'v*.*.*', '--sort=-v:refname'], { cwd: dir });
  if (res.code !== 0 || !res.stdout) return [];
  return sortStableReleaseTagsNewestFirst(
    res.stdout.split('\n').map((line) => line.trim()).filter((tag) => isStableReleaseTag(tag)),
  );
}

export function latestStableReleaseTag(dir: string, git: typeof execGit = execGit): string | undefined {
  return listStableReleaseTags(dir, git)[0];
}

/**
 * Pick the stable tag checkUpdate / runUpgrade will merge.
 * `pinned` is an explicit `--target vX.Y.Z`; otherwise the newest remote stable tag is used.
 */
export function resolveRemoteStableTargetTag(
  dir: string,
  remote: string,
  pinned: string | undefined,
  git: typeof execGit = execGit,
  timeoutMs?: number,
): { tag: string; latestTag: string | undefined } | { error: string } {
  const tags = listRemoteStableReleaseTags(dir, remote, git, timeoutMs);
  if ('error' in tags) {
    return { error: `无法列出远端 tag：${tags.error}` };
  }
  const latestTag = tags[0];
  if (pinned) {
    if (!tags.includes(pinned)) {
      return { error: `远端不存在稳定发版 tag ${pinned}` };
    }
    return { tag: pinned, latestTag };
  }
  if (!latestTag) {
    return {
      error:
        '未找到稳定发版 tag（vMAJOR.MINOR.PATCH）。' +
        '若要跟踪未发布的 master，请使用高级选项或 --target master / --branch。',
    };
  }
  return { tag: latestTag, latestTag };
}

export interface RefInspection {
  commit: string;
  shortCommit: string;
  commitMessage: string;
  version: string;
  commitsBehind: number;
  commitsAhead: number;
  equal: boolean;
  /** HEAD is an ancestor of `ref` (can fast-forward to it). */
  headIsAncestor: boolean;
  /** `ref` is an ancestor of HEAD (HEAD is at or ahead of it). */
  refIsAncestor: boolean;
  ancestryError?: string;
}

export function inspectUpdateRef(
  dir: string,
  ref: string,
  label: string,
  currentVersion: string,
  git: typeof execGit = execGit,
): RefInspection | { error: string } {
  const resolved = git(['rev-parse', ref], { cwd: dir });
  if (resolved.code !== 0 || !resolved.stdout) {
    return { error: `找不到升级目标 ${label}` };
  }
  const commit = resolved.stdout.trim();
  const shortRes = git(['rev-parse', '--short', ref], { cwd: dir });
  const shortCommit = shortRes.code === 0 && shortRes.stdout ? shortRes.stdout : commit.slice(0, 7);
  const logRes = git(['log', '-1', '--format=%s', ref], { cwd: dir });
  const commitMessage = logRes.code === 0 ? logRes.stdout : '';
  const version = readPackageVersionAtRef(dir, ref, currentVersion, git);
  const behindRes = git(['rev-list', '--count', `HEAD..${ref}`], { cwd: dir });
  const aheadRes = git(['rev-list', '--count', `${ref}..HEAD`], { cwd: dir });
  const commitsBehind = behindRes.code === 0 ? parseInt(behindRes.stdout, 10) || 0 : 0;
  const commitsAhead = aheadRes.code === 0 ? parseInt(aheadRes.stdout, 10) || 0 : 0;
  const headIsAncestor = git(['merge-base', '--is-ancestor', 'HEAD', ref], { cwd: dir }).code === 0;
  const refIsAncestor = git(['merge-base', '--is-ancestor', ref, 'HEAD'], { cwd: dir }).code === 0;
  const equal = commit === headCommit(git, dir) || (commitsBehind === 0 && commitsAhead === 0 && headIsAncestor);
  const ancestryError = headIsAncestor ? undefined : updateAncestryError(dir, label, git, ref);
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

export function readChangelogForRef(
  dir: string,
  ref: string,
  currentVersion: string,
  targetVersion: string,
  git: typeof execGit,
): { changelogText: string; changelog: string[] } {
  const shown = git(['show', `${ref}:CHANGELOG.md`], { cwd: dir });
  if (shown.code !== 0 || !shown.stdout) {
    return { changelogText: '', changelog: [] };
  }
  const changelogText = joinChangelogRange(shown.stdout, currentVersion, targetVersion);
  return {
    changelogText,
    changelog: changelogText ? changelogText.split('\n') : [],
  };
}

function fetchTags(dir: string, remote: string, timeoutMs: number, git: typeof execGit) {
  return git(['fetch', '--tags', '--prune', remote], { cwd: dir, timeout: timeoutMs });
}

function inspectUnpublishedMaster(
  dir: string,
  remote: string,
  currentVersion: string,
  git: typeof execGit,
): UnpublishedMasterInfo | undefined {
  const ref = `${remote}/${DEFAULT_MASTER_BRANCH}`;
  const exists = git(['rev-parse', '--verify', '--quiet', ref], { cwd: dir });
  if (exists.code !== 0) return undefined;
  const inspection = inspectUpdateRef(dir, ref, ref, currentVersion, git);
  if ('error' in inspection) return undefined;
  return {
    available: !inspection.ancestryError && inspection.headIsAncestor && !inspection.equal && inspection.commitsBehind > 0,
    commitsBehind: inspection.commitsBehind,
    commit: inspection.shortCommit,
    commitMessage: inspection.commitMessage,
    version: inspection.version,
  };
}

/**
 * Decide what checkUpdate / runUpgrade will fetch and merge.
 *
 * Explicit `--remote` / `--branch` keep their old meaning (follow that branch tip via FETCH_HEAD).
 * Otherwise the default is the latest stable release tag; `--target master` / `--target vX.Y.Z`
 * select the advanced or pinned-tag paths.
 */
export function resolveUpgradePullTarget(
  dir: string,
  options: Pick<CheckUpdateOptions, 'remote' | 'branch' | 'target'> = {},
  git: typeof execGit = execGit,
): ResolvedUpgradeTarget | { error: string } {
  if (options.remote || options.branch) {
    const remote = options.remote || DEFAULT_REMOTE;
    const branch = options.branch || DEFAULT_MASTER_BRANCH;
    return {
      kind: 'branch',
      remote,
      branch,
      mergeRef: 'FETCH_HEAD',
      label: `${remote}/${branch}`,
      fetchArgs: [remote, branch],
    };
  }

  const remote = DEFAULT_REMOTE;
  const rawTarget = options.target ?? 'latest';
  const invalid = validateUpgradeTarget(rawTarget);
  if (invalid) return { error: invalid };

  if (rawTarget === 'master') {
    return {
      kind: 'master',
      remote,
      branch: DEFAULT_MASTER_BRANCH,
      mergeRef: 'FETCH_HEAD',
      label: `${remote}/${DEFAULT_MASTER_BRANCH}`,
      fetchArgs: [remote, DEFAULT_MASTER_BRANCH],
    };
  }

  if (isStableReleaseTag(rawTarget)) {
    return {
      kind: 'tag',
      remote,
      mergeRef: rawTarget,
      label: rawTarget,
      fetchArgs: ['--tags', '--prune', remote],
    };
  }

  return {
    kind: 'latest',
    remote,
    mergeRef: '', // filled in after fetch, when the newest tag is known
    label: '最新稳定发版 tag',
    fetchArgs: ['--tags', '--prune', remote],
  };
}

function emptyCheck(
  currentVersion: string,
  currentCommit: string,
  currentCommitMessage: string,
  extra: Partial<UpdateCheckResult>,
): UpdateCheckResult {
  return {
    currentVersion,
    currentCommit,
    currentCommitMessage,
    latestVersion: currentVersion,
    latestCommit: currentCommit,
    latestCommitMessage: currentCommitMessage,
    hasUpdate: false,
    commitsBehind: 0,
    changelog: [],
    isGitRepo: true,
    ...extra,
  };
}

/**
 * HEAD 所在的最近稳定发版 tag，去掉 `v`（`1.2.3` 形态）；取不到返回 `undefined`。
 *
 * 这是「当前版本」和 CHANGELOG 区间起点的唯一来源：工作树的 `package.json` 可能被本地改过版本号
 * （带定制提交的部署常见），拿它当左开起点会把已经包含的版本段过滤掉——明明有更新说明却显示
 * 「该版本没有更新说明」，顶部「当前版本」也会报成一个从没发布过的号。
 * `git describe` 只看得见从 HEAD 可达的 tag，所以「HEAD 已经包含这一版」天然成立。
 */
export function currentReleaseTagVersion(dir: string, git: typeof execGit = execGit): string | undefined {
  // `--exclude 'v*-*'` 让 pre-release（v1.2.3-rc.1）不参与「最近 tag」的挑选，否则它会顶掉真正的上一个发版。
  const res = git(['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', '--exclude', 'v*-*', 'HEAD'], {
    cwd: dir,
    timeout: 10000,
  });
  if (res.code !== 0 || !res.stdout) return undefined;
  const tag = res.stdout.split('\n')[0]?.trim() ?? '';
  return isStableReleaseTag(tag) ? normalizeVersion(tag) : undefined;
}

/**
 * 「没有更新可拉」这句话的唯一来源。
 *
 * 稳定通道比的是发版 tag，所以说「已是最新发版 vX」；分支通道比的是分支尖，分支不是发版，
 * 措辞里就不能出现「发版」。`checkUpdate()` 与 `runUpgrade()` 都从这里取词，免得同一输入两个答案。
 */
export function noUpdateNotice(channel: 'stable' | 'branch', label: string): string {
  return channel === 'stable'
    ? `已是最新发版 ${label}（当前还含未发布提交）`
    : `已是最新 ${label}（当前还含未发布提交）`;
}

/** Check for updates against the same target used by runUpgrade. */
export async function checkUpdate(options: CheckUpdateOptions = {}): Promise<UpdateCheckResult> {
  const targetDir = findRepoRoot(options.targetDir);
  const timeoutMs = options.timeoutMs ?? 10000;

  // 工作树 `package.json` 只是兜底：定制部署常把版本号改在工作树里，拿它当「当前版本」
  // 会同时污染顶部显示与 CHANGELOG 区间起点（见 currentReleaseTagVersion 的注释）。
  let packageJsonVersion = '0.1.0';
  try {
    const pkgPath = path.join(targetDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
      if (typeof pkg.version === 'string') packageJsonVersion = pkg.version;
    }
  } catch {
    // ignore
  }
  const currentVersion = currentReleaseTagVersion(targetDir) ?? packageJsonVersion;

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

  const headRev = execGit(['rev-parse', '--short', 'HEAD'], { cwd: targetDir });
  const currentCommit = headRev.code === 0 && headRev.stdout ? headRev.stdout : 'unknown';
  const headLog = execGit(['log', '-1', '--format=%s'], { cwd: targetDir });
  const currentCommitMessage = headLog.code === 0 ? headLog.stdout : '';

  const resolved = resolveUpgradePullTarget(targetDir, options);
  if ('error' in resolved) {
    return emptyCheck(currentVersion, currentCommit, currentCommitMessage, { error: `检查更新失败: ${resolved.error}` });
  }

  const fetchRes = execGit(['fetch', ...resolved.fetchArgs], { cwd: targetDir, timeout: timeoutMs });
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
    const selected = resolveRemoteStableTargetTag(targetDir, resolved.remote, pinned, execGit, timeoutMs);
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

    const inspection = inspectUpdateRef(targetDir, targetTag, targetTag, currentVersion);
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
    const { changelogText, changelog } = readChangelogForRef(
      targetDir,
      targetTag,
      currentVersion,
      targetVersion,
      execGit,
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
      unpublishedMaster: inspectUnpublishedMaster(targetDir, resolved.remote, currentVersion, execGit),
    };
  }

  // Branch / master path: follow FETCH_HEAD (same as the historical lightweight fetch).
  const remoteTarget = 'FETCH_HEAD';
  const inspection = inspectUpdateRef(targetDir, remoteTarget, resolved.label, currentVersion);
  if ('error' in inspection) {
    return emptyCheck(currentVersion, currentCommit, currentCommitMessage, {
      channel: 'branch',
      targetRef: resolved.label,
      error: `检查更新失败: ${inspection.error}`,
    });
  }
  const targetVersion = inspection.version;
  const notes = readChangelogForRef(targetDir, remoteTarget, currentVersion, targetVersion, execGit);
  let changelog = notes.changelog;
  let changelogText = notes.changelogText;
  if (changelog.length === 0 && inspection.commitsBehind > 0) {
    const logRes = execGit(['log', '--format=%h %s', '-n', '20', `HEAD..${remoteTarget}`], { cwd: targetDir });
    if (logRes.code === 0 && logRes.stdout) {
      changelog = logRes.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      changelogText = changelog.join('\n');
    }
  }
  // HEAD 超前分支尖（部署带着未发布提交）：`git merge --ff-only` 本来无事可做，不构成风险，
  // `runUpgrade()` 在这里返回 ok:true，所以「检查更新」不能报「无法安全快进」——同一输入给两个答案，
  // 脚本只会按先看到的那个误判失败。真分叉（两边各有独有提交）仍然报错。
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

export {
  isStableReleaseTag,
  joinChangelogRange,
  MISSING_CHANGELOG_MESSAGE,
  normalizeVersion,
  sortStableReleaseTagsNewestFirst,
};
