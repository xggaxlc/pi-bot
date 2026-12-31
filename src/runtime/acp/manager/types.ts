import type {
  InitializeResponse,
  McpServer,
  RequestPermissionRequest,
  RequestPermissionResponse,
  StopReason,
} from '@agentclientprotocol/sdk/unstable';
import type { AcpBridgeSessionKind } from '../../acp-platform-bridge/types.js';
import type { SecurityPreset } from '../../../contracts/settings.js';
import type { AcpPromptStreamEvent } from '../protocol-options.js';
import type { AcpTurnActivityControl } from '../turn-watchdog.js';
import type { AcpUsageStatus } from '../usage-normalize.js';

export interface AcpClientManagerOptions {
  now?: () => number;
  idleTtlMs?: number;
  probeTimeoutMs?: number;
  /** Wall clock for `session/new` (default 45s). */
  sessionCreateTimeoutMs?: number;
  /** Wall clock for `session/load` (default 180s). */
  sessionLoadTimeoutMs?: number;
  /** Delay before emitting the slow `session/load` status hint (default 8s). */
  sessionLoadSlowHintMs?: number;
  /** Idle-watchdog override in ms (primarily for fast deterministic tests). */
  promptIdleTimeoutMs?: number;
  /** Hard wall-clock ceiling for a single prompt turn in ms (default 4 hours). */
  maxTurnWallClockMs?: number;
  /** Upper bound on live warm sessions across all agents; the least recently used one is evicted first. */
  maxWarmSessions?: number;
  clientVersion?: string;
}

/** 所选模型没用上时的显示名对照。 */
export interface AcpModelFallback {
  requested: string;
  actual: string;
}

export interface AcpRunPromptInput {
  agentId: string;
  prompt: string;
  cwd: string;
  sessionId?: string;
  sessionScope?: string;
  /** Called the moment the session id is known (warm hit / session/load / session/new), before the turn ends. */
  onSessionId?: (sessionId: string) => void;
  /** Ephemeral status hint (e.g. slow `session/load`), cleared with `undefined`. Does not refresh turn activity. */
  onStatusHint?: (hint: string | undefined) => void;
  model?: string;
  /** `model` 被选中时的显示名；id 改指别的模型或消失时按名字找回。 */
  modelName?: string;
  /** 每轮选定模型后调用一次；`undefined` 表示用上了所选模型。 */
  onModelResolved?: (fallback: AcpModelFallback | undefined) => void;
  /** 为 true 时，指定模型不可用或切换被拒将直接抛 `AcpClientError('invalid_model')`，不静默回退。 */
  strictModel?: boolean;
  thinkingLevel?: string;
  timeoutSec?: number;
  maxWallClockSec?: number;
  /**
   * Per-turn idle-watchdog window in ms. Unlike `timeoutSec` it is NOT clamped to `ACP_MAX_TIMEOUT_SEC` (1h),
   * so callers with their own idle window (Swarm members/coordinators, settings 1–1440 min) can keep the
   * manager watchdog as a fallback behind theirs. Wins over the agent's `timeoutSec`.
   */
  idleTimeoutMs?: number;
  /**
   * Disable the manager's per-turn idle watchdog and default wall-clock ceiling (explicit `maxWallClockSec`
   * still applies). Used for coordinator `cancelOnTimeout:false` wakes so the DM turn is not killed 10s later.
   */
  disableIdleWatchdog?: boolean;
  systemPromptAppend?: string;
  mcpServers?: McpServer[];
  resolveMcpServers?: (init: InitializeResponse) => Promise<McpServer[]> | McpServer[];
  images?: Array<{ data: string; mimeType: string }>;
  onProgress?: (chunk: string) => void;
  onUpdate?: (event: AcpPromptStreamEvent) => void;
  /** Fired on session ready, prompt dispatch, permission request, and any session notification (including non-stream events). */
  onActivity?: () => void;
  onPermissionRequest?: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
  /** Bot's effective security preset; used under `follow_policy` to align CLI launch args/env. */
  effectiveSecurityPreset?: SecurityPreset;
  /** True when any effective capability rule is stricter than `'allow'`; prevents promoting `open` to CLI bypass flags. */
  hasTightenedSecurityRules?: boolean;
  /** 会话种类：只有 dm 主对话允许向用户弹 ACP elicitation 表单，其余一律自动 decline。 */
  sessionKind?: AcpBridgeSessionKind;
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
}

/**
 * How `tokenUsage` was obtained for an ACP prompt turn:
 * - `prompt_response`: from `PromptResponse.usage` / `_meta.quota.token_count` (session-cumulative in CLIs such as Antigravity)
 * - `usage_update`: summed from per-message `usage_update._meta.usage` notifications (already per-turn delta in CLIs such as CodeBuddy)
 */
export type AcpTokenUsageSource = 'prompt_response' | 'prompt_response_turn' | 'usage_update';

export interface AcpRunPromptResult {
  sessionId: string;
  text: string;
  thinking?: string;
  model?: string;
  thinkingLevel?: string;
  stopReason: StopReason | string;
  toolCalls: string[];
  usage?: { used: number; size: number };
  tokenUsage?: AcpTurnTokenUsage;
  tokenUsageSource?: AcpTokenUsageSource;
  tokenUsageStatus?: AcpUsageStatus;
  tokenUsageIssues?: string[];
}
