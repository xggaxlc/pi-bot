import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ExternalMcpOAuthClientType } from '../../contracts/external-mcp.js';

const STALE_CODE_GRACE_MS = 10 * 60 * 1000;
const STALE_TOKEN_GRACE_MS = 24 * 60 * 60 * 1000;
export const DCR_CLIENT_MAX_ENTRIES = 1000;
export const DCR_STALE_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;

export interface DcrClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: 'none';
  createdAt: number;
}

export interface AuthorizedClientRecord {
  clientId: string;
  clientName: string;
  clientType: ExternalMcpOAuthClientType;
  scope: string;
  authorizedAt: number;
  lastUsedAt?: number;
  revokedAt?: number;
}

export interface AuthCodeRecord {
  codeHash: string;
  clientId: string;
  clientName: string;
  clientType: ExternalMcpOAuthClientType;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  resource: string;
  scope: string;
  issuedAt: number;
  expiresAt: number;
  usedAt?: number;
}

export interface AccessTokenRecord {
  id: string;
  tokenHash: string;
  clientId: string;
  resource: string;
  scope: string;
  familyId: string;
  codeHash?: string;
  issuedAt: number;
  expiresAt: number;
  revokedAt?: number;
}

export interface RefreshTokenRecord {
  id: string;
  tokenHash: string;
  clientId: string;
  resource: string;
  scope: string;
  familyId: string;
  codeHash?: string;
  issuedAt: number;
  expiresAt: number;
  rotatedAt?: number;
  revokedAt?: number;
}

export interface ExternalMcpOAuthFile {
  version: 1;
  clients: DcrClientRecord[];
  authorizations: AuthorizedClientRecord[];
  codes: AuthCodeRecord[];
  accessTokens: AccessTokenRecord[];
  refreshTokens: RefreshTokenRecord[];
}

export function emptyOAuthFile(): ExternalMcpOAuthFile {
  return {
    version: 1,
    clients: [],
    authorizations: [],
    codes: [],
    accessTokens: [],
    refreshTokens: [],
  };
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function normalizeDcrClient(value: unknown): DcrClientRecord | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.clientId !== 'string' ||
    typeof raw.clientName !== 'string' ||
    !isStringArray(raw.redirectUris) ||
    !isStringArray(raw.grantTypes) ||
    !isStringArray(raw.responseTypes) ||
    raw.tokenEndpointAuthMethod !== 'none' ||
    typeof raw.createdAt !== 'number'
  ) {
    return undefined;
  }
  return {
    clientId: raw.clientId,
    clientName: raw.clientName,
    redirectUris: raw.redirectUris,
    grantTypes: raw.grantTypes,
    responseTypes: raw.responseTypes,
    tokenEndpointAuthMethod: 'none',
    createdAt: raw.createdAt,
  };
}

function normalizeAuthorization(value: unknown): AuthorizedClientRecord | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.clientId !== 'string' ||
    typeof raw.clientName !== 'string' ||
    (raw.clientType !== 'dcr' && raw.clientType !== 'cimd') ||
    typeof raw.scope !== 'string' ||
    typeof raw.authorizedAt !== 'number'
  ) {
    return undefined;
  }
  return {
    clientId: raw.clientId,
    clientName: raw.clientName,
    clientType: raw.clientType,
    scope: raw.scope,
    authorizedAt: raw.authorizedAt,
    ...(typeof raw.lastUsedAt === 'number' ? { lastUsedAt: raw.lastUsedAt } : {}),
    ...(typeof raw.revokedAt === 'number' ? { revokedAt: raw.revokedAt } : {}),
  };
}

function normalizeAuthCode(value: unknown): AuthCodeRecord | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.codeHash !== 'string' ||
    typeof raw.clientId !== 'string' ||
    typeof raw.clientName !== 'string' ||
    (raw.clientType !== 'dcr' && raw.clientType !== 'cimd') ||
    typeof raw.redirectUri !== 'string' ||
    typeof raw.codeChallenge !== 'string' ||
    raw.codeChallengeMethod !== 'S256' ||
    typeof raw.resource !== 'string' ||
    typeof raw.scope !== 'string' ||
    typeof raw.issuedAt !== 'number' ||
    typeof raw.expiresAt !== 'number'
  ) {
    return undefined;
  }
  return {
    codeHash: raw.codeHash,
    clientId: raw.clientId,
    clientName: raw.clientName,
    clientType: raw.clientType,
    redirectUri: raw.redirectUri,
    codeChallenge: raw.codeChallenge,
    codeChallengeMethod: 'S256',
    resource: raw.resource,
    scope: raw.scope,
    issuedAt: raw.issuedAt,
    expiresAt: raw.expiresAt,
    ...(typeof raw.usedAt === 'number' ? { usedAt: raw.usedAt } : {}),
  };
}

