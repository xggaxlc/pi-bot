import { Hono } from 'pi-bot/kernel';
import type { WebhookEventStatus } from '../shared/types.js';
import { MAX_WEBHOOK_BODY_BYTES, type WebhookInboxService } from './service.js';

const BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

class BodyTooLargeError extends Error {
  constructor() {
    super('payload too large');
  }
}

async function readBodyWithLimit(req: Request, maxBytes: number): Promise<Buffer> {
  const clHeader = req.headers.get('content-length');
  if (clHeader !== null && clHeader.trim() !== '') {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new BodyTooLargeError();
    }
  }
  const reader = req.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors
      }
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

async function safeJsonBody<T>(req: Request): Promise<T | Record<string, unknown>> {
  try {
    const parsed = await req.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as T)
      : {};
  } catch {
    return {};
  }
}

function validateBot(
  botId: string,
  botExists: (id: string) => boolean,
): { ok: true } | { ok: false; status: 400 | 404; error: string } {
  if (!BOT_ID_RE.test(botId) || botId.includes('..')) {
    return { ok: false, status: 400, error: 'Bot ID 不合法' };
  }
  if (!botExists(botId)) {
    return { ok: false, status: 404, error: 'Bot 不存在' };
  }
  return { ok: true };
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

export function createWebhooksIngress(deps: { service: WebhookInboxService }): Hono {
  const app = new Hono();
  app.post('/in/:endpointId', async (c) => {
    let rawBuf: Buffer;
    try {
      rawBuf = await readBodyWithLimit(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return c.json(
          { error: `Webhook 请求体过大（上限 ${MAX_WEBHOOK_BODY_BYTES} 字节）`, code: 'payload_too_large' },
          413,
        );
      }
      throw err;
    }
    const result = deps.service.ingestWebhook({
      endpointId: c.req.param('endpointId'),
      rawBody: rawBuf.toString('utf8'),
      headers: c.req.raw.headers,
    });
    return c.json(result.body, result.status);
  });
  return app;
}

export function createWebhooksApi(deps: {
  service: WebhookInboxService;
  botExists: (botId: string) => boolean;
}): Hono {
  const app = new Hono();

  app.get('/bots/:botId/endpoints', (c) => {
    const botId = c.req.param('botId');
    const check = validateBot(botId, deps.botExists);
    if (!check.ok) return c.json({ error: check.error }, check.status);
    return c.json({ endpoints: deps.service.listEndpoints(botId) });
  });

  app.post('/bots/:botId/endpoints', async (c) => {
    const botId = c.req.param('botId');
    const check = validateBot(botId, deps.botExists);
    if (!check.ok) return c.json({ error: check.error }, check.status);
    const body = await safeJsonBody<{
      name?: unknown;
      source?: unknown;
      events?: unknown;
      secret?: unknown;
    }>(c.req.raw);
    try {
      const created = deps.service.createEndpoint({
        botId,
        name: typeof body.name === 'string' ? body.name : 'Webhook',
        source: typeof body.source === 'string' ? body.source : undefined,
        events: asStringArray(body.events),
        secret: typeof body.secret === 'string' ? body.secret : undefined,
      });
      return c.json(created);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '创建失败' }, 400);
    }
  });

  app.patch('/bots/:botId/endpoints/:endpointId', async (c) => {
    const botId = c.req.param('botId');
    const check = validateBot(botId, deps.botExists);
    if (!check.ok) return c.json({ error: check.error }, check.status);
    const body = await safeJsonBody<{
      name?: unknown;
      source?: unknown;
      events?: unknown;
      enabled?: unknown;
    }>(c.req.raw);
    const updated = deps.service.updateEndpoint(botId, c.req.param('endpointId'), {
      ...(typeof body.name === 'string' ? { name: body.name } : {}),
      ...(typeof body.source === 'string' ? { source: body.source } : {}),
      ...(Array.isArray(body.events) ? { events: asStringArray(body.events) } : {}),
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
    });
    if (!updated) {
      return c.json({ error: 'Webhook 端点不存在' }, 404);
    }
    return c.json({ endpoint: updated });
  });

  app.post('/bots/:botId/endpoints/:endpointId/rotate-secret', async (c) => {
    const botId = c.req.param('botId');
    const check = validateBot(botId, deps.botExists);
    if (!check.ok) return c.json({ error: check.error }, check.status);
    const body = await safeJsonBody<{ secret?: unknown }>(c.req.raw);
    try {
      const rotated = deps.service.rotateSecret(
        botId,
        c.req.param('endpointId'),
        typeof body.secret === 'string' ? body.secret : undefined,
      );
      if (!rotated) {
        return c.json({ error: 'Webhook 端点不存在' }, 404);
      }
      return c.json(rotated);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '轮换密钥失败' }, 400);
    }
  });

  app.delete('/bots/:botId/endpoints/:endpointId', (c) => {
    const botId = c.req.param('botId');
    const check = validateBot(botId, deps.botExists);
    if (!check.ok) return c.json({ error: check.error }, check.status);
    const deleted = deps.service.deleteEndpoint(botId, c.req.param('endpointId'));
    if (!deleted) {
      return c.json({ error: 'Webhook 端点不存在' }, 404);
    }
    return c.json({ ok: true });
  });

  app.get('/bots/:botId/events', (c) => {
    const botId = c.req.param('botId');
    const check = validateBot(botId, deps.botExists);
    if (!check.ok) return c.json({ error: check.error }, check.status);
    const rawStatus = c.req.query('status');
    const status: WebhookEventStatus | undefined =
      rawStatus === 'pending' || rawStatus === 'processing' || rawStatus === 'processed' || rawStatus === 'failed'
        ? rawStatus
        : undefined;
    const rawLimit = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
    return c.json({ events: deps.service.listEvents(botId, { status, limit }) });
  });

  return app;
}
