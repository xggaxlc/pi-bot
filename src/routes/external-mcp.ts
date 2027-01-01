import type { Context, Hono } from 'hono';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { PATHS } from '../config.js';
import { EXTERNAL_MCP_OAUTH_SCOPE } from '../contracts/external-mcp.js';
import { createLogger } from '../log.js';
import {
  AUTH_RENEW_AFTER_SEC,
  authenticateWithRateLimit,
  createLoginRateLimiter,
  resolveAuthRateLimiter,
  resolveConfiguredPassword,
  resolveInstanceSecret,
  retryAfterSeconds,
  type AuthOptions,
} from '../runtime/auth-service.js';
import {
  ExternalMcpOAuthStore,
  isValidCodeChallenge,
  normalizeMcpResourceUrl,
  parseRequestedScope,
  type ExternalMcpOAuthOptions,
  type ResolvedOAuthClient,
} from '../runtime/external-mcp/oauth.js';
import { renderOAuthConsentPage, renderOAuthErrorPage } from '../runtime/external-mcp/oauth-ui.js';
import { ExternalMcpService, type ExternalMcpOptions } from '../runtime/external-mcp/service.js';
import { clientIpKey, isTrustedProxy } from './auth.js';

export type ExternalMcpRouteDeps = ConstructorParameters<typeof ExternalMcpService>[0];
import { BodyTooLargeError, parseJsonBody, readRequestTextWithLimit } from './http.js';
import { normalizeOrigin } from './write-guard.js';

const log = createLogger('external-mcp-route');
const MAX_MCP_BODY_BYTES = 1024 * 1024;
const MAX_FORM_BODY_BYTES = 64 * 1024;
const MAX_DCR_BODY_BYTES = 16 * 1024;
export const DCR_RATE_LIMIT_WINDOW_MS = 60_000;
export const DCR_RATE_LIMIT_MAX_ATTEMPTS = 20;

export interface ExternalMcpRouteOptions extends ExternalMcpOptions {
  oauth?: ExternalMcpOAuthStore;
  oauthFile?: string;
  oauthOptions?: ExternalMcpOAuthOptions;
  publicOrigin?: string;
  auth?: AuthOptions;
  dcrRateLimitWindowMs?: number;
  dcrRateLimitMaxAttempts?: number;
}

const revokeClientSchema = obj({ clientId: opt(str()) }, { open: true });

interface AuthorizeRequestParams {
  clientId: string;
  redirectUri: string;
  responseType: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state: string;
  resource: string;
  scope: string;
}

type AuthorizeValidationResult =
  | {
      ok: true;
      client: ResolvedOAuthClient;
      redirectUri: string;
      codeChallenge: string;
      state: string;
      resource: string;
      scope: string;
    }
  | {
      ok: false;
      kind: 'direct_error';
      error: string;
      description: string;
    }
  | {
      ok: false;
      kind: 'redirect_error';
      redirectTo: string;
    };

