import https from 'node:https';
import type { LookupFunction } from 'node:net';
import zlib from 'node:zlib';
import {
  PRIVATE_ADDRESS_CODE,
  type Resolver,
  createGuardedLookup,
  ipLiteralOf,
  isBlockedHostname,
  isBlockedIp,
  privateAddressError,
} from '../../security/net-guard.js';

export const CIMD_DEFAULT_TIMEOUT_MS = 5_000;
export const CIMD_DEFAULT_DEADLINE_MS = 10_000;
export const CIMD_NEGATIVE_CACHE_TTL_MS = 30_000;
export const CIMD_MAX_BODY_BYTES = 64 * 1024;
export const CIMD_MAX_REDIRECTS = 3;
export const CIMD_DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
export const CIMD_MIN_CACHE_TTL_MS = 60 * 1000;
export const CIMD_MAX_CACHE_TTL_MS = 60 * 60 * 1000;
export const CIMD_CACHE_MAX_ENTRIES = 256;
export const OAUTH_CLIENT_NAME_MAX = 120;

const FORBIDDEN_REDIRECT_SCHEMES = new Set([
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  'about:',
  'blob:',
]);

export interface CimdClientMetadata {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  scope?: string;
}

export interface CimdHttpResponse {
  status: number;
  location?: string;
  contentType: string;
  cacheControl?: string;
  body: string;
}

export type CimdHopRequest = (
  url: URL,
  context: { lookup: LookupFunction; headers: Record<string, string>; timeoutMs: number; maxBytes: number },
) => Promise<CimdHttpResponse>;

export interface CimdResolverOptions {
  /** 测试注入点：替换底层 HTTPS 单跳请求，不走真实网络。 */
  hopRequest?: CimdHopRequest;
  /** 测试注入点：替换 DNS resolver（始终经 createGuardedLookup 做私有 IP 防护）。 */
  resolver?: Resolver;
  /** 测试注入点：直接注入整个 CIMD 解析/抓取过程（绕过网络层）。 */
  fetchMetadata?: (clientId: string) => Promise<unknown>;
  timeoutMs?: number;
  deadlineMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  defaultCacheTtlMs?: number;
  negativeCacheTtlMs?: number;
  now?: () => number;
}

export class CimdFetchError extends Error {
  constructor(
    readonly code: 'invalid_client' | 'ssrf_blocked' | 'fetch_failed' | 'invalid_metadata',
    message: string,
  ) {
    super(message);
    this.name = 'CimdFetchError';
  }
}

export function isLoopbackRedirectHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '[::1]' || normalized === '::1';
}

/**
 * 校验 OAuth 2.1 `redirect_uri`（RFC 6749 §3.1.2 + RFC 8252）：
 * - 禁止 fragment（`#`）与控制字符
 * - `https:` 放行（不含 userinfo）
 * - `http:` 仅放行本机回环（`localhost` / `127.0.0.1` / `[::1]`）
 * - 其余仅放行私有/自定义 scheme（如 `cursor://`、`vscode://`），禁止 `javascript:` / `data:` 等危险 scheme
 */
export function validateRedirectUri(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed) || Array.from(trimmed).some((ch) => { const c = ch.charCodeAt(0); return c < 32 || c === 127; })) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.hash) return null;
  if (url.protocol === 'https:') {
    if (url.username || url.password || !url.hostname) return null;
    return trimmed;
  }
  if (url.protocol === 'http:') {
    if (url.username || url.password || !isLoopbackRedirectHost(url.hostname)) return null;
    return trimmed;
  }
  if (FORBIDDEN_REDIRECT_SCHEMES.has(url.protocol)) return null;
  if (!/^[a-z][a-z0-9+.-]*:$/.test(url.protocol)) return null;
  return trimmed;
}

export function sanitizeOAuthClientName(raw: unknown, fallback = '外部 MCP 客户端'): string {
  const cleaned = Array.from(
    String(raw ?? '')
      .replace(/./g, (ch) => { const c = ch.charCodeAt(0); return c < 32 || c === 127 ? ' ' : ch; })
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, OAUTH_CLIENT_NAME_MAX)
    .join('')
    .trim();
  return cleaned || fallback;
}

/**
 * 判断 `client_id` 是否符合 Client ID Metadata Document（CIMD）格式：
 * 必须是 `https://` URL，不含 userinfo / fragment，且必须有非根路径（`pathname !== '/'`）。
 */
