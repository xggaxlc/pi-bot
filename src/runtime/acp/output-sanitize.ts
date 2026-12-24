/**
 * ACP 工具输出脱敏：防止 `extractToolUpdateOutput` 摘要与兜底 JSON.stringify 把图片 base64
 * 原文写进会话条目或 SSE 流。覆盖数组/对象/双重包装 content、未知块、data 字段与字符串形态。
 *
 * 第二类脱敏（A6）是**纯文本**的密钥脱敏：`redactSecretsInText` / `sanitizeStderrTail`。它面向 stderr 尾部、
 * 协议帧日志这类「不是 JSON、只是别人吐出来的字符串」——外部 CLI 会把 `Authorization: Bearer …`、登录链接、
 * `?token=…` 原样写进 stderr，而这些字符串以前直接进错误消息与日志文件。
 */

const IMAGE_DATA_URI_RE = /data:(image\/[a-zA-Z0-9.+-]+);base64,[A-Za-z0-9+/=_\r\n-]{24,}/gi;
const IMAGE_BASE64_MAGIC_RE = /(^|[^A-Za-z0-9+/=])((?:iVBORw0KGgo|\/9j\/|R0lGOD[lh]|UklGR)[A-Za-z0-9+/=\r\n]{24,})/g;
const LONG_BASE64_BLOB_RE = /(^|[^A-Za-z0-9+/=])([A-Za-z0-9+/]{256,}={0,2})(?=$|[^A-Za-z0-9+/=])/g;
const PURE_BASE64_RE = /^[A-Za-z0-9+/=\r\n_-]+$/;
const DATA_FIELD_KEYS = new Set(['data', 'dataBase64', 'imageBase64', 'base64']);
const MIN_DATA_FIELD_BASE64_CHARS = 128;
const MAX_SANITIZE_DEPTH = 16;

export function formatImageBlockPlaceholder(mimeType: unknown): string {
  const mime = typeof mimeType === 'string' && mimeType.trim() ? mimeType.trim() : '';
  return `[图片${mime ? ` (${mime})` : ''}]`;
}

function inferImageMimeFromPrefix(sample: string): string {
  if (sample.startsWith('iVBORw0KGgo')) return 'image/png';
  if (sample.startsWith('/9j/')) return 'image/jpeg';
  if (sample.startsWith('R0lGOD')) return 'image/gif';
  if (sample.startsWith('UklGR')) return 'image/webp';
  return '';
}

function isImageMime(mimeType: unknown): boolean {
  return typeof mimeType === 'string' && /^image\//i.test(mimeType.trim());
}

/** 对字符串中的 data:image URI、常见图片 base64 魔数及超长 base64 连续串做占位折叠。 */
export function redactBase64InString(input: string): string {
  if (!input) return input;
  let out = input.replace(IMAGE_DATA_URI_RE, (_m, mime: string) => formatImageBlockPlaceholder(mime.toLowerCase()));
  out = out.replace(IMAGE_BASE64_MAGIC_RE, (_m, prefix: string, payload: string) => {
    const mime = inferImageMimeFromPrefix(payload);
    return `${prefix}${formatImageBlockPlaceholder(mime)}`;
  });
  out = out.replace(LONG_BASE64_BLOB_RE, (_m, prefix: string, payload: string) => {
    return `${prefix}[已省略 base64 数据 (${payload.length} 字符)]`;
  });
  return out;
}

function isSuspiciousDataFieldValue(value: string, mimeType: unknown): boolean {
  if (isImageMime(mimeType) && value.length >= 16 && PURE_BASE64_RE.test(value)) return true;
  if (value.length >= MIN_DATA_FIELD_BASE64_CHARS && PURE_BASE64_RE.test(value)) return true;
  return redactBase64InString(value) !== value;
}

