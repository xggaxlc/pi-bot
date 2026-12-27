import type { KernelAcpRunAgentCommandInput } from 'pi-bot/kernel';
import {
  CC_REMOTE_AGENT_ID,
  CC_REMOTE_DOCTOR_TIMEOUT_MS,
  CC_REMOTE_PLUGIN_ID,
} from '../shared/constants.js';
import type { DoctorCategory, DoctorResult, SshCommandAction } from '../shared/types.js';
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
  /** Host-controlled executor (`ctx.acp.runAgentCommand`); merges saved agent env + overrides and redacts values. */
  runCommand: RunAgentCommandFn;
  now?: () => number;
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

/**
 * Runs `cc-remote --host <host> doctor` through the host's controlled agent-command primitive.
 * The host replays the saved engine's env plus this draft's set/clear overlay and redacts env values
 * from captured output, so `keep` checks the exact env the saved engine will run with.
 */
export async function runCcRemoteDoctor(input: RunDoctorInput): Promise<DoctorResult> {
  const now = input.now ?? (() => Date.now());
  const started = now();
  const timeoutMs = input.timeoutMs ?? CC_REMOTE_DOCTOR_TIMEOUT_MS;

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
  };
}
