import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../../log.js';

const log = createLogger('browser-ext-tokens');

/**
 * 浏览器扩展资产 token 的落盘存储（只存哈希）。
 *
 * 模型：token 绑「浏览器资产」（一台浏览器里的一次扩展安装），任何 Bot 都能经中继
 * 使用已连接资产。唯一的签发入口是扩展弹窗用平台登录密码换令牌：
 * `POST /api/auth/browser-pair` 按扩展 instanceId 查找未撤销资产——有则轮换 token
 * （旧哈希作废、assetId 保留），无则新建资产（名称由扩展传入，缺省「浏览器」）并把
 * instanceId 落记录。相同名称的活跃资产自动加序号（`名称 2`、`名称 3`…）。
 * 明文 token 只在签发时返回一次；文件只存 sha256 哈希与资产元信息。
 * 长期资产 token 撤销前一直有效。
 *
 * 容量：未撤销的活跃资产最多 20 条；超限时淘汰 lastSeenAt 最旧的一条（token 立即失效）。
 * 已撤销记录保留 7 天用于拒绝旧 token，之后在 load/save 时顺手剪枝；记录删除后旧 token
 * 的哈希不再匹配，校验结果同样是 bad_token（不会复活）。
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

/** 未撤销活跃资产的保留上限；超限淘汰 lastSeenAt 最旧的一条。 */
export const BROWSER_EXT_MAX_ACTIVE_ASSETS = 20;

/** 已撤销记录的保留时长；超过后剪枝（删除记录，旧 token 变 bad_token）。 */
export const BROWSER_EXT_REVOKED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function hashBrowserExtToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function mintBrowserExtTokenValue(): string {
  return `pbt_${randomBytes(24).toString('base64url')}`;
}

export function mintBrowserExtAssetId(): string {
  return `asset_${randomBytes(9).toString('base64url')}`;
}

/** 浏览器名称上限（按码点计）。 */
export const BROWSER_EXT_ASSET_LABEL_MAX = 30;

export function sanitizeBrowserExtAssetLabel(label: string | undefined, fallback = '浏览器'): string {
  const text = Array.from(String(label ?? '').replace(/\s+/g, ' ').trim())
    .slice(0, BROWSER_EXT_ASSET_LABEL_MAX)
    .join('')
    .trim();
  return text || fallback;
}

