import child_process from 'node:child_process';
import { resolveGitExecutable } from '../git-executable.js';

export interface GitCommandOptions {
  cwd?: string;
  timeout?: number;
}

export interface GitCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type AsyncGitRunner = (
  args: string[],
  options?: GitCommandOptions,
) => Promise<GitCommandResult>;

const DEFAULT_GIT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function terminateChild(child: child_process.ChildProcess): void {
  try {
    child.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
  } catch {
    // Process may have already exited.
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function appendChunk(
  chunks: Buffer[],
  currentBytes: number,
  chunk: Buffer,
  maxBuffer: number,
): { bytes: number; overflow: boolean } {
  if (currentBytes + chunk.length > maxBuffer) {
    const remaining = maxBuffer - currentBytes;
    if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
    return { bytes: maxBuffer, overflow: true };
  }
  chunks.push(chunk);
  return { bytes: currentBytes + chunk.length, overflow: false };
}

function decodeChunks(chunks: Buffer[]): string {
  return Buffer.concat(chunks).toString('utf8').trim();
}

function appendNote(stderr: string, note: string): string {
  return stderr ? `${stderr}\n${note}` : note;
}

/**
 * Spawn a git-like command asynchronously without blocking the Node event loop.
 * Never rejects: spawn errors, timeouts, and buffer overflows resolve to `{ code: 1, stdout, stderr }`
 * to match `execGit`'s error-handling contract.
 */
export function spawnGitAsync(
  executable: string,
  args: string[],
  options?: GitCommandOptions & { maxBuffer?: number },
): Promise<GitCommandResult> {
  const cwd = options?.cwd ?? process.cwd();
  const timeoutMs = options?.timeout ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBuffer = options?.maxBuffer ?? DEFAULT_MAX_BUFFER_BYTES;

  return new Promise((resolve) => {
    let child: child_process.ChildProcess;
    try {
      // Keep `windowsHide: true` so Windows does not pop up a console window for every git command.
      // Force C locale so git stderr stays English for `describeFetchFailure` pattern matching.
      child = child_process.spawn(executable, args, {
        cwd,
        windowsHide: true,
        env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: unknown) {
      resolve({
        code: 1,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const settle = (result: GitCommandResult) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      resolve(result);
    };

    const failAndKill = (note: string) => {
      if (settled) return;
      terminateChild(child);
      settle({
        code: 1,
        stdout: decodeChunks(stdoutChunks),
        stderr: appendNote(decodeChunks(stderrChunks), note),
      });
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        failAndKill(`git command timed out after ${timeoutMs}ms`);
      }, timeoutMs);
    }

    child.stdout?.on('error', () => {
      // Ignore pipe errors raised while tearing down killed processes.
    });
    child.stderr?.on('error', () => {
      // Ignore pipe errors raised while tearing down killed processes.
    });

    child.stdout?.on('data', (raw: Buffer | string) => {
      if (settled) return;
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
      const next = appendChunk(stdoutChunks, stdoutBytes, chunk, maxBuffer);
      stdoutBytes = next.bytes;
      if (next.overflow) {
        failAndKill(`git command output exceeded maxBuffer (${maxBuffer} bytes)`);
      }
    });

    child.stderr?.on('data', (raw: Buffer | string) => {
      if (settled) return;
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
      const next = appendChunk(stderrChunks, stderrBytes, chunk, maxBuffer);
      stderrBytes = next.bytes;
      if (next.overflow) {
        failAndKill(`git command output exceeded maxBuffer (${maxBuffer} bytes)`);
      }
    });

    child.on('error', (err) => {
      terminateChild(child);
      settle({
        code: 1,
        stdout: decodeChunks(stdoutChunks),
        stderr: decodeChunks(stderrChunks) || err.message,
      });
    });

    child.on('close', (code, signal) => {
      const stderr = decodeChunks(stderrChunks);
      settle({
        code: typeof code === 'number' ? code : 1,
        stdout: decodeChunks(stdoutChunks),
        stderr: stderr || (signal ? `git process terminated by signal ${signal}` : ''),
      });
    });
  });
}

/**
 * Asynchronous git command runner matching `execGit`'s contract (`LC_ALL=C`, timeout, `windowsHide`, non-throwing).
 */
export const execGitAsync: AsyncGitRunner = (args, options) =>
  spawnGitAsync(resolveGitExecutable(), args, options);
