import { spawn, type ChildProcess } from 'node:child_process';
import { CC_REMOTE_DOCTOR_TIMEOUT_MS } from '../shared/constants.js';
import type { DoctorCategory, DoctorResult, SshCommandAction } from '../shared/types.js';
import { redactOutput } from './sanitize.js';

const MAX_CAPTURE_BYTES = 64 * 1024;
const KILL_GRACE_MS = 2_000;

export type SpawnDoctorFn = (
  command: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    shell: false;
    windowsHide: true;
    detached: boolean;
    stdio: ['ignore', 'pipe', 'pipe'];
  },
) => ChildProcess;

export interface RunDoctorInput {
  command: string;
  host: string;
  sshCommandAction: SshCommandAction;
  sshCommand?: string;
  existingHasSshCommand?: boolean;
  timeoutMs?: number;
  baseEnv?: NodeJS.ProcessEnv;
  spawnFn?: SpawnDoctorFn;
  now?: () => number;
}

function isPlatformOnlyEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    upper === 'PI_BOT_DATA' ||
    upper.startsWith('PI_BOT_') ||
    upper === 'PI_MODELS_PATH' ||
    upper === 'PI_ACP_CONFIG_PATH' ||
    upper === 'PI_MCP_CONFIG_PATH'
  );
}

function buildDoctorEnv(
  baseEnv: NodeJS.ProcessEnv,
  action: SshCommandAction,
  sshCommand?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!isPlatformOnlyEnvKey(key) && value !== undefined) {
      env[key] = value;
    }
  }
  if (action === 'set' && sshCommand) {
    env.CC_REMOTE_SSH = sshCommand;
  } else if (action === 'clear') {
    delete env.CC_REMOTE_SSH;
  }
  return env;
}

function appendBounded(buf: string, chunk: Buffer | string): string {
  if (buf.length >= MAX_CAPTURE_BYTES) return buf;
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  return (buf + text).slice(0, MAX_CAPTURE_BYTES);
}

function quoteForDisplay(token: string): string {
  return /\s/.test(token) ? JSON.stringify(token) : token;
}

function classifyFailure(output: string, timedOut: boolean, spawnCode?: string): DoctorCategory {
  if (spawnCode === 'ENOENT' || spawnCode === 'EACCES') {
    return 'binary_missing';
  }
  if (timedOut) {
    return 'timeout';
  }
  const lower = output.toLowerCase();
  if (lower.includes('older than') || lower.includes('claude update')) {
    return 'claude_outdated';
  }
  if (
    lower.includes('permission denied') ||
    lower.includes('connection refused') ||
    lower.includes('could not resolve hostname') ||
    lower.includes('name or service not known') ||
    lower.includes('no route to host') ||
    lower.includes('operation timed out') ||
    lower.includes('connection timed out') ||
    lower.includes('host key verification failed') ||
    lower.includes('connection closed') ||
    lower.includes('connection reset') ||
    lower.includes('kex_exchange_identification') ||
    lower.includes('ssh: connect to host') ||
    lower.includes('network is unreachable') ||
    /ssh:\s+\S/.test(lower)
  ) {
    return 'ssh_failed';
  }
  if (
    lower.includes('could not run claude') ||
    lower.includes('claude: command not found') ||
    lower.includes('claude: not found') ||
    lower.includes('command not found')
  ) {
    return 'claude_missing';
  }
  return 'unknown';
}

function killChildTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // fall back to direct child kill
    }
  }
  try {
    child.kill(signal);
  } catch {
    // already exited
  }
}

export async function runCcRemoteDoctor(input: RunDoctorInput): Promise<DoctorResult> {
  const now = input.now ?? (() => Date.now());
  const started = now();
  const timeoutMs = input.timeoutMs ?? CC_REMOTE_DOCTOR_TIMEOUT_MS;
  const spawnFn: SpawnDoctorFn =
    input.spawnFn ??
    ((command, args, opts) => spawn(command, [...args], opts));

  const args = ['--host', input.host, 'doctor'] as const;
  const env = buildDoctorEnv(input.baseEnv ?? process.env, input.sshCommandAction, input.sshCommand);
  const sshCommandKeepNote =
    input.sshCommandAction === 'keep' && Boolean(input.existingHasSshCommand) && !env.CC_REMOTE_SSH;
  const commandSummary = [
    quoteForDisplay(input.command),
    '--host',
    input.host,
    'doctor',
    ...(input.sshCommandAction === 'set' ? ['(CC_REMOTE_SSH set)'] : []),
  ].join(' ');
  const authLoginHint = `${quoteForDisplay(input.command)} --host ${input.host} --cli auth login`;

  return await new Promise<DoctorResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let spawnErrorCode: string | undefined;
    let killGraceTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null, fallbackError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killGraceTimer) clearTimeout(killGraceTimer);

      const combined = [stdout.trim(), stderr.trim(), fallbackError?.trim() ?? '']
        .filter(Boolean)
        .join('\n');
      const ok = !timedOut && !spawnErrorCode && exitCode === 0;
      const category: DoctorCategory = ok
        ? 'ok'
        : classifyFailure(combined, timedOut, spawnErrorCode);

      resolve({
        ok,
        category,
        exitCode,
        timedOut,
        commandSummary,
        output: redactOutput(combined || (ok ? 'ok' : '')),
        authLoginHint,
        durationMs: Math.max(0, now() - started),
        ...(sshCommandKeepNote ? { sshCommandKeepNote: true } : {}),
      });
    };

    let child: ChildProcess;
    try {
      child = spawnFn(input.command, args, {
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      spawnErrorCode = (err as NodeJS.ErrnoException)?.code ?? 'ENOENT';
      finish(null, err instanceof Error ? err.message : String(err));
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child, 'SIGTERM');
      killGraceTimer = setTimeout(() => {
        killChildTree(child, 'SIGKILL');
        finish(null, `自检超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`);
      }, KILL_GRACE_MS);
      killGraceTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = appendBounded(stderr, chunk);
    });
    child.once('error', (err: NodeJS.ErrnoException) => {
      spawnErrorCode = err.code ?? 'ENOENT';
      finish(null, err.message);
    });
    child.once('close', (code) => {
      finish(code, timedOut ? `自检超时（超过 ${Math.round(timeoutMs / 1000)} 秒）` : undefined);
    });
  });
}
