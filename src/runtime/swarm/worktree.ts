import fs from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { PATHS } from '../../config.js';
import type { SwarmMemberView, SwarmMemberWorktreeStatus } from '../../contracts/swarm.js';
import { getEnvironment } from '../../domain/environments.js';
import { isLocalEnvId } from '../conversation-env.js';

const bgCtx: Context = BACKGROUND_CONTEXT;
const MAX_CAPTURE_BYTES = 128 * 1024;
const GIT_TIMEOUT_SEC = 30;

function normalizePosix(raw: string): string {
  const normalized = path.posix.normalize(raw.trim());
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function normalizeLocal(raw: string): string {
  const resolved = path.resolve(raw.trim());
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

const SAFE_ID_TOKEN_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const UNSAFE_GIT_REF_RE = /(?:^-|[\s~^:?*[\\]|\.\.|@\{|\.lock$|\.$|\/$|^\/)/;

function isSafeIdToken(raw: string): boolean {
  return SAFE_ID_TOKEN_RE.test(raw.trim());
}

function isSafeGitRefOrCommit(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed.includes('\0')) return false;
  return !UNSAFE_GIT_REF_RE.test(trimmed);
}

function isLocalSymlink(targetPath: string): boolean {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

async function checkSymlink(
  env: ExecutionEnv,
  targetPath: string,
  isRemote: boolean,
): Promise<{ ok: true; isSymlink: boolean } | { ok: false; message: string }> {
  if (!isRemote) {
    return { ok: true, isSymlink: isLocalSymlink(targetPath) };
  }
  let output = '';
  const res = await env.exec(
    ['test', '-L', targetPath],
    {
      timeout: GIT_TIMEOUT_SEC,
      onOutput: (text) => {
        if (output.length < 1024) output += text;
      },
    },
    bgCtx,
  );
  if (!res.ok) {
    const err = res.error instanceof Error ? res.error.message : String(res.error);
    return { ok: false, message: `无法检查远程路径是否为软链接（${targetPath}）：${err}` };
  }
  if (res.value.exitCode === 0) return { ok: true, isSymlink: true };
  if (res.value.exitCode === 1) return { ok: true, isSymlink: false };
  const detail = output.trim();
  return { ok: false, message: `检查远程路径软链接失败（${targetPath}，exit=${res.value.exitCode}）：${detail || '未知错误'}` };
}

function isStrictSwarmWorktreeChild(targetRoot: string, workspacePath: string, isRemote: boolean): boolean {
  const wtDir = joinWorkspacePath(targetRoot, isRemote, '.worktrees');
  if (isRemote) {
    const t = normalizePosix(workspacePath);
    const parent = normalizePosix(path.posix.dirname(t));
    const base = path.posix.basename(t);
    return parent === normalizePosix(wtDir) && base.startsWith('swarm-');
  }
  const t = normalizeLocal(workspacePath);
  const parent = normalizeLocal(path.dirname(t));
  const base = path.basename(t);
  return parent === normalizeLocal(wtDir) && base.startsWith('swarm-');
}

function isSameOrSubPath(target: string, root: string, posixMode: boolean): boolean {
  if (posixMode) {
    const t = normalizePosix(target);
    const r = normalizePosix(root);
    if (r === '/') return true;
    return t === r || t.startsWith(`${r}/`);
  }
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function joinWorkspacePath(base: string, isRemote: boolean, ...segments: string[]): string {
  return isRemote ? path.posix.join(base, ...segments) : path.join(base, ...segments);
}

/**
 * 校验目标目录是否允许作为 Swarm worktree 仓库根目录（拦截只读机器、受保护路径、平台数据/凭据目录及文件系统根目录）。
 */
export function assertWritableWorkspaceTarget(
  envId: string,
  targetPath: string,
  options?: { extraProtectedPaths?: readonly string[] },
): { ok: true; normalizedPath: string } | { ok: false; message: string } {
  const trimmed = targetPath.trim();
  if (!trimmed) return { ok: false, message: '仓库路径不能为空。' };

  if (isLocalEnvId(envId)) {
    if (!path.isAbsolute(trimmed)) {
      return { ok: false, message: `本机仓库路径必须是绝对路径：${trimmed}` };
    }
    const resolved = normalizeLocal(trimmed);
    const parsedRoot = path.parse(resolved).root;
    if (resolved === parsedRoot) {
      return { ok: false, message: '禁止将文件系统根目录用作 Swarm worktree 仓库。' };
    }
    const protectedLocal = [
      PATHS.secrets,
      PATHS.data,
      ...(options?.extraProtectedPaths ?? []),
    ].map(normalizeLocal);
    for (const root of protectedLocal) {
      if (isSameOrSubPath(resolved, root, false)) {
        return { ok: false, message: `路径位于受保护目录内，禁止创建 worktree：${trimmed}` };
      }
    }
    return { ok: true, normalizedPath: resolved };
  }

  if (!path.posix.isAbsolute(trimmed)) {
    return { ok: false, message: `远程仓库路径必须是 POSIX 绝对路径：${trimmed}` };
  }
  const config = getEnvironment(envId);
  if (!config) {
    return { ok: false, message: `未知远程环境「${envId}」。` };
  }
  if (config.enabled === false) {
    return { ok: false, message: `远程环境「${config.name}」（${envId}）已停用。` };
  }
  if (config.readOnly === true) {
    return { ok: false, message: `远程环境「${config.name}」（${envId}）已标记为只读，禁止创建 worktree。` };
  }
  const normalized = normalizePosix(trimmed);
  if (normalized === '/') {
    return { ok: false, message: '禁止将文件系统根目录用作 Swarm worktree 仓库。' };
  }
  const protectedRemote = [
    ...(config.protectedPaths ?? []),
    ...(options?.extraProtectedPaths ?? []),
  ];
  for (const root of protectedRemote) {
    if (isSameOrSubPath(normalized, root, true)) {
      return {
        ok: false,
        message: `路径「${normalized}」命中远程环境「${config.name}」的受保护目录（${root}），禁止创建 worktree。`,
      };
    }
  }
  return { ok: true, normalizedPath: normalized };
}

export interface GitCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  error?: string;
}

export async function runGitCommand(env: ExecutionEnv, args: readonly string[], cwd?: string): Promise<GitCommandResult> {
  let stdout = '';
  let stderr = '';
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const append = (stream: 'stdout' | 'stderr', text: string) => {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (stream === 'stdout') {
      if (stdoutBytes >= MAX_CAPTURE_BYTES) return;
      stdout += text;
      stdoutBytes += bytes;
    } else {
      if (stderrBytes >= MAX_CAPTURE_BYTES) return;
      stderr += text;
      stderrBytes += bytes;
    }
  };
  const res = await env.exec(
    ['git', ...args],
    {
      ...(cwd ? { cwd } : {}),
      timeout: GIT_TIMEOUT_SEC,
      onOutput: (text, _ctx, info) => {
        append(info.stream === 'stderr' ? 'stderr' : 'stdout', text);
      },
    },
    bgCtx,
  );
  if (!res.ok) {
    return { exitCode: -1, stdout, stderr, error: res.error.message };
  }
  return { exitCode: res.value.exitCode, stdout, stderr };
}

export interface ParsedWorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
}

export function parseWorktreeListPorcelain(stdout: string): ParsedWorktreeEntry[] {
  const entries: ParsedWorktreeEntry[] = [];
  let current: ParsedWorktreeEntry | undefined;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        entries.push(current);
        current = undefined;
      }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { path: line.slice('worktree '.length).trim() };
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim();
    } else if (current && line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    }
  }
  if (current) entries.push(current);
  return entries;
}

