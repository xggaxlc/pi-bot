import path from 'node:path';
import { isPathInside, realpathIfExists, resolveCanonicalPath, samePath } from '../../domain/path-normalize.js';
import { createHostSecretsPathMatcher, matchSensitivePath } from '../../domain/sensitive-path.js';

export interface SecretsGuard {
  isHiddenAbs: (absPath: string) => boolean;
  isHiddenEntry: (absDir: string, entryName: string) => boolean;
  isHiddenRel: (absRoot: string, relPath: string) => boolean;
}

/**
 * Absolute real-path form of `target`: the part that already exists is resolved (symlinks, 8.3 short names and case
 * are all normalised by `path-normalize.ts`, which is what makes a home-directory path written in short-name form
 * compare equal to the long-name spelling of itself), and a not-yet-created tail is appended verbatim.
 *
 * The tail is appended, never dropped. Falling back to the nearest existing *ancestor* is right for "where will this
 * be created", but wrong for a protected target: it turns a protected file that usually does not exist (the
 * `auth.password` file sitting next to the data directory) into its parent directory, and a protected root that wide hides
 * every workspace below it — `list_dir` answered `(empty)` and `grep`/`glob` answered `permission_denied` for the
 * whole production layout, where every Bot workspace lives under the data directory.
 */
export function tryRealpath(target: string): string {
  return realpathIfExists(target) ?? resolveCanonicalPath(target);
}

/**
 * Sensitive-path guard dedicated to the explicit `remote_*` file tools.
 * Kept separate from `createSecretsGuard(envId)` so session-bound remote environments
 * retain their existing `grep` / `glob` / `list_dir` behaviour.
 */
export function createRemoteSensitiveGuard(): SecretsGuard {
  const normalizePosix = (value: string) => value.replace(/\\/g, '/');
  const matchHostSecrets = createHostSecretsPathMatcher();
  const isHiddenRemote = (candidate: string): boolean => {
    const normalized = normalizePosix(candidate);
    return matchSensitivePath(normalized) !== undefined || matchHostSecrets(normalized) !== undefined;
  };
  return {
    isHiddenAbs: (absPath: string) => isHiddenRemote(absPath),
    isHiddenEntry: (absDir: string, entryName: string) =>
      isHiddenRemote(path.posix.join(normalizePosix(absDir), normalizePosix(entryName))) ||
      isHiddenRemote(entryName),
    isHiddenRel: (absRoot: string, relPath: string) => {
      const rel = normalizePosix(relPath);
      return isHiddenRemote(rel) || isHiddenRemote(path.posix.resolve(normalizePosix(absRoot), rel));
    },
  };
}

export async function createSecretsGuard(envId: string): Promise<SecretsGuard> {
  if (envId !== 'node:local') {
    return {
      isHiddenAbs: () => false,
      isHiddenEntry: () => false,
      isHiddenRel: () => false,
    };
  }
  const { PATHS } = await import('../../config.js');
  const secretsPath = path.resolve(PATHS.secrets);
  const secretsRealPath = tryRealpath(secretsPath);
  const authPasswordPath = path.resolve(PATHS.data, 'auth.password');
  const authPasswordRealPath = tryRealpath(authPasswordPath);

  /**
   * Two protected targets, deliberately with two different comparison rules (both spelled out in `path-normalize.ts`):
   *
   * - the secrets directory is protected *as a tree* — every credential file below it is secret, existing or not;
   * - the `auth.password` file is protected *as a single file* — equality only, in whatever spelling the caller used (8.3
   *   short name, case, forward slashes, extended-length prefix). Containment on that path is what widened the guard
   *   to `PATHS.data`, because the file itself normally does not exist.
   */
  const isHidden = (candidate: string): boolean =>
    isPathInside(secretsPath, candidate) ||
    isPathInside(secretsRealPath, candidate) ||
    samePath(authPasswordPath, candidate) ||
    samePath(authPasswordRealPath, candidate);

  const isHiddenAbs = (absPath: string): boolean => {
    const resolved = path.resolve(absPath);
    if (isHidden(resolved)) return true;
    return isHidden(tryRealpath(resolved));
  };

  return {
    isHiddenAbs,
    isHiddenEntry: (absDir: string, entryName: string) => isHiddenAbs(path.resolve(absDir, entryName)),
    isHiddenRel: (absRoot: string, relPath: string) => isHiddenAbs(path.resolve(absRoot, relPath)),
  };
}
