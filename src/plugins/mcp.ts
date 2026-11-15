import fs from 'node:fs';
import path from 'node:path';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { Extension, ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable';
import type { CodemodeNamespace } from '@earendil-works/pi-durable/codemode';
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  toLlmContent,
} from '@earendil-works/pi-mcp';
import type { Tool as McpTool } from '@earendil-works/pi-mcp';
import { PATHS } from '../config.js';
import { createLogger } from '../log.js';
import { wrapLlmBlocks } from './external-content.js';
import type {
  McpConfigFile,
  McpHttpServerConfig,
  McpServerConfig,
  McpServerStatus,
  McpStdioServerConfig,
  McpToolDetails,
} from '../contracts/mcp.js';

export type {
  McpConfigFile,
  McpHttpServerConfig,
  McpServerConfig,
  McpServerStatus,
  McpStdioServerConfig,
  McpToolDetails,
};

const log = createLogger('mcp');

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

/**
 * Bridges an MCP Tool into a pi-durable ToolRegistration.
 */
export function mcpToolToDurableTool(
  serverName: string,
  tool: McpTool,
  client: McpClient,
  manager?: McpClientManager,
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
    // 延迟载入（P-d / D174）：上游 `tool_search` 的描述里写的就是「MCP tool discovery, always use tool_search」。
    // MCP 工具数量随服务器变，全常驻会把当轮请求体推到不可控；而且服务器断开时名字又变，前缀缓存也白攒。
    deferred: true,
    execute: async (rawArgs): Promise<ToolExecutionResult> => {
      try {
        const args =
          rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {};
        const activeClient = manager?.getClient(serverName) ?? client;
        const result = await activeClient.callTool(tool.name, args);
        const output = toLlmContent(result);
        const isError = Boolean(result.isError);
        // MCP 服务器的返回是第三方字节（G-4）：文本块各自包裹，非文本块（图片等）保留但补一条声明。
        const wrapped = wrapLlmBlocks(output, { source: 'mcp', attrs: { server: serverName, tool: tool.name } });
        return {
          output: wrapped.length > 0 ? wrapped : [{ type: 'text', text: '(empty result)' }],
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
  private readonly pendingClients = new Map<string, McpClient>();
  private readonly serverInfo = new Map<
    string,
    { tools: Array<{ name: string; description?: string }>; error?: string }
  >();

  register(serverName: string, client: McpClient): void {
    this.clients.set(serverName, client);
  }

  getClient(serverName: string): McpClient | undefined {
    return this.clients.get(serverName);
  }

  listClients(): Array<{ name: string; client: McpClient }> {
    return Array.from(this.clients.entries()).map(([name, client]) => ({ name, client }));
  }

  getServerTools(serverName: string): Array<{ name: string; description?: string }> {
    return this.serverInfo.get(serverName)?.tools ?? [];
  }

  getServerError(serverName: string): string | undefined {
    return this.serverInfo.get(serverName)?.error;
  }

  setServerInfo(
    serverName: string,
    info: { tools: Array<{ name: string; description?: string }>; error?: string },
  ): void {
    this.serverInfo.set(serverName, info);
  }

  async disconnectServer(serverName: string): Promise<void> {
    const pending = this.pendingClients.get(serverName);
    if (pending) {
      this.pendingClients.delete(serverName);
      try {
        await pending.close();
      } catch (err) {
        log.warn(`Error closing pending client for "${serverName}":`, err);
      }
    }
    const client = this.clients.get(serverName);
    if (client) {
      try {
        await client.close();
      } catch (err) {
        log.warn(`Error disconnecting client for "${serverName}":`, err);
      }
      this.clients.delete(serverName);
    }
    this.serverInfo.delete(serverName);
  }

  async connectServer(serverName: string, config: McpServerConfig): Promise<McpClient> {
    const existing = this.clients.get(serverName);
    if (existing && existing.connectionState === 'connected') {
      return existing;
    }

    if (existing) {
      try {
        await existing.close();
      } catch {
        // ignore
      }
      this.clients.delete(serverName);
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
      const err = new Error(`MCP server "${serverName}" configuration must include "command" or "url"`);
      this.serverInfo.set(serverName, { tools: [], error: err.message });
      throw err;
    }

    const client = new McpClient({
      name: `pi-bot-${serverName.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      version: '1.0.0',
    });

    this.pendingClients.set(serverName, client);
    try {
      await client.connect(transport);
      if (this.pendingClients.get(serverName) !== client) {
        await client.close().catch(() => {});
        throw new Error(`MCP server "${serverName}" connection aborted`);
      }
      this.clients.set(serverName, client);
      return client;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.serverInfo.set(serverName, { tools: [], error: message });
      throw err;
    } finally {
      if (this.pendingClients.get(serverName) === client) {
        this.pendingClients.delete(serverName);
      }
    }
  }

  async closeAll(): Promise<void> {
    const entries = Array.from(this.clients.entries());
    const pendingEntries = Array.from(this.pendingClients.entries());
    this.clients.clear();
    this.pendingClients.clear();
    this.serverInfo.clear();
    await Promise.allSettled([
      ...entries.map(async ([name, client]) => {
        try {
          await client.close();
        } catch (error) {
          log.warn(`Error closing MCP client for "${name}":`, error);
        }
      }),
      ...pendingEntries.map(async ([name, client]) => {
        try {
          await client.close();
        } catch (error) {
          log.warn(`Error closing pending MCP client for "${name}":`, error);
        }
      }),
    ]);
  }
}

/** Global singleton client manager */
export const globalMcpManager = new McpClientManager();

/** Helper to close all active global MCP clients */
export async function closeAllMcpClients(): Promise<void> {
  await globalMcpManager.closeAll();
  syncCodemodeMcpNamespaces();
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

export const DEFAULT_MCP_INIT_TIMEOUT_MS = 15_000;

export interface CreateMcpPluginOptions {
  config?: McpConfigFile;
  configPath?: string;
  manager?: McpClientManager;
  timeoutMs?: number;
}

/** Shared dynamic tools array for the MCP extension */
export const mcpTools: ToolRegistration[] = [];

/** Shared dynamic MCP namespaces for codemode tool discovery (`describeNamespace` / `codemode` section). */
export const codemodeMcpNamespaces: CodemodeNamespace[] = [];

function syncCodemodeMcpNamespaces(): void {
  codemodeMcpNamespaces.length = 0;
  const seen = new Set<string>();
  for (const { name } of globalMcpManager.listClients()) {
    if (seen.has(name)) continue;
    seen.add(name);
    codemodeMcpNamespaces.push({
      name,
      prefix: sanitizeMcpToolName(name, ''),
      description: `MCP server "${name}"`,
    });
  }
}

/** Removes all registered tools for a given server from mcpTools */
export function removeToolsForServer(serverName: string): void {
  const prefix = sanitizeMcpToolName(serverName, '');
  for (let i = mcpTools.length - 1; i >= 0; i--) {
    if (mcpTools[i].name.startsWith(prefix)) {
      mcpTools.splice(i, 1);
    }
  }
}

/**
 * Lists the connection and tool status of all configured MCP servers.
 */
export function listMcpServersStatus(customPath?: string): McpServerStatus[] {
  const config = loadMcpConfig(customPath);
  const servers = config.mcpServers ?? {};
  const result: McpServerStatus[] = [];

  for (const [name, serverConfig] of Object.entries(servers)) {
    if (!serverConfig || typeof serverConfig !== 'object') continue;
    const client = globalMcpManager.getClient(name);
    const connected = Boolean(client && client.connectionState === 'connected');
    const type: 'stdio' | 'sse' = 'command' in serverConfig ? 'stdio' : 'sse';

    const stdio = type === 'stdio' ? (serverConfig as McpStdioServerConfig) : undefined;
    const sse = type === 'sse' ? (serverConfig as McpHttpServerConfig) : undefined;

    result.push({
      name,
      type,
      command: stdio?.command,
      args: stdio?.args,
      env: stdio?.env,
      url: sse?.url,
      headers: sse?.headers,
      connected,
      error: globalMcpManager.getServerError(name),
      tools: globalMcpManager.getServerTools(name),
    });
  }

  return result;
}

/**
 * Atomically adds or updates an MCP server configuration in mcp.json,
 * establishes connection, and mounts its tools into mcpTools.
 */
export async function upsertMcpServer(
  name: string,
  serverConfig: McpServerConfig,
  customPath?: string,
): Promise<McpServerStatus> {
  const config = loadMcpConfig(customPath);
  if (!config.mcpServers || typeof config.mcpServers !== 'object') {
    config.mcpServers = {};
  }
  config.mcpServers[name] = serverConfig;
  saveMcpConfig(config, customPath);

  // Disconnect existing client and drop existing tools
  await globalMcpManager.disconnectServer(name);
  removeToolsForServer(name);

  // Connect and discover tools
  try {
    const client = await globalMcpManager.connectServer(name, serverConfig);
    const serverTools = await client.listTools();
    globalMcpManager.setServerInfo(name, {
      tools: serverTools.map((t) => ({ name: t.name, description: t.description })),
      error: undefined,
    });
    for (const tool of serverTools) {
      mcpTools.push(mcpToolToDurableTool(name, tool, client, globalMcpManager));
    }
    log.info(`MCP server "${name}" upserted and connected with ${serverTools.length} tool(s)`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`MCP server "${name}" upserted but connection failed:`, error);
    globalMcpManager.setServerInfo(name, { tools: [], error: message });
  }
  syncCodemodeMcpNamespaces();

  const all = listMcpServersStatus(customPath);
  const found = all.find((s) => s.name === name);
  if (found) return found;

  const type: 'stdio' | 'sse' = 'command' in serverConfig ? 'stdio' : 'sse';
  return {
    name,
    type,
    connected: false,
    tools: [],
  };
}

/**
 * Removes an MCP server from mcp.json, disconnects its client and unmounts its tools.
 */
export async function removeMcpServer(name: string, customPath?: string): Promise<boolean> {
  const config = loadMcpConfig(customPath);
  if (!config.mcpServers || !config.mcpServers[name]) {
    return false;
  }
  delete config.mcpServers[name];
  saveMcpConfig(config, customPath);

  await globalMcpManager.disconnectServer(name);
  removeToolsForServer(name);
  syncCodemodeMcpNamespaces();
  log.info(`MCP server "${name}" removed`);
  return true;
}

/**
 * Re-tests and refreshes the connection to an MCP server.
 */
export async function testMcpServer(
  name: string,
  customPath?: string,
): Promise<{ ok: boolean; status: McpServerStatus; error?: string }> {
  const config = loadMcpConfig(customPath);
  const serverConfig = config.mcpServers?.[name];
  if (!serverConfig) {
    const notFoundStatus: McpServerStatus = {
      name,
      type: 'stdio',
      connected: false,
      tools: [],
      error: `MCP server "${name}" 未在配置中找到`,
    };
    return { ok: false, status: notFoundStatus, error: `MCP server "${name}" 未在配置中找到` };
  }

  await globalMcpManager.disconnectServer(name);
  removeToolsForServer(name);

  try {
    const client = await globalMcpManager.connectServer(name, serverConfig);
    const serverTools = await client.listTools();
    globalMcpManager.setServerInfo(name, {
      tools: serverTools.map((t) => ({ name: t.name, description: t.description })),
      error: undefined,
    });
    for (const tool of serverTools) {
      mcpTools.push(mcpToolToDurableTool(name, tool, client, globalMcpManager));
    }
    syncCodemodeMcpNamespaces();
    const all = listMcpServersStatus(customPath);
    const status = all.find((s) => s.name === name)!;
    return { ok: true, status };
  } catch (error) {
    syncCodemodeMcpNamespaces();
    const message = error instanceof Error ? error.message : String(error);
    globalMcpManager.setServerInfo(name, { tools: [], error: message });
    const all = listMcpServersStatus(customPath);
    const status = all.find((s) => s.name === name)!;
    return { ok: false, status, error: message };
  }
}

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
 * Initializes MCP by connecting to configured servers in mcp.json in parallel with a per-server
 * timeout, and populating the shared tools array in config order.
 */
export async function initMcp(options?: CreateMcpPluginOptions): Promise<ToolRegistration[]> {
  mcpTools.length = 0;
  const manager = options?.manager ?? globalMcpManager;
  const config = options?.config ?? loadMcpConfig(options?.configPath);
  const servers = config.mcpServers ?? {};
  const timeoutMs = Math.max(1, options?.timeoutMs ?? DEFAULT_MCP_INIT_TIMEOUT_MS);

  const entries = Object.entries(servers).filter(
    (entry): entry is [string, McpServerConfig] => Boolean(entry[1] && typeof entry[1] === 'object'),
  );

  const settled = await Promise.allSettled(
    entries.map(async ([serverName, serverConfig]) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const work = (async () => {
        const client = await manager.connectServer(serverName, serverConfig);
        const serverTools = await client.listTools();
        return { client, serverTools };
      })();
      // Prevent unhandled rejection if connectServer/listTools fails after timeout already won.
      work.catch(() => {});
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`MCP server "${serverName}" initialization timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      });
      try {
        return await Promise.race([work, timeout]);
      } catch (error) {
        if (timedOut) {
          await manager.disconnectServer(serverName).catch(() => {});
        }
        throw error;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }),
  );

  for (let i = 0; i < entries.length; i += 1) {
    const [serverName] = entries[i]!;
    const outcome = settled[i]!;
    if (outcome.status === 'fulfilled') {
      const { client, serverTools } = outcome.value;
      manager.setServerInfo(serverName, {
        tools: serverTools.map((t) => ({ name: t.name, description: t.description })),
        error: undefined,
      });
      for (const tool of serverTools) {
        mcpTools.push(mcpToolToDurableTool(serverName, tool, client, manager));
      }
      log.info(`MCP server "${serverName}" connected with ${serverTools.length} tool(s)`);
    } else {
      const error = outcome.reason;
      const message = error instanceof Error ? error.message : String(error);
      manager.setServerInfo(serverName, { tools: [], error: message });
      log.warn(`Failed to initialize MCP server "${serverName}":`, error);
    }
  }

  if (manager === globalMcpManager) {
    syncCodemodeMcpNamespaces();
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
