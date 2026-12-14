import type { LocalizedMessage } from '../../../lib/i18n';
import type {
  McpOAuthClientRegistration,
  McpOAuthConfig,
  McpServerInput,
  McpServerProtocol,
  McpServerStatus,
} from '../../../types';

export const ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
export const SECRET_KEY_RE = /(?:api[-_]?key|authorization|token|secret|password|credential)/i;
export const VAR_PLACEHOLDER_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/g;
/** `Bearer` / `Basic` / `Token` / `Digest` 前缀及其后的分隔符。 */
const AUTH_SCHEME_PREFIX_RE = /^(?:bearer|basic|token|digest)(?=\s|:|$)[\s:]*/i;
/**
 * 掩码哨兵：必须与后端 `src/domain/mcp-secrets.ts` 的 `MCP_MASKED_SECRET` **逐字一致**
 * （前端是独立 tsc 工程，无法直接 import 后端常量；`test/mcp-secret-mask.test.ts` 断言两者相等）。
 * P9：换成用户不可能合法输入的形式，避免与真实字面值冲突。
 */
export const MCP_MASKED_SECRET = '__MCP_MASKED_SECRET__';

/** 去掉全部 `${VAR}` 占位符与 auth scheme 前缀，剩下的才是真实字面内容。 */
function stripPlaceholdersAndScheme(value: string): string {
  let rest = value.replace(VAR_PLACEHOLDER_RE, '');
  for (let i = 0; i < 3; i += 1) {
    const next = rest.replace(AUTH_SCHEME_PREFIX_RE, '');
    if (next === rest) break;
    rest = next;
  }
  // 只剩分隔符（如 `${USER}:${PASS}` -> ':'）不算明文内容
  return rest.replace(/^[\s:]+/, '').replace(/[\s:]+$/, '');
}

/**
 * P3：整串都是引用才算“安全”（`Bearer ${TOKEN}`、`${VAR}`）；`Bearer ${TOKEN}-plain` 属于混合值，按明文处理。
 */
function isPlaintextValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === MCP_MASKED_SECRET) return false;
  return stripPlaceholdersAndScheme(trimmed).length > 0;
}

export function parseEnvString(str: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = str.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const k = trimmed.slice(0, eqIdx).trim();
      const v = trimmed.slice(eqIdx + 1).trim();
      if (k) result[k] = v;
    }
  }
  return result;
}

export function stringifyEnv(env?: Record<string, string>): string {
  if (!env) return '';
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

export function parseHeadersString(str: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = str.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx > 0) {
      const k = trimmed.slice(0, colonIdx).trim();
      const v = trimmed.slice(colonIdx + 1).trim();
      if (k) result[k] = v;
    }
  }
  return result;
}

