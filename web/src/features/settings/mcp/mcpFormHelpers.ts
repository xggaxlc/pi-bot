import type {
  McpOAuthClientRegistration,
  McpOAuthConfig,
  McpServerInput,
  McpServerStatus,
} from '../../../types';

export const ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
export const SECRET_KEY_RE = /(?:api[-_]?key|authorization|token|secret|password|credential)/i;
export const VAR_PLACEHOLDER_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;
export const MCP_MASKED_SECRET = '••••••••';

function isPlaintextValue(value: string): boolean {
  const trimmed = value.trim();
  return Boolean(trimmed) && trimmed !== MCP_MASKED_SECRET && !VAR_PLACEHOLDER_RE.test(trimmed);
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
  oauthEnabled: boolean;
  oauthClientId: string;
  oauthClientSecret: string;
  hasSavedClientSecret?: boolean;
  oauthScope: string;
  oauthCallbackUrl: string;
  oauthCallbackPort: string;
  oauthClientRegistration: McpOAuthClientRegistration;
  oauthAuthServerMetadataUrl: string;
}

export function buildMcpPayloadFromForm(fields: McpFormFields): McpServerInput {
  const payload: McpServerInput = {};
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
  if (server.type === 'stdio') {
    initialJsonObj[server.name] = {
      command: server.command,
      args: server.args,
      ...(server.env && Object.keys(server.env).length > 0 ? { env: server.env } : {}),
      ...(server.cwd ? { cwd: server.cwd } : {}),
    };
  } else {
    initialJsonObj[server.name] = {
      url: server.url,
      ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: server.headers } : {}),
      ...(server.oauth ? { oauth: server.oauth } : {}),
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
    }
  | {
      ok: true;
      targetKey: string;
      type: 'sse';
      url: string;
      headersStr: string;
      oauth?: McpOAuthConfig;
    }
  | {
      ok: false;
      error: string;
    };

export function parseMcpJsonPaste(val: string): ParsedMcpJsonResult {
  try {
    const parsed = JSON.parse(val) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: '请输入有效的 JSON 对象' };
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
      return { ok: false, error: '未识别到有效的 MCP 服务配置对象' };
    }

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
      };
    }

    return { ok: false, error: 'JSON 中未包含有效的 command 或 url 字段' };
  } catch {
    return { ok: false, error: 'JSON 格式有误，请检查括号与引号' };
  }
}
