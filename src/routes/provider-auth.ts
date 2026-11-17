import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { HttpBindings } from '@hono/node-server';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  PROVIDER_AUTH_HEADER, PROVIDER_AUTH_PATH, type ProviderAuthErrorCode,
} from '../contracts/provider-auth.js';
import { ProviderAuthError, type SubscriptionAuth } from '../runtime/provider-auth.js';

const cookie = 'pi_bot_subscription_session';
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const loopbackAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

const statusFor: Record<ProviderAuthErrorCode, ContentfulStatusCode> = {
  forbidden_origin: 403, session_required: 403, attempt_busy: 409, attempt_missing: 404,
  attempt_expired: 410, callback_invalid: 400, consent_denied: 403, permission_missing: 403,
  identity_invalid: 400, reauthorization_required: 409, port_unavailable: 503, authorization_failed: 400,
  catalog_unavailable: 502, release_maintenance: 503, subscription_disabled: 409, service_unavailable: 503,
};

async function jsonObject(c: Context, optional = false): Promise<Record<string, unknown>> {
  if (optional && !c.req.raw.body) return {};
  let value: unknown;
  try {
    // OAuth callback errors must never include any submitted URL or malformed JSON contents.
    value = await c.req.json();
  } catch {
    throw new ProviderAuthError('callback_invalid');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProviderAuthError('callback_invalid');
  return value as Record<string, unknown>;
}

export function registerProviderAuth(app: Hono, service: SubscriptionAuth): void {
  const key = randomBytes(32);
  const sign = (id: string) => createHmac('sha256', key).update(id).digest('base64url');
  function session(c: Context): string | undefined {
    const value = getCookie(c, cookie);
    const match = /^([\w-]{43})\.([\w-]{43})$/.exec(value ?? '');
    if (match && timingSafeEqual(Buffer.from(match[2]), Buffer.from(sign(match[1])))) return match[1];
    return undefined;
  }
  function owner(c: Context): string {
    const id = session(c);
    if (!id) throw new ProviderAuthError('session_required');
    return id;
  }
  app.use(`${PROVIDER_AUTH_PATH}/*`, async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const requestUrl = new URL(c.req.url);
    const origin = c.req.header('Origin');
    const fetchSite = c.req.header('Sec-Fetch-Site');
    // In-process route tests do not have a Node request binding.
    const bindings = c.env as HttpBindings | undefined;
    const address = bindings?.incoming ? getConnInfo(c).remote.address : undefined;
    const local = loopbackHosts.has(requestUrl.hostname) && (address === undefined || loopbackAddresses.has(address));
    if ((service.enabled && !local) || c.req.header(PROVIDER_AUTH_HEADER) !== '1' || (origin !== undefined && origin !== requestUrl.origin) ||
        fetchSite === 'cross-site' || fetchSite === 'same-site') {
      const error = new ProviderAuthError('forbidden_origin');
      return c.json({ code: error.code, error: error.message }, 403);
    }
    await next();
  });

  // Catch within each handler. Hono's generic onError handler may log the original exception.
  const handle = (fn: (c: Context) => Response | Promise<Response>) => async (c: Context) => {
    try {
      return await fn(c);
    } catch (error) {
      const safe = error instanceof ProviderAuthError ? error : new ProviderAuthError('service_unavailable');
      return c.json({ code: safe.code, error: safe.message }, statusFor[safe.code]);
    }
  };

  app.post(`${PROVIDER_AUTH_PATH}/session`, handle(async (c) => {
    const existing = session(c);
    const id = existing ?? randomBytes(32).toString('base64url');
    if (!existing) {
      setCookie(c, cookie, `${id}.${sign(id)}`, {
        httpOnly: true, sameSite: 'Strict', path: PROVIDER_AUTH_PATH,
        secure: new URL(c.req.url).protocol === 'https:',
      });
    }
    return c.json(await service.status(id));
  }));
  app.get(PROVIDER_AUTH_PATH, handle(async (c) => c.json(await service.status(owner(c)))));
  app.post(`${PROVIDER_AUTH_PATH}/attempts`, handle(async (c) => {
    const id = owner(c);
    const input = await jsonObject(c, true);
    return c.json(await service.start(id, input.newAccount === true));
  }));
  app.post(`${PROVIDER_AUTH_PATH}/attempts/:id/callback`, handle(async (c) => {
    const id = owner(c);
    const input = await jsonObject(c);
    if (typeof input.callbackUrl !== 'string') throw new ProviderAuthError('callback_invalid');
    return c.json(await service.callback(id, c.req.param('id')!, input.callbackUrl));
  }));
  app.delete(`${PROVIDER_AUTH_PATH}/attempts/:id`, handle(async (c) => c.json(await service.cancel(owner(c), c.req.param('id')!))));
  app.post(`${PROVIDER_AUTH_PATH}/models`, handle(async (c) => c.json(await service.refreshCatalog(owner(c)))));
  app.delete(PROVIDER_AUTH_PATH, handle(async (c) => c.json(await service.disconnect(owner(c)))));
}
