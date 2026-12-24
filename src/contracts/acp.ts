/**
 * ACP 智能体的工具权限档位。
 *
 * - `follow_policy`：按全局 + Bot 安全策略裁决，需要确认时弹审批卡。
 * - `ask`：即使策略允许也弹卡（显式 deny 仍直接拒绝）。
 * - `auto_allow`：全部直接放行（secrets 目录除外）。
 * - `read_only`：只放行 read/search/think，其余拒绝。
 * - `deny_all`：全部拒绝。
 * - `workspace_edits`：只对编辑类工具（edit/write/delete/move）且目标经 realpath 规范化后确实落在智能体 cwd
 *   之内时自动放行；其它情况退回 `follow_policy`，算不清归属（EACCES/ELOOP…）时拒绝。
 */
export type AcpPermissionMode =
  | 'follow_policy'
  | 'ask'
  | 'auto_allow'
  | 'read_only'
  | 'deny_all'
  | 'workspace_edits';

export interface AcpAgentConfig {
  name?: string;
  description?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  permissionMode?: AcpPermissionMode;
  timeoutSec?: number;
  enabled?: boolean;
}

export interface AcpConfigFile {
  acpAgents?: Record<string, AcpAgentConfig>;
  [key: string]: unknown;
}

export interface AcpAgentInput {
  name?: string;
  description?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  unsetEnvKeys?: string[];
  cwd?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  permissionMode?: AcpPermissionMode;
  timeoutSec?: number;
  enabled?: boolean;
}

export interface AcpAuthMethodView {
  id: string;
  name: string;
  description?: string;
  type: 'agent' | 'terminal';
  args?: string[];
}

export interface AcpAgentInfoView {
  name?: string;
  title?: string;
  version?: string;
}

export interface AcpOptionChoiceView {
  id: string;
  name: string;
  description?: string;
  /** Optional per-model thinking levels (present on model entries when probed/known). */
  thinkingLevels?: AcpOptionChoiceView[];
}

export interface AcpAgentStatus {
  id: string;
  name: string;
  description?: string;
  command: string;
  args: string[];
  cwd?: string;
  envKeys: string[];
  defaultModel?: string;
  /** CLI session 的初始模型（probe 时 `session/new` 返回的 `currentValue`）。 */
  initialModel?: string;
  defaultThinkingLevel?: string;
  permissionMode: AcpPermissionMode;
  timeoutSec: number;
  enabled: boolean;
  connected: boolean;
  authenticated: boolean | 'unknown';
  needsAuth: boolean;
  agentInfo?: AcpAgentInfoView;
  authMethods: AcpAuthMethodView[];
  supportsLogout: boolean;
  supportsLoadSession: boolean;
  supportsSteering?: boolean;
  supportsUsage?: boolean;
  models: AcpOptionChoiceView[];
  thinkingLevels: AcpOptionChoiceView[];
  error?: string;
  lastCheckedAt?: number;
}

export interface AcpAuthAttemptView {
  attemptId: string;
  agentId: string;
  methodId: string;
  methodType: 'agent' | 'terminal';
  status: 'pending' | 'waiting_code' | 'authorized' | 'error' | 'cancelled';
  authorizationUrl?: string;
  promptMessage?: string;
  error?: string;
  agentStatus?: AcpAgentStatus;
}

export interface AcpUsageBucketView {
  id: string;
  name: string;
  description?: string;
  window?: string;
  remainingFraction: number;
  resetTime?: string;
}

export interface AcpUsageGroupView {
  name: string;
  description?: string;
  buckets: AcpUsageBucketView[];
}

export interface AcpUsageView {
  agentId: string;
  description?: string;
  groups: AcpUsageGroupView[];
  checkedAt: number;
}


const THINKING_FALLBACK_ORDER: Record<string, readonly string[]> = {
  ultra: ['max', 'xhigh', 'high', 'medium', 'low'],
  max: ['xhigh', 'high', 'medium', 'low'],
  xhigh: ['max', 'high', 'medium', 'low'],
  high: ['medium', 'low'],
  medium: ['low', 'high'],
  low: ['minimal', 'medium'],
  minimal: ['low', 'off'],
  off: ['minimal', 'low'],
};

/**
 * `max` / `off` / `minimal` are platform thinking levels that some ACP agents (such as Antigravity)
 * do not advertise (`low`/`medium`/`high`/`xhigh` only), while others (such as Codex custom models)
 * explicitly advertise `max` or `ultra`. Honor any level directly advertised by `supported` first, and
 * fall back to normalizing platform-only words only when `supported` does not include it.
 */
const PLATFORM_ONLY_THINKING: Record<string, string> = {
  max: 'xhigh',
  off: 'low',
  minimal: 'low',
};

/**
 * 将请求的思考等级对齐到当前模型实际支持的选项；若不在支持列表内则先归一化平台词并按既定降级顺序回退，
 * 仍不匹配时返回 `undefined` 以跳过设置。
 */
export function resolveThinkingValue(
  requested: string,
  supported: readonly AcpOptionChoiceView[],
): string | undefined {
  const trimmed = requested.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const find = (value: string): AcpOptionChoiceView | undefined => {
    const wanted = value.toLowerCase();
    return (
      supported.find((opt) => opt.id === value) ??
      supported.find((opt) => opt.id.toLowerCase() === wanted)
    );
  };
  // No advertised choices: send the normalized word, never a platform-only one blindly.
  if (supported.length === 0) return PLATFORM_ONLY_THINKING[lower] ?? lower;

  const direct = find(lower);
  if (direct) return direct.id;

  const normalized = PLATFORM_ONLY_THINKING[lower] ?? lower;
  const exact = find(normalized);
  if (exact) return exact.id;

  const fallbacks = THINKING_FALLBACK_ORDER[normalized] ?? THINKING_FALLBACK_ORDER[lower] ?? [];
  for (const candidate of fallbacks) {
    const hit = find(candidate) ?? find(PLATFORM_ONLY_THINKING[candidate] ?? candidate);
    if (hit) return hit.id;
  }
  return undefined;
}
