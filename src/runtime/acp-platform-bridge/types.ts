import type { RoutineCompletion } from '../routines/outcome.js';
import type { McpClientManager } from '../mcp-manager/client.js';

export interface AcpPlatformBridgeOptions {
  onRoutineComplete?: (conversationId: string, completion: RoutineCompletion) => void;
  /** 审批卡等多久（测试用；默认 `ACP_APPROVAL_WAIT_MS`）。 */
  approvalWaitMs?: number;
  /** `remote_bash` 单次 MCP 同步等待上限（毫秒；默认 120s，超窗转后台返 jobId）。 */
  remoteSyncWaitMs?: number;
  /** `acp.json` 的自定义路径（测试 / `PI_ACP_CONFIG_PATH`）；与 `AcpDirectChatRunner` 用同一份配置。 */
  acpConfigPath?: string;
  /** `mcp.json` 的自定义路径（测试 / `PI_MCP_CONFIG_PATH`）；代理平台外部 MCP 时使用。 */
  mcpConfigPath?: string;
  /** 外部 MCP 客户端管理器（测试注入；默认 `globalMcpManager`）。 */
  mcpManager?: McpClientManager;
  /** 桥 token 有效期（测试用；默认 `BRIDGE_TOKEN_TTL_MS`，轮换点是它的一半）。 */
  tokenTtlMs?: number;
}

export const PIBOT_PLATFORM_MCP_SERVER_NAME = 'pibot-platform';

export type AcpBridgeSessionKind = 'dm' | 'assignment' | 'subagent' | 'routine' | 'swarm' | 'swarm_coordinator';

export interface AcpBridgeSessionContext {
  botId: string;
  conversationId: string;
  sessionKind: AcpBridgeSessionKind;
  /** 发起本次会话的 ACP agentId（绑定 OneShot 审批票据，防跨 agent 复用）。 */
  agentId?: string;
  /** Resolve the active workspace root for relative file arguments (thread cwd > agent cwd > bot workspace). */
  resolveWorkspaceRoot?: () => Promise<string>;
}

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export type BridgeToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface BridgeToolResult {
  text: string;
  content?: BridgeToolContentBlock[];
  isError?: boolean;
  /** Structured task id created by a successful hand-off; consumed by the transcript writer, not sent to MCP clients. */
  taskId?: string;
}

export type HostedRemoteJobPhase = 'waiting_approval' | 'running' | 'completed' | 'cancelled';

export interface HostedRemoteBashJob {
  readonly id: string;
  readonly conversationId: string;
  readonly botId: string;
  readonly machine: string;
  readonly command: string;
  readonly createdAt: number;
  readonly abortController: AbortController;
  phase: HostedRemoteJobPhase;
  finishedAt?: number;
  liveTail: string;
  finalResult?: BridgeToolResult;
  donePromise: Promise<BridgeToolResult>;
  readonly waiters: Set<() => void>;
}