export function isCimdClientId(clientId: string): boolean {
  if (typeof clientId !== 'string' || !clientId.startsWith('https://')) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password || url.hash) return false;
  if (!url.hostname || url.pathname === '/') return false;
  return true;
}

export function decodeBody(raw: Buffer, contentEncoding: string, maxBytes = CIMD_MAX_BODY_BYTES): string {
  const encoding = contentEncoding.trim().toLowerCase();
  let decoded: Buffer;
  if (!encoding || encoding === 'identity') {
    decoded = raw;
  } else if (encoding === 'gzip' || encoding === 'x-gzip') {
    decoded = zlib.gunzipSync(raw, { maxOutputLength: maxBytes });
  } else if (encoding === 'deflate') {
    decoded = zlib.inflateSync(raw, { maxOutputLength: maxBytes });
  } else if (encoding === 'br') {
    decoded = zlib.brotliDecompressSync(raw, { maxOutputLength: maxBytes });
  } else {
    throw new Error(`Unsupported CIMD content-encoding: ${encoding}`);
  }
  if (decoded.byteLength > maxBytes) {
    throw new Error(`CIMD metadata exceeds ${maxBytes} bytes`);
  }
  return decoded.toString('utf8');
}

const defaultHttpsHopRequest: CimdHopRequest = (url, { lookup, headers, timeoutMs, maxBytes }) =>
  new Promise<CimdHttpResponse>((resolve, reject) => {
    const request = https.request(
      url,
      { method: 'GET', headers, lookup, timeout: timeoutMs },
      (response) => {
        const encoding = String(response.headers['content-encoding'] ?? '').trim().toLowerCase();
        if (encoding && encoding !== 'identity') {
          request.destroy(new Error(`CIMD response must not use content-encoding: ${encoding}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        let overflow = false;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            overflow = true;
            request.destroy(new Error(`CIMD metadata exceeds ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          if (overflow) return;
          try {
            const body = decodeBody(
              Buffer.concat(chunks),
              String(response.headers['content-encoding'] ?? ''),
              maxBytes,
            );
            resolve({
              status: response.statusCode ?? 0,
              location: typeof response.headers.location === 'string' ? response.headers.location : undefined,
              contentType: String(response.headers['content-type'] ?? ''),
              cacheControl:
                typeof response.headers['cache-control'] === 'string'
                  ? response.headers['cache-control']
                  : undefined,
              body,
            });
          } catch (error) {
            reject(error);
          }
        });
        response.on('error', reject);
      },
    );
    request.on('timeout', () => {
      request.destroy(new Error(`CIMD fetch timed out after ${timeoutMs}ms`));
    });
    request.on('error', reject);
    request.end();
  });

function parseCacheTtlMs(cacheControl: string | undefined, defaultTtlMs: number): number | null {
  if (!cacheControl) return defaultTtlMs;
  const lower = cacheControl.toLowerCase();
  if (/\bno-store\b/.test(lower)) return null;
  const maxAgeMatch = /\bmax-age=(\d+)\b/.exec(lower);
  if (!maxAgeMatch) return defaultTtlMs;
  const seconds = Number(maxAgeMatch[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.max(CIMD_MIN_CACHE_TTL_MS, Math.min(CIMD_MAX_CACHE_TTL_MS, seconds * 1000));
}

function isJsonContentType(contentType: string): boolean {
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mime) return false;
  return mime === 'application/json' || /^[^/\s]+\/[^/\s]+\+json$/.test(mime);
}

export function validateCimdDocument(clientId: string, raw: unknown): CimdClientMetadata {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CimdFetchError('invalid_metadata', 'CIMD document must be a JSON object');
  }
  const doc = raw as Record<string, unknown>;
  if (typeof doc.client_id !== 'string' || doc.client_id !== clientId) {
    throw new CimdFetchError('invalid_metadata', 'CIMD client_id must match URL');
  }
  if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== 'none') {
    throw new CimdFetchError('invalid_metadata', 'CIMD client must use token_endpoint_auth_method=none');
  }
  if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) {
    throw new CimdFetchError('invalid_metadata', 'CIMD redirect_uris must be a non-empty array');
  }
  const redirectUris: string[] = [];
  for (const uri of doc.redirect_uris) {
    const valid = validateRedirectUri(uri);
    if (!valid) {
      throw new CimdFetchError('invalid_metadata', 'CIMD contains invalid redirect_uri');
    }
    if (!redirectUris.includes(valid)) redirectUris.push(valid);
  }
  const fallbackName = new URL(clientId).hostname;
  const clientName = sanitizeOAuthClientName(doc.client_name, fallbackName);
  const scope = typeof doc.scope === 'string' && doc.scope.trim() ? doc.scope.trim() : undefined;
  return {
    clientId,
    clientName,
    redirectUris,
    ...(scope ? { scope } : {}),
  };
}

