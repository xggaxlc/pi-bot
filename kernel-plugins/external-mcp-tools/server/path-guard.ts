import fs from 'node:fs';
import path from 'node:path';
import type { KernelExternalMcpHostTools } from 'pi-bot/kernel';
import type { AllowedRootEntry } from '../shared/types.js';

export type PathAuthResult =
  | {
      ok: true;
      root: AllowedRootEntry;
      rootPath: string;
      targetPath: string;
      relativePath: string;
    }
  | {
      ok: false;
      message: string;
    };

function isHomeRelative(trimmed: string): boolean {
  return trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\');
}

/**
 * Validate a candidate whitelist root path entered in Settings.
 * Rejects empty paths, NUL bytes, relative paths, undecidable paths, and protected secrets targets.
 */
export function validateAllowedRootPath(
  rawPath: string,
  hostTools: KernelExternalMcpHostTools,
): { ok: true; normalized: string } | { ok: false; message: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, message: '目录路径不能为空' };
  }
  if (trimmed.includes('\0')) {
    return { ok: false, message: '目录路径包含非法空字符' };
  }
  if (!path.isAbsolute(trimmed) && !isHomeRelative(trimmed)) {
    return { ok: false, message: `白名单目录必须是绝对路径：${trimmed}` };
  }
  const expanded = hostTools.expandToolPath(process.cwd(), trimmed);
  const canonical = hostTools.resolveCanonicalPathChecked(expanded);
  if (!canonical.ok) {
    return { ok: false, message: `目录路径无法解析：${trimmed} (${canonical.reason})` };
  }
  if (
    hostTools.isProtectedSecretsTarget('/', trimmed) ||
    hostTools.isProtectedSecretsTarget('/', expanded) ||
    hostTools.isProtectedSecretsTarget('/', canonical.path)
  ) {
    return { ok: false, message: `禁止将受保护凭据路径加入白名单：${trimmed}` };
  }
  return { ok: true, normalized: path.resolve(expanded) };
}

function isWithinRoot(
  hostTools: KernelExternalMcpHostTools,
  rootCanonical: string,
  targetCanonical: string,
): boolean {
  return hostTools.samePath(rootCanonical, targetCanonical) || hostTools.isPathInside(rootCanonical, targetCanonical);
}

/**
 * Resolve a tool path argument against configured allowed roots.
 *
 * Security invariants:
 * - Empty allowlist always denies.
 * - Protected secrets (`secrets/**`, `auth.password`) always deny unconditionally.
 * - Symlinks are resolved in kernel order (fail-closed on undecidable paths) before containment checks.
 * - When nested roots match (e.g. parent `ro`, child `rw`), the most specific (longest) root wins.
 * - Write operations require the winning root to have `mode === 'rw'`.
 */
