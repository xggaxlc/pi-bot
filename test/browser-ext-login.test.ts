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
const { registerBrowserExt } = await import('../src/routes/browser-ext.js');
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
  tokensFile: string;
}

function buildApp(options: { password?: string; maxFailures?: number } = {}): BuiltApp {
  const tokensFile = path.join(dataDir, `tokens-${Math.random().toString(36).slice(2)}.json`);
  const relay = new BrowserExtRelay({ tokensFile });
  const password = options.password;
  const authOpts = {
    password: () => password,
    secret: () => SECRET,
    rateLimitWindowMs: 60_000,
    rateLimitMaxFailures: options.maxFailures ?? 10,
    browserPair: (instanceId: string, label?: string, baseLabel?: string) =>
      relay.issueBrowserLoginToken(instanceId, label, baseLabel),
  };
  const app = new Hono();
  app.use('*', writeGuard());
  app.use('*', authGuard(authOpts));
  registerAuth(app, authOpts);
  registerBrowserExt(app, { relay });
  return { app, relay, tokensFile };
}

function storeLabels(tokensFile: string): Array<{ label: string; revoked?: boolean }> {
  const data = JSON.parse(fs.readFileSync(tokensFile, 'utf8')) as {
    assets: Array<{ label: string; revokedAt?: number }>;
  };
  return data.assets.map((a) => ({ label: a.label, ...(a.revokedAt != null ? { revoked: true } : {}) }));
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
  const body = (await res.json()) as {
    assetId: string;
    token: string;
    label: string;
    wsUrl: string;
    enabled: boolean;
  };
  assert.deepEqual(Object.keys(body).sort(), ['assetId', 'enabled', 'label', 'token', 'wsUrl']);
  assert.match(body.assetId, /^asset_/);
  assert.match(body.token, /^pbt_/);
  assert.equal(body.label, '浏览器', '旧客户端不带 label 时服务端兜底「浏览器」');
  assert.equal(body.wsUrl, 'ws://localhost/api/ext/ws');
  assert.equal(body.enabled, true);
  const verdict = relay.tokens.verify(body.token);
  assert.equal(verdict.ok, true);
  const assets = relay.status().assets;
  assert.equal(assets.length, 1);
  assert.equal(assets[0]!.label, '浏览器');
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

async function loginCookie(app: Hono, password: string): Promise<string> {
  const res = await postLogin(app, password);
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  assert.ok(setCookie, '登录应下发会话 Cookie');
  return setCookie.split(';')[0]!;
}

function postRename(app: Hono, cookie: string, assetId: string, label: string) {
  return app.request(`http://localhost/api/ext/assets/${encodeURIComponent(assetId)}/rename`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ label }),
  });
}

test('browser-pair r17: new asset uses label; duplicate active labels get numeric suffixes; >30 clipped', async () => {
  const { app, tokensFile } = buildApp({ password: PASSWORD });
  const first = (await (
    await postPair(app, { instanceId: 'inst-name-1', password: PASSWORD, label: '  macOS · Chrome  ' })
  ).json()) as { label: string; assetId: string };
  assert.equal(first.label, 'macOS · Chrome');

  const second = (await (
    await postPair(app, { instanceId: 'inst-name-2', password: PASSWORD, label: 'macOS · Chrome' })
  ).json()) as { label: string };
  const third = (await (
    await postPair(app, { instanceId: 'inst-name-3', password: PASSWORD, label: 'macOS · Chrome' })
  ).json()) as { label: string };
  assert.equal(second.label, 'macOS · Chrome 2');
  assert.equal(third.label, 'macOS · Chrome 3');
  assert.deepEqual(storeLabels(tokensFile).map((a) => a.label), [
    'macOS · Chrome',
    'macOS · Chrome 2',
    'macOS · Chrome 3',
  ]);

  const clipped = (await (
    await postPair(app, { instanceId: 'inst-name-long', password: PASSWORD, label: '名'.repeat(40) })
  ).json()) as { label: string };
  assert.equal(Array.from(clipped.label).length, 30, '服务端名称上限 30 字');
  const distinct = new Set(storeLabels(tokensFile).map((a) => a.label));
  assert.equal(distinct.size, 4, '超长名称截断后仍作为独立名称落盘');

  const seeded = buildApp({ password: PASSWORD });
  await postPair(seeded.app, { instanceId: 'inst-no-label', password: PASSWORD });
  const fallback = (await (
    await postPair(seeded.app, { instanceId: 'inst-no-label-2', password: PASSWORD })
  ).json()) as { label: string };
  assert.equal(fallback.label, '浏览器 2', '缺失 label 的旧客户端兜底「浏览器」并按重名加序号');
});

