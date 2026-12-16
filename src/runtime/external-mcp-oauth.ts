import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  EXTERNAL_MCP_OAUTH_SCOPE,
  type ExternalMcpOAuthClientType,
  type ExternalMcpOAuthClientView,
} from '../contracts/external-mcp.js';
import { createLogger } from '../log.js';
import {
  CimdFetchError,
  CimdResolver,
  isCimdClientId,
  sanitizeOAuthClientName,
  validateRedirectUri,
  type CimdResolverOptions,
} from './external-mcp-cimd.js';
import {
  DCR_CLIENT_MAX_ENTRIES,
  isStringArray,
  loadOAuthFile,
  pruneDcrClients,
  saveOAuthFile,
  type AuthCodeRecord,
  type DcrClientRecord,
  type ExternalMcpOAuthFile,
} from './external-mcp-oauth-storage.js';

const log = createLogger('external-mcp-oauth');

export const OAUTH_AUTH_CODE_TTL_MS = 5 * 60 * 1000;
export const OAUTH_ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const OAUTH_REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const OAUTH_DCR_MAX_REDIRECT_URIS = 16;
export const OAUTH_DCR_MAX_CLIENTS = DCR_CLIENT_MAX_ENTRIES;

export const OAUTH_DCR_CLIENT_PREFIX = 'mcpc_';
export const OAUTH_AUTH_CODE_PREFIX = 'pbc_';
export const OAUTH_ACCESS_TOKEN_PREFIX = 'pba_';
export const OAUTH_REFRESH_TOKEN_PREFIX = 'pbr_';

const ALLOWED_GRANT_TYPES = new Set(['authorization_code', 'refresh_token']);
const ALLOWED_RESPONSE_TYPES = new Set(['code']);
const SUPPORTED_SCOPES = new Set([EXTERNAL_MCP_OAUTH_SCOPE]);
const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const LAST_USED_FLUSH_MS = 60_000;

export interface ResolvedOAuthClient {
  clientId: string;
  clientName: string;
  clientType: ExternalMcpOAuthClientType;
  redirectUris: string[];
}

export type OAuthTokenErrorCode =
  | 'invalid_request'
  | 'invalid_grant'
  | 'invalid_client'
  | 'invalid_scope'
  | 'unsupported_grant_type';

export type OAuthTokenExchangeResult =
  | {
      ok: true;
      access_token: string;
      token_type: 'Bearer';
      expires_in: number;
      refresh_token: string;
      scope: string;
    }
  | {
      ok: false;
      error: OAuthTokenErrorCode;
      error_description: string;
    };

export type OAuthAccessTokenVerifyResult =
  | { ok: true; clientId: string; scope: string }
  | { ok: false; reason: 'invalid_token' | 'insufficient_scope' };

export type DcrRegistrationResult =
  | {
      ok: true;
      client: {
        client_id: string;
        client_id_issued_at: number;
        client_name: string;
        redirect_uris: string[];
        token_endpoint_auth_method: 'none';
        grant_types: string[];
        response_types: string[];
      };
    }
  | {
      ok: false;
      error: 'invalid_client_metadata' | 'invalid_redirect_uri';
      error_description: string;
    };

