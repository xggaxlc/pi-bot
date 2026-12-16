/**
 * 外部 MCP 接入（`/mcp`）的共享契约。
 *
 * 外部接入是平台的一类新接入方，**不是 Bot**：它不绑定任何 Bot、不需要名字，来源固定显示为「外部接入」。
 * 工单 / 消息里的来源字段因此使用一个不可能成为合法 Bot id 的保留值（含 `:`，Bot id 只允许 `[a-z0-9-]`），
 * UI、提示词与工具输出都必须把它折算成显示名，不把裸 id 露给用户或模型。
 */
export const EXTERNAL_MCP_SOURCE_ID = 'external:mcp';
export const EXTERNAL_MCP_SOURCE_NAME = '外部接入';

export function isExternalMcpSourceId(value: unknown): value is string {
  return value === EXTERNAL_MCP_SOURCE_ID;
}

/** 来源显示名：外部 MCP 固定为「外部接入」，其它原样返回。 */
export function externalSourceDisplayName(id: string): string {
  return isExternalMcpSourceId(id) ? EXTERNAL_MCP_SOURCE_NAME : id;
}

/** `GET /api/external-mcp/tokens` 返回的令牌元数据（永远不含哈希或明文）。 */
export interface ExternalMcpTokenView {
  id: string;
  label: string;
  createdAt: number;
}

/** `POST /api/external-mcp/tokens` 的响应：明文 `token` 只在这里出现一次。 */
export interface ExternalMcpTokenCreateResult extends ExternalMcpTokenView {
  token: string;
}
