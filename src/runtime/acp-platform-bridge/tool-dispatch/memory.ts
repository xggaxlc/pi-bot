import type { BotConfig } from '../../../domain/types.js';
import { createMemoryPlugin } from '../../../plugins/memory.js';
import type { PluginServices } from '../../services.js';
import { buildBridgeToolApi, executePluginTool } from '../plugin-adapter.js';
import type { BridgeToolResult } from '../types.js';

function servicesWithBotWhoIs(services: PluginServices, bot: BotConfig): PluginServices {
  if (typeof services.whoIs === 'function') return services;
  return {
    ...services,
    whoIs: async () => ({
      bot,
      thread: { botId: bot.id, kind: 'dm', taskId: '' },
    }),
  } as PluginServices;
}

export async function runMemoryTool(
  services: PluginServices,
  bot: BotConfig,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const normalized: Record<string, unknown> = {
    ...args,
    action: typeof args.action === 'string' && args.action ? args.action : 'view',
  };
  return await executePluginTool({
    plugin: createMemoryPlugin(servicesWithBotWhoIs(services, bot)),
    toolName: 'memory',
    args: normalized,
    api: buildBridgeToolApi({
      conversationId,
      thread: { botId: bot.id, kind: 'dm', taskId: '' },
    }),
    validate: false,
  });
}

export async function runMemoryFilesTool(
  services: PluginServices,
  bot: BotConfig,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const normalized: Record<string, unknown> = {
    ...args,
    command: typeof args.command === 'string' && args.command ? args.command : 'view',
    ...(typeof args.insertLine === 'number' ? { insertLine: String(args.insertLine) } : {}),
  };
  return await executePluginTool({
    plugin: createMemoryPlugin(servicesWithBotWhoIs(services, bot)),
    toolName: 'memory_files',
    args: normalized,
    api: buildBridgeToolApi({
      conversationId,
      thread: { botId: bot.id, kind: 'dm', taskId: '' },
    }),
    validate: false,
  });
}

export async function runMemorySearchTool(
  services: PluginServices,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const normalized: Record<string, unknown> = {
    ...args,
    ...(typeof args.limit === 'number' ? { limit: String(args.limit) } : {}),
    ...(typeof args.since === 'number' ? { since: String(args.since) } : {}),
  };
  return await executePluginTool({
    plugin: createMemoryPlugin(services),
    toolName: 'memory_search',
    args: normalized,
    api: buildBridgeToolApi({ conversationId }),
    validate: false,
  });
}
