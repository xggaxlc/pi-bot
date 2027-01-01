import type { BoardTask, BotConfig } from '../../domain/types.js';
import type { KernelExternalMcpService } from '../../kernel/services/external-mcp-registry.js';
import type { ExternalMcpAuditWriter } from './plugin-dispatch.js';

export const EXTERNAL_MCP_TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const EXTERNAL_MCP_SERVER_NAME = 'pi-bot';
export const EXTERNAL_MCP_SERVER_VERSION = '1.0.0';
export const EXTERNAL_MCP_SERVER_TITLE = 'Pi Bot';
export const EXTERNAL_MCP_SERVER_DESCRIPTION = 'Pi-Bot 多智能体平台的外部 MCP 接入';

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
export const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'timeout']);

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

export interface CallScope {
  clientId: string;
  sourceId: string;
  batchWaiters: number;
}

export interface JsonRpcHttpResult {
  status: number;
  body?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface CallToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface ResolvedExternalMcpOpts {
  assignWaitMs: number;
  taskTtlMs: number;
  taskPollIntervalMs: number;
  now: () => number;
  maxWaitersPerBatch: number;
}

function normalizeServerOrigin(origin: string | undefined): string | undefined {
  const trimmed = origin?.trim().replace(/\/+$/, '');
  return trimmed ? trimmed : undefined;
}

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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function envPositiveMs(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function textResult(
  text: string,
  isError: boolean,
  structuredContent?: Record<string, unknown>,
): CallToolResult {
  return {
    content: [{ type: 'text', text }],
    isError,
    ...(structuredContent ? { structuredContent } : {}),
  };
}

export function jsonRpcError(
  id: unknown,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  const error: JsonRpcErrorObject = { code, message, ...(data === undefined ? {} : { data }) };
  return { jsonrpc: '2.0', id, error };
}

export function hasTasksExtension(params: Record<string, unknown>): boolean {
  const meta = params._meta;
  if (!isRecord(meta)) return false;
  const capabilities = meta['io.modelcontextprotocol/clientCapabilities'];
  if (!isRecord(capabilities)) return false;
  const extensions = capabilities.extensions;
  if (!isRecord(extensions)) return false;
  return Object.prototype.hasOwnProperty.call(extensions, EXTERNAL_MCP_TASKS_EXTENSION);
}

export function missingTasksCapabilityError(id: unknown): Record<string, unknown> {
  return jsonRpcError(id, -32021, 'Missing required client capability', {
    requiredCapabilities: { extensions: { [EXTERNAL_MCP_TASKS_EXTENSION]: {} } },
  });
}

export function serverCapabilities(): Record<string, unknown> {
  return {
    tools: {},
    extensions: { [EXTERNAL_MCP_TASKS_EXTENSION]: {} },
  };
}

export function isoOf(ms: number | undefined, fallback: number): string {
  const value = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : fallback;
  return new Date(value).toISOString();
}
