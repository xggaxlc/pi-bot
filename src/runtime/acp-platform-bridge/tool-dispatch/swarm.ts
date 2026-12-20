import type { PluginServices } from '../../services.js';
import {
  runSwarmManagementTool,
  runSwarmMemberManagementTool,
  runSwarmPostTool,
  runSwarmReadTool,
  runSwarmStatusTool,
  type SwarmToolActor,
} from '../../swarm/tool-actions.js';
import type { AcpBridgeSessionContext, BridgeToolResult } from '../types.js';

const SWARM_DISABLED_TEXT = 'Swarm服务未启用。';

/** 管理工具仅主对话与协调者工作会话可用（`allowedToolsForKind` 之外的第二道闸）。 */
export const SWARM_MANAGEMENT_DM_ONLY_REFUSAL = 'swarm 管理工具只能在主对话或协调者工作会话中使用。';
/** 消息板工具只在主对话、协调者工作会话与 Swarm 成员会话开放。 */
export const SWARM_BOARD_TOOL_REFUSAL =
  'Swarm 共享消息板工具（swarm_post / swarm_read / swarm_status）只能在主对话、协调者工作会话或 Swarm 成员会话里使用。';

function actorOf(context: AcpBridgeSessionContext): SwarmToolActor {
  return {
    botId: context.botId,
    conversationId: context.conversationId,
    ...(context.sessionKind === 'swarm_coordinator' ? { fromCoordinatorSession: true } : {}),
  };
}

export async function runSwarmManagementBridgeTool(
  services: PluginServices,
  context: AcpBridgeSessionContext,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const swarms = services.swarms;
  if (!swarms) return { text: SWARM_DISABLED_TEXT, isError: true };
  // 纵深防御：主对话与协调者工作会话拥有管理权（工作会话由 fromCoordinatorSession 拒绝 create），Swarm 成员仅限受控子树操作，其它会话一律拒绝。
  if (context.sessionKind === 'dm' || context.sessionKind === 'swarm_coordinator') {
    return await runSwarmManagementTool(swarms, actorOf(context), args);
  }
  if (context.sessionKind === 'swarm') {
    return await runSwarmMemberManagementTool(swarms, actorOf(context), args);
  }
  return { text: SWARM_MANAGEMENT_DM_ONLY_REFUSAL, isError: true };
}

function boardActorOrRefusal(
  services: PluginServices,
  context: AcpBridgeSessionContext,
): { swarms: NonNullable<PluginServices['swarms']>; actor: SwarmToolActor } | BridgeToolResult {
  const swarms = services.swarms;
  if (!swarms) return { text: SWARM_DISABLED_TEXT, isError: true };
  if (
    context.sessionKind !== 'dm' &&
    context.sessionKind !== 'swarm' &&
    context.sessionKind !== 'swarm_coordinator'
  ) {
    return { text: SWARM_BOARD_TOOL_REFUSAL, isError: true };
  }
  return { swarms, actor: actorOf(context) };
}

export async function runSwarmPostBridgeTool(
  services: PluginServices,
  context: AcpBridgeSessionContext,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const resolved = boardActorOrRefusal(services, context);
  if ('text' in resolved) return resolved;
  return await runSwarmPostTool(resolved.swarms, resolved.actor, args);
}

export async function runSwarmReadBridgeTool(
  services: PluginServices,
  context: AcpBridgeSessionContext,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const resolved = boardActorOrRefusal(services, context);
  if ('text' in resolved) return resolved;
  return await runSwarmReadTool(resolved.swarms, resolved.actor, args);
}

export async function runSwarmStatusBridgeTool(
  services: PluginServices,
  context: AcpBridgeSessionContext,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const resolved = boardActorOrRefusal(services, context);
  if ('text' in resolved) return resolved;
  return await runSwarmStatusTool(resolved.swarms, resolved.actor, args);
}
