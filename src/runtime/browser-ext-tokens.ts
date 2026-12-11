import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 浏览器扩展资产 token 的落盘存储（只存哈希）。
 *
 * 模型：token 绑「浏览器资产」（一台浏览器里的一次扩展安装），任何 Bot 都能经中继
 * 使用已连接资产。唯一的签发入口是扩展弹窗用平台登录密码换令牌：
 * `POST /api/auth/browser-pair` 按扩展 instanceId 查找未撤销资产——有则轮换 token
 * （旧哈希作废、assetId 保留），无则新建「扩展登录」资产并把 instanceId 落记录。
 * 明文 token 只在签发时返回一次；文件只存 sha256 哈希与资产元信息。
 * 长期资产 token 撤销前一直有效。
 *
 * 文件格式 v2。读取旧 JSON 时多余字段（历史配对/远程资产字段）直接忽略，
 * 不写迁移；旧记录只要 hash 还在，原有长期 token 继续可用。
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
  /** 扩展安装实例 ID（扩展在 chrome.storage.local 生成）；登录换令牌按它复用资产。 */
  instanceId?: string;
}

export interface BrowserExtTokenFile {
  version: 2;
  assets: BrowserExtAssetRecord[];
}

export type BrowserExtTokenErrorCode = 'bad_token' | 'revoked';

export type BrowserExtTokenVerifyResult =
  | { ok: true; assetId: string; label: string }
  | { ok: false; code: BrowserExtTokenErrorCode; message: string };

/** 扩展 WebSocket 端点；扩展弹窗登录后由平台地址推导为 ws(s)://<host>/api/ext/ws。 */
export const BROWSER_EXT_WS_PATH = '/api/ext/ws';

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

/** 扩展实例 ID：随机 UUID/随机串（字母数字与 `_`/`-`），长度 8–128。 */
export function isBrowserExtInstanceId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value.trim());
}

function emptyTokenFile(): BrowserExtTokenFile {
  return { version: 2, assets: [] };
}

function digestEquals(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

/** 基础字段校验；历史记录里的多余字段（配对窗口、远程隧道等）一律忽略。 */
function normalizeAssetRecord(v: unknown): BrowserExtAssetRecord | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const r = v as Record<string, unknown>;
  if (
    typeof r.assetId !== 'string' ||
    typeof r.label !== 'string' ||
    typeof r.hash !== 'string' ||
    typeof r.createdAt !== 'number' ||
    typeof r.lastSeenAt !== 'number'
  ) {
    return undefined;
  }
  const record: BrowserExtAssetRecord = {
    assetId: r.assetId,
    label: r.label,
    hash: r.hash,
    createdAt: r.createdAt,
    lastSeenAt: r.lastSeenAt,
  };
  if (typeof r.revokedAt === 'number') record.revokedAt = r.revokedAt;
  if (isBrowserExtInstanceId(r.instanceId)) record.instanceId = r.instanceId.trim();
  return record;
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
      return {
        version: 2,
        assets: parsed.assets.map(normalizeAssetRecord).filter((a): a is BrowserExtAssetRecord => !!a),
      };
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

  /**
   * 登录换令牌：按 instanceId 找未撤销资产。
   * 命中则轮换 hash（旧 token 立即失效）并保留 assetId；不更新 lastSeenAt
   * （它是扩展 WS 真正连上的时间，由 verify 维护）。没有命中时新建「扩展登录」资产。
   */
  issueForInstance(
    instanceId: string,
    label: string = '扩展登录',
  ): { token: string; assetId: string; label: string } {
    const id = instanceId.trim();
    if (!isBrowserExtInstanceId(id)) throw new Error(`浏览器扩展实例 ID 不合法：${instanceId}`);
    const data = this.load();
    const record = data.assets.find((a) => a.instanceId === id && a.revokedAt == null);
    const token = mintBrowserExtTokenValue();
    if (record) {
      record.hash = hashBrowserExtToken(token);
      this.save(data);
      return { token, assetId: record.assetId, label: record.label };
    }
    const createdAt = this.now();
    const created: BrowserExtAssetRecord = {
      assetId: mintBrowserExtAssetId(),
      label: sanitizeBrowserExtAssetLabel(label, '扩展登录'),
      hash: hashBrowserExtToken(token),
      createdAt,
      lastSeenAt: createdAt,
      instanceId: id,
    };
    data.assets.push(created);
    this.save(data);
    return { token, assetId: created.assetId, label: created.label };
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

  /** 校验明文 token 并返回资产；通过时更新 lastSeenAt（最近一次连接时间）。 */
  verify(token: string): BrowserExtTokenVerifyResult {
    if (!token) return { ok: false, code: 'bad_token', message: '缺少资产 token' };
    const hash = hashBrowserExtToken(token);
    const data = this.load();
    const record = data.assets.find((a) => digestEquals(a.hash, hash));
    if (!record) return { ok: false, code: 'bad_token', message: '资产 token 无效' };
    if (record.revokedAt != null) {
      return { ok: false, code: 'revoked', message: '该浏览器资产已被撤销，请在扩展弹窗重新登录' };
    }
    record.lastSeenAt = this.now();
    this.save(data);
    return { ok: true, assetId: record.assetId, label: record.label };
  }
}
