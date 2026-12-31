/**
 * Path inspection for one ACP tool call: which strings in `rawInput` / `locations` are paths, where they really
 * point, and whether every one of them is provably inside the agent cwd.
 *
 * Split out of `permission-gate.ts` (the arch gate caps single files at 800 lines). Nothing here decides
 * permissions: it only answers "is this path known, and where does it go". The gate — and only the gate — decides
 * what to do with the answer, including refusing to act at all when the answer is `unknown`.
 */
import os from 'node:os';
import path from 'node:path';
import { PATHS } from '../../config.js';
import { fileURLToPath } from 'node:url';
import {
  IS_WINDOWS_PATHS,
  expandToolPath,
  isPathInside,
  isVolumeCaseInsensitive,
  normalizePathSegmentKey,
  relativePathKey,
  resolveCanonicalPath,
  resolveCanonicalPathChecked,
  resolveCanonicalToolPath,
  samePath,
} from '../../domain/path-normalize.js';
import { findProtectedSecretsInCommand, isProtectedSecretsTarget } from '../approval-helpers.js';
import type { ShellFieldScan } from './deferred-tool.js';

const PATH_SCAN_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target',
  'target_file',
  'targetFile',
  'targetPath',
  'target_path',
  'file',
  'destination',
  'destinationPath',
  'destination_path',
  'dest',
  'destPath',
  'dest_path',
  'dst',
  'dstPath',
  'dst_path',
  'src',
  'srcPath',
  'src_path',
  'source',
  'sourcePath',
  'source_path',
  'oldPath',
  'old_path',
  'newPath',
  'new_path',
  'from',
  'fromPath',
  'from_path',
  'to',
  'toPath',
  'to_path',
  'output',
  'outputPath',
  'output_path',
  'cwd',
  'uri',
  'AbsolutePath',
  'TargetFile',
  'DirectoryPath',
  'SearchPath',
  'Cwd',
] as const;

const PATH_SCAN_KEY_SET: ReadonlySet<string> = new Set(PATH_SCAN_KEYS);
const PATH_SCAN_ARRAY_KEYS = ['paths', 'files'] as const;
const PATH_SCAN_ARRAY_KEY_SET: ReadonlySet<string> = new Set(PATH_SCAN_ARRAY_KEYS);
const NESTED_ARGS_KEYS = ['Arguments', 'arguments', 'args'] as const;
const PATH_SCAN_MAX_DEPTH = 5;
const SHELL_SCAN_MAX_DEPTH = 5;
const MEMORY_FILES_COMMANDS = new Set(['view', 'create', 'str_replace', 'insert', 'delete', 'rename']);

/** Content/text payload fields on native `edit` calls that routinely carry strings like `/api/v1/users` or `// comment`. */
const NON_PATH_CONTENT_KEYS: ReadonlySet<string> = new Set([
  'content',
  'contents',
  'text',
  'body',
  'new_string',
  'old_string',
  'newString',
  'oldString',
  'newText',
  'oldText',
  'new_str',
  'old_str',
  'replacement',
  'replace',
  'diff',
  'patch',
  'code',
  'description',
  'reason',
  'message',
  'title',
  'summary',
]);

const SECRETS_SCAN_MAX_DEPTH = 5;
const SECRETS_SCAN_MAX_STRINGS = 256;
const SECRETS_SCAN_MAX_CHARS = 4096;

/** ACP tool kinds that only touch files: `workspace_edits` auto-allows these (and only these) inside the cwd. */
export const EDIT_TOOL_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);
/** Kinds that end up writing, so an undecidable target is audited as an `fs.write` denial instead of a read one. */
export const WRITE_LIKE_TOOL_KINDS = new Set(['edit', 'delete', 'move', 'execute']);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Bound on the declared-path list: a tool that sends thousands of paths must not make this walk unbounded. */
const PATH_SCAN_MAX_STRINGS = 256;

