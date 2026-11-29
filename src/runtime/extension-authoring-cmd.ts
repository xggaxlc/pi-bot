import { spawn } from 'node:child_process';
import { isBlockedMcpProcessEnvVar } from '../domain/mcp-secrets.js';

export const SYNTAX_CHECK_TIMEOUT_MS = 5_000;
export const NPM_INSTALL_TIMEOUT_MS = 60_000;
export const GIT_CLONE_TIMEOUT_MS = 30_000;

export function scrubProcessEnv(options?: { stripPrefixes?: readonly string[] }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const upperPrefixes = options?.stripPrefixes?.map((p) => p.toUpperCase()) ?? [];
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (isBlockedMcpProcessEnvVar(k)) continue;
    const upper = k.toUpperCase();
    if (upperPrefixes.some((prefix) => upper.startsWith(prefix))) continue;
    env[k] = v;
  }
  return env;
}

export function runCommandWithTimeout(
  cmd: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    extraEnv?: Record<string, string>;
    stripEnvPrefixes?: readonly string[];
  },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const baseEnv = scrubProcessEnv({ stripPrefixes: options.stripEnvPrefixes });
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.extraEnv ? { ...baseEnv, ...options.extraEnv } : baseEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const cap = 8_000;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < cap) stdout += chunk.toString('utf8').slice(0, cap - stdout.length);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < cap) stderr += chunk.toString('utf8').slice(0, cap - stderr.length);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, options.timeoutMs);
    timer.unref?.();
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}`.trim(), timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim(), timedOut });
    });
  });
}
