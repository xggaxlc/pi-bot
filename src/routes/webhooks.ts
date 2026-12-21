import type { Hono } from 'hono';
import { bool, obj, opt, str } from '@earendil-works/pi-schema';
import type { WebhookEventStatus } from '../contracts/webhooks.js';
import { assertSafeBotId } from '../domain/secrets.js';
import type { Platform } from '../runtime/platform.js';
import { MAX_WEBHOOK_BODY_BYTES, WebhookInboxService, webhookInboxOf } from '../runtime/webhooks.js';
import { BodyTooLargeError, parseJsonBody, readRequestBufferWithLimit } from './http.js';

const createWebhookSchema = obj({
  name: opt(str()),
  source: opt(str()),
  secret: opt(str()),
});

const updateWebhookSchema = obj({
  name: opt(str()),
  source: opt(str()),
  enabled: opt(bool()),
});

export function registerWebhooks(app: Hono, platform: Platform): void {
  const inbox =
    webhookInboxOf(platform) ??
    new WebhookInboxService({
      db: platform.db,
      store: platform.store,
      ensureDmThread: (botId) => platform.ensureDmThread(botId),
      subscribe: (conversationId) => platform.subscribe(conversationId),
      refreshBeforeDispatch: async () => undefined,
    });

  // External webhook ingress: exempted from session auth & cross-origin guard; enforces per-endpoint token/HMAC auth.
  app.post('/api/webhooks/in/:endpointId', async (c) => {
    let rawBuf: Buffer;
    try {
      rawBuf = await readRequestBufferWithLimit(c, MAX_WEBHOOK_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return c.json(
          { error: `Webhook 请求体过大（上限 ${MAX_WEBHOOK_BODY_BYTES} 字节）`, code: 'payload_too_large' },
          413,
        );
      }
      throw err;
    }
    const result = inbox.ingestWebhook({
      endpointId: c.req.param('endpointId'),
      rawBody: rawBuf.toString('utf8'),
      headers: c.req.raw.headers,
    });
    return c.json(result.body, result.status);
  });

  app.get('/api/bots/:botId/webhooks', (c) => {
    const botId = c.req.param('botId');
    try {
      assertSafeBotId(botId);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Bot ID 不合法' }, 400);
    }
    if (!platform.store.getBot(botId)) {
      return c.json({ error: 'Bot 不存在' }, 404);
    }
    return c.json({ endpoints: inbox.listEndpoints(botId) });
  });

  app.post('/api/bots/:botId/webhooks', async (c) => {
    const botId = c.req.param('botId');
    try {
      assertSafeBotId(botId);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Bot ID 不合法' }, 400);
    }
    if (!platform.store.getBot(botId)) {
      return c.json({ error: 'Bot 不存在' }, 404);
    }
    const body = await parseJsonBody(c, createWebhookSchema, { fallback: {} });
    try {
      const created = inbox.createEndpoint({
        botId,
        name: body.name ?? 'Webhook',
        source: body.source,
        secret: body.secret,
      });
      return c.json(created);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '创建失败' }, 400);
    }
  });

  app.patch('/api/bots/:botId/webhooks/:endpointId', async (c) => {
    const botId = c.req.param('botId');
    try {
      assertSafeBotId(botId);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Bot ID 不合法' }, 400);
    }
    if (!platform.store.getBot(botId)) {
      return c.json({ error: 'Bot 不存在' }, 404);
    }
    const body = await parseJsonBody(c, updateWebhookSchema, { fallback: {} });
    const updated = inbox.updateEndpoint(botId, c.req.param('endpointId'), body);
    if (!updated) {
      return c.json({ error: 'Webhook 端点不存在' }, 404);
    }
    return c.json({ endpoint: updated });
  });

  app.delete('/api/bots/:botId/webhooks/:endpointId', (c) => {
    const botId = c.req.param('botId');
    try {
      assertSafeBotId(botId);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Bot ID 不合法' }, 400);
    }
    if (!platform.store.getBot(botId)) {
      return c.json({ error: 'Bot 不存在' }, 404);
    }
    const deleted = inbox.deleteEndpoint(botId, c.req.param('endpointId'));
    if (!deleted) {
      return c.json({ error: 'Webhook 端点不存在' }, 404);
    }
    return c.json({ ok: true });
  });

  app.get('/api/bots/:botId/webhooks/events', (c) => {
    const botId = c.req.param('botId');
    try {
      assertSafeBotId(botId);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Bot ID 不合法' }, 400);
    }
    if (!platform.store.getBot(botId)) {
      return c.json({ error: 'Bot 不存在' }, 404);
    }
    const rawStatus = c.req.query('status');
    const status: WebhookEventStatus | undefined =
      rawStatus === 'pending' || rawStatus === 'processing' || rawStatus === 'processed' || rawStatus === 'failed'
        ? rawStatus
        : undefined;
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
    return c.json({ events: inbox.listEvents(botId, { status, limit }) });
  });
}
