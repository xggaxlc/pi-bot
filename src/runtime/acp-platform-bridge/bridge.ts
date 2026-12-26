import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import type { McpServerHttp, McpServerStdio } from '@agentclientprotocol/sdk/unstable';
import { isBrowserEvalEnabled } from '../../domain/browser-capability.js';
import { createLogger } from '../../log.js';
import type { AcpTurnActivityControl } from '../acp-manager.js';
import type { PluginServices } from '../services.js';
import { OneShotApprovalStore, type OneShotApprovalScope } from './approval-ticket.js';
import { allowedToolsForKind } from './formatting.js';
import { readJsonBody, readRawJsonBody, safeEqualToken, writeJson } from './http.js';
import { buildToolDefinitions } from './tool-definitions/index.js';
import { dispatchBridgeTool } from './tool-dispatch/index.js';
import { resolveAcpWorkspaceRoot } from './tool-dispatch/messaging.js';
import { DEFAULT_REMOTE_SYNC_WAIT_MS, RemoteBashHost } from './tool-dispatch/platform.js';
import {
  PIBOT_PLATFORM_MCP_SERVER_NAME,
  type AcpBridgeSessionContext,
  type AcpPlatformBridgeOptions,
  type BridgeToolResult,
  type McpToolDef,
} from './types.js';

export {
  PIBOT_PLATFORM_MCP_SERVER_NAME,
  type AcpBridgeSessionContext,
  type AcpBridgeSessionKind,
  type AcpPlatformBridgeOptions,
} from './types.js';

const log = createLogger('acp-platform-bridge');
const MAX_BRIDGE_SESSIONS = 512;
const MAX_DISPATCH_OUTCOMES_PER_CONVERSATION = 64;
const MAX_DISPATCH_OUTCOME_CONVERSATIONS = 512;
const DISPATCH_OUTCOME_TTL_MS = 5 * 60 * 1000;
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

