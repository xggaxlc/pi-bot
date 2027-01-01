import type { BoardTask } from '../domain/types.js';
import { externalMcpSourceIdForClient } from '../contracts/external-mcp.js';
import {
  ClientRateLimiter,
  DEFAULT_MAX_WAITERS_GLOBAL,
  DEFAULT_MAX_WAITERS_PER_BATCH,
  DEFAULT_MAX_WAITERS_PER_CLIENT,
  DEFAULT_MCP_RATE_LIMIT_BURST,
  DEFAULT_MCP_RATE_LIMIT_PER_MINUTE,
  WaiterGate,
} from './external-mcp-limits.js';
import type { KernelExternalMcpService } from '../kernel/external-mcp-registry.js';
import {
  dispatchPluginExternalMcpTool,
  listAllExternalMcpTools,
} from './external-mcp-plugin-dispatch.js';
import {
  DEFAULT_EXTERNAL_ASSIGN_WAIT_MS,
  DEFAULT_EXTERNAL_TASK_POLL_INTERVAL_MS,
  DEFAULT_EXTERNAL_TASK_TTL_MS,
  EXTERNAL_MCP_SERVER_DESCRIPTION,
  EXTERNAL_MCP_SERVER_NAME,
  EXTERNAL_MCP_SERVER_TITLE,
  EXTERNAL_MCP_SERVER_VERSION,
  EXTERNAL_MCP_TASKS_EXTENSION,
  MAX_MCP_BATCH_SIZE,
  SUPPORTED_PROTOCOL_VERSIONS,
  TERMINAL_STATUSES,
  buildExternalMcpServerInfo,
  envPositiveMs,
  hasTasksExtension,
  isRecord,
  jsonRpcError,
  serverCapabilities,
  textResult,
  type CallScope,
  type CallToolResult,
  type ExternalMcpOptions,
  type ExternalMcpPlatform,
  type ExternalMcpRequestContext,
  type JsonRpcHttpResult,
  type ResolvedExternalMcpOpts,
} from './external-mcp-protocol.js';
import {
  busyWaitResult,
  createTaskResult,
  createdResult,
  handleExternalTasksCancel,
  handleExternalTasksGet,
  handleExternalTasksUpdate,
  lookupExternalTask,
  summaryResult,
  waitForExternalTask,
  waitResult,
} from './external-mcp-tasks.js';
import { buildExternalMcpToolDefinitions } from './external-mcp-tools.js';

export {
  DEFAULT_EXTERNAL_ASSIGN_WAIT_MS,
  DEFAULT_EXTERNAL_TASK_POLL_INTERVAL_MS,
  DEFAULT_EXTERNAL_TASK_TTL_MS,
  EXTERNAL_MCP_SERVER_DESCRIPTION,
  EXTERNAL_MCP_SERVER_NAME,
  EXTERNAL_MCP_SERVER_TITLE,
  EXTERNAL_MCP_SERVER_VERSION,
  EXTERNAL_MCP_TASKS_EXTENSION,
  MAX_MCP_BATCH_SIZE,
  SUPPORTED_PROTOCOL_VERSIONS,
  buildExternalMcpServerInfo,
  buildExternalMcpToolDefinitions,
  type ExternalMcpOptions,
  type ExternalMcpPlatform,
  type ExternalMcpRequestContext,
  type JsonRpcHttpResult,
};

/**
 * 外部 MCP 客户端（Claude Code / Codex 等）的标准 MCP 服务端入口。
 *
 * 只暴露 8 个工具：list_bots / get_bot / send_message / assign_task / get_task / wait_task /
 * cancel_task / message_task。
 * 传输是 HTTP 上的无状态 JSON-RPC 2.0
 * （POST /mcp，不开 SSE），支持老协议 initialize（≤2025-11-25）与 2026-07-28 无状态发现
 * （server/discover + 每请求 _meta），以及 MCP Tasks 扩展（io.modelcontextprotocol/tasks）。
 */
export class ExternalMcpService {
  private readonly opts: ResolvedExternalMcpOpts;
  private readonly waiters: WaiterGate;
  private readonly rateLimiter: ClientRateLimiter;
  private readonly injectedExternalMcp?: KernelExternalMcpService;