/** Fail-closed sentinel returned by {@link findUnrecognizedOutsidePath} when scanning hits depth or string limits. */
export const PATH_SCAN_LIMIT_SENTINEL = '<path-scan-limit-exceeded>';

export interface CollectedToolPaths {
  paths: string[];
  /** The list hit {@link PATH_SCAN_MAX_STRINGS}: callers must not treat the set as complete. */
  truncated: boolean;
}

export interface ExemptRecordPathField {
  /** Exact object reference whose own `key` property is exempted from scanning (never copies or sibling keys). */
  record: Record<string, unknown>;
  key: string;
}

export interface CollectToolPathStringsOptions {
  exemptPathField?: ExemptRecordPathField;
  /** Ownership-only exemption for a remote file tool echoing the exact same remote `args.path` inside `locations`. */
  exemptLocationExact?: string;
}

/**
 * Every string in the call that sits under a path-shaped key, **as the tool spelled it** (not yet resolved).
 *
 * NUL-containing values are dropped rather than passed on: no syscall accepts them, so they can never name a file,
 * and letting them reach `lstat` would turn an unrelated text field into an undecidable path.
 */
export function collectToolPathStrings(
  rawInput: Record<string, unknown> | undefined,
  locations: Array<{ path?: string | null }> | null | undefined,
  options?: CollectToolPathStringsOptions,
): CollectedToolPaths {
  const seen = new Set<string>();
  const out: string[] = [];
  let truncated = false;
  const push = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes('\0')) return;
    // 尾随空格在 POSIX 上是文件名的一部分：`<cwd>/x ` 与 `<cwd>/x` 是两个文件，后者可能是工作区外的软链。
    // 所以 trim 只用来丢弃空值，判归属时**原样拼写与去空白拼写都要看**（两个都在 cwd 内才算在 cwd 内）。
    for (const spelling of trimmed === raw ? [trimmed] : [raw, trimmed]) {
      if (seen.has(spelling)) continue;
      if (out.length >= PATH_SCAN_MAX_STRINGS) {
        truncated = true;
        return;
      }
      seen.add(spelling);
      out.push(spelling);
    }
  };
  const visited = new Set<object>();
  const scanRecord = (rec: Record<string, unknown>, depth: number) => {
    if (depth > PATH_SCAN_MAX_DEPTH || visited.has(rec)) return;
    visited.add(rec);
    for (const key of PATH_SCAN_KEYS) {
      if (options?.exemptPathField && rec === options.exemptPathField.record && key === options.exemptPathField.key) {
        continue;
      }
      push(rec[key]);
    }
    for (const arrayKey of PATH_SCAN_ARRAY_KEYS) {
      const list = rec[arrayKey];
      if (Array.isArray(list)) {
        for (const item of list) push(item);
      }
    }
    for (const nestedKey of NESTED_ARGS_KEYS) {
      const nested = asRecord(rec[nestedKey]);
      if (nested) scanRecord(nested, depth + 1);
    }
  };
  if (rawInput) {
    scanRecord(rawInput, 0);
  }
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (options?.exemptLocationExact !== undefined && loc?.path === options.exemptLocationExact) {
        continue;
      }
      push(loc?.path);
    }
  }
  return { paths: out, truncated };
}

/** The same paths, resolved against `cwd` for display / evaluation (`~`, `file://`, relative). */
export function extractPaths(
  cwd: string,
  rawInput: Record<string, unknown> | undefined,
  locations: Array<{ path?: string | null }> | null | undefined,
): string[] {
  return collectToolPathStrings(rawInput, locations).paths.map((raw) => expandToolPath(cwd, raw));
}

/**
 * Every string anywhere in `rawInput` (bounded), plus `locations`: the best-effort scan behind the secrets hard
 * rule. These are arbitrary values, not declared paths, so they are only ever compared — never canonicalised into a
 * denial.
 */
