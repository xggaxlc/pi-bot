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
  conversationId: string | undefined,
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
  const callerServices = servicesWithCaller(services, botId);
  // Legacy direct callers may omit conversationId: never pass '' to real services.whoIs, use botId instead.
  const effectiveServices: PluginServices = conversationId
    ? callerServices
    : ({
        ...callerServices,
        whoIs: async () => ({
          bot: (typeof callerServices.store?.getBot === 'function' ? callerServices.store.getBot(botId) : undefined) ?? {
            id: botId,
          },
          thread: { botId, kind: 'dm', taskId: '' },
        }),
      } as unknown as PluginServices);
  return await executePluginTool({
    plugin: createBotCommPlugin(effectiveServices),
    toolName,
    args,
    api: buildBridgeToolApi({
      conversationId: conversationId ?? '',
      thread: { botId, kind, taskId },
    }),
    validate: options.validate ?? true,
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
  conversationId?: string,
): Promise<BridgeToolResult> {
  // Preserve native explicit refusal for removed `scope` parameter (must run before schema rejection,
  // since `scope` is no longer in the schema's allowed properties).
  if (args.scope !== undefined) {
    return {
      text: 'scope 参数已移除：要查别人的任务请用 botId 显式指定 Bot id；省略 botId 只列自己的。',
      isError: true,
    };
  }
  return await runBotCommTaskTool(services, botId, conversationId, 'list_tasks', args, {
    validate: true,
  });
}

export async function runAssignTaskTool(
  services: PluginServices,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  return await runBotCommTaskTool(services, '', conversationId, 'assign_task', args, {
    validate: true,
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
    validate: true,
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
    context?.conversationId,
    'cancel_task',
    args,
    { sessionKind: context?.sessionKind, validate: true },
  );
}

export async function runSpawnSubagentTool(
  services: PluginServices,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  return await runBotCommTaskTool(services, '', conversationId, 'spawn_subagent', args, {
    validate: true,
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
    context?.conversationId,
    'cancel_subagent',
    args,
    { sessionKind: context?.sessionKind, validate: true },
  );
}