export interface ExternalMcpOAuthOptions {
  now?: () => number;
  authCodeTtlMs?: number;
  accessTokenTtlMs?: number;
  refreshTokenTtlMs?: number;
  maxDcrClients?: number;
  cimd?: CimdResolver | CimdResolverOptions;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function digestEquals(providedHex: string, expectedHex: string): boolean {
  const a = Buffer.from(providedHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

export function normalizeMcpResourceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.hash || url.search) return null;
  return `${url.origin}${url.pathname}`;
}

export function isValidCodeChallenge(value: unknown): value is string {
  return typeof value === 'string' && CODE_CHALLENGE_RE.test(value);
}

export function verifyPkceS256(codeVerifier: unknown, codeChallenge: string): boolean {
  if (typeof codeVerifier !== 'string' || !CODE_VERIFIER_RE.test(codeVerifier)) return false;
  if (!CODE_CHALLENGE_RE.test(codeChallenge)) return false;
  const computed = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(codeChallenge, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseRequestedScope(rawScope: unknown): { ok: true; scope: string } | { ok: false } {
  if (rawScope === undefined || rawScope === null) {
    return { ok: true, scope: EXTERNAL_MCP_OAUTH_SCOPE };
  }
  if (typeof rawScope !== 'string') return { ok: false };
  const trimmed = rawScope.trim();
  if (!trimmed) return { ok: true, scope: EXTERNAL_MCP_OAUTH_SCOPE };
  const unique: string[] = [];
  for (const part of trimmed.split(/\s+/)) {
    if (!part) continue;
    if (!SUPPORTED_SCOPES.has(part)) return { ok: false };
    if (!unique.includes(part)) unique.push(part);
  }
  return { ok: true, scope: unique.length > 0 ? unique.join(' ') : EXTERNAL_MCP_OAUTH_SCOPE };
}

export function isScopeSubset(requested: string, granted: string): boolean {
  const grantedSet = new Set(granted.split(/\s+/).filter(Boolean));
  for (const item of requested.split(/\s+/).filter(Boolean)) {
    if (!grantedSet.has(item)) return false;
  }
  return true;
}

export function hasRequiredMcpScope(granted: string, required = EXTERNAL_MCP_OAUTH_SCOPE): boolean {
  return granted.split(/\s+/).filter(Boolean).includes(required);
}

export class ExternalMcpOAuthStore {
  private readonly now: () => number;
  private readonly authCodeTtlMs: number;
  private readonly accessTokenTtlMs: number;
  private readonly refreshTokenTtlMs: number;
  private readonly maxDcrClients: number;
  readonly cimd: CimdResolver;

  constructor(
    private readonly file: string,
    options: ExternalMcpOAuthOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.authCodeTtlMs = options.authCodeTtlMs ?? OAUTH_AUTH_CODE_TTL_MS;
    this.accessTokenTtlMs = options.accessTokenTtlMs ?? OAUTH_ACCESS_TOKEN_TTL_MS;
    this.refreshTokenTtlMs = options.refreshTokenTtlMs ?? OAUTH_REFRESH_TOKEN_TTL_MS;
    this.maxDcrClients = Math.max(1, options.maxDcrClients ?? OAUTH_DCR_MAX_CLIENTS);
    this.cimd = options.cimd instanceof CimdResolver
      ? options.cimd
      : new CimdResolver({ ...options.cimd, now: options.cimd?.now ?? this.now });
  }

  load(): ExternalMcpOAuthFile {
    return loadOAuthFile(this.file);
  }

  private save(data: ExternalMcpOAuthFile): void {
    saveOAuthFile(this.file, data, this.now(), this.maxDcrClients);
  }

  registerDcrClient(raw: unknown): DcrRegistrationResult {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        error_description: 'Request body must be a JSON object',
      };
    }
    const body = raw as Record<string, unknown>;
    const authMethod = body.token_endpoint_auth_method ?? 'none';
    if (authMethod !== 'none') {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        error_description: 'Only public clients (token_endpoint_auth_method=none) are supported',
      };
    }
    if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0) {
      return {
        ok: false,
        error: 'invalid_redirect_uri',
        error_description: 'redirect_uris must be a non-empty array',
      };
    }
    if (body.redirect_uris.length > OAUTH_DCR_MAX_REDIRECT_URIS) {
      return {
        ok: false,
        error: 'invalid_redirect_uri',
        error_description: `redirect_uris cannot exceed ${OAUTH_DCR_MAX_REDIRECT_URIS} entries`,
      };
    }
    const redirectUris: string[] = [];
    for (const uri of body.redirect_uris) {
      const valid = validateRedirectUri(uri);
      if (!valid) {
        return {
          ok: false,
          error: 'invalid_redirect_uri',
          error_description: 'Invalid redirect_uri',
        };
      }
      if (!redirectUris.includes(valid)) redirectUris.push(valid);
    }

