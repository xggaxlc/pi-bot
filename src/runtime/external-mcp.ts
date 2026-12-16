import type { BoardTask, BotConfig } from '../domain/types.js';
import {
  EXTERNAL_MCP_SOURCE_ID,
  isExternalMcpSourceId,
} from '../contracts/external-mcp.js';

/**
 * 外部 MCP 客户端（Claude Code / Codex 等）的标准 MCP 服务端入口。
 *
 * 只暴露 3 个工具：list_bots / send_message / assign_task。传输是 HTTP 上的无状态 JSON-RPC 2.0
 * （POST /mcp，不开 SSE），支持老协议 initialize（≤2025-11-25）与 2026-07-28 无状态发现
 * （server/discover + 每请求 _meta），以及 MCP Tasks 扩展（io.modelcontextprotocol/tasks）。
 */
export const EXTERNAL_MCP_TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const EXTERNAL_MCP_SERVER_NAME = 'pi-bot';
export const EXTERNAL_MCP_SERVER_VERSION = '1.0.0';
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
  store: { listBots(): BotConfig[] };
  db: { getTask(taskId: string): BoardTask | undefined };
  events: { subscribe(listener: (event: { type: string; data: unknown }) => void): () => void };
  sendExternalBotMessage(input: { toBotId: string; text: string }): Promise<{ ok: boolean; message: string }>;
  assignExternalTask(input: {
    toBotId: string;
    title: string;
    spec: string;
    priority?: BoardTask['priority'];
  }): Promise<{ ok: boolean; message: string; task?: BoardTask }>;
  cancelTask(input: { taskId: string; reason: string; fromBotId: string }): Promise<{ ok: boolean; message: string }>;
}