function assertPublicHttpsTarget(url: URL): void {
  if (url.protocol !== 'https:') {
    throw new CimdFetchError('ssrf_blocked', 'CIMD URL must use https://');
  }
  if (url.username || url.password) {
    throw new CimdFetchError('invalid_client', 'CIMD URL must not include credentials');
  }
  const literal = ipLiteralOf(url.hostname);
  if (literal !== undefined) {
    if (isBlockedIp(literal)) {
      throw new CimdFetchError('ssrf_blocked', privateAddressError(literal).message);
    }
    return;
  }
  if (isBlockedHostname(url.hostname)) {
    throw new CimdFetchError(
      'ssrf_blocked',
      privateAddressError(url.hostname.toLowerCase().replace(/\.$/, '')).message,
    );
  }
}

export class CimdResolver {
  private readonly hopRequest: CimdHopRequest;
  private readonly lookup: LookupFunction;
  private readonly fetchMetadata?: (clientId: string) => Promise<unknown>;
  private readonly timeoutMs: number;
  private readonly deadlineMs: number;
  private readonly maxBytes: number;
  private readonly maxRedirects: number;
  private readonly defaultCacheTtlMs: number;
  private readonly negativeCacheTtlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { metadata: CimdClientMetadata; expiresAt: number }>();
  private readonly negativeCache = new Map<
    string,
    { code: CimdFetchError['code']; message: string; expiresAt: number }
  >();
  private readonly inFlight = new Map<string, Promise<CimdClientMetadata>>();

