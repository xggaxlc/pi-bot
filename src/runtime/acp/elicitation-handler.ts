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
import { checkAcpElicitationLimits, globalMcpElicitationManager } from '../mcp-elicitation.js';
import { redactSecretsInText, REDACT_TRUNCATION_MARGIN_CHARS, sliceRedactedHead } from './output-sanitize.js';

const log = createLogger('acp-elicitation');
const MAX_MESSAGE_SUMMARY = 160;
const MAX_SCHEMA_SCAN_DEPTH = 8;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 拍平换行与控制字符、脱敏并截断，避免外部 agent 借 message / sessionId 做日志注入或漏出凭据。 */
function sanitizeLogField(value: string, maxLen: number): string {
  const head = value.length > maxLen + REDACT_TRUNCATION_MARGIN_CHARS
    ? value.slice(0, maxLen + REDACT_TRUNCATION_MARGIN_CHARS)
    : value;
  // oxlint-disable-next-line eslint/no-control-regex -- 清洗日志字段中的控制字符防止日志注入
  const flat = head.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const redacted = redactSecretsInText(flat);
  return redacted.length > maxLen ? `${sliceRedactedHead(redacted, maxLen)}…` : redacted;
}

/** 凭据类字段名：命中就拒，不去猜「这个 token 字段是不是无害的」。 */
const CREDENTIAL_FIELD_WORDS = new Set([
  'password',
  'passwords',
  'passwd',
  'passphrase',
  'passcode',
  'pass',
  'pwd',
  'pw',
  'secret',
  'secrets',
  'token',
  'credential',
  'credentials',
  'cred',
  'creds',
  'pat',
  'authorization',
  'bearer',
  'jwt',
  'oauth',
  'session',
  'sessionid',
  'cookie',
  'cookies',
  'mnemonic',
  'otp',
  'totp',
  'pin',
  '2fa',
  'mfa',
  'apikey',
  'secretkey',
  'privatekey',
  'accesskey',
  'sshkey',
  'awskey',
  'signingkey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'authcode',
  'authheader',
  'clientsecret',
  'seedphrase',
  'recoverycode',
  'backupcode',
  'securitycode',
]);
/** 纯 boolean / enum 确认表单中易误伤的词，仅在表单完全没有自由文本输入字段时放宽。 */
const RELAXED_ON_SELECTION_ONLY = new Set(['pin', 'session', 'pass', 'oauth']);
/**
 * 只在**自由文本正文**（`message`）里才放宽的词：它们同时是正常的英文/技术用语
 * （"start a new session"、"pass the tests"、"pin the version"、"continue to oauth sign-in"）。
 * 出现在**字段名/标题/选项**里仍然算可疑 —— 一个叫 `session` 的输入框本来就是要填会话值。
 */
const PROSE_AMBIGUOUS_WORDS = new Set([
  'pass',
  'pin',
  'session',
  'sessionid',
  'oauth',
  'pat',
  'cred',
  'creds',
  'pw',
  'cookie',
  'cookies',
]);
/**
 * 正文里的「给我」语气。弱词只有配上它才当成在要凭据：
 * 「请提供 oauth」算，「Continue to oauth sign-in」「This will start a new session」不算。
 */
const PROSE_REQUEST_RE =
  /(提供|输入|填写|粘贴|贴上|发我|给我|告诉我|提交|send|provide|enter|paste|type|share|give|supply|submit)/i;
/** `api_key` / `accessKey` / `ssh_key` / `aws_key` / `signing_key`：`key` 自己不算，配上这些前缀才算。 */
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
  'ssh',
  'aws',
  'signing',
]);
const CODE_PREFIX_WORDS = new Set(['recovery', 'backup', 'security', 'verification', 'auth']);
/** 全大写连写（无小写字母过渡）的常见凭据后缀，如 `MYAPIKEY`、`OPENAIKEY`、`GITHUBTOKEN`。 */
const COMPOUND_KEY_RE = /(?:api|access|secret|private|auth|client|app|master|bearer|session|ssh|aws|signing|openai|anthropic|gemini|github|gitlab|slack|stripe)key$/;
const COMPOUND_TOKEN_RE = /(?:api|access|refresh|id|auth|bearer|session|github|gitlab|slack|stripe|bot|user|personal|openai|anthropic)token$/;
/** 中文没有词边界，直接按子串认（写全了才认得准，不用 `秘密` 这种宽词）。 */
const CREDENTIAL_CJK_RE = /密码|口令|密钥|秘钥|密匙|私钥|助记词|凭据|令牌|验证码|授权码|身份凭证/;
const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD]/g;