  constructor(
    private readonly platform: ExternalMcpPlatform,
    options: ExternalMcpOptions = {},
  ) {
    this.injectedExternalMcp = options.externalMcpTools;
    this.opts = {
      assignWaitMs: Math.max(
        1,
        options.assignWaitMs ?? envPositiveMs('PI_BOT_EXTERNAL_MCP_ASSIGN_WAIT_MS') ?? DEFAULT_EXTERNAL_ASSIGN_WAIT_MS,
      ),
      taskTtlMs: Math.max(1, options.taskTtlMs ?? DEFAULT_EXTERNAL_TASK_TTL_MS),
      taskPollIntervalMs: Math.max(1, options.taskPollIntervalMs ?? DEFAULT_EXTERNAL_TASK_POLL_INTERVAL_MS),
      now: options.now ?? (() => Date.now()),
      maxWaitersPerBatch: Math.max(1, options.maxWaitersPerBatch ?? DEFAULT_MAX_WAITERS_PER_BATCH),
    };
    this.waiters = new WaiterGate(
      Math.max(1, options.maxWaitersPerClient ?? DEFAULT_MAX_WAITERS_PER_CLIENT),
      Math.max(1, options.maxWaitersGlobal ?? DEFAULT_MAX_WAITERS_GLOBAL),
    );
    this.rateLimiter = new ClientRateLimiter(
      options.rateLimitBurst ?? DEFAULT_MCP_RATE_LIMIT_BURST,
      options.rateLimitPerMinute ?? DEFAULT_MCP_RATE_LIMIT_PER_MINUTE,
      this.opts.now,
    );
  }

  private scopeFor(context: ExternalMcpRequestContext | undefined): CallScope | undefined {
    const clientId = typeof context?.clientId === 'string' ? context.clientId.trim() : '';
    if (!clientId) return undefined;
    return { clientId, sourceId: externalMcpSourceIdForClient(clientId), batchWaiters: 0 };
  }

  /** POST /mcp 入口的按客户端限流；false 表示应返回 429。 */
  allowRequest(clientId: string): boolean {
    return this.rateLimiter.allow(clientId);
  }

  async handleText(
    rawText: string,
    origin?: string,
    context?: ExternalMcpRequestContext,
  ): Promise<JsonRpcHttpResult> {
    if (!this.scopeFor(context)) return { status: 401, body: { error: 'Unauthorized' } };
    if (!rawText.trim()) {
      return {
        status: 400,
        body: jsonRpcError(null, -32600, 'Invalid Request'),
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return { status: 400, body: jsonRpcError(null, -32700, 'Parse error') };
    }
    return await this.handlePayload(parsed, origin, context);
  }

  async handlePayload(
    rawBody: unknown,
    origin?: string,
    context?: ExternalMcpRequestContext,
  ): Promise<JsonRpcHttpResult> {
    const scope = this.scopeFor(context);
    if (!scope) return { status: 401, body: { error: 'Unauthorized' } };
    const isBatch = Array.isArray(rawBody);
    const messages: unknown[] = isBatch ? (rawBody as unknown[]) : [rawBody];
    if (
      messages.length === 0 ||
      (!isBatch && (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)))
    ) {
      return { status: 400, body: jsonRpcError(null, -32600, 'Invalid Request') };
    }
    if (isBatch && messages.length > MAX_MCP_BATCH_SIZE) {
      return {
        status: 400,
        body: jsonRpcError(null, -32600, `Invalid Request: batch size exceeds maximum of ${MAX_MCP_BATCH_SIZE}`),
      };
    }
    const settled = await Promise.all(messages.map((rawMsg) => this.dispatchSingle(rawMsg, origin, scope)));
    const responses = settled.filter((entry): entry is Record<string, unknown> => entry !== undefined);
    if (responses.length === 0) return { status: 202 };
    return { status: 200, body: isBatch ? responses : responses[0] };
  }