function normalizeTokenRecord<T extends AccessTokenRecord | RefreshTokenRecord>(
  value: unknown,
  isRefresh: boolean,
): T | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.id !== 'string' ||
    typeof raw.tokenHash !== 'string' ||
    typeof raw.clientId !== 'string' ||
    typeof raw.resource !== 'string' ||
    typeof raw.scope !== 'string' ||
    typeof raw.familyId !== 'string' ||
    typeof raw.issuedAt !== 'number' ||
    typeof raw.expiresAt !== 'number'
  ) {
    return undefined;
  }
  const base: AccessTokenRecord & { rotatedAt?: number } = {
    id: raw.id,
    tokenHash: raw.tokenHash,
    clientId: raw.clientId,
    resource: raw.resource,
    scope: raw.scope,
    familyId: raw.familyId,
    ...(typeof raw.codeHash === 'string' ? { codeHash: raw.codeHash } : {}),
    issuedAt: raw.issuedAt,
    expiresAt: raw.expiresAt,
    ...(typeof raw.revokedAt === 'number' ? { revokedAt: raw.revokedAt } : {}),
    ...(isRefresh && typeof raw.rotatedAt === 'number' ? { rotatedAt: raw.rotatedAt } : {}),
  };
  return base as T;
}

export function loadOAuthFile(file: string): ExternalMcpOAuthFile {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ExternalMcpOAuthFile>;
    if (!parsed || parsed.version !== 1) return emptyOAuthFile();
    return {
      version: 1,
      clients: Array.isArray(parsed.clients)
        ? parsed.clients.map(normalizeDcrClient).filter((x): x is DcrClientRecord => !!x)
        : [],
      authorizations: Array.isArray(parsed.authorizations)
        ? parsed.authorizations.map(normalizeAuthorization).filter((x): x is AuthorizedClientRecord => !!x)
        : [],
      codes: Array.isArray(parsed.codes)
        ? parsed.codes.map(normalizeAuthCode).filter((x): x is AuthCodeRecord => !!x)
        : [],
      accessTokens: Array.isArray(parsed.accessTokens)
        ? parsed.accessTokens
            .map((x) => normalizeTokenRecord<AccessTokenRecord>(x, false))
            .filter((x): x is AccessTokenRecord => !!x)
        : [],
      refreshTokens: Array.isArray(parsed.refreshTokens)
        ? parsed.refreshTokens
            .map((x) => normalizeTokenRecord<RefreshTokenRecord>(x, true))
            .filter((x): x is RefreshTokenRecord => !!x)
        : [],
    };
  } catch {
    return emptyOAuthFile();
  }
}

export function pruneDcrClients(
  data: ExternalMcpOAuthFile,
  nowMs: number,
  maxEntries = DCR_CLIENT_MAX_ENTRIES,
): void {
  const authorizedIds = new Set(
    data.authorizations.filter((entry) => entry.revokedAt == null).map((entry) => entry.clientId),
  );
  const latestRevokedAt = new Map<string, number>();
  for (const auth of data.authorizations) {
    if (auth.revokedAt != null) {
      const prev = latestRevokedAt.get(auth.clientId) ?? 0;
      if (auth.revokedAt > prev) latestRevokedAt.set(auth.clientId, auth.revokedAt);
    }
  }
  data.clients = data.clients.filter((entry) => {
    if (authorizedIds.has(entry.clientId)) return true;
    const anchor = Math.max(entry.createdAt, latestRevokedAt.get(entry.clientId) ?? 0);
    return anchor + DCR_STALE_CLIENT_TTL_MS > nowMs;
  });
  if (data.clients.length > maxEntries) {
    const excess = data.clients.length - maxEntries;
    const evictIds = new Set(
      data.clients
        .filter((entry) => !authorizedIds.has(entry.clientId))
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(0, excess)
        .map((entry) => entry.clientId),
    );
    data.clients = data.clients.filter((entry) => !evictIds.has(entry.clientId));
  }
}

export function saveOAuthFile(
  file: string,
  data: ExternalMcpOAuthFile,
  nowMs: number,
  maxDcrClients = DCR_CLIENT_MAX_ENTRIES,
): void {
  pruneDcrClients(data, nowMs, maxDcrClients);
  data.codes = data.codes.filter((entry) => entry.expiresAt + STALE_CODE_GRACE_MS > nowMs);
  data.accessTokens = data.accessTokens.filter(
    (entry) => (entry.revokedAt == null && entry.expiresAt > nowMs) || entry.expiresAt + STALE_TOKEN_GRACE_MS > nowMs,
  );
  data.refreshTokens = data.refreshTokens.filter((entry) => entry.expiresAt + STALE_TOKEN_GRACE_MS > nowMs);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}
