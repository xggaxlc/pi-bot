/**
 * 外部 MCP 接入（`/mcp`）的共享契约。
 *
 * 外部接入是平台的一类新接入方，**不是 Bot**：它不绑定任何 Bot、不需要名字，来源固定显示为「外部接入」。
 * 工单 / 消息里的来源字段因此使用一个不可能成为合法 Bot id 的保留值（含 `:`，Bot id 只允许 `[a-z0-9-]`），
 * UI、提示词与工具输出都必须把它折算成显示名，不把裸 id 露给用户或模型。
 *
 * 工单按 OAuth 客户端隔离：新建的外部工单来源写成 `external:mcp:<clientId>`（clientId 可能是 CIMD 的 https URL，
 * 允许再含 `:`，所以解析时只切第一个分隔符）。历史裸 `external:mcp` 记录仍被识别为外部来源用于展示/统计，
 * 但不归属任何客户端，外部 MCP 工具一律不能操作。
 */
export const EXTERNAL_MCP_SOURCE_ID = 'external:mcp';
export const EXTERNAL_MCP_SOURCE_NAME = '外部接入';
export const EXTERNAL_MCP_OAUTH_SCOPE = 'mcp:tools';

/** Reserved tool names owned by the core external MCP server (`/mcp`). Plugins cannot shadow them. */
export const BUILTIN_EXTERNAL_MCP_TOOL_NAMES = [
  'list_bots',
  'get_bot',
  'send_message',
  'assign_task',
  'get_task',
  'wait_task',
  'cancel_task',
  'message_task',
] as const;

const EXTERNAL_MCP_CLIENT_PREFIX = `${EXTERNAL_MCP_SOURCE_ID}:`;

export function isExternalMcpSourceId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === EXTERNAL_MCP_SOURCE_ID) return true;
  return value.startsWith(EXTERNAL_MCP_CLIENT_PREFIX) && value.length > EXTERNAL_MCP_CLIENT_PREFIX.length;
}

/** 某个 OAuth 客户端新建外部工单时写入的来源 id。 */
export function externalMcpSourceIdForClient(clientId: string): string {
  const trimmed = clientId.trim();
  if (!trimmed) throw new Error('external MCP clientId 不能为空');
  return `${EXTERNAL_MCP_CLIENT_PREFIX}${trimmed}`;
}

/** 解析来源 id 里的 clientId：裸 `external:mcp` 或非外部来源返回 null。 */
export function parseExternalMcpClientId(sourceId: unknown): string | null {
  if (typeof sourceId !== 'string' || !sourceId.startsWith(EXTERNAL_MCP_CLIENT_PREFIX)) return null;
  const clientId = sourceId.slice(EXTERNAL_MCP_CLIENT_PREFIX.length);
  return clientId ? clientId : null;
}

/** 来源显示名：外部 MCP 固定为「外部接入」，其它原样返回。 */
export function externalSourceDisplayName(id: string): string {
  return isExternalMcpSourceId(id) ? EXTERNAL_MCP_SOURCE_NAME : id;
}

export type ExternalMcpOAuthClientType = 'dcr' | 'cimd';

/** `GET /api/external-mcp/clients` 返回的已授权 OAuth 客户端视图。 */
export interface ExternalMcpOAuthClientView {
  clientId: string;
  clientName: string;
  clientType: ExternalMcpOAuthClientType;
  scope: string;
  authorizedAt: number;
  lastUsedAt?: number;
}
