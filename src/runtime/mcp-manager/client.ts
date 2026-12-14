import { globalMcpElicitationManager } from '../mcp-elicitation.js';
import { defineTool } from '@earendil-works/pi-durable';
import type {
  ToolExecutionResult,
  ToolRegistration,
} from '@earendil-works/pi-durable';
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
  McpHttpServerConfig,
  McpServerConfig,
} from '../../contracts/mcp.js';
import {
  formatMcpErrorMessage,
  normalizeMcpCallTimeoutMs,
  sanitizeMcpToolName,
  toMcpOAuthSettings,
} from '../../domain/mcp-config.js';
import {
  getMcpOAuthStore,
  isValidMcpServerId,
  readMcpOAuthStatusSync,
} from '../../domain/mcp-oauth-store.js';
import { resolveMcpServerConfig } from '../../domain/mcp-secrets.js';
import { createLogger } from '../../log.js';
import { wrapLlmBlocks } from '../../security/external-content.js';

const log = createLogger('mcp');

function hasStaticAuthorizationHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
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
        // Note: stateful MCP servers that block tool execution on a 5-minute elicitation
        // confirmation must configure a larger callTimeoutMs (pi-mcp defaults to 30s).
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
    globalMcpElicitationManager.clearServer(serverName);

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

  async connectServer(
    serverName: string,
    config: McpServerConfig,
    options?: { transport?: Parameters<McpClient["connect"]>[0] },
  ): Promise<McpClient> {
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
    if (options?.transport) {
      transport = options.transport;
    } else if ('command' in resolved && typeof resolved.command === 'string' && resolved.command.trim()) {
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
      capabilities: {
        elicitation: { form: {} },
      },
    });
    client.setRequestHandler('elicitation/create', (params, context) =>
      globalMcpElicitationManager.handleCreate(serverName, params, context.signal),
    );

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
    globalMcpElicitationManager.clearAll();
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
