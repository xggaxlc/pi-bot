export type AcpPermissionMode = 'auto_allow' | 'read_only' | 'deny_all';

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
