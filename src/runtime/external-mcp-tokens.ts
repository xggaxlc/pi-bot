import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../log.js';
import type { ExternalMcpTokenView } from '../contracts/external-mcp.js';

const log = createLogger('external-mcp-tokens');

/**
 * 外部 MCP 接入的长期令牌（`pbm_...`）。只存 sha256 哈希；明文只在创建时返回一次。
 * 记录保留 revokedAt 供审计与拒绝旧令牌，列表默认只返回未撤销的令牌。
 */
export interface ExternalMcpTokenRecord {
  id: string;
  label: string;
  /** sha256(token) 的十六进制。不存明文。 */
  hash: string;
  createdAt: number;
  revokedAt?: number;
}

export interface ExternalMcpTokenFile {
  version: 1;
  tokens: ExternalMcpTokenRecord[];
}

export type ExternalMcpTokenVerifyResult =
  | { ok: true; id: string; label: string }
  | { ok: false; code: 'bad_token' | 'revoked' };

export const EXTERNAL_MCP_TOKEN_PREFIX = 'pbm_';
export const EXTERNAL_MCP_TOKEN_LABEL_MAX = 40;
export const EXTERNAL_MCP_TOKEN_DEFAULT_LABEL = '外部接入';

export function hashExternalMcpToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function mintExternalMcpTokenValue(): string {
  return `${EXTERNAL_MCP_TOKEN_PREFIX}${randomBytes(24).toString('base64url')}`;
}

export function mintExternalMcpTokenId(): string {
  return `exttok_${randomBytes(6).toString('base64url')}`;
}

export function sanitizeExternalMcpTokenLabel(label: unknown): string {
  const text = Array.from(String(label ?? '').replace(/\s+/g, ' ').trim())
    .slice(0, EXTERNAL_MCP_TOKEN_LABEL_MAX)
    .join('')
    .trim();
  return text || EXTERNAL_MCP_TOKEN_DEFAULT_LABEL;
}

function emptyTokenFile(): ExternalMcpTokenFile {
  return { version: 1, tokens: [] };
}

function normalizeRecord(value: unknown): ExternalMcpTokenRecord | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.id !== 'string' ||
    typeof raw.label !== 'string' ||
    typeof raw.hash !== 'string' ||
    typeof raw.createdAt !== 'number'
  ) {
    return undefined;
  }
  const record: ExternalMcpTokenRecord = {
    id: raw.id,
    label: raw.label,
    hash: raw.hash,
    createdAt: raw.createdAt,
  };
  if (typeof raw.revokedAt === 'number') record.revokedAt = raw.revokedAt;
  return record;
}

function digestEquals(providedHash: string, expectedHash: string): boolean {
  const a = Buffer.from(providedHash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

export class ExternalMcpTokenStore {
  constructor(
    private readonly file: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  load(): ExternalMcpTokenFile {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ExternalMcpTokenFile>;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.tokens)) return emptyTokenFile();
      return {
        version: 1,
        tokens: parsed.tokens.map(normalizeRecord).filter((record): record is ExternalMcpTokenRecord => !!record),
      };
    } catch {
      return emptyTokenFile();
    }
  }

  private save(data: ExternalMcpTokenFile): void {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  list(options: { includeRevoked?: boolean } = {}): ExternalMcpTokenView[] {
    const data = this.load();
    return data.tokens
      .filter((record) => options.includeRevoked === true || record.revokedAt == null)
      .map((record) => ({ id: record.id, label: record.label, createdAt: record.createdAt }));
  }

  create(label?: unknown): { token: string; record: ExternalMcpTokenView } {
    const data = this.load();
    const token = mintExternalMcpTokenValue();
    const record: ExternalMcpTokenRecord = {
      id: mintExternalMcpTokenId(),
      label: sanitizeExternalMcpTokenLabel(label),
      hash: hashExternalMcpToken(token),
      createdAt: this.now(),
    };
    data.tokens.push(record);
    this.save(data);
    log.info(`created external MCP token ${record.id}`);
    return {
      token,
      record: { id: record.id, label: record.label, createdAt: record.createdAt },
    };
  }

  revoke(id: string): boolean {
    const data = this.load();
    const record = data.tokens.find((entry) => entry.id === id);
    if (!record || record.revokedAt != null) return false;
    record.revokedAt = this.now();
    this.save(data);
    log.info(`revoked external MCP token ${record.id}`);
    return true;
  }

  verify(token: string): ExternalMcpTokenVerifyResult {
    if (typeof token !== 'string' || !token.startsWith(EXTERNAL_MCP_TOKEN_PREFIX)) {
      return { ok: false, code: 'bad_token' };
    }
    const hash = hashExternalMcpToken(token);
    let matched: ExternalMcpTokenRecord | undefined;
    for (const record of this.load().tokens) {
      if (digestEquals(hash, record.hash)) {
        matched = record;
        break;
      }
    }
    if (!matched) return { ok: false, code: 'bad_token' };
    if (matched.revokedAt != null) return { ok: false, code: 'revoked' };
    return { ok: true, id: matched.id, label: matched.label };
  }
}
