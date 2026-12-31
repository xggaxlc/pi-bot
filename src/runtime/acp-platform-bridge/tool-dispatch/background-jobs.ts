import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import {
  buildRedactionNeedles,
  collectAllSecretValuesForRedaction,
  redactWithNeedles,
  resolveBotSecretsForExecution,
} from '../../../domain/secrets.js';
import type { BotConfig } from '../../../domain/types.js';
import { createBackgroundJobsPlugin } from '../../../plugins/background-jobs.js';
import { formatBackgroundStartWakeHint, resolveBackgroundSessionPolicy } from '../../../plugins/background-session.js';
import type { PluginServices } from '../../services.js';
import { awaitBridgeToolApproval, toBridgeToolResult, type BridgeApprovalDeps } from '../bridge-approval.js';
import { ACP_BG_JOB_MAX_WAIT_SEC } from '../tool-definitions/background-jobs.js';
import type { AcpBridgeSessionContext, BridgeToolResult } from '../types.js';
import { resolveAcpWorkspaceRoot } from './messaging.js';

export const BACKGROUND_JOB_BRIDGE_TOOL_NAMES = new Set([
  'bg_job_start',
  'bg_job_list',
  'bg_job_logs',
  'bg_job_stop',
]);

export function isBackgroundJobBridgeTool(toolName: string): boolean {
  return BACKGROUND_JOB_BRIDGE_TOOL_NAMES.has(toolName);
}

function syntheticTaskIdForSession(sessionKind: AcpBridgeSessionContext['sessionKind']): string {
  switch (sessionKind) {
    case 'dm':
      return '';
    case 'routine':
      return 'sched:acp';
    case 'subagent':
      return 'sa-acp';
    case 'swarm':
      return 'sw:acp:member';
    case 'swarm_coordinator':
      return 'swc:acp';
    case 'assignment':
      return 'acp-task';
  }
}

function formatTimeoutMessage(timeoutSec: number): string {
  return `命令执行超时（${timeoutSec} 秒），已终止进程组。`;
}

export async function runBackgroundJobBridgeTool(
  deps: BridgeApprovalDeps,
  services: PluginServices,
  context: AcpBridgeSessionContext,
  bot: BotConfig,
  toolName: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  if (toolName === 'bg_job_start') {
    return await runBgJobStartTool(deps, services, context, bot, args);
  }
  const plugin = createBackgroundJobsPlugin(services);
  const tool = (plugin.tools ?? []).find((entry) => entry.name === toolName);
  if (!tool) {
    return { text: `Error: 未知后台命令工具 ${toolName}`, isError: true };
  }
  const api = {
    conversationId: conversationIdOf(context.conversationId),
  };
  const result = await tool.execute(args as never, api as never, BACKGROUND_CONTEXT as never);
  return toBridgeToolResult(result.output, result.isError);
}

