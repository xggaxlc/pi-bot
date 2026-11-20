import { defineTool } from '@earendil-works/pi-durable';
import type { ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable';
import type { CodemodeNamespace } from '@earendil-works/pi-durable/codemode';
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  toLlmContent,
} from '@earendil-works/pi-mcp';
import type { Tool as McpTool } from '@earendil-works/pi-mcp';
import {
  McpOAuthAuthorizationRequiredError,
  createMcpAuthProvider,
  type McpAuthProvider,
  type OAuthChallenge,
} from '@earendil-works/pi-mcp/oauth';
import type {
  McpConfigFile,
  McpHttpServerConfig,
  McpOAuthStatus,
  McpServerConfig,
  McpServerStatus,
  McpStdioServerConfig,
} from '../contracts/mcp.js';
import {
  formatMcpErrorMessage,
  loadMcpConfig,
  sanitizeMcpToolName,
  saveMcpConfig,
  toMcpOAuthSettings,
} from '../domain/mcp-config.js';
import {
  clearMcpOAuthState,
  getMcpOAuthStore,
  isValidMcpServerId,
  readMcpOAuthStatusSync,
} from '../domain/mcp-oauth-store.js';
import {
  extractMcpReferencedVars,
  maskMcpConfigForDisplay,
  resolveMcpServerConfig,
  resolveMcpUrlOnly,
  restoreMaskedMcpSecrets,
} from '../domain/mcp-secrets.js';
import { createLogger } from '../log.js';
import { wrapLlmBlocks } from '../plugins/external-content.js';

const log = createLogger('mcp');

function hasStaticAuthorizationHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
}

const removeCleanupHooks = new Set<(serverName: string) => void>();
const closeAllCleanupHooks = new Set<() => void>();

