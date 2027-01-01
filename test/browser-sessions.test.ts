import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { BrowserSessions } from '../src/runtime/browser-ext/sessions.js';
import { authGuard, registerAuth, browserSessionOwner, parseCookieValue, verifySessionToken, createSessionToken } from '../src/routes/auth.js';
import { writeGuard } from '../src/routes/write-guard.js';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-sessions-'));
  const file = path.join(dir, 'sessions.db');
  let sessions = new BrowserSessions(file);
  let now = 1_700_000_000_000;
  let password: string | undefined = 'test-password';
  const options = { password: () => password, secret: 'test-secret', now: () => now, maxAgeSec: 100, renewAfterSec: 10, get sessions() { return sessions; } };
  const app = new Hono();
  app.use('*', writeGuard());
  app.use('*', authGuard(options));
  registerAuth(app, options);
  app.get('/api/owner', (c) => c.json({ owner: browserSessionOwner(c) ?? null }));
  app.post('/api/sensitive', (c) => browserSessionOwner(c) ? c.json({ ok: true }) : c.json({ error: 'browser required' }, 403));
  const request = (
    url: string,
    cookie?: string,
    body?: unknown,
    extra: Record<string, string> = {},
    env?: unknown,
  ) =>
    app.request(
      `http://localhost${url}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(cookie ? { cookie: `pibot_session=${cookie}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...extra,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env as never,
    );
  const login = async () => {
    const res = await request('/api/auth/login', undefined, { password: 'test-password' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, enabled: true });
    return parseCookieValue(res.headers.get('set-cookie')!)!;
  };
  return { request, login, setNow: (value: number) => { now += value; }, disable: () => { password = undefined; },
    reopen: () => { sessions.close(); sessions = new BrowserSessions(file); },
    close: () => { sessions.close(); fs.rmSync(dir, { recursive: true, force: true }); }, sessions: () => sessions };
}

