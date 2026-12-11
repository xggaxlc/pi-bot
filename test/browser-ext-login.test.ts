/**
 * 浏览器扩展「登录换令牌」端点（POST /api/auth/browser-pair）：
 * - 与 /api/auth/login 共用同一个 createLoginRateLimiter 实例与 clientIpKey 桶；
 * - 正确密码只回资产 token（无登录会话 Cookie）；未启用密码时直接签发 enabled:false；
 * - 同一 instanceId 复用 assetId 并轮换旧 token，已撤销则新建。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-browser-login-'));
process.env.PI_BOT_DATA = dataDir;

const { registerAuth, authGuard } = await import('../src/routes/auth.js');
const { writeGuard } = await import('../src/routes/write-guard.js');
const { BrowserExtRelay } = await import('../src/runtime/browser-ext-relay.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const PASSWORD = 'pair-test-password';
const SECRET = 'pair-test-secret';

interface BuiltApp {
  app: Hono;
  relay: InstanceType<typeof BrowserExtRelay>;
}

function buildApp(options: { password?: string; maxFailures?: number } = {}): BuiltApp {
  const relay = new BrowserExtRelay({
    tokensFile: path.join(dataDir, `tokens-${Math.random().toString(36).slice(2)}.json`),
  });
  const password = options.password;
  const authOpts = {
    password: () => password,
    secret: () => SECRET,
    rateLimitWindowMs: 60_000,
    rateLimitMaxFailures: options.maxFailures ?? 10,
    browserPair: (instanceId: string) => relay.issueBrowserLoginToken(instanceId),
  };
  const app = new Hono();
  app.use('*', writeGuard());
  app.use('*', authGuard(authOpts));
  registerAuth(app, authOpts);
  return { app, relay };
}

function postPair(app: Hono, body: Record<string, unknown>, origin?: string) {
  return app.request('http://localhost/api/auth/browser-pair', {
    method: 'POST',
    headers: origin ? { 'content-type': 'application/json', origin } : { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function postLogin(app: Hono, password: string) {
  return app.request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
}

test('browser-pair: wrong password 401 and shares the login failure bucket with /api/auth/login', async () => {
  const { app } = buildApp({ password: PASSWORD, maxFailures: 3 });
  for (let i = 0; i < 3; i += 1) {
    const res = await postPair(app, { instanceId: 'instance-shared', password: 'wrong' });
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as { code: string }).code, 'invalid_password');
  }
  const blocked = await postPair(app, { instanceId: 'instance-shared', password: PASSWORD });
  assert.equal(blocked.status, 429);
  assert.equal(((await blocked.json()) as { code: string }).code, 'too_many_attempts');
  const loginBlocked = await postLogin(app, PASSWORD);
  assert.equal(loginBlocked.status, 429, '同一 IP 桶：扩展登录的失败应让网页登录一起被限流');

  const reverse = buildApp({ password: PASSWORD, maxFailures: 2 });
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await postLogin(reverse.app, 'wrong')).status, 401);
  }
  const pairBlocked = await postPair(reverse.app, { instanceId: 'instance-reverse', password: PASSWORD });
  assert.equal(pairBlocked.status, 429, '网页登录的失败也应让扩展登录一起被限流');
});

test('browser-pair: correct password returns only the asset token (no session cookie)', async () => {
  const { app, relay } = buildApp({ password: PASSWORD });
  const res = await postPair(app, { instanceId: 'instance-ok', password: PASSWORD });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null, '不得下发登录会话 Cookie');
  const body = (await res.json()) as { assetId: string; token: string; wsUrl: string; enabled: boolean };
  assert.deepEqual(Object.keys(body).sort(), ['assetId', 'enabled', 'token', 'wsUrl']);
  assert.match(body.assetId, /^asset_/);
  assert.match(body.token, /^pbt_/);
  assert.equal(body.wsUrl, 'ws://localhost/api/ext/ws');
  assert.equal(body.enabled, true);
  const verdict = relay.tokens.verify(body.token);
  assert.equal(verdict.ok, true);
  const assets = relay.status().assets;
  assert.equal(assets.length, 1);
  assert.equal(assets[0]!.label, '扩展登录');
  assert.equal(assets[0]!.connected, false);
});

test('browser-pair: empty password 400/401 wording matches login; instanceId required', async () => {
  const { app } = buildApp({ password: PASSWORD });
  const empty = await postPair(app, { instanceId: 'instance-empty', password: '   ' });
  assert.equal(empty.status, 400);
  assert.equal(((await empty.json()) as { code: string }).code, 'password_required');

  const missingInstance = await postPair(app, { password: PASSWORD });
  assert.equal(missingInstance.status, 400);
  assert.equal(((await missingInstance.json()) as { code: string }).code, 'instance_required');

  const badInstance = await postPair(app, { instanceId: 'bad id!', password: PASSWORD });
  assert.equal(badInstance.status, 400);
  assert.equal(((await badInstance.json()) as { code: string }).code, 'invalid_instance');
});

test('browser-pair: passwordless instance signs with empty password and enabled:false', async () => {
  const { app, relay } = buildApp({ password: undefined });
  const res = await postPair(app, { instanceId: 'instance-open', password: '' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('set-cookie'), null);
  const body = (await res.json()) as { assetId: string; token: string; wsUrl: string; enabled: boolean };
  assert.equal(body.enabled, false);
  assert.match(body.token, /^pbt_/);
  assert.equal(relay.tokens.verify(body.token).ok, true);
  assert.equal(relay.status().assets.length, 1);
});

test('browser-pair: same instanceId reuses assetId and invalidates the previous token; revoked creates a new asset', async () => {
  const { app, relay } = buildApp({ password: PASSWORD });
  const first = (await (await postPair(app, { instanceId: 'instance-same', password: PASSWORD })).json()) as {
    assetId: string;
    token: string;
  };
  const second = (await (await postPair(app, { instanceId: 'instance-same', password: PASSWORD })).json()) as {
    assetId: string;
    token: string;
  };
  assert.equal(second.assetId, first.assetId);
  assert.notEqual(second.token, first.token);
  assert.equal(relay.tokens.verify(first.token).ok, false, '旧 token 应立即失效');
  assert.equal(relay.tokens.verify(second.token).ok, true);
  assert.equal(relay.tokens.list().length, 1);

  assert.equal(relay.revokeAsset(first.assetId), true);
  const third = (await (await postPair(app, { instanceId: 'instance-same', password: PASSWORD })).json()) as {
    assetId: string;
  };
  assert.notEqual(third.assetId, first.assetId, '已撤销实例再登录应新建资产');
  assert.equal(relay.tokens.list().length, 1);
  assert.equal(relay.tokens.list({ includeRevoked: true }).length, 2);
});

test('browser-pair: chrome-extension origin from the extension is accepted; other cross-site origins stay blocked', async () => {
  const { app } = buildApp({ password: PASSWORD });
  const extId = 'mkdjchmmpggknnjmnnijedpmfbnlgpgp';
  const fromExtension = await postPair(app, { instanceId: 'instance-ext', password: PASSWORD }, `chrome-extension://${extId}`);
  assert.equal(fromExtension.status, 200, await fromExtension.clone().text());

  // 只认 32 位扩展 ID 形状：形状不对的 chrome-extension 来源仍按跨站拒绝。
  const badShape = await postPair(app, { instanceId: 'instance-ext', password: PASSWORD }, 'chrome-extension://not-an-id');
  assert.equal(badShape.status, 403);
  assert.equal(((await badShape.json()) as { code: string }).code, 'forbidden_origin');

  // 普通网页跨站来源不受这条例外影响。
  const foreignSite = await postPair(app, { instanceId: 'instance-ext', password: PASSWORD }, 'https://evil.invalid');
  assert.equal(foreignSite.status, 403);
  assert.equal(((await foreignSite.json()) as { code: string }).code, 'forbidden_origin');

  // 扩展来源的例外只覆盖这一条路由：别的写接口仍拒绝 chrome-extension 来源。
  const otherRoute = await app.request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `chrome-extension://${extId}` },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(otherRoute.status, 403);
});
