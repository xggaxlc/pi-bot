import type { Hono } from 'hono';
import { createLogger } from '../log.js';
import type { BrowserExtRelay } from '../runtime/browser-ext-relay.js';
import { DEFAULT_PAIRING_TTL_MS } from '../runtime/browser-ext-tokens.js';
import { parseJsonBody } from './http.js';

const log = createLogger('browser-ext-route');

export interface BrowserExtRouteDeps {
  relay: BrowserExtRelay;
  /** 只需要按 id 查 bot 存不存在（铸错 bot 的 token 没有意义）。 */
  store: { getBot(botId: string): unknown };
}

/**
 * 浏览器扩展的平台侧 HTTP 面（都走全局登录鉴权 `authGuard`，扩展本身连的是 WS 中继）：
 *
 * - `POST /api/ext/pairing-token` {botId, ttlDays?} → 铸造配对 token，**明文只在这一次返回**，
 *   落盘只存哈希（见 `browser-ext-tokens.ts`）。日志里不打印 token。
 * - `GET /api/ext/status?botId=` → 该 bot 的扩展当前是否连着（验收/排障用）。
 */
export function registerBrowserExt(app: Hono, deps: BrowserExtRouteDeps): void {
  app.post('/api/ext/pairing-token', async (c) => {
    const body = await parseJsonBody<{ botId?: unknown; ttlDays?: unknown }>(c, {});
    const botId = typeof body.botId === 'string' ? body.botId.trim() : '';
    if (!botId) return c.json({ ok: false, error: 'botId 必填' }, 400);
    if (!deps.store.getBot(botId)) return c.json({ ok: false, error: `未找到 Bot：${botId}` }, 404);
    const rawDays = typeof body.ttlDays === 'number' && Number.isFinite(body.ttlDays) ? body.ttlDays : undefined;
    const days = rawDays === undefined ? DEFAULT_PAIRING_TTL_MS / 86_400_000 : Math.min(90, Math.max(1, Math.floor(rawDays)));
    const minted = deps.relay.mintToken(botId, days * 86_400_000);
    log.info(`minted a browser-ext pairing token for bot ${botId} (expires ${new Date(minted.expiresAt).toISOString()})`);
    return c.json({ ok: true, botId: minted.botId, token: minted.token, expiresAt: minted.expiresAt });
  });

  app.get('/api/ext/status', (c) => {
    const botId = (c.req.query('botId') ?? '').trim();
    if (!botId) return c.json({ ok: false, error: 'botId 必填' }, 400);
    return c.json({ ok: true, ...deps.relay.status(botId) });
  });
}