test('same-second logins have independent signed owners; renewal keeps owner; logout revokes every cookie across reopen', async () => {
  const f = fixture();
  try {
    const a = await f.login();
    const b = await f.login();
    assert.notEqual(a, b);
    const ownerA = await (await f.request('/api/owner', a)).json();
    const ownerB = await (await f.request('/api/owner', b)).json();
    assert.notDeepEqual(ownerA, ownerB);
    assert.match(ownerA.owner, /^browser:[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(ownerA).includes(a));
    f.setNow(11_000);
    const renewed = await f.request('/api/owner', a);
    assert.deepEqual(await renewed.json(), ownerA);
    const a2 = parseCookieValue(renewed.headers.get('set-cookie')!)!;
    assert.notEqual(a2, a);
    f.reopen();
    assert.equal((await f.request('/api/owner', a2)).status, 200);
    assert.equal((await f.request('/api/auth/logout', a2, {})).status, 200);
    f.reopen();
    for (const token of [a, a2]) {
      assert.equal((await f.request('/api/owner', token)).status, 401);
      assert.deepEqual(await (await f.request('/api/auth/status', token)).json(), { enabled: true, authenticated: false });
    }
    assert.equal((await f.request('/api/owner', b)).status, 200);
    const id = verifySessionToken(a, { password: 'test-password', secret: 'test-secret', nowMs: 1_700_000_011_000 }).sessionId!;
    assert.equal(f.sessions().renew(id, 1_800_000_000, 1_700_000_011), false, 'renewal must not recreate revoked owner');
  } finally { f.close(); }
});

test('reject legacy, unregistered, tampered, expired cookies; unauthenticated/Bearer clients never have browser owner', async () => {
  const f = fixture();
  try {
    const a = await f.login();
    const signedButUnregistered = createSessionToken({ password: 'test-password', secret: 'test-secret', nowMs: 1_700_000_000_000 });
    const legacyPayload = 'v1.1700000000.1700000100';
    const key = crypto.scryptSync('test-password', 'pi-bot-auth-v1:test-secret', 32);
    const validLegacy = `${legacyPayload}.${crypto.createHmac('sha256', key).update(legacyPayload).digest('base64url')}`;
    const parts = a.split('.');
    const mutatedNonce = [...parts];
    mutatedNonce[3] = (parts[3][0] === 'A' ? 'B' : 'A') + parts[3].slice(1);
    for (const invalid of [validLegacy, mutatedNonce.join('.'), a.replace('1700000100', '1700000200'),
      a.replace('1700000000', '01700000000'), `${a.slice(0, -3)}xyz`, signedButUnregistered]) {
      assert.equal((await f.request('/api/owner', invalid)).status, 401);
    }
    assert.equal((await f.request('/api/owner')).status, 401);
    const bearer = { authorization: 'Bearer test-password' };
    assert.deepEqual(await (await f.request('/api/owner', undefined, undefined, bearer)).json(), { owner: null });
    assert.equal((await f.request('/api/sensitive', undefined, {}, bearer)).status, 403);
    f.setNow(100_000);
    assert.equal((await f.request('/api/owner', a)).status, 401);
    f.disable();
    assert.deepEqual(await (await f.request('/api/owner', a)).json(), { owner: null });
    assert.equal((await f.request('/api/sensitive', a, {})).status, 403);
    const login = await f.request('/api/auth/login', undefined, {});
    assert.deepEqual(await login.json(), { ok: true, enabled: false });
    assert.equal(login.headers.get('set-cookie'), null);
  } finally { f.close(); }
});

test('Origin and JSON guards protect login/logout before mutation, Cookie transport flags preserved for LAN and TLS', async () => {
  const f = fixture();
  try {
    const a = await f.login();
    for (const url of ['/api/auth/login', '/api/auth/logout']) {
      assert.equal((await f.request(url, a, {}, { origin: 'https://evil.example' })).status, 403);
      assert.equal((await f.request(url, a, {}, { 'content-type': 'text/plain' })).status, 415);
    }
    assert.equal((await f.request('/api/owner', a)).status, 200, 'rejected logout must not revoke');
    for (const secure of [false, true]) {
      const res = await f.request(
        '/api/auth/login',
        undefined,
        { password: 'test-password' },
        { 'x-forwarded-proto': secure ? 'https' : 'http' },
        { incoming: { socket: { remoteAddress: '127.0.0.1' } } },
      );
      const cookie = res.headers.get('set-cookie')!;
      assert.match(cookie, /HttpOnly; SameSite=Lax/);
      assert.equal(cookie.includes('; Secure'), secure);
      assert.ok(!JSON.stringify(await res.json()).includes('secret'));
    }
    const spoofed = await f.request(
      '/api/auth/login',
      undefined,
      { password: 'test-password' },
      { 'x-forwarded-proto': 'https' },
      { incoming: { socket: { remoteAddress: '203.0.113.10' } } },
    );
    assert.equal(spoofed.headers.get('set-cookie')!.includes('; Secure'), false);
  } finally { f.close(); }
});

test('renewal racing a logout or a failing registry write answers 401 like any other unauthenticated request', async (t) => {
  const f = fixture();
  try {
    const a = await f.login();
    f.setNow(11_000); // Cookie issued 11s ago: this request is the one that renews it.
    const anonymous = await f.request('/api/owner');
    assert.equal(anonymous.status, 401);
    const unauthenticated = await anonymous.json();
    const expectUnauthenticated = async (response: Response) => {
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), unauthenticated);
      assert.match(response.headers.get('set-cookie')!, /Max-Age=0/);
    };
    // The owner vanishes between verification and renewal (concurrent logout): not a 500.
    const revoked = t.mock.method(f.sessions(), 'renew', () => false);
    await expectUnauthenticated(await f.request('/api/owner', a));
    assert.equal(revoked.mock.callCount(), 1);
    // The status endpoint keeps its own established unauthenticated shape and drops the dead cookie.
    const status = await f.request('/api/auth/status', a);
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { enabled: true, authenticated: false });
    assert.match(status.headers.get('set-cookie')!, /Max-Age=0/);
    revoked.mock.restore();
    // A real registry write failure is still a 401 for the client, and must log at error level.
    t.mock.method(f.sessions(), 'renew', () => { throw new Error('disk I/O error'); });
    await expectUnauthenticated(await f.request('/api/owner', a));
  } finally { f.close(); }
});

test('owner-hash SQLite sidecars are tightened to 0600, exactly like the session database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-sessions-mode-'));
  const file = path.join(dir, 'sessions.db');
  const sessions = new BrowserSessions(file);
  try {
    sessions.register('sidecar-probe', 1_700_000_100, 1_700_000_000);
    for (const suffix of ['-wal', '-shm']) {
      assert.ok(fs.existsSync(`${file}${suffix}`), `${suffix} must exist after a write`);
      assert.equal(fs.statSync(`${file}${suffix}`).mode & 0o777, 0o600, `${suffix} must not be group/world readable`);
    }
  } finally {
    sessions.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