export function collectSecretsCheckCandidates(
  rawInput: unknown,
  locations: Array<{ path?: string | null }> | null | undefined,
  options?: { exemptPathField?: ExemptRecordPathField },
): string[] {
  const out: string[] = [];
  const seen = new Set<object>();
  const pushStr = (raw: unknown) => {
    if (out.length >= SECRETS_SCAN_MAX_STRINGS || typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.length > SECRETS_SCAN_MAX_CHARS) return;
    out.push(trimmed);
  };
  const walk = (value: unknown, depth: number) => {
    if (out.length >= SECRETS_SCAN_MAX_STRINGS || depth > SECRETS_SCAN_MAX_DEPTH || value == null) {
      return;
    }
    if (typeof value === 'string') {
      pushStr(value);
      return;
    }
    if (typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, depth + 1);
        if (out.length >= SECRETS_SCAN_MAX_STRINGS) break;
      }
      return;
    }
    const rec = value as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      if (options?.exemptPathField && rec === options.exemptPathField.record && k === options.exemptPathField.key) {
        continue;
      }
      walk(v, depth + 1);
      if (out.length >= SECRETS_SCAN_MAX_STRINGS) break;
    }
  };
  walk(rawInput, 0);
  if (Array.isArray(locations)) {
    for (const loc of locations) pushStr(loc?.path);
  }
  return out;
}

/**
 * Where the tool call's paths point, after `realpath`.
 *
 * `unknown` is the fail-closed answer: at least one declared path could not be canonicalised (see
 * `resolveCanonicalPathChecked`), so "inside cwd" / "not the secrets directory" cannot be asserted for it.
 */
export type ToolPathOwnership =
  | {
      status: 'resolved';
      paths: string[];
      insideCwd: boolean;
      /**
       * The cwd is a real workspace boundary, not a directory that merely *contains* one. False for `/`, the home
       * directory and any ancestor of the platform data directory — see {@link isBroadWorkspaceRoot}. A caller that
       * **grants** something must require this together with `insideCwd`; a caller that only refuses can ignore it.
       */
      cwdIsNarrow: boolean;
      canonicalCwd?: string;
      /** First canonical path outside `canonicalCwd`, when `insideCwd` is false and `canonicalCwd` is known. */
      firstOutsidePath?: string;
    }
  | { status: 'unknown'; raw: string; reason: string };

export interface ToolPathOwnershipOptions {
  /**
   * The declared-path list was cut short. Not covered by {@link ToolPathOwnership} as `unknown`: an over-long list
   * of paths is not an unresolvable path, and refusing the call would punish e.g. a multi-file read. Callers that
   * *grant* something (`workspace_edits`) must treat `insideCwd` as unusable when this is set.
   */
  truncated?: boolean;
}

/**
 * Canonicalise every declared path of one call and judge whether all of them are inside `cwd`. Symlinks, dangling
 * links, 8.3 short names, case variants and `..` after a link are settled by `resolveCanonicalToolPath`, never by
 * `path.resolve` alone.
 */
export function resolveToolPathOwnership(
  cwd: string,
  rawPaths: readonly string[],
  options: ToolPathOwnershipOptions = {},
): ToolPathOwnership {
  const canonical: string[] = [];
  for (const raw of rawPaths) {
    const checked = resolveCanonicalToolPath(cwd, raw);
    if (!checked.ok) return { status: 'unknown', raw, reason: checked.reason };
    canonical.push(checked.path);
  }
  // No declared path at all: there is nothing to grant on and nothing to refuse either (the gate never auto-allows
  // an empty path set), so the cwd is not inspected — that keeps read-only calls cheap.
  if (canonical.length === 0) return { status: 'resolved', paths: canonical, insideCwd: false, cwdIsNarrow: false };
  const canonicalCwd = resolveCanonicalPathChecked(cwd);
  if (!canonicalCwd.ok) return { status: 'unknown', raw: cwd, reason: canonicalCwd.reason };
  const cwdIsNarrow = !isBroadWorkspaceRoot(canonicalCwd.path);
  const firstOutsidePath = canonical.find((target) => !isPathInside(canonicalCwd.path, target));
  if (options.truncated) {
    return {
      status: 'resolved',
      paths: canonical,
      insideCwd: false,
      cwdIsNarrow,
      canonicalCwd: canonicalCwd.path,
      ...(firstOutsidePath ? { firstOutsidePath } : {}),
    };
  }
  return {
    status: 'resolved',
    paths: canonical,
    insideCwd: firstOutsidePath === undefined,
    cwdIsNarrow,
    canonicalCwd: canonicalCwd.path,
    ...(firstOutsidePath ? { firstOutsidePath } : {}),
  };
}