function worktreePathsEqual(a: string, b: string, isRemote: boolean): boolean {
  return isRemote ? normalizePosix(a) === normalizePosix(b) : normalizeLocal(a) === normalizeLocal(b);
}

export interface MemberWorktreeCreated {
  workspacePath: string;
  workspaceBranch: string;
  baseCommit: string;
  reused: boolean;
}

export async function createOrReuseMemberWorktree(params: {
  env: ExecutionEnv;
  envId: string;
  repoPath: string;
  swarmId: string;
  memberName: string;
  baseCommit?: string;
}): Promise<{ ok: true; worktree: MemberWorktreeCreated } | { ok: false; message: string }> {
  if (!isSafeIdToken(params.swarmId)) {
    return { ok: false, message: `非法的 swarmId：${params.swarmId}` };
  }
  if (!isSafeIdToken(params.memberName)) {
    return { ok: false, message: `非法的成员名：${params.memberName}` };
  }
  const isRemote = !isLocalEnvId(params.envId);
  const precheck = assertWritableWorkspaceTarget(params.envId, params.repoPath);
  if (!precheck.ok) return precheck;

  const topRes = await runGitCommand(params.env, ['-C', precheck.normalizedPath, 'rev-parse', '--show-toplevel']);
  if (topRes.exitCode !== 0 || !topRes.stdout.trim()) {
    const detail = (topRes.error || topRes.stderr || topRes.stdout).trim();
    return { ok: false, message: `无法解析 git 仓库根目录（${precheck.normalizedPath}）：${detail || '非 git 仓库'}` };
  }
  const repoRoot = topRes.stdout.trim();
  const rootCheck = assertWritableWorkspaceTarget(params.envId, repoRoot);
  if (!rootCheck.ok) return rootCheck;

  let baseCommit = (params.baseCommit ?? '').trim();
  if (baseCommit && !isSafeGitRefOrCommit(baseCommit)) {
    return { ok: false, message: `非法的 baseCommit：${baseCommit}` };
  }
  if (!baseCommit) {
    const headRes = await runGitCommand(params.env, ['-C', repoRoot, 'rev-parse', 'HEAD']);
    if (headRes.exitCode !== 0 || !headRes.stdout.trim()) {
      const detail = (headRes.error || headRes.stderr || headRes.stdout).trim();
      return { ok: false, message: `无法读取基准 commit（HEAD）：${detail || '仓库尚无提交'}` };
    }
    baseCommit = headRes.stdout.trim();
  }

  const branch = `swarm/${params.swarmId}/${params.memberName}`;
  const worktreesDir = joinWorkspacePath(repoRoot, isRemote, '.worktrees');
  const wtDirSym = await checkSymlink(params.env, worktreesDir, isRemote);
  if (!wtDirSym.ok) return wtDirSym;
  if (wtDirSym.isSymlink) {
    return { ok: false, message: `${isRemote ? '远程' : ''}仓库下的 .worktrees 不能是软链接：${worktreesDir}` };
  }
  const worktreePath = joinWorkspacePath(repoRoot, isRemote, '.worktrees', `swarm-${params.swarmId}-${params.memberName}`);
  const wtSym = await checkSymlink(params.env, worktreePath, isRemote);
  if (!wtSym.ok) return wtSym;
  if (wtSym.isSymlink) {
    return { ok: false, message: `目标 worktree 路径不能是软链接：${worktreePath}` };
  }
  const wtCheck = assertWritableWorkspaceTarget(params.envId, worktreePath);
  if (!wtCheck.ok) return wtCheck;
  if (!isStrictSwarmWorktreeChild(rootCheck.normalizedPath, wtCheck.normalizedPath, isRemote)) {
    return { ok: false, message: `目标 worktree 路径越出仓库 .worktrees/swarm-* 边界：${worktreePath}` };
  }

  // 幂等检查：若 worktree 已登记在列表中，直接复用而非报错。
  const listRes = await runGitCommand(params.env, ['-C', repoRoot, 'worktree', 'list', '--porcelain']);
  if (listRes.exitCode !== 0) {
    const detail = (listRes.error || listRes.stderr || listRes.stdout).trim();
    return { ok: false, message: `读取 git worktree 列表失败：${detail}` };
  }
  const existing = parseWorktreeListPorcelain(listRes.stdout).find((entry) =>
    worktreePathsEqual(entry.path, worktreePath, isRemote),
  );
  if (existing) {
    const existingCheck = assertWritableWorkspaceTarget(params.envId, existing.path);
    if (!existingCheck.ok || !isStrictSwarmWorktreeChild(rootCheck.normalizedPath, existingCheck.normalizedPath, isRemote)) {
      return { ok: false, message: `已存在的 worktree 路径越界，拒绝复用：${existing.path}` };
    }
    return {
      ok: true,
      worktree: {
        workspacePath: existing.path,
        workspaceBranch: existing.branch || branch,
        baseCommit,
        reused: true,
      },
    };
  }

  const addRes = await runGitCommand(params.env, [
    '-C',
    repoRoot,
    'worktree',
    'add',
    '-b',
    branch,
    worktreePath,
    baseCommit,
  ]);
  if (addRes.exitCode !== 0) {
    const detail = (addRes.error || addRes.stderr || addRes.stdout).trim();
    return { ok: false, message: `创建 git worktree 失败（${branch}）：${detail}` };
  }

  return {
    ok: true,
    worktree: {
      workspacePath: worktreePath,
      workspaceBranch: branch,
      baseCommit,
      reused: false,
    },
  };
}

