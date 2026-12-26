// 写请求的统一闸门（G-1，D132）：挂在 app 层，所有 POST / PUT / PATCH / DELETE 先过这里。
// GET / HEAD / OPTIONS（含 SSE 的 GET /api/events）直接放行，不受影响。
//
// 1. Origin：没有 Origin（curl、CLI 等非浏览器调用）放行；Origin 的 host:port 与请求的 Host 头
//    一致放行；命中白名单放行；其余（含 `Origin: null`）一律 403。比较前两边都按 URL 规范化：小写、默认端口
//    （http 80 / https 443）省略、IPv6 带方括号。不认任何 IP / 网段 / localhost 特例。
// 2. Content-Type：带请求体的写请求只收 `application/json`（允许 charset 等参数），否则 415。
//    例外：`POST /api/bots/transfer/preview` 与 `POST /api/kernel-plugins/import` 收 `multipart/form-data`，
//    `POST /api/bots/:id/uploads/stage` 收 `application/octet-stream`（流式暂存上传，见 routes/threads.ts），
//    `POST /oauth/token` 与 `POST /oauth/revoke` 收 `application/x-www-form-urlencoded`（OAuth 2.1 协议要求）。
//    发消息接口只收 JSON。
//    没有请求体的写请求（Content-Length: 0、无 Content-Type）不看类型。
import type { MiddlewareHandler } from 'hono';
import { createLogger } from '../log.js';

const log = createLogger('write-guard');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

import { PLUGIN_WEBHOOK_PATH } from '../runtime/auth-service.js';

/** Authenticated external webhook ingress: carries no browser cookies/same-origin headers; verified by secret/HMAC inside handler. */
export const WEBHOOK_INGRESS_ROUTE = /^\/api\/webhooks\/in\/[^/]+$/;

/** 收 multipart 的写接口：方法 + 路径。新增上传接口在这里登记，不要放宽成全局。 */
const MULTIPART_ROUTES: Array<{ method: string; path: RegExp }> = [
  // Bot 批量导入的预览：上传迁移包（zip）。提交是 JSON，不在这里。
  { method: 'POST', path: /^\/api\/bots\/transfer\/preview$/ },
  // 内核插件 zip 导入：只写入草稿并做静态校验，发布仍需单独的 creator/apply JSON 请求。
  { method: 'POST', path: /^\/api\/kernel-plugins\/import$/ },
];

/**
 * 浏览器扩展登录签发接口：来源是 `chrome-extension://<id>`，不是 http(s)，`normalizeOrigin` 会直接判非法。
 * 只对这一条路由认扩展来源，且只认 32 位 Chrome 扩展 ID 形状——该接口自带密码校验与登录限流、
 * 只签发浏览器资产令牌（不下发 Cookie），所以放行扩展 Origin 不削弱 CSRF 语义。
 */
const BROWSER_PAIR_ROUTE = /^\/api\/auth\/browser-pair$/;
const CHROME_EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;

/** 收流式二进制直传（application/octet-stream）的写接口。 */
const STREAM_UPLOAD_ROUTES: Array<{ method: string; path: RegExp }> = [
  { method: 'POST', path: /^\/api\/bots\/[^/]+\/uploads\/stage$/ },
];

/** OAuth 2.1 协议端点（RFC 6749 / RFC 7009）强制使用 application/x-www-form-urlencoded。 */
const FORM_URLENCODED_ROUTES: Array<{ method: string; path: RegExp }> = [
  { method: 'POST', path: /^\/oauth\/token$/ },
  { method: 'POST', path: /^\/oauth\/revoke$/ },
];

export interface WriteGuardOptions {
  /** 额外允许的来源（完整 origin，如 `https://bot-host.example.ts.net`），默认空。 */
  allowedOrigins?: readonly string[];
}

/** `scheme://host[:port]`，小写、默认端口省略；不是合法 http(s) origin 返回 null。 */
export function normalizeOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  return `${url.protocol}//${url.host}`;
}

