import child_process from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkHttpHealth } from './status.js';
import type { HealthCheckResult } from './status.js';
import { restartDaemon, stopDaemon } from './daemon.js';
import {
  BACKUP_TARGETS,
  backupDatabases,
  changedLockfiles,
  checkInFlightWork,
  formatInFlightReport,
  lockfileFingerprints,
  readUpgradeNotes,
  resolveDataDir,
  writeUpgradeReport,
} from './upgrade-guard.js';
import type {
  BackupReport,
  ProbeReport,
  RollbackReport,
  UpgradeReport,
} from './upgrade-guard.js';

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

export interface RunUpgradeOptions {
  detach?: boolean;
  liveDir?: string;
  port?: number;
  targetDir?: string;
  skipPull?: boolean;
  remote?: string;
  branch?: string;
  skipTypecheck?: boolean;
  skipBuild?: boolean;
  skipRestart?: boolean;
  skipHealthProbe?: boolean;
  onProgress?: (step: number, total: number, message: string) => void;
  /** Data directory holding `bot.db`, `runtime.db` and `backups/`; defaults to `PI_BOT_DATA`, then `~/.pi-bot`. */
  dataDir?: string;
  /** Skip the in-flight gate (troubleshooting only: it is the thing that keeps a restart from killing work). */
  skipPreflight?: boolean;
  /** Skip the automatic `VACUUM INTO` backup before the merge (troubleshooting / tests only). */
  skipBackup?: boolean;
  /** Backup sets to keep, this one included. */
  keepBackups?: number;
  /** How long the post-restart health probe may take; defaults to 30s (`G-3`). */
  probeTimeoutMs?: number;
  /** Delay between health probe attempts; defaults to 1s. */
  probeIntervalMs?: number;
  // ---- Seams. Production uses the defaults; tests inject fakes so nothing touches a real service. ----
  execGit?: typeof execGit;
  runCommand?: typeof runCommand;
  probeHealth?: (port: number, timeoutMs?: number) => Promise<HealthCheckResult>;
  restartService?: (config: { dataDir: string }) => Promise<{ ok: boolean; message: string }>;
  stopService?: (config: { dataDir: string }) => Promise<{ ok: boolean; message: string }>;
  verifyBackup?: (file: string) => { ok: boolean; error?: string };
  now?: () => number;
  /** Write `upgrade-status.json` so the web dialog can follow a detached upgrade; on by default. */
  writeStatus?: boolean;
}

/**
 * What `runUpgrade()` hands back: the two legacy fields the CLI and the route already read (`ok`, `message`,
 * `version`) plus the structured report the dialog renders (in-flight list, backup paths, deps, probe, rollback).
 */
export type UpgradeResult = UpgradeReport;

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
  } catch (err: any) {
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

function updateAncestryError(dir: string, remote: string, branch: string, git = execGit): string | undefined {
  const result = git(['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD'], { cwd: dir });
  if (result.code === 0) return undefined;
  return `无法安全快进更新到 ${remote}/${branch}：当前 HEAD 含目标未包含的提交，或无法确认提交祖先关系。` +
    '已保留当前代码，未执行合并或重启。请维护者核对部署分支及其 upstream，确认包含现有定制的已审核目标；' +
    'detached HEAD 或无 upstream 时默认检查 origin/master。不要在生产直接 merge、rebase 或 reset。';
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

/**
 * Execute command returning promise of success/failure.
 */
function runCommand(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      const child = child_process.spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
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
    } catch (err: any) {
      resolve({ code: 1, stdout: '', stderr: err?.message || String(err) });
    }
  });
}

/**
 * Copy directory recursively.
 */
