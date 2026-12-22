import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import { createFollowUpPlugin } from '../../../plugins/followup.js';
import type { PluginServices } from '../../services.js';
import { toBridgeToolResult } from '../bridge-approval.js';
import type { AcpBridgeSessionContext, BridgeToolResult } from '../types.js';

export const FOLLOWUP_BRIDGE_TOOL_NAMES = new Set([
  'followup_set',
  'followup_cancel',
  'followup_list',
]);

export function isFollowUpBridgeTool(toolName: string): boolean {
  return FOLLOWUP_BRIDGE_TOOL_NAMES.has(toolName);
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

export async function runFollowUpBridgeTool(
  services: PluginServices,
  context: AcpBridgeSessionContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const plugin = createFollowUpPlugin(services);
  const tool = (plugin.tools ?? []).find((entry) => entry.name === toolName);
  if (!tool) {
    return { text: `Error: 未知跟进提醒工具 ${toolName}`, isError: true };
  }

  let taskId = syntheticTaskIdForSession(context.sessionKind);
  let threadKind: 'dm' | 'task' = context.sessionKind === 'dm' ? 'dm' : 'task';
  try {
    if (typeof services.whoIs === 'function') {
      const who = await services.whoIs(context.conversationId);
      const thread = who?.thread as { kind?: 'dm' | 'task' | 'group'; taskId?: string } | undefined;
      if (thread) {
        if (thread.kind === 'dm' || thread.kind === 'task') {
          threadKind = thread.kind;
        }
        if (thread.taskId) {
          taskId = thread.taskId;
        }
      }
    }
  } catch {
    // fallback to synthetic values derived from sessionKind
  }

  const api = {
    conversationId: conversationIdOf(context.conversationId),
    snapshot: async () => ({
      botId: context.botId,
      kind: threadKind,
      taskId,
    }),
  };

  const result = await tool.execute(args as never, api as never, BACKGROUND_CONTEXT as never);
  return toBridgeToolResult(result.output, result.isError);
}
