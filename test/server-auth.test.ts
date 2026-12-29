import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { h, importWeb, renderUi } from './helpers/web.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-auth-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
delete process.env.PI_BOT_PASSWORD;

const { app, platform } = await import('../src/server.js');
const {
  AUTH_COOKIE_NAME,
  AUTH_EXEMPT_API_PATHS,
  AUTH_MAX_AGE_SEC,
  authGuard,
  createSessionToken,
  isAuthEnabled,
  parseCookieValue,
  registerAuth,
  resolveConfiguredPassword,
  resolveInstanceSecret,
  verifyPassword,
  verifySessionToken,
} = await import('../src/routes/auth.js');
const { writeGuard } = await import('../src/routes/write-guard.js');

after(async () => {
  delete process.env.PI_BOT_PASSWORD;
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

function extractSessionCookieValue(setCookieHeader: string | null): string {
  assert.ok(setCookieHeader, '响应缺少 Set-Cookie');
  const token = parseCookieValue(setCookieHeader.split(';')[0], AUTH_COOKIE_NAME);
  assert.ok(token, `Set-Cookie 未包含 ${AUTH_COOKIE_NAME}: ${setCookieHeader}`);
  return token;
}

test('未配置 PI_BOT_PASSWORD 时默认不开启鉴权：/api/bootstrap 与 /api/auth/status 直接放行', async () => {
  delete process.env.PI_BOT_PASSWORD;
  assert.equal(isAuthEnabled(), false);

  const bootRes = await app.request('http://localhost/api/bootstrap');
  assert.equal(bootRes.status, 200);
  const boot = (await bootRes.json()) as { auth?: { enabled: boolean } };
  assert.deepEqual(boot.auth, { enabled: false });

  const statusRes = await app.request('http://localhost/api/auth/status');
  assert.equal(statusRes.status, 200);
  assert.deepEqual(await statusRes.json(), { enabled: false, authenticated: true });
});

test('配置 PI_BOT_PASSWORD 后：未登录访问 API / SSE / uploads 一律 401，白名单路径放行', async () => {
  process.env.PI_BOT_PASSWORD = 'test-only-password';
  try {
    assert.equal(isAuthEnabled(), true);

    for (const protectedPath of [
      '/api/bootstrap',
      '/api/bots',
      '/api/events',
      '/api/bots/default/uploads/secret.png',
    ]) {
      const res = await app.request(`http://localhost${protectedPath}`);
      assert.equal(res.status, 401, `${protectedPath} 未登录应返回 401`);
      const body = (await res.json()) as { code: string };
      assert.equal(body.code, 'unauthorized');
    }

    const writeRes = await app.request('http://localhost/api/bots', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'unauth-bot' }),
    });
    assert.equal(writeRes.status, 401);

    // 健康检查与鉴权状态白名单不拦 401
    for (const apiExempt of ['/api/auth/status', '/api/auth/login', '/api/auth/logout']) {
      assert.ok(AUTH_EXEMPT_API_PATHS.has(apiExempt));
    }
    for (const exemptPath of ['/health', '/healthz', '/api/auth/status']) {
      const res = await app.request(`http://localhost${exemptPath}`);
      assert.equal(res.status, 200, `${exemptPath} 白名单路径不应返回 401`);
    }

    const statusRes = await app.request('http://localhost/api/auth/status');
    assert.deepEqual(await statusRes.json(), { enabled: true, authenticated: false });
  } finally {
    delete process.env.PI_BOT_PASSWORD;
  }
});

