import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import { createProvider } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-http-'));
process.env.PI_BOT_DATA = path.join(root, 'data');
process.env.PI_MODELS_PATH = path.join(root, 'models.json');
fs.writeFileSync(process.env.PI_MODELS_PATH, '{"providers":{}}');
const { ModelManager } = await import('../src/runtime/models.js');
const { BrowserSessions } = await import('../src/runtime/browser-ext/sessions.js');
const { authGuard, registerAuth } = await import('../src/routes/auth.js');
const { registerProviderAuth } = await import('../src/routes/provider-auth.js');
const { writeGuard } = await import('../src/routes/write-guard.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('HTTP authorization: real runtime + mocked provider, isolated browser ownership and lifecycle', async (t) => {
  const create = ModelRuntime.create.bind(ModelRuntime);
  t.mock.method(ModelRuntime, 'create', async (options: Parameters<typeof ModelRuntime.create>[0]) => {
    const runtime = await create(options);
    runtime.registerNativeProvider(createProvider({
      id: 'mock-http', models: [{ id: 'chat', api: 'openai-completions', provider: 'mock-http', reasoning: false,
        input: ['text'], contextWindow: 4096, maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      api: { stream() { throw new Error('No network'); }, streamSimple() { throw new Error('No network'); } },
      auth: { oauth: { name: 'Mock OAuth', async login(i) {
        i.notify({ type: 'device_code', userCode: 'PUBLIC_USER_CODE', verificationUri: 'https://example.invalid/device', deviceAuthId: 'PRIVATE_DEVICE_ID', device_code: 'PRIVATE_DEVICE_CODE' } as unknown as Parameters<typeof i.notify>[0]);
        assert.equal(await i.prompt({ type: 'secret', message: 'Secret' }), 'PRIVATE_ANSWER');
        return { type: 'oauth', access: 'PRIVATE_ACCESS', refresh: 'PRIVATE_REFRESH', expires: Date.now() + 3600000 };
      }, async refresh() { throw new Error('No network'); }, async toAuth(c) { return { apiKey: c.access }; } } },
    }));
    return runtime;
  });
  const manager = new ModelManager();
  await manager.init();
  const sessions = new BrowserSessions(path.join(root, 'sessions.db'));
  let password: string | undefined = 'test-password';
  const options = { password: () => password, secret: 'isolated-test-secret', sessions };
  const app = new Hono();
  app.use('*', writeGuard());
  app.use('*', authGuard(options));
  registerAuth(app, options);
  registerProviderAuth(app, manager, { sessions, timeoutMs: 250 });
  app.get('/api/chat-test', c => c.json({ ok: true }));
  const request = (url: string, cookie = '', body?: unknown, headers: Record<string, string> = {}) => app.request(`http://localhost${url}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const login = async () => {
    const response = await request('/api/auth/login', '', { password: 'test-password' });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';')[0];
  };
  const a = await login(), b = await login();
  assert.notEqual(a, b);
  const start = async (cookie = a) => {
    const response = await request('/api/provider-auth/start', cookie, { providerId: 'mock-http', type: 'oauth' });
    assert.equal(response.status, 202, await response.clone().text());
    return (await response.json()).id as string;
  };
  const status = async (id: string, cookie = a) => {
    const response = await request(`/api/provider-auth/${id}`, cookie);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.doesNotMatch(text, /PRIVATE_|access_token|refresh_token/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return JSON.parse(text);
  };
  // Watchdog only: the mock lifecycle settles in milliseconds, so a generous bound never masks a bug
  // but also never turns a loaded machine into a red build.
  const until = async (fn: () => Promise<boolean>) => {
    const deadline = Date.now() + 10_000;
    while (!(await fn())) { assert.ok(Date.now() < deadline, 'mock lifecycle timeout'); await delay(2); }
  };
  assert.equal((await request('/api/provider-auth/methods', a)).status, 200);
  assert.equal((await request('/api/provider-auth/methods', '', undefined, { authorization: 'Bearer test-password' })).status, 403);
  assert.equal((await request('/api/provider-auth/methods', a, undefined, { authorization: 'Bearer test-password' })).status, 403);
  // A bare `Authorization: Bearer` (no token at all) must not fall back to the Cookie owner.
  assert.equal((await request('/api/provider-auth/methods', a, undefined, { authorization: 'Bearer' })).status, 403);
  assert.equal((await request('/api/provider-auth/start', a, { providerId: 'mock-http', type: 'oauth' }, { authorization: 'Bearer' })).status, 403);
  assert.equal((await request('/api/chat-test', '', undefined, { authorization: 'Bearer test-password' })).status, 200);
  assert.equal((await request('/api/provider-auth/start', a, { providerId: 'missing', type: 'oauth' })).status, 400);
  assert.equal((await request('/api/provider-auth/start', a, { providerId: 'mock-http', type: 'oauth' }, { origin: 'https://evil.invalid' })).status, 403);
  assert.equal((await request('/api/provider-auth/start', a, {}, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await request('/api/provider-auth/start', b, { providerId: 'mock-http', type: 'oauth', owner: a })).status, 400);
  const id = await start();
  await until(async () => !!(await status(id)).interaction.prompt);
  assert.ok((await status(id)).interaction.events.some((event: any) => event.type === 'device_code' && event.userCode === 'PUBLIC_USER_CODE'));
  const step = (await status(id)).interaction.prompt.id;
  for (const suffix of ['', '/answer', '/cancel']) {
    const response = await request(`/api/provider-auth/${id}${suffix}`, b, suffix ? { stepId: step, value: 'PRIVATE_ANSWER' } : undefined);
    assert.equal(response.status, 404);
  }
  assert.equal((await request('/api/provider-auth/start', b, { providerId: 'mock-http', type: 'oauth' })).status, 409);
  assert.equal((await request('/api/provider-auth/logout', b, { providerId: 'mock-http' })).status, 409);
  assert.equal((await request(`/api/provider-auth/${id}/answer`, a, { stepId: step, value: 'PRIVATE_ANSWER' })).status, 200);
  assert.equal((await request(`/api/provider-auth/${id}/answer`, a, { stepId: step, value: 'PRIVATE_ANSWER' })).status, 409);
  await until(async () => (await status(id)).state === 'succeeded');
  assert.deepEqual(manager.list().map(m => m.id), ['chat']);
  assert.equal((await request('/api/provider-auth/logout', a, { providerId: 'mock-http' })).status, 200);
  assert.deepEqual(manager.list(), []);
  const cancelled = await start();
  await Promise.all([request(`/api/provider-auth/${cancelled}/cancel`, a, {}), request(`/api/provider-auth/${cancelled}/cancel`, a, {})]);
  await manager.reload();
  assert.equal((await status(cancelled)).state, 'cancelled');
  assert.deepEqual(manager.list(), []);
  const old = manager.models;
  const reload = manager.reload();
  const expired = await start();
  await reload;
  assert.notEqual(manager.models, old);
  await until(async () => (await status(expired)).state === 'expired');
  await manager.reload();
  assert.deepEqual(manager.list(), []);
  const revoked = await start();
  await request('/api/auth/logout', a, {});
  await manager.reload();
  assert.deepEqual(manager.list(), []);
  assert.equal((await request(`/api/provider-auth/${revoked}`, a)).status, 401);
  const c = await login();
  assert.equal((await request(`/api/provider-auth/${revoked}`, c)).status, 404);
  // Registry expiry cancels without requiring another HTTP request (before the service timeout).
  // Clock and timers are injected. With a one-second cookie lifetime the real clock used to be read on
  // both sides of the login -> start pair, so a loaded machine crossing the second boundary between
  // them saw `401 != 202` for no product reason.
  let shortNow = 1_700_000_000_000; // exactly on a second boundary: no rounding slack on either side
  const shortTimers: Array<{ ms: number; controller: AbortController }> = [];
  const shortApp = new Hono();
  shortApp.use('*', writeGuard());
  shortApp.use('*', authGuard({ ...options, now: () => shortNow }));
  registerAuth(shortApp, { ...options, now: () => shortNow, maxAgeSec: 1 });
  registerProviderAuth(shortApp, manager, {
    // The service lifetime is far longer than the watchdog below, so a green run can only mean the
    // registry expiry cancelled the attempt (never the service timeout rescuing it).
    sessions, timeoutMs: 60_000, now: () => shortNow,
    timeoutSignal: (ms: number) => {
      const controller = new AbortController();
      shortTimers.push({ ms, controller });
      return controller.signal;
    },
  });
  const loginResponse = await shortApp.request('http://localhost/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }),
  });
  assert.equal(loginResponse.status, 200);
  const shortCookie = loginResponse.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await shortApp.request('http://localhost/api/provider-auth/start', {
    method: 'POST', headers: { cookie: shortCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: 'mock-http', type: 'oauth' }),
  })).status, 202);
  assert.deepEqual(shortTimers.map((timer) => timer.ms), [1000], 'armed for the full one-second session lifetime');
  // Advance the injected clock, not the wall clock: the cookie is dead exactly at its second.
  shortNow += 1000;
  assert.equal((await shortApp.request('http://localhost/api/provider-auth/start', {
    method: 'POST', headers: { cookie: shortCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: 'mock-http', type: 'oauth' }),
  })).status, 401, 'an expired cookie is rejected on the injected clock');
  shortTimers[0]!.controller.abort(); // the very timer the service armed, fired without any further request
  // The watchdog is cancelled once the reload settles: a pending timer must not keep the runner alive.
  const watchdog = new AbortController();
  const expiryReload = manager.reload().then(() => true);
  const expiryTimeout = delay(5000, false, { signal: watchdog.signal }).catch(() => false);
  assert.equal(await Promise.race([expiryReload, expiryTimeout]), true, 'owner expiry must unblock runtime queue');
  watchdog.abort();
  assert.deepEqual(manager.list(), []);
  // A browser session that renews mid-authorization (same id, later expiry) is still the same live
  // owner: the expiry timer must re-arm instead of cancelling. Clock and timers are injected, so the
  // assertion is exact and never depends on wall-clock scheduling.
  const clock = 1_700_000_000_000;
  const armed: Array<{ ms: number; controller: AbortController }> = [];
  const clockApp = new Hono();
  clockApp.use('*', writeGuard());
  clockApp.use('*', authGuard({ ...options, now: () => clock }));
  registerAuth(clockApp, { ...options, now: () => clock });
  registerProviderAuth(clockApp, manager, {
    sessions, timeoutMs: 600_000, now: () => clock,
    timeoutSignal: (ms: number) => {
      const controller = new AbortController();
      armed.push({ ms, controller });
      return controller.signal;
    },
  });
  const clockLogin = await clockApp.request('http://localhost/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }),
  });
  assert.equal(clockLogin.status, 200);
  const clockCookie = clockLogin.headers.get('set-cookie')!.split(';')[0];
  const clockSessionId = clockCookie.slice(clockCookie.indexOf('=') + 1).split('.')[3]!;
  const clockSec = clock / 1000;
  sessions.revoke(clockSessionId);
  sessions.register(clockSessionId, clockSec + 1, clockSec); // registry owner expires in one second
  const clockStart = await clockApp.request('http://localhost/api/provider-auth/start', {
    method: 'POST', headers: { cookie: clockCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: 'mock-http', type: 'oauth' }),
  });
  assert.equal(clockStart.status, 202);
  const clockId = (await clockStart.json()).id as string;
  assert.deepEqual(armed.map((timer) => timer.ms), [1000], 'armed for the registry expiry');
  sessions.renew(clockSessionId, clockSec + 1000, clockSec); // the browser session renews its owner
  armed[0]!.controller.abort(); // the timer armed for the ORIGINAL expiry fires anyway
  assert.deepEqual(armed.map((timer) => timer.ms), [1000, 1_000_000], 'renewal re-arms instead of cancelling');
  const clockStatus = await clockApp.request(`http://localhost/api/provider-auth/${clockId}`, { headers: { cookie: clockCookie } });
  assert.equal(clockStatus.status, 200);
  assert.equal((await clockStatus.json()).state, 'running', 'renewal must not cancel a live authorization');
  password = undefined;
  assert.equal((await request('/api/chat-test')).status, 200, 'passwordless LAN ordinary access remains');
  assert.equal((await request('/api/provider-auth/methods')).status, 403);
  sessions.close();
});
