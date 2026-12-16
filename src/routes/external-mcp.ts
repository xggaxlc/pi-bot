import type { Context, Hono } from 'hono';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { PATHS } from '../config.js';
import { createLogger } from '../log.js';
import type { Platform } from '../runtime/platform.js';
import { ExternalMcpTokenStore } from '../runtime/external-mcp-tokens.js';
import { ExternalMcpService, type ExternalMcpOptions } from '../runtime/external-mcp.js';
import { parseJsonBody } from './http.js';

const log = createLogger('external-mcp-route');
const MAX_MCP_BODY_BYTES = 1024 * 1024;

export interface ExternalMcpRouteOptions extends ExternalMcpOptions {
  tokens?: ExternalMcpTokenStore;
  tokensFile?: string;
}

const createTokenSchema = obj({ label: opt(str()) }, { open: true });

/**
 * 外部 MCP 接入：
 * - 管理 API（挂在 `/api/external-mcp/tokens`，走全局登录态 `authGuard`）：列表 / 新建 / 撤销；
 * - 服务端入口 `POST /mcp`（顶层路径，不走 `/api/*` 登录态，只用长期令牌 Bearer 鉴权）。
 */
export function registerExternalMcp(app: Hono, platform: Platform, options: ExternalMcpRouteOptions = {}): void {
  const tokens =
    options.tokens ?? new ExternalMcpTokenStore(options.tokensFile ?? PATHS.externalMcpTokens, options.now);
  const service = new ExternalMcpService(platform, options);

  app.get('/api/external-mcp/tokens', (c) => c.json({ tokens: tokens.list() }));

  app.post('/api/external-mcp/tokens', async (c) => {
    const body = await parseJsonBody(c, createTokenSchema, { fallback: {} });
    const created = tokens.create(body.label);
    log.info(`created external MCP token ${created.record.id}`);
    return c.json({ ok: true, ...created.record, token: created.token });
  });

  const revokeHandler = (c: Context) => {
    const id = (c.req.param('id') ?? '').trim();
    if (!id) return c.json({ ok: false, error: '令牌 ID 必填' }, 400);
    if (!tokens.revoke(id)) return c.json({ ok: false, error: '未找到令牌或已撤销' }, 404);
    return c.json({ ok: true, id });
  };
  app.post('/api/external-mcp/tokens/:id/revoke', revokeHandler);
  app.delete('/api/external-mcp/tokens/:id', revokeHandler);

  app.all('/mcp', async (c) => {
    if (c.req.method !== 'POST') {
      c.header('Allow', 'POST');
      return c.json({ error: 'Method Not Allowed' }, 405);
    }
    const header = c.req.header('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    const supplied = match?.[1]?.trim() ?? '';
    const verdict = supplied ? tokens.verify(supplied) : { ok: false as const, code: 'bad_token' as const };
    if (!verdict.ok) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    const text = await c.req.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_MCP_BODY_BYTES) {
      return c.json({ error: 'Request body too large' }, 413);
    }
    const result = await service.handleText(text);
    if (result.body === undefined) {
      return c.body(null, result.status as 202);
    }
    return c.body(JSON.stringify(result.body), result.status as 200, {
      'content-type': 'application/json; charset=utf-8',
    });
  });
}