  private async dispatchSingle(
    rawMsg: unknown,
    origin: string | undefined,
    scope: CallScope,
  ): Promise<Record<string, unknown> | undefined> {
    if (!rawMsg || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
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
      return jsonRpcError(validId ? msg.id : null, -32600, 'Invalid Request');
    }
    if (!hasId) return undefined;
    const id = msg.id;
    const method = msg.method;
    if (Object.prototype.hasOwnProperty.call(msg, 'params') && msg.params !== undefined && !isRecord(msg.params)) {
      return jsonRpcError(id, -32602, 'Invalid params: params must be an object');
    }
    const params = isRecord(msg.params) ? msg.params : {};
    try {
      if (method === 'initialize') {
        const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
        const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
          ? requestedVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: serverCapabilities(),
            serverInfo: buildExternalMcpServerInfo(origin),
          },
        };
      }
      if (method === 'server/discover') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
            capabilities: serverCapabilities(),
            _meta: {
              'io.modelcontextprotocol/serverInfo': buildExternalMcpServerInfo(origin),
            },
          },
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        const tools = listAllExternalMcpTools(this.injectedExternalMcp ?? this.platform.kernel?.externalMcp, scope);
        return { jsonrpc: '2.0', id, result: { tools } };
      }
      if (method === 'tools/call') {
        const result = await this.handleToolCall(params, scope);
        return { jsonrpc: '2.0', id, result };
      }
      if (method === 'tasks/get') {
        return await handleExternalTasksGet(this.platform, this.opts, id, params, scope);
      }
      if (method === 'tasks/update') {
        return await handleExternalTasksUpdate(this.platform, id, params, scope);
      }
      if (method === 'tasks/cancel') {
        return await handleExternalTasksCancel(this.platform, id, params, scope);
      }
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
    } catch (error) {
      return jsonRpcError(id, -32603, error instanceof Error ? error.message : String(error));
    }
  }

  private async handleToolCall(params: Record<string, unknown>, scope: CallScope): Promise<unknown> {
    const name = typeof params.name === 'string' ? params.name : '';
    const args = isRecord(params.arguments) ? params.arguments : {};
    if (name === 'list_bots') return this.handleListBots();
    if (name === 'get_bot') return this.handleGetBot(args);
    if (name === 'send_message') return await this.handleSendMessage(args);
    if (name === 'assign_task') return await this.handleAssignTask(params, args, scope);
    if (name === 'get_task') return this.handleGetTask(args, scope);
    if (name === 'wait_task') return await this.handleWaitTask(args, scope);
    if (name === 'cancel_task') return await this.handleCancelTask(args, scope);
    if (name === 'message_task') return await this.handleMessageTask(args, scope);
    const pluginCall = await dispatchPluginExternalMcpTool({
      registry: this.injectedExternalMcp ?? this.platform.kernel?.externalMcp,
      db: this.platform.db,
      name,
      args,
      scope,
    });
    if (pluginCall.found) return pluginCall.result;
    return textResult(`未知工具：${name}`, true);
  }

  private handleListBots(): CallToolResult {
    const bots = this.platform.store.listBots();
    const entries = bots.map((bot) => ({
      id: bot.id,
      name: bot.name,
      title: bot.title ?? '',
    }));
    const text =
      entries.length === 0
        ? '(没有 Bot)'
        : entries
            .map((bot) => `- ${bot.id}（${bot.name}${bot.title ? ` · ${bot.title}` : ''}）`)
            .join('\n');
    return textResult(text, false, { bots: entries });
  }

  private handleGetBot(args: Record<string, unknown>): CallToolResult {
    const botId = typeof args.botId === 'string' ? args.botId.trim() : '';
    if (!botId) return textResult('botId 必填', true);
    const bot = this.platform.store.getBot(botId);
    if (!bot) return textResult(`没有 Bot ${botId}`, true);
    const group = bot.group
      ? (this.platform.store.listGroups().find((entry) => entry.id === bot.group)?.name ?? bot.group)
      : null;
    const activeTasks = this.platform.db
      .listTasks({ botId, status: ['queued', 'running'], limit: 1000 })
      .filter((task) => task.toBotId === bot.id);
    const runningTasks = activeTasks.filter((task) => task.status === 'running').length;
    const queuedTasks = activeTasks.filter((task) => task.status === 'queued').length;
    const model = bot.model
      ? `${bot.model.provider}/${bot.model.modelId}`
      : bot.acpAgentId?.trim()
        ? `acp:${bot.acpAgentId.trim()}`
        : '';
    const lines = [
      `- ${bot.id}（${bot.name}${bot.title ? ` · ${bot.title}` : ''}）`,
      `分组: ${group ?? '未分组'}`,
      `模型: ${model || '未配置'}`,
    ];
    if (bot.thinkingLevel) lines.push(`思考等级: ${bot.thinkingLevel}`);
    lines.push(`在跑任务: ${runningTasks}`, `排队任务: ${queuedTasks}`);
    return textResult(lines.join('\n'), false, {
      bot: {
        id: bot.id,
        name: bot.name,
        title: bot.title,
        group,
        model: bot.model ?? null,
        thinkingLevel: bot.thinkingLevel ?? null,
        runningTasks,
        queuedTasks,
      },
    });
  }

  private async handleSendMessage(args: Record<string, unknown>): Promise<CallToolResult> {
    const to = typeof args.to === 'string' ? args.to.trim() : '';
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!to) return textResult('to 必填（目标 Bot id，可用 list_bots 查看）', true);
    if (!text) return textResult('text 不能为空', true);
    const res = await this.platform.sendExternalBotMessage({ toBotId: to, text });
    return textResult(res.message, !res.ok);
  }

  private async handleAssignTask(
    params: Record<string, unknown>,
    args: Record<string, unknown>,
    scope: CallScope,
  ): Promise<unknown> {
    const to = typeof args.to === 'string' ? args.to.trim() : '';
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const spec = typeof args.spec === 'string' ? args.spec.trim() : '';
    if (!to) return textResult('to 必填（目标 Bot id，可用 list_bots 查看）', true);
    if (!title || !spec) return textResult('title 和 spec 不能为空', true);
    if (
      args.priority !== undefined &&
      args.priority !== 'low' &&
      args.priority !== 'normal' &&
      args.priority !== 'high'
    ) {
      return textResult('priority 仅支持 low / normal / high', true);
    }
    const priority: BoardTask['priority'] =
      args.priority === 'low' || args.priority === 'high' ? args.priority : 'normal';
    const created = await this.platform.assignExternalTask({ toBotId: to, title, spec, priority, clientId: scope.clientId });
    if (!created.ok || !created.task) {
      return textResult(created.message, true);
    }
    const task = created.task;
    return hasTasksExtension(params) ? createTaskResult(task, this.opts) : createdResult(task);
  }

  private requireTaskId(args: Record<string, unknown>): string | CallToolResult {
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    return taskId || textResult('taskId 必填', true);
  }

  private handleGetTask(args: Record<string, unknown>, scope: CallScope): CallToolResult {
    const taskId = this.requireTaskId(args);
    if (typeof taskId !== 'string') return taskId;
    const task = lookupExternalTask(this.platform, taskId, scope);
    if (!task) return textResult(`没有任务 ${taskId}`, true);
    return summaryResult(task, this.opts.now());
  }

  private async handleWaitTask(args: Record<string, unknown>, scope: CallScope): Promise<CallToolResult> {
    const taskId = this.requireTaskId(args);
    if (typeof taskId !== 'string') return taskId;
    const task = lookupExternalTask(this.platform, taskId, scope);
    if (!task) return textResult(`没有任务 ${taskId}`, true);
    if (TERMINAL_STATUSES.has(task.status)) return waitResult(task);
    if (scope.batchWaiters >= this.opts.maxWaitersPerBatch) return busyWaitResult(task);
    const release = this.waiters.tryAcquire(scope.clientId);
    if (!release) return busyWaitResult(task);
    scope.batchWaiters += 1;
    try {
      const settled = await waitForExternalTask(this.platform, taskId, this.opts.assignWaitMs);
      return waitResult(settled ?? task);
    } finally {
      scope.batchWaiters -= 1;
      release();
    }
  }

  private async handleCancelTask(args: Record<string, unknown>, scope: CallScope): Promise<CallToolResult> {
    const taskId = this.requireTaskId(args);
    if (typeof taskId !== 'string') return taskId;
    const task = lookupExternalTask(this.platform, taskId, scope);
    if (!task) return textResult(`没有任务 ${taskId}`, true);
    const customReason = typeof args.reason === 'string' ? args.reason.trim() : '';
    const res = await this.platform.cancelTask({
      taskId,
      reason: customReason || '外部接入取消',
      fromBotId: scope.sourceId,
    });
    return textResult(res.message, !res.ok);
  }

  private async handleMessageTask(args: Record<string, unknown>, scope: CallScope): Promise<CallToolResult> {
    const taskId = this.requireTaskId(args);
    if (typeof taskId !== 'string') return taskId;
    const task = lookupExternalTask(this.platform, taskId, scope);
    if (!task) return textResult(`没有任务 ${taskId}`, true);
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    const mode =
      args.mode === 'steer' || args.mode === 'followUp' || args.mode === 'interrupt'
        ? args.mode
        : 'interrupt';
    const res = await this.platform.messageTask({
      taskId,
      text,
      mode,
      fromBotId: scope.sourceId,
    });
    return textResult(res.message, !res.ok);
  }
}
