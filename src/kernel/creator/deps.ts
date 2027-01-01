import child_process from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isPathInside, realpathIfExists, samePath } from '../../domain/path-normalize.js';

export const DEFAULT_NPM_INSTALL_TIMEOUT_MS = 120_000;
const MAX_NPM_OUTPUT_BYTES = 16 * 1024;

export interface NpmInstallRunnerResult {
  code: number;
  output: string;
}

export type NpmInstallRunner = (input: {
  cwd: string;
  args: string[];
  timeoutMs: number;
}) => Promise<NpmInstallRunnerResult>;

export function isRegularFile(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isRegularDir(dirPath: string): boolean {
  try {
    return fs.lstatSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function stableSortValue(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = stableSortValue((value as Record<string, unknown>)[key]);
  }
  return out;
}

function readContainedJson(dir: string, filename: string): Record<string, unknown> | undefined {
  const realDir = realpathIfExists(dir);
  const candidate = path.join(dir, filename);
  if (!realDir || !isRegularFile(candidate)) return undefined;
  const realFile = realpathIfExists(candidate);
  if (!realFile || samePath(realDir, realFile) || !isPathInside(realDir, realFile)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(realFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function readDeclaredDependencyNames(dir: string): string[] {
  const pkg = readContainedJson(dir, 'package.json');
  if (!pkg) return [];
  const names = new Set<string>();
  for (const field of [pkg.dependencies, pkg.optionalDependencies]) {
    if (field && typeof field === 'object' && !Array.isArray(field)) {
      for (const key of Object.keys(field as Record<string, unknown>)) {
        if (key) names.add(key);
      }
    }
  }
  return [...names].sort();
}

export function hasDeclaredDependencies(dir: string): boolean {
  return readDeclaredDependencyNames(dir).length > 0;
}

function readDeclaredDepsOnly(dir: string): string | undefined {
  const pkg = readContainedJson(dir, 'package.json');
  if (!pkg) return undefined;
  const deps = pkg.dependencies && typeof pkg.dependencies === 'object' && !Array.isArray(pkg.dependencies)
    ? stableSortValue(pkg.dependencies)
    : {};
  const optionalDependencies =
    pkg.optionalDependencies && typeof pkg.optionalDependencies === 'object' && !Array.isArray(pkg.optionalDependencies)
      ? stableSortValue(pkg.optionalDependencies)
      : {};
  if (
    Object.keys(deps as Record<string, unknown>).length === 0
    && Object.keys(optionalDependencies as Record<string, unknown>).length === 0
  ) {
    return undefined;
  }
  return JSON.stringify({ dependencies: deps, optionalDependencies });
}

/**
 * True when two directories declare the exact same runtime dependencies (`dependencies` +
 * `optionalDependencies` in `package.json`). `package-lock.json` differences are ignored unless
 * BOTH directories carry a lock file with differing contents: installing deps creates a lock in
 * liveDir while drafts/backups often omit it, and that alone must not drop node_modules.
 */
export function arePluginDepsMatching(dirA: string, dirB: string): boolean {
  const declaredA = readDeclaredDepsOnly(dirA);
  const declaredB = readDeclaredDepsOnly(dirB);
  if (!declaredA || !declaredB || declaredA !== declaredB) return false;
  const lockA = path.join(dirA, 'package-lock.json');
  const lockB = path.join(dirB, 'package-lock.json');
  if (isRegularFile(lockA) && isRegularFile(lockB)) {
    const realDirA = realpathIfExists(dirA);
    const realDirB = realpathIfExists(dirB);
    const realLockA = realpathIfExists(lockA);
    const realLockB = realpathIfExists(lockB);
    if (
      realDirA && realDirB && realLockA && realLockB
      && isPathInside(realDirA, realLockA) && isPathInside(realDirB, realLockB)
      && !fs.readFileSync(realLockA).equals(fs.readFileSync(realLockB))
    ) {
      return false;
    }
  }
  return true;
}

function appendBounded(current: string, chunk: string): string {
  if (current.length >= MAX_NPM_OUTPUT_BYTES) return current;
  return (current + chunk).slice(0, MAX_NPM_OUTPUT_BYTES);
}

export function buildNpmInstallArgs(options?: { allowScripts?: boolean }): string[] {
  const args = ['install', '--omit=dev', '--no-audit', '--no-fund'];
  if (options?.allowScripts !== true) {
    args.push('--ignore-scripts');
  }
  return args;
}

export async function defaultRunNpmInstall(input: {
  cwd: string;
  args: string[];
  timeoutMs: number;
}): Promise<NpmInstallRunnerResult> {
  return await new Promise<NpmInstallRunnerResult>((resolve) => {
    let output = '';
    let settled = false;
    const finish = (code: number, extra?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        code,
        output: (extra ? appendBounded(output, extra) : output).trim(),
      });
    };

    let child: child_process.ChildProcess;
    try {
      child = child_process.spawn('npm', input.args, {
        cwd: input.cwd,
        shell: process.platform === 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish(1, error instanceof Error ? error.message : String(error));
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1000).unref();
      finish(124, `\nnpm install timed out after ${input.timeoutMs}ms`);
    }, input.timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      output = appendBounded(output, typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      output = appendBounded(output, typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
    child.once('error', (error) => {
      finish(1, error.message);
    });
    child.once('close', (code) => {
      finish(code ?? 1);
    });
  });
}

export function commitStagedNodeModules(liveDir: string, stagingDir: string): void {
  const id = path.basename(liveDir);
  const liveNm = path.join(liveDir, 'node_modules');
  const stagedNm = path.join(stagingDir, 'node_modules');
  const holdDir = fs.mkdtempSync(path.join(path.dirname(liveDir), `.nm-install-old-${id}-`));
  const oldNmInHold = path.join(holdDir, 'node_modules');
  let newNmMoved = false;
  let oldLock: Buffer | undefined;
  let oldPkgJson: Buffer | undefined;
  let keepHoldNm = false;

  try {
    const liveLock = path.join(liveDir, 'package-lock.json');
    const livePkgJson = path.join(liveDir, 'package.json');
    if (isRegularFile(liveLock)) oldLock = fs.readFileSync(liveLock);
    if (isRegularFile(livePkgJson)) oldPkgJson = fs.readFileSync(livePkgJson);

    if (isRegularDir(liveNm)) {
      fs.renameSync(liveNm, oldNmInHold);
    }
    if (isRegularDir(stagedNm)) {
      fs.renameSync(stagedNm, liveNm);
      newNmMoved = true;
    } else {
      fs.mkdirSync(liveNm, { recursive: true });
      newNmMoved = true;
    }

    const stagedLock = path.join(stagingDir, 'package-lock.json');
    if (isRegularFile(stagedLock)) {
      const tmpLock = path.join(liveDir, `.package-lock.json.tmp-${process.pid}-${Date.now()}`);
      fs.copyFileSync(stagedLock, tmpLock);
      fs.renameSync(tmpLock, liveLock);
    } else if (oldLock) {
      fs.rmSync(liveLock, { force: true });
    }

    const stagedPkgJson = path.join(stagingDir, 'package.json');
    if (isRegularFile(stagedPkgJson)) {
      const stagedBytes = fs.readFileSync(stagedPkgJson);
      if (!oldPkgJson || !oldPkgJson.equals(stagedBytes)) {
        const tmpPkg = path.join(liveDir, `.package.json.tmp-${process.pid}-${Date.now()}`);
        fs.writeFileSync(tmpPkg, stagedBytes);
        fs.renameSync(tmpPkg, livePkgJson);
      }
    }
  } catch (error) {
    const origMsg = error instanceof Error ? error.message : String(error);
    // Never let cleanup / restore errors escape before old node_modules is put back.
    try {
      if (newNmMoved) fs.rmSync(liveNm, { recursive: true, force: true });
    } catch {
      // ignore; handled below if oldNmInHold cannot be moved into place
    }
    if (isRegularDir(oldNmInHold) && !fs.existsSync(liveNm)) {
      try {
        fs.renameSync(oldNmInHold, liveNm);
      } catch {
        // Old node_modules could not be moved back; preserve it in holdDir and report its path.
      }
    }
    try {
      const liveLock = path.join(liveDir, 'package-lock.json');
      if (oldLock) fs.writeFileSync(liveLock, oldLock);
      else fs.rmSync(liveLock, { force: true });
      if (oldPkgJson) fs.writeFileSync(path.join(liveDir, 'package.json'), oldPkgJson);
    } catch {
      // best-effort restore of lock/package.json
    }

    if (isRegularDir(oldNmInHold)) {
      keepHoldNm = true;
      throw new Error(
        `${origMsg} (failed to restore previous node_modules; previous node_modules preserved at ${oldNmInHold})`,
      );
    }
    throw error;
  } finally {
    if (!keepHoldNm) fs.rmSync(holdDir, { recursive: true, force: true });
  }
}
