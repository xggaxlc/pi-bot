import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { defaultBrowserSessions, type BrowserSessions } from '../runtime/browser-ext/sessions.js';
import {
  authenticateWithRateLimit,
  clientIpKeyFromIncoming,
  resolveAuthRateLimiter,
  resolveConfiguredPassword,
  resolveInstanceSecret,
  retryAfterSeconds,
  type LoginRateLimiter,
} from '../runtime/auth-service.js';
import { defaultAllowedHosts, toAllowedHostSet, verifyHostHeader } from './host-guard.js';
import { isOriginAllowed, toAllowedOriginSet } from './write-guard.js';

export interface WsUpgradeGuardOptions {
  allowedHosts?: readonly string[];
  defaultHosts?: readonly string[];
  allowedOrigins?: readonly string[];
  password?: string | (() => string | undefined);
  secret?: string | (() => string);
  now?: () => number;
  /** Server-side browser session registry; defaults to the process store, never implicitly skipped. */
  sessions?: BrowserSessions;
  /** Shared Bearer rate limiter (must match HTTP auth routes in production). */
  rateLimiter?: LoginRateLimiter;
  rateLimitWindowMs?: number;
  rateLimitMaxFailures?: number;
}

export type WsUpgradeGuardResult =
  | { ok: true }
  | { ok: false; status: number; statusText: string; body: Record<string, unknown> };

/**
 * Checks only the HTTP `Host` header whitelist (421) for WebSocket upgrades that perform
 * their own custom authentication (e.g. token/signature protocols).
 */
export function verifyWebSocketHostOnly(
  req: IncomingMessage,
  options: WsUpgradeGuardOptions = {},
): WsUpgradeGuardResult {
  const allowedHosts = toAllowedHostSet(options.defaultHosts ?? defaultAllowedHosts(), options.allowedHosts);
  const hostCheck = verifyHostHeader(req.headers.host, allowedHosts);
  if (!hostCheck.ok) {
    return {
      ok: false,
      status: 421,
      statusText: 'Misdirected Request',
      body: {
        error: `Host 不在允许列表里：${hostCheck.host}`,
        code: 'host_not_allowed',
        host: hostCheck.host,
        allowedHosts: hostCheck.allowedHosts,
      },
    };
  }
  return { ok: true };
}

/**
 * Standard session-authenticated WebSocket upgrade guard:
 * 1. Host whitelist (421)
 * 2. Same-origin / `PI_BOT_ALLOWED_ORIGINS` check when `Origin` header is present (403)
 * 3. Single-password Cookie / Bearer auth against live `BrowserSessions` when auth is enabled (401)
 */
export function verifyWebSocketUpgradeRequest(
  req: IncomingMessage,
  options: WsUpgradeGuardOptions = {},
): WsUpgradeGuardResult {
  const hostResult = verifyWebSocketHostOnly(req, options);
  if (!hostResult.ok) return hostResult;

  const allowedOrigins = toAllowedOriginSet(options.allowedOrigins);
  if (!isOriginAllowed({ origin: req.headers.origin, host: req.headers.host, allowedOrigins })) {
    return {
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      body: {
        error: '跨站 WebSocket 请求被拒绝：Origin 与 Host 不一致，且不在 PI_BOT_ALLOWED_ORIGINS 白名单里',
        code: 'forbidden_origin',
      },
    };
  }

  const password = resolveConfiguredPassword(options.password);
  if (password) {
    const secret = resolveInstanceSecret(options.secret);
    const authResult = authenticateWithRateLimit({
      cookieHeader: req.headers.cookie,
      authorizationHeader: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      ipKey: clientIpKeyFromIncoming(req),
      password,
      secret,
      nowMs: options.now?.(),
      sessions: options.sessions ?? defaultBrowserSessions(),
      rateLimiter: resolveAuthRateLimiter(options),
      retryAfterSec: retryAfterSeconds(options),
    });
    if (authResult.rateLimited) {
      return {
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        body: {
          error: '密码尝试次数过多，请稍后再试',
          code: 'too_many_attempts',
        },
      };
    }
    if (!authResult.authenticated) {
      return {
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        body: {
          error: '需要输入访问密码后继续',
          code: 'unauthorized',
        },
      };
    }
  }

  return { ok: true };
}

/**
 * Writes a JSON HTTP error response onto a raw upgrade socket and tears it down cleanly.
 */
export function rejectWebSocketUpgrade(
  socket: Duplex,
  status: number,
  statusText: string,
  body: Record<string, unknown>,
): void {
  const payload = JSON.stringify(body);
  const response =
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    'Content-Type: application/json; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
    'Connection: close\r\n' +
    '\r\n' +
    payload;
  try {
    socket.end(response);
  } catch {
    socket.destroy();
  }
  setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, 1000).unref();
}