    const grantTypesRaw = body.grant_types ?? ['authorization_code', 'refresh_token'];
    if (
      !isStringArray(grantTypesRaw) ||
      grantTypesRaw.length === 0 ||
      grantTypesRaw.some((g) => !ALLOWED_GRANT_TYPES.has(g))
    ) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        error_description: 'Unsupported grant_types',
      };
    }
    const grantTypes = [...new Set(grantTypesRaw)];

    const responseTypesRaw = body.response_types ?? ['code'];
    if (
      !isStringArray(responseTypesRaw) ||
      responseTypesRaw.length === 0 ||
      responseTypesRaw.some((r) => !ALLOWED_RESPONSE_TYPES.has(r))
    ) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        error_description: 'Unsupported response_types',
      };
    }
    const responseTypes = [...new Set(responseTypesRaw)];

    const nowMs = this.now();
    const record: DcrClientRecord = {
      clientId: `${OAUTH_DCR_CLIENT_PREFIX}${randomBytes(12).toString('base64url')}`,
      clientName: sanitizeOAuthClientName(body.client_name, 'MCP Client'),
      redirectUris,
      grantTypes,
      responseTypes,
      tokenEndpointAuthMethod: 'none',
      createdAt: nowMs,
    };

    const data = this.load();
    pruneDcrClients(data, nowMs, Math.max(0, this.maxDcrClients - 1));
    if (data.clients.length >= this.maxDcrClients) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        error_description: 'Too many registered DCR clients',
      };
    }
    data.clients.push(record);
    this.save(data);
    log.info(`registered external MCP OAuth DCR client ${record.clientId} (${record.clientName})`);

    return {
      ok: true,
      client: {
        client_id: record.clientId,
        client_id_issued_at: Math.floor(nowMs / 1000),
        client_name: record.clientName,
        redirect_uris: record.redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: record.grantTypes,
        response_types: record.responseTypes,
      },
    };
  }

  async resolveClient(clientId: string): Promise<ResolvedOAuthClient | null> {
    if (!clientId) return null;
    if (isCimdClientId(clientId)) {
      try {
        const meta = await this.cimd.resolve(clientId);
        return {
          clientId: meta.clientId,
          clientName: meta.clientName,
          clientType: 'cimd',
          redirectUris: meta.redirectUris,
        };
      } catch (error) {
        if (error instanceof CimdFetchError) {
          log.warn(`CIMD client resolution failed for ${clientId}: ${error.code} (${error.message})`);
        }
        return null;
      }
    }
    const data = this.load();
    const found = data.clients.find((entry) => entry.clientId === clientId);
    if (!found) return null;
    return {
      clientId: found.clientId,
      clientName: found.clientName,
      clientType: 'dcr',
      redirectUris: found.redirectUris,
    };
  }

  issueAuthorizationCode(params: {
    client: ResolvedOAuthClient;
    redirectUri: string;
    codeChallenge: string;
    resource: string;
    scope: string;
  }): string {
    const nowMs = this.now();
    const code = `${OAUTH_AUTH_CODE_PREFIX}${randomBytes(24).toString('base64url')}`;
    const record: AuthCodeRecord = {
      codeHash: sha256Hex(code),
      clientId: params.client.clientId,
      clientName: params.client.clientName,
      clientType: params.client.clientType,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      codeChallengeMethod: 'S256',
      resource: params.resource,
      scope: params.scope,
      issuedAt: nowMs,
      expiresAt: nowMs + this.authCodeTtlMs,
    };
    const data = this.load();
    data.codes.push(record);
    this.save(data);
    return code;
  }

  exchangeAuthorizationCode(params: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource?: string;
  }): OAuthTokenExchangeResult {
    const nowMs = this.now();
    const data = this.load();
    const isCimd = isCimdClientId(params.clientId);
    if (!isCimd && !data.clients.some((entry) => entry.clientId === params.clientId)) {
      return { ok: false, error: 'invalid_client', error_description: 'Unknown client_id' };
    }

    const codeHash = sha256Hex(params.code);
    const codeRecord = data.codes.find((entry) => digestEquals(codeHash, entry.codeHash));
    if (!codeRecord) {
      return { ok: false, error: 'invalid_grant', error_description: 'Invalid authorization code' };
    }

    if (codeRecord.usedAt != null) {
      this.revokeByCodeHash(data, codeRecord.codeHash, nowMs);
      this.save(data);
      log.warn(`authorization code replay detected for client ${codeRecord.clientId}`);
      return { ok: false, error: 'invalid_grant', error_description: 'Authorization code already used' };
    }

    if (codeRecord.expiresAt <= nowMs) {
      return { ok: false, error: 'invalid_grant', error_description: 'Authorization code expired' };
    }
    if (codeRecord.clientId !== params.clientId) {
      return { ok: false, error: 'invalid_grant', error_description: 'client_id mismatch' };
    }
    if (codeRecord.redirectUri !== params.redirectUri) {
      return { ok: false, error: 'invalid_grant', error_description: 'redirect_uri mismatch' };
    }
    if (params.resource !== undefined) {
      const normalized = normalizeMcpResourceUrl(params.resource);
      if (!normalized || normalized !== codeRecord.resource) {
        return { ok: false, error: 'invalid_grant', error_description: 'resource mismatch' };
      }
    }
    if (!verifyPkceS256(params.codeVerifier, codeRecord.codeChallenge)) {
      return { ok: false, error: 'invalid_grant', error_description: 'Invalid PKCE code_verifier' };
    }

    const existingAuth = data.authorizations.find((entry) => entry.clientId === codeRecord.clientId);
    if (existingAuth?.revokedAt != null && existingAuth.revokedAt > codeRecord.issuedAt) {
      return { ok: false, error: 'invalid_grant', error_description: 'Client authorization was revoked' };
    }

    codeRecord.usedAt = nowMs;
    const familyId = `fam_${randomBytes(8).toString('base64url')}`;
    const issued = this.mintTokenPair(data, {
      clientId: codeRecord.clientId,
      resource: codeRecord.resource,
      scope: codeRecord.scope,
      familyId,
      codeHash: codeRecord.codeHash,
      nowMs,
    });

    if (existingAuth) {
      existingAuth.clientName = codeRecord.clientName;
      existingAuth.clientType = codeRecord.clientType;
      existingAuth.scope = codeRecord.scope;
      existingAuth.authorizedAt = nowMs;
      existingAuth.lastUsedAt = nowMs;
      delete existingAuth.revokedAt;
    } else {
      data.authorizations.push({
        clientId: codeRecord.clientId,
        clientName: codeRecord.clientName,
        clientType: codeRecord.clientType,
        scope: codeRecord.scope,
        authorizedAt: nowMs,
        lastUsedAt: nowMs,
      });
    }

    this.save(data);
    return issued;
  }

  refreshTokens(params: {
    refreshToken: string;
    clientId?: string;
    resource?: string;
    scope?: string;
  }): OAuthTokenExchangeResult {
    const nowMs = this.now();
    const data = this.load();
    const refreshHash = sha256Hex(params.refreshToken);
    const refreshRecord = data.refreshTokens.find((entry) => digestEquals(refreshHash, entry.tokenHash));
    if (!refreshRecord) {
      return { ok: false, error: 'invalid_grant', error_description: 'Invalid refresh_token' };
    }
    if (refreshRecord.revokedAt != null) {
      return { ok: false, error: 'invalid_grant', error_description: 'Refresh token revoked' };
    }
    if (refreshRecord.rotatedAt != null) {
      this.revokeFamily(data, refreshRecord.familyId, nowMs);
      this.save(data);
      log.warn(`refresh token reuse detected for client ${refreshRecord.clientId}`);
      return { ok: false, error: 'invalid_grant', error_description: 'Refresh token reuse detected' };
    }
    if (refreshRecord.expiresAt <= nowMs) {
      return { ok: false, error: 'invalid_grant', error_description: 'Refresh token expired' };
    }
    if (params.clientId !== undefined && params.clientId !== refreshRecord.clientId) {
      return { ok: false, error: 'invalid_grant', error_description: 'client_id mismatch' };
    }

    const auth = data.authorizations.find((entry) => entry.clientId === refreshRecord.clientId);
    if (!auth || auth.revokedAt != null) {
      return { ok: false, error: 'invalid_grant', error_description: 'Client authorization revoked' };
    }

    if (params.resource !== undefined) {
      const normalized = normalizeMcpResourceUrl(params.resource);
      if (!normalized || normalized !== refreshRecord.resource) {
        return { ok: false, error: 'invalid_grant', error_description: 'resource mismatch' };
      }
    }

    let targetScope = refreshRecord.scope;
    if (params.scope !== undefined && params.scope.trim() !== '') {
      const parsedScope = parseRequestedScope(params.scope);
      if (!parsedScope.ok || !isScopeSubset(parsedScope.scope, refreshRecord.scope)) {
        return { ok: false, error: 'invalid_scope', error_description: 'Requested scope exceeds granted scope' };
      }
      targetScope = parsedScope.scope;
    }

    refreshRecord.rotatedAt = nowMs;
    auth.lastUsedAt = nowMs;
    const issued = this.mintTokenPair(data, {
      clientId: refreshRecord.clientId,
      resource: refreshRecord.resource,
      scope: targetScope,
      familyId: refreshRecord.familyId,
      codeHash: refreshRecord.codeHash,
      nowMs,
    });

    this.save(data);
    return issued;
  }

  revokeToken(token: string): boolean {
    if (!token || typeof token !== 'string') return false;
    const nowMs = this.now();
    const data = this.load();
    const hash = sha256Hex(token);
    let changed = false;

    const access = data.accessTokens.find((entry) => digestEquals(hash, entry.tokenHash));
    if (access && access.revokedAt == null) {
      access.revokedAt = nowMs;
      changed = true;
    }

    const refresh = data.refreshTokens.find((entry) => digestEquals(hash, entry.tokenHash));
    if (refresh && this.revokeFamily(data, refresh.familyId, nowMs)) {
      changed = true;
    }

    if (changed) this.save(data);
    return changed;
  }

  verifyAccessToken(
    token: string,
    expectedResource: string,
    requiredScope = EXTERNAL_MCP_OAUTH_SCOPE,
  ): OAuthAccessTokenVerifyResult {
    if (typeof token !== 'string' || !token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) {
      return { ok: false, reason: 'invalid_token' };
    }
    const nowMs = this.now();
    const data = this.load();
    const hash = sha256Hex(token);
    const record = data.accessTokens.find((entry) => digestEquals(hash, entry.tokenHash));
    if (!record || record.revokedAt != null || record.expiresAt <= nowMs) {
      return { ok: false, reason: 'invalid_token' };
    }
    if (record.resource !== expectedResource) {
      return { ok: false, reason: 'invalid_token' };
    }
    const auth = data.authorizations.find((entry) => entry.clientId === record.clientId);
    if (!auth || auth.revokedAt != null) {
      return { ok: false, reason: 'invalid_token' };
    }
    if (!hasRequiredMcpScope(record.scope, requiredScope)) {
      return { ok: false, reason: 'insufficient_scope' };
    }
    if (auth.lastUsedAt == null || nowMs - auth.lastUsedAt >= LAST_USED_FLUSH_MS) {
      auth.lastUsedAt = nowMs;
      this.save(data);
    }
    return { ok: true, clientId: record.clientId, scope: record.scope };
  }

  listAuthorizedClients(): ExternalMcpOAuthClientView[] {
    const data = this.load();
    return data.authorizations
      .filter((entry) => entry.revokedAt == null)
      .sort((a, b) => b.authorizedAt - a.authorizedAt)
      .map((entry) => ({
        clientId: entry.clientId,
        clientName: entry.clientName,
        clientType: entry.clientType,
        scope: entry.scope,
        authorizedAt: entry.authorizedAt,
        ...(entry.lastUsedAt !== undefined ? { lastUsedAt: entry.lastUsedAt } : {}),
      }));
  }

  revokeAuthorizedClient(clientId: string): boolean {
    const target = clientId.trim();
    if (!target) return false;
    const nowMs = this.now();
    const data = this.load();
    const auth = data.authorizations.find((entry) => entry.clientId === target && entry.revokedAt == null);
    if (!auth) return false;

    auth.revokedAt = nowMs;
    for (const code of data.codes) {
      if (code.clientId === target && code.usedAt == null) code.usedAt = nowMs;
    }
    for (const token of data.accessTokens) {
      if (token.clientId === target && token.revokedAt == null) token.revokedAt = nowMs;
    }
    for (const token of data.refreshTokens) {
      if (token.clientId === target && token.revokedAt == null) token.revokedAt = nowMs;
    }

    this.save(data);
    log.info(`revoked external MCP OAuth authorization for client ${target}`);
    return true;
  }

  private mintTokenPair(
    data: ExternalMcpOAuthFile,
    params: {
      clientId: string;
      resource: string;
      scope: string;
      familyId: string;
      codeHash?: string;
      nowMs: number;
    },
  ): Extract<OAuthTokenExchangeResult, { ok: true }> {
    const accessToken = `${OAUTH_ACCESS_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const refreshToken = `${OAUTH_REFRESH_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;

    data.accessTokens.push({
      id: `mcpat_${randomBytes(6).toString('base64url')}`,
      tokenHash: sha256Hex(accessToken),
      clientId: params.clientId,
      resource: params.resource,
      scope: params.scope,
      familyId: params.familyId,
      ...(params.codeHash ? { codeHash: params.codeHash } : {}),
      issuedAt: params.nowMs,
      expiresAt: params.nowMs + this.accessTokenTtlMs,
    });

    data.refreshTokens.push({
      id: `mcprt_${randomBytes(6).toString('base64url')}`,
      tokenHash: sha256Hex(refreshToken),
      clientId: params.clientId,
      resource: params.resource,
      scope: params.scope,
      familyId: params.familyId,
      ...(params.codeHash ? { codeHash: params.codeHash } : {}),
      issuedAt: params.nowMs,
      expiresAt: params.nowMs + this.refreshTokenTtlMs,
    });

    return {
      ok: true,
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.floor(this.accessTokenTtlMs / 1000)),
      refresh_token: refreshToken,
      scope: params.scope,
    };
  }

  private revokeFamily(data: ExternalMcpOAuthFile, familyId: string, nowMs: number): boolean {
    let changed = false;
    for (const entry of data.accessTokens) {
      if (entry.familyId === familyId && entry.revokedAt == null) {
        entry.revokedAt = nowMs;
        changed = true;
      }
    }
    for (const entry of data.refreshTokens) {
      if (entry.familyId === familyId && entry.revokedAt == null) {
        entry.revokedAt = nowMs;
        changed = true;
      }
    }
    return changed;
  }

  private revokeByCodeHash(data: ExternalMcpOAuthFile, codeHash: string, nowMs: number): void {
    for (const entry of data.accessTokens) {
      if (entry.codeHash === codeHash && entry.revokedAt == null) entry.revokedAt = nowMs;
    }
    for (const entry of data.refreshTokens) {
      if (entry.codeHash === codeHash && entry.revokedAt == null) entry.revokedAt = nowMs;
    }
  }
}