interface DispatchOutcomeRecord {
  taskId: string;
  text: string;
  args: Record<string, unknown>;
  at: number;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
      .join(',')}}`;
  }
  if (value === undefined) return 'undefined';
  return JSON.stringify(value) ?? String(value);
}

export interface AcpBridgeSessionServers {
  stdio: McpServerStdio;
  http: McpServerHttp & { type: 'http' };
}
/**
 * 桥 token 的有效期与轮换点（P2）：老 token 一直用到它自己的 `expiresAt`，新 token 从下一轮起生效。
 * 会话是热的（`session/load` 会重新下发 mcpServers），但智能体也可能保留旧子进程，所以轮换点留半天余量。
 */
const BRIDGE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

interface BridgeSession {
  token: string;
  context: AcpBridgeSessionContext;
  issuedAt: number;
  expiresAt: number;
}

interface BridgeToken {
  context: AcpBridgeSessionContext;
  expiresAt: number;
}

export class AcpPlatformBridge {
  private readonly stdioScriptPath = fileURLToPath(new URL('../acp-mcp-stdio.mjs', import.meta.url));
  private readonly allTools = buildToolDefinitions('dm', { includeBrowserEval: true });
  private readonly swarmMemberTools = buildToolDefinitions('swarm', { includeBrowserEval: true });
  private readonly swarmCoordinatorTools = buildToolDefinitions('swarm_coordinator', { includeBrowserEval: true });
  private readonly oneShotApprovals = new OneShotApprovalStore();
  private readonly sessionsByConversation = new Map<string, BridgeSession>();
  private readonly tokensByValue = new Map<string, BridgeToken>();
  /** Successful dispatch results keyed by conversation; the transcript writer consumes them by args/output. */
  private readonly dispatchOutcomes = new Map<string, DispatchOutcomeRecord[]>();
  /** 正在进行的那一轮的中止信号：等审批时跟着一起收（否则用户点了停止，卡片还挂着等到超时）。 */
  private readonly turnAborts = new Map<string, AbortSignal>();
  private readonly turnIds = new Map<string, string>();
  /** 本轮以中止收尾时保留标记，拒掉 clearTurnAbort 之后才到达的迟到执行请求，直到新一轮未中止信号登记。 */
  private readonly abortedTurns = new Set<string>();
  private readonly turnAbortListeners = new Map<string, { signal: AbortSignal; listener: () => void }>();
  /** 当前活跃轮次的空闲超时控制器：桥接调用或等待审批期间暂停外部 CLI 空闲倒计时。 */
  private readonly turnActivity = new Map<string, AcpTurnActivityControl>();
  private readonly remoteBash = new RemoteBashHost({
    getServices: () => this.getServices(),
    getTurnAbort: (conversationId) => this.turnAborts.get(conversationId),
    getRemoteSyncWaitMs: () => this.remoteSyncWaitMs,
    getApprovalWaitMs: () => this.options.approvalWaitMs,
  });
  private server: http.Server | undefined;
  private startPromise: Promise<string> | undefined;

  constructor(
    private readonly getServices: () => PluginServices | undefined,
    private readonly options: AcpPlatformBridgeOptions = {},
  ) {}

  private get tokenTtlMs(): number {
    return Math.max(50, this.options.tokenTtlMs ?? BRIDGE_TOKEN_TTL_MS);
  }

  private get tokenRotateAfterMs(): number {
    return this.tokenTtlMs / 2;
  }

  private get remoteSyncWaitMs(): number {
    return Math.max(10, this.options.remoteSyncWaitMs ?? DEFAULT_REMOTE_SYNC_WAIT_MS);
  }

  private ensureListening(): Promise<string> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise<string>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handleHttpRequest(req, res).catch((err) => {
          log.warn('Unhandled ACP MCP bridge request error:', err);
          writeJson(res, 500, { error: 'Internal Server Error' });
        });
      });
      server.once('error', (err) => {
        if (this.server === server) this.server = undefined;
        this.startPromise = undefined;
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        server.unref?.();
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          this.startPromise = undefined;
          reject(new Error('Failed to bind ACP platform MCP bridge'));
          return;
        }
        this.server = server;
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });
    return this.startPromise;
  }

  private async ensureSessionCredentials(
    context: AcpBridgeSessionContext,
  ): Promise<{ baseUrl: string; token: string }> {
    const baseUrl = await this.ensureListening();
    const existing = this.sessionsByConversation.get(context.conversationId);
    if (existing && Date.now() - existing.issuedAt < this.tokenRotateAfterMs) {
      this.sessionsByConversation.delete(context.conversationId);
      existing.context = { ...context };
      this.sessionsByConversation.set(context.conversationId, existing);
      // 只刷新上下文，不动 `expiresAt`：老 token 照旧到期，不因热会话续命。
      this.tokensByValue.set(existing.token, { context: existing.context, expiresAt: existing.expiresAt });
      return { baseUrl, token: existing.token };
    }

    const session = this.issueToken(context, existing);
    while (this.sessionsByConversation.size > MAX_BRIDGE_SESSIONS) {
      const oldest = this.sessionsByConversation.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.sessionsByConversation.get(oldest);
      this.sessionsByConversation.delete(oldest);
      if (evicted) this.tokensByValue.delete(evicted.token);
    }

    return { baseUrl, token: session.token };
  }

  async getOrCreateSessionServer(context: AcpBridgeSessionContext): Promise<McpServerStdio> {
    const { baseUrl, token } = await this.ensureSessionCredentials(context);
    return this.sessionServerSpec(baseUrl, token);
  }

  async getOrCreateSessionServers(context: AcpBridgeSessionContext): Promise<AcpBridgeSessionServers> {
    const { baseUrl, token } = await this.ensureSessionCredentials(context);
    return {
      stdio: this.sessionServerSpec(baseUrl, token),
      http: this.sessionHttpServerSpec(baseUrl, token),
    };
  }

  /**
   * 发一枚新 token。被轮换的旧 token 保留到它自己的 `expiresAt`：热会话里可能还有 MCP 子进程拿着它。
   */
  private issueToken(context: AcpBridgeSessionContext, previous?: BridgeSession): BridgeSession {
    const now = Date.now();
    const token = crypto.randomBytes(32).toString('hex');
    const session: BridgeSession = {
      token,
      context: { ...context },
      issuedAt: now,
      expiresAt: now + this.tokenTtlMs,
    };
    if (previous) {
      this.tokensByValue.set(previous.token, {
        context: previous.context,
        expiresAt: Math.min(previous.expiresAt, now + this.tokenTtlMs),
      });
    }
    this.tokensByValue.set(token, { context: session.context, expiresAt: session.expiresAt });
    this.sessionsByConversation.set(context.conversationId, session);
    return session;
  }

  private sessionServerSpec(baseUrl: string, token: string): McpServerStdio {
    return {
      name: PIBOT_PLATFORM_MCP_SERVER_NAME,
      command: process.execPath,
      args: [this.stdioScriptPath],
      env: [
        { name: 'PI_BOT_ACP_MCP_URL', value: baseUrl },
        { name: 'PI_BOT_ACP_MCP_TOKEN', value: token },
      ],
    };
  }

  private sessionHttpServerSpec(
    baseUrl: string,
    token: string,
  ): McpServerHttp & { type: 'http' } {
    return {
      type: 'http',
      name: PIBOT_PLATFORM_MCP_SERVER_NAME,
      url: `${baseUrl}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    };
  }

  private listToolsForContext(context: AcpBridgeSessionContext): McpToolDef[] {
    const allowed = allowedToolsForKind(context.sessionKind);
    const allowEval = isBrowserEvalEnabled();
    const source =
      context.sessionKind === 'swarm'
        ? this.swarmMemberTools
        : context.sessionKind === 'swarm_coordinator'
          ? this.swarmCoordinatorTools
          : this.allTools;
    const builtIn = source
      .filter((tool) => allowed.has(tool.name) && (allowEval || tool.name !== 'browser_eval'))
      .map((tool) => ({
        ...tool,
        _meta: {
          ...tool._meta,
          'antigravity/alwaysLoad': true,
        },
      }));
    const services = this.getServices();
    const bot = services?.store.getBot(context.botId);
    const acpContext: AcpBridgeSessionContext =
      !context.resolveWorkspaceRoot && services && bot
        ? {
            ...context,
            resolveWorkspaceRoot: () =>
              resolveAcpWorkspaceRoot(services, bot, context.conversationId, this.options.acpConfigPath),
          }
        : context;
    const dynamic = services?.kernelAcpTools?.listToolsForContext(acpContext) ?? [];
    return dynamic.length > 0 ? [...builtIn, ...dynamic] : builtIn;
  }

  /** 记录一次交互式审批通过的平台工具票据；未登记活跃轮次或已中止时拒绝留票据。 */
  recordOneShotApproval(scope: OneShotApprovalScope, tool: string, args: Record<string, unknown>): boolean {
    const signal = this.turnAborts.get(scope.conversationId);
    if (!signal || signal.aborted || this.abortedTurns.has(scope.conversationId)) return false;
    const turnId = this.turnIds.get(scope.conversationId);
    return this.oneShotApprovals.record({ ...scope, ...(turnId ? { turnId } : {}) }, tool, args);
  }

  /**
   * 把这一轮的中止信号登记进来：等审批时用它收尾（`cancel_subagent` / 停止按钮 / 重置会话都会 abort）。
   * 同一会话同时只有一轮在跑，所以一个槽位就够。
   */
  trackTurnAbort(conversationId: string, signal: AbortSignal): void {
    const prev = this.turnAbortListeners.get(conversationId);
    if (prev) {
      prev.signal.removeEventListener('abort', prev.listener);
      this.turnAbortListeners.delete(conversationId);
    }
    this.oneShotApprovals.clearForConversation(conversationId);
    this.turnAborts.set(conversationId, signal);
    this.turnIds.set(conversationId, crypto.randomUUID());
    const listener = () => {
      this.abortedTurns.add(conversationId);
      this.oneShotApprovals.clearForConversation(conversationId);
      this.remoteBash.cancelForConversation(conversationId);
    };
    if (signal.aborted) {
      listener();
    } else {
      this.abortedTurns.delete(conversationId);
      signal.addEventListener('abort', listener, { once: true });
      this.turnAbortListeners.set(conversationId, { signal, listener });
    }
  }

  clearTurnAbort(conversationId: string, signal: AbortSignal): void {
    const prev = this.turnAbortListeners.get(conversationId);
    if (prev && prev.signal === signal) {
      signal.removeEventListener('abort', prev.listener);
      this.turnAbortListeners.delete(conversationId);
    }
    if (this.turnAborts.get(conversationId) === signal) {
      this.turnAborts.delete(conversationId);
      this.turnIds.delete(conversationId);
      this.oneShotApprovals.clearForConversation(conversationId);
      if (signal.aborted) this.abortedTurns.add(conversationId);
    }
  }

  /** Register idle-timeout controls for an active turn so bridge execution pauses the CLI idle clock. */
  trackTurnActivity(conversationId: string, control: AcpTurnActivityControl): () => void {
    this.turnActivity.set(conversationId, control);
    return () => {
      if (this.turnActivity.get(conversationId) === control) {
        this.turnActivity.delete(conversationId);
      }
    };
  }

  revokeConversation(conversationId: string): void {
    const existing = this.sessionsByConversation.get(conversationId);
    const prev = this.turnAbortListeners.get(conversationId);
    if (prev) {
      prev.signal.removeEventListener('abort', prev.listener);
      this.turnAbortListeners.delete(conversationId);
    }
    this.turnAborts.delete(conversationId);
    this.turnIds.delete(conversationId);
    this.abortedTurns.delete(conversationId);
    this.oneShotApprovals.clearForConversation(conversationId);
    this.remoteBash.cancelForConversation(conversationId);
    this.remoteBash.clearCompletedForConversation(conversationId);
    this.turnActivity.delete(conversationId);
    this.dispatchOutcomes.delete(conversationId);
    if (!existing) return;
    this.sessionsByConversation.delete(conversationId);
    this.tokensByValue.delete(existing.token);
  }

  async dispose(): Promise<void> {
    for (const { signal, listener } of this.turnAbortListeners.values()) {
      signal.removeEventListener('abort', listener);
    }
    this.turnAbortListeners.clear();
    this.sessionsByConversation.clear();
    this.tokensByValue.clear();
    this.turnAborts.clear();
    this.turnIds.clear();
    this.abortedTurns.clear();
    this.oneShotApprovals.clearAll();
    this.remoteBash.disposeAll();
    this.turnActivity.clear();
    this.dispatchOutcomes.clear();
    this.startPromise = undefined;
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private authenticate(req: http.IncomingMessage): AcpBridgeSessionContext | undefined {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) return undefined;
    const supplied = auth.slice('Bearer '.length).trim();
    if (!supplied) return undefined;
    const now = Date.now();
    for (const [expectedToken, entry] of this.tokensByValue.entries()) {
      if (entry.expiresAt <= now) {
        this.tokensByValue.delete(expectedToken);
        continue;
      }
      if (safeEqualToken(supplied, expectedToken)) {
        return entry.context;
      }
    }
    return undefined;
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const urlPath = (req.url || '').split('?')[0];
    if (urlPath === '/mcp') {
      if (req.headers.origin !== undefined) {
        const origin = Array.isArray(req.headers.origin)
          ? req.headers.origin[0]?.trim()
          : req.headers.origin.trim();
        if (!origin || !LOOPBACK_ORIGIN_RE.test(origin)) {
          writeJson(res, 403, { error: 'Forbidden Origin' });
          return;
        }
      }
      if (req.method === 'GET') {
        res.setHeader('Allow', 'POST, DELETE');
        writeJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      if (req.method === 'DELETE') {
        const context = this.authenticate(req);
        if (!context) {
          writeJson(res, 401, { error: 'Unauthorized' });
          return;
        }
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(204);
          res.end();
        }
        return;
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST, DELETE');
        writeJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }
      const context = this.authenticate(req);
      if (!context) {
        writeJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      await this.handleMcpJsonRpcRequest(req, res, context);
      return;
    }

    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }
    const context = this.authenticate(req);
    if (!context) {
      writeJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    try {
      const body = await readJsonBody(req);
      if (urlPath === '/tools/list') {
        this.turnActivity.get(context.conversationId)?.touch();
        writeJson(res, 200, {
          tools: this.listToolsForContext(context),
        });
        return;
      }
      if (urlPath === '/tools/call') {
        const toolName = typeof body.name === 'string' ? body.name : '';
        const args =
          body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
            ? (body.arguments as Record<string, unknown>)
            : {};
        const activity = this.turnActivity.get(context.conversationId);
        activity?.beginHold();
        try {
          const result = await this.executeTool(context, toolName, args);
          writeJson(res, 200, result);
        } finally {
          activity?.endHold();
        }
        return;
      }
      writeJson(res, 404, { error: 'Not Found' });
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode === 413 ? 413 : 400;
      log.warn('ACP MCP bridge request failed:', error);
      writeJson(res, status, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async handleMcpJsonRpcRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    context: AcpBridgeSessionContext,
  ): Promise<void> {
    let rawBody: unknown;
    try {
      rawBody = await readRawJsonBody(req);
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 413) {
        writeJson(res, 413, { error: 'Request body too large' });
        return;
      }
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const isBatch = Array.isArray(rawBody);
    const messages: unknown[] = Array.isArray(rawBody) ? (rawBody as unknown[]) : [rawBody];
    if (
      messages.length === 0 ||
      (!isBatch && (!rawBody || typeof rawBody !== 'object'))
    ) {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
      return;
    }

    const settled = await Promise.all(
      messages.map((rawMsg) => this.dispatchSingleMcpJsonRpc(rawMsg, context)),
    );
    const responses = settled.filter(
      (entry): entry is Record<string, unknown> => entry !== undefined,
    );

    if (responses.length === 0) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(202);
        res.end();
      }
      return;
    }
    writeJson(res, 200, isBatch ? responses : responses[0]);
  }

  private async dispatchSingleMcpJsonRpc(
    rawMsg: unknown,
    context: AcpBridgeSessionContext,
  ): Promise<Record<string, unknown> | undefined> {
    if (!rawMsg || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }
    const msg = rawMsg as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const validId = typeof msg.id === 'string' || typeof msg.id === 'number';

    if (
      msg.jsonrpc === '2.0' &&
      hasId &&
      !('method' in msg) &&
      ('result' in msg || 'error' in msg)
    ) {
      return undefined;
    }

    if (
      msg.jsonrpc !== '2.0' ||
      typeof msg.method !== 'string' ||
      !msg.method ||
      (hasId && !validId)
    ) {
      return {
        jsonrpc: '2.0',
        id: validId ? msg.id : null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    if (!hasId) {
      return undefined;
    }

    const id = msg.id;
    const method = msg.method;
    const params =
      msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion:
              typeof params.protocolVersion === 'string' && params.protocolVersion
                ? params.protocolVersion
                : '2025-11-25',
            capabilities: {
              tools: {},
            },
            serverInfo: {
              name: PIBOT_PLATFORM_MCP_SERVER_NAME,
              version: '1.0.0',
            },
          },
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        this.turnActivity.get(context.conversationId)?.touch();
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: this.listToolsForContext(context) },
        };
      }

      if (method === 'tools/call') {
        const toolName = typeof params.name === 'string' ? params.name : '';
        const args =
          params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        const activity = this.turnActivity.get(context.conversationId);
        activity?.beginHold();
        try {
          const result = await this.executeTool(context, toolName, args);
          const content =
            Array.isArray(result.content) && result.content.length > 0
              ? result.content
              : [{ type: 'text', text: result.text }];
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content,
              isError: Boolean(result.isError),
            },
          };
        } finally {
          activity?.endHold();
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  private async executeTool(
    context: AcpBridgeSessionContext,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<BridgeToolResult> {
    const result = await dispatchBridgeTool(
      {
        getServices: () => this.getServices(),
        options: this.options,
        remoteBash: this.remoteBash,
        getTurnAbort: (conversationId) => this.turnAborts.get(conversationId),
        isTurnAborted: (conversationId) =>
          this.abortedTurns.has(conversationId) || this.turnAborts.get(conversationId)?.aborted === true,
        consumeOneShotApproval: (scope, tool, toolArgs) => {
          const turnId = this.turnIds.get(scope.conversationId);
          return this.oneShotApprovals.consume({ ...scope, ...(turnId ? { turnId } : {}) }, tool, toolArgs);
        },
      },
      context,
      toolName,
      args,
    );
    if (toolName === 'assign_task' && !result.isError && result.taskId) {
      this.recordDispatchOutcome(context.conversationId, args, result.taskId, result.text);
    }
    return result;
  }

  private recordDispatchOutcome(
    conversationId: string,
    args: Record<string, unknown>,
    taskId: string,
    text: string,
  ): void {
    let outcomes = this.dispatchOutcomes.get(conversationId);
    if (!outcomes) {
      if (this.dispatchOutcomes.size >= MAX_DISPATCH_OUTCOME_CONVERSATIONS) {
        const oldest = this.dispatchOutcomes.keys().next().value;
        if (oldest !== undefined) this.dispatchOutcomes.delete(oldest);
      }
      outcomes = [];
      this.dispatchOutcomes.set(conversationId, outcomes);
    }
    outcomes.push({ taskId, text, args: { ...args }, at: Date.now() });
    while (outcomes.length > MAX_DISPATCH_OUTCOMES_PER_CONVERSATION) outcomes.shift();
  }

  /**
   * Match a finalized ACP tool call to the structured task id returned by the bridge's `assign_task` execution.
   *
   * The ACP MCP request carries no ACP `tool_call_id`, so correlation happens at persistence time: exact output
   * first (the task message embeds the unique id), then structured arguments when exactly one result has them.
   * Returns `undefined` for non-dispatch tools and whenever the match is missing or ambiguous.
   */
  consumeDispatchTaskId(
    conversationId: string,
    toolName: string,
    output?: string,
    input?: Record<string, unknown>,
  ): string | undefined {
    if (toolName !== 'assign_task') return undefined;
    const stored = this.dispatchOutcomes.get(conversationId);
    if (!stored || stored.length === 0) return undefined;
    const now = Date.now();
    const outcomes = stored.filter((item) => now - item.at <= DISPATCH_OUTCOME_TTL_MS);
    if (outcomes.length === 0) {
      this.dispatchOutcomes.delete(conversationId);
      return undefined;
    }
    const trimmedOutput = (output ?? '').trim();
    let index = -1;
    if (trimmedOutput) {
      index = outcomes.findIndex((item) => item.text.trim() === trimmedOutput);
      if (index < 0) {
        const contained = outcomes
          .map((item, idx) => ({ item, idx }))
          .filter(({ item }) => item.text.trim().length > 0 && trimmedOutput.includes(item.text.trim()));
        if (contained.length === 1) index = contained[0]!.idx;
      }
    }
    if (index < 0 && input) {
      const sameArgs = outcomes.flatMap((item, idx) => {
        const keys = Object.keys(item.args);
        const matches =
          keys.length > 0 &&
          keys.every(
            (key) =>
              Object.prototype.hasOwnProperty.call(input, key) &&
              canonicalJson(item.args[key]) === canonicalJson(input[key]),
          );
        return matches ? [idx] : [];
      });
      if (sameArgs.length === 1) index = sameArgs[0]!;
    }
    // Never guess: a wrong id would file this call under another task, while a missing one only hides the row.
    if (index < 0) return undefined;
    const [found] = outcomes.splice(index, 1);
    if (outcomes.length > 0) this.dispatchOutcomes.set(conversationId, outcomes);
    else this.dispatchOutcomes.delete(conversationId);
    return found?.taskId;
  }
}