  constructor(options: CimdResolverOptions = {}) {
    this.hopRequest = options.hopRequest ?? defaultHttpsHopRequest;
    // CIMD 强制禁止内网地址，不受 PI_BOT_ALLOW_PRIVATE_FETCH 影响。
    this.lookup = createGuardedLookup(options.resolver, { allowPrivate: false });
    this.fetchMetadata = options.fetchMetadata;
    this.timeoutMs = options.timeoutMs ?? CIMD_DEFAULT_TIMEOUT_MS;
    this.deadlineMs = options.deadlineMs ?? Math.max(this.timeoutMs, CIMD_DEFAULT_DEADLINE_MS);
    this.maxBytes = options.maxBytes ?? CIMD_MAX_BODY_BYTES;
    this.maxRedirects = options.maxRedirects ?? CIMD_MAX_REDIRECTS;
    this.defaultCacheTtlMs = options.defaultCacheTtlMs ?? CIMD_DEFAULT_CACHE_TTL_MS;
    this.negativeCacheTtlMs = options.negativeCacheTtlMs ?? CIMD_NEGATIVE_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  clearCache(): void {
    this.cache.clear();
    this.negativeCache.clear();
  }

  async resolve(clientId: string): Promise<CimdClientMetadata> {
    if (!isCimdClientId(clientId)) {
      throw new CimdFetchError('invalid_client', 'Invalid CIMD client_id URL');
    }

    const nowMs = this.now();
    const cached = this.cache.get(clientId);
    if (cached && cached.expiresAt > nowMs) {
      return cached.metadata;
    }
    if (cached) {
      this.cache.delete(clientId);
    }

    const neg = this.negativeCache.get(clientId);
    if (neg && neg.expiresAt > nowMs) {
      throw new CimdFetchError(neg.code, neg.message);
    }
    if (neg) {
      this.negativeCache.delete(clientId);
    }

    const existing = this.inFlight.get(clientId);
    if (existing) {
      return await existing;
    }

    const promise = this.resolveWithDeadline(clientId)
      .catch((error) => {
        const cimdError =
          error instanceof CimdFetchError
            ? error
            : new CimdFetchError('fetch_failed', error instanceof Error ? error.message : String(error));
        this.storeNegativeCache(clientId, cimdError, this.now() + this.negativeCacheTtlMs);
        throw cimdError;
      })
      .finally(() => {
        if (this.inFlight.get(clientId) === promise) {
          this.inFlight.delete(clientId);
        }
      });
    this.inFlight.set(clientId, promise);
    return await promise;
  }

  private async runWithDeadline<T>(
    deadlineAt: number,
    fn: (remainingMs: number) => Promise<T>,
  ): Promise<T> {
    const remainingMs = deadlineAt - this.now();
    if (remainingMs <= 0) {
      throw new CimdFetchError('fetch_failed', `CIMD fetch exceeded ${this.deadlineMs}ms deadline`);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        fn(remainingMs),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new CimdFetchError('fetch_failed', `CIMD fetch exceeded ${this.deadlineMs}ms deadline`));
          }, remainingMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async resolveWithDeadline(clientId: string): Promise<CimdClientMetadata> {
    const deadlineAt = this.now() + this.deadlineMs;

    if (this.fetchMetadata) {
      assertPublicHttpsTarget(new URL(clientId));
      const raw = await this.runWithDeadline(deadlineAt, () => this.fetchMetadata!(clientId));
      const metadata = validateCimdDocument(clientId, raw);
      this.storeCache(clientId, metadata, this.now() + this.defaultCacheTtlMs);
      return metadata;
    }

    let current = clientId;
    for (let hop = 0; ; hop += 1) {
      let url: URL;
      try {
        url = new URL(current);
      } catch {
        throw new CimdFetchError('invalid_client', 'Invalid CIMD redirect URL');
      }
      assertPublicHttpsTarget(url);

      let response: CimdHttpResponse;
      try {
        response = await this.runWithDeadline(deadlineAt, (remainingMs) =>
          this.hopRequest(url, {
            lookup: this.lookup,
            headers: {
              Accept: 'application/json',
              'Accept-Encoding': 'identity',
            },
            timeoutMs: Math.min(this.timeoutMs, remainingMs),
            maxBytes: this.maxBytes,
          }),
        );
      } catch (error) {
        if (error instanceof CimdFetchError) {
          throw error;
        }
        const code = (error as NodeJS.ErrnoException)?.code;
        const message = error instanceof Error ? error.message : String(error);
        if (code === PRIVATE_ADDRESS_CODE) {
          throw new CimdFetchError('ssrf_blocked', message);
        }
        throw new CimdFetchError('fetch_failed', `Failed to fetch CIMD metadata: ${message}`);
      }

      if (response.status >= 300 && response.status < 400) {
        if (!response.location) {
          throw new CimdFetchError('fetch_failed', `CIMD redirect missing Location (HTTP ${response.status})`);
        }
        if (hop >= this.maxRedirects) {
          throw new CimdFetchError('fetch_failed', `CIMD exceeded ${this.maxRedirects} redirects`);
        }
        current = new URL(response.location, url).href;
        continue;
      }

      if (response.status < 200 || response.status >= 300) {
        throw new CimdFetchError('fetch_failed', `CIMD HTTP ${response.status}`);
      }
      if (!isJsonContentType(response.contentType)) {
        throw new CimdFetchError('invalid_metadata', `CIMD content-type must be JSON: ${response.contentType}`);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(response.body);
      } catch {
        throw new CimdFetchError('invalid_metadata', 'CIMD response body is not valid JSON');
      }

      const metadata = validateCimdDocument(clientId, parsed);
      const ttlMs = parseCacheTtlMs(response.cacheControl, this.defaultCacheTtlMs);
      if (ttlMs !== null) {
        this.storeCache(clientId, metadata, this.now() + ttlMs);
      }
      return metadata;
    }
  }

  private storeCache(clientId: string, metadata: CimdClientMetadata, expiresAt: number): void {
    if (this.cache.size >= CIMD_CACHE_MAX_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(clientId, { metadata, expiresAt });
  }

  private storeNegativeCache(clientId: string, error: CimdFetchError, expiresAt: number): void {
    if (this.negativeCacheTtlMs <= 0) return;
    if (this.negativeCache.size >= CIMD_CACHE_MAX_ENTRIES) {
      const oldestKey = this.negativeCache.keys().next().value;
      if (oldestKey !== undefined) this.negativeCache.delete(oldestKey);
    }
    this.negativeCache.set(clientId, {
      code: error.code,
      message: error.message,
      expiresAt,
    });
  }
}
