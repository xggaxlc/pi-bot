import fs from 'node:fs';
import path from 'node:path';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { Extension, ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable';
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  toLlmContent,
} from '@earendil-works/pi-mcp';
import type { Tool as McpTool } from '@earendil-works/pi-mcp';
import { PATHS } from '../config.js';
import { createLogger } from '../log.js';

const log = createLogger('mcp');

export interface McpStdioServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpHttpServerConfig {
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface McpConfigFile {
  mcpServers?: Record<string, McpServerConfig>;
  [key: string]: unknown;
}

/** Resolves path to mcp.json, respecting PI_MCP_CONFIG_PATH override. */
export function resolveMcpConfigPath(): string {
  if (process.env.PI_MCP_CONFIG_PATH) {
    return path.resolve(process.env.PI_MCP_CONFIG_PATH);
  }
  return PATHS.mcp;
}

/**
 * Reads and parses mcp.json.
 * If the file does not exist or is empty/corrupt, safely returns an empty config.
 */
export function loadMcpConfig(customPath?: string): McpConfigFile {
  const filePath = customPath || resolveMcpConfigPath();
  if (!fs.existsSync(filePath)) {
    return { mcpServers: {} };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return { mcpServers: {} };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { mcpServers: {} };
    }
    return parsed as McpConfigFile;
  } catch (error) {
    log.warn(`reading mcp.json from ${filePath} failed:`, error);
    return { mcpServers: {} };
  }
}

/** Atomically writes mcp.json using a temp file with secure 0o600 permissions. */
export function saveMcpConfig(config: McpConfigFile, customPath?: string): void {
  const filePath = customPath || resolveMcpConfigPath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const content = JSON.stringify(config, null, 2) + '\n';
  const tmpPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw error;
  }
}

/** Sanitizes server and tool names to produce valid tool identifiers: mcp_${serverName}_${toolName}. */
export function sanitizeMcpToolName(serverName: string, toolName: string): string {
  const cleanServer = serverName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const cleanTool = toolName.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `mcp_${cleanServer}_${cleanTool}`;
}

export interface McpToolDetails {
  server: string;
  tool: string;
  isError: boolean;
  error?: string;
}

/**
 * Bridges an MCP Tool into a pi-durable ToolRegistration.
 */
export function mcpToolToDurableTool(
  serverName: string,
  tool: McpTool,
  client: McpClient,
): ToolRegistration {
  const name = sanitizeMcpToolName(serverName, tool.name);
  const description = tool.description || `MCP tool "${tool.name}" from server "${serverName}"`;
  const parameters =
    tool.inputSchema && typeof tool.inputSchema === 'object'
      ? (tool.inputSchema as object)
      : { type: 'object', properties: {} };

  return defineTool({
    name,
    description,
    parameters,
    execute: async (rawArgs): Promise<ToolExecutionResult> => {
      try {
        const args =
          rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {};
        const result = await client.callTool(tool.name, args);
        const output = toLlmContent(result);
        const isError = Boolean(result.isError);
        return {
          output: output.length > 0 ? output : [{ type: 'text', text: '(empty result)' }],
          isError,
          details: {
            server: serverName,
            tool: tool.name,
            isError,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.warn(`MCP tool execution error for ${name}:`, error);
        return {
          output: [{ type: 'text', text: `MCP tool error: ${message}` }],
          isError: true,
          details: {
            server: serverName,
            tool: tool.name,
            isError: true,
            error: message,
          },
        };
      }
    },
  }) as ToolRegistration;
}

/**
 * Manages active MCP client connections across server configurations.
 */
export class McpClientManager {
  private readonly clients = new Map<string, McpClient>();

  register(serverName: string, client: McpClient): void {
    this.clients.set(serverName, client);
  }

  getClient(serverName: string): McpClient | undefined {
    return this.clients.get(serverName);
  }

  listClients(): Array<{ name: string; client: McpClient }> {
    return Array.from(this.clients.entries()).map(([name, client]) => ({ name, client }));
  }

  async connectServer(serverName: string, config: McpServerConfig): Promise<McpClient> {
    const existing = this.clients.get(serverName);
    if (existing && existing.connectionState === 'connected') {
      return existing;
    }

    let transport;
    if ('command' in config && typeof config.command === 'string' && config.command.trim()) {
      transport = new StdioTransport({
        command: config.command,
        args: config.args,
        env: config.env,
        cwd: config.cwd,
      });
    } else if ('url' in config && typeof config.url === 'string' && config.url.trim()) {
      transport = new StreamableHttpTransport({
        url: config.url,
        headers: config.headers,
      });
    } else {
      throw new Error(`MCP server "${serverName}" configuration must include "command" or "url"`);
    }

    const client = new McpClient({
      name: `pi-bot-${serverName.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      version: '1.0.0',
    });

    await client.connect(transport);
    this.clients.set(serverName, client);
    return client;
  }

  async closeAll(): Promise<void> {
    const entries = Array.from(this.clients.entries());
    this.clients.clear();
    await Promise.allSettled(
      entries.map(async ([name, client]) => {
        try {
          await client.close();
        } catch (error) {
          log.warn(`Error closing MCP client for "${name}":`, error);
        }
      }),
    );
  }
}

/** Global singleton client manager */
export const globalMcpManager = new McpClientManager();

/** Helper to close all active global MCP clients */
export async function closeAllMcpClients(): Promise<void> {
  await globalMcpManager.closeAll();
}

// Ensure connections are closed when the node process exits
let hasRegisteredExitHook = false;
function ensureExitHook(): void {
  if (hasRegisteredExitHook) return;
  hasRegisteredExitHook = true;

  const handleExit = () => {
    globalMcpManager.closeAll().catch(() => {});
  };

  process.once('beforeExit', handleExit);
}

ensureExitHook();

export interface CreateMcpPluginOptions {
  config?: McpConfigFile;
  configPath?: string;
  manager?: McpClientManager;
}

/** Shared dynamic tools array for the MCP extension */
export const mcpTools: ToolRegistration[] = [];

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
 * Initializes MCP by connecting to configured servers in mcp.json
 * and populating the shared tools array.
 */
export async function initMcp(options?: CreateMcpPluginOptions): Promise<ToolRegistration[]> {
  mcpTools.length = 0;
  const manager = options?.manager ?? globalMcpManager;
  const config = options?.config ?? loadMcpConfig(options?.configPath);
  const servers = config.mcpServers ?? {};

  for (const [serverName, serverConfig] of Object.entries(servers)) {
    if (!serverConfig || typeof serverConfig !== 'object') continue;
    try {
      const client = await manager.connectServer(serverName, serverConfig);
      const serverTools = await client.listTools();
      for (const tool of serverTools) {
        mcpTools.push(mcpToolToDurableTool(serverName, tool, client));
      }
      log.info(`MCP server "${serverName}" connected with ${serverTools.length} tool(s)`);
    } catch (error) {
      log.warn(`Failed to initialize MCP server "${serverName}":`, error);
    }
  }

  return mcpTools;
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
