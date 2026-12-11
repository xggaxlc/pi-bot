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
 * 同一浏览器重新配对时，扩展把旧 token 一并带来，命中旧哈希就复用原本机
 * 资产记录并轮换哈希（见 `reusePairingAsset`），不再新建第二条记录。
 *
 * 远程浏览器资产（v2 向后兼容扩展）：记录带 `machineId` 时，token 只允许经
 * 平台分配的 SSH 反向隧道端口接入；`enabled` / `tunnelPort` / `pairingState`
 * / `lastError` 都是可选字段，缺省记录（平台本机资产）行为与旧版完全一致。
 * 远程资产停用会轮换哈希，旧 token 立即失效；删除会移除记录（旧 token 变
 * bad_token），撤销保留记录拒绝旧 token。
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
  /** 可选标签（远程资产表单里的「标签」）。 */
  tag?: string;
  /** 绑定的远程机器 ID；缺省表示平台本机资产。 */
  machineId?: string;
  /** 远程资产启用状态；缺省视为启用（仅远程资产使用）。 */
  enabled?: boolean;
  /** 隧道期望状态（up = 平台保活，down = 不建立）；仅远程资产使用。 */
  tunnelDesired?: 'up' | 'down';
  /** 平台分配的远程映射端口（目标机 loopback）。 */
  tunnelPort?: number;
  /** 远程资产配对状态；本机资产不使用。 */
  pairingState?: BrowserExtPairingState;
  /** 最近一次隧道/配对错误（用户可读，不含令牌）。 */
  lastError?: string;
}

export type BrowserExtPairingState = 'pending' | 'pairing' | 'paired' | 'failed';

export interface BrowserExtTokenFile {
  version: 2;
  assets: BrowserExtAssetRecord[];
}

export type BrowserExtTokenErrorCode =
  | 'bad_token'
  | 'expired'
  | 'revoked'
  | 'disabled'
  | 'port_mismatch'
  | 'tunnel_not_ready';

export type BrowserExtTokenVerifyResult =
  | { ok: true; assetId: string; label: string }
  | { ok: false; code: BrowserExtTokenErrorCode; message: string };

/** 扩展 WS 升级请求的来源信息；远程资产只接受经隧道 loopback 的接入。 */
export interface BrowserExtTokenVerifyContext {
  /** Host 头里的端口（经隧道时是平台分配的 remotePort）。 */
  hostPort?: number;
  /** Host 头里的主机名（用于确认 loopback）。 */
  hostname?: string;
  /** TCP 对端地址；拿不到（内部调用/测试）时不做来源校验。 */
  remoteAddress?: string;
}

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

export function sanitizeBrowserExtAssetTag(tag: string | undefined): string | undefined {
  const text = (tag ?? '').trim().slice(0, 40);
  return text || undefined;
}

export function isLoopbackHostname(hostname: string | undefined): boolean {
  const normalized = (hostname ?? '').trim().toLowerCase();
  return normalized === 'localhost' || normalized === '::1' || normalized === '127.0.0.1';
}

export function isLoopbackAddress(address: string | undefined): boolean {
  const normalized = (address ?? '').trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === '::1' || normalized === 'localhost') return true;
  if (normalized.startsWith('::ffff:')) return isLoopbackAddress(normalized.slice('::ffff:'.length));
  return normalized.startsWith('127.');
}

function emptyTokenFile(): BrowserExtTokenFile {
  return { version: 2, assets: [] };
}