/** Host 头按 Origin 的 scheme 规范化成 `host[:port]`；带路径、userinfo 等杂质的 Host 返回 null。 */
function normalizeHost(host: string, protocol: string): string | null {
  const raw = host.trim();
  if (!raw || /[\s/\\@?#]/.test(raw)) return null;
  try {
    return new URL(`${protocol}//${raw}`).host;
  } catch {
    return null;
  }
}

/**
 * 解析 `PI_BOT_ALLOWED_ORIGINS`（逗号或空白分隔）并自动并入 `PI_BOT_PUBLIC_ORIGIN`（合法 http(s) origin）。
 * 仅配 `PI_BOT_PUBLIC_ORIGIN` 且反代改写内网 `Host` 时，同意页等浏览器写请求仍可同源通过 `writeGuard`。
 */
export function parseAllowedOrigins(raw: string | undefined, publicOrigin?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const append = (value: string, label: string) => {
    const normalized = normalizeOrigin(value);
    if (normalized) {
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    } else {
      log.warn(`${label} 忽略非法项：${value}`);
    }
  };
  if (raw) {
    for (const item of raw.split(/[\s,]+/)) {
      if (item) append(item, 'PI_BOT_ALLOWED_ORIGINS');
    }
  }
  const pub = publicOrigin?.trim();
  if (pub) append(pub, 'PI_BOT_PUBLIC_ORIGIN');
  return out;
}

function hasBody(headers: { get(name: string): string | null | undefined }): boolean {
  const length = headers.get('content-length');
  if (length != null && length.trim() !== '') return Number(length) > 0;
  return Boolean(headers.get('transfer-encoding') || headers.get('content-type'));
}

function mediaType(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0].trim().toLowerCase();
}

export function toAllowedOriginSet(allowedOrigins?: readonly string[]): Set<string> {
  return new Set((allowedOrigins ?? []).map((o) => normalizeOrigin(o)).filter((o): o is string => !!o));
}

export function isOriginAllowed(params: {
  origin: string | undefined;
  host: string | undefined;
  allowedOrigins?: ReadonlySet<string>;
}): boolean {
  if (params.origin === undefined) return true;
  const normalized = normalizeOrigin(params.origin);
  if (!normalized) return false;
  if (params.allowedOrigins?.has(normalized)) return true;
  if (params.host === undefined) return false;
  const protocol = normalized.slice(0, normalized.indexOf('//'));
  const expectedHost = normalized.slice(protocol.length + 2);
  return normalizeHost(params.host, protocol) === expectedHost;
}

export function writeGuard(options: WriteGuardOptions = {}): MiddlewareHandler {
  const allowed = toAllowedOriginSet(options.allowedOrigins);

  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (SAFE_METHODS.has(method)) return next();
    if (method === 'POST' && WEBHOOK_INGRESS_ROUTE.test(c.req.path)) return next();
    if (PLUGIN_WEBHOOK_PATH.test(c.req.path)) return next();

    const host = c.req.header('host') ?? new URL(c.req.url).host;
    const origin = c.req.header('origin')?.trim().toLowerCase();
    const extensionOriginOk =
      method === 'POST' &&
      BROWSER_PAIR_ROUTE.test(c.req.path) &&
      origin !== undefined &&
      CHROME_EXTENSION_ORIGIN.test(origin);
    if (!extensionOriginOk && !isOriginAllowed({ origin, host, allowedOrigins: allowed })) {
      return c.json({ error: '跨站请求被拒绝：Origin 与 Host 不一致，且不在 PI_BOT_ALLOWED_ORIGINS 白名单里', code: 'forbidden_origin' }, 403);
    }

    if (hasBody(c.req.raw.headers)) {
      const type = mediaType(c.req.header('content-type'));
      const multipartOk =
        type === 'multipart/form-data' && MULTIPART_ROUTES.some((r) => r.method === method && r.path.test(c.req.path));
      const streamOk =
        type === 'application/octet-stream' &&
        STREAM_UPLOAD_ROUTES.some((r) => r.method === method && r.path.test(c.req.path));
      const formOk =
        type === 'application/x-www-form-urlencoded' &&
        FORM_URLENCODED_ROUTES.some((r) => r.method === method && r.path.test(c.req.path));
      if (type !== 'application/json' && !multipartOk && !streamOk && !formOk) {
        return c.json({ error: '写接口只接受 Content-Type: application/json', code: 'unsupported_media_type' }, 415);
      }
    }

    return next();
  };
}