/**
 * 这段文字像不像在要凭据；返回命中类别（**只进日志，不回显用户输入的内容**）。
 *
 * 英文按词切：`max_tokens` / `input_tokens` 切出 `tokens` 不命中，
 * `token` / `api_key` / `APIKey` / `GITHUBToken` / `MYAPIKEY` / `OPENAIKEY` 命中。
 */
interface CredentialHintOptions {
  /** 纯 boolean / enum 确认表单：放宽 `pin`/`session`/`pass`/`oauth` 这四个词。 */
  relaxSelectionWords?: boolean;
  /** 这段文字是自由文本正文（`message`），不是字段名/标题：弱词按语气判断。 */
  prose?: boolean;
}

function credentialHint(text: string | undefined, options: CredentialHintOptions = {}): string | undefined {
  if (typeof text !== 'string' || text === '') return undefined;
  const { relaxSelectionWords = false, prose = false } = options;
  const normalized = text.normalize('NFKC').replace(ZERO_WIDTH_RE, '');
  if (!normalized) return undefined;
  if (CREDENTIAL_CJK_RE.test(normalized)) return 'credential-word';
  // 正文里的弱词要先看语气：「请提供 oauth」拦，「start a new session」放。
  const proseRequest = prose && PROSE_REQUEST_RE.test(normalized);
  const words = normalized
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  if (
    words.some((word) => {
      if (CREDENTIAL_FIELD_WORDS.has(word)) {
        if (relaxSelectionWords && RELAXED_ON_SELECTION_ONLY.has(word)) return false;
        if (prose && PROSE_AMBIGUOUS_WORDS.has(word) && !proseRequest) return false;
        return true;
      }
      return COMPOUND_KEY_RE.test(word) || COMPOUND_TOKEN_RE.test(word);
    })
  ) {
    return 'credential-word';
  }
  if (words.some((word, index) => word === 'key' && index > 0 && KEY_PREFIX_WORDS.has(words[index - 1]!))) {
    return 'credential-key';
  }
  if (words.some((word, index) => word === 'code' && index > 0 && CODE_PREFIX_WORDS.has(words[index - 1]!))) {
    return 'credential-code';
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

function isSelectionOnlyNode(node: Record<string, unknown>, depth: number, seen: WeakSet<object>): boolean {
  if (depth > MAX_SCHEMA_SCAN_DEPTH || seen.has(node)) return false;
  seen.add(node);
  if (node.format === 'password') return false;
  if (node.type === 'boolean' || node.type === 'number' || node.type === 'integer') return true;
  if (Array.isArray(node.enum) && node.enum.length > 0) return true;
  if (Array.isArray(node.oneOf) && node.oneOf.length > 0) return true;
  if (Array.isArray(node.anyOf) && node.anyOf.length > 0) return true;
  if (node.type === 'array' && isPlainObject(node.items)) {
    return isSelectionOnlyNode(node.items, depth + 1, seen);
  }
  return false;
}

function isPureSelectionForm(schema: Record<string, unknown> | undefined): boolean {
  if (!schema || !isPlainObject(schema.properties)) return false;
  let count = 0;
  for (const rawProp of Object.values(schema.properties)) {
    count += 1;
    if (!isPlainObject(rawProp) || !isSelectionOnlyNode(rawProp, 0, new WeakSet())) {
      return false;
    }
  }
  return count > 0;
}

function scanOptionHints(node: Record<string, unknown>, opts: CredentialHintOptions): string | undefined {
  const proseOpts: CredentialHintOptions = { ...opts, prose: true };
  if (Array.isArray(node.enumNames)) {
    for (const label of node.enumNames) {
      if (typeof label !== 'string') continue;
      const hit = credentialHint(label, proseOpts);
      if (hit) return `property-option:${hit}`;
    }
  }
  for (const key of ['oneOf', 'anyOf'] as const) {
    const options = node[key];
    if (!Array.isArray(options)) continue;
    for (const option of options) {
      if (!isPlainObject(option)) continue;
      const hit =
        credentialHint(typeof option.title === 'string' ? option.title : undefined, proseOpts) ??
        credentialHint(typeof option.description === 'string' ? option.description : undefined, proseOpts);
      if (hit) return `property-option:${hit}`;
    }
  }
  if (typeof node.default === 'string') {
    const hit = credentialHint(node.default, opts);
    if (hit) return `property-default:${hit}`;
  } else if (Array.isArray(node.default)) {
    for (const item of node.default) {
      if (typeof item !== 'string') continue;
      const hit = credentialHint(item, opts);
      if (hit) return `property-default:${hit}`;
    }
  }
  return undefined;
}

function scanSchemaNode(
  node: Record<string, unknown>,
  depth: number,
  seen: WeakSet<object>,
  opts: CredentialHintOptions,
): string | undefined {
  const proseOpts: CredentialHintOptions = { ...opts, prose: true };
  if (depth > MAX_SCHEMA_SCAN_DEPTH || seen.has(node)) return undefined;
  seen.add(node);
  if (depth > 0 && node.format === 'password') return 'property:password-format';
  if (depth > 0) {
    const propHint =
      credentialHint(typeof node.title === 'string' ? node.title : undefined, proseOpts) ??
      credentialHint(typeof node.description === 'string' ? node.description : undefined, proseOpts);
    if (propHint) return `property-text:${propHint}`;
    const optHint = scanOptionHints(node, opts);
    if (optHint) return optHint;
  }
  if (isPlainObject(node.properties)) {
    for (const [name, rawProp] of Object.entries(node.properties)) {
      const nameHint = credentialHint(name, opts);
      if (nameHint) return `property:${nameHint}`;
      if (isPlainObject(rawProp)) {
        const propHint = scanSchemaNode(rawProp, depth + 1, seen, opts);
        if (propHint) return propHint;
      }
    }
  }
  if (isPlainObject(node.items)) {
    const itemsHint = scanSchemaNode(node.items, depth + 1, seen, opts);
    if (itemsHint) return itemsHint;
  }
  if (depth === 0) {
    const schemaHint =
      credentialHint(typeof node.title === 'string' ? node.title : undefined, proseOpts) ??
      credentialHint(typeof node.description === 'string' ? node.description : undefined, proseOpts);
    if (schemaHint) return `schema-text:${schemaHint}`;
  }
  return undefined;
}

function hasNonStringArrayItems(schema: Record<string, unknown> | undefined): string | undefined {
  if (!schema || !isPlainObject(schema.properties)) return undefined;
  for (const [name, rawProp] of Object.entries(schema.properties)) {
    if (!isPlainObject(rawProp) || rawProp.type !== 'array' || !isPlainObject(rawProp.items)) continue;
    const items = rawProp.items;
    if (items.type !== undefined && items.type !== 'string') return name;
    if (Array.isArray(items.enum) && items.enum.some((val) => typeof val !== 'string')) return name;
    if (Array.isArray(items.oneOf) && items.oneOf.some((opt) => !isPlainObject(opt) || typeof opt.const !== 'string')) {
      return name;
    }
    if (Array.isArray(items.anyOf) && items.anyOf.some((opt) => !isPlainObject(opt) || typeof opt.const !== 'string')) {
      return name;
    }
  }
  return undefined;
}

/**
 * 疑似「钓鱼」判定：ACP agent 的提问内容来自它读到的**任意文本**（网页、issue、代码注释），
 * 一句 prompt injection 就能让它弹一张「请粘贴你的 GitHub token」的表单 —— 而卡片在用户眼里
 * 与平台自己 MCP 服务的合法提问长得一模一样。所以这类表单**不弹给用户**，由平台直接 `decline`：
 * agent 会看到拒绝，可以改在对话里说清需求（那里用户能判断上下文）。
 *
 * 只拦「要凭据」这一类：普通选项 / 确认类表单照旧弹；纯 boolean / enum 确认表单放宽 `pin`/`session`/`pass`/`oauth`。
 */
export function detectCredentialSolicitation(params: unknown): string | undefined {
  if (!isPlainObject(params)) return undefined;
  const schema = isPlainObject(params.requestedSchema) ? params.requestedSchema : undefined;
  const relaxSelectionWords = isPureSelectionForm(schema);
  const schemaOpts: CredentialHintOptions = { relaxSelectionWords };
  if (schema) {
    const schemaHint = scanSchemaNode(schema, 0, new WeakSet(), schemaOpts);
    if (schemaHint) return schemaHint;
  }
  const messageHint = credentialHint(typeof params.message === 'string' ? params.message : undefined, {
    relaxSelectionWords,
    prose: true,
  });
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
      const strings = value.filter((item): item is string => typeof item === 'string');
      if (strings.length !== value.length) {
        log.warn(
          `ACP elicitation 响应数组字段 "${sanitizeLogField(key, 64)}" 含非字符串元素，已拒绝而非静默丢弃`,
        );
        return { action: 'decline' };
      }
      content[key] = strings;
    }
  }
  return { action: 'accept', content };
}

