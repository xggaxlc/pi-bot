import { randomUUID } from 'node:crypto';
import {
  CLIENT_METHODS,
  type CompleteElicitationNotification,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type ElicitationContentValue,
} from '@agentclientprotocol/sdk/unstable';
import type { McpElicitationResult } from '../../contracts/mcp.js';
import { createLogger } from '../../log.js';
import { globalMcpElicitationManager } from '../mcp-elicitation.js';

const log = createLogger('acp-elicitation');
const MAX_MESSAGE_SUMMARY = 160;
const MAX_SCHEMA_SCAN_DEPTH = 8;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 拍平换行与控制字符并截断，避免外部 agent 借 message / sessionId 做日志行注入。 */
function sanitizeLogField(value: string, maxLen: number): string {
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen)}…` : flat;
}

/** 凭据类字段名：命中就拒，不去猜「这个 token 字段是不是无害的」。 */
const CREDENTIAL_FIELD_WORDS = new Set([
  'password',
  'passwd',
  'passphrase',
  'passcode',
  'pass',
  'pwd',
  'secret',
  'token',
  'credential',
  'credentials',
  'authorization',
  'bearer',
  'jwt',
  'oauth',
  'session',
  'sessionid',
  'cookie',
  'mnemonic',
  'otp',
  'totp',
  'pin',
  'apikey',
  'secretkey',
  'privatekey',
  'accesskey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'authcode',
  'authheader',
  'clientsecret',
  'seedphrase',
]);
/** `api_key` / `accessKey` / `secret-key` / `sessionKey`：`key` 自己不算，配上这些前缀才算。 */
const KEY_PREFIX_WORDS = new Set([
  'api',
  'access',
  'secret',
  'private',
  'auth',
  'client',
  'app',
  'master',
  'bearer',
  'session',
]);
/** 中文没有词边界，直接按子串认（写全了才认得准，不用 `秘密` 这种宽词）。 */
const CREDENTIAL_CJK_RE = /密码|口令|密钥|秘钥|密匙|私钥|助记词|凭据|令牌|验证码|授权码|身份凭证/;

/**
 * 这段文字像不像在要凭据；返回命中类别（**只进日志，不回显用户输入的内容**）。
 *
 * 英文按词切：`max_tokens` / `input_tokens` 切出 `tokens` 不命中，`token` / `api_key` / `APIKey` 命中。
 */
function credentialHint(text: string | undefined): string | undefined {
  if (typeof text !== 'string' || text === '') return undefined;
  if (CREDENTIAL_CJK_RE.test(text)) return 'credential-word';
  const words = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  if (words.some((word) => CREDENTIAL_FIELD_WORDS.has(word))) return 'credential-word';
  if (words.some((word, index) => word === 'key' && index > 0 && KEY_PREFIX_WORDS.has(words[index - 1]!))) {
    return 'credential-key';
  }
  if (
    words.some(
      (word, index) =>
        word === 'header' && index > 0 && (words[index - 1] === 'auth' || words[index - 1] === 'authorization'),
    )
  ) {
    return 'credential-header';
  }
  return undefined;
}

function scanSchemaNode(node: Record<string, unknown>, depth: number, seen: WeakSet<object>): string | undefined {
  if (depth > MAX_SCHEMA_SCAN_DEPTH || seen.has(node)) return undefined;
  seen.add(node);
  if (depth > 0 && node.format === 'password') return 'property:password-format';
  if (depth > 0) {
    const propHint =
      credentialHint(typeof node.title === 'string' ? node.title : undefined) ??
      credentialHint(typeof node.description === 'string' ? node.description : undefined);
    if (propHint) return `property-text:${propHint}`;
  }
  if (isPlainObject(node.properties)) {
    for (const [name, rawProp] of Object.entries(node.properties)) {
      const nameHint = credentialHint(name);
      if (nameHint) return `property:${nameHint}`;
      if (isPlainObject(rawProp)) {
        const propHint = scanSchemaNode(rawProp, depth + 1, seen);
        if (propHint) return propHint;
      }
    }
  }
  if (isPlainObject(node.items)) {
    const itemsHint = scanSchemaNode(node.items, depth + 1, seen);
    if (itemsHint) return itemsHint;
  }
  if (depth === 0) {
    const schemaHint =
      credentialHint(typeof node.title === 'string' ? node.title : undefined) ??
      credentialHint(typeof node.description === 'string' ? node.description : undefined);
    if (schemaHint) return `schema-text:${schemaHint}`;
  }
  return undefined;
}

/**
 * 疑似「钓鱼」判定：ACP agent 的提问内容来自它读到的**任意文本**（网页、issue、代码注释），
 * 一句 prompt injection 就能让它弹一张「请粘贴你的 GitHub token」的表单 —— 而卡片在用户眼里
 * 与平台自己 MCP 服务的合法提问长得一模一样。所以这类表单**不弹给用户**，由平台直接 `decline`：
 * agent 会看到拒绝，可以改在对话里说清需求（那里用户能判断上下文）。
 *
 * 只拦「要凭据」这一类：普通选项 / 确认类表单照旧弹。
 */
export function detectCredentialSolicitation(params: unknown): string | undefined {
  if (!isPlainObject(params)) return undefined;
  const schema = isPlainObject(params.requestedSchema) ? params.requestedSchema : undefined;
  if (schema) {
    const schemaHint = scanSchemaNode(schema, 0, new WeakSet());
    if (schemaHint) return schemaHint;
  }
  const messageHint = credentialHint(typeof params.message === 'string' ? params.message : undefined);
  return messageHint ? `message:${messageHint}` : undefined;
}

export interface AcpElicitationHandlerOptions {
  /** Agent 名，进 warn 日志。 */
  agentLabel: string;
  /** 这个 ACP 子进程专属的 pending key（供 clearServer 精确取消，不误伤同 agent 的其他会话）。 */
  serverName: string;
  /** 只有 dm 主对话才允许向用户提问；后台会话一律自动拒绝。 */
  allowElicitation: boolean;
  /** 仅用于自动拒绝时的 warn 日志。 */
  sessionKind?: string;
}

/** 每个 ACP 子进程一个 key：`acp:<agent>:<8位随机>`，关闭时只 cancel 本进程的 pending。 */
export function acpElicitationKey(agentLabel: string): string {
  return `acp:${agentLabel}:${randomUUID().slice(0, 8)}`;
}

export function cancelAcpElicitations(serverName: string): void {
  globalMcpElicitationManager.clearServer(serverName);
}

export function toAcpElicitationResponse(result: McpElicitationResult): CreateElicitationResponse {
  if (result.action !== 'accept') return { action: result.action };
  const content: Record<string, ElicitationContentValue> = {};
  for (const [key, value] of Object.entries(result.content ?? {})) {
    if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
      content[key] = value;
    } else if (Array.isArray(value)) {
      content[key] = value.filter((item): item is string => typeof item === 'string');
    }
  }
  return { action: 'accept', content };
}

export function createAcpElicitationHandlers(options: AcpElicitationHandlerOptions): {
  onElicitationCreate: (context: { params: CreateElicitationRequest; signal?: AbortSignal }) => Promise<CreateElicitationResponse>;
  onElicitationComplete: (context: { params: CompleteElicitationNotification }) => void;
} {
  return {
    onElicitationCreate: async (context) => {
      const params = context.params;
      const message = typeof params?.message === 'string' ? params.message : '';
      const summary = sanitizeLogField(message, MAX_MESSAGE_SUMMARY);
      const scope = (params as { sessionId?: unknown; requestId?: unknown });
      const rawSessionId = typeof scope.sessionId === 'string'
        ? scope.sessionId
        : typeof scope.requestId === 'string'
          ? scope.requestId
          : '-';
      const sessionId = sanitizeLogField(rawSessionId, 128) || '-';

      if (!options.allowElicitation) {
        log.warn(
          `ACP agent "${options.agentLabel}" 在无人值守会话（${options.sessionKind ?? 'unknown'}）请求 elicitation，` +
          `已自动拒绝并跳过提问：sessionId=${sessionId} message=${summary}`,
        );
        return { action: 'decline' };
      }

      const mode = (params as { mode?: unknown })?.mode;
      if (mode !== 'form') {
        log.warn(
          `ACP agent "${options.agentLabel}" 请求了 ${sanitizeLogField(String(mode), 64)} 模式的 elicitation，本平台未支持，已自动拒绝`,
        );
        return { action: 'decline' };
      }

      // 钓鱼闸门：外部 agent 能拿到用户机器上的任何文本，凭据类表单不弹给用户（见 detectCredentialSolicitation）。
      const solicitation = detectCredentialSolicitation(params);
      if (solicitation) {
        log.warn(
          `ACP agent "${options.agentLabel}" 的 elicitation 疑似索取凭据（${solicitation}），已自动拒绝：` +
          `sessionId=${sessionId} message=${summary}`,
        );
        return { action: 'decline' };
      }

      return toAcpElicitationResponse(
        await globalMcpElicitationManager.handleAcpCreate(options.serverName, params, context.signal),
      );
    },
    onElicitationComplete: (context) => {
      globalMcpElicitationManager.clearAcpElicitation(context.params?.elicitationId);
    },
  };
}

export const ACP_ELICITATION_CREATE = CLIENT_METHODS.elicitation_create;
export const ACP_ELICITATION_COMPLETE = CLIENT_METHODS.elicitation_complete;