/**
 * Whether `cwd` is a real workspace boundary rather than a directory that happens to *contain* one.
 *
 * `workspace_edits` turns "the target canonicalises inside the cwd" into "no approval card", so a cwd of `/`, the
 * home directory, or an ancestor of the platform data directory (`<data>/secrets` and `auth.password` live there,
 * and `~/.ssh` is one level below a home cwd) would silently grant that whole tree. All three are legitimate places
 * to *run* an agent — `deny_all` / `follow_policy` still work there — so the mode is not refused; it just stops
 * auto-allowing and asks, exactly like `follow_policy`.
 *
 * A normal workspace (a project directory, a bot workspace under `<data>/bots/<id>/home`, a Swarm worktree) is a
 * *child* of those roots and is unaffected: this asks "does the candidate contain the data directory", never the
 * other way round.
 */
export function isBroadWorkspaceRoot(canonicalCwd: string): boolean {
  if (path.parse(canonicalCwd).root === canonicalCwd) return true;
  // `canonicalCwd` is already realpath-resolved, so the home directory must be canonicalised too: when HOME is a
  // symlink spelling (macOS `/var/folders/…`, `/tmp/…`) a lexical `samePath` against raw `os.homedir()` never
  // matches and the home directory would auto-allow the whole tree under `workspace_edits`. If home cannot be
  // settled, fail closed and treat the cwd as broad instead of auto-allowing something unverified.
  try {
    const home = resolveCanonicalPathChecked(os.homedir());
    if (!home.ok || samePath(canonicalCwd, home.path)) return true;
  } catch {
    return true;
  }
  return isPathInside(canonicalCwd, resolveCanonicalPath(PATHS.data));
}

/**
 * Whether a canonical edit target hits a Git control path that can execute code on the next git operation
 * (`.git/hooks/**`, `.git/config` / `.git/config.*`, `.git/info/**`, `.gitmodules`, or a `.git` file redirect).
 */
export function isDangerousWorkspaceEditTarget(canonicalCwd: string, canonicalTarget: string): boolean {
  const compareOpts = { foldCaseOnUnknown: true };
  const fold = isVolumeCaseInsensitive(canonicalCwd, compareOpts);
  const rel = relativePathKey(canonicalCwd, canonicalTarget, compareOpts);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  const relParts = rel.split(path.sep).filter(Boolean);
  if (relParts.some((seg) => seg === '.gitmodules')) return true;
  const cwdBase = normalizePathSegmentKey(path.basename(canonicalCwd), fold);
  // `.git/modules/<name>/…` 是子模块自己的 git 目录，其中的 `hooks/` 与 `config` 和主仓库的同样可执行；
  // 子模块还能再嵌套（`.git/modules/a/modules/b/hooks`），所以把 `modules` 当容器跳过、继续看下一段，
  // 而不是把它当成待检查的名字。
  const checkFromGit = (start: number): boolean => {
    let i = start;
    while (relParts[i] === 'modules') i += 2; // 跳过 `modules` + 子模块目录名
    const next = relParts[i];
    return (
      next === undefined ||
      next === 'hooks' ||
      next === 'info' ||
      next === 'config' ||
      next.startsWith('config.')
    );
  };
  if (cwdBase === '.git' && checkFromGit(0)) return true;
  for (let i = 0; i < relParts.length; i += 1) {
    if (relParts[i] === '.git' && checkFromGit(i + 1)) return true;
  }
  return false;
}

