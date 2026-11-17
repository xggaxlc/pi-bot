import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import { PROVIDER_AUTH_HEADER, PROVIDER_AUTH_PATH, type ProviderAuthStatus } from '../src/contracts/provider-auth.js';
import { registerProviderAuth } from '../src/routes/provider-auth.js';
import { ProviderAuth } from '../src/runtime/provider-auth.js';
import { hostGuard } from '../src/routes/host-guard.js';
import { writeGuard } from '../src/routes/write-guard.js';

function setup(t: TestContext, enabled = true) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-auth-routes-'));
  const mockFetch: typeof fetch = async () => {
    assert.fail('a rejected or cancelled OAuth attempt must not contact the issuer');
  };
  const service = new ProviderAuth(path.join(parent, 'provider-auth'), { fetch: mockFetch, callbackPort: 0, enabled });
  const app = new Hono();
  app.use('*', hostGuard());
  app.use('*', writeGuard({ allowedOrigins: ['https://cross-origin.test'] }));
  registerProviderAuth(app, service);
  t.after(async () => {
    await service.stop();
    fs.rmSync(parent, { recursive: true, force: true });
  });
  const request = (relative: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (!headers.has(PROVIDER_AUTH_HEADER)) headers.set(PROVIDER_AUTH_HEADER, '1');
    if (init?.body) headers.set('content-type', 'application/json');
    return app.request(`http://localhost:3451${PROVIDER_AUTH_PATH}${relative}`, { ...init, headers });
  };
  const establishSession = async () => {
    const response = await request('/session', { method: 'POST' });
    assert.equal(response.status, 200);
    const cookie = response.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
    assert.match(cookie, /Path=\/api\/provider-auth/);
    return cookie.split(';', 1)[0];
  };
  return { request, establishSession };
}

test('provider auth HTTP routes reject cross-site requests and check all session-bound operations', async (t) => {
  const { request, establishSession } = setup(t);
  const first = await establishSession();
  const second = await establishSession();
  assert.notEqual(first, second);
  assert.equal((await request('', { headers: { Cookie: first, Origin: 'https://cross-origin.test' } })).status, 403);
  assert.equal((await request('', { headers: { Cookie: first, Origin: 'https://localhost:3451' } })).status, 403);
  assert.equal((await request('/attempts', { method: 'POST', headers: { Cookie: first, Origin: 'https://cross-origin.test' } })).status, 403);
  assert.equal((await request('/attempts', { method: 'POST', headers: { Cookie: first, Host: 'unknown.test' } })).status, 421);
  assert.equal((await request('', { headers: { Cookie: first, [PROVIDER_AUTH_HEADER]: '0' } })).status, 403);
  assert.equal((await request('')).status, 403);
  assert.equal((await request('', { headers: { Cookie: first + 'forgery' } })).status, 403);
  assert.equal((await request('', { method: 'DELETE' })).status, 403);
  assert.equal((await request('/models', { method: 'POST' })).status, 403);

  const initial = await request('/attempts', { method: 'POST', headers: { Cookie: first, Origin: 'http://localhost:3451' } });
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('cache-control'), 'no-store');
  const attempt = ((await initial.json()) as ProviderAuthStatus).attempt!;
  assert.match(attempt.authorizationUrl!, /^https:\/\/auth.openai.com\//);
  const unrelated = (await (await request('', { headers: { Cookie: second } })).json()) as ProviderAuthStatus;
  assert.equal(unrelated.attempt, null);
  const where = `/attempts/${attempt.id}`;
  const wrongOwner = await request(`${where}/callback`, {
    method: 'POST', headers: { Cookie: second }, body: JSON.stringify({ callbackUrl: 'TEST_CALLBACK_VALUE' }),
  });
  assert.equal(wrongOwner.status, 404);
  assert.doesNotMatch(await wrongOwner.text(), /TEST_CALLBACK_VALUE|auth.openai.com/);
  assert.equal((await request(where, { method: 'DELETE', headers: { Cookie: second } })).status, 404);
  const malformed = await request(`${where}/callback`, { method: 'POST', headers: { Cookie: first }, body: 'TEST_CALLBACK_VALUE' });
  assert.equal(malformed.status, 400);
  assert.doesNotMatch(await malformed.text(), /TEST_CALLBACK_VALUE/);
  const cancelled = await request(where, { method: 'DELETE', headers: { Cookie: first } });
  assert.equal(cancelled.status, 200);
  assert.equal(((await cancelled.json()) as ProviderAuthStatus).attempt, null);
});

test('an app with subscription disabled refuses to start authorization', async (t) => {
  const { request, establishSession } = setup(t, false);
  const cookie = await establishSession();
  const response = await request('/attempts', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { code: string }).code, 'subscription_disabled');
});
