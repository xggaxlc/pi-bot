import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { loadAcpConfig } from '../../domain/acp-config.js';
import type {
  KernelAcpRunAgentCommandInput,
  KernelAcpRunAgentCommandResult,
} from '../../kernel/services/acp-registry.js';
import { applyBundledAcpEnvDefaults } from './bundled-command.js';
import { buildAcpChildEnv } from './process-pool.js';
import { resolveWorkingDir } from './usage-cli.js';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_CAPTURE_CHARS = 64 * 1024;
const KILL_GRACE_MS = 2_000;
/** Skip literal redaction for very short values so versions/ports/flags are not mangled. */
const MIN_LITERAL_REDACT_CHARS = 4;
const REDACTED = '[已脱敏]';

type SpawnCommandFn = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: false;
    windowsHide: true;
    detached: boolean;
    stdio: ['ignore', 'pipe', 'pipe'];
  },
) => ChildProcess;

export interface RunAcpAgentCommandDeps {
  spawnFn?: SpawnCommandFn;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/**
 * Fingerprint of an ACP agent's full stored config (including env values) without returning any
 * config/env values. Changes to args, fields, env values, or create/delete all change the digest.
 */
export function getAcpAgentConfigRevision(id: string): string | undefined {
  if (typeof id !== 'string' || !id.trim()) return undefined;
  const config = loadAcpConfig().acpAgents?.[id.trim()];
  if (!config || typeof config !== 'object') return undefined;
  return crypto.createHash('sha256').update(stableStringify(config)).digest('hex');
}

/**
 * Replaces exact occurrences of saved/provided env values (and their trimmed forms) in captured
 * output. Values shorter than 4 chars are ignored so a value like "1" never replaces every "1".
 */
export function redactAgentEnvValues(text: string, values: Iterable<string>): string {
  const candidates = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    if (raw.length >= MIN_LITERAL_REDACT_CHARS) candidates.add(raw);
    const trimmed = raw.trim();
    if (trimmed.length >= MIN_LITERAL_REDACT_CHARS) candidates.add(trimmed);
  }
  const sorted = [...candidates].sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of sorted) {
    if (out.includes(value)) {
      out = out.split(value).join(REDACTED);
    }
  }
  return out;
}

function appendBounded(buf: string, chunk: Buffer | string): string {
  if (buf.length >= MAX_CAPTURE_CHARS) return buf;
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  return (buf + text).slice(0, MAX_CAPTURE_CHARS);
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

function assertNoNullByte(value: string, label: string): void {
  if (value.includes('\0')) {
    throw new Error(`${label} must not contain NUL bytes`);
  }
}

/**
 * Host-side controlled command runner with an ACP agent's effective environment.
 *
 * Environment and cwd match the engine's real spawn path (`process-pool.ts`): platform-filtered
 * host env + agent `env` + caller's `set`/`unset` overlay, then `applyBundledAcpEnvDefaults`, and
 * `resolveWorkingDir(config.cwd)`. Env values themselves are never returned; saved env values and
 * `env.set` values are redacted from stdout/stderr/spawn errors before returning to the plugin.
 */
export async function runAcpAgentCommand(
  input: KernelAcpRunAgentCommandInput,
  deps: RunAcpAgentCommandDeps = {},
): Promise<KernelAcpRunAgentCommandResult> {
  const now = () => Date.now();
  const started = now();
  const agentId = typeof input.agentId === 'string' ? input.agentId.trim() : '';
  if (!agentId) throw new Error('agentId must be a non-empty string');
  const command = typeof input.command === 'string' ? input.command.trim() : '';
  if (!command) throw new Error('command must be a non-empty string');
  assertNoNullByte(command, 'command');
  const args = (input.args ?? []).map((arg, index) => {
    if (typeof arg !== 'string') throw new Error(`args[${index}] must be a string`);
    assertNoNullByte(arg, `args[${index}]`);
    return arg;
  });

  const savedConfig = loadAcpConfig().acpAgents?.[agentId];
  const agentEnv: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of Object.entries(savedConfig?.env ?? {})) {
    if (typeof value === 'string') agentEnv[key] = value;
  }
  for (const rawKey of input.env?.unset ?? []) {
    if (typeof rawKey === 'string' && rawKey.trim()) {
      delete agentEnv[rawKey.trim()];
    }
  }
  for (const [rawKey, rawValue] of Object.entries(input.env?.set ?? {})) {
    const key = rawKey.trim();
    if (!key || typeof rawValue !== 'string') continue;
    assertNoNullByte(key, 'env key');
    assertNoNullByte(rawValue, `env[${key}]`);
    agentEnv[key] = rawValue;
  }

  const permissionMode = savedConfig?.permissionMode ?? 'follow_policy';
  const env = applyBundledAcpEnvDefaults(
    { command: savedConfig?.command ?? command, env: agentEnv },
    permissionMode,
    buildAcpChildEnv(agentEnv),
  );

  const redactValues = [
    ...Object.values(savedConfig?.env ?? {}),
    ...Object.values(input.env?.set ?? {}),
  ];
  const timeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(1, Math.floor(input.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
  );

  let cwd: string;
  try {
    cwd = resolveWorkingDir(savedConfig?.cwd);
  } catch (err) {
    const message = redactAgentEnvValues(err instanceof Error ? err.message : String(err), redactValues);
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      spawnError: { message },
      stdout: '',
      stderr: '',
      durationMs: Math.max(0, now() - started),
    };
  }

  const spawnFn: SpawnCommandFn =
    deps.spawnFn ?? ((cmd, cmdArgs, opts) => spawn(cmd, cmdArgs, opts));

  return await new Promise<KernelAcpRunAgentCommandResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let spawnError: { code?: string; message: string } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killGraceTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null, signal: string | null = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killGraceTimer) clearTimeout(killGraceTimer);
      resolve({
        exitCode,
        signal,
        timedOut,
        ...(spawnError ? { spawnError } : {}),
        stdout: redactAgentEnvValues(stdout, redactValues),
        stderr: redactAgentEnvValues(stderr, redactValues),
        durationMs: Math.max(0, now() - started),
      });
    };

    let child: ChildProcess;
    try {
      child = spawnFn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const errno = err as NodeJS.ErrnoException;
      spawnError = {
        ...(errno?.code ? { code: errno.code } : {}),
        message: redactAgentEnvValues(err instanceof Error ? err.message : String(err), redactValues),
      };
      finish(null);
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child, 'SIGTERM');
      killGraceTimer = setTimeout(() => {
        killChildTree(child, 'SIGKILL');
        finish(null);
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
      spawnError = {
        ...(err.code ? { code: err.code } : {}),
        message: redactAgentEnvValues(err.message, redactValues),
      };
      finish(null);
    });
    child.once('close', (code, signal) => {
      finish(code, signal);
    });
  });
}