const UNC_PATH_RE = /^(\\\\|\/\/)[^\\/\s]+[\\/][^\\/\s]+/;
const TILDE_USER_RE = /^~[^\\/\s]+[\\/]/;
const RELATIVE_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const PATCH_HEADER_RE = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.*)$/gm;

function stripLeadingAt(trimmed: string): string {
  return trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
}

function looksLikeAbsoluteOrHomePath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0') || /[\r\n]/.test(trimmed) || trimmed.length > SECRETS_SCAN_MAX_CHARS) {
    return false;
  }
  const candidate = stripLeadingAt(trimmed);
  if (candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\')) return true;
  if (TILDE_USER_RE.test(candidate)) return true;
  if (/^file:\/\//i.test(candidate)) return true;
  if (/^[A-Za-z]:[\\/]/.test(candidate)) return true;
  if (UNC_PATH_RE.test(candidate)) return true;
  if (candidate === '..' || RELATIVE_TRAVERSAL_RE.test(candidate)) return true;
  return /^\/(?![/*])/.test(candidate);
}

function extractPatchHeaderPaths(patch: string): string[] {
  const out: string[] = [];
  for (const match of patch.matchAll(PATCH_HEADER_RE)) {
    const rawTarget = (match[1] ?? '').replace(/\r$/, '');
    if (rawTarget.trim()) out.push(rawTarget);
  }
  return out;
}

/**
 * Detects an absolute / `~` / `~user/` / `@/` / `file://` / drive / UNC / relative `../` path tucked under a key
 * that `collectToolPathStrings` did not scan (or inside object arrays or `patch` headers) that resolves outside
 * `canonicalCwd`, hits a dangerous Git target, or cannot be canonicalised.
 * Returns {@link PATH_SCAN_LIMIT_SENTINEL} (fail-closed) when depth or string count limits are exceeded.
 */
export function findUnrecognizedOutsidePath(
  cwd: string,
  canonicalCwd: string,
  rawInput: Record<string, unknown> | undefined,
  effectiveKind: string,
): string | undefined {
  if (!rawInput) return undefined;
  const scannedRecords = new Set<object>();
  const markScanned = (rec: Record<string, unknown>, depth: number) => {
    if (depth > PATH_SCAN_MAX_DEPTH || scannedRecords.has(rec)) return;
    scannedRecords.add(rec);
    for (const nestedKey of NESTED_ARGS_KEYS) {
      const nested = asRecord(rec[nestedKey]);
      if (nested) markScanned(nested, depth + 1);
    }
  };
  markScanned(rawInput, 0);

  // 内容/文本字段永远不是写入目标，与 kind 无关：`delete` 带 `reason: "/tmp cleanup"`、`move` 带
  // `description: "/home notes"` 都是散文，不是第二条路径。真正的目标本来就在 PATH_SCAN_KEYS 里，
  // 跳过这些字段藏不住越界写入（否则真实 agent 的 delete/move 会被静默拒掉）。
  const skipContentKeys =
    effectiveKind === 'edit' || effectiveKind === 'delete' || effectiveKind === 'move';
  const visited = new Set<object>();
  let checkedCount = 0;

  const checkResolvedPath = (raw: string): string | undefined => {
    const trimmed = raw.trim();
    const candidate = stripLeadingAt(trimmed);
    if (!IS_WINDOWS_PATHS && /^[A-Za-z]:[\\/]/.test(candidate)) return raw;
    if (UNC_PATH_RE.test(candidate)) return raw;
    if (TILDE_USER_RE.test(candidate)) return raw;
    if (/^file:\/\//i.test(candidate)) {
      try {
        fileURLToPath(candidate);
      } catch {
        return raw;
      }
    }
    const spellings = trimmed === raw ? [trimmed] : [raw, trimmed];
    for (const spelling of spellings) {
      const checked = resolveCanonicalToolPath(cwd, spelling);
      if (!checked.ok) return raw;
      if (!isPathInside(canonicalCwd, checked.path)) return raw;
      if (isDangerousWorkspaceEditTarget(canonicalCwd, checked.path)) return raw;
    }
    return undefined;
  };

  const checkString = (raw: string): string | undefined => {
    if (!looksLikeAbsoluteOrHomePath(raw)) return undefined;
    return checkResolvedPath(raw);
  };

  const walk = (value: unknown, depth: number): string | undefined => {
    if (value == null) return undefined;
    if (depth > PATH_SCAN_MAX_DEPTH) return PATH_SCAN_LIMIT_SENTINEL;
    if (typeof value === 'string') {
      if (checkedCount >= SECRETS_SCAN_MAX_STRINGS) return PATH_SCAN_LIMIT_SENTINEL;
      checkedCount += 1;
      return checkString(value);
    }
    if (typeof value !== 'object' || visited.has(value)) return undefined;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = walk(item, depth + 1);
        if (hit) return hit;
      }
      return undefined;
    }
    const rec = value as Record<string, unknown>;
    const isScanned = scannedRecords.has(rec);
    for (const [key, val] of Object.entries(rec)) {
      if (isScanned && PATH_SCAN_KEY_SET.has(key) && typeof val === 'string') continue;
      if (key === 'patch' && typeof val === 'string') {
        for (const patchPath of extractPatchHeaderPaths(val)) {
          if (checkedCount >= SECRETS_SCAN_MAX_STRINGS) return PATH_SCAN_LIMIT_SENTINEL;
          checkedCount += 1;
          const hit = checkResolvedPath(patchPath);
          if (hit) return hit;
        }
        if (skipContentKeys) continue;
      }
      if (skipContentKeys && NON_PATH_CONTENT_KEYS.has(key)) continue;
      if (isScanned && PATH_SCAN_ARRAY_KEY_SET.has(key) && Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === 'string') continue;
          const hit = walk(item, depth + 1);
          if (hit) return hit;
        }
        continue;
      }
      const hit = walk(val, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  };

  return walk(rawInput, 0);
}

export type WorkspaceEditGuardResult =
  | { allowed: true }
  | {
      allowed: false;
      reason: 'not_eligible' | 'not_inside' | 'move_needs_two_paths' | 'dangerous_git' | 'unrecognized_outside_path';
      target?: string;
    };

export function evaluateWorkspaceEditGuard(input: {
  cwd: string;
  effectiveKind: string;
  rawInput: Record<string, unknown> | undefined;
  ownership: Extract<ToolPathOwnership, { status: 'resolved' }>;
  isNativeEdit: boolean;
}): WorkspaceEditGuardResult {
  if (!input.isNativeEdit || !EDIT_TOOL_KINDS.has(input.effectiveKind)) {
    return { allowed: false, reason: 'not_eligible' };
  }
  const { ownership } = input;
  if (ownership.paths.length === 0 || !ownership.insideCwd || !ownership.cwdIsNarrow || !ownership.canonicalCwd) {
    return { allowed: false, reason: 'not_inside' };
  }
  if (input.effectiveKind === 'move' && ownership.paths.length < 2) {
    return { allowed: false, reason: 'move_needs_two_paths' };
  }
  const dangerous = ownership.paths.find((target) => isDangerousWorkspaceEditTarget(ownership.canonicalCwd!, target));
  if (dangerous) {
    return { allowed: false, reason: 'dangerous_git', target: dangerous };
  }
  const unrecognized = findUnrecognizedOutsidePath(
    input.cwd,
    ownership.canonicalCwd,
    input.rawInput,
    input.effectiveKind,
  );
  if (unrecognized) {
    return { allowed: false, reason: 'unrecognized_outside_path', target: unrecognized };
  }
  return { allowed: true };
}

export function scanShellFields(root: Record<string, unknown> | undefined): ShellFieldScan {
  const commands: string[] = [];
  const seen = new Set<object>();
  let hasCommandKey = false;
  let hasCmdKey = false;
  let hasNestedShellKey = false;
  let hasNonStringShellValue = false;

  const visit = (rec: Record<string, unknown>, depth: number) => {
    if (depth > SHELL_SCAN_MAX_DEPTH || seen.has(rec)) return;
    seen.add(rec);
    for (const key of ['command', 'cmd'] as const) {
      if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
      const val = rec[key];
      if (val === undefined || val === null) continue;
      if (key === 'command') hasCommandKey = true;
      else hasCmdKey = true;
      if (depth > 0) hasNestedShellKey = true;
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed) commands.push(trimmed);
        else hasNonStringShellValue = true;
      } else {
        hasNonStringShellValue = true;
      }
    }
    for (const nestedKey of NESTED_ARGS_KEYS) {
      const nested = asRecord(rec[nestedKey]);
      if (nested) visit(nested, depth + 1);
    }
  };

  if (root) visit(root, 0);
  const distinct = new Set(commands);
  const command = commands.length > 0 ? commands[commands.length - 1]! : '';
  return {
    command,
    commands,
    hasCommandKey,
    hasCmdKey,
    hasNestedShellKey,
    hasNonStringShellValue,
    suspicious: distinct.size > 1 || hasNonStringShellValue,
  };
}

