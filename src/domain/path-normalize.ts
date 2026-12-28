import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The one place that decides "is this path inside that one" (Windows compatibility fix, A1).
 *
 * Everything that judges the workspace root, the secrets directory or `send_file`'s root goes through this module:
 * `security.isInside` (re-exported for compatibility), `approvals.isProtectedSecretsTarget`, the file tools'
 * capability check and `media/outbound-files.resolveOutboundSource`. Platform differences live here and nowhere
 * else — no other module may branch on `process.platform` for path semantics.
 *
 * Three things have to happen together; each was empirically shown to be necessary and none is sufficient alone:
 *
 * 1. `fs.realpathSync.native` — the plain `realpathSync` returns the caller's spelling untouched on Windows, so a
 *    8.3 short spelling of a path (a home directory written with a `~1` tail) never equals the long name it
 *    points at.
 *    `.native` expands short names and restores the real case; it also resolves symlinks.
 * 2. Case folding — NTFS and APFS are case-insensitive, so `C:/USERS/…` and `C:/Users/…` are the same directory.
 * 3. `path.relative` containment — never `root + '/'` string prefixes. `realpath` on Windows returns backslash
 *    separators, so a hard-coded `/` prefix matches nothing but the root itself (the pre-fix `isInside` judged every
 *    existing child "outside", which is why `write`/`edit`/`send_file` were broken on Windows).
 */

/**
 * One backslash. The Windows extended-length ("long path") prefix and the `~\` spelling of a home-relative path are
 * the only places this module needs a separator literal, and building it from a char code keeps the source free of
 * escape sequences whose exact backslash count is easy to get wrong.
 */
const BS = String.fromCharCode(92);
const LONG_PATH_PREFIX = `${BS}${BS}?${BS}`;
const UNC_INNER_PREFIX = `UNC${BS}`;

/**
 * Platform default for case-insensitive filesystem semantics. This is the only platform branch for path comparison in
 * the codebase. On darwin, {@link isPathInside} / {@link samePath} probe each volume once and cache by `dev` so a
 * case-sensitive APFS/HFS+ volume is never case-folded.
 */
export const IS_WINDOWS_PATHS = process.platform === 'win32';
export const POSIX_BACKSLASH_ESCAPE = !IS_WINDOWS_PATHS;
export const NORMALIZE_UNICODE_NFC = process.platform === 'darwin';
export const CASE_INSENSITIVE_FS = IS_WINDOWS_PATHS || process.platform === 'darwin';

export interface PathCompareOptions {
  /**
   * When darwin volume probing cannot confirm case-sensitivity (e.g. EACCES, cross-dev, or no ASCII entries),
   * fold case conservatively for deny/protection checks instead of leaving it unfolded.
   * Confirmed case-sensitive volumes still return `false` from cache/probe.
   */
  foldCaseOnUnknown?: boolean;
}

const volumeCaseInsensitiveCache = new Map<bigint, boolean>();

function flipAsciiCase(name: string): string | undefined {
  let flipped = false;
  let out = '';
  for (let i = 0; i < name.length; i += 1) {
    const ch = name[i]!;
    if (ch >= 'a' && ch <= 'z') {
      out += ch.toUpperCase();
      flipped = true;
    } else if (ch >= 'A' && ch <= 'Z') {
      out += ch.toLowerCase();
      flipped = true;
    } else {
      out += ch;
    }
  }
  return flipped ? out : undefined;
}

function probeEntryCaseInsensitive(parentDir: string, entryName: string, entryStat: fs.BigIntStats): boolean | undefined {
  const flipped = flipAsciiCase(entryName);
  if (!flipped) return undefined;
  try {
    const alt = fs.lstatSync(path.join(parentDir, flipped), { bigint: true });
    return alt.dev === entryStat.dev && alt.ino === entryStat.ino;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' ? false : undefined;
  }
}