export async function inspectMemberWorktree(params: {
  env: ExecutionEnv;
  member: Pick<SwarmMemberView, 'name' | 'workspacePath' | 'workspaceBranch' | 'baseCommit'>;
}): Promise<SwarmMemberWorktreeStatus> {
  const { member, env } = params;
  const base: SwarmMemberWorktreeStatus = {
    memberName: member.name,
    workspacePath: member.workspacePath,
    workspaceBranch: member.workspaceBranch,
    baseCommit: member.baseCommit,
    exists: false,
    dirty: false,
    dirtyFiles: [],
    ahead: 0,
  };
  if (!member.workspacePath.trim()) return base;

  const statusRes = await runGitCommand(env, ['-C', member.workspacePath, 'status', '--porcelain']);
  if (statusRes.exitCode !== 0) {
    const msg = (statusRes.error || statusRes.stderr || statusRes.stdout).trim();
    if (/cannot change to|No such file or directory|ENOENT/i.test(msg)) {
      return { ...base, exists: false };
    }
    return { ...base, exists: true, error: msg || '读取 git status 失败' };
  }

  const dirtyFiles = statusRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .slice(0, 30);

  let ahead = 0;
  let aheadError: string | undefined;
  if (member.baseCommit.trim()) {
    const aheadRes = await runGitCommand(env, [
      '-C',
      member.workspacePath,
      'rev-list',
      '--count',
      `${member.baseCommit.trim()}..HEAD`,
    ]);
    if (aheadRes.exitCode === 0) {
      const parsed = Number.parseInt(aheadRes.stdout.trim(), 10);
      if (Number.isFinite(parsed) && parsed > 0) ahead = parsed;
    } else {
      aheadError = (aheadRes.error || aheadRes.stderr).trim() || '读取未合并提交数失败';
    }
  }

  return {
    ...base,
    exists: true,
    dirty: dirtyFiles.length > 0,
    dirtyFiles,
    ahead,
    ...(aheadError ? { error: aheadError } : {}),
  };
}