async function runBgJobStartTool(
  deps: BridgeApprovalDeps,
  services: PluginServices,
  context: AcpBridgeSessionContext,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  if (!services.startBackgroundJob) {
    return { text: '当前运行环境未启用后台命令服务。', isError: true };
  }
  const command = typeof args.command === 'string' ? args.command : '';
  if (!command.trim()) {
    return { text: 'Error: command 必填', isError: true };
  }
  if (
    args.timeout !== undefined &&
    (typeof args.timeout !== 'number' || !Number.isFinite(args.timeout) || args.timeout <= 0)
  ) {
    return { text: `Error: timeout 需要是正的秒数，收到 ${String(args.timeout)}`, isError: true };
  }
  let waitSec: number | undefined;
  let waitCapped = false;
  if (args.waitSec !== undefined) {
    if (typeof args.waitSec !== 'number' || !Number.isFinite(args.waitSec) || args.waitSec <= 0) {
      return { text: `Error: waitSec 需要是正的秒数，收到 ${String(args.waitSec)}`, isError: true };
    }
    if (args.waitSec > ACP_BG_JOB_MAX_WAIT_SEC) {
      waitSec = ACP_BG_JOB_MAX_WAIT_SEC;
      waitCapped = true;
    } else {
      waitSec = args.waitSec;
    }
  }
  if (args.cwd !== undefined && typeof args.cwd !== 'string') {
    return { text: 'Error: cwd 需要是字符串路径', isError: true };
  }
  if (args.label !== undefined && typeof args.label !== 'string') {
    return { text: 'Error: label 需要是字符串', isError: true };
  }
  if (args.daemon !== undefined && typeof args.daemon !== 'boolean') {
    return { text: 'Error: daemon 需要是布尔值', isError: true };
  }

  const daemon = args.daemon === true;
  const api = {
    conversationId: conversationIdOf(context.conversationId),
    snapshot: async () => {
      if (typeof services.whoIs === 'function') {
        const who = await services.whoIs(context.conversationId);
        if (who?.thread) return who.thread;
      }
      return {
        botId: context.botId,
        kind: context.sessionKind === 'dm' ? ('dm' as const) : ('task' as const),
        taskId: syntheticTaskIdForSession(context.sessionKind),
      };
    },
  };
  const policy = await resolveBackgroundSessionPolicy(api as never, BACKGROUND_CONTEXT, daemon, 'bg_job_start');
  if (policy.ok === false) {
    return { text: policy.message, isError: true };
  }

  // Pass raw MCP args verbatim so the one-shot ticket fingerprint from permission-gate matches.
  const approval = await awaitBridgeToolApproval({
    deps,
    services,
    context,
    toolName: 'bg_job_start',
    args,
    label: '后台命令',
  });
  if (approval.ok === false) return approval.result;

  const isTurnAborted = () =>
    Boolean(deps.isTurnAborted?.(context.conversationId) || deps.getTurnAbort?.(context.conversationId)?.aborted);
  if (isTurnAborted()) {
    return { text: '本轮已中止，后台命令未启动。', isError: true };
  }

  const workspaceRoot = await resolveAcpWorkspaceRoot(services, bot, context.conversationId, deps.options.acpConfigPath);
  const rawCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '';
  const cwd = rawCwd ? (path.isAbsolute(rawCwd) ? rawCwd : path.resolve(workspaceRoot, rawCwd)) : workspaceRoot;

  const bgRes = await services.startBackgroundJob({
    botId: bot.id,
    conversationId: context.conversationId,
    command,
    ...(typeof args.label === 'string' ? { label: args.label } : {}),
    cwd,
    envId: 'local',
    daemon,
    notifyOnExit: policy.notifyOnExit,
    ...(typeof args.timeout === 'number' ? { timeoutSec: args.timeout } : {}),
    ...(waitSec !== undefined ? { waitSec } : {}),
    callerSignal: deps.getTurnAbort?.(context.conversationId),
  });
  if (bgRes.ok === false) {
    return { text: bgRes.message, isError: true };
  }
  if (bgRes.mode === 'aborted') {
    return { text: '本轮已中止，后台命令未继续等待。', isError: true };
  }

  const botSecrets = resolveBotSecretsForExecution(bot.id);
  const needles = buildRedactionNeedles([...collectAllSecretValuesForRedaction(), ...botSecrets.values]);
  const safeCommandSummary = bgRes.job
    ? bgRes.job.command.slice(0, 120)
    : redactWithNeedles(command, needles).slice(0, 120);
  services.db?.audit?.({
    botId: bot.id,
    conversationId: context.conversationId,
    tool: 'bg_job_start',
    capability: approval.verdict.capability === 'none' ? 'shell' : approval.verdict.capability,
    decision: 'allow',
    detail: `${approval.approvalSource}：[bg_job_start] ${safeCommandSummary}`,
  });

  if (bgRes.mode === 'completed_sync') {
    const { job, output, truncated } = bgRes;
    const parts: string[] = [];
    if (output) parts.push(output);
    if (truncated) parts.push(`[输出已截断至最后 16KB；完整输出见日志文件：${job.logPath}]`);
    if (job.status === 'timeout') {
      parts.push(formatTimeoutMessage(job.timeoutSec));
    } else if (job.exitCode !== null && job.exitCode !== 0) {
      parts.push(`Command exited with code ${job.exitCode}`);
    } else if (job.status !== 'completed' && job.error) {
      parts.push(job.error);
    }
    return {
      text: parts.join('\n\n') || (job.status === 'completed' ? '' : job.error || 'Command failed'),
      ...(job.status !== 'completed' ? { isError: true } : {}),
    };
  }

  const { job } = bgRes;
  const tailBlock = job.tailPreview.trim() ? `\n\n当前输出尾部：\n${job.tailPreview.trim()}` : '';
  const wakeHint = formatBackgroundStartWakeHint(job);
  const capHint = waitCapped
    ? `同步等待已封顶 ${ACP_BG_JOB_MAX_WAIT_SEC} 秒（避免触发外部 MCP 超时），命令仍在后台继续运行。`
    : '';
  const lines = [
    `已转入后台执行 \`${job.id}\`（${job.label} · 本机）。`,
    `日志文件：${job.logPath}`,
    `${capHint}${wakeHint}如需查看状态、实时日志或提前终止，请调用 bg_job_list / bg_job_logs / bg_job_stop。${tailBlock}`,
  ];
  return { text: lines.join('\n') };
}
