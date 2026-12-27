import type { KernelAcpRunAgentCommandInput } from 'pi-bot/kernel';
import {
  CC_REMOTE_AGENT_ID,
  CC_REMOTE_AUTH_STATUS_TIMEOUT_MS,
  CC_REMOTE_DOCTOR_TIMEOUT_MS,
  CC_REMOTE_PLUGIN_ID,
} from '../shared/constants.js';
import type { AuthStatus, DoctorCategory, DoctorResult, SshCommandAction } from '../shared/types.js';
import { redactOutput } from './sanitize.js';

export type RunAgentCommandFn = (
  input: KernelAcpRunAgentCommandInput,
) => Promise<import('pi-bot/kernel').KernelAcpRunAgentCommandResult>;

export interface RunDoctorInput {
  command: string;
  host: string;
  sshCommandAction: SshCommandAction;
  sshCommand?: string;
  timeoutMs?: number;
  authStatusTimeoutMs?: number;
  /** Host-controlled executor (`ctx.acp.runAgentCommand`); merges saved agent env + overrides and redacts values. */
  runCommand: RunAgentCommandFn;
  now?: () => number;
}

const MAX_AUTH_JSON_PARSE_CALLS = 64;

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

function extractAuthStatusFromText(text: string): AuthStatus | null {
  if (!text || !text.includes('"loggedIn"')) return null;

  const braceStack: number[] = [];
  const matches: Array<{ start: number; end: number; value: boolean }> = [];
  let inString = false;
  let escaped = false;
  let parseCalls = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      } else if (ch === '\n' || ch === '\r') {
        // RFC 8259 forbids unescaped newlines inside JSON strings; recover from stray quotes in banners.
        inString = false;
        escaped = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      braceStack.push(i);
      continue;
    }
    if (ch === '}' && braceStack.length > 0) {
      const start = braceStack.pop()!;
      if (parseCalls >= MAX_AUTH_JSON_PARSE_CALLS) continue;
      const slice = text.slice(start, i + 1);
      if (!slice.includes('"loggedIn"')) continue;
      parseCalls += 1;
      try {
        const parsed: unknown = JSON.parse(slice);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          // Only top-level JSON objects count; drop any nested candidates contained in this valid object.
          for (let j = matches.length - 1; j >= 0; j -= 1) {
            if (matches[j]!.start >= start && matches[j]!.end <= i) {
              matches.splice(j, 1);
            }
          }
          const loggedIn = (parsed as { loggedIn?: unknown }).loggedIn;
          if (typeof loggedIn === 'boolean') {
            matches.push({ start, end: i, value: loggedIn });
          }
        }
      } catch {
        // Ignore non-JSON brace fragments mixed around the JSON payload.
      }
    }
  }

  if (matches.length === 0) return null;
  const first = matches[0]!.value;
  if (matches.some((m) => m.value !== first)) return 'unknown';
  return first ? 'logged_in' : 'logged_out';
}

/**
 * Extracts only the tri-state login status from `cc-remote --cli auth status` output.
 * Relies solely on the boolean `loggedIn` field of a top-level JSON object and allows
 * surrounding banner/warning text. Raw output may include account identifiers and must
 * never be returned, logged, or embedded into errors.
 */
export function parseAuthStatusOutput(stdout: string, stderr = ''): AuthStatus {
  return extractAuthStatusFromText(stdout) ?? extractAuthStatusFromText(stderr) ?? 'unknown';
}

async function checkRemoteAuthStatus(input: {
  command: string;
  host: string;
  envPatch?: { set?: Record<string, string>; unset?: string[] };
  timeoutMs: number;
  runCommand: RunAgentCommandFn;
}): Promise<AuthStatus> {
  try {
    const authRes = await input.runCommand({
      pluginId: CC_REMOTE_PLUGIN_ID,
      agentId: CC_REMOTE_AGENT_ID,
      command: input.command,
      args: ['--host', input.host, '--cli', 'auth', 'status'],
      ...(input.envPatch ? { env: input.envPatch } : {}),
      timeoutMs: input.timeoutMs,
    });
    if (authRes.timedOut || authRes.spawnError || authRes.signal) {
      return 'unknown';
    }
    return parseAuthStatusOutput(authRes.stdout, authRes.stderr);
  } catch {
    // Never propagate or log raw auth-status output or runner errors.
    return 'unknown';
  }
}

/**
 * Runs `cc-remote --host <host> doctor` through the host's controlled agent-command primitive.
 * If doctor passes, runs a read-only `--cli auth status` probe with the exact same command, host,
 * and env overlay under a shorter independent timeout, exposing only the tri-state `authStatus`.
 */
export async function runCcRemoteDoctor(input: RunDoctorInput): Promise<DoctorResult> {
  const now = input.now ?? (() => Date.now());
  const started = now();
  const timeoutMs = input.timeoutMs ?? CC_REMOTE_DOCTOR_TIMEOUT_MS;
  const authStatusTimeoutMs = input.authStatusTimeoutMs ?? CC_REMOTE_AUTH_STATUS_TIMEOUT_MS;

  const args = ['--host', input.host, 'doctor'];
  const envPatch =
    input.sshCommandAction === 'set' && input.sshCommand !== undefined
      ? { set: { CC_REMOTE_SSH: input.sshCommand } }
      : input.sshCommandAction === 'clear'
        ? { unset: ['CC_REMOTE_SSH'] }
        : undefined;

  const res = await input.runCommand({
    pluginId: CC_REMOTE_PLUGIN_ID,
    agentId: CC_REMOTE_AGENT_ID,
    command: input.command,
    args,
    ...(envPatch ? { env: envPatch } : {}),
    timeoutMs,
  });

  const timeoutNote = res.timedOut
    ? `自检超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`
    : '';
  const combined = [res.stdout.trim(), res.stderr.trim(), timeoutNote, res.spawnError?.message?.trim() ?? '']
    .filter(Boolean)
    .join('\n');
  const ok = !res.timedOut && !res.spawnError && res.exitCode === 0;
  const category: DoctorCategory = ok
    ? 'ok'
    : classifyFailure(combined, res.timedOut, res.spawnError?.code);

  const authStatus = ok
    ? await checkRemoteAuthStatus({
        command: input.command,
        host: input.host,
        ...(envPatch ? { envPatch } : {}),
        timeoutMs: authStatusTimeoutMs,
        runCommand: input.runCommand,
      })
    : undefined;

  const commandSummary = [
    quoteForDisplay(input.command),
    '--host',
    input.host,
    'doctor',
    ...(input.sshCommandAction === 'set' ? ['(CC_REMOTE_SSH set)'] : []),
  ].join(' ');
  const authLoginHint = `${quoteForDisplay(input.command)} --host ${input.host} --cli auth login`;

  return {
    ok,
    category,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    commandSummary,
    output: redactOutput(combined || (ok ? 'ok' : '')),
    authLoginHint,
    durationMs: Math.max(0, now() - started),
    ...(authStatus !== undefined ? { authStatus } : {}),
  };
}