export function hasUnexpectedPlatformShellField(
  platformTool: string,
  outer: ShellFieldScan,
  inner: ShellFieldScan | undefined,
  effectiveArgs: Record<string, unknown> | undefined,
): boolean {
  if (platformTool === 'remote_bash' || platformTool === 'secret_bash' || platformTool === 'bg_job_start') {
    const nestedInsideArgs = inner ? inner.hasNestedShellKey : outer.hasNestedShellKey;
    return outer.hasCmdKey || outer.suspicious || nestedInsideArgs;
  }
  if (platformTool === 'memory_files') {
    const nestedInsideArgs = inner ? inner.hasNestedShellKey : outer.hasNestedShellKey;
    if (
      outer.hasCmdKey ||
      outer.suspicious ||
      nestedInsideArgs ||
      outer.commands.some((cmd) => !MEMORY_FILES_COMMANDS.has(cmd.toLowerCase()))
    ) {
      return true;
    }
    if (effectiveArgs && Object.prototype.hasOwnProperty.call(effectiveArgs, 'command')) {
      const cmdVal = effectiveArgs.command;
      if (cmdVal !== undefined && cmdVal !== null) {
        if (typeof cmdVal !== 'string' || !MEMORY_FILES_COMMANDS.has(cmdVal.trim().toLowerCase())) {
          return true;
        }
      }
    }
    return false;
  }
  return outer.hasCommandKey || outer.hasCmdKey || outer.hasNonStringShellValue;
}

