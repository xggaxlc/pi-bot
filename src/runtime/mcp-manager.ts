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
  normalizeMcpCallTimeoutMs,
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
const disableCleanupHooks = new Set<(serverName: string) => void>();
const closeAllCleanupHooks = new Set<() => void>();

/**
 * 注册「服务被移除 / 被禁用 / 全部关闭」时的清理钩子。
 *
 * `mcp-oauth.ts` 反过来 import 本模块（拿 `globalMcpManager` / `listMcpServersStatus`），所以这里不能直接
 * import 它 —— 用钩子把「取消在途 OAuth」这件事交回给 oauth 侧注册。
 *
 * `onDisableServer` 与 `onRemoveServer` 分开：禁用只取消在途授权（配置和令牌都保留，重新启用还能用），
 * 移除才连带清 OAuth 状态。漏掉 `onDisableServer` 的后果是「禁用之后回调仍然回来」，把一个已禁用的服务
 * 标成 `authorized` 并尝试连接。
 */
export function registerMcpOAuthCleanupHooks(hooks: {
  onRemoveServer?: (serverName: string) => void;
  onDisableServer?: (serverName: string) => void;
  onCloseAll?: () => void;
}): () => void {
  if (hooks.onRemoveServer) removeCleanupHooks.add(hooks.onRemoveServer);
  if (hooks.onDisableServer) disableCleanupHooks.add(hooks.onDisableServer);
  if (hooks.onCloseAll) closeAllCleanupHooks.add(hooks.onCloseAll);
  return () => {
    if (hooks.onRemoveServer) removeCleanupHooks.delete(hooks.onRemoveServer);
    if (hooks.onDisableServer) disableCleanupHooks.delete(hooks.onDisableServer);
    if (hooks.onCloseAll) closeAllCleanupHooks.delete(hooks.onCloseAll);
  };
}

function runDisableCleanupHooks(serverName: string): void {
  for (const hook of disableCleanupHooks) {
    try {
      hook(serverName);
    } catch {
      // 清理钩子报错不能挡住禁用本身
    }
  }
}

/**
 * Bridges an MCP Tool into a pi-durable ToolRegistration.
 */
export function mcpToolToDurableTool(
  serverName: string,
  tool: McpTool,
  client: McpClient,
  manager?: McpClientManager,
  config?: Pick<McpServerConfig, 'callTimeoutMs'>,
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
        const timeoutMs = manager
          ? manager.getCallTimeoutMs(serverName)
          : normalizeMcpCallTimeoutMs(config?.callTimeoutMs);
        const result = await activeClient.callTool(
          tool.name,
          args,
          timeoutMs !== undefined ? { timeoutMs } : undefined,
        );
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
  private readonly serverCallTimeouts = new Map<string, number>();
  private readonly serverInfo = new Map<
    string,
    { tools: Array<{ name: string; description?: string }>; error?: string }
  >();

  register(serverName: string, client: McpClient, callTimeoutMs?: number): void {
    this.clients.set(serverName, client);
    if (callTimeoutMs !== undefined) {
      this.serverCallTimeouts.set(serverName, callTimeoutMs);
    }
  }

  getCallTimeoutMs(serverName: string): number | undefined {
    return this.serverCallTimeouts.get(serverName);
  }

  setCallTimeoutMs(serverName: string, timeoutMs: number | undefined): void {
    if (timeoutMs !== undefined) {
      this.serverCallTimeouts.set(serverName, timeoutMs);
    } else {
      this.serverCallTimeouts.delete(serverName);
    }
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
    this.serverCallTimeouts.delete(serverName);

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
    let callTimeoutMs: number | undefined;
    try {
      callTimeoutMs = normalizeMcpCallTimeoutMs(config.callTimeoutMs);
    } catch (err) {
      const message = formatMcpErrorMessage(err);
      this.serverInfo.set(serverName, { tools: [], error: message });
      throw new Error(message);
    }
    this.setCallTimeoutMs(serverName, callTimeoutMs);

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
    this.serverCallTimeouts.clear();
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
    const callTimeoutMs =
      typeof serverConfig.callTimeoutMs === 'number' && Number.isFinite(serverConfig.callTimeoutMs)
        ? serverConfig.callTimeoutMs
        : undefined;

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
      ...(callTimeoutMs !== undefined ? { callTimeoutMs } : {}),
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
      mcpTools.push(mcpToolToDurableTool(name, tool, client, globalMcpManager, serverConfig));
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
 * 按服务名串行化的一切「改配置 + 连/断」操作。
 *
 * 为什么会撞：`setMcpServerEnabled` / `upsertMcpServer` 都是 read-modify-write —— `loadMcpConfig` 读整份
 * mcp.json、改一个键、`saveMcpConfig` 写回去，中间还夹着 `await connectServer(...)`（stdio 要起子进程，
 * 几十到几百毫秒）。两个窗口同时点开关，或者「启用」与「编辑保存」赶在一起，后者读到的是前者写盘前的配置：
 * 结果是配置里留下谁都不认的状态、同一个服务起两个子进程，或者 enable 的连接在 disable 之后才落地
 * （明明禁用着，工具却挂着）。同一个服务名一律排队，不同服务之间仍然并行。
 */
const serverOpQueue = new Map<string, Promise<unknown>>();

/**
 * 把 `task` 排到同名服务队列的尾巴上，返回 `task` 自己的结果（前一个失败不影响后一个继续跑）。
 */
export function withMcpServerLock<T>(serverName: string, task: () => Promise<T>): Promise<T> {
  const previous = serverOpQueue.get(serverName) ?? Promise.resolve();
  const run = previous.then(task, task);
  let tail: Promise<void>;
  tail = run
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      if (serverOpQueue.get(serverName) === tail) serverOpQueue.delete(serverName);
    });
  serverOpQueue.set(serverName, tail);
  return run;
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
  return withMcpServerLock(name, () => applyUpsertMcpServer(name, serverConfig, customPath));
}