test('browser-pair r17: three-state label rule (real store assertions)', async () => {
  const { app, relay, tokensFile } = buildApp({ password: PASSWORD });
  const pairAs = async (instanceId: string, label: string, baseLabel?: string) =>
    (await (
      await postPair(app, { instanceId, password: PASSWORD, label, ...(baseLabel !== undefined ? { baseLabel } : {}) })
    ).json()) as { assetId: string; label: string };

  const created = await pairAs('inst-tri', '办公室 Chrome');
  assert.equal(created.label, '办公室 Chrome');

  // 三态 1：record == base == label → 保持不动。
  const same = await pairAs('inst-tri', '办公室 Chrome', '办公室 Chrome');
  assert.equal(same.assetId, created.assetId);
  assert.equal(same.label, '办公室 Chrome');
  assert.deepEqual(storeLabels(tokensFile), [{ label: '办公室 Chrome' }]);

  // 三态 2：record == base、label 不同 → 本机改名，采用新名。
  const renamed = await pairAs('inst-tri', '会议室 Chrome', '办公室 Chrome');
  assert.equal(renamed.assetId, created.assetId);
  assert.equal(renamed.label, '会议室 Chrome');
  assert.deepEqual(storeLabels(tokensFile), [{ label: '会议室 Chrome' }]);

  // 三态 2 的重名：采用新名时与其他活跃资产重名 → 加序号。
  const other = await pairAs('inst-other', '会议室 Chrome 2');
  assert.equal(other.label, '会议室 Chrome 2');
  const seq = await pairAs('inst-tri', '会议室 Chrome 2', '会议室 Chrome');
  assert.equal(seq.label, '会议室 Chrome 2 2', '本机改名与其他活跃资产重名时加序号');
  assert.equal(seq.assetId, created.assetId);

  // 三态 3：设置页已改名（record != base）→ 弹窗旧名不能覆盖。
  assert.equal(relay.renameAsset(created.assetId, '设置页改名').ok, true);
  const stale = await pairAs('inst-tri', '会议室 Chrome 2 2', '会议室 Chrome 2');
  assert.equal(stale.label, '设置页改名', '设置页改名必须保留，不能被弹窗旧 baseLabel 覆盖');
  assert.deepEqual(storeLabels(tokensFile), [{ label: '设置页改名' }, { label: '会议室 Chrome 2' }]);
});

test('browser-pair r17: rename endpoint success/clip/dedupe/errors; token not rotated', async () => {
  const { app, relay, tokensFile } = buildApp({ password: PASSWORD });
  const cookie = await loginCookie(app, PASSWORD);
  const a = (await (
    await postPair(app, { instanceId: 'inst-rename-a', password: PASSWORD, label: 'A 浏览器' })
  ).json()) as { assetId: string; token: string; label: string };
  const b = (await (
    await postPair(app, { instanceId: 'inst-rename-b', password: PASSWORD, label: 'B 浏览器' })
  ).json()) as { assetId: string; token: string };

  const ok = await postRename(app, cookie, a.assetId, '  A 新名  ');
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, assetId: a.assetId, label: 'A 新名' });
  assert.equal(relay.tokens.verify(a.token).ok, true, '改名不得轮换 token');

  const dup = await postRename(app, cookie, b.assetId, 'A 新名');
  assert.equal(dup.status, 200);
  assert.equal(((await dup.json()) as { label: string }).label, 'A 新名 2', '与活跃资产重名自动加序号');

  const tooLong = await postRename(app, cookie, b.assetId, 'x'.repeat(31));
  assert.equal(tooLong.status, 400);
  assert.equal(((await tooLong.json()) as { code: string }).code, 'invalid_label');

  const empty = await postRename(app, cookie, b.assetId, '   ');
  assert.equal(empty.status, 400);
  assert.equal(((await empty.json()) as { code: string }).code, 'invalid_label');

  const missing = await postRename(app, cookie, 'asset_missing', '任意');
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { code: string }).code, 'not_found');

  assert.equal(relay.revokeAsset(b.assetId), true);
  const revoked = await postRename(app, cookie, b.assetId, '任意');
  assert.equal(revoked.status, 409);
  assert.equal(((await revoked.json()) as { code: string }).code, 'revoked');

  const unauthorized = await app.request(`http://localhost/api/ext/assets/${encodeURIComponent(a.assetId)}/rename`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: '未登录' }),
  });
  assert.equal(unauthorized.status, 401, '改名必须走登录态');
  assert.deepEqual(storeLabels(tokensFile), [
    { label: 'A 新名' },
    { label: 'A 新名 2', revoked: true },
  ]);
});

test('browser-pair: honors x-forwarded-proto/host only from loopback proxy and rejects invalid host chars', async () => {
  const { app } = buildApp({ password: PASSWORD });
  const req = (headers: Record<string, string>, remoteAddress?: string) =>
    app.request(
      'http://localhost/api/auth/browser-pair',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ instanceId: 'inst-proxy-check', password: PASSWORD }),
      },
      remoteAddress ? ({ incoming: { socket: { remoteAddress } } } as never) : undefined,
    );

  // Trusted loopback proxy
  const trusted = (await (
    await req(
      { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'bot.example.com' },
      '127.0.0.1',
    )
  ).json()) as { wsUrl: string };
  assert.equal(trusted.wsUrl, 'wss://bot.example.com/api/ext/ws');

  // Trusted loopback proxy with invalid x-forwarded-host falls back to Host
  const badHost = (await (
    await req(
      { host: 'safe.example.com:3210', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.com/path' },
      '127.0.0.1',
    )
  ).json()) as { wsUrl: string };
  assert.equal(badHost.wsUrl, 'wss://safe.example.com:3210/api/ext/ws');

  // Non-loopback direct client cannot spoof forwarded proto/host
  const direct = (await (
    await req(
      { host: 'real.example.com:3210', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example.com' },
      '203.0.113.20',
    )
  ).json()) as { wsUrl: string };
  assert.equal(direct.wsUrl, 'ws://real.example.com:3210/api/ext/ws');

  // Socketless request also ignores forwarded headers
  const socketless = (await (
    await req({ host: 'real.example.com:3210', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example.com' })
  ).json()) as { wsUrl: string };
  assert.equal(socketless.wsUrl, 'ws://real.example.com:3210/api/ext/ws');
});
