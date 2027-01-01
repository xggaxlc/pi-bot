import { createFollowUpPlugin } from '../../../plugins/followup.js';
import type { PluginServices } from '../../services.js';
import {
  buildBridgeToolApi,
  executePluginTool,
  syntheticTaskIdForSession,
  threadKindForSession,
} from '../plugin-adapter.js';
import type { AcpBridgeSessionContext, BridgeToolResult } from '../types.js';

export const FOLLOWUP_BRIDGE_TOOL_NAMES = new Set([
  'followup_set',
  'followup_cancel',
  'followup_list',
]);

export function isFollowUpBridgeTool(toolName: string): boolean {
  return FOLLOWUP_BRIDGE_TOOL_NAMES.has(toolName);
}

export async function runFollowUpBridgeTool(
  services: PluginServices,
  context: AcpBridgeSessionContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  let taskId = syntheticTaskIdForSession(context.sessionKind);
  let threadKind: 'dm' | 'task' = threadKindForSession(context.sessionKind);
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

  return await executePluginTool({
    plugin: createFollowUpPlugin(services),
    toolName,
    args,
    api: buildBridgeToolApi({
      conversationId: context.conversationId,
      thread: { botId: context.botId, kind: threadKind, taskId },
    }),
    validate: false,
    missingLabel: '未知跟进提醒工具',
  });
}