export function registerMcpOAuthCleanupHooks(hooks: {
  onRemoveServer?: (serverName: string) => void;
  onCloseAll?: () => void;
}): () => void {
  if (hooks.onRemoveServer) removeCleanupHooks.add(hooks.onRemoveServer);
  if (hooks.onCloseAll) closeAllCleanupHooks.add(hooks.onCloseAll);
  return () => {
    if (hooks.onRemoveServer) removeCleanupHooks.delete(hooks.onRemoveServer);
    if (hooks.onCloseAll) closeAllCleanupHooks.delete(hooks.onCloseAll);
  };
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
        if (error instanceof McpOAuthAuthorizationRequiredError) {
          manager?.markNeedsSignIn(serverName, true);
        }
        const message = formatMcpErrorMessage(error, manager?.getServerResolvedSecrets(serverName));
        log.warn(`MCP tool execution error for ${name}:`, message);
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
  private readonly authProviders = new Map<string, McpAuthProvider>();
  private readonly lastChallenges = new Map<string, OAuthChallenge>();
  private readonly needsSignInServers = new Set<string>();
  private readonly serverResolvedSecrets = new Map<string, string[]>();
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

  getServerResolvedSecrets(serverName: string): string[] {
    return this.serverResolvedSecrets.get(serverName) ?? [];
  }

  getLastChallenge(serverName: string): OAuthChallenge | undefined {
    return this.lastChallenges.get(serverName);
  }

  clearChallenge(serverName: string): void {
    this.lastChallenges.delete(serverName);
  }

  needsSignIn(serverName: string): boolean {
    return this.needsSignInServers.has(serverName);
  }

  markNeedsSignIn(serverName: string, needs: boolean): void {
    if (needs) this.needsSignInServers.add(serverName);
    else this.needsSignInServers.delete(serverName);
  }

  setServerInfo(
    serverName: string,
    info: { tools: Array<{ name: string; description?: string }>; error?: string },
  ): void {
    this.serverInfo.set(serverName, info);
  }

  async disconnectServer(serverName: string): Promise<void> {
    const provider = this.authProviders.get(serverName);
    this.authProviders.delete(serverName);
    const pending = this.pendingClients.get(serverName);
    if (pending) this.pendingClients.delete(serverName);
    const client = this.clients.get(serverName);
    if (client) this.clients.delete(serverName);
    this.serverInfo.delete(serverName);
    this.serverResolvedSecrets.delete(serverName);

    await Promise.allSettled([
      provider ? provider.settled() : Promise.resolve(),
      pending
        ? pending.close().catch((err) => {
            log.warn(`Error closing pending client for "${serverName}":`, err);
          })
        : Promise.resolve(),
      client
        ? client.close().catch((err) => {
            log.warn(`Error disconnecting client for "${serverName}":`, err);
          })
        : Promise.resolve(),
    ]);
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

    let resolved: McpServerConfig;
    let usedSecretValues: string[] = [];
    try {
      const result = resolveMcpServerConfig(serverName, config);
      resolved = result.config;
      usedSecretValues = result.usedSecretValues;
      this.serverResolvedSecrets.set(serverName, usedSecretValues);
    } catch (err) {
      const message = formatMcpErrorMessage(err);
      this.serverInfo.set(serverName, { tools: [], error: message });
      throw new Error(message);
    }

    let transport;
    let authProvider: McpAuthProvider | undefined;
    if ('command' in resolved && typeof resolved.command === 'string' && resolved.command.trim()) {
      this.lastChallenges.delete(serverName);
      transport = new StdioTransport({
        command: resolved.command,
        args: resolved.args,
        env: resolved.env,
        cwd: resolved.cwd,
      });
    } else if ('url' in resolved && typeof resolved.url === 'string' && resolved.url.trim()) {
      const httpRaw = config as McpHttpServerConfig;
      const validOAuthId = isValidMcpServerId(serverName);
      if (resolved.oauth !== undefined && !validOAuthId) {
        const err = new Error('启用 OAuth 的 MCP 服务 ID 只允许英文字母、数字、下划线与连字符（最多 64 位）');
        this.serverInfo.set(serverName, { tools: [], error: err.message });
        throw err;
      }

      const shouldAttachOAuth =
        validOAuthId &&
        (resolved.oauth !== undefined ||
          !hasStaticAuthorizationHeader(resolved.headers) ||
          readMcpOAuthStatusSync(serverName, resolved.url).authorized);

      if (shouldAttachOAuth) {
        const store = getMcpOAuthStore(serverName);
        authProvider = createMcpAuthProvider({
          serverUrl: resolved.url,
          store,
          clientName: 'pi-bot',
          redirectUrl: resolved.oauth?.callbackUrl,
          settings: () => {
            const latest = resolveMcpServerConfig(serverName, httpRaw).config as McpHttpServerConfig;
            return toMcpOAuthSettings(latest.oauth);
          },
          onChallenge: (challenge) => {
            this.lastChallenges.set(serverName, challenge);
          },
        });
        this.authProviders.set(serverName, authProvider);
      }

      transport = new StreamableHttpTransport({
        url: resolved.url,
        headers: resolved.headers,
        authProvider,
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
      this.needsSignInServers.delete(serverName);
      this.lastChallenges.delete(serverName);
      return client;
    } catch (err) {
      await client.close().catch(() => {});
      if (authProvider) {
        await authProvider.settled().catch(() => {});
        if (this.authProviders.get(serverName) === authProvider) {
          this.authProviders.delete(serverName);
        }
      }
      if (err instanceof McpOAuthAuthorizationRequiredError) {
        this.needsSignInServers.add(serverName);
      }
      const message = formatMcpErrorMessage(err, usedSecretValues);
      this.serverInfo.set(serverName, { tools: [], error: message });
      if (err instanceof McpOAuthAuthorizationRequiredError) {
        throw err;
      }
      throw new Error(message);
    } finally {
      if (this.pendingClients.get(serverName) === client) {
        this.pendingClients.delete(serverName);
      }
    }
  }

  async closeAll(): Promise<void> {
    const providers = Array.from(this.authProviders.values());
    const entries = Array.from(this.clients.entries());
    const pendingEntries = Array.from(this.pendingClients.entries());
    this.authProviders.clear();
    this.clients.clear();
    this.pendingClients.clear();
    this.serverInfo.clear();
    this.serverResolvedSecrets.clear();
    this.lastChallenges.clear();
    this.needsSignInServers.clear();
    await Promise.allSettled([
      ...providers.map((provider) => provider.settled()),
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
  for (const hook of closeAllCleanupHooks) {
    try {
      hook();
    } catch {
      // ignore
    }
  }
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

export function syncCodemodeMcpNamespaces(): void {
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

function resolveUrlSafely(name: string, serverConfig: McpHttpServerConfig): string | undefined {
  return resolveMcpUrlOnly(name, serverConfig.url);
}

function buildOAuthStatusForServer(
  name: string,
  sse: McpHttpServerConfig | undefined,
): McpOAuthStatus | undefined {
  if (!sse) return undefined;
  const resolvedUrl = resolveUrlSafely(name, sse);
  const stored = readMcpOAuthStatusSync(name, resolvedUrl);
  const needsSignIn = globalMcpManager.needsSignIn(name);
  const hasChallenge = Boolean(globalMcpManager.getLastChallenge(name));
  const enabled = Boolean(sse.oauth || stored.authorized || needsSignIn || hasChallenge);
  return {
    enabled,
    authorized: stored.authorized,
    ...(stored.expiresAt !== undefined ? { expiresAt: stored.expiresAt } : {}),
    ...(stored.hasRefreshToken ? { hasRefreshToken: true } : {}),
    ...(stored.scope ? { scope: stored.scope } : {}),
    ...(needsSignIn ? { needsSignIn: true } : {}),
  };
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
    const enabled = serverConfig.enabled !== false;
    const client = enabled ? globalMcpManager.getClient(name) : undefined;
    const connected = Boolean(enabled && client && client.connectionState === 'connected');
    const maskedConfig = maskMcpConfigForDisplay(serverConfig);
    const type: 'stdio' | 'sse' = 'command' in maskedConfig ? 'stdio' : 'sse';

    const stdio = type === 'stdio' ? (maskedConfig as McpStdioServerConfig) : undefined;
    const sse = type === 'sse' ? (maskedConfig as McpHttpServerConfig) : undefined;
    const rawSse = 'command' in serverConfig ? undefined : (serverConfig as McpHttpServerConfig);

    result.push({
      name,
      type,
      enabled,
      command: stdio?.command,
      args: stdio?.args,
      env: stdio?.env,
      ...(stdio?.cwd ? { cwd: stdio.cwd } : {}),
      url: sse?.url,
      headers: sse?.headers,
      ...(sse?.oauth ? { oauth: sse.oauth } : {}),
      ...(rawSse ? { oauthStatus: buildOAuthStatusForServer(name, rawSse) } : {}),
      connected,
      error: enabled ? globalMcpManager.getServerError(name) : undefined,
      tools: enabled ? globalMcpManager.getServerTools(name) : [],
    });
  }

  return result;
}

async function connectAndMountServer(
  name: string,
  serverConfig: McpServerConfig,
): Promise<{ ok: true } | { ok: false; error: string }> {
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
    return { ok: true };
  } catch (error) {
    syncCodemodeMcpNamespaces();
    const message = formatMcpErrorMessage(error, globalMcpManager.getServerResolvedSecrets(name));
    globalMcpManager.setServerInfo(name, { tools: [], error: message });
    return { ok: false, error: message };
  }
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
  const existingConfig = config.mcpServers[name];
  const effectiveConfig = restoreMaskedMcpSecrets(serverConfig, existingConfig);
  if (effectiveConfig.enabled === undefined && existingConfig?.enabled === false) {
    effectiveConfig.enabled = false;
  } else if (effectiveConfig.enabled === true) {
    delete effectiveConfig.enabled;
  }
  config.mcpServers[name] = effectiveConfig;
  saveMcpConfig(config, customPath);

  globalMcpManager.clearChallenge(name);
  globalMcpManager.markNeedsSignIn(name, false);
  if (effectiveConfig.enabled === false) {
    await globalMcpManager.disconnectServer(name);
    removeToolsForServer(name);
    syncCodemodeMcpNamespaces();
    log.info(`MCP server "${name}" upserted (disabled)`);
  } else {
    const outcome = await connectAndMountServer(name, effectiveConfig);
    if (outcome.ok) {
      log.info(`MCP server "${name}" upserted and connected`);
    } else {
      log.warn(`MCP server "${name}" upserted but connection failed: ${outcome.error}`);
    }
  }

  const all = listMcpServersStatus(customPath);
  const found = all.find((s) => s.name === name);
  if (found) return found;

  const type: 'stdio' | 'sse' = 'command' in serverConfig ? 'stdio' : 'sse';
  return {
    name,
    type,
    enabled: effectiveConfig.enabled !== false,
    connected: false,
    tools: [],
  };
}

/**
 * Enables or disables an existing MCP server in mcp.json without deleting its configuration or OAuth state.
 */
export async function setMcpServerEnabled(
  name: string,
  enabled: boolean,
  customPath?: string,
): Promise<McpServerStatus | undefined> {
  const config = loadMcpConfig(customPath);
  const existing = config.mcpServers?.[name];
  if (!existing || typeof existing !== 'object') {
    return undefined;
  }

  const nextConfig: McpServerConfig = { ...existing };
  if (enabled) {
    delete nextConfig.enabled;
  } else {
    nextConfig.enabled = false;
  }
  config.mcpServers![name] = nextConfig;
  saveMcpConfig(config, customPath);

  globalMcpManager.clearChallenge(name);
  globalMcpManager.markNeedsSignIn(name, false);
  if (!enabled) {
    await globalMcpManager.disconnectServer(name);
    removeToolsForServer(name);
    syncCodemodeMcpNamespaces();
    log.info(`MCP server "${name}" disabled`);
  } else {
    const outcome = await connectAndMountServer(name, nextConfig);
    if (outcome.ok) {
      log.info(`MCP server "${name}" enabled and connected`);
    } else {
      log.warn(`MCP server "${name}" enabled but connection failed: ${outcome.error}`);
    }
  }

  const all = listMcpServersStatus(customPath);
  return all.find((s) => s.name === name);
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

  for (const hook of removeCleanupHooks) {
    try {
      hook(name);
    } catch {
      // ignore
    }
  }
  await globalMcpManager.disconnectServer(name);
  globalMcpManager.markNeedsSignIn(name, false);
  globalMcpManager.clearChallenge(name);
  clearMcpOAuthState(name);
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
      enabled: false,
      connected: false,
      tools: [],
      error: `MCP server "${name}" 未在配置中找到`,
    };
    return { ok: false, status: notFoundStatus, error: `MCP server "${name}" 未在配置中找到` };
  }
  if (serverConfig.enabled === false) {
    const all = listMcpServersStatus(customPath);
    const status = all.find((s) => s.name === name)!;
    return { ok: false, status, error: `MCP 服务 "${name}" 已禁用，请先启用后再测试连接` };
  }

  const outcome = await connectAndMountServer(name, serverConfig);
  const all = listMcpServersStatus(customPath);
  const status = all.find((s) => s.name === name)!;
  if (outcome.ok) {
    return { ok: true, status };
  }
  return { ok: false, status, error: outcome.error };
}

/**
 * Reconnects any configured MCP servers referencing `${varName}` after a secret variable is added/rotated.
 */
export async function reconnectMcpServersReferencingVar(
  varName: string,
  customPath?: string,
): Promise<void> {
  const config = loadMcpConfig(customPath);
  const servers = config.mcpServers ?? {};
  for (const [name, serverConfig] of Object.entries(servers)) {
    if (!serverConfig || typeof serverConfig !== 'object' || serverConfig.enabled === false) continue;
    if (!extractMcpReferencedVars(serverConfig).includes(varName)) continue;
    await connectAndMountServer(name, serverConfig).catch(() => {});
  }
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
    (entry): entry is [string, McpServerConfig] =>
      Boolean(entry[1] && typeof entry[1] === 'object' && entry[1].enabled !== false),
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
      const extraSecrets =
        typeof (manager as { getServerResolvedSecrets?: (s: string) => string[] }).getServerResolvedSecrets === 'function'
          ? manager.getServerResolvedSecrets(serverName)
          : undefined;
      const message = formatMcpErrorMessage(error, extraSecrets);
      manager.setServerInfo(serverName, { tools: [], error: message });
      log.warn(`Failed to initialize MCP server "${serverName}": ${message}`);
    }
  }

  if (manager === globalMcpManager) {
    syncCodemodeMcpNamespaces();
  }
  return mcpTools;
}