test('登录、持久 Cookie（365 天 HttpOnly SameSite=Lax）、Bearer 头与登出完整闭环', async () => {
  process.env.PI_BOT_PASSWORD = 'test-only-password';
  try {
    // 1. 空密码 → 400
    const emptyRes = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: '   ' }),
    });
    assert.equal(emptyRes.status, 400);
    assert.equal(((await emptyRes.json()) as { code: string }).code, 'password_required');

    // 2. 错误密码 → 401
    const wrongRes = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password-1' }),
    });
    assert.equal(wrongRes.status, 401);
    assert.equal(((await wrongRes.json()) as { code: string }).code, 'invalid_password');

    // 3. 正确密码 → 200 + 365 天持久 Cookie（仅可信回环 HTTPS 反代下自动加 Secure）
    const loginRes = await app.request(
      'http://localhost/api/auth/login',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-proto': 'https',
        },
        body: JSON.stringify({ password: 'test-only-password' }),
      },
      { incoming: { socket: { remoteAddress: '127.0.0.1' } } } as never,
    );
    assert.equal(loginRes.status, 200);
    assert.deepEqual(await loginRes.json(), { ok: true, enabled: true });

    const setCookie = loginRes.headers.get('set-cookie');
    assert.ok(setCookie);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, new RegExp(`Max-Age=${AUTH_MAX_AGE_SEC}`));
    assert.match(setCookie, /Secure/);
    const token = extractSessionCookieValue(setCookie);

    // 3b. 非回环直连与无 socket 请求伪造 x-forwarded-proto: https 不得加 Secure
    const spoofedDirect = await app.request(
      'http://localhost/api/auth/login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
        body: JSON.stringify({ password: 'test-only-password' }),
      },
      { incoming: { socket: { remoteAddress: '203.0.113.10' } } } as never,
    );
    assert.equal(spoofedDirect.status, 200);
    assert.equal((spoofedDirect.headers.get('set-cookie') ?? '').includes('; Secure'), false);

    const spoofedNoSocket = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ password: 'test-only-password' }),
    });
    assert.equal(spoofedNoSocket.status, 200);
    assert.equal((spoofedNoSocket.headers.get('set-cookie') ?? '').includes('; Secure'), false);

    // 4. 携带 Cookie 请求 /api/bootstrap 与 /api/auth/status 放行
    const bootRes = await app.request('http://localhost/api/bootstrap', {
      headers: { cookie: `${AUTH_COOKIE_NAME}=${token}` },
    });
    assert.equal(bootRes.status, 200);
    const boot = (await bootRes.json()) as { auth?: { enabled: boolean } };
    assert.deepEqual(boot.auth, { enabled: true });

    const statusRes = await app.request('http://localhost/api/auth/status', {
      headers: { cookie: `${AUTH_COOKIE_NAME}=${token}` },
    });
    assert.equal(statusRes.status, 200);
    assert.deepEqual(await statusRes.json(), { enabled: true, authenticated: true });

    // 5. Authorization: Bearer <password> 支持脚本/CLI 调用
    const bearerRes = await app.request('http://localhost/api/bootstrap', {
      headers: { authorization: 'Bearer test-only-password' },
    });
    assert.equal(bearerRes.status, 200);

    // 6. 登出清除 Cookie（Max-Age=0）
    const logoutRes = await app.request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(logoutRes.status, 200);
    const clearCookie = logoutRes.headers.get('set-cookie');
    assert.ok(clearCookie);
    assert.match(clearCookie, /Max-Age=0/);
  } finally {
    delete process.env.PI_BOT_PASSWORD;
  }
});

test('滑动续期、跨重启持久化与改密码立即失效', async () => {
  const secret = 'persisted-instance-secret';
  let currentPassword = 'initial-password';
  let currentNowMs = 1_700_000_000_000;

  const buildMiniApp = () => {
    const mini = new Hono();
    mini.use('*', writeGuard());
    const authOpts = {
      password: () => currentPassword,
      secret: () => secret,
      now: () => currentNowMs,
      maxAgeSec: 365 * 86400,
      renewAfterSec: 86400,
    };
    mini.use('*', authGuard(authOpts));
    registerAuth(mini, authOpts);
    mini.get('/api/ping', (c) => c.json({ ok: true }));
    return mini;
  };

  const app1 = buildMiniApp();
  const loginRes = await app1.request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'initial-password' }),
  });
  assert.equal(loginRes.status, 200);
  const token1 = extractSessionCookieValue(loginRes.headers.get('set-cookie'));

  // 刚签发不到 24 小时：正常放行且不重复刷 Set-Cookie
  currentNowMs += 3600 * 1000;
  const pingSoon = await app1.request('http://localhost/api/ping', {
    headers: { cookie: `${AUTH_COOKIE_NAME}=${token1}` },
  });
  assert.equal(pingSoon.status, 200);
  assert.equal(pingSoon.headers.get('set-cookie'), null);

  // 模拟服务重启（新建 Hono 实例）且过去 25 小时：旧 Cookie 依然有效，并自动触发滑动续期
  currentNowMs += 25 * 3600 * 1000;
  const appAfterRestart = buildMiniApp();
  const pingRenew = await appAfterRestart.request('http://localhost/api/ping', {
    headers: { cookie: `${AUTH_COOKIE_NAME}=${token1}` },
  });
  assert.equal(pingRenew.status, 200);
  const renewedCookie = pingRenew.headers.get('set-cookie');
  assert.ok(renewedCookie, '超过 24 小时后访问应自动滑动续期 Set-Cookie');
  const token2 = extractSessionCookieValue(renewedCookie);
  assert.notEqual(token2, token1);

  // 修改管理员密码后：旧 Cookie 立即失效（401 + 清空 Cookie）
  currentPassword = 'rotated-password';
  const pingAfterRotate = await appAfterRestart.request('http://localhost/api/ping', {
    headers: { cookie: `${AUTH_COOKIE_NAME}=${token2}` },
  });
  assert.equal(pingAfterRotate.status, 401);
  const rotatedSetCookie = pingAfterRotate.headers.get('set-cookie');
  assert.ok(rotatedSetCookie);
  assert.match(rotatedSetCookie, /Max-Age=0/);
});

