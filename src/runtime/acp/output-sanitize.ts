/**
 * ACP 工具输出脱敏：防止 `extractToolUpdateOutput` 摘要与兜底 JSON.stringify 把图片 base64
 * 原文写进会话条目或 SSE 流。覆盖数组/对象/双重包装 content、未知块、data 字段与字符串形态。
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
