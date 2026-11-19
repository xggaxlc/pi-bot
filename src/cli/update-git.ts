import child_process from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface CheckUpdateOptions {
  timeoutMs?: number;
  targetDir?: string;
  remote?: string;
  branch?: string;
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
    const res = child_process.spawnSync('git', args, {
      cwd: options?.cwd ?? process.cwd(),
      timeout: options?.timeout ?? 10000,
      encoding: 'utf8',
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
  /** missing-ref：远端没有这个分支；unreachable：网络/鉴权/地址不通；other：其它，只报原文。 */
  reason: 'missing-ref' | 'unreachable' | 'other';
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

export function updateAncestryError(dir: string, remote: string, branch: string, git = execGit): string | undefined {
  const result = git(['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD'], { cwd: dir });
  if (result.code === 0) return undefined;
  return `无法安全快进更新到 ${remote}/${branch}：当前 HEAD 含目标未包含的提交，或无法确认提交祖先关系。` +
    '已保留当前代码，未执行合并或重启。请维护者核对部署分支及其 upstream，确认包含现有定制的已审核目标；' +
    'detached HEAD 或无 upstream 时默认检查 origin/master。不要在生产直接 merge、rebase 或 reset。';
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

/** Check for updates against the same target used by runUpgrade. */
export async function checkUpdate(options: CheckUpdateOptions = {}): Promise<UpdateCheckResult> {
  const targetDir = findRepoRoot(options.targetDir);
  const { remote, branch } = resolveUpdateTarget(targetDir, options);
  const timeoutMs = options.timeoutMs ?? 10000;

  // 1. Current version from local package.json
  let currentVersion = '0.1.0';
  try {
    const pkgPath = path.join(targetDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.version) currentVersion = pkg.version;
    }
  } catch {
    // ignore
  }

  // 1.1 Check git repository presence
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

  // 2. Local commit hash and log
  const headRev = execGit(['rev-parse', '--short', 'HEAD'], { cwd: targetDir });
  const currentCommit = headRev.code === 0 && headRev.stdout ? headRev.stdout : 'unknown';
  const headLog = execGit(['log', '-1', '--format=%s'], { cwd: targetDir });
  const currentCommitMessage = headLog.code === 0 ? headLog.stdout : '';

  // 3. Fetch remote updates
  const fetchRes = execGit(['fetch', remote, branch], { cwd: targetDir, timeout: timeoutMs });
  if (fetchRes.code !== 0) {
    const failure = describeFetchFailure(fetchRes.stderr || fetchRes.stdout, remote, branch);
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
      error: `检查更新失败: ${failure.message}`,
    };
  }

  // 4. Remote commit hash and log
  // FETCH_HEAD is the exact ref just fetched, even with a narrow/custom fetch refspec.
  const remoteTarget = 'FETCH_HEAD';
  const remoteRev = execGit(['rev-parse', '--short', remoteTarget], { cwd: targetDir });
  const latestCommit = remoteRev.code === 0 && remoteRev.stdout ? remoteRev.stdout : currentCommit;
  const remoteLog = execGit(['log', '-1', '--format=%s', remoteTarget], { cwd: targetDir });
  const latestCommitMessage = remoteLog.code === 0 ? remoteLog.stdout : '';

  // 5. Remote package.json version
  let latestVersion = currentVersion;
  const showPkg = execGit(['show', `${remoteTarget}:package.json`], { cwd: targetDir });
  if (showPkg.code === 0 && showPkg.stdout) {
    try {
      const parsed = JSON.parse(showPkg.stdout);
      if (parsed.version) latestVersion = parsed.version;
    } catch {
      // ignore
    }
  }

  // 6. Commits behind
  const behindRes = execGit(['rev-list', '--count', `HEAD..${remoteTarget}`], { cwd: targetDir });
  const commitsBehind = behindRes.code === 0 ? parseInt(behindRes.stdout, 10) || 0 : 0;

  // 7. Changelog
  let changelog: string[] = [];
  if (commitsBehind > 0) {
    const logRes = execGit(['log', '--format=%h %s', '-n', '20', `HEAD..${remoteTarget}`], { cwd: targetDir });
    if (logRes.code === 0 && logRes.stdout) {
      changelog = logRes.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    }
  }

  const error = updateAncestryError(targetDir, remote, branch);
  const hasUpdate = !error && commitsBehind > 0;

  return {
    currentVersion,
    currentCommit,
    currentCommitMessage,
    latestVersion,
    latestCommit,
    latestCommitMessage,
    hasUpdate,
    error,
    commitsBehind,
    changelog,
    isGitRepo: true,
  };
}