test('登录防暴力破解：同一 IP 连续失败超限返回 429 too_many_attempts', async () => {
  const mini = new Hono();
  const authOpts = {
    password: () => 'real-password',
    secret: () => 'rate-limit-secret',
    rateLimitWindowMs: 60_000,
    rateLimitMaxFailures: 3,
  };
  mini.use('*', authGuard(authOpts));
  registerAuth(mini, authOpts);

  for (let i = 0; i < 3; i++) {
    const res = await mini.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'bad-password' }),
    });
    assert.equal(res.status, 401);
  }

  const blockedRes = await mini.request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'real-password' }),
  });
  assert.equal(blockedRes.status, 429);
  assert.equal(((await blockedRes.json()) as { code: string }).code, 'too_many_attempts');
});

test('Bearer 鉴权失败限流与审计日志：超限 429 且不再触发 scrypt，纯 Cookie 请求不受误伤', async () => {
  const cryptoMod = (await import('node:crypto')).default;
  const { hashPassword } = await import('../src/routes/auth.js');
  const realPassword = 'correct-bearer-password-123';
  const hashed = hashPassword(realPassword);
  const secret = 'bearer-rate-limit-secret';
  const nowMs = 1_700_000_000_000;

  const mini = new Hono();
  const authOpts = {
    password: () => hashed,
    secret: () => secret,
    now: () => nowMs,
    rateLimitWindowMs: 60_000,
    rateLimitMaxFailures: 3,
  };
  mini.use('*', authGuard(authOpts));
  registerAuth(mini, authOpts);
  mini.get('/api/bots', (c) => c.json({ ok: true }));

  // 先正常登录获取有效 Cookie，用于证明 Bearer 触发 429 后不误伤纯 Cookie 请求
  const loginRes = await mini.request(
    'http://localhost/api/auth/login',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: realPassword }),
    },
    { incoming: { socket: { remoteAddress: '198.51.100.20' } } } as never,
  );
  assert.equal(loginRes.status, 200);
  const cookieToken = extractSessionCookieValue(loginRes.headers.get('set-cookie'));

  const wrongBearer = 'super-secret-wrong-guess-token';
  const originalScryptSync = cryptoMod.scryptSync;
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  let scryptCalls = 0;
  const warnings: string[] = [];

  cryptoMod.scryptSync = ((...args: Parameters<typeof cryptoMod.scryptSync>) => {
    scryptCalls += 1;
    return originalScryptSync(...args);
  }) as typeof cryptoMod.scryptSync;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    warnings.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;

  try {
    const conn = { incoming: { socket: { remoteAddress: '203.0.113.55' } } } as never;
    const cookieConn = { incoming: { socket: { remoteAddress: '203.0.113.55' } } } as never;

    for (let i = 0; i < 3; i += 1) {
      const res = await mini.request(
        'http://localhost/api/bots',
        { headers: { authorization: `Bearer ${wrongBearer}-${i}` } },
        conn,
      );
      assert.equal(res.status, 401);
      assert.equal(((await res.json()) as { code: string }).code, 'unauthorized');
    }
    assert.equal(scryptCalls, 3, '前 3 次失败各执行一次 scrypt');
    assert.equal(
      warnings.some((line) => line.includes('Bearer 鉴权失败') && line.includes('203.0.113.55')),
      true,
      '应记录 Bearer 失败来源 IP 告警日志',
    );
    assert.equal(
      warnings.some((line) => line.includes(wrongBearer)),
      false,
      '严禁在日志中记录 Bearer token 明文',
    );

    // 第 4 次（错误 Bearer）与第 5 次（正确 Bearer）都必须直接 429，且不再执行 scrypt
    const blockedWrong = await mini.request(
      'http://localhost/api/bots',
      { headers: { authorization: `Bearer ${wrongBearer}-4` } },
      conn,
    );
    assert.equal(blockedWrong.status, 429);
    assert.equal(((await blockedWrong.json()) as { code: string }).code, 'too_many_attempts');
    assert.equal(blockedWrong.headers.get('retry-after'), '60');

    const blockedRight = await mini.request(
      'http://localhost/api/bots',
      { headers: { authorization: `Bearer ${realPassword}` } },
      conn,
    );
    assert.equal(blockedRight.status, 429);
    assert.equal(scryptCalls, 3, '命中 429 后不得再执行 scryptSync');

    // 同源 IP 不带 Bearer 头的纯 Cookie 请求不被前置限流误伤
    const cookieRes = await mini.request(
      'http://localhost/api/bots',
      { headers: { cookie: `${AUTH_COOKIE_NAME}=${cookieToken}` } },
      cookieConn,
    );
    assert.equal(cookieRes.status, 200);

    // 无 Cookie 也无 Bearer 的普通未登录请求仍返回 401 而非 429
    const anonRes = await mini.request('http://localhost/api/bots', {}, cookieConn);
    assert.equal(anonRes.status, 401);

    // 登录接口与 authGuard 共享同一个选项对象，同一 IP 的登录尝试也已被限流
    const loginBlocked = await mini.request(
      'http://localhost/api/auth/login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: realPassword }),
      },
      conn,
    );
    assert.equal(loginBlocked.status, 429);
    assert.equal(scryptCalls, 3);
  } finally {
    cryptoMod.scryptSync = originalScryptSync;
    process.stderr.write = originalStderrWrite;
  }
});

