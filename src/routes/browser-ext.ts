import type { Hono } from 'hono';
import { createLogger } from '../log.js';
import type { BrowserExtRelay } from '../runtime/browser-ext-relay.js';
import { sanitizeBrowserExtAssetLabel } from '../runtime/browser-ext-tokens.js';
import { parseJsonBody } from './http.js';

const log = createLogger('browser-ext-route');

/** 浏览器扩展固定 ID（由 manifest `key` 决定，网页配对经此 ID 给扩展发消息）。 */
export const BROWSER_EXT_ID = 'mkdjchmmpggknnjmnnijedpmfbnlgpgp';

export interface BrowserExtRouteDeps {
  relay: BrowserExtRelay;
}

/**
 * 浏览器扩展的平台侧 HTTP 面（都走全局登录鉴权 `authGuard`，扩展本身连的是 WS 中继）：
 *
 * - `POST /api/ext/pairing` {label?} → 一次性配对 token（5 分钟窗口、首次连接消费），
 *   明文只在这一次返回，落盘只存哈希。网页一键配对拿到后经扩展消息送达浏览器。
 * - `POST /api/ext/pairing-token` {label?} → 长期资产 token（手动粘贴兜底，明文只返回一次）。
 * - `GET /api/ext/status` / `GET /api/ext/assets` → 资产列表与连接状态（归任意 Bot 可用，无 botId 绑定）。
 * - `POST /api/ext/assets/:assetId/revoke` → 撤销资产（token 与现有连接立即失效）。
 *
 * 日志里不打印 token。
 */
export function registerBrowserExt(app: Hono, deps: BrowserExtRouteDeps): void {
  app.post('/api/ext/pairing', async (c) => {
    const body = await parseJsonBody<{ label?: unknown }>(c, {});
    const label = sanitizeBrowserExtAssetLabel(typeof body.label === 'string' ? body.label : undefined, '网页一键配对');
    const minted = deps.relay.mintPairing(label);
    log.info(`minted a one-time browser-ext pairing token for asset ${minted.assetId} (${label})`);
    return c.json({
      ok: true,
      assetId: minted.assetId,
      label: minted.label,
      token: minted.token,
      expiresAt: minted.expiresAt,
      extId: BROWSER_EXT_ID,
      wsPath: '/api/ext/ws',
    });
  });

  app.post('/api/ext/pairing-token', async (c) => {
    const body = await parseJsonBody<{ label?: unknown }>(c, {});
    const label = sanitizeBrowserExtAssetLabel(typeof body.label === 'string' ? body.label : undefined, '手动 token');
    const minted = deps.relay.mintAsset(label);
    log.info(`minted a browser-ext asset token for asset ${minted.assetId} (${label})`);
    return c.json({ ok: true, assetId: minted.assetId, label: minted.label, token: minted.token });
  });

  app.get('/api/ext/status', (c) => c.json({ ok: true, ...deps.relay.status() }));

  app.get('/api/ext/assets', (c) => c.json({ ok: true, ...deps.relay.status() }));

  app.post('/api/ext/assets/:assetId/revoke', (c) => {
    const assetId = (c.req.param('assetId') ?? '').trim();
    if (!assetId) return c.json({ ok: false, error: 'assetId 必填' }, 400);
    if (!deps.relay.revokeAsset(assetId)) return c.json({ ok: false, error: `未找到资产或已撤销：${assetId}` }, 404);
    log.info(`revoked browser-ext asset ${assetId}`);
    return c.json({ ok: true, assetId });
  });
}
