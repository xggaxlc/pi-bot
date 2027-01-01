import { createBotCommPlugin } from '../../../plugins/bot-comm.js';
import type { PluginServices } from '../../services.js';
import {
  buildBridgeToolApi,
  executePluginTool,
  syntheticTaskIdForSession,
  threadKindForSession,
} from '../plugin-adapter.js';
import type { AcpBridgeSessionContext, BridgeToolResult } from '../types.js';

function servicesWithCaller(services: PluginServices, botId: string): PluginServices {
  if (typeof services.whoIs === 'function') return services;
  return {
    ...services,
    whoIs: async () => ({
      bot: { id: botId },
      thread: { botId, kind: 'dm', taskId: '' },
    }),
  } as unknown as PluginServices;
}

async function runBotCommTaskTool(
  services: PluginServices,
  botId: string,
  conversationId: string,
  toolName: string,
  args: Record<string, unknown>,
  options: {
    sessionKind?: AcpBridgeSessionContext['sessionKind'];
    validate?: boolean;
    mapDetailsToTaskId?: boolean;
  } = {},
): Promise<BridgeToolResult> {
  const kind = options.sessionKind ? threadKindForSession(options.sessionKind) : 'dm';
  const taskId = options.sessionKind ? syntheticTaskIdForSession(options.sessionKind) : '';
  return await executePluginTool({
    plugin: createBotCommPlugin(servicesWithCaller(services, botId)),
    toolName,
    args,
    api: buildBridgeToolApi({
      conversationId,
      thread: { botId, kind, taskId },
    }),
    validate: options.validate ?? false,
    ...(options.mapDetailsToTaskId
      ? {
          mapResult: (raw, converted) => {
            const details = raw.details as { taskId?: unknown } | undefined;
            return typeof details?.taskId === 'string' && details.taskId && !converted.isError
              ? { ...converted, taskId: details.taskId }
              : converted;
          },
        }
      : {}),
  });
}

export async function runListTasksTool(
  services: PluginServices,
  botId: string,
  args: Record<string, unknown>,
  conversationId = '',
): Promise<BridgeToolResult> {
  // Preserve native explicit refusal for removed `scope` parameter (must run before schema rejection).
  return await runBotCommTaskTool(services, botId, conversationId, 'list_tasks', args, {
    validate: false,
  });
}

export async function runAssignTaskTool(
  services: PluginServices,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  return await runBotCommTaskTool(services, '', conversationId, 'assign_task', args, {
    validate: false,
    mapDetailsToTaskId: true,
  });
}

export async function runMessageTaskTool(
  services: PluginServices,
  fromBotId: string,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  return await runBotCommTaskTool(services, fromBotId, conversationId, 'message_task', args, {
    validate: false,
  });
}

export async function runCancelTaskTool(
  services: PluginServices,
  fromBotId: string,
  args: Record<string, unknown>,
  context?: Pick<AcpBridgeSessionContext, 'conversationId' | 'sessionKind'>,
): Promise<BridgeToolResult> {
  return await runBotCommTaskTool(
    services,
    fromBotId,
    context?.conversationId ?? '',
    'cancel_task',
    args,
    { sessionKind: context?.sessionKind, validate: false },
  );
}

export async function runSpawnSubagentTool(
  services: PluginServices,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  return await runBotCommTaskTool(services, '', conversationId, 'spawn_subagent', args, {
    validate: false,
  });
}

export async function runCancelSubagentTool(
  services: PluginServices,
  fromBotId: string,
  args: Record<string, unknown>,
  context?: Pick<AcpBridgeSessionContext, 'conversationId' | 'sessionKind'>,
): Promise<BridgeToolResult> {
  return await runBotCommTaskTool(
    services,
    fromBotId,
    context?.conversationId ?? '',
    'cancel_subagent',
    args,
    { sessionKind: context?.sessionKind, validate: false },
  );
}
