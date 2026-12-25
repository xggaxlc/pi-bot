import child_process from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isPathInside, realpathIfExists, samePath } from '../domain/path-normalize.js';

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

export function hasDeclaredDependencies(dir: string): boolean {
  const pkg = readContainedJson(dir, 'package.json');
  if (!pkg) return false;
  const deps = pkg.dependencies;
  const optDeps = pkg.optionalDependencies;
  return Boolean(
    (deps && typeof deps === 'object' && !Array.isArray(deps) && Object.keys(deps).length > 0)
    || (optDeps && typeof optDeps === 'object' && !Array.isArray(optDeps) && Object.keys(optDeps).length > 0),
  );
}

/**
 * Returns a deterministic SHA-256 fingerprint of a plugin directory's runtime dependencies
 * (`package.json` `dependencies` / `optionalDependencies` plus `package-lock.json` raw bytes if present).
 * Returns `undefined` when the plugin has no `package.json` or declares no runtime dependencies.
 */
export function readDepsFingerprint(dir: string): string | undefined {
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

  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify({ dependencies: deps, optionalDependencies }));

  const realDir = realpathIfExists(dir);
  const lockPath = path.join(dir, 'package-lock.json');
  if (realDir && isRegularFile(lockPath)) {
    const realLock = realpathIfExists(lockPath);
    if (realLock && !samePath(realDir, realLock) && isPathInside(realDir, realLock)) {
      hash.update('\0lock\0');
      hash.update(fs.readFileSync(realLock));
    }
  }
  return hash.digest('hex');
}

/**
 * Moves `liveDir/node_modules` into `stagingDir/node_modules` when both directories share
 * an identical dependency fingerprint. Returns a rollback function to move it back if swapping fails.
 */
export function carryOverMatchingNodeModules(liveDir: string, stagingDir: string): () => void {
  const liveNm = path.join(liveDir, 'node_modules');
  const stagingNm = path.join(stagingDir, 'node_modules');
  if (!isRegularDir(liveNm) || fs.existsSync(stagingNm)) {
    return () => {};
  }
  const liveFp = readDepsFingerprint(liveDir);
  const stagingFp = readDepsFingerprint(stagingDir);
  if (!liveFp || !stagingFp || liveFp !== stagingFp) {
    return () => {};
  }
  fs.renameSync(liveNm, stagingNm);
  return () => {
    try {
      if (isRegularDir(stagingNm) && !fs.existsSync(liveNm)) {
        fs.renameSync(stagingNm, liveNm);
      }
    } catch {
      // best-effort restore
    }
  };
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
