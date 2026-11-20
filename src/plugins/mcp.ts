import { defineExtension } from '@earendil-works/pi-durable';
import type { Extension } from '@earendil-works/pi-durable';
import {
  initMcp,
  mcpTools,
  type CreateMcpPluginOptions,
} from '../runtime/mcp-manager.js';

export {
  OAUTH_REQUIRED_MESSAGE,
  formatMcpErrorMessage,
  loadMcpConfig,
  resolveMcpConfigPath,
  sanitizeMcpToolName,
  saveMcpConfig,
  toMcpOAuthSettings,
  type McpConfigFile,
  type McpHttpServerConfig,
  type McpOAuthConfig,
  type McpOAuthStatus,
  type McpServerConfig,
  type McpServerStatus,
  type McpStdioServerConfig,
  type McpToolDetails,
} from '../domain/mcp-config.js';

export {
  DEFAULT_MCP_INIT_TIMEOUT_MS,
  McpClientManager,
  closeAllMcpClients,
  codemodeMcpNamespaces,
  globalMcpManager,
  initMcp,
  listMcpServersStatus,
  mcpToolToDurableTool,
  mcpTools,
  reconnectMcpServersReferencingVar,
  registerMcpOAuthCleanupHooks,
  removeMcpServer,
  removeToolsForServer,
  setMcpServerEnabled,
  syncCodemodeMcpNamespaces,
  testMcpServer,
  upsertMcpServer,
  withMcpServerLock,
  type CreateMcpPluginOptions,
} from '../runtime/mcp-manager.js';

/**
 * Synchronously creates the MCP Extension referencing the dynamic tools array.
 */
export function createMcpPlugin(): Extension {
  return defineExtension({
    name: 'mcp',
    tools: mcpTools,
  });
}

/**
 * Creates the MCP Extension asynchronously by connecting to configured servers in mcp.json
 * and dynamically registering all exposed tools.
 */
export async function createMcpPluginAsync(options?: CreateMcpPluginOptions): Promise<Extension> {
  const tools = await initMcp(options);
  return defineExtension({
    name: 'mcp',
    tools: [...tools],
  });
}