/** 递归脱敏任意 rawOutput 结构：折叠所有 type:'image' 与疑似 base64 的 data 字段。 */
export function sanitizeRawOutputValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const next = redactBase64InString(value);
    return { value: next, changed: next !== value };
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return { value, changed: false };
  }
  if (depth > MAX_SANITIZE_DEPTH) {
    return { value: '[内容层级过深，已省略]', changed: true };
  }
  if (seen.has(value)) {
    return { value: '[循环引用]', changed: true };
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((item) => {
        const res = sanitizeRawOutputValue(item, depth + 1, seen);
        if (res.changed) changed = true;
        return res.value;
      });
      return { value: out, changed };
    }
    const rec = value as Record<string, unknown>;
    if (rec.type === 'image') {
      return { value: formatImageBlockPlaceholder(rec.mimeType), changed: true };
    }
    let changed = false;
    const out = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      let nextVal: unknown;
      if (DATA_FIELD_KEYS.has(k) && typeof v === 'string' && isSuspiciousDataFieldValue(v, rec.mimeType)) {
        nextVal = isImageMime(rec.mimeType)
          ? formatImageBlockPlaceholder(rec.mimeType)
          : `[已省略数据 (${v.length} 字符)]`;
        changed = true;
      } else {
        const res = sanitizeRawOutputValue(v, depth + 1, seen);
        nextVal = res.value;
        if (res.changed) changed = true;
      }
      Object.defineProperty(out, k, {
        value: nextVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { value: out, changed };
  } finally {
    seen.delete(value);
  }
}

export function extractContentBlockSummary(item: unknown, depth = 0): string | undefined {
  if (depth > MAX_SANITIZE_DEPTH || !item || typeof item !== 'object' || Array.isArray(item)) return undefined;
  const rec = item as { type?: unknown; text?: unknown; mimeType?: unknown; content?: unknown };
  if (rec.type === 'text' && typeof rec.text === 'string') {
    return redactBase64InString(rec.text);
  }
  if (rec.type === 'image') {
    return formatImageBlockPlaceholder(rec.mimeType);
  }
  if (rec.type === 'content' && rec.content !== undefined) {
    if (Array.isArray(rec.content)) {
      return extractContentBlocksSummary(rec.content, depth + 1);
    }
    return extractContentBlockSummary(rec.content, depth + 1);
  }
  return undefined;
}

