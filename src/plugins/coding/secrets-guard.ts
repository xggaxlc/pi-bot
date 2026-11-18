import fs from 'node:fs';
import path from 'node:path';

export interface SecretsGuard {
  isHiddenAbs: (absPath: string) => boolean;
  isHiddenEntry: (absDir: string, entryName: string) => boolean;
  isHiddenRel: (absRoot: string, relPath: string) => boolean;
}

export function tryRealpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export async function createSecretsGuard(envId: string): Promise<SecretsGuard> {
  if (envId !== 'node:local') {
    return {
      isHiddenAbs: () => false,
      isHiddenEntry: () => false,
      isHiddenRel: () => false,
    };
  }
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
  const normCmp = (p: string) => (caseInsensitive ? p.toLowerCase() : p);
  const { PATHS } = await import('../../config.js');
  const secretsPath = path.resolve(PATHS.secrets);
  const secretsRealPath = tryRealpath(secretsPath);
  const authPasswordPath = path.resolve(PATHS.data, 'auth.password');
  const authPasswordRealPath = tryRealpath(authPasswordPath);

  const isEqualOrChild = (candidate: string, root: string): boolean => {
    const a = normCmp(candidate);
    const b = normCmp(root);
    const withSep = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
    return a === b || a.startsWith(withSep);
  };

  const isHiddenAbs = (absPath: string): boolean => {
    const resolved = path.resolve(absPath);
    if (
      isEqualOrChild(resolved, secretsPath) ||
      isEqualOrChild(resolved, secretsRealPath) ||
      normCmp(resolved) === normCmp(authPasswordPath) ||
      normCmp(resolved) === normCmp(authPasswordRealPath)
    ) {
      return true;
    }
    const real = tryRealpath(resolved);
    return (
      isEqualOrChild(real, secretsPath) ||
      isEqualOrChild(real, secretsRealPath) ||
      normCmp(real) === normCmp(authPasswordPath) ||
      normCmp(real) === normCmp(authPasswordRealPath)
    );
  };

  return {
    isHiddenAbs,
    isHiddenEntry: (absDir: string, entryName: string) => isHiddenAbs(path.resolve(absDir, entryName)),
    isHiddenRel: (absRoot: string, relPath: string) => isHiddenAbs(path.resolve(absRoot, relPath)),
  };
}