export async function removeMemberWorktree(params: {
  env: ExecutionEnv;
  envId: string;
  repoPath: string;
  member: Pick<SwarmMemberView, 'name' | 'workspacePath' | 'workspaceBranch' | 'baseCommit'>;
  force?: boolean;
}): Promise<
  | { ok: true; status: SwarmMemberWorktreeStatus; removed: boolean; branchPreserved: boolean }
  | { ok: false; blockedByChanges: boolean; status: SwarmMemberWorktreeStatus; message: string }
> {
  const isRemote = !isLocalEnvId(params.envId);
  const status = await inspectMemberWorktree({ env: params.env, member: params.member });
  if (!status.exists) {
    if (params.repoPath.trim()) {
      const pruneCheck = assertWritableWorkspaceTarget(params.envId, params.repoPath.trim());
      if (pruneCheck.ok) {
        await runGitCommand(params.env, ['-C', pruneCheck.normalizedPath, 'worktree', 'prune']).catch(() => {});
      }
    }
    return { ok: true, status, removed: false, branchPreserved: status.ahead > 0 };
  }

  if (!params.force && (status.dirty || status.ahead > 0 || status.error)) {
    const reasons: string[] = [];
    if (status.dirty) {
      const sample = status.dirtyFiles.slice(0, 5).map((f) => f.trim()).join('、');
      reasons.push(`有 ${status.dirtyFiles.length} 处未提交改动（${sample}）`);
    }
    if (status.ahead > 0) {
      reasons.push(`分支 ${status.workspaceBranch} 领先基准 ${status.ahead} 个未合并提交`);
    }
    if (status.error) {
      reasons.push(`状态检查异常：${status.error}`);
    }
    return {
      ok: false,
      blockedByChanges: true,
      status,
      message: `成员「${params.member.name}」的 worktree 存在未清理内容：${reasons.join('；')}。请先合入或确认放弃后传 force: true 强制终止。`,
    };
  }

  let targetRoot = params.repoPath.trim();
  if (!targetRoot) {
    const commonRes = await runGitCommand(params.env, ['-C', status.workspacePath, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
    const commonDir = commonRes.exitCode === 0 ? commonRes.stdout.trim() : '';
    targetRoot = commonDir ? (isRemote ? path.posix.dirname(commonDir) : path.dirname(commonDir)) : '';
  }
  if (!targetRoot) {
    return { ok: false, blockedByChanges: false, status, message: `无法定位成员「${params.member.name}」worktree 的主仓库目录，请手动清理：${status.workspacePath}` };
  }
  const check = assertWritableWorkspaceTarget(params.envId, targetRoot);
  if (!check.ok) {
    return { ok: false, blockedByChanges: false, status, message: check.message };
  }
  const wtCheck = assertWritableWorkspaceTarget(params.envId, status.workspacePath);
  if (!wtCheck.ok) {
    return { ok: false, blockedByChanges: false, status, message: wtCheck.message };
  }
  const wtDirPath = joinWorkspacePath(check.normalizedPath, isRemote, '.worktrees');
  const wtDirSym = await checkSymlink(params.env, wtDirPath, isRemote);
  if (!wtDirSym.ok) {
    return { ok: false, blockedByChanges: false, status, message: wtDirSym.message };
  }
  if (wtDirSym.isSymlink) {
    return {
      ok: false,
      blockedByChanges: false,
      status,
      message: `${isRemote ? '远程' : ''}仓库下的 .worktrees 不能是软链接，拒绝移除：${status.workspacePath}`,
    };
  }
  const wtTargetSym = await checkSymlink(params.env, wtCheck.normalizedPath, isRemote);
  if (!wtTargetSym.ok) {
    return { ok: false, blockedByChanges: false, status, message: wtTargetSym.message };
  }
  if (wtTargetSym.isSymlink) {
    return {
      ok: false,
      blockedByChanges: false,
      status,
      message: `目标 worktree 路径不能是软链接，拒绝移除：${wtCheck.normalizedPath}`,
    };
  }
  if (!isStrictSwarmWorktreeChild(check.normalizedPath, wtCheck.normalizedPath, isRemote)) {
    return {
      ok: false,
      blockedByChanges: false,
      status,
      message: `拒绝移除越出 ${check.normalizedPath}/.worktrees/swarm-* 边界的路径：${status.workspacePath}`,
    };
  }

  const removeArgs = ['-C', check.normalizedPath, 'worktree', 'remove'];
  if (params.force) removeArgs.push('--force');
  removeArgs.push(wtCheck.normalizedPath);
  const removeRes = await runGitCommand(params.env, removeArgs);
  if (removeRes.exitCode !== 0) {
    const detail = (removeRes.error || removeRes.stderr || removeRes.stdout).trim();
    return {
      ok: false,
      blockedByChanges: false,
      status,
      message: `移除成员「${params.member.name}」的 worktree 失败：${detail}`,
    };
  }

  let branchPreserved = true;
  if (
    !params.force &&
    status.ahead === 0 &&
    !status.dirty &&
    status.workspaceBranch.startsWith('swarm/') &&
    isSafeGitRefOrCommit(status.workspaceBranch)
  ) {
    const delRes = await runGitCommand(params.env, ['-C', check.normalizedPath, 'branch', '-d', status.workspaceBranch]);
    if (delRes.exitCode === 0) branchPreserved = false;
  }
  return { ok: true, status, removed: true, branchPreserved };
}