test('全局安全响应头：默认补 nosniff 与 SAMEORIGIN，不覆盖 /oauth/authorize 的 DENY', async () => {
  const apiRes = await app.request('http://localhost/api/auth/status');
  assert.equal(apiRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(apiRes.headers.get('x-frame-options'), 'SAMEORIGIN');

  const oauthRes = await app.request('http://localhost/oauth/authorize');
  assert.equal(oauthRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(oauthRes.headers.get('x-frame-options'), 'DENY');
});

test('实例签名密钥与 <PI_BOT_DATA>/auth.password 文件配置权限及加签校验', () => {
  const secret1 = resolveInstanceSecret();
  const secret2 = resolveInstanceSecret();
  assert.equal(secret1, secret2);
  assert.ok(secret1.length >= 32);

  if (process.platform !== 'win32') {
    const secretStat = fs.statSync(path.join(data, 'secrets', '.auth-secret'));
    assert.equal(secretStat.mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(data, 'secrets', '.browser-sessions.db')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(data, 'secrets')).mode & 0o777, 0o700);
  }

  const pwFile = path.join(data, 'auth.password');
  fs.writeFileSync(pwFile, '  file-based-password \n', 'utf8');
  try {
    delete process.env.PI_BOT_PASSWORD;
    assert.equal(resolveConfiguredPassword(), 'file-based-password');
    assert.equal(verifyPassword('file-based-password', resolveConfiguredPassword()!), true);
    assert.equal(verifyPassword('other', resolveConfiguredPassword()!), false);

    const tok = createSessionToken({
      password: 'file-based-password',
      secret: secret1,
      nowMs: 1_000_000,
      maxAgeSec: 3600,
    });
    const verified = verifySessionToken(tok, {
      password: 'file-based-password',
      secret: secret1,
      nowMs: 2_000_000,
    });
    assert.equal(verified.valid, true);
    assert.equal(verified.issuedAtSec, 1000);
    assert.equal(verified.expiresAtSec, 4600);
  } finally {
    fs.rmSync(pwFile, { force: true });
  }
});

test('前端解锁界面与状态机：包含隐藏 username="pi-bot" 与 current-password 以触发密码管理器自动填充', async () => {
  const authMod = await importWeb<typeof import('../web/src/lib/auth.js')>('lib/auth');
  const { PasswordLoginScreen } = await importWeb<
    typeof import('../web/src/features/auth/PasswordLoginScreen.js')
  >('features/auth/PasswordLoginScreen');

  authMod.resetAuthState();
  authMod.markAuthRequired();
  assert.equal(authMod.isUnauthorizedError(Object.assign(new Error('401'), { status: 401 })), true);
  assert.equal(authMod.isUnauthorizedError(Object.assign(new Error('500'), { status: 500 })), false);

  const html = await renderUi(h(PasswordLoginScreen, { onAuthenticated: () => {} }));
  assert.match(html, /name="username"/);
  assert.match(html, /value="pi-bot"/);
  assert.match(html, /autoComplete="username"/i);
  assert.match(html, /type="password"/);
  assert.match(html, /autoComplete="current-password"/i);
  assert.match(html, /解锁 Pi-Bot 工作区/);

  authMod.markAuthAuthenticated(true);
  authMod.resetAuthState();
});
