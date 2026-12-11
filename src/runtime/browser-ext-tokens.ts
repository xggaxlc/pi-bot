import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 浏览器扩展资产 token 的落盘存储（只存哈希）。
 *
 * 模型：token 绑「浏览器资产」（一台浏览器的扩展安装），不再绑单个 bot——
 * 任何 Bot 都能经中继使用已连接资产。明文 token 只在铸造时返回一次；文件只存
 * sha256 哈希与资产元信息。校验时重新读文件，所以
 * `scripts/mint-browser-ext-token.mjs` 直接往同一文件追加记录也能被运行中的
 * 服务认出来——两处文件格式必须一致，改这里时同步改脚本。
 *
 * 一次性配对（网页一键连接）：铸造时带 `pairingExpiresAt`（默认 5 分钟）；
 * 扩展首次 WS 鉴权通过即消费（记 `consumedAt` 并清掉配对过期），此后同一
 * token 作为长期资产凭证使用，直到被撤销。未在窗口内首次使用的配对 token
 * 过期作废。手动铸造的资产 token 无配对窗口，铸出即可用、撤销前长期有效。
 *
 * 文件格式 v2。旧 v1（bot 绑定）记录升级后直接丢弃、原样文件会被空 v2 覆盖——
 * 旧 token 失效属预期，测试实例需重新配对。
 */
export interface BrowserExtAssetRecord {
  assetId: string;
  label: string;
  /** sha256(token) 的十六进制。不存明文。 */
  hash: string;
  createdAt: number;
  lastSeenAt: number;
  /** 被撤销的资产：token 与连接立即失效，记录保留供资产列表展示。 */
  revokedAt?: number;
  /** 一次性配对窗口截止（epoch ms）；消费后清除。 */
  pairingExpiresAt?: number;
  /** 一次性配对被首次连接消费的时间。 */
  consumedAt?: number;
}

export interface BrowserExtTokenFile {
  version: 2;
  assets: BrowserExtAssetRecord[];
}

export type BrowserExtTokenVerifyResult =
  | { ok: true; assetId: string; label: string }
  | { ok: false; code: 'bad_token' | 'expired' | 'revoked'; message: string };

/** 一次性配对 token 的窗口时长：5 分钟。 */
export const BROWSER_EXT_PAIRING_TTL_MS = 5 * 60 * 1000;

export function hashBrowserExtToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function mintBrowserExtTokenValue(): string {
  return `pbt_${randomBytes(24).toString('base64url')}`;
}

export function mintBrowserExtAssetId(): string {
  return `asset_${randomBytes(9).toString('base64url')}`;
}

export function sanitizeBrowserExtAssetLabel(label: string | undefined, fallback = '浏览器扩展'): string {
  const text = (label ?? '').trim().slice(0, 60);
  return text || fallback;
}

function emptyTokenFile(): BrowserExtTokenFile {
  return { version: 2, assets: [] };
}

function digestEquals(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function isAssetRecord(v: unknown): v is BrowserExtAssetRecord {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.assetId === 'string' &&
    typeof r.label === 'string' &&
    typeof r.hash === 'string' &&
    typeof r.createdAt === 'number' &&
    typeof r.lastSeenAt === 'number'
  );
}

export class BrowserExtTokenStore {
  constructor(
    private readonly file: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  load(): BrowserExtTokenFile {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw) as Partial<BrowserExtTokenFile>;
      // v1 老文件（bot 绑定 tokens 数组）在此按空 v2 处理：旧 token 失效属预期。
      if (!parsed || parsed.version !== 2 || !Array.isArray(parsed.assets)) return emptyTokenFile();
      return { version: 2, assets: parsed.assets.filter(isAssetRecord) };
    } catch {
      return emptyTokenFile();
    }
  }

  private save(data: BrowserExtTokenFile): void {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.file);
  }

  /** 未被消费且配对窗口已过的资产已无用，在铸造时顺手清掉（撤销的保留）。 */
  private prune(data: BrowserExtTokenFile): BrowserExtTokenFile {
    const now = this.now();
    return {
      version: 2,
      assets: data.assets.filter(
        (a) => a.revokedAt != null || a.consumedAt != null || a.pairingExpiresAt == null || a.pairingExpiresAt > now,
      ),
    };
  }

  private mintRecord(label: string, pairingExpiresAt?: number): { record: BrowserExtAssetRecord; token: string } {
    const token = mintBrowserExtTokenValue();
    const createdAt = this.now();
    const record: BrowserExtAssetRecord = {
      assetId: mintBrowserExtAssetId(),
      label: sanitizeBrowserExtAssetLabel(label),
      hash: hashBrowserExtToken(token),
      createdAt,
      lastSeenAt: createdAt,
      ...(pairingExpiresAt != null ? { pairingExpiresAt } : {}),
    };
    const data = this.prune(this.load());
    data.assets.push(record);
    this.save(data);
    return { record, token };
  }

  /** 铸造长期资产 token（手动兜底入口用）。 */
  mintAsset(label?: string): { token: string; assetId: string; label: string } {
    const { record, token } = this.mintRecord(label ?? '手动 token');
    return { token, assetId: record.assetId, label: record.label };
  }

  /** 铸造一次性配对 token（网页一键连接用，5 分钟窗口、首次连接消费）。 */
  mintPairing(
    label?: string,
    ttlMs: number = BROWSER_EXT_PAIRING_TTL_MS,
  ): { token: string; assetId: string; label: string; expiresAt: number } {
    const expiresAt = this.now() + ttlMs;
    const { record, token } = this.mintRecord(label ?? '网页一键配对', expiresAt);
    return { token, assetId: record.assetId, label: record.label, expiresAt };
  }

  /** 撤销资产：其 token 校验立即失败（中继侧连接由调用方一并断开）。 */
  revoke(assetId: string): boolean {
    const data = this.load();
    const record = data.assets.find((a) => a.assetId === assetId);
    if (!record || record.revokedAt != null) return false;
    record.revokedAt = this.now();
    this.save(data);
    return true;
  }

  // 默认列表不含已撤销资产（status/界面只看未撤销）；记录保留，仅用于拒绝旧 token，不得删（删了旧 token 会复活）。
  list(options: { includeRevoked?: boolean } = {}): BrowserExtAssetRecord[] {
    return this.load()
      .assets.filter((a) => options.includeRevoked === true || a.revokedAt == null)
      .map((a) => ({ ...a }));
  }

  /**
   * 校验明文 token 并返回资产。一性配对 token 首次通过时在此消费
   * （记 consumedAt、清配对过期），之后按长期资产 token 使用。
   */
  verify(token: string): BrowserExtTokenVerifyResult {
    if (!token) return { ok: false, code: 'bad_token', message: '缺少配对 token' };
    const hash = hashBrowserExtToken(token);
    const data = this.load();
    const record = data.assets.find((a) => digestEquals(a.hash, hash));
    if (!record) return { ok: false, code: 'bad_token', message: '配对 token 无效' };
    if (record.revokedAt != null) {
      return { ok: false, code: 'revoked', message: '该浏览器资产已被撤销，请在平台页重新连接' };
    }
    const now = this.now();
    if (record.pairingExpiresAt != null && record.consumedAt == null) {
      if (record.pairingExpiresAt <= now) {
        return { ok: false, code: 'expired', message: '配对已过期，请回到平台页重新点「连接此浏览器」' };
      }
      record.consumedAt = now;
      delete record.pairingExpiresAt;
    }
    record.lastSeenAt = now;
    this.save(data);
    return { ok: true, assetId: record.assetId, label: record.label };
  }
}