export function stringifyHeaders(headers?: Record<string, string>): string {
  if (!headers) return '';
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

export function hasPlaintextSecretWarning(input: {
  type: 'stdio' | 'sse';
  envStr: string;
  headersStr: string;
  oauthEnabled: boolean;
  oauthClientSecret: string;
}): boolean {
  if (input.type === 'stdio') {
    const env = parseEnvString(input.envStr);
    return Object.entries(env).some(([k, v]) => SECRET_KEY_RE.test(k) && isPlaintextValue(v));
  }
  const headers = parseHeadersString(input.headersStr);
  if (Object.entries(headers).some(([k, v]) => SECRET_KEY_RE.test(k) && isPlaintextValue(v))) {
    return true;
  }
  if (input.oauthEnabled && isPlaintextValue(input.oauthClientSecret)) {
    return true;
  }
  return false;
}

export interface McpFormFields {
  type: 'stdio' | 'sse';
  command: string;
  argsStr: string;
  envStr: string;
  cwd: string;
  url: string;
  headersStr: string;
  callTimeoutMs?: string;
  protocol?: McpServerProtocol;
  oauthEnabled: boolean;
  oauthClientId: string;
  oauthClientSecret: string;
  hasSavedClientSecret?: boolean;
  /**
   * P4：用户是否动过 Client Secret 输入框。已保存（`hasSavedClientSecret`）时，
   * 「未改动」提交哨兵让后端还原，「改成空」提交空串让后端删除。
   */
  oauthClientSecretDirty?: boolean;
  oauthScope: string;
  oauthCallbackUrl: string;
  oauthCallbackPort: string;
  oauthClientRegistration: McpOAuthClientRegistration;
  oauthAuthServerMetadataUrl: string;
}

export function buildMcpFormFieldsFromServer(server?: McpServerStatus | null): McpFormFields {
  const oauth = server?.oauth;
  const isMasked = oauth?.clientSecret === MCP_MASKED_SECRET;
  return {
    type: server?.type ?? 'stdio',
    command: server?.command ?? '',
    argsStr: (server?.args ?? []).join(' '),
    envStr: stringifyEnv(server?.env),
    cwd: server?.cwd ?? '',
    url: server?.url ?? '',
    headersStr: stringifyHeaders(server?.headers),
    callTimeoutMs: server?.callTimeoutMs !== undefined ? String(server.callTimeoutMs) : '',
    protocol: server?.protocol === '2026-07-28' ? '2026-07-28' : 'auto',
    oauthEnabled: Boolean(oauth),
    oauthClientId: oauth?.clientId ?? '',
    oauthClientSecret: isMasked ? '' : (oauth?.clientSecret ?? ''),
    hasSavedClientSecret: isMasked,
    oauthClientSecretDirty: false,
    oauthScope: oauth?.scope ?? '',
    oauthCallbackUrl: oauth?.callbackUrl ?? '',
    oauthCallbackPort: oauth?.callbackPort !== undefined ? String(oauth.callbackPort) : '',
    oauthClientRegistration: oauth?.clientRegistration ?? 'auto',
    oauthAuthServerMetadataUrl: oauth?.authServerMetadataUrl ?? '',
  };
}

export function buildMcpPayloadFromForm(fields: McpFormFields): McpServerInput {
  const payload: McpServerInput = {};
  const rawTimeout = fields.callTimeoutMs?.trim() ?? '';
  if (rawTimeout) {
    const parsedTimeout = Number(rawTimeout);
    if (Number.isFinite(parsedTimeout)) {
      payload.callTimeoutMs = parsedTimeout;
    }
  }
  if (fields.protocol === '2026-07-28') {
    payload.protocol = '2026-07-28';
  }
  if (fields.type === 'stdio') {
    const cmd = fields.command.trim();
    if (cmd) payload.command = cmd;
    if (fields.argsStr.trim()) {
      const matchArgs = fields.argsStr.match(/(?:[^\s"]+|"[^"]*")+/g);
      payload.args = matchArgs
        ? matchArgs.map((a) => a.replace(/^"(.*)"$/, '$1'))
        : fields.argsStr.split(/\s+/).filter(Boolean);
    } else {
      payload.args = [];
    }
    if (fields.envStr.trim()) {
      payload.env = parseEnvString(fields.envStr);
    }
    if (fields.cwd.trim()) {
      payload.cwd = fields.cwd.trim();
    }
    return payload;
  }

  const sseUrl = fields.url.trim();
  if (sseUrl) payload.url = sseUrl;
  if (fields.headersStr.trim()) {
    payload.headers = parseHeadersString(fields.headersStr);
  }
  if (fields.oauthEnabled) {
    const oauthCfg: McpOAuthConfig = {};
    if (fields.oauthClientId.trim()) oauthCfg.clientId = fields.oauthClientId.trim();
    if (fields.oauthClientSecret.trim()) {
      oauthCfg.clientSecret = fields.oauthClientSecret.trim();
    } else if (fields.oauthClientSecretDirty) {
      // 用户主动清空：提交空串，由后端删除已保存的 secret（P4）
      oauthCfg.clientSecret = '';
    } else if (fields.hasSavedClientSecret) {
      oauthCfg.clientSecret = MCP_MASKED_SECRET;
    }
    if (fields.oauthScope.trim()) oauthCfg.scope = fields.oauthScope.trim();
    if (fields.oauthCallbackUrl.trim()) oauthCfg.callbackUrl = fields.oauthCallbackUrl.trim();
    if (fields.oauthCallbackPort.trim()) {
      const parsedPort = Number(fields.oauthCallbackPort.trim());
      if (Number.isInteger(parsedPort)) oauthCfg.callbackPort = parsedPort;
    }
    if (fields.oauthClientRegistration !== 'auto') {
      oauthCfg.clientRegistration = fields.oauthClientRegistration;
    }
    if (fields.oauthAuthServerMetadataUrl.trim()) {
      oauthCfg.authServerMetadataUrl = fields.oauthAuthServerMetadataUrl.trim();
    }
    payload.oauth = oauthCfg;
  }
  return payload;
}

export function buildInitialMcpJson(server: McpServerStatus): string {
  const initialJsonObj: Record<string, unknown> = {};
  const timeoutPart = server.callTimeoutMs !== undefined ? { callTimeoutMs: server.callTimeoutMs } : {};
  const protocolPart = server.protocol === '2026-07-28' ? { protocol: server.protocol } : {};
  if (server.type === 'stdio') {
    initialJsonObj[server.name] = {
      command: server.command,
      args: server.args,
      ...(server.env && Object.keys(server.env).length > 0 ? { env: server.env } : {}),
      ...(server.cwd ? { cwd: server.cwd } : {}),
      ...timeoutPart,
      ...protocolPart,
    };
  } else {
    initialJsonObj[server.name] = {
      url: server.url,
      ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: server.headers } : {}),
      ...(server.oauth ? { oauth: server.oauth } : {}),
      ...timeoutPart,
      ...protocolPart,
    };
  }
  return JSON.stringify(initialJsonObj, null, 2);
}

export type ParsedMcpJsonResult =
  | {
      ok: true;
      targetKey: string;
      type: 'stdio';
      command: string;
      argsStr: string;
      envStr: string;
      cwd: string;
      callTimeoutMs?: number;
      protocol?: McpServerProtocol;
    }
  | {
      ok: true;
      targetKey: string;
      type: 'sse';
      url: string;
      headersStr: string;
      oauth?: McpOAuthConfig;
      callTimeoutMs?: number;
      protocol?: McpServerProtocol;
    }
  | {
      ok: false;
      error: LocalizedMessage;
    };

export function parseMcpJsonPaste(val: string): ParsedMcpJsonResult {
  try {
    const parsed = JSON.parse(val) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: { key: 'mcp.form.errNotObject' } };
    }

    let targetKey = '';
    let targetConfig: Record<string, unknown> | undefined = parsed;

    // Case 1: Wrapped in "mcpServers": { "name": { ... } }
    if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
      const servers = parsed.mcpServers as Record<string, unknown>;
      const keys = Object.keys(servers);
      if (keys.length > 0) {
        targetKey = keys[0];
        const candidate = servers[targetKey];
        targetConfig = candidate && typeof candidate === 'object' && !Array.isArray(candidate)
          ? (candidate as Record<string, unknown>)
          : undefined;
      }
    }
    // Case 2: Wrapped in { "name": { "command": ... } }
    else if (!parsed.command && !parsed.url && Object.keys(parsed).length === 1) {
      const keys = Object.keys(parsed);
      targetKey = keys[0];
      const candidate = parsed[targetKey];
      targetConfig = candidate && typeof candidate === 'object' && !Array.isArray(candidate)
        ? (candidate as Record<string, unknown>)
        : undefined;
    }

    if (!targetConfig) {
      return { ok: false, error: { key: 'mcp.form.errNoServer' } };
    }

    const callTimeoutMs =
      typeof targetConfig.callTimeoutMs === 'number' && Number.isFinite(targetConfig.callTimeoutMs)
        ? targetConfig.callTimeoutMs
        : undefined;
    if (
      targetConfig.protocol !== undefined &&
      targetConfig.protocol !== null &&
      targetConfig.protocol !== 'auto' &&
      targetConfig.protocol !== '2026-07-28'
    ) {
      return { ok: false, error: { key: 'mcp.form.errProtocol' } };
    }
    const protocol: McpServerProtocol | undefined =
      targetConfig.protocol === '2026-07-28'
        ? '2026-07-28'
        : targetConfig.protocol === 'auto' || targetConfig.protocol === null
          ? 'auto'
          : undefined;

    if (typeof targetConfig.command === 'string') {
      return {
        ok: true,
        targetKey,
        type: 'stdio',
        command: targetConfig.command,
        argsStr: Array.isArray(targetConfig.args) ? targetConfig.args.map(String).join(' ') : '',
        envStr:
          targetConfig.env && typeof targetConfig.env === 'object'
            ? stringifyEnv(targetConfig.env as Record<string, string>)
            : '',
        cwd: typeof targetConfig.cwd === 'string' ? targetConfig.cwd : '',
        ...(callTimeoutMs !== undefined ? { callTimeoutMs } : {}),
        ...(protocol !== undefined ? { protocol } : {}),
      };
    }

    if (typeof targetConfig.url === 'string') {
      return {
        ok: true,
        targetKey,
        type: 'sse',
        url: targetConfig.url,
        headersStr:
          targetConfig.headers && typeof targetConfig.headers === 'object'
            ? stringifyHeaders(targetConfig.headers as Record<string, string>)
            : '',
        oauth:
          targetConfig.oauth && typeof targetConfig.oauth === 'object'
            ? (targetConfig.oauth as McpOAuthConfig)
            : undefined,
        ...(callTimeoutMs !== undefined ? { callTimeoutMs } : {}),
        ...(protocol !== undefined ? { protocol } : {}),
      };
    }

    return { ok: false, error: { key: 'mcp.form.errNoCmdOrUrl' } };
  } catch {
    return { ok: false, error: { key: 'mcp.form.errInvalidJson' } };
  }
}
