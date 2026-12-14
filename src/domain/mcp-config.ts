import fs from 'node:fs';
import path from 'node:path';
import {
  McpOAuthAuthorizationRequiredError,
  type McpOAuthSettings,
} from '@earendil-works/pi-mcp/oauth';
import { PATHS } from '../config.js';
import type {
  McpConfigFile,
  McpHttpServerConfig,
  McpOAuthConfig,
  McpOAuthStatus,
  McpServerConfig,
  McpServerProtocol,
  McpServerStatus,
  McpStdioServerConfig,
  McpToolDetails,
} from '../contracts/mcp.js';
import { redactMcpSecretText } from './mcp-secrets.js';
import { createLogger } from '../log.js';

export type {
  McpConfigFile,
  McpHttpServerConfig,
  McpOAuthConfig,
  McpOAuthStatus,
  McpServerConfig,
  McpServerProtocol,
  McpServerStatus,
  McpStdioServerConfig,
  McpToolDetails,
};

const log = createLogger('mcp');

export const OAUTH_REQUIRED_MESSAGE =
  '需要 OAuth 授权登录，请在「设置 → MCP 服务」中点击「OAuth 登录」完成授权';

export const DEFAULT_MCP_CALL_TIMEOUT_MS = 30_000;
export const MIN_MCP_CALL_TIMEOUT_MS = 1_000;
export const MAX_MCP_CALL_TIMEOUT_MS = 600_000;
export const DEFAULT_MCP_PROTOCOL: McpServerProtocol = 'auto';
export const VALID_MCP_PROTOCOLS: readonly McpServerProtocol[] = ['auto', '2026-07-28'];

/**
 * Validates and normalizes an optional per-server MCP tool call timeout (in milliseconds).
 * Returns `undefined` when unset (`undefined` or `null`); throws a descriptive error otherwise.
 */
export function normalizeMcpCallTimeoutMs(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(
      `callTimeoutMs 必须是 ${MIN_MCP_CALL_TIMEOUT_MS}–${MAX_MCP_CALL_TIMEOUT_MS} 之间的有限整数（毫秒）`,
    );
  }
  if (value < MIN_MCP_CALL_TIMEOUT_MS || value > MAX_MCP_CALL_TIMEOUT_MS) {
    throw new Error(
      `callTimeoutMs 必须在 ${MIN_MCP_CALL_TIMEOUT_MS}–${MAX_MCP_CALL_TIMEOUT_MS} 毫秒之间（当前为 ${value}）`,
    );
  }
  return value;
}

/**
 * Validates and normalizes an optional MCP protocol setting ('auto' or '2026-07-28').
 * Defaults to 'auto' when unset (`undefined` or `null`); throws a descriptive error otherwise.
 */
export function normalizeMcpProtocol(value: unknown): McpServerProtocol {
  if (value === undefined || value === null) return DEFAULT_MCP_PROTOCOL;
  if (value === 'auto' || value === '2026-07-28') {
    return value;
  }
  const display = typeof value === 'string' ? `"${value}"` : String(value);
  throw new Error(`protocol 只支持 "auto" 或 "2026-07-28"（当前为 ${display}）`);
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

export function toMcpOAuthSettings(oauth?: McpOAuthConfig): McpOAuthSettings {
  if (!oauth) return {};
  let authServerMetadataUrl: URL | undefined;
  if (oauth.authServerMetadataUrl?.trim()) {
    const parsed = new URL(oauth.authServerMetadataUrl.trim());
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname))) {
      throw new Error('authServerMetadataUrl 必须使用 https（或本机回环地址 http）');
    }
    authServerMetadataUrl = parsed;
  }
  return {
    ...(oauth.clientId?.trim() ? { clientId: oauth.clientId.trim() } : {}),
    ...(oauth.clientSecret?.trim() ? { clientSecret: oauth.clientSecret.trim() } : {}),
    ...(typeof oauth.callbackPort === 'number' && Number.isFinite(oauth.callbackPort)
      ? { callbackPort: oauth.callbackPort }
      : {}),
    ...(oauth.callbackUrl?.trim() ? { callbackUrl: oauth.callbackUrl.trim() } : {}),
    ...(oauth.scope?.trim() ? { scope: oauth.scope.trim() } : {}),
    ...(oauth.clientName?.trim() ? { clientName: oauth.clientName.trim() } : {}),
    ...(oauth.clientRegistration ? { clientRegistration: oauth.clientRegistration } : {}),
    ...(authServerMetadataUrl ? { authServerMetadataUrl } : {}),
  };
}

export function formatMcpErrorMessage(
  error: unknown,
  extraSecrets: readonly string[] = [],
): string {
  if (error instanceof McpOAuthAuthorizationRequiredError) {
    return OAUTH_REQUIRED_MESSAGE;
  }
  const raw = error instanceof Error ? error.message : String(error);
  return redactMcpSecretText(raw, extraSecrets);
}

/** Resolves path to mcp.json, respecting PI_MCP_CONFIG_PATH override. */
export function resolveMcpConfigPath(): string {
  if (process.env.PI_MCP_CONFIG_PATH) {
    return path.resolve(process.env.PI_MCP_CONFIG_PATH);
  }
  return PATHS.mcp;
}

/**
 * Reads and parses mcp.json.
 * If the file does not exist or is empty/corrupt, safely returns an empty config.
 */
export function loadMcpConfig(customPath?: string): McpConfigFile {
  const filePath = customPath || resolveMcpConfigPath();
  if (!fs.existsSync(filePath)) {
    return { mcpServers: {} };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return { mcpServers: {} };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { mcpServers: {} };
    }
    return parsed as McpConfigFile;
  } catch (error) {
    log.warn(`reading mcp.json from ${filePath} failed:`, error);
    return { mcpServers: {} };
  }
}

/** Atomically writes mcp.json using a temp file with secure 0o600 permissions. */
export function saveMcpConfig(config: McpConfigFile, customPath?: string): void {
  const filePath = customPath || resolveMcpConfigPath();
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const content = JSON.stringify(config, null, 2) + '\n';
  const tmpPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw error;
  }
}

/** Sanitizes server and tool names to produce valid tool identifiers: mcp_${serverName}_${toolName}. */
export function sanitizeMcpToolName(serverName: string, toolName: string): string {
  const cleanServer = serverName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const cleanTool = toolName.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `mcp_${cleanServer}_${cleanTool}`;
}