async function applyUpsertMcpServer(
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
  const normalizedCallTimeoutMs = normalizeMcpCallTimeoutMs(effectiveConfig.callTimeoutMs);
  if (normalizedCallTimeoutMs !== undefined) {
    effectiveConfig.callTimeoutMs = normalizedCallTimeoutMs;
  } else {
    delete effectiveConfig.callTimeoutMs;
  }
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
    // 保存成「禁用」同 disable：在途 OAuth 一律取消，别让回调回来再连一次。
    runDisableCleanupHooks(name);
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
    ...(effectiveConfig.callTimeoutMs !== undefined
      ? { callTimeoutMs: effectiveConfig.callTimeoutMs }
      : {}),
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
  return withMcpServerLock(name, () => applyMcpServerEnabled(name, enabled, customPath));
}

async function applyMcpServerEnabled(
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
    // 在途 OAuth 必须先取消：不然回调回来仍会走 completeMcpSignIn + reconnect，把一个刚被禁用的服务
    // 标成 authorized 并重新拉起子进程（配置里却写着 enabled: false）。
    runDisableCleanupHooks(name);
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
  return withMcpServerLock(name, () => applyRemoveMcpServer(name, customPath));
}

async function applyRemoveMcpServer(name: string, customPath?: string): Promise<boolean> {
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
  // 测试连接内部就是「断开 → 连上」，与开关是同一类副作用，必须排进同一条队列。
  return withMcpServerLock(name, () => applyTestMcpServer(name, customPath));
}

async function applyTestMcpServer(
  name: string,
  customPath?: string,
): Promise<{ ok: boolean; status: McpServerStatus; error?: string }> {
  const config = loadMcpConfig(customPath);
  const serverConfig = config.mcpServers?.[name];
  if (!serverConfig) {
    // 配置里根本没有这个服务：`enabled` 该是「不知道」，不是 false（false 会被前端画成「已禁用」，
    // 而用户看到的服务来自配置，正常不会走到这里 —— 属于并发删除后的擦边状态）。
    const notFoundStatus: McpServerStatus = {
      name,
      type: 'stdio',
      enabled: undefined,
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
    await withMcpServerLock(name, () => connectAndMountServer(name, serverConfig)).catch(() => {});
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
    const [serverName, serverConfig] = entries[i]!;
    const outcome = settled[i]!;
    if (outcome.status === 'fulfilled') {
      const { client, serverTools } = outcome.value;
      manager.setServerInfo(serverName, {
        tools: serverTools.map((t) => ({ name: t.name, description: t.description })),
        error: undefined,
      });
      for (const tool of serverTools) {
        mcpTools.push(mcpToolToDurableTool(serverName, tool, client, manager, serverConfig));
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