function copyDirSync(src: string, dest: string): void {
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
 * Steps of one upgrade, in the order the report and the CLI print them.
 *
 * `rollback` is last on purpose: it only runs after `probe` failed, and the web dialog uses this order
 * to lay the timeline out.
 */
const UPGRADE_STEPS = ['preflight', 'backup', 'pull', 'deps', 'typecheck', 'build', 'sync', 'restart', 'probe', 'rollback'] as const;
type UpgradeStepName = (typeof UPGRADE_STEPS)[number];

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Full commit hash of `dir`, or `''` when it is not a git tree. */
function headCommit(git: typeof execGit, dir: string): string {
  const res = git(['rev-parse', 'HEAD'], { cwd: dir, timeout: 10000 });
  return res.code === 0 ? res.stdout.trim() : '';
}

/** `package.json` version of the tree as it is *now* (after the merge, on success). */
function packageVersion(dir: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Poll `/health` until it answers or the window closes.
 *
 * The clock here is real time on purpose: a test injects a fake `now` for timestamps, and a probe loop
 * that trusts it would spin forever.
 */
async function waitForHealth(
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

/**
 * Run smooth automated upgrade pipeline.
 *
 * Order is the whole insurance policy (P-h / G-3), and it has to stay this way:
 *
 *   1. **在途检查** before anything touches git: a restart interrupts every non-terminal harness task.
 *   2. **VACUUM INTO 备份** before the merge: the call that changes the code is the point of no return.
 *   3. **lockfile 变化才 npm ci**: a lockfile change means the new code needs different dependencies.
 *   4. **探活失败自动回滚**: back to the pre-upgrade commit, restore both databases, restart, probe again.
 *
 * Both entry points land here — `pi-bot upgrade` (CLI) and `POST /api/system/upgrade` (web) — so the
 * gate cannot be bypassed by picking the other door.
 */
export async function runUpgrade(options: RunUpgradeOptions = {}): Promise<UpgradeResult> {
  const targetDir = findRepoRoot(options.targetDir);
  // 仅当 options.liveDir 显式传入或 process.env.PI_BOT_LIVE_DIR 显式设置，且该目录真实存在时，才视为独立 live worktree
  const explicitLiveDir = options.liveDir ?? (process.env.PI_BOT_LIVE_DIR ? path.resolve(process.env.PI_BOT_LIVE_DIR) : undefined);
  const isSingleDir = !explicitLiveDir || !fs.existsSync(explicitLiveDir) || path.resolve(explicitLiveDir) === path.resolve(targetDir);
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
  // 探活窗口要能覆盖「服务真的启动完」：启动耗时随存量数据增长（生产在 558 个 thread、
  // 215MB memory.db 时约 31 秒），30 秒窗口会卡在边界，表现为「探活失败 → 自动回滚」的假失败。
  const probeTimeoutMs = options.probeTimeoutMs ?? 90000;
  const probeIntervalMs = options.probeIntervalMs ?? 1000;
  const totalSteps = UPGRADE_STEPS.length;

  const report: UpgradeReport = { ok: false, message: '', finished: false, startedAt: now(), steps: [] };
  const persist = (): void => {
    if (options.writeStatus !== false) writeUpgradeReport(dataDir, report);
  };
  const addStep = (step: string, ok: boolean, message: string): void => {
    report.steps.push({ step, ok, message });
    persist();
  };
  const progress = (step: UpgradeStepName, message: string): void => {
    report.current = step;
    notify(UPGRADE_STEPS.indexOf(step) + 1, totalSteps, message);
    persist();
  };
  const finish = (ok: boolean, message: string): UpgradeResult => {
    report.ok = ok;
    report.message = message;
    report.finished = true;
    report.finishedAt = now();
    delete report.current;
    persist();
    return report;
  };

  // ----------------------------------------------------------------
  // 步骤 1: 在途工作检查（前置闸门，必须早于 git fetch）
  // ----------------------------------------------------------------
  if (!options.skipPreflight) {
    progress('preflight', '检查在途工作（harness 任务非终态：running / waiting / sleeping 都算）...');
    const inFlight = checkInFlightWork({ dataDir });
    report.inFlight = inFlight;
    if (inFlight.blocked) {
      const lines = formatInFlightReport(inFlight);
      addStep('preflight', false, lines.join('\n'));
      const detail = lines.map((line) => (line.startsWith('  ') ? line : `${line}`)).join('\n');
      return finish(false, `拒绝升级：${detail}`);
    }
    const preflightMsg = inFlight.error
      ? `⚠️ ${inFlight.message}（原因：${inFlight.error}）`
      : inFlight.message;
    if (inFlight.error) {
      progress('preflight', preflightMsg);
    }
    addStep('preflight', true, preflightMsg);
  }

  // Handle detached execution request. The gate above already ran, so a refusal never leaves a stray
  // process behind; the child repeats the check (and does the backup) as the process that really merges.
  if (options.detach) {
    const scratchDir = path.join(targetDir, 'scratch');
    fs.mkdirSync(scratchDir, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logFile = path.join(scratchDir, `upgrade-${timestamp}.log`);
    report.version = packageVersion(targetDir);

    try {
      const logFd = fs.openSync(logFile, 'a');
      const binScript = path.join(targetDir, 'bin/pi-bot.mjs');

      // Pin the selected target across the detached CLI handoff (do not silently fall back to master).
      const updateTarget = resolveUpdateTarget(targetDir, options, git);
      const targetArgs = ['--remote', updateTarget.remote, '--branch', updateTarget.branch];
      let child: child_process.ChildProcess | undefined;
      let usedSystemdScope = false;
      const spawnDetached = (command: string, args: string[]) =>
        child_process.spawn(command, args, {
          cwd: targetDir,
          detached: true,
          stdio: ['ignore', logFd, logFd],
          env: {
            ...process.env,
            ...(isSingleDir ? {} : { PI_BOT_LIVE_DIR: liveDir }),
            PI_BOT_PORT: String(port),
            PI_BOT_DATA: dataDir,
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

      const scopeInfo = usedSystemdScope ? ' (systemd transient scope)' : '';
      const launchMessage =
        `平滑升级任务已脱钩在后台启动 (PID: ${child.pid}${scopeInfo})，日志路径: ${logFile}；` +
        '合并前的在途复核、数据库备份与探活回滚都在后台进程里继续，结果见「升级进度」';
      // 落盘的 upgrade-status.json 必须保持 finished: false，避免前端轮询在子进程写下第一步之前误判为已完成。
      report.current = 'preflight';
      report.message = launchMessage;
      persist();
      return {
        ...report,
        ok: true,
      };
    } catch (err: any) {
      return finish(false, `脱钩启动平滑升级失败: ${err?.message || String(err)}`);
    }
  }

  // ----------------------------------------------------------------
  // 步骤 2: 自动备份（VACUUM INTO，合并之前）
  // ----------------------------------------------------------------
  progress('backup', `备份数据库到 ${path.join(dataDir, 'backups')} (VACUUM INTO)...`);
  const stateTargets = BACKUP_TARGETS.filter((target) => fs.existsSync(path.join(dataDir, target)));
  if (!options.skipBackup) {
    if (stateTargets.length === 0) {
      addStep('backup', true, `数据目录 ${dataDir} 里还没有数据库（${BACKUP_TARGETS.join(' / ')}），跳过备份`);
    } else {
      let backup: BackupReport | undefined;
      try {
        backup = await backupDatabases({
          dataDir,
          keep: options.keepBackups,
          now,
          verify: options.verifyBackup,
        });
        report.backup = backup;
        const names = backup.files.map((file) => path.basename(file.file));
        addStep(
          'backup',
          true,
          `已备份 ${names.join(', ')} → ${path.join(backup.dir)}\n` +
            `校验: integrity_check ok；保留最近 ${backup.kept} 份` +
            (backup.removed.length > 0 ? `，本次清理旧备份 ${backup.removed.length} 个` : ''),
        );
      } catch (error) {
        const message = `备份失败，已中止升级（代码未改动、服务未重启）：${messageOf(error)}`;
        addStep('backup', false, message);
        return finish(false, message);
      }
    }
  }

  // Lockfile fingerprints must come from the tree *before* the merge: that difference is what decides
  // whether the new code needs `npm ci`.
  const locksBefore = lockfileFingerprints(targetDir);
  const headBefore = headCommit(git, targetDir);
  if (headBefore) report.fromCommit = headBefore.slice(0, 7);

  /**
   * Put the tree, its dependencies and both databases back where they were (G-3).
   *
   * Called on a failed post-restart probe, and on a failing `npm ci` (which must leave the old commit).
   * Every failure inside is collected and reported with the manual steps: a rollback that half-worked is
   * worse than one that says what is still wrong.
   */
  const rollback = async (reason: string): Promise<RollbackReport> => {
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
      if (!isSingleDir) resetTo(liveDir, `生产目录 ${liveDir}`);
    }

    // Dependencies follow the lockfile: the rollback reset it, so the tree needs the old set back.
    if (report.dependencies?.reinstalled) {
      for (const dir of report.dependencies.dirs) {
        const absolute = dir ? path.join(targetDir, dir) : targetDir;
        const res = await command('npm', ['ci'], absolute);
        if (res.code !== 0) problems.push(`重装旧依赖失败 (${dir || '.'}): ${res.stderr || res.stdout}`);
        else notes.push(`已按旧 lockfile 重装依赖 (${dir || '.'})`);
      }
    }

    // The database files must not be swapped under a live process, and a stale `-wal` next to a
    // restored image is a corrupt database: stop, move the journals aside, then copy.
    const stopRes = await stopService({ dataDir });
    if (!stopRes.ok) problems.push(`停止服务失败（数据库文件可能仍被占用）: ${stopRes.message}`);

    for (const file of report.backup?.files ?? []) {
      const target = path.join(dataDir, file.target);
      try {
        for (const suffix of ['-wal', '-shm']) {
          const journal = `${target}${suffix}`;
          if (fs.existsSync(journal)) fs.renameSync(journal, `${journal}.rolled-back-${Date.now()}`);
        }
        fs.copyFileSync(file.file, target);
        result.restored.push(target);
        notes.push(`已恢复 ${file.target}`);
      } catch (error) {
        problems.push(`恢复 ${file.target} 失败: ${messageOf(error)}`);
      }
    }
    if ((report.backup?.files.length ?? 0) === 0) notes.push('本次升级没有生成备份，数据库未改动');

    const restartRes = await restartService({ dataDir });
    if (!restartRes.ok) problems.push(`回滚后重启失败: ${restartRes.message}`);
    else notes.push('已重启服务');

    const probe = await waitForHealth(probeHealth, port, probeTimeoutMs, probeIntervalMs);
    // The rollback's own probe lives on the rollback report: `UpgradeReport.probe` keeps the failure that
    // *caused* the rollback, otherwise the dialog would show 「探活通过」 for a version that never came up.
    result.probe = probe;
    if (probe.ok) notes.push('回滚后探活通过');
    else problems.push(`回滚后探活仍失败: ${probe.error}`);

    result.ok = problems.length === 0;
    if (result.ok) {
      result.message = `已回滚到 ${headBefore.slice(0, 7)}（原因：${reason}）。${notes.join('；')}`;
    } else {
      const backupPaths = (report.backup?.files ?? []).map((file) => file.file);
      result.message =
        `自动回滚未完全成功，需要手动处理：${problems.join('；')}。\n` +
        `手动步骤：① 在 ${targetDir} 执行 git reset --hard ${headBefore || '<升级前的 commit>'}` +
        `${isSingleDir ? '' : `，并在 ${liveDir} 做同样的事`}；` +
        `② 停服务后删除 ${dataDir} 下的 *-wal / *-shm，` +
        (backupPaths.length > 0
          ? `再用备份覆盖同名文件：${backupPaths.join(', ')}`
          : '（本次没有备份，无法恢复数据库）') +
        `；③ 重启服务并确认 /health 恢复。`;
    }
    return result;
  };

  // ----------------------------------------------------------------
  // 步骤 3: 代码快进拉取 (git pull)
  // ----------------------------------------------------------------
  progress('pull', '拉取最新代码 (git fetch & merge --ff-only)...');
  if (!options.skipPull) {
    const isGitRepo = fs.existsSync(path.join(targetDir, '.git'));
    if (!isGitRepo) {
      return finish(false, '步骤 pull 代码快进拉取失败: 当前运行环境非 Git 仓库，无法执行 git pull');
    }

    const { remote, branch } = resolveUpdateTarget(targetDir, options, git);
    const dirty = git(['status', '--porcelain'], { cwd: targetDir });
    if (dirty.code !== 0 || dirty.stdout) {
      // 只报前几条脏文件：维护者要知道「去看什么」，不是要读整份 git status。
      return finish(
        false,
        `拒绝升级：${describeDirtyTree(dirty)}；请先由维护者检查并保存改动，代码未合并、服务未重启。`,
      );
    }

    const fetchRes = git(['fetch', remote, branch], { cwd: targetDir, timeout: 30000 });
    if (fetchRes.code !== 0) {
      const failure = describeFetchFailure(fetchRes.stderr || fetchRes.stdout, remote, branch);
      return finish(false, `步骤 pull 代码拉取失败: git fetch ${remote} ${branch} 未能成功\n${failure.message}`);
    }

    const ancestryError = updateAncestryError(targetDir, remote, branch, git);
    if (ancestryError) return finish(false, ancestryError);

    const mergeRes = git(['merge', '--ff-only', 'FETCH_HEAD'], { cwd: targetDir });
    if (mergeRes.code !== 0) {
      return finish(
        false,
        `步骤 pull 代码快进合并失败: git merge --ff-only FETCH_HEAD 未能快进合并\n${mergeRes.stderr || mergeRes.stdout}`,
      );
    }
    const headAfter = headCommit(git, targetDir);
    if (headAfter) report.toCommit = headAfter.slice(0, 7);
    addStep('pull', true, `代码已快进到 ${report.toCommit ?? 'FETCH_HEAD'}`);
  } else {
    addStep('pull', true, '按参数跳过代码拉取（skipPull）');
  }

  // ----------------------------------------------------------------
  // 步骤 4: 依赖（lockfile 变了才 npm ci）
  // ----------------------------------------------------------------
  const locksAfter = lockfileFingerprints(targetDir);
  const changed = changedLockfiles(locksBefore, locksAfter);
  report.dependencies = { reinstalled: false, changed, dirs: [] };
  progress('deps', changed.length > 0 ? `依赖有变化 (${changed.join(', ')})，执行 npm ci...` : '依赖无变化，跳过 npm ci');
  if (changed.length > 0) {
    for (const lock of changed) {
      const dir = lock.startsWith('web/') ? path.join(targetDir, 'web') : targetDir;
      const label = lock.startsWith('web/') ? 'web' : '.';
      const ciRes = await command('npm', ['ci'], dir);
      if (ciRes.code !== 0) {
        const failure = await rollback(`npm ci 失败 (${label}): ${ciRes.stderr || ciRes.stdout}`);
        report.rollback = failure;
        return finish(
          false,
          `步骤 deps 依赖安装失败: npm ci 在 ${dir} 未通过，已中止升级并保留原 commit ${headBefore.slice(0, 7)}\n` +
            `${ciRes.stderr || ciRes.stdout}\n${failure.message}`,
        );
      }
      report.dependencies.dirs.push(lock.startsWith('web/') ? 'web' : '');
      addStep('deps', true, `npm ci 完成 (${label})`);
    }
    report.dependencies.reinstalled = true;
  } else {
    addStep('deps', true, 'lockfile 与前一份一致，跳过 npm ci');
  }

  // ----------------------------------------------------------------
  // 步骤 5: 质量门禁检查 npm run typecheck
  // ----------------------------------------------------------------
  progress('typecheck', '执行 TypeScript 质量门禁检查 (npm run typecheck)...');
  if (!options.skipTypecheck) {
    const typecheckRes = await command('npm', ['run', 'typecheck'], targetDir);
    if (typecheckRes.code !== 0) {
      // 还没重启：代码退回旧 commit（服务本来就在跑旧代码），不留一棵半升级的树。
      if (!options.skipPull && headBefore) {
        report.rollback = await rollback(`npm run typecheck 未通过`);
      }
      return finish(
        false,
        `步骤 typecheck 质量门禁检查失败: npm run typecheck 未通过\n${typecheckRes.stderr || typecheckRes.stdout}` +
          (report.rollback ? `\n${report.rollback.message}` : ''),
      );
    }
    addStep('typecheck', true, 'npm run typecheck 通过');
  }

  // ----------------------------------------------------------------
  // 步骤 6: 编译生产前端静态资源 npm run build:web
  // ----------------------------------------------------------------
  progress('build', '编译生产前端静态资源 (npm run build:web)...');
  if (!options.skipBuild) {
    const buildRes = await command('npm', ['run', 'build:web'], targetDir);
    if (buildRes.code !== 0) {
      if (!options.skipPull && headBefore) report.rollback = await rollback('npm run build:web 未通过');
      return finish(
        false,
        `步骤 build 编译前端失败: npm run build:web 未通过\n${buildRes.stderr || buildRes.stdout}` +
          (report.rollback ? `\n${report.rollback.message}` : ''),
      );
    }
    const publicIndex = path.join(targetDir, 'public/index.html');
    if (!fs.existsSync(publicIndex)) {
      return finish(false, '步骤 build 编译前端失败: public/index.html 未生成');
    }
    addStep('build', true, '前端静态资源已生成');
  }

  // ----------------------------------------------------------------
  // 步骤 7: 代码同步与生产目录适配
  // ----------------------------------------------------------------
  if (isSingleDir) {
    progress('sync', `单目录生产环境 (${targetDir})，代码与静态资源已就地就绪，跳过外部目录同步...`);
    addStep('sync', true, '单目录生产环境，跳过外部目录同步');
  } else {
    progress('sync', `代码同步，更新生产目录 (${liveDir})...`);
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
    addStep('sync', true, `已同步到生产目录 ${liveDir}`);
  }

  // ----------------------------------------------------------------
  // 步骤 8: 平滑重启服务
  // ----------------------------------------------------------------
  progress('restart', '执行脱钩平滑重启...');
  if (!options.skipRestart) {
    const restartRes = await restartService({ dataDir });
    if (!restartRes.ok) {
      const backupPaths = (report.backup?.files ?? []).map((file) => file.file);
      return finish(
        false,
        `步骤 restart 守护进程重启失败: ${restartRes.message}` +
          `\n代码已在新 commit (${report.toCommit ?? '?'})，服务未确认启动；` +
          (backupPaths.length > 0 ? `升级前备份在 ${backupPaths.join(', ')}。` : '本次没有生成备份。') +
          `可以手动重启服务，或 git reset --hard ${headBefore.slice(0, 7)} 后重启退回旧版本。`,
      );
    }
    addStep('restart', true, restartRes.message);
  }

  // ----------------------------------------------------------------
  // 步骤 9: 探活核验，失败自动回滚（G-3）
  // ----------------------------------------------------------------
  if (!options.skipHealthProbe) {
    progress('probe', `探活核验 (端口 ${port} /health，最多等待 ${Math.round(probeTimeoutMs / 1000)} 秒)...`);
    const probe = await waitForHealth(probeHealth, port, probeTimeoutMs, probeIntervalMs);
    report.probe = probe;
    if (!probe.ok) {
      addStep('probe', false, `探活失败: ${probe.error}`);
      progress('rollback', `探活失败，自动回滚到 ${headBefore.slice(0, 7)}...`);
      const rolled = await rollback(probe.error ?? '新版本探活失败');
      report.rollback = rolled;
      addStep('rollback', rolled.ok, rolled.message);
      return finish(
        false,
        `步骤 probe 探活失败，${rolled.ok ? '已自动回滚' : '自动回滚未完全成功'}：` +
          `${rolled.message}\n探活错误: ${probe.error}`,
      );
    }
    addStep('probe', true, `探活通过（${probe.attempts} 次尝试，${Math.round(probe.waitedMs / 1000)}s）`);
  }

  const version = packageVersion(targetDir);
  report.version = version;
  const notes = readUpgradeNotes(targetDir, version);
  if (notes.found) report.notes = notes;
  return finish(true, `平滑升级成功并已通过健康探活 (v${version})`);
}