function probeDirCaseInsensitive(dir: string, stat: fs.BigIntStats): boolean | undefined {
  const parent = path.dirname(dir);
  if (parent !== dir) {
    try {
      const parentStat = fs.lstatSync(parent, { bigint: true });
      if (parentStat.dev === stat.dev) {
        const res = probeEntryCaseInsensitive(parent, path.basename(dir), stat);
        if (res !== undefined) return res;
      }
    } catch {
      // fall through to inspecting children on the same volume
    }
  }
  try {
    const entries = fs.readdirSync(dir);
    let inspected = 0;
    for (const entry of entries) {
      if (inspected >= 64) break;
      if (!/[A-Za-z]/.test(entry)) continue;
      inspected += 1;
      try {
        const entryStat = fs.lstatSync(path.join(dir, entry), { bigint: true });
        if (entryStat.dev !== stat.dev) continue;
        const res = probeEntryCaseInsensitive(dir, entry, entryStat);
        if (res !== undefined) return res;
      } catch {
        continue;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Whether the volume holding `targetPath` is case-insensitive. On `win32` always true; on `linux` / other POSIX
 * always false; on `darwin` probes the actual volume by `dev` (cached) and returns `false` (do not fold) when
 * case-insensitivity cannot be confirmed — so a case-sensitive APFS volume never conflates `/ws/Data` and `/ws/data`.
 */
export function isVolumeCaseInsensitive(targetPath: string, options: PathCompareOptions = {}): boolean {
  if (IS_WINDOWS_PATHS) return true;
  if (process.platform !== 'darwin') return false;
  const unknownDefault = options.foldCaseOnUnknown ?? false;
  let current = path.resolve(stripLongPathPrefix(targetPath));
  let targetDev: bigint | undefined;
  for (let depth = 0; depth < 64; depth += 1) {
    let stat: fs.BigIntStats;
    try {
      stat = fs.lstatSync(current, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENAMETOOLONG' && code !== 'ENOTDIR') {
        return unknownDefault;
      }
      const parent = path.dirname(current);
      if (parent === current) return unknownDefault;
      current = parent;
      continue;
    }
    if (targetDev === undefined) {
      targetDev = stat.dev;
      const cached = volumeCaseInsensitiveCache.get(targetDev);
      if (cached !== undefined) return cached;
    } else if (stat.dev !== targetDev) {
      return unknownDefault;
    }
    if (stat.isDirectory()) {
      const probed = probeDirCaseInsensitive(current, stat);
      if (probed !== undefined) {
        volumeCaseInsensitiveCache.set(targetDev, probed);
        return probed;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return unknownDefault;
    current = parent;
  }
  return unknownDefault;
}

/** Normalize one path or path segment for comparison (Unicode NFC on darwin, optional lowercase folding). */
export function normalizePathSegmentKey(segment: string, caseInsensitive: boolean): string {
  const unicode = NORMALIZE_UNICODE_NFC ? segment.normalize('NFC') : segment;
  return caseInsensitive ? unicode.toLowerCase() : unicode;
}

function pathKeyWithCase(input: string, caseInsensitive: boolean): string {
  return normalizePathSegmentKey(stripLongPathPrefix(input), caseInsensitive);
}

/**
 * Whether `write` may look for an existing case-only variant of its target and warn about it (P3).
 *
 * **Windows only**, unlike `CASE_INSENSITIVE_FS`. `write A.txt` on a volume that already holds `a.txt` replaces that
 * file, and the model never learns it — but the only way to see the real name on disk is to list the parent directory
 * first, and that is a full `readdir` on **every** write. Measured on macOS (APFS, case-insensitive by default): about
 * 520 ms for a large directory, i.e. a write that used to be one syscall becomes a listing. Windows pays it because
 * the fix is about Windows; on POSIX the layout is explicit and a case-only pair is likely two intended files, so
 * paying a directory listing per write to guess is the wrong trade.
 *
 * Known risk, left in the docs rather than fixed here: on a case-**insensitive** APFS volume (the default) `write` can
 * still silently replace the other spelling and say nothing.
 */
export const CASE_VARIANT_PROBE_FS = process.platform === 'win32';

/**
 * Windows extended-length prefix → the plain path: the drive-letter form maps to the drive path, the UNC form to the
 * network path. `realpath` rejects the prefixed spelling, but callers may hand it to us.
 */
export function stripLongPathPrefix(input: string): string {
  if (!input.startsWith(LONG_PATH_PREFIX)) return input;
  const rest = input.slice(LONG_PATH_PREFIX.length);
  return rest.startsWith(UNC_INNER_PREFIX) ? `${BS}${BS}${rest.slice(4)}` : rest;
}

/**
 * Comparison key for one path: long-path prefix removed, then case folded on case-insensitive filesystems.
 * Two paths are the same file iff their keys are equal — on Windows that is a lowercase string comparison, which is
 * also what `path.relative` needs to behave deterministically (Node's own `win32.relative` compares case-sensitively).
 */
export function pathKey(input: string): string {
  return pathKeyWithCase(input, CASE_INSENSITIVE_FS);
}

/** Whether two *already absolute* paths name the same file (case per hosting volume, NFC on darwin). */
export function samePath(a: string, b: string, options: PathCompareOptions = {}): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  const fold = options.foldCaseOnUnknown
    ? isVolumeCaseInsensitive(resolvedA, options) || isVolumeCaseInsensitive(resolvedB, options)
    : isVolumeCaseInsensitive(resolvedA) && isVolumeCaseInsensitive(resolvedB);
  return pathKeyWithCase(resolvedA, fold) === pathKeyWithCase(resolvedB, fold);
}

/** `path.relative` with volume-appropriate case folding and darwin Unicode NFC applied before comparison. */
export function relativePathKey(root: string, candidate: string, options: PathCompareOptions = {}): string {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  const fold = isVolumeCaseInsensitive(resolvedRoot, options);
  return path.relative(pathKeyWithCase(resolvedRoot, fold), pathKeyWithCase(resolvedCandidate, fold));
}

/**
 * Whether `candidate` is `root` itself or below it. Both arguments are absolute paths; symlinks and short names must
 * have been resolved by the caller (see `realpathOf` / `resolveCanonicalPath`).
 *
 * `path.relative` yields `''` for the root, `..`-prefixed (or absolute, on a different drive) for anything outside.
 * `..foo` — a sibling literally named `..foo` — is not an escape, hence the `..${sep}` test instead of `startsWith('..')`.
 */
export function isPathInside(root: string, candidate: string, options: PathCompareOptions = {}): boolean {
  const rel = relativePathKey(root, candidate, options);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * Pure POSIX containment check for remote SSH paths. Never uses local `path.resolve`, local case-folding,
 * or local `realpathOf`: both arguments must already be POSIX absolute paths (starting with `/`).
 */
export function isPosixPathInside(root: string, candidate: string): boolean {
  if (!root.startsWith('/') || !candidate.startsWith('/')) return false;
  const rel = path.posix.relative(path.posix.resolve(root), path.posix.resolve(candidate));
  return rel === '' || (!rel.startsWith('../') && rel !== '..' && !path.posix.isAbsolute(rel));
}

/** Resolves a path to its real form; `undefined` when no ancestor exists at all (a bogus drive). */
export type PathResolver = (target: string) => string | undefined;

/**
 * `realpath` of `target`, or of its nearest existing ancestor when the leaf does not exist yet — so "will be created
 * inside" is judged by where it will be created, not by the fact that it is missing.
 *
 * Uses `.native`: on Windows that is the only variant that expands 8.3 short names and normalises case.
 */
export function realpathOf(target: string): string | undefined {
  let current = path.resolve(stripLongPathPrefix(target));
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      return fs.realpathSync.native(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
  return undefined;
}

/**
 * Absolute form with symlinks resolved *per segment*, even when the leaf or an intermediate link is dangling, so
 * `<data>/secrets/<botId>.json` through a symlink is still recognised as the secrets file. Non-existent tail segments
 * are appended to the resolved ancestor. Existing behaviour, moved here from `approvals.ts` unchanged except that the
 * link target is resolved with `.native` too.
 */
export function resolveCanonicalPath(target: string, depth = 0): string {
  const resolved = path.resolve(stripLongPathPrefix(target));
  if (depth > 16) return resolved;
  const parsed = path.parse(resolved);
  const parts = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cur = parsed.root;

  for (let i = 0; i < parts.length; i += 1) {
    const next = path.join(cur, parts[i]!);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch {
      const realAncestor = realpathOf(cur) ?? cur;
      return path.resolve(realAncestor, ...parts.slice(i));
    }
    if (stat.isSymbolicLink()) {
      try {
        cur = fs.realpathSync.native(next);
      } catch {
        const linkDest = fs.readlinkSync(next);
        const rebased = path.resolve(path.dirname(next), linkDest, ...parts.slice(i + 1));
        return resolveCanonicalPath(rebased, depth + 1);
      }
    } else {
      cur = next;
    }
  }
  return realpathOf(cur) ?? cur;
}

/**
 * Outcome of [`resolveCanonicalPathChecked`]: either a canonical path, or the reason the caller must not trust one.
 */
export type CanonicalPathCheck = { ok: true; path: string } | { ok: false; reason: string };

function errorCodeOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && code ? code : 'UNKNOWN';
}

/**
 * Codes that mean "this segment does not and cannot exist", as opposed to "we were not allowed to look".
 *
 * `ENAMETOOLONG` belongs here: no filesystem accepts a several-KB segment, so nothing will ever be created there
 * either — and a tool call that puts a code snippet in a path-shaped field (`src`, `source`) must not turn a
 * harmless extra field into a denial. Everything else (`EACCES`, `EPERM`, `ELOOP`, `ENOTDIR`, `EIO`) stays
 * undecidable.
 */
function isMissingSegmentCode(code: string): boolean {
  return code === 'ENOENT' || code === 'ENAMETOOLONG';
}

/**
 * The path a segment inside a **dangling** link lands on, spelled the way the kernel reads it: the segments after the
 * link apply to the link's target, so they are appended **without** collapsing `..` (`path.resolve` would collapse it
 * against the link's *own* directory, which is not where the write goes). The result is handed back to
 * `resolveCanonicalPathChecked`, which walks `..` in kernel order like any other spelling.
 */
function rebaseThroughLink(linkPath: string, linkDest: string, rest: readonly string[]): string {
  const base = path.isAbsolute(linkDest)
    ? linkDest
    : `${path.dirname(linkPath)}${path.sep}${linkDest}`;
  if (rest.length === 0) return base;
  return `${base}${base.endsWith(path.sep) ? '' : path.sep}${rest.join(path.sep)}`;
}

/**
 * `resolveCanonicalPath`, but **refuses to guess** — the answer a fail-closed caller needs.
 *
 * `resolveCanonicalPath` never fails: when a segment cannot be `lstat`ed it treats everything from there on as
 * "will be created" and anchors on the nearest existing ancestor. That is right for `isProtectedSecretsTarget`
 * (over-reporting is harmless there) and wrong for a decision that *grants* something, where "EACCES on this
 * directory" must not read as "this file is somewhere else".
 *
 * Three outcomes matter, and only the first is a canonical path:
 *
 * - **exists / will be created** (`ok`): every segment up to the first missing one resolved; a missing tail is
 *   appended to the canonical path of that deepest existing ancestor — so a new file is judged by *where it will be
 *   created*, which is what the caller is about to do. When that tail carries `..` it is re-resolved once after
 *   collapsing, so an existing link *behind* the gap (`<cwd>/missing/../link/x`) is still walked through.
 * - **dangling symlink** (`ok`): resolved through `readlink` so the path it will be created at is the link target,
 *   not the link, and the segments after it are applied to the *target* (kernel order, `..` included).
 * - **undecidable** (`!ok`): `EACCES` / `EPERM` / `ELOOP` / `ENOTDIR` on any segment, a root that does not exist
 *   (bogus drive), a `readlink` failure, or more than 16 link hops. Callers must fail closed on this.
 *
 * `..` is applied **after** the segments before it are resolved (kernel order), unlike `path.resolve`. With
 * `link -> /outside/dir`, `<cwd>/link/../x` is `/outside/x` and not `<cwd>/x`; collapsing lexically first would
 * judge it inside the workspace.
 */
export function resolveCanonicalPathChecked(target: string, depth = 0): CanonicalPathCheck {
  if (depth > 16) return { ok: false, reason: 'ELOOP' };
  const cleaned = stripLongPathPrefix(target);
  // Relative input has no directory context to walk segment by segment; callers hand in absolute paths. `..` is
  // **not** collapsed here (unlike `path.resolve`): it is applied below, after the segments in front of it resolved.
  const absolute = path.isAbsolute(cleaned) ? cleaned : path.resolve(cleaned);
  const parsed = path.parse(absolute);
  try {
    fs.lstatSync(parsed.root);
  } catch (error) {
    return { ok: false, reason: errorCodeOf(error) };
  }
  // Backslashes are separators on Windows only; on POSIX they are ordinary filename characters.
  const separator = process.platform === 'win32' ? /[\\/]+/ : /\//;
  const parts = absolute.slice(parsed.root.length).split(separator).filter(Boolean);
  let cur = parsed.root;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part === '.') continue;
    if (part === '..') {
      // Kernel order: walk out of the directory the segments before it actually pointed at.
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch (error) {
      const code = errorCodeOf(error);
      // Only "this segment does not exist yet" is decidable: it will be created under `cur`, which does exist.
      if (!isMissingSegmentCode(code)) return { ok: false, reason: code };
      const collapsed = path.resolve(cur, ...parts.slice(i));
      // Collapsing the missing tail is only safe when the tail has nothing left to settle. It does when it contains
      // `..` (it would step out of a directory that does not exist yet, but a *later* existing link is exactly what
      // it must not skip: `<cwd>/missing/../link-out/x` is `<cwd>/link-out/x`, i.e. outside when `link-out` leaves the
      // workspace — and a caller that collapses lexically before opening, as `path.resolve` does, really writes there).
      // Re-resolving the collapsed spelling walks the links that are left; the second pass has no `..`, so it stops.
      if (collapsed !== absolute && depth < 16) return resolveCanonicalPathChecked(collapsed, depth + 1);
      return { ok: true, path: collapsed };
    }
    if (stat.isSymbolicLink()) {
      try {
        cur = fs.realpathSync.native(next);
      } catch (error) {
        const code = errorCodeOf(error);
        // A dangling link is still decidable: where it points is where a write through it lands.
        if (!isMissingSegmentCode(code)) return { ok: false, reason: code };
        let linkDest: string;
        try {
          linkDest = fs.readlinkSync(next);
        } catch (readError) {
          return { ok: false, reason: errorCodeOf(readError) };
        }
        return resolveCanonicalPathChecked(rebaseThroughLink(next, linkDest, parts.slice(i + 1)), depth + 1);
      }
    } else {
      cur = next;
    }
  }
  // Every segment exists and every link was resolved; `.native` restores the real case on case-insensitive volumes.
  const real = realpathIfExists(cur);
  return real ? { ok: true, path: real } : { ok: false, reason: 'ENOENT' };
}

/**
 * Decode a `file://` URL prefix.
 *
 * Platform env tools (`@earendil-works/pi-durable`'s `NodeExecutionEnv` and `@earendil-works/pi-env`'s
 * `RemoteExecutionEnv`) only match lowercase `startsWith('file://')`, so `expandToolPath` and `resolveRemoteFsScope`
 * keep `caseInsensitive` false to match execution verbatim. External ACP agents may parse URI schemes
 * case-insensitively (RFC 3986), so `resolveCanonicalToolPath` opts into `caseInsensitive: true` to stay fail-closed
 * (see `test/acp-permission-canonical.test.ts`). Malformed URLs always stay as raw strings to be resolved as ordinary
 * paths.
 */
function decodeFileUrlPrefix(rawPath: string, options?: { windows?: boolean; caseInsensitive?: boolean }): string {
  const isFileUrl = options?.caseInsensitive ? /^file:\/\//i.test(rawPath) : rawPath.startsWith('file://');
  if (!isFileUrl) return rawPath;
  try {
    return fileURLToPath(rawPath, options?.windows === undefined ? undefined : { windows: options.windows });
  } catch {
    return rawPath;
  }
}

/**
 * Canonical path of a path **as an external tool spelled it** (`~`, `file://`, relative to `cwd`), resolved the way
 * the kernel would: `..` walks out of whatever the segments in front of it really pointed at.
 *
 * `expandToolPath` + `path.resolve` cannot be used for this: they collapse `..` lexically, so
 * `<cwd>/link/../x` with `link -> /outside/dir` would be judged `<cwd>/x` while the kernel opens `/outside/x`.
 * Only `workspace_edits` automates on the answer, which is exactly the case where that difference matters.
 */
export function resolveCanonicalToolPath(cwd: string, rawPath: string): CanonicalPathCheck {
  const normalized = stripLocalToolPathPrefix(rawPath);
  if (normalized === '~') return resolveCanonicalPathChecked(os.homedir());
  if (normalized.startsWith('~/') || (process.platform === 'win32' && normalized.startsWith(`~${BS}`))) {
    const home = resolveCanonicalPathChecked(os.homedir());
    if (!home.ok) return home;
    const rest = normalized.slice(2);
    return rest ? resolveCanonicalPathChecked(`${home.path}${path.sep}${rest}`) : home;
  }
  const decoded = decodeFileUrlPrefix(normalized, { caseInsensitive: true });
  if (path.isAbsolute(decoded)) return resolveCanonicalPathChecked(decoded);
  const base = resolveCanonicalPathChecked(cwd);
  if (!base.ok) return base;
  return resolveCanonicalPathChecked(`${base.path}${path.sep}${decoded}`);
}

/**
 * Containment after `realpath`: `..` and symlinks cannot escape the root. A target that does not exist yet resolves
 * through its nearest existing ancestor. `realpath` is a parameter because remote environments hand in their own
 * resolver (identity when the path was already canonicalised on that machine).
 */
export function isInside(root: string, target: string, realpath: PathResolver): boolean {
  const realRoot = realpath(root);
  if (!realRoot) return false;
  let probe = realpath(target);
  if (!probe) {
    const parent = path.dirname(stripLongPathPrefix(target));
    if (parent === target) return false;
    probe = realpath(parent);
    if (!probe) return false;
  }
  return isPathInside(realRoot, probe);
}

const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Strip a single leading `@` attachment prefix used by local file tools while preserving Unicode spaces verbatim.
 */
export function stripLocalToolPathPrefix(rawPath: string): string {
  return rawPath.startsWith('@') ? rawPath.slice(1) : rawPath;
}

/**
 * Legacy mirror of `@earendil-works/pi-durable`'s `normalizeToolPath` (folds Unicode spaces to ASCII space and strips
 * a leading `@`). Used when matching what upstream file tools pass to `env.absolutePath`, never for resolving real paths.
 */
export function normalizeToolPath(rawPath: string): string {
  const normalized = rawPath.replace(UNICODE_SPACES_RE, ' ');
  return normalized.startsWith('@') ? normalized.slice(1) : normalized;
}

/**
 * The path a local file tool will actually touch: strips a single leading `@`, preserves Unicode spaces verbatim,
 * expands `~` as the **host** home directory (`os.homedir()`), decodes `file://` URLs, and resolves relative paths
 * against the workspace.
 *
 * `~` deliberately does not follow the shell's `HOME` (which P6 points at the workspace): the tools themselves expand
 * `~` with `os.homedir()`, so judging anything else here would approve one path and run another. The bash prompt says
 * so, and cross-tool paths should be relative or absolute.
 */
export function expandToolPath(cwd: string, rawPath: string): string {
  let normalized = stripLocalToolPathPrefix(rawPath);
  if (normalized === '~') {
    normalized = os.homedir();
  } else if (normalized.startsWith('~/') || (process.platform === 'win32' && normalized.startsWith(`~${BS}`))) {
    normalized = path.join(os.homedir(), normalized.slice(2));
  } else {
    normalized = decodeFileUrlPrefix(normalized);
  }
  return path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(cwd, normalized);
}

/**
 * Pure POSIX containment resolution for remote SSH file tools (never touches host path/realpath).
 * Preserves Unicode spaces and leading `@` verbatim, and decodes lowercase `file://` URLs with the same helper as
 * local path resolution so approval and execution refer to the exact remote path.
 */
export function resolveRemoteFsScope(scopeRoot: string, rawPath?: string): { target: string; inWorkspace: boolean } {
  if (rawPath === '~' || rawPath?.startsWith('~/')) {
    return { target: rawPath, inWorkspace: false };
  }
  if (!scopeRoot.startsWith('/')) {
    return { target: rawPath ?? scopeRoot, inWorkspace: false };
  }
  const normalized = rawPath ? decodeFileUrlPrefix(rawPath, { windows: false }) : undefined;
  const target = normalized ? path.posix.resolve(scopeRoot, normalized) : path.posix.resolve(scopeRoot);
  return { target, inWorkspace: isPosixPathInside(scopeRoot, target) };
}

/**
 * Strict `realpath` of a path that must already exist (`.native`, so 8.3 short names and case are normalised);
 * `undefined` when it does not. Different from `realpathOf`, which walks up to the nearest existing ancestor — callers
 * that must tell "exists" from "will be created" (workspace registration, for one) want this one.
 */
export function realpathIfExists(target: string): string | undefined {
  try {
    return fs.realpathSync.native(path.resolve(stripLongPathPrefix(target)));
  } catch {
    return undefined;
  }
}

/** `C:` + separator + the rest, separator being a slash or a backslash (built with `BS`, see above). */
const DRIVE_PATH_RE = new RegExp(`^([A-Za-z]):[${BS}${BS}/](.*)$`);
/**
 * P6 shell isolation is **opt-in**: on Windows it turns on only with `PI_BOT_SHELL_ISOLATION=1`.
 *
 * Why off by default: the isolated `HOME` is not free. It hides the host user's real credentials, so `git` / `ssh`
 * cannot use the keys the machine already has, and it seeds `.gitconfig` / `.ssh` / `.npm-cache` into the
 * workspace. POSIX never had the isolation (there `HOME` is an ordinary path), and the acceptance baseline for this
 * platform is "Windows behaves like Linux", so the default is the uninstrumented one: inherited `HOME`, no seeding,
 * no 6C.
 *
 * One switch, three consequences — the HOME repoint (this function), the seeding (`applyShellIsolation`) and the
 * outside-workspace shell gate (6C in `analyzeShellRisk`) all ask this same predicate, so they cannot disagree about
 * whether P6 is in force.
 */
export function shellIsolationEnabled(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && process.env.PI_BOT_SHELL_ISOLATION === '1';
}

/**
 * The `HOME` an isolated local shell needs, or `undefined` when isolation does not apply.
 *
 * Windows with `PI_BOT_SHELL_ISOLATION=1` only: bash (MSYS) needs a POSIX path, so `C:/Users/<user>/home` becomes
 * `/c/Users/<user>/home`; a path without a drive letter (a UNC share) has no MSYS spelling, and `undefined` tells
 * the caller to leave `HOME` alone rather than point it at something `cd ~` cannot enter. On POSIX — and on Windows
 * with the switch off, which must stay byte-for-byte the POSIX behaviour — the host `HOME` already is an ordinary
 * path and repointing it would be a behaviour change outside this fix, so `undefined` again.
 */
export function isolatedShellHome(cwd: string): string | undefined {
  if (!shellIsolationEnabled()) return undefined;
  const resolved = stripLongPathPrefix(cwd);
  const match = DRIVE_PATH_RE.exec(resolved);
  if (!match) return undefined;
  const rest = match[2]!.split(String.fromCharCode(92)).join('/');
  return `/${match[1]!.toLowerCase()}/${rest}`;
}
