/**
 * Bot secret vault & secret-request routes (`src/routes/secrets.ts`):
 * - `GET /api/bots/:botId/secrets` — metadata only (never returns plaintext values)
 * - `PUT /api/bots/:botId/secrets/:name` — add or rotate one secret in `${PI_BOT_DATA}/secrets/<botId>.json`
 * - `DELETE /api/bots/:botId/secrets/:name` — remove one secret
 * - `POST /api/secret-requests/:id/submit` — submit or decline an in-chat `secret-request` card atomically
 */
import type { Hono } from 'hono';
import { bool, obj, opt, str } from '@earendil-works/pi-schema';
import {
  SecretValidationError,
  assertSafeBotId,
  assertValidSecretName,
  deleteBotSecret,
  listBotSecrets,
  setBotSecret,
} from '../domain/secrets.js';
import type { DomainStore } from '../domain/store.js';
import { parseJsonBody } from './http.js';

export interface SecretsRouteDeps {
  readonly store: Pick<DomainStore, 'getBot'>;
  submitSecretRequest(input: {
    id: string;
    value?: string;
    decline?: boolean;
  }): Promise<{ status: number; body: Record<string, unknown> }>;
}

const putSecretSchema = obj({
  value: str(),
  label: opt(str()),
});

const submitSecretRequestSchema = obj({
  value: opt(str()),
  decline: opt(bool()),
});

export function registerSecrets(app: Hono, platform: SecretsRouteDeps): void {
  app.get('/api/bots/:botId/secrets', (c) => {
    const botId = c.req.param('botId');
    try {
      assertSafeBotId(botId);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Bot ID 不合法' }, 400);
    }
    if (!platform.store.getBot(botId)) {
      return c.json({ error: 'Bot 不存在' }, 404);
    }
    return c.json({ secrets: listBotSecrets(botId) });
  });

  app.put('/api/bots/:botId/secrets/:name', async (c) => {
    const botId = c.req.param('botId');
    const name = c.req.param('name');
    try {
      assertSafeBotId(botId);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Bot ID 不合法' }, 400);
    }
    if (!platform.store.getBot(botId)) {
      return c.json({ error: 'Bot 不存在' }, 404);
    }
    const body = await parseJsonBody(c, putSecretSchema);
    try {
      const secret = setBotSecret({
        botId,
        name,
        value: body.value,
        label: body.label,
      });
      return c.json({ secret });
    } catch (error) {
      if (error instanceof SecretValidationError) {
        return c.json({ error: error.message }, 400);
      }
      throw error;
    }
  });

  app.delete('/api/bots/:botId/secrets/:name', (c) => {
    const botId = c.req.param('botId');
    const name = c.req.param('name');
    try {
      assertSafeBotId(botId);
      assertValidSecretName(name);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '参数不合法' }, 400);
    }
    if (!platform.store.getBot(botId)) {
      return c.json({ error: 'Bot 不存在' }, 404);
    }
    const deleted = deleteBotSecret(botId, name);
    return c.json({ ok: true, deleted });
  });

  app.post('/api/secret-requests/:id/submit', async (c) => {
    const body = await parseJsonBody(c, submitSecretRequestSchema, { fallback: {} });
    const result = await platform.submitSecretRequest({
      id: c.req.param('id'),
      value: body.value,
      decline: body.decline,
    });
    return c.json(result.body, result.status as 200);
  });
}