export interface ExternalMcpOptions {
  /** 传统 tools/call assign_task 的 wait 单次等待窗口（毫秒）。测试可注入小值。 */
  assignWaitMs?: number;
  /** MCP Tasks 扩展里回报的 ttlMs / pollIntervalMs。 */
  taskTtlMs?: number;
  taskPollIntervalMs?: number;
  now?: () => number;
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

export function buildExternalMcpToolDefinitions(): Array<Record<string, unknown>> {
  return [
    {
      name: 'list_bots',
      description: '列出平台上可协作的 Bot（id、名称、定位）。',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'send_message',
      description: '给指定 Bot 的主对话发一条单向消息，不打断当前轮。',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: '目标 Bot id，可用 list_bots 查看。' },
          text: { type: 'string', description: '消息正文。' },
        },
        required: ['to', 'text'],
      },
    },
    {
      name: 'assign_task',
      description:
        '给指定 Bot 派任务并立即返回 taskId；用 taskId + action: "wait" 等待结果（每次最多 30 秒）、action: "status" 查状态、action: "cancel" 取消。',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: '目标 Bot id，可用 list_bots 查看。' },
          title: { type: 'string', description: '一句话标题。' },
          spec: { type: 'string', description: '自包含的任务说明书：需求、验收标准、相关文件路径。' },
          priority: {
            type: 'string',
            enum: ['low', 'normal', 'high'],
            description: 'low / normal / high，默认 normal。',
          },
          taskId: { type: 'string', description: '已派任务 id；用于等待结果、查状态或取消。' },
          action: {
            type: 'string',
            enum: ['wait', 'status', 'cancel'],
            description: '配合 taskId 使用：wait（默认，等待结果，单次最多 30 秒）、status（查看状态）、cancel（取消）。',
          },
        },
      },
    },
  ];
}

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
  };

  constructor(
    private readonly platform: ExternalMcpPlatform,
    options: ExternalMcpOptions = {},
  ) {
    this.opts = {
      assignWaitMs: Math.max(
        1,
        options.assignWaitMs ?? envPositiveMs('PI_BOT_EXTERNAL_MCP_ASSIGN_WAIT_MS') ?? DEFAULT_EXTERNAL_ASSIGN_WAIT_MS,
      ),
      taskTtlMs: Math.max(1, options.taskTtlMs ?? DEFAULT_EXTERNAL_TASK_TTL_MS),
      taskPollIntervalMs: Math.max(1, options.taskPollIntervalMs ?? DEFAULT_EXTERNAL_TASK_POLL_INTERVAL_MS),
      now: options.now ?? (() => Date.now()),
    };
  }

  async handleText(rawText: string): Promise<JsonRpcHttpResult> {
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
    return await this.handlePayload(parsed);
  }

  async handlePayload(rawBody: unknown): Promise<JsonRpcHttpResult> {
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
    const settled = await Promise.all(messages.map((rawMsg) => this.dispatchSingle(rawMsg)));
    const responses = settled.filter((entry): entry is Record<string, unknown> => entry !== undefined);
    if (responses.length === 0) return { status: 202 };
    return { status: 200, body: isBatch ? responses : responses[0] };
  }

  private async dispatchSingle(rawMsg: unknown): Promise<Record<string, unknown> | undefined> {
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
            serverInfo: { name: EXTERNAL_MCP_SERVER_NAME, version: EXTERNAL_MCP_SERVER_VERSION },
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
              'io.modelcontextprotocol/serverInfo': {
                name: EXTERNAL_MCP_SERVER_NAME,
                version: EXTERNAL_MCP_SERVER_VERSION,
              },
            },
          },
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: buildExternalMcpToolDefinitions() } };
      }
      if (method === 'tools/call') {
        const result = await this.handleToolCall(params);
        return { jsonrpc: '2.0', id, result };
      }
      if (method === 'tasks/get') {
        return await this.handleTasksGet(id, params);
      }
      if (method === 'tasks/update') {
        return await this.handleTasksUpdate(id, params);
      }
      if (method === 'tasks/cancel') {
        return await this.handleTasksCancel(id, params);
      }
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
    } catch (error) {
      return jsonRpcError(id, -32603, error instanceof Error ? error.message : String(error));
    }
  }

  private async handleToolCall(params: Record<string, unknown>): Promise<unknown> {
    const name = typeof params.name === 'string' ? params.name : '';
    const args = isRecord(params.arguments) ? params.arguments : {};
    if (name === 'list_bots') return this.handleListBots();
    if (name === 'send_message') return await this.handleSendMessage(args);
    if (name === 'assign_task') return await this.handleAssignTask(params, args);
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
  ): Promise<unknown> {
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    if (taskId) {
      const action =
        typeof args.action === 'string' && args.action.trim() ? args.action.trim() : 'wait';
      return await this.handleTaskAction(taskId, action);
    }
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
    const created = await this.platform.assignExternalTask({ toBotId: to, title, spec, priority });
    if (!created.ok || !created.task) {
      return textResult(created.message, true);
    }
    const task = created.task;
    if (hasTasksExtension(params)) {
      return this.createTaskResult(task);
    }
    return this.createdResult(task);
  }

  private async handleTaskAction(taskId: string, action: string): Promise<CallToolResult> {
    const task = this.externalTask(taskId);
    if (!task) return textResult(`没有任务 ${taskId}`, true);
    if (action === 'cancel') {
      const res = await this.platform.cancelTask({
        taskId,
        reason: '外部接入取消',
        fromBotId: EXTERNAL_MCP_SOURCE_ID,
      });
      return textResult(res.message, !res.ok);
    }
    if (action === 'status') {
      if (TERMINAL_STATUSES.has(task.status)) return this.terminalResult(task);
      return this.pendingResult(task);
    }
    if (action === 'wait') {
      const settled = await this.waitForTask(taskId, this.opts.assignWaitMs);
      return this.waitResult(settled ?? task);
    }
    return textResult(`不支持的 action="${action}"（仅支持 wait / status / cancel）`, true);
  }

  private externalTask(taskId: string): BoardTask | undefined {
    const task = this.platform.db.getTask(taskId);
    if (!task || !isExternalMcpSourceId(task.fromBotId)) return undefined;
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
      `任务 #${task.id} 已创建（状态: ${task.status}），目标 Bot: ${task.toBotId}，标题: ${task.title}。请调用 assign_task({ taskId: "${task.id}", action: "wait" }) 等待结果（单次最多等 30 秒）；未完成可再次调用，或用 action: "status" 查看状态、action: "cancel" 取消。`,
      false,
      { taskId: task.id, status: task.status, toBotId: task.toBotId, title: task.title },
    );
  }

  private pendingResult(task: BoardTask): CallToolResult {
    const progress = (task.progress ?? '').trim();
    const detail = progress ? `，当前进度：${progress}` : '';
    return textResult(
      `任务 #${task.id} 尚未完成（状态: ${task.status}${detail}）。请调用 assign_task({ taskId: "${task.id}", action: "wait" }) 继续等待，或用 action: "status" 查看状态、action: "cancel" 取消。`,
      false,
      { taskId: task.id, status: task.status },
    );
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

  private async handleTasksGet(id: unknown, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const capabilityError = this.requireTasksCapability(id, params);
    if (capabilityError) return capabilityError;
    const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
    const task = taskId ? this.externalTask(taskId) : undefined;
    if (!task) return this.taskLookupError(id);
    return { jsonrpc: '2.0', id, result: this.getTaskResult(task) };
  }

  private async handleTasksUpdate(id: unknown, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const capabilityError = this.requireTasksCapability(id, params);
    if (capabilityError) return capabilityError;
    const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
    const task = taskId ? this.externalTask(taskId) : undefined;
    if (!task) return this.taskLookupError(id);
    return { jsonrpc: '2.0', id, result: { resultType: 'complete' } };
  }

  private async handleTasksCancel(id: unknown, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const capabilityError = this.requireTasksCapability(id, params);
    if (capabilityError) return capabilityError;
    const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
    const task = taskId ? this.externalTask(taskId) : undefined;
    if (!task) return this.taskLookupError(id);
    if (!TERMINAL_STATUSES.has(task.status)) {
      try {
        await this.platform.cancelTask({
          taskId,
          reason: '外部接入取消',
          fromBotId: EXTERNAL_MCP_SOURCE_ID,
        });
      } catch {
        // cancellation is cooperative; still acknowledge the request
      }
    }
    return { jsonrpc: '2.0', id, result: { resultType: 'complete' } };
  }
}