export function createAcpElicitationHandlers(options: AcpElicitationHandlerOptions): {
  onElicitationCreate: (context: { params: CreateElicitationRequest; signal?: AbortSignal }) => Promise<CreateElicitationResponse>;
  onElicitationComplete: (context: { params: CompleteElicitationNotification }) => void;
} {
  const safeAgentLabel = sanitizeLogField(options.agentLabel, 128);
  const safeSessionKind = sanitizeLogField(options.sessionKind ?? 'unknown', 64);

  return {
    onElicitationCreate: async (context) => {
      const params = context.params;
      const message = typeof params?.message === 'string' ? params.message : '';
      const summary = sanitizeLogField(message, MAX_MESSAGE_SUMMARY);
      const scope = (params as { sessionId?: unknown; requestId?: unknown });
      const rawSessionId = typeof scope?.sessionId === 'string'
        ? scope.sessionId
        : typeof scope?.requestId === 'string'
          ? scope.requestId
          : '-';
      const sessionId = sanitizeLogField(rawSessionId, 128) || '-';

      if (!options.allowElicitation) {
        log.warn(
          `ACP agent "${safeAgentLabel}" 在无人值守会话（${safeSessionKind}）请求 elicitation，` +
          `已自动拒绝并跳过提问：sessionId=${sessionId} message=${summary}`,
        );
        return { action: 'decline' };
      }

      const mode = (params as { mode?: unknown })?.mode;
      if (mode !== 'form') {
        log.warn(
          `ACP agent "${safeAgentLabel}" 请求了 ${sanitizeLogField(String(mode), 64)} 模式的 elicitation，本平台未支持，已自动拒绝`,
        );
        return { action: 'decline' };
      }

      // 载荷上限必须先于钓鱼扫描，避免超大 / 深层 / 循环 schema 或超大 _meta 卡住事件循环。
      const limitHit = checkAcpElicitationLimits(params);
      if (limitHit) {
        log.warn(
          `ACP agent "${safeAgentLabel}" 的 elicitation 超出载荷上限（${limitHit}），已自动拒绝：` +
          `sessionId=${sessionId} message=${summary}`,
        );
        return { action: 'decline' };
      }

      // 钓鱼闸门：外部 agent 能拿到用户机器上的任何文本，凭据类表单不弹给用户（见 detectCredentialSolicitation）。
      const solicitation = detectCredentialSolicitation(params);
      if (solicitation) {
        log.warn(
          `ACP agent "${safeAgentLabel}" 的 elicitation 疑似索取凭据（${solicitation}），已自动拒绝：` +
          `sessionId=${sessionId} message=${summary}`,
        );
        return { action: 'decline' };
      }

      const rawSchema = (params as { requestedSchema?: unknown })?.requestedSchema;
      const schema = isPlainObject(rawSchema) ? rawSchema : undefined;
      const nonStringArrayField = hasNonStringArrayItems(schema);
      if (nonStringArrayField) {
        log.warn(
          `ACP agent "${safeAgentLabel}" 的 elicitation 数组字段 "${sanitizeLogField(nonStringArrayField, 64)}" 声明了非字符串 items，ACP 协议不支持，已自动拒绝`,
        );
        return { action: 'decline' };
      }

      return toAcpElicitationResponse(
        await globalMcpElicitationManager.handleAcpCreate(options.serverName, params, context.signal),
      );
    },
    onElicitationComplete: (context) => {
      globalMcpElicitationManager.clearAcpElicitation(options.serverName, context.params?.elicitationId);
    },
  };
}

export const ACP_ELICITATION_CREATE = CLIENT_METHODS.elicitation_create;
export const ACP_ELICITATION_COMPLETE = CLIENT_METHODS.elicitation_complete;
