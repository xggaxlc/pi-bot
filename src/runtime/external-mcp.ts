import type { BoardTask, BotConfig } from '../domain/types.js';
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
  type ExternalMcpAuditWriter,
} from './external-mcp-plugin-dispatch.js';

/**
 * 外部 MCP 客户端（Claude Code / Codex 等）的标准 MCP 服务端入口。
 *
 * 只暴露 8 个工具：list_bots / get_bot / send_message / assign_task / get_task / wait_task /
 * cancel_task / message_task。
 * 传输是 HTTP 上的无状态 JSON-RPC 2.0
 * （POST /mcp，不开 SSE），支持老协议 initialize（≤2025-11-25）与 2026-07-28 无状态发现
 * （server/discover + 每请求 _meta），以及 MCP Tasks 扩展（io.modelcontextprotocol/tasks）。
 */
export const EXTERNAL_MCP_TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const EXTERNAL_MCP_SERVER_NAME = 'pi-bot';
export const EXTERNAL_MCP_SERVER_VERSION = '1.0.0';
export const EXTERNAL_MCP_SERVER_TITLE = 'Pi Bot';
export const EXTERNAL_MCP_SERVER_DESCRIPTION = 'Pi-Bot 多智能体平台的外部 MCP 接入';

export function buildExternalMcpServerInfo(origin?: string): Record<string, unknown> {
  const base = normalizeServerOrigin(origin);
  const info: Record<string, unknown> = {
    name: EXTERNAL_MCP_SERVER_NAME,
    version: EXTERNAL_MCP_SERVER_VERSION,
    title: EXTERNAL_MCP_SERVER_TITLE,
    description: EXTERNAL_MCP_SERVER_DESCRIPTION,
  };
  if (base) {
    info.websiteUrl = `${base}/`;
    info.icons = [
      { src: `${base}/icons/icon-192.png`, mimeType: 'image/png', sizes: ['192x192'] },
      { src: `${base}/icons/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
    ];
  }
  return info;
}

function normalizeServerOrigin(origin: string | undefined): string | undefined {
  const trimmed = origin?.trim().replace(/\/+$/, '');
  return trimmed ? trimmed : undefined;
}
export const DEFAULT_EXTERNAL_ASSIGN_WAIT_MS = 30 * 1000;
export const DEFAULT_EXTERNAL_TASK_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_EXTERNAL_TASK_POLL_INTERVAL_MS = 1000;
export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export const MAX_MCP_BATCH_SIZE = 100;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'timeout']);

export interface ExternalMcpPlatform {
  store: {
    listBots(): BotConfig[];
    getBot(botId: string): BotConfig | undefined;
    listGroups(): Array<{ id: string; name: string }>;
  };
  db: ExternalMcpAuditWriter & {
    getTask(taskId: string): BoardTask | undefined;
    listTasks(filter: {
      botId?: string;
      status?: BoardTask['status'] | BoardTask['status'][];
      limit?: number;
    }): BoardTask[];
  };
  readonly kernel?: { readonly externalMcp?: KernelExternalMcpService };
  events: { subscribe(listener: (event: { type: string; data: unknown }) => void): () => void };
  sendExternalBotMessage(input: { toBotId: string; text: string }): Promise<{ ok: boolean; message: string }>;
  assignExternalTask(input: {
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
    /** 建单的 OAuth 客户端 id；工单来源写成 `external:mcp:<clientId>`。 */
    clientId: string;
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }>;
  messageTask(input: {
    taskId: string;
    text: string;
    mode?: 'steer' | 'followUp' | 'interrupt';
    fromBotId: string;
    fromConversationId?: string;
  }): Promise<{ ok: boolean; message: string }>;
  cancelTask(input: { taskId: string; reason: string; fromBotId: string }): Promise<{ ok: boolean; message: string }>;
}

export interface ExternalMcpOptions {
  /** wait_task 单次等待窗口（毫秒）。测试可注入小值。 */
  assignWaitMs?: number;
  /** MCP Tasks 扩展里回报的 ttlMs / pollIntervalMs。 */
  taskTtlMs?: number;
  taskPollIntervalMs?: number;
  now?: () => number;
  /** wait_task 并发等待上限：每客户端 / 全局 / 单个 JSON-RPC batch。 */
  maxWaitersPerClient?: number;
  maxWaitersGlobal?: number;
  maxWaitersPerBatch?: number;
  /** POST /mcp 按 clientId 的令牌桶：容量与每分钟补充量；burst <= 0 关闭限流。 */
  rateLimitBurst?: number;
  rateLimitPerMinute?: number;
  /** 可选注入插件外部 MCP 工具注册表（测试用；默认取 `platform.kernel?.externalMcp`）。 */
  externalMcpTools?: KernelExternalMcpService;
}

/** 每个 POST /mcp 请求的调用方上下文（service 是单例，不能存到实例上）。 */
export interface ExternalMcpRequestContext {
  /** OAuth 鉴权得到的 clientId；缺失时一律拒绝（fail-closed）。 */
  clientId?: string;
}

interface CallScope {
  clientId: string;
  sourceId: string;
  batchWaiters: number;
}

export interface JsonRpcHttpResult {
  status: number;
  body?: unknown;
}

interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

interface CallToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError: boolean;
  structuredContent?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function envPositiveMs(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function textResult(text: string, isError: boolean, structuredContent?: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text }],
    isError,
    ...(structuredContent ? { structuredContent } : {}),
  };
}

function textContent(text: string): string {
  return text;
}

function jsonRpcError(id: unknown, code: number, message: string, data?: unknown): Record<string, unknown> {
  const error: JsonRpcErrorObject = { code, message, ...(data === undefined ? {} : { data }) };
  return { jsonrpc: '2.0', id, error };
}

function hasTasksExtension(params: Record<string, unknown>): boolean {
  const meta = params._meta;
  if (!isRecord(meta)) return false;
  const capabilities = meta['io.modelcontextprotocol/clientCapabilities'];
  if (!isRecord(capabilities)) return false;
  const extensions = capabilities.extensions;
  if (!isRecord(extensions)) return false;
  return Object.prototype.hasOwnProperty.call(extensions, EXTERNAL_MCP_TASKS_EXTENSION);
}

function missingTasksCapabilityError(id: unknown): Record<string, unknown> {
  return jsonRpcError(id, -32021, 'Missing required client capability', {
    requiredCapabilities: { extensions: { [EXTERNAL_MCP_TASKS_EXTENSION]: {} } },
  });
}

function serverCapabilities(): Record<string, unknown> {
  return {
    tools: {},
    extensions: { [EXTERNAL_MCP_TASKS_EXTENSION]: {} },
  };
}


import { buildExternalMcpToolDefinitions } from './external-mcp-tools.js';

export { buildExternalMcpToolDefinitions };

function mapTaskStatus(status: BoardTask['status']): string {
  if (status === 'queued' || status === 'running') return 'working';
  if (status === 'timeout') return 'failed';
  return status;
}

function failureText(task: BoardTask): string {
  const error = (task.error ?? '').trim();
  if (error) return error;
  return task.status === 'timeout' ? '任务执行超时' : '任务执行失败';
}

function completedText(task: BoardTask): string {
  return task.result.trim() ? task.result : '任务已完成（没有产出文本）';
}

function isoOf(ms: number | undefined, fallback: number): string {
  const value = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : fallback;
  return new Date(value).toISOString();
}

export class ExternalMcpService {
  private readonly opts: {
    assignWaitMs: number;
    taskTtlMs: number;
    taskPollIntervalMs: number;
    now: () => number;
    maxWaitersPerBatch: number;
  };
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

  private async dispatchSingle(rawMsg: unknown, origin: string | undefined, scope: CallScope): Promise<Record<string, unknown> | undefined> {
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
        return await this.handleTasksGet(id, params, scope);
      }
      if (method === 'tasks/update') {
        return await this.handleTasksUpdate(id, params, scope);
      }
      if (method === 'tasks/cancel') {
        return await this.handleTasksCancel(id, params, scope);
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
    if (hasTasksExtension(params)) {
      return this.createTaskResult(task);
    }
    return this.createdResult(task);
  }

  private requireTaskId(args: Record<string, unknown>): string | CallToolResult {
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    return taskId || textResult('taskId 必填', true);
  }

  private handleGetTask(args: Record<string, unknown>, scope: CallScope): CallToolResult {
    const taskId = this.requireTaskId(args);
    if (typeof taskId !== 'string') return taskId;
    const task = this.externalTask(taskId, scope);
    if (!task) return textResult(`没有任务 ${taskId}`, true);
    return this.summaryResult(task);
  }

  private async handleWaitTask(args: Record<string, unknown>, scope: CallScope): Promise<CallToolResult> {
    const taskId = this.requireTaskId(args);
    if (typeof taskId !== 'string') return taskId;
    const task = this.externalTask(taskId, scope);
    if (!task) return textResult(`没有任务 ${taskId}`, true);
    if (TERMINAL_STATUSES.has(task.status)) return this.waitResult(task);
    if (scope.batchWaiters >= this.opts.maxWaitersPerBatch) return this.busyWaitResult(task);
    const release = this.waiters.tryAcquire(scope.clientId);
    if (!release) return this.busyWaitResult(task);
    scope.batchWaiters += 1;
    try {
      const settled = await this.waitForTask(taskId, this.opts.assignWaitMs);
      return this.waitResult(settled ?? task);
    } finally {
      scope.batchWaiters -= 1;
      release();
    }
  }

  private busyWaitResult(task: BoardTask): CallToolResult {
    return textResult(
      `任务 #${task.id} 仍在运行（状态: ${task.status}），当前等待请求过多，请稍后重试 wait_task，或先用 get_task({ taskId: "${task.id}" }) 查看状态。`,
      true,
      { taskId: task.id, status: task.status, retry: true },
    );
  }

  private async handleCancelTask(args: Record<string, unknown>, scope: CallScope): Promise<CallToolResult> {
    const taskId = this.requireTaskId(args);
    if (typeof taskId !== 'string') return taskId;
    const task = this.externalTask(taskId, scope);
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
    const task = this.externalTask(taskId, scope);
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

  /** 只认当前客户端自己建的工单：跨客户端、历史裸 `external:mcp` 一律视为未找到。 */
  private externalTask(taskId: string, scope: CallScope): BoardTask | undefined {
    const task = this.platform.db.getTask(taskId);
    if (!task || task.fromBotId !== scope.sourceId) return undefined;
    return task;
  }

  private async waitForTask(taskId: string, waitMs: number): Promise<BoardTask | undefined> {
    const initial = this.platform.db.getTask(taskId);
    if (!initial || TERMINAL_STATUSES.has(initial.status)) return initial;
    return await new Promise<BoardTask | undefined>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let poll: ReturnType<typeof setInterval> | undefined;
      let unsubscribe: (() => void) | undefined;
      const finish = (task?: BoardTask) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (poll) clearInterval(poll);
        unsubscribe?.();
        resolve(task ?? this.platform.db.getTask(taskId));
      };
      const check = (task?: BoardTask) => {
        const current = task ?? this.platform.db.getTask(taskId);
        if (!current || TERMINAL_STATUSES.has(current.status)) finish(current);
      };
      unsubscribe = this.platform.events.subscribe((event) => {
        if (event.type !== 'task') return;
        const data = event.data as BoardTask | undefined;
        if (data?.id === taskId) check(data);
      });
      timer = setTimeout(() => finish(), waitMs);
      timer.unref?.();
      poll = setInterval(() => check(), Math.min(100, Math.max(10, Math.floor(waitMs / 4) || 10)));
      poll.unref?.();
      check();
    });
  }

  private terminalResult(task: BoardTask): CallToolResult {
    if (task.status === 'completed') {
      return textResult(completedText(task), false);
    }
    if (task.status === 'cancelled') {
      return textResult(task.error.trim() || `任务 #${task.id} 已取消`, true);
    }
    return textResult(failureText(task), true);
  }

  private createdResult(task: BoardTask): CallToolResult {
    return textResult(
      `任务 #${task.id} 已创建（状态: ${task.status}），目标 Bot: ${task.toBotId}，标题: ${task.title}。请调用 wait_task({ taskId: "${task.id}" }) 等待结果（单次最多等 30 秒）；也可用 get_task({ taskId: "${task.id}" }) 查看状态、cancel_task({ taskId: "${task.id}" }) 取消。`,
      false,
      { taskId: task.id, status: task.status, toBotId: task.toBotId, title: task.title },
    );
  }

  private pendingResult(task: BoardTask): CallToolResult {
    const progress = (task.progress ?? '').trim();
    const detail = progress ? `，当前进度：${progress}` : '';
    return textResult(
      `任务 #${task.id} 尚未完成（状态: ${task.status}${detail}）。请调用 wait_task({ taskId: "${task.id}" }) 继续等待，也可用 get_task({ taskId: "${task.id}" }) 查看状态、cancel_task({ taskId: "${task.id}" }) 取消。`,
      false,
      { taskId: task.id, status: task.status },
    );
  }

  private summaryResult(task: BoardTask): CallToolResult {
    const progress = (task.progress ?? '').trim();
    const lines = [
      `任务 #${task.id}`,
      `标题: ${task.title}`,
      `状态: ${task.status}`,
      `目标 Bot: ${task.toBotId}`,
      `进度: ${progress || '（无）'}`,
      `创建时间: ${isoOf(task.createdAt, this.opts.now())}`,
    ];
    const structured: Record<string, unknown> = {
      taskId: task.id,
      title: task.title,
      status: task.status,
      toBotId: task.toBotId,
      progress,
      createdAt: isoOf(task.createdAt, this.opts.now()),
    };
    if (task.status === 'completed') {
      const result = completedText(task);
      lines.push(`结果: ${result}`);
      structured.result = result;
    } else if (task.status === 'failed' || task.status === 'timeout' || task.status === 'cancelled') {
      const error = failureText(task);
      if (task.error?.trim() || task.status !== 'cancelled') {
        lines.push(`错误: ${error}`);
        structured.error = error;
      }
    }
    return textResult(lines.join('\n'), false, structured);
  }

  private waitResult(task: BoardTask): CallToolResult {
    return TERMINAL_STATUSES.has(task.status) ? this.terminalResult(task) : this.pendingResult(task);
  }

  private taskFields(task: BoardTask): Record<string, unknown> {
    const now = this.opts.now();
    return {
      taskId: task.id,
      status: mapTaskStatus(task.status),
      createdAt: isoOf(task.createdAt, now),
      lastUpdatedAt: isoOf(task.updatedAt ?? task.completedAt ?? task.createdAt, now),
      ttlMs: this.opts.taskTtlMs,
      pollIntervalMs: this.opts.taskPollIntervalMs,
    };
  }

  private createTaskResult(task: BoardTask): Record<string, unknown> {
    return {
      resultType: 'task',
      ...this.taskFields(task),
    };
  }

  private getTaskResult(task: BoardTask): Record<string, unknown> {
    const base = {
      resultType: 'complete',
      ...this.taskFields(task),
    };
    if (task.status === 'completed') {
      return {
        ...base,
        result: {
          content: [{ type: 'text', text: textContent(completedText(task)) }],
          isError: false,
        },
      };
    }
    if (task.status === 'failed' || task.status === 'timeout') {
      const message = failureText(task);
      return {
        ...base,
        statusMessage: message,
        error: { code: -32603, message },
      };
    }
    if (task.status === 'queued' || task.status === 'running') {
      const progress = (task.progress ?? '').trim();
      return progress ? { ...base, statusMessage: progress } : base;
    }
    return base;
  }

  private requireTasksCapability(id: unknown, params: Record<string, unknown>): Record<string, unknown> | undefined {
    return hasTasksExtension(params) ? undefined : missingTasksCapabilityError(id);
  }

  private taskLookupError(id: unknown): Record<string, unknown> {
    return jsonRpcError(id, -32602, 'Failed to retrieve task: Task not found');
  }

  private async handleTasksGet(id: unknown, params: Record<string, unknown>, scope: CallScope): Promise<Record<string, unknown>> {
    const capabilityError = this.requireTasksCapability(id, params);
    if (capabilityError) return capabilityError;
    const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
    const task = taskId ? this.externalTask(taskId, scope) : undefined;
    if (!task) return this.taskLookupError(id);
    return { jsonrpc: '2.0', id, result: this.getTaskResult(task) };
  }

  private async handleTasksUpdate(id: unknown, params: Record<string, unknown>, scope: CallScope): Promise<Record<string, unknown>> {
    const capabilityError = this.requireTasksCapability(id, params);
    if (capabilityError) return capabilityError;
    const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
    const task = taskId ? this.externalTask(taskId, scope) : undefined;
    if (!task) return this.taskLookupError(id);
    return jsonRpcError(id, -32601, 'tasks/update 暂不支持输入写回，请改用 message_task 追加任务说明');
  }

  private async handleTasksCancel(id: unknown, params: Record<string, unknown>, scope: CallScope): Promise<Record<string, unknown>> {
    const capabilityError = this.requireTasksCapability(id, params);
    if (capabilityError) return capabilityError;
    const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
    const task = taskId ? this.externalTask(taskId, scope) : undefined;
    if (!task) return this.taskLookupError(id);
    if (!TERMINAL_STATUSES.has(task.status)) {
      try {
        await this.platform.cancelTask({
          taskId,
          reason: '外部接入取消',
          fromBotId: scope.sourceId,
        });
      } catch {
        // cancellation is cooperative; still acknowledge the request
      }
    }
    return { jsonrpc: '2.0', id, result: { resultType: 'complete' } };
  }
}