export type ProtectedSecretsHit =
  | { capability: 'fs.read.outside'; detail: string }
  | { capability: 'shell.dangerous'; detail: string };

/**
 * Shared secrets-directory hard check for ACP permission gates: runs `isProtectedSecretsTarget` on structured /
 * best-effort string candidates AND `findProtectedSecretsInCommand` on shell command strings across every root
 * (`input.cwd` plus `threadCwd` when available).
 */
export function findProtectedSecretsHit(
  roots: readonly string[],
  candidatePaths: Iterable<string>,
  shellCommands: readonly string[],
): ProtectedSecretsHit | undefined {
  const candidates = [...candidatePaths];
  for (const root of roots) {
    for (const candidate of candidates) {
      if (isProtectedSecretsTarget(root, candidate)) {
        return {
          capability: 'fs.read.outside',
          detail: '策略禁止外部 ACP 智能体访问隔离凭据存储目录（secrets）。',
        };
      }
    }
    for (const cmd of shellCommands) {
      const hit = findProtectedSecretsInCommand(root, cmd);
      if (hit) {
        return {
          capability: 'shell.dangerous',
          detail: `策略禁止外部 ACP 智能体通过 shell 命令访问隔离凭据存储目录（secrets）：${hit.slice(0, 160)}`,
        };
      }
    }
  }
  return undefined;
}
