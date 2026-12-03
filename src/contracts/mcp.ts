export type McpOAuthClientRegistration = 'auto' | 'dcr' | 'cimd';

export interface McpOAuthConfig {
  clientId?: string;
  clientSecret?: string;
  callbackPort?: number;
  callbackUrl?: string;
  scope?: string;
  clientName?: string;
  clientRegistration?: McpOAuthClientRegistration;
  authServerMetadataUrl?: string;
}

export interface McpOAuthStatus {
  enabled: boolean;
  authorized: boolean;
  expiresAt?: number;
  hasRefreshToken?: boolean;
  scope?: string;
  needsSignIn?: boolean;
}

export interface McpStdioServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  enabled?: boolean;
  callTimeoutMs?: number;
}

export interface McpHttpServerConfig {
  url: string;
  headers?: Record<string, string>;
  oauth?: McpOAuthConfig;
  enabled?: boolean;
  callTimeoutMs?: number;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface McpConfigFile {
  mcpServers?: Record<string, McpServerConfig>;
  [key: string]: unknown;
}

export interface McpServerStatus {
  name: string;
  type: 'stdio' | 'sse';
  enabled?: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  oauth?: McpOAuthConfig;
  oauthStatus?: McpOAuthStatus;
  callTimeoutMs?: number;
  connected: boolean;
  error?: string;
  tools: Array<{ name: string; description?: string }>;
}

export interface McpServerInput {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  oauth?: McpOAuthConfig;
  enabled?: boolean;
  callTimeoutMs?: number;
}

export type McpOAuthStartResult =
  | { status: 'authorized'; serverStatus: McpServerStatus }
  | {
      status: 'pending';
      attemptId: string;
      authorizationUrl: string;
      redirectUrl: string;
      expiresAt: number;
    };

export interface McpOAuthAttemptView {
  attemptId: string;
  serverName: string;
  status: 'pending' | 'authorized' | 'error' | 'cancelled';
  authorizationUrl?: string;
  redirectUrl?: string;
  error?: string;
  serverStatus?: McpServerStatus;
}

export interface McpToolDetails {
  server: string;
  tool: string;
  isError: boolean;
  error?: string;
}
