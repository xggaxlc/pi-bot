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
import {
  expandToolPath,
  isPathInside,
  resolveCanonicalPath,
  resolveCanonicalPathChecked,
  resolveCanonicalToolPath,
  samePath,
} from '../../domain/path-normalize.js';

const PATH_SCAN_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target',
  'file',
  'destination',
  'src',
  'source',
  'cwd',
  'uri',
  'AbsolutePath',
  'TargetFile',
  'DirectoryPath',
  'SearchPath',
  'Cwd',
] as const;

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

export interface CollectedToolPaths {
  paths: string[];
  /** The list hit {@link PATH_SCAN_MAX_STRINGS}: callers must not treat the set as complete. */
  truncated: boolean;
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
): CollectedToolPaths {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes('\0')) return;
    // 尾随空格在 POSIX 上是文件名的一部分：`<cwd>/x ` 与 `<cwd>/x` 是两个文件，后者可能是工作区外的软链。
    // 所以 trim 只用来丢弃空值，判归属时**原样拼写与去空白拼写都要看**（两个都在 cwd 内才算在 cwd 内）。
    for (const spelling of trimmed === raw ? [trimmed] : [raw, trimmed]) {
      if (seen.has(spelling)) continue;
      if (out.length >= PATH_SCAN_MAX_STRINGS) return;
      seen.add(spelling);
      out.push(spelling);
    }
  };
  const scanRecord = (rec: Record<string, unknown> | undefined) => {
    if (!rec) return;
    for (const key of PATH_SCAN_KEYS) {
      push(rec[key]);
    }
    if (Array.isArray(rec.paths)) {
      for (const item of rec.paths) push(item);
    }
  };
  if (rawInput) {
    scanRecord(rawInput);
    const nestedArgs = asRecord(rawInput.Arguments ?? rawInput.arguments ?? rawInput.args);
    if (nestedArgs) {
      scanRecord(nestedArgs);
    }
  }
  if (Array.isArray(locations)) {
    for (const loc of locations) push(loc?.path);
  }
  return { paths: out, truncated: out.length >= PATH_SCAN_MAX_STRINGS };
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
    for (const v of Object.values(value as Record<string, unknown>)) {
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
  if (options.truncated) return { status: 'resolved', paths: canonical, insideCwd: false, cwdIsNarrow };
  return {
    status: 'resolved',
    paths: canonical,
    insideCwd: canonical.every((target) => isPathInside(canonicalCwd.path, target)),
    cwdIsNarrow,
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
  if (samePath(canonicalCwd, os.homedir())) return true;
  return isPathInside(canonicalCwd, resolveCanonicalPath(PATHS.data));
}
