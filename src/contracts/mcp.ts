export type McpOAuthClientRegistration = 'auto' | 'dcr' | 'cimd';

/** MCP handshake/transport protocol mode. Default 'auto' negotiates initialize first; '2026-07-28' skips initialize and uses stateless server/discover. */
export type McpServerProtocol = 'auto' | '2026-07-28';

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
  protocol?: McpServerProtocol;
}

export interface McpHttpServerConfig {
  url: string;
  headers?: Record<string, string>;
  oauth?: McpOAuthConfig;
  enabled?: boolean;
  callTimeoutMs?: number;
  protocol?: McpServerProtocol;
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
  protocol?: McpServerProtocol;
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
  protocol?: McpServerProtocol;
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

export type McpElicitationPropertyType = 'string' | 'boolean' | 'number' | 'integer' | 'array';

export type McpElicitationValue = string | number | boolean;

export interface McpElicitationEnumOption {
  const: McpElicitationValue;
  title?: string;
}

export interface McpElicitationPropertySchema {
  type?: McpElicitationPropertyType;
  title?: string;
  description?: string;
  default?: McpElicitationValue | McpElicitationValue[];
  enum?: McpElicitationValue[];
  enumNames?: string[];
  oneOf?: McpElicitationEnumOption[];
  anyOf?: McpElicitationEnumOption[];
  items?: McpElicitationPropertySchema;
  minItems?: number;
  maxItems?: number;
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

export interface McpElicitationRequestedSchema {
  type: 'object';
  properties: Record<string, McpElicitationPropertySchema>;
  required?: string[];
}

export type McpElicitationAction = 'accept' | 'decline' | 'cancel';

export interface McpElicitationRequest {
  id: string;
  serverName: string;
  message: string;
  requestedSchema?: McpElicitationRequestedSchema;
  _meta?: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
  /** Server clock at snapshot time (set by listPending); lets clients compare expiresAt without trusting browser time. */
  serverNow?: number;
}

export interface McpElicitationDecisionInput {
  action: McpElicitationAction;
  content?: Record<string, unknown>;
}

export interface McpElicitationResult {
  action: McpElicitationAction;
  content?: Record<string, unknown>;
}