export function extractContentBlocksSummary(blocks: unknown[], depth = 0): string | undefined {
  if (depth > MAX_SANITIZE_DEPTH || blocks.length === 0) return undefined;
  const parts: string[] = [];
  for (const item of blocks) {
    const part = extractContentBlockSummary(item, depth);
    if (part === undefined) return undefined;
    if (part) parts.push(part);
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

export function extractRawOutputSummary(raw: unknown, depth = 0): string | undefined {
  if (depth > MAX_SANITIZE_DEPTH || raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) return extractContentBlocksSummary(raw, depth);
  if (typeof raw !== 'object') return undefined;
  const direct = extractContentBlockSummary(raw, depth);
  if (direct !== undefined) return direct;
  const rec = raw as { content?: unknown };
  if (Array.isArray(rec.content)) return extractContentBlocksSummary(rec.content, depth + 1);
  if (rec.content && typeof rec.content === 'object') return extractRawOutputSummary(rec.content, depth + 1);
  return undefined;
}

/** `redactSecretsInText` 的占位符：日志里要一眼看出「这里原本有个密钥」，而不是以为文档被啃了一块。 */
export const REDACTED = '[已脱敏]';
/** 授权/登录链接整段折叠成一个标记 + 原 host（host 通常无害，保留它才好定位是哪个平台）。 */
export const REDACTED_AUTH_URL = '[已脱敏授权链接]';
/** stderr 保留尾部的上限：够看到错误的最后一段，又不至于把整份 verbose 日志塞进错误消息。 */
export const MAX_STDERR_TAIL_CHARS = 8192;
/** 截断前多留的脱敏余量：避免切点把 `Bearer ` / `sk-` / key 前缀切断导致明文漏脱敏。 */
export const REDACT_TRUNCATION_MARGIN_CHARS = 256;

/** `Bearer <token>`：`Authorization` 头被整行打印时的最常见形态。 */
const BEARER_RE = /(\bBearer\s+)([A-Za-z0-9\-._~+/]{8,}=*)/gi;
/** 各家的密钥前缀：认得出前缀就能只脱敏那一段，不误伤同一行的其它内容。 */
const SECRET_TOKEN_RES: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{16,})/g,
  /\bxox[abposr]-[A-Za-z0-9-]{8,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{12,}/g,
  // JWT：header.payload.signature 三段 base64url，第一段几乎永远是 `eyJ`。
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];
/**
 * 下面三条 key/value 规则（头部 / Cookie / 通用 key）共用的前缀字符类：空白、JSON/代码的括号，以及**引号**。
 * 引号必须算进去 —— 协议帧是 JSON，`{"x-api-key":"…"}` 这种形态最常见，只认「空白后面的裸 key」
 * 等于把 JSON 化的头部整条放过。
 */
/**
 * 凭据头：值只吃到空白/引号为止 —— 后面同一行的人话（`rejected`、路径）要留着才好定位。认证方案（`Bearer` /
 * `Basic`）保留：它决定了「重启后要不要重新登录」，比裸占位符有用。开头/结尾的引号留在原处，`raw` 档里那些
 * JSON 帧折完还是看得懂的结构。
 */
const AUTH_HEADER_RE =
  /(^|[\s,;{(["'])((?:proxy-)?authorization|x-api-key|x-auth-token|api-key)("?\s*[:=]\s*"?)("?)(?:(bearer|basic|token)\s+)?[^\s,;\r\n"]*/gi;
/** Cookie 头是一串 `a=1; b=2`，只脱一个等于没脱：整段吃到行尾。 */
const COOKIE_HEADER_RE = /(^|[\s,;{(["'])((?:set-cookie|cookie)"?\s*[:=]\s*"?)[^\r\n"]*/gi;
/**
 * `key=value` 形态：只吃掉紧跟的一个 token，避免把整行人话涂掉。
 *
 * key 名放宽到「带前缀/后缀的写法」（`OPENAI_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`x-access-token`）。
 * 注：ACP `session/new` 下发的 MCP `env` / `headers` 在协议上是 `[{ "name": ..., "value": ... }]` 数组形态，
 * 由下面的 `JSON_NAME_VALUE_RE` / `JSON_VALUE_NAME_RE` 处理；`args` 里的 `--<flag>` 由 CLI 参数规则处理。
 * 前缀段有上界（`{0,3}`）避免嵌套量词在长行上回溯；值遇到引号就停，JSON 帧折完仍是能看懂的结构；
 * `max_tokens` / `input_tokens` 这类用量字段不会被误伤（`token` 后面跟着 `s` 就交不出 `[:=]`）。
 */
const KV_SECRET_RE =
  /(^|[\s,;{(["'])((?:[A-Za-z0-9]{1,24}[_-]){0,3}(?:api[_-]?key|apikey|access[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|secret|token|password|passwd|credentials?))("?\s*[:=]\s*"?)([^\s,;"']{4,})/gi;
/** ACP env/headers 数组形态与 CLI 参数名共用的敏感名判定（忽略大小写，按驼峰与分隔符切词）。 */
const SENSITIVE_NAME_RE =
  /(?:^|[^a-z0-9])(?:api[-_]?key|apikey|access[-_]?key|accesskey|private[-_]?key|privatekey|client[-_]?secret|clientsecret|auth[-_]?token|authtoken|access[-_]?token|accesstoken|refresh[-_]?token|refreshtoken|id[-_]?token|idtoken|session[-_]?id|sessionid|authorization|cookie|credential|credentials|password|passwd|pwd|secret|token|bearer|jwt|session|auth|key)(?:$|[^a-z0-9])/i;
/** ACP `{ "name": "<k>", "value": "<v>" }`（覆盖截断行末尾无闭合引号的场景）。 */
const JSON_NAME_VALUE_RE =
  /("name"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"value"\s*:\s*")((?:[^"\\]|\\.)*)("|$)/gi;
const JSON_VALUE_NAME_RE =
  /("value"\s*:\s*")((?:[^"\\]|\\.)*)("\s*,\s*"name"\s*:\s*"((?:[^"\\]|\\.)*)")/gi;
/** JSON 字符串数组形态的 CLI 敏感参数：`["--token","<val>"]`。 */
const JSON_CLI_SECRET_ARG_RE =
  /("--([A-Za-z0-9][A-Za-z0-9._-]{0,63})"\s*,\s*")((?:[^"\\]|\\.)+)("|$)/g;
/** 命令行或 JSON 字符串里的 CLI 敏感参数：`--token <val>` / `--api-key=<val>`。 */
const CLI_SECRET_FLAG_RE =
  /(^|[\s"'(\[,{])(--([A-Za-z0-9][A-Za-z0-9._-]{0,63}))(=|\s+)(?:(\[已脱敏\])|"((?:[^"\\]|\\.)+)"|'([^']+)'|([^\s"',;)\]}]+))/g;

function isSensitiveSecretName(rawName: string): boolean {
  if (!rawName) return false;
  const expanded = rawName
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return SENSITIVE_NAME_RE.test(expanded);
}

function redactPairValue(rawValue: string): string {
  if (rawValue === '' || rawValue === REDACTED) return rawValue;
  const schemeMatch = /^(bearer|basic|token)(\s+)/i.exec(rawValue);
  if (schemeMatch) return `${schemeMatch[1]}${schemeMatch[2]}${REDACTED}`;
  return REDACTED;
}
/** URL 查询串里的凭据参数（`?token=…` / `&access_token=…`）。 */
const URL_SECRET_PARAM_RE =
  /([?&](?:access_token|refresh_token|id_token|token|api_key|apikey|key|secret|client_secret|password|passwd|signature|sig|x-amz-signature|x-amz-credential|code)=)([^&#\s"'<>]+)/gi;
/** 登录 / 授权 / 设备码链接：路径或查询串一整条都不进日志。 */
const AUTH_URL_RE =
  /https?:\/\/[^\s"'<>()\]]*(?:oauth|authorize|authorization|device[-_]?code|\/login|\/signin|\/auth\b|\/sso)[^\s"'<>()\]]*/gi;

function redactAuthUrl(match: string): string {
  try {
    const url = new URL(match);
    return `${url.protocol}//${url.host}${REDACTED_AUTH_URL}`;
  } catch {
    return REDACTED_AUTH_URL;
  }
}

/**
 * 通用纯文本脱敏：Bearer / 各家前缀密钥 / JWT / Authorization·Cookie 头 / URL 里的凭据参数 / 登录链接 /
 * 超长 base64 与 data: URI。**幂等**（已脱敏的文本再过一遍不变），所以 stderr 尾部与协议帧可以重复过。
 *
 * 故意不覆盖的形态（宁可留一点噪声，也不要为了万无一失把人话涂光）：裸随机串（没有已知前缀的 32 位 hex）、
 * 私钥正文（PEM 是分行的，脱敏后反而更难判断是谁的 key）、以及不带 `=` 的 `?token` 之外的散文式提及。
 */
export function redactSecretsInText(input: string): string {
  if (!input) return input;
  let out = input.replace(BEARER_RE, (_m, prefix: string) => `${prefix}${REDACTED}`);
  // 链接先折叠：整段 URL 都被替换掉，后面就不会再对着它的查询串各脱一半。
  out = out.replace(AUTH_URL_RE, (match) => redactAuthUrl(match));
  for (const re of SECRET_TOKEN_RES) out = out.replace(re, REDACTED);
  out = out.replace(
    AUTH_HEADER_RE,
    (_m, prefix: string, key: string, sep: string, quote: string, scheme?: string) =>
      `${prefix}${key}${sep}${quote}${scheme ? `${scheme} ` : ''}${REDACTED}`,
  );
  out = out.replace(COOKIE_HEADER_RE, (_m, prefix: string, key: string) => `${prefix}${key}${REDACTED}`);
  // 分隔符（`=` / JSON 的 `":"`）原样保留：日志折完还看得出字段名与值的边界。
  out = out.replace(
    KV_SECRET_RE,
    (_m, prefix: string, key: string, sep: string) => `${prefix}${key}${sep}${REDACTED}`,
  );
  out = out.replace(URL_SECRET_PARAM_RE, (_m, prefix: string) => `${prefix}${REDACTED}`);
  out = out.replace(JSON_NAME_VALUE_RE, (m, prefix: string, name: string, value: string, suffix: string) =>
    isSensitiveSecretName(name) ? `${prefix}${redactPairValue(value)}${suffix}` : m,
  );
  out = out.replace(JSON_VALUE_NAME_RE, (m, prefix: string, value: string, suffix: string, name: string) =>
    isSensitiveSecretName(name) ? `${prefix}${redactPairValue(value)}${suffix}` : m,
  );
  out = out.replace(JSON_CLI_SECRET_ARG_RE, (m, prefix: string, flag: string, value: string, suffix: string) => {
    if (!isSensitiveSecretName(flag) || value === REDACTED || /^--[A-Za-z][A-Za-z0-9_-]*$/.test(value)) return m;
    return `${prefix}${REDACTED}${suffix}`;
  });
  out = out.replace(
    CLI_SECRET_FLAG_RE,
    (m, lead: string, flagToken: string, flag: string, sep: string, alreadyRedacted?: string, dq?: string, sq?: string, bare?: string) => {
      if (alreadyRedacted || !isSensitiveSecretName(flag)) return m;
      const val = dq ?? sq ?? bare ?? '';
      if (!val || val === REDACTED || /^--[A-Za-z][A-Za-z0-9_-]*$/.test(val)) return m;
      if (dq !== undefined) return `${lead}${flagToken}${sep}"${REDACTED}"`;
      if (sq !== undefined) return `${lead}${flagToken}${sep}'${REDACTED}'`;
      return `${lead}${flagToken}${sep}${REDACTED}`;
    },
  );
  return redactBase64InString(out);
}

/** 脱敏后按头部截断：避免切点落在 `[已脱敏]` 中间。 */
export function sliceRedactedHead(text: string, maxChars: number): string {
  const limit = Math.max(1, Math.floor(maxChars));
  if (text.length <= limit) return text;
  let end = limit;
  const markStart = text.lastIndexOf(REDACTED, end - 1);
  if (markStart !== -1 && markStart + REDACTED.length > end) end = markStart;
  return text.slice(0, end);
}

/** 脱敏后按尾部截断：避免切点落在 `[已脱敏]` 中间。 */
export function sliceRedactedTail(text: string, maxChars: number): string {
  const limit = Math.max(1, Math.floor(maxChars));
  if (text.length <= limit) return text;
  let start = text.length - limit;
  const markStart = text.lastIndexOf(REDACTED, start);
  if (markStart !== -1 && markStart < start && markStart + REDACTED.length > start) {
    start = markStart + REDACTED.length;
  }
  return text.slice(start);
}

/**
 * stderr 尾部：先取 `maxChars + REDACT_TRUNCATION_MARGIN_CHARS` 窗口脱敏，再按尾部截到 `maxChars`。
 * 这样既不会对 10MB 日志全量跑正则，也不会把边界上的 `Bearer ` / `sk-` 前缀切掉导致明文漏脱敏。
 */
export function sanitizeStderrTail(text: string, maxChars: number = MAX_STDERR_TAIL_CHARS): string {
  const limit = Math.max(1, Math.floor(maxChars));
  const windowLimit = limit + REDACT_TRUNCATION_MARGIN_CHARS;
  const tailWindow = text.length > windowLimit ? text.slice(-windowLimit) : text;
  const redacted = redactSecretsInText(tailWindow).trim();
  return sliceRedactedTail(redacted, limit).trim();
}

export function sanitizeToolOutputString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const sanitized = sanitizeRawOutputValue(parsed);
      if (sanitized.changed) {
        return JSON.stringify(sanitized.value, null, 2);
      }
      return raw;
    } catch {
      // 不是合法 JSON，退回普通字符串正则折叠。
    }
  }
  return redactBase64InString(raw);
}
