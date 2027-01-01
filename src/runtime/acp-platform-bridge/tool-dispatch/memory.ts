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
    action: args.action === '' || args.action === undefined ? 'view' : args.action,
    scope: args.scope === '' || args.scope === undefined ? 'bot' : args.scope,
    ...(typeof args.limit === 'string' && args.limit.trim() !== '' && Number.isFinite(Number(args.limit))
      ? { limit: Number(args.limit) }
      : {}),
  };
  return await executePluginTool({
    plugin: createMemoryPlugin(servicesWithBotWhoIs(services, bot)),
    toolName: 'memory',
    args: normalized,
    api: buildBridgeToolApi({
      conversationId,
      thread: { botId: bot.id, kind: 'dm', taskId: '' },
    }),
    validate: true,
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
    command: args.command === '' || args.command === undefined ? 'view' : args.command,
    scope: args.scope === '' || args.scope === undefined ? 'bot' : args.scope,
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
    validate: true,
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
    validate: true,
  });
}