function isValidHostHeader(host: string): boolean {
  return Boolean(host) && !/[\s/\\@?#]/.test(host);
}

export function resolveRequestOrigin(c: Context, configuredOrigin?: string): string {
  const override = normalizeOrigin(configuredOrigin ?? process.env.PI_BOT_PUBLIC_ORIGIN ?? '');
  if (override) return override;
  const trustedProxy = isTrustedProxy(c);
  let urlProto = 'http';
  let fallbackHost = 'localhost';
  try {
    const reqUrl = new URL(c.req.url);
    if (reqUrl.protocol === 'https:') urlProto = 'https';
    fallbackHost = reqUrl.host || 'localhost';
  } catch {
    // ignore
  }
  let proto = urlProto;
  if (trustedProxy) {
    const forwardedProto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    if (forwardedProto === 'https' || forwardedProto === 'http') {
      proto = forwardedProto;
    }
  }
  const forwardedHost = trustedProxy ? c.req.header('x-forwarded-host')?.split(',')[0]?.trim() : undefined;
  const headerHost = c.req.header('host')?.trim();
  const candidateHost =
    (forwardedHost && isValidHostHeader(forwardedHost) ? forwardedHost : undefined) ||
    (headerHost && isValidHostHeader(headerHost) ? headerHost : undefined) ||
    fallbackHost;
  try {
    return new URL(`${proto}://${candidateHost}`).origin;
  } catch {
    try {
      return new URL(`${proto}://${fallbackHost}`).origin;
    } catch {
      return `${proto}://localhost`;
    }
  }
}

function buildAuthorizeRedirect(
  redirectUri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

function isBrowserAuthenticated(c: Context, auth?: AuthOptions): boolean {
  const password = resolveConfiguredPassword(auth?.password);
  if (!password) return true;
  const nowMs = (auth?.now ?? Date.now)();
  // OAuth consent routes are browser Cookie-only; Bearer password headers are intentionally ignored here.
  const result = authenticateWithRateLimit({
    cookieHeader: c.req.header('cookie'),
    ipKey: clientIpKey(c),
    password,
    secret: resolveInstanceSecret(auth?.secret),
    nowMs,
    renewAfterSec: auth?.renewAfterSec ?? AUTH_RENEW_AFTER_SEC,
    sessions: auth?.sessions,
    rateLimiter: resolveAuthRateLimiter(auth),
    retryAfterSec: retryAfterSeconds(auth),
  });
  return result.authenticated;
}

function requestPathAndSearch(c: Context): string {
  try {
    const url = new URL(c.req.url);
    return `${c.req.path}${url.search}`;
  } catch {
    return c.req.path;
  }
}

function mediaType(header: string | undefined): string {
  return (header ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

type FormParseResult =
  | { ok: true; form: URLSearchParams }
  | { ok: false; status: 400 | 413; error: string; description: string };

async function parseFormUrlEncoded(c: Context): Promise<FormParseResult> {
  if (mediaType(c.req.header('content-type')) !== 'application/x-www-form-urlencoded') {
    return {
      ok: false,
      status: 400,
      error: 'invalid_request',
      description: 'Content-Type must be application/x-www-form-urlencoded',
    };
  }
  let text: string;
  try {
    text = await readRequestTextWithLimit(c, MAX_FORM_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return {
        ok: false,
        status: 413,
        error: 'invalid_request',
        description: `Request body exceeds ${MAX_FORM_BODY_BYTES} bytes`,
      };
    }
    throw err;
  }
  return { ok: true, form: new URLSearchParams(text) };
}

async function validateAuthorizeParams(
  oauth: ExternalMcpOAuthStore,
  origin: string,
  input: AuthorizeRequestParams,
): Promise<AuthorizeValidationResult> {
  const clientId = input.clientId.trim();
  const redirectUri = input.redirectUri.trim();
  if (!clientId) {
    return { ok: false, kind: 'direct_error', error: 'invalid_request', description: '缺少 client_id 参数' };
  }
  const client = await oauth.resolveClient(clientId);
  if (!client) {
    return { ok: false, kind: 'direct_error', error: 'invalid_client', description: '未知或无效的客户端标识（client_id）' };
  }
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    return { ok: false, kind: 'direct_error', error: 'invalid_request', description: 'redirect_uri 缺失或与客户端注册记录不一致' };
  }

  const redirectErr = (error: string, description: string): AuthorizeValidationResult => ({
    ok: false,
    kind: 'redirect_error',
    redirectTo: buildAuthorizeRedirect(redirectUri, {
      error,
      error_description: description,
      state: input.state || undefined,
      iss: origin,
    }),
  });

  if (!input.responseType) {
    return redirectErr('invalid_request', 'Missing response_type');
  }
  if (input.responseType !== 'code') {
    return redirectErr('unsupported_response_type', 'Only response_type=code is supported');
  }
  if (!input.state) {
    return redirectErr('invalid_request', 'state is required');
  }
  if (input.codeChallengeMethod !== 'S256') {
    return redirectErr('invalid_request', 'PKCE code_challenge_method=S256 is required');
  }
  if (!isValidCodeChallenge(input.codeChallenge)) {
    return redirectErr('invalid_request', 'Invalid PKCE code_challenge');
  }

  const expectedResource = `${origin}/mcp`;
  const normalizedResource = input.resource.trim() ? normalizeMcpResourceUrl(input.resource) : expectedResource;
  if (!normalizedResource || normalizedResource !== expectedResource) {
    return redirectErr('invalid_target', `resource must equal ${expectedResource}`);
  }

  const parsedScope = parseRequestedScope(input.scope);
  if (!parsedScope.ok) {
    return redirectErr('invalid_scope', 'Unsupported scope requested');
  }

  return {
    ok: true,
    client,
    redirectUri,
    codeChallenge: input.codeChallenge,
    state: input.state,
    resource: normalizedResource,
    scope: parsedScope.scope,
  };
}

/**
 * 外部 MCP 接入（OAuth 2.1 授权服务器 + MCP 资源服务器）：
 * - Discovery：`/.well-known/oauth-protected-resource/mcp`、`/.well-known/oauth-protected-resource`、`/.well-known/oauth-authorization-server`
 * - 客户端注册与授权：`POST /register`（DCR）、CIMD、`GET/POST /oauth/authorize`、`POST /oauth/token`、`POST /oauth/revoke`
 * - 管理 API（挂在 `/api/external-mcp/clients*`，走全局登录态 `authGuard`）：列已授权客户端 / 撤销
 * - 服务端入口 `POST /mcp`（顶层路径，只认 OAuth access token Bearer 鉴权）。
 */
export function registerExternalMcp(app: Hono, platform: ExternalMcpRouteDeps, options: ExternalMcpRouteOptions = {}): void {
  const oauth =
    options.oauth ??
    new ExternalMcpOAuthStore(options.oauthFile ?? PATHS.externalMcpOAuth, {
      ...options.oauthOptions,
      now: options.oauthOptions?.now ?? options.now,
    });
  const service = new ExternalMcpService(platform, options);
  const dcrRateLimiter = createLoginRateLimiter(
    options.dcrRateLimitWindowMs ?? DCR_RATE_LIMIT_WINDOW_MS,
    options.dcrRateLimitMaxAttempts ?? DCR_RATE_LIMIT_MAX_ATTEMPTS,
  );

  // ------------------------------------------------------------------ OAuth 2.1 Discovery
  const protectedResourceMetadataHandler = (c: Context) => {
    const origin = resolveRequestOrigin(c, options.publicOrigin);
    c.header('Cache-Control', 'no-store');
    return c.json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: [EXTERNAL_MCP_OAUTH_SCOPE],
      bearer_methods_supported: ['header'],
    });
  };
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadataHandler);
  app.get('/.well-known/oauth-protected-resource', protectedResourceMetadataHandler);

  app.get('/.well-known/oauth-authorization-server', (c) => {
    const origin = resolveRequestOrigin(c, options.publicOrigin);
    c.header('Cache-Control', 'no-store');
    return c.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      code_challenge_methods_supported: ['S256'],
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [EXTERNAL_MCP_OAUTH_SCOPE],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    });
  });

  // ------------------------------------------------------------------ DCR (RFC 7591)
  app.post('/register', async (c) => {
    c.header('Cache-Control', 'no-store');
    const nowMs = (options.now ?? options.oauthOptions?.now ?? Date.now)();
    const ipKey = clientIpKey(c);
    if (dcrRateLimiter.isLimited(ipKey, nowMs)) {
      log.warn(`外部 MCP DCR 注册过于频繁（来源：${ipKey}）`);
      return c.json(
        { error: 'invalid_client_metadata', error_description: 'Too many client registration requests' },
        429,
      );
    }
    dcrRateLimiter.recordFailure(ipKey, nowMs);

    let text: string;
    try {
      text = await readRequestTextWithLimit(c, MAX_DCR_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return c.json(
          { error: 'invalid_client_metadata', error_description: `Request body exceeds ${MAX_DCR_BODY_BYTES} bytes` },
          413,
        );
      }
      throw err;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return c.json(
        { error: 'invalid_client_metadata', error_description: 'Request body must be valid JSON' },
        400,
      );
    }
    const result = oauth.registerDcrClient(raw);
    if (!result.ok) {
      return c.json({ error: result.error, error_description: result.error_description }, 400);
    }
    return c.json(result.client, 201);
  });

  // ------------------------------------------------------------------ Authorization Endpoint
  app.get('/oauth/authorize', async (c) => {
    const origin = resolveRequestOrigin(c, options.publicOrigin);
    c.header('Cache-Control', 'no-store');
    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "frame-ancestors 'none'");

    if (!isBrowserAuthenticated(c, options.auth)) {
      const nextPath = requestPathAndSearch(c);
      return c.redirect(`/?next=${encodeURIComponent(nextPath)}`, 302);
    }

    const verdict = await validateAuthorizeParams(oauth, origin, {
      clientId: c.req.query('client_id') ?? '',
      redirectUri: c.req.query('redirect_uri') ?? '',
      responseType: (c.req.query('response_type') ?? '').trim(),
      codeChallenge: (c.req.query('code_challenge') ?? '').trim(),
      codeChallengeMethod: (c.req.query('code_challenge_method') ?? '').trim(),
      state: (c.req.query('state') ?? '').trim(),
      resource: (c.req.query('resource') ?? '').trim(),
      scope: (c.req.query('scope') ?? '').trim(),
    });

    if (!verdict.ok) {
      if (verdict.kind === 'direct_error') {
        return c.html(renderOAuthErrorPage('授权请求无效', verdict.description), 400);
      }
      return c.redirect(verdict.redirectTo, 302);
    }

    return c.html(
      renderOAuthConsentPage({
        clientName: verdict.client.clientName,
        clientId: verdict.client.clientId,
        clientType: verdict.client.clientType,
        redirectUri: verdict.redirectUri,
        codeChallenge: verdict.codeChallenge,
        codeChallengeMethod: 'S256',
        state: verdict.state,
        resource: verdict.resource,
        scope: verdict.scope,
      }),
      200,
    );
  });

  app.post('/oauth/authorize', async (c) => {
    const origin = resolveRequestOrigin(c, options.publicOrigin);
    c.header('Cache-Control', 'no-store');
    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "frame-ancestors 'none'");

    if (!isBrowserAuthenticated(c, options.auth)) {
      return c.json({ error: '需要输入访问密码后继续', code: 'unauthorized' }, 401);
    }

    let raw: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ error: 'invalid_request', error_description: 'Request body must be a JSON object' }, 400);
      }
      raw = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: 'invalid_request', error_description: 'Malformed JSON body' }, 400);
    }

    const jsonResponse = raw.responseMode === 'json';
    const respondRedirect = (redirectTo: string) =>
      jsonResponse ? c.json({ ok: true, redirectTo }, 200) : c.redirect(redirectTo, 302);

    const verdict = await validateAuthorizeParams(oauth, origin, {
      clientId: typeof raw.client_id === 'string' ? raw.client_id : '',
      redirectUri: typeof raw.redirect_uri === 'string' ? raw.redirect_uri : '',
      responseType: typeof raw.response_type === 'string' ? raw.response_type.trim() : 'code',
      codeChallenge: typeof raw.code_challenge === 'string' ? raw.code_challenge.trim() : '',
      codeChallengeMethod: typeof raw.code_challenge_method === 'string' ? raw.code_challenge_method.trim() : '',
      state: typeof raw.state === 'string' ? raw.state.trim() : '',
      resource: typeof raw.resource === 'string' ? raw.resource.trim() : '',
      scope: typeof raw.scope === 'string' ? raw.scope.trim() : '',
    });

    if (!verdict.ok) {
      if (verdict.kind === 'direct_error') {
        return c.json({ error: verdict.error, error_description: verdict.description }, 400);
      }
      return respondRedirect(verdict.redirectTo);
    }

    const decision = raw.decision;
    if (decision === 'deny') {
      const redirectTo = buildAuthorizeRedirect(verdict.redirectUri, {
        error: 'access_denied',
        error_description: 'User denied the authorization request',
        state: verdict.state,
        iss: origin,
      });
      return respondRedirect(redirectTo);
    }

    if (decision !== 'allow') {
      return c.json(
        { error: 'invalid_request', error_description: 'decision must be "allow" or "deny"' },
        400,
      );
    }

    const code = oauth.issueAuthorizationCode({
      client: verdict.client,
      redirectUri: verdict.redirectUri,
      codeChallenge: verdict.codeChallenge,
      resource: verdict.resource,
      scope: verdict.scope,
    });
    const redirectTo = buildAuthorizeRedirect(verdict.redirectUri, {
      code,
      state: verdict.state,
      iss: origin,
    });
    return respondRedirect(redirectTo);
  });

  // ------------------------------------------------------------------ Token & Revocation
  app.post('/oauth/token', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');

    const formResult = await parseFormUrlEncoded(c);
    if (!formResult.ok) {
      return c.json(
        {
          error: formResult.error,
          error_description: formResult.description,
        },
        formResult.status,
      );
    }
    const form = formResult.form;

    const grantType = form.get('grant_type')?.trim() ?? '';
    if (!grantType) {
      return c.json({ error: 'invalid_request', error_description: 'Missing grant_type' }, 400);
    }

    if (grantType === 'authorization_code') {
      const code = form.get('code')?.trim() ?? '';
      const clientId = form.get('client_id')?.trim() ?? '';
      const redirectUri = form.get('redirect_uri')?.trim() ?? '';
      const codeVerifier = form.get('code_verifier')?.trim() ?? '';
      const resource = form.get('resource')?.trim();
      if (!code || !clientId || !redirectUri || !codeVerifier) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'code, client_id, redirect_uri, and code_verifier are required',
          },
          400,
        );
      }
      const result = oauth.exchangeAuthorizationCode({
        code,
        clientId,
        redirectUri,
        codeVerifier,
        ...(resource !== undefined ? { resource } : {}),
      });
      if (!result.ok) {
        return c.json({ error: result.error, error_description: result.error_description }, 400);
      }
      return c.json(
        {
          access_token: result.access_token,
          token_type: result.token_type,
          expires_in: result.expires_in,
          refresh_token: result.refresh_token,
          scope: result.scope,
        },
        200,
      );
    }

    if (grantType === 'refresh_token') {
      const refreshToken = form.get('refresh_token')?.trim() ?? '';
      if (!refreshToken) {
        return c.json({ error: 'invalid_request', error_description: 'Missing refresh_token' }, 400);
      }
      const clientId = form.get('client_id')?.trim();
      const resource = form.get('resource')?.trim();
      const scope = form.get('scope')?.trim();
      const result = oauth.refreshTokens({
        refreshToken,
        ...(clientId ? { clientId } : {}),
        ...(resource !== undefined ? { resource } : {}),
        ...(scope !== undefined ? { scope } : {}),
      });
      if (!result.ok) {
        return c.json({ error: result.error, error_description: result.error_description }, 400);
      }
      return c.json(
        {
          access_token: result.access_token,
          token_type: result.token_type,
          expires_in: result.expires_in,
          refresh_token: result.refresh_token,
          scope: result.scope,
        },
        200,
      );
    }

    return c.json(
      { error: 'unsupported_grant_type', error_description: `Unsupported grant_type: ${grantType}` },
      400,
    );
  });

  app.post('/oauth/revoke', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    const formResult = await parseFormUrlEncoded(c);
    if (!formResult.ok) {
      return c.json(
        {
          error: formResult.error,
          error_description: formResult.description,
        },
        formResult.status,
      );
    }
    const form = formResult.form;
    const token = form.get('token')?.trim() ?? '';
    if (!token) {
      return c.json({ error: 'invalid_request', error_description: 'Missing token' }, 400);
    }
    oauth.revokeToken(token);
    return c.json({ ok: true }, 200);
  });

  // ------------------------------------------------------------------ Admin API (/api/external-mcp/clients)
  app.get('/api/external-mcp/clients', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ clients: oauth.listAuthorizedClients() });
  });

  const revokeClient = (c: Context, rawClientId: string) => {
    const clientId = rawClientId.trim();
    if (!clientId) return c.json({ ok: false, error: '客户端 ID 必填' }, 400);
    if (!oauth.revokeAuthorizedClient(clientId)) {
      return c.json({ ok: false, error: '未找到已授权客户端或已撤销' }, 404);
    }
    log.info(`revoked external MCP OAuth client ${clientId}`);
    return c.json({ ok: true, clientId });
  };

  app.post('/api/external-mcp/clients/revoke', async (c) => {
    const body = await parseJsonBody(c, revokeClientSchema, { fallback: {} });
    return revokeClient(c, body.clientId ?? '');
  });

  app.post('/api/external-mcp/clients/:clientId/revoke', (c) =>
    revokeClient(c, c.req.param('clientId') ?? ''),
  );
  app.delete('/api/external-mcp/clients/:clientId', (c) =>
    revokeClient(c, c.req.param('clientId') ?? ''),
  );

  // ------------------------------------------------------------------ Resource Server (/mcp)
  app.all('/mcp', async (c) => {
    if (c.req.method !== 'POST') {
      c.header('Allow', 'POST');
      return c.json({ error: 'Method Not Allowed' }, 405);
    }
    const origin = resolveRequestOrigin(c, options.publicOrigin);
    const expectedResource = `${origin}/mcp`;
    const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
    const header = c.req.header('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    const supplied = match?.[1]?.trim() ?? '';
    const verdict = supplied
      ? oauth.verifyAccessToken(supplied, expectedResource, EXTERNAL_MCP_OAUTH_SCOPE)
      : { ok: false as const, reason: 'invalid_token' as const };
    if (!verdict.ok) {
      if (verdict.reason === 'insufficient_scope') {
        c.header(
          'WWW-Authenticate',
          `Bearer error="insufficient_scope", resource_metadata="${resourceMetadataUrl}", scope="${EXTERNAL_MCP_OAUTH_SCOPE}"`,
        );
        return c.json({ error: 'Forbidden' }, 403);
      }
      const errorPart = supplied ? 'error="invalid_token", ' : '';
      c.header(
        'WWW-Authenticate',
        `Bearer ${errorPart}resource_metadata="${resourceMetadataUrl}", scope="${EXTERNAL_MCP_OAUTH_SCOPE}"`,
      );
      return c.json({ error: 'Unauthorized' }, 401);
    }
    const clientId = typeof verdict.clientId === 'string' ? verdict.clientId.trim() : '';
    if (!clientId) {
      c.header(
        'WWW-Authenticate',
        `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}", scope="${EXTERNAL_MCP_OAUTH_SCOPE}"`,
      );
      return c.json({ error: 'Unauthorized' }, 401);
    }
    if (!service.allowRequest(clientId)) {
      c.header('Retry-After', '1');
      return c.json({ error: 'Too Many Requests' }, 429);
    }
    let text: string;
    try {
      text = await readRequestTextWithLimit(c, MAX_MCP_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return c.json({ error: 'Request body too large' }, 413);
      }
      throw err;
    }
    const result = await service.handleText(text, origin, { clientId });
    if (result.body === undefined) {
      return c.body(null, result.status as 202);
    }
    return c.body(JSON.stringify(result.body), result.status as 200, {
      'content-type': 'application/json; charset=utf-8',
    });
  });
}