function digestEquals(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

const PAIRING_STATES: ReadonlySet<BrowserExtPairingState> = new Set(['pending', 'pairing', 'paired', 'failed']);

/** 基础字段校验 + 可选字段归一；老记录（无远程字段）原样通过。 */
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
  if (typeof r.pairingExpiresAt === 'number') record.pairingExpiresAt = r.pairingExpiresAt;
  if (typeof r.consumedAt === 'number') record.consumedAt = r.consumedAt;
  if (typeof r.tag === 'string' && r.tag.trim()) record.tag = r.tag.trim().slice(0, 40);
  if (typeof r.machineId === 'string' && r.machineId.trim()) record.machineId = r.machineId.trim();
  if (typeof r.enabled === 'boolean') record.enabled = r.enabled;
  if (r.tunnelDesired === 'up' || r.tunnelDesired === 'down') record.tunnelDesired = r.tunnelDesired;
  if (typeof r.tunnelPort === 'number' && Number.isInteger(r.tunnelPort) && r.tunnelPort >= 1 && r.tunnelPort <= 65535) {
    record.tunnelPort = r.tunnelPort;
  }
  if (typeof r.pairingState === 'string' && PAIRING_STATES.has(r.pairingState as BrowserExtPairingState)) {
    record.pairingState = r.pairingState as BrowserExtPairingState;
  }
  if (typeof r.lastError === 'string' && r.lastError.trim()) record.lastError = r.lastError.trim().slice(0, 300);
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
   * 未被消费且配对窗口已过的**本机**临时资产已无用，在铸造时顺手清掉（撤销的保留）。
   * 远程资产是用户手动预建的，配对过期只影响配对状态，绝不能把资产本身删掉。
   */
  private prune(data: BrowserExtTokenFile): BrowserExtTokenFile {
    const now = this.now();
    return {
      version: 2,
      assets: data.assets.filter(
        (a) =>
          a.machineId != null ||
          a.revokedAt != null ||
          a.consumedAt != null ||
          a.pairingExpiresAt == null ||
          a.pairingExpiresAt > now,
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

  /**
   * 同一浏览器重新配对：复用上一次的本机资产记录并轮换 token。
   *
   * 凭据只认「旧 token 的哈希」——assetId 仅用于缩小查找范围，命中后仍必须
   * `digestEquals(record.hash, sha256(previousToken))`；远端资产（machineId 非空）
   * 与已撤销记录一律不参与复用。任何一步不满足都返回 undefined，由调用方按
   * 现有新建路径继续（配对不能因为旧凭据失效而失败）。
   */
  reusePairingAsset(
    previousToken: string,
    previousAssetId?: string,
    ttlMs: number = BROWSER_EXT_PAIRING_TTL_MS,
  ): { token: string; assetId: string; label: string; expiresAt: number } | undefined {
    const supplied = previousToken.trim();
    if (!supplied) return undefined;
    const previousHash = hashBrowserExtToken(supplied);
    const data = this.prune(this.load());
    const candidates = data.assets.filter((a) => a.machineId == null && a.revokedAt == null);
    const hinted = previousAssetId ? candidates.find((a) => a.assetId === previousAssetId) : undefined;
    const record = hinted && digestEquals(hinted.hash, previousHash)
      ? hinted
      : previousAssetId
        ? undefined
        : candidates.find((a) => digestEquals(a.hash, previousHash));
    if (!record) return undefined;

    const token = mintBrowserExtTokenValue();
    const expiresAt = this.now() + ttlMs;
    record.hash = hashBrowserExtToken(token);
    record.pairingExpiresAt = expiresAt;
    delete record.consumedAt;
    delete record.lastError;
    this.save(data);
    return { token, assetId: record.assetId, label: record.label, expiresAt };
  }

  /**
   * 预建远程资产：不返回任何明文 token（写一个用后即弃的随机哈希），
   * 等用户点「重新配对」或从目标机平台页发起一键配对时再铸造一次性 token。
   */
  createRemoteAsset(input: { label: string; tag?: string; machineId: string }): BrowserExtAssetRecord {
    const createdAt = this.now();
    const tag = sanitizeBrowserExtAssetTag(input.tag);
    const record: BrowserExtAssetRecord = {
      assetId: mintBrowserExtAssetId(),
      label: sanitizeBrowserExtAssetLabel(input.label, '远程浏览器'),
      hash: hashBrowserExtToken(mintBrowserExtTokenValue()),
      createdAt,
      lastSeenAt: createdAt,
      machineId: input.machineId,
      enabled: true,
      tunnelDesired: 'up',
      pairingState: 'pending',
      ...(tag ? { tag } : {}),
    };
    const data = this.prune(this.load());
    data.assets.push(record);
    this.save(data);
    return { ...record };
  }

  /** 为已存在的远程资产铸造一次性配对 token；旧哈希被替换，旧 token 立即失效。 */
  mintPairingForAsset(
    assetId: string,
    ttlMs: number = BROWSER_EXT_PAIRING_TTL_MS,
  ): { token: string; assetId: string; label: string; expiresAt: number } | undefined {
    const data = this.load();
    const record = data.assets.find((a) => a.assetId === assetId);
    if (!record || record.revokedAt != null || record.machineId == null) return undefined;
    const token = mintBrowserExtTokenValue();
    const expiresAt = this.now() + ttlMs;
    record.hash = hashBrowserExtToken(token);
    record.pairingExpiresAt = expiresAt;
    record.pairingState = 'pairing';
    delete record.consumedAt;
    delete record.lastError;
    this.save(data);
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

  /** 远程资产启用/停用。停用轮换哈希并释放端口：旧 token 立即失效，重新启用后需重新配对。 */
  setEnabled(assetId: string, enabled: boolean): boolean {
    const data = this.load();
    const record = data.assets.find((a) => a.assetId === assetId);
    if (!record || record.revokedAt != null || record.machineId == null) return false;
    record.enabled = enabled;
    record.tunnelDesired = enabled ? 'up' : 'down';
    record.pairingState = 'pending';
    delete record.lastError;
    if (!enabled) {
      record.hash = hashBrowserExtToken(mintBrowserExtTokenValue());
      delete record.pairingExpiresAt;
      delete record.consumedAt;
      delete record.tunnelPort;
    }
    this.save(data);
    return true;
  }

  setTunnelPort(assetId: string, port: number | undefined): boolean {
    const data = this.load();
    const record = data.assets.find((a) => a.assetId === assetId);
    if (!record) return false;
    if (port == null) delete record.tunnelPort;
    else record.tunnelPort = port;
    this.save(data);
    return true;
  }

  setLastError(assetId: string, message: string | undefined): void {
    const data = this.load();
    const record = data.assets.find((a) => a.assetId === assetId);
    if (!record) return;
    if (message && message.trim()) record.lastError = message.trim().slice(0, 300);
    else delete record.lastError;
    this.save(data);
  }

  setPairingState(assetId: string, state: BrowserExtPairingState, message?: string): void {
    const data = this.load();
    const record = data.assets.find((a) => a.assetId === assetId);
    if (!record) return;
    record.pairingState = state;
    if (message && message.trim()) record.lastError = message.trim().slice(0, 300);
    else if (state !== 'failed') delete record.lastError;
    this.save(data);
  }

  /** 删除远程资产记录（调用方须先停止隧道/断开连接）；旧 token 随之变成 bad_token。 */
  delete(assetId: string): boolean {
    const data = this.load();
    const index = data.assets.findIndex((a) => a.assetId === assetId);
    if (index < 0) return false;
    data.assets.splice(index, 1);
    this.save(data);
    return true;
  }

  get(assetId: string, options: { includeRevoked?: boolean } = {}): BrowserExtAssetRecord | undefined {
    const record = this.load().assets.find((a) => a.assetId === assetId);
    if (!record) return undefined;
    if (record.revokedAt != null && options.includeRevoked !== true) return undefined;
    return { ...record };
  }

  // 默认列表不含已撤销资产（status/界面只看未撤销）；记录保留，仅用于拒绝旧 token，不得删（删了旧 token 会复活）。
  list(options: { includeRevoked?: boolean } = {}): BrowserExtAssetRecord[] {
    return this.load()
      .assets.filter((a) => options.includeRevoked === true || a.revokedAt == null)
      .map((a) => {
        const record = { ...a };
        // 远程资产的配对窗口过期只在展示层显示失败，记录本身保留供重新配对。
        if (
          record.machineId != null &&
          record.consumedAt == null &&
          record.pairingState === 'pairing' &&
          record.pairingExpiresAt != null &&
          record.pairingExpiresAt <= this.now()
        ) {
          record.pairingState = 'failed';
          record.lastError = record.lastError ?? '配对已过期，请重新配对。';
        }
        return record;
      });
  }

  /**
   * 校验明文 token 并返回资产。一次性配对 token 首次通过时在此消费
   * （记 consumedAt、清配对过期），之后按长期资产 token 使用。
   *
   * 远程资产额外要求：资产已启用、已分配隧道端口、Host 端口等于该端口、
   * 来源是 loopback（即经平台建立的 SSH 反向隧道），否则拒绝。
   */
  verify(token: string, context: BrowserExtTokenVerifyContext = {}): BrowserExtTokenVerifyResult {
    if (!token) return { ok: false, code: 'bad_token', message: '缺少配对 token' };
    const hash = hashBrowserExtToken(token);
    const data = this.load();
    const record = data.assets.find((a) => digestEquals(a.hash, hash));
    if (!record) return { ok: false, code: 'bad_token', message: '配对 token 无效' };
    if (record.revokedAt != null) {
      return { ok: false, code: 'revoked', message: '该浏览器资产已被撤销，请在平台页重新连接' };
    }

    const now = this.now();
    if (record.machineId != null) {
      const fail = (code: BrowserExtTokenErrorCode, message: string): BrowserExtTokenVerifyResult => {
        if (record.pairingState !== 'paired') record.pairingState = 'failed';
        record.lastError = message;
        this.save(data);
        return { ok: false, code, message };
      };
      if (record.enabled === false) {
        return fail('disabled', '该远程浏览器资产已停用，请先在平台页启用。');
      }
      if (record.tunnelPort == null) {
        return fail('tunnel_not_ready', '远程浏览器隧道尚未就绪，请等待隧道建立后重试。');
      }
      if (context.hostPort !== record.tunnelPort) {
        return fail(
          'port_mismatch',
          `配对端口与资产不一致：请在绑定机器上打开 http://127.0.0.1:${record.tunnelPort} 后重试。`,
        );
      }
      if (context.hostname != null && !isLoopbackHostname(context.hostname)) {
        return fail('port_mismatch', '远程浏览器只允许经隧道 loopback 地址接入。');
      }
      if (context.remoteAddress != null && !isLoopbackAddress(context.remoteAddress)) {
        return fail('port_mismatch', '远程浏览器只允许经隧道 loopback 地址接入。');
      }
    }

    if (record.pairingExpiresAt != null && record.consumedAt == null) {
      if (record.pairingExpiresAt <= now) {
        if (record.machineId != null) {
          record.pairingState = 'failed';
          record.lastError = '配对已过期，请回到平台页重新配对。';
          this.save(data);
        }
        return { ok: false, code: 'expired', message: '配对已过期，请回到平台页重新点「连接此浏览器」' };
      }
      record.consumedAt = now;
      delete record.pairingExpiresAt;
    }
    if (record.machineId != null) {
      record.pairingState = 'paired';
      delete record.lastError;
    }
    record.lastSeenAt = now;
    this.save(data);
    return { ok: true, assetId: record.assetId, label: record.label };
  }
}