export function resolveAndAuthorizePath(input: {
  rawPath?: unknown;
  roots: readonly AllowedRootEntry[];
  requireWrite: boolean;
  defaultToFirstRoot?: boolean;
  hostTools: KernelExternalMcpHostTools;
}): PathAuthResult {
  const { roots, requireWrite, defaultToFirstRoot = true, hostTools } = input;
  if (roots.length === 0) {
    return {
      ok: false,
      message: '尚未配置允许访问的本地目录，请先在「设置 → 外部 MCP 工具」添加白名单目录。',
    };
  }

  const normalizedRoots: Array<{ entry: AllowedRootEntry; abs: string; canonical: string }> = [];
  for (const entry of roots) {
    const abs = path.resolve(hostTools.expandToolPath(process.cwd(), entry.path));
    const checked = hostTools.resolveCanonicalPathChecked(abs);
    if (!checked.ok) continue;
    normalizedRoots.push({ entry, abs, canonical: checked.path });
  }
  if (normalizedRoots.length === 0) {
    return {
      ok: false,
      message: '当前白名单目录均无法安全解析，已拒绝访问。请在「设置 → 外部 MCP 工具」检查目录配置。',
    };
  }

  const rawText = typeof input.rawPath === 'string' ? input.rawPath.trim() : '';
  if (rawText.includes('\0')) {
    return { ok: false, message: '路径包含非法空字符' };
  }

  const defaultCandidate = requireWrite
    ? normalizedRoots.find((item) => item.entry.mode === 'rw') ?? normalizedRoots[0]!
    : normalizedRoots[0]!;

  if (!rawText) {
    if (!defaultToFirstRoot) {
      return { ok: false, message: 'path 必填' };
    }
    const chosen = requireWrite ? normalizedRoots.find((item) => item.entry.mode === 'rw') : normalizedRoots[0];
    if (!chosen) {
      return { ok: false, message: '没有配置可读写（rw）的白名单目录，无法执行写操作或命令。' };
    }
    if (hostTools.isProtectedSecretsTarget(chosen.canonical, chosen.canonical)) {
      return { ok: false, message: '禁止访问受保护的凭据目录或 auth.password。' };
    }
    return {
      ok: true,
      root: chosen.entry,
      rootPath: chosen.canonical,
      targetPath: chosen.canonical,
      relativePath: '.',
    };
  }

  const baseCwd = defaultCandidate.canonical;
  const expanded = hostTools.expandToolPath(baseCwd, rawText);
  const canonicalCheck = hostTools.resolveCanonicalToolPath(baseCwd, rawText);
  if (!canonicalCheck.ok) {
    return { ok: false, message: `无法安全解析路径：${rawText} (${canonicalCheck.reason})` };
  }
  const canonicalTarget = canonicalCheck.path;

  // Hard rule: secrets/ and auth.password are unconditionally denied before containment checks.
  if (
    hostTools.isProtectedSecretsTarget(baseCwd, rawText) ||
    hostTools.isProtectedSecretsTarget(baseCwd, expanded) ||
    hostTools.isProtectedSecretsTarget(baseCwd, canonicalTarget)
  ) {
    return { ok: false, message: `禁止访问受保护的凭据目录或 auth.password：${rawText}` };
  }

  // Pick the most specific matching root so nested ro/rw overrides behave predictably.
  let best: (typeof normalizedRoots)[number] | undefined;
  for (const candidate of normalizedRoots) {
    if (isWithinRoot(hostTools, candidate.canonical, canonicalTarget)) {
      if (!best || candidate.canonical.length > best.canonical.length) {
        best = candidate;
      }
    }
  }

  if (!best) {
    return {
      ok: false,
      message: `路径「${rawText}」不在允许访问的白名单目录内。请在设置页添加对应目录后重试。`,
    };
  }

  if (requireWrite && best.entry.mode !== 'rw') {
    return {
      ok: false,
      message: `目录「${best.entry.path}」在白名单中为只读（ro），拒绝写操作。如需修改请将其切换为可读写（rw）。`,
    };
  }

  const rel = path.relative(best.canonical, canonicalTarget) || '.';
  return {
    ok: true,
    root: best.entry,
    rootPath: best.canonical,
    targetPath: canonicalTarget,
    relativePath: rel,
  };
}

/**
 * Authorize a local shell command: requires an existing `rw` cwd inside the allowlist and
 * hard-denies commands containing literal references to protected secrets paths.
 */
export function guardBashCommand(input: {
  command: string;
  cwd?: unknown;
  roots: readonly AllowedRootEntry[];
  hostTools: KernelExternalMcpHostTools;
}): { ok: true; cwd: string } | { ok: false; message: string } {
  const { hostTools } = input;
  const command = input.command.trim();
  if (!command) {
    return { ok: false, message: 'command 不能为空' };
  }
  const auth = resolveAndAuthorizePath({
    rawPath: input.cwd,
    roots: input.roots,
    requireWrite: true,
    defaultToFirstRoot: true,
    hostTools,
  });
  if (!auth.ok) return auth;

  try {
    const stat = fs.statSync(auth.targetPath);
    if (!stat.isDirectory()) {
      return { ok: false, message: `工作目录不是文件夹：${auth.targetPath}` };
    }
  } catch {
    return { ok: false, message: `工作目录不存在或无法访问：${auth.targetPath}` };
  }

  const scanned = hostTools.scanShellPathCandidates(command, {
    env: {
      HOME: process.env.HOME,
      PI_BOT_DATA: process.env.PI_BOT_DATA,
    },
  });
  for (const candidate of scanned.candidates) {
    if (hostTools.isProtectedSecretsTarget(auth.targetPath, candidate)) {
      return { ok: false, message: '命令包含受保护的凭据路径（secrets/ 或 auth.password），已拒绝执行。' };
    }
  }

  return { ok: true, cwd: auth.targetPath };
}
