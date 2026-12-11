import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 浏览器扩展配对 token 的落盘存储（只存哈希）。
 *
 * 明文 token 只在铸造时返回一次（给用户填进扩展弹窗）；文件里只留 sha256 哈希、
 * 绑定 botId 与过期时间，重启不失效（方便真机装机验收）。校验时重新读文件，
 * 所以 `scripts/mint-browser-ext-token.mjs` 直接往同一文件里加记录也能被运行中的
 * 服务认出来——两处的文件格式必须保持一致，改这里时同步改那个脚本。
 */
export interface BrowserExtTokenRecord {
  /** sha256(token) 的十六进制。不存明文。 */
  hash: string;
  botId: string;
  createdAt: number;
  expiresAt: number;
}

export interface BrowserExtTokenFile {
  version: 1;
  tokens: BrowserExtTokenRecord[];
}

export type BrowserExtTokenVerifyResult =
  | { ok: true; botId: string; expiresAt: number }
  | { ok: false; code: 'bad_token' | 'expired' | 'bot_mismatch'; message: string };

/** 默认配对 token 有效期：7 天（铸造端点可调，脚本铸造默认 30 天见脚本 `--days`）。 */
export const DEFAULT_PAIRING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function hashBrowserExtToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function mintBrowserExtTokenValue(): string {
  return `pbt_${randomBytes(24).toString('base64url')}`;
}

function emptyTokenFile(): BrowserExtTokenFile {
  return { version: 1, tokens: [] };
}

function digestEquals(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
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
      if (!parsed || !Array.isArray(parsed.tokens)) return emptyTokenFile();
      const tokens = parsed.tokens.filter(
        (t): t is BrowserExtTokenRecord =>
          typeof t?.hash === 'string' &&
          typeof t?.botId === 'string' &&
          typeof t?.createdAt === 'number' &&
          typeof t?.expiresAt === 'number',
      );
      return { version: 1, tokens };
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

  private prune(data: BrowserExtTokenFile): BrowserExtTokenFile {
    const now = this.now();
    return { version: 1, tokens: data.tokens.filter((t) => t.expiresAt > now) };
  }

  mint(botId: string, ttlMs: number = DEFAULT_PAIRING_TTL_MS): { token: string; botId: string; expiresAt: number } {
    const token = mintBrowserExtTokenValue();
    const createdAt = this.now();
    const record: BrowserExtTokenRecord = {
      hash: hashBrowserExtToken(token),
      botId,
      createdAt,
      expiresAt: createdAt + ttlMs,
    };
    const data = this.prune(this.load());
    data.tokens.push(record);
    this.save(data);
    return { token, botId, expiresAt: record.expiresAt };
  }

  /**
   * 校验明文 token。给了 `expectedBotId` 时，token 绑定的 bot 必须与之相同
   * （扩展弹窗里带的 botId 只是自报，真正的绑定以铸造时的记录为准）。
   */
  verify(token: string, expectedBotId?: string): BrowserExtTokenVerifyResult {
    if (!token) return { ok: false, code: 'bad_token', message: '缺少配对 token' };
    const hash = hashBrowserExtToken(token);
    const record = this.load().tokens.find((t) => digestEquals(t.hash, hash));
    if (!record) return { ok: false, code: 'bad_token', message: '配对 token 无效' };
    if (record.expiresAt <= this.now()) {
      return { ok: false, code: 'expired', message: '配对 token 已过期，请重新铸造' };
    }
    if (expectedBotId && record.botId !== expectedBotId) {
      return { ok: false, code: 'bot_mismatch', message: '配对 token 与 botId 不匹配' };
    }
    return { ok: true, botId: record.botId, expiresAt: record.expiresAt };
  }
}