/** 同名前缀的活跃资产依次加序号：`名称` → `名称 2` → `名称 3`…（大小写不敏感）。 */
export function uniqueBrowserExtAssetLabel(
  desired: string | undefined,
  taken: Iterable<string>,
  fallback = '浏览器',
): string {
  const base = sanitizeBrowserExtAssetLabel(desired, fallback);
  const used = new Set(
    Array.from(taken, (label) => String(label ?? '').replace(/\s+/g, ' ').trim().toLowerCase()),
  );
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; ; n += 1) {
    const suffix = ` ${n}`;
    const head = Array.from(base).slice(0, BROWSER_EXT_ASSET_LABEL_MAX - Array.from(suffix).length).join('').trim();
    const candidate = `${head || fallback}${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

/** 把一个已存在的浏览器改名为 `label`（不改 token、不轮换连接）。 */
export type BrowserExtRenameResult =
  | { ok: true; label: string }
  | { ok: false; code: 'invalid_label' | 'not_found' | 'revoked'; message: string };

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

/** 剪掉超过保留期的已撤销记录；返回新对象（无变化时原样返回）。 */
function pruneRevokedAssets(
  data: BrowserExtTokenFile,
  now: number,
): { data: BrowserExtTokenFile; removed: number } {
  const assets = data.assets.filter(
    (a) => a.revokedAt == null || now - a.revokedAt < BROWSER_EXT_REVOKED_RETENTION_MS,
  );
  const removed = data.assets.length - assets.length;
  return removed > 0 ? { data: { version: 2, assets }, removed } : { data, removed: 0 };
}

/** 活跃资产超上限时按 lastSeenAt 从旧到新淘汰；返回被淘汰的记录（调用方负责断开其连接）。 */
function evictOverCap(data: BrowserExtTokenFile, protectedAssetId: string): BrowserExtAssetRecord[] {
  const evicted: BrowserExtAssetRecord[] = [];
  for (;;) {
    const active = data.assets.filter((a) => a.revokedAt == null);
    if (active.length <= BROWSER_EXT_MAX_ACTIVE_ASSETS) break;
    let oldest: BrowserExtAssetRecord | undefined;
    for (const asset of active) {
      if (asset.assetId === protectedAssetId) continue;
      if (!oldest || asset.lastSeenAt < oldest.lastSeenAt) oldest = asset;
    }
    if (!oldest) break;
    const index = data.assets.indexOf(oldest);
    if (index < 0) break;
    data.assets.splice(index, 1);
    evicted.push(oldest);
  }
  return evicted;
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
      const data: BrowserExtTokenFile = {
        version: 2,
        assets: parsed.assets.map(normalizeAssetRecord).filter((a): a is BrowserExtAssetRecord => !!a),
      };
      // 撤销记录过期即剪枝；顺手回写，避免只读路径（status）永远留着过期记录。
      const pruned = pruneRevokedAssets(data, this.now());
      if (pruned.removed > 0) {
        try {
          this.write(pruned.data);
        } catch {
          // 回写失败不影响本次读取：内存里已是剪枝后的视图。
        }
      }
      return pruned.data;
    } catch {
      return emptyTokenFile();
    }
  }

  private write(data: BrowserExtTokenFile): void {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.file);
  }

  private save(data: BrowserExtTokenFile): void {
    this.write(pruneRevokedAssets(data, this.now()).data);
  }

  /**
   * 登录换令牌：按 instanceId 找未撤销资产。
   * 命中则轮换 hash（旧 token 立即失效）并保留 assetId；不更新 lastSeenAt
   * （它是扩展 WS 真正连上的时间，由 verify 维护）。
   *
   * 名称三态（避免设置页刚改完名、被弹窗旧名字覆盖回去）：
   * - `record.label === baseLabel` 且 `label === baseLabel`：保持不动；
   * - `record.label === baseLabel` 且 `label !== baseLabel`：本机改了名，采用 `label`（重名加序号）；
   * - `record.label !== baseLabel`：名字在别处（设置页）改过，保持 `record.label`。
   *
   * 没有命中时新建资产（`label` 缺省「浏览器」，重名自动加序号）；活跃资产超过上限时
   * 淘汰 lastSeenAt 最旧的一条并在结果里返回其 assetId（供中继断开连接）。
   */
  issueForInstance(
    instanceId: string,
    label?: string,
    baseLabel?: string,
  ): { token: string; assetId: string; label: string; evicted?: string[] } {
    const id = instanceId.trim();
    if (!isBrowserExtInstanceId(id)) throw new Error(`浏览器扩展实例 ID 不合法：${instanceId}`);
    const data = this.load();
    const record = data.assets.find((a) => a.instanceId === id && a.revokedAt == null);
    const token = mintBrowserExtTokenValue();
    if (record) {
      const desired = sanitizeBrowserExtAssetLabel(label);
      const base = typeof baseLabel === 'string' ? baseLabel.trim() : '';
      if (base && record.label === base && desired !== base) {
        const taken = data.assets
          .filter((a) => a.revokedAt == null && a !== record)
          .map((a) => a.label);
        record.label = uniqueBrowserExtAssetLabel(desired, taken);
      }
      record.hash = hashBrowserExtToken(token);
      this.save(data);
      return { token, assetId: record.assetId, label: record.label };
    }
    const createdAt = this.now();
    const taken = data.assets.filter((a) => a.revokedAt == null).map((a) => a.label);
    const created: BrowserExtAssetRecord = {
      assetId: mintBrowserExtAssetId(),
      label: uniqueBrowserExtAssetLabel(label, taken),
      hash: hashBrowserExtToken(token),
      createdAt,
      lastSeenAt: createdAt,
      instanceId: id,
    };
    data.assets.push(created);
    const evicted = evictOverCap(data, created.assetId);
    this.save(data);
    for (const asset of evicted) {
      // 只记资产元信息，绝不打印令牌/哈希。
      log.warn(
        `browser-ext active asset cap (${BROWSER_EXT_MAX_ACTIVE_ASSETS}) reached: evicted asset ${asset.assetId} ` +
          `(label ${asset.label}, lastSeenAt ${asset.lastSeenAt})`,
      );
    }
    return {
      token,
      assetId: created.assetId,
      label: created.label,
      ...(evicted.length ? { evicted: evicted.map((a) => a.assetId) } : {}),
    };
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

  /**
   * 改名（设置页用）：只改显示名，不轮换 token、不更新 lastSeenAt。
   * 名称校验 1–30 字（按码点）；与其他活跃资产重名时自动加序号。
   */
  rename(assetId: string, label: string): BrowserExtRenameResult {
    const text = String(label ?? '').replace(/\s+/g, ' ').trim();
    if (!text || Array.from(text).length > BROWSER_EXT_ASSET_LABEL_MAX) {
      return { ok: false, code: 'invalid_label', message: `浏览器名称需为 1–${BROWSER_EXT_ASSET_LABEL_MAX} 个字符` };
    }
    const data = this.load();
    const record = data.assets.find((a) => a.assetId === assetId);
    if (!record) return { ok: false, code: 'not_found', message: '未找到该浏览器' };
    if (record.revokedAt != null) return { ok: false, code: 'revoked', message: '该浏览器已撤销，不能改名' };
    const taken = data.assets
      .filter((a) => a.revokedAt == null && a !== record)
      .map((a) => a.label);
    record.label = uniqueBrowserExtAssetLabel(text, taken);
    this.save(data);
    return { ok: true, label: record.label };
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
