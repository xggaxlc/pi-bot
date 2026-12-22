import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import type { BotConfig } from '../../../domain/types.js';
import { createSkillsPlugin } from '../../../plugins/skills.js';
import type { PluginServices } from '../../services.js';
import { SWARM_SKILL_PROMOTE_REFUSAL } from '../../session-kind.js';
import { awaitBridgeToolApproval, toBridgeToolResult, type BridgeApprovalDeps } from '../bridge-approval.js';
import type { AcpBridgeSessionContext, BridgeToolResult } from '../types.js';

export const SKILL_BRIDGE_TOOL_NAMES = new Set([
  'skill_list',
  'skill_read',
  'skill_save',
  'skill_promote',
]);

export function isSkillBridgeTool(toolName: string): boolean {
  return SKILL_BRIDGE_TOOL_NAMES.has(toolName);
}

function threadKindForSession(sessionKind: AcpBridgeSessionContext['sessionKind']): 'dm' | 'task' {
  return sessionKind === 'dm' ? 'dm' : 'task';
}

export async function runSkillBridgeTool(
  deps: BridgeApprovalDeps,
  context: AcpBridgeSessionContext,
  bot: BotConfig,
  toolName: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const services = deps.getServices();
  if (!services) {
    return { text: 'Error: 平台服务尚未就绪', isError: true };
  }

  let approvalSource: '审批后执行' | '策略放行' = '策略放行';
  let verdictCapability: string | undefined;
  let verdictReason = '';
  if (toolName === 'skill_promote') {
    if (context.sessionKind === 'swarm' || context.sessionKind === 'swarm_coordinator') {
      return { text: SWARM_SKILL_PROMOTE_REFUSAL, isError: true };
    }
    const approval = await awaitBridgeToolApproval({
      deps,
      services,
      context,
      toolName,
      args,
      label: '共享技能操作',
    });
    if (approval.ok === false) return approval.result;
    approvalSource = approval.approvalSource;
    verdictCapability = approval.verdict.capability;
    verdictReason = approval.verdict.reason;
    const isTurnAborted = () =>
      Boolean(deps.isTurnAborted?.(context.conversationId) || deps.getTurnAbort?.(context.conversationId)?.aborted);
    if (isTurnAborted()) {
      return { text: '本轮已中止，共享技能操作未执行。', isError: true };
    }
  }

  const plugin = createSkillsPlugin(services);
  const tool = (plugin.tools ?? []).find((entry) => entry.name === toolName);
  if (!tool) {
    return { text: `Error: 未知技能工具 ${toolName}`, isError: true };
  }

  let taskId = '';
  try {
    if (typeof services.whoIs === 'function') {
      const who = await services.whoIs(context.conversationId);
      taskId = who?.thread?.taskId ?? '';
    }
  } catch {
    // fallback to empty taskId
  }

  const api = {
    conversationId: conversationIdOf(context.conversationId),
    snapshot: async () => ({
      botId: bot.id,
      kind: threadKindForSession(context.sessionKind),
      taskId,
    }),
  };

  const result = await tool.execute(args as never, api as never, BACKGROUND_CONTEXT as never);
  if (toolName === 'skill_promote' && verdictCapability && verdictCapability !== 'none') {
    services.db?.audit?.({
      botId: bot.id,
      conversationId: context.conversationId,
      tool: toolName,
      capability: verdictCapability,
      decision: 'allow',
      detail: `${approvalSource}：${verdictReason}`,
    });
  }
  return toBridgeToolResult(result.output, result.isError);
}
