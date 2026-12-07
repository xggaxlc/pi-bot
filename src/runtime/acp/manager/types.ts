import type {
  McpServer,
  RequestPermissionRequest,
  RequestPermissionResponse,
  StopReason,
} from '@agentclientprotocol/sdk/unstable';
import type { AcpPromptStreamEvent } from '../protocol-options.js';
import type { AcpTurnActivityControl } from '../turn-watchdog.js';

export interface AcpClientManagerOptions {
  now?: () => number;
  idleTtlMs?: number;
  probeTimeoutMs?: number;
  /** Wall clock for `session/new` and `session/load` (default 45s). */
  sessionCreateTimeoutMs?: number;
  /** Idle-watchdog override in ms (primarily for fast deterministic tests). */
  promptIdleTimeoutMs?: number;
  /** Hard wall-clock ceiling for a single prompt turn in ms (default 4 hours). */
  maxTurnWallClockMs?: number;
  /** Upper bound on live warm sessions across all agents; the least recently used one is evicted first. */
  maxWarmSessions?: number;
  clientVersion?: string;
}

export interface AcpRunPromptInput {
  agentId: string;
  prompt: string;
  cwd: string;
  sessionId?: string;
  sessionScope?: string;
  model?: string;
  thinkingLevel?: string;
  timeoutSec?: number;
  maxWallClockSec?: number;
  systemPromptAppend?: string;
  mcpServers?: McpServer[];
  images?: Array<{ data: string; mimeType: string }>;
  onProgress?: (chunk: string) => void;
  onUpdate?: (event: AcpPromptStreamEvent) => void;
  onPermissionRequest?: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
  bindActivity?: (control: AcpTurnActivityControl) => (() => void) | void;
  signal?: AbortSignal;
  customPath?: string;
}

export interface AcpTurnTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens?: number;
  totalTokens: number;
  /** 本轮在代理侧实报的美元花费（来自 `usage_update.cost` 差量，仅 currency === 'USD'）。 */
  costUsd?: number;
}

export interface AcpRunPromptResult {
  sessionId: string;
  text: string;
  thinking?: string;
  model?: string;
  stopReason: StopReason | string;
  toolCalls: string[];
  usage?: { used: number; size: number };
  tokenUsage?: AcpTurnTokenUsage;
}
