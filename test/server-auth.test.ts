import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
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
  createLoginRateLimiter,
  createSessionToken,
  hashPassword,
  isAuthEnabled,
  parseCookieValue,
  registerAuth,
  resolveConfiguredPassword,
  resolveInstanceSecret,
  verifyPassword,
  verifySessionToken,
} = await import('../src/routes/auth.js');
const { verifyWebSocketUpgradeRequest } = await import('../src/routes/ws-guard.js');
const { defaultBrowserSessions } = await import('../src/runtime/browser-ext/sessions.js');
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

test('/api/auth/status、password-status、POST /api/auth/password 的 Bearer 鉴权共享限流且不误伤纯 Cookie', async () => {
  const cryptoMod = (await import('node:crypto')).default;
  const realPassword = 'route-rate-limit-password';
  const storedHash = hashPassword(realPassword);
  const pwFile = path.join(data, 'auth.password');
  const prevEnvPassword = process.env.PI_BOT_PASSWORD;
  delete process.env.PI_BOT_PASSWORD;
  fs.writeFileSync(pwFile, `${storedHash}\n`, 'utf8');

  const secret = 'auth-bypass-test-secret-0123456789';
  const nowMs = 1_700_000_000_000;
  const sharedLimiter = createLoginRateLimiter(60_000, 3);
  const authOpts = {
    secret: () => secret,
    now: () => nowMs,
    rateLimitWindowMs: 60_000,
    rateLimitMaxFailures: 3,
    rateLimiter: sharedLimiter,
  };

  // 故意不挂 authGuard，验证三个路由自身直接调用统一 helper 完成 Bearer 限流
  const mini = new Hono();
  registerAuth(mini, authOpts);

  const cookieToken = createSessionToken({ password: storedHash, secret, nowMs, maxAgeSec: 3600 });
  const verified = verifySessionToken(cookieToken, { password: storedHash, secret, nowMs });
  assert.ok(verified.sessionId && verified.expiresAtSec);
  defaultBrowserSessions().register(verified.sessionId, verified.expiresAtSec, Math.floor(nowMs / 1000));

  const wrongBearer = 'status-bypass-secret-guess';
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
    const attackerConn = { incoming: { socket: { remoteAddress: '203.0.113.71' } } } as never;

    for (let i = 0; i < 3; i += 1) {
      const res = await mini.request(
        'http://localhost/api/auth/status',
        { headers: { authorization: `Bearer ${wrongBearer}-${i}` } },
        attackerConn,
      );
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { enabled: true, authenticated: false });
    }
    assert.equal(scryptCalls, 3, '前 3 次 /api/auth/status 错误 Bearer 各执行一次 scryptSync');
    assert.equal(
      warnings.some((line) => line.includes('Bearer 鉴权失败') && line.includes('203.0.113.71')),
      true,
      '应记录 Bearer 失败来源 IP 告警日志',
    );
    assert.equal(
      warnings.some((line) => line.includes(wrongBearer)),
      false,
      '严禁在日志中记录 Bearer token 明文',
    );

    // 第 4 次打 /api/auth/status（错误与正确 Bearer）直接 429 且不再执行 scryptSync
    const statusBlocked = await mini.request(
      'http://localhost/api/auth/status',
      { headers: { authorization: `Bearer ${realPassword}` } },
      attackerConn,
    );
    assert.equal(statusBlocked.status, 429);
    assert.equal(((await statusBlocked.json()) as { code: string }).code, 'too_many_attempts');
    assert.equal(statusBlocked.headers.get('retry-after'), '60');

    // 同一 IP 的 /api/auth/password-status 与 POST /api/auth/password 开头 Bearer 路径同样直接 429
    const pwStatusBlocked = await mini.request(
      'http://localhost/api/auth/password-status',
      { headers: { authorization: `Bearer ${realPassword}` } },
      attackerConn,
    );
    assert.equal(pwStatusBlocked.status, 429);
    assert.equal(((await pwStatusBlocked.json()) as { code: string }).code, 'too_many_attempts');
    assert.equal(pwStatusBlocked.headers.get('retry-after'), '60');

    const pwPostBlocked = await mini.request(
      'http://localhost/api/auth/password',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${realPassword}`,
        },
        body: JSON.stringify({ currentPassword: realPassword, newPassword: 'new-strong-password-123' }),
      },
      attackerConn,
    );
    assert.equal(pwPostBlocked.status, 429);
    assert.equal(((await pwPostBlocked.json()) as { code: string }).code, 'too_many_attempts');
    assert.equal(pwPostBlocked.headers.get('retry-after'), '60');
    assert.equal(scryptCalls, 3, '所有接口命中 429 后不得再执行 scryptSync');

    // 同 IP 携带正确 Cookie（无 Bearer）不受 Bearer 限流桶影响
    const statusCookie = await mini.request(
      'http://localhost/api/auth/status',
      { headers: { cookie: `${AUTH_COOKIE_NAME}=${cookieToken}` } },
      attackerConn,
    );
    assert.equal(statusCookie.status, 200);
    assert.deepEqual(await statusCookie.json(), { enabled: true, authenticated: true });

    const pwStatusCookie = await mini.request(
      'http://localhost/api/auth/password-status',
      { headers: { cookie: `${AUTH_COOKIE_NAME}=${cookieToken}` } },
      attackerConn,
    );
    assert.equal(pwStatusCookie.status, 200);
    assert.deepEqual(await pwStatusCookie.json(), {
      enabled: true,
      source: 'file',
      hashed: true,
      canSet: false,
      canChange: true,
    });
  } finally {
    cryptoMod.scryptSync = originalScryptSync;
    process.stderr.write = originalStderrWrite;
    fs.rmSync(pwFile, { force: true });
    if (prevEnvPassword !== undefined) process.env.PI_BOT_PASSWORD = prevEnvPassword;
  }
});

test('verifyWebSocketUpgradeRequest：Bearer 鉴权共享限流、429 拒握手、反代 XFF 口径与纯 Cookie 豁免', async () => {
  const cryptoMod = (await import('node:crypto')).default;
  const realPassword = 'ws-rate-limit-password';
  const storedHash = hashPassword(realPassword);
  const secret = 'ws-rate-limit-secret-0123456789';
  const nowMs = 1_700_000_000_000;
  const sharedLimiter = createLoginRateLimiter(60_000, 3);
  const cookieToken = createSessionToken({ password: storedHash, secret, nowMs, maxAgeSec: 3600 });
  const verified = verifySessionToken(cookieToken, { password: storedHash, secret, nowMs });
  assert.ok(verified.sessionId && verified.expiresAtSec);
  defaultBrowserSessions().register(verified.sessionId, verified.expiresAtSec, Math.floor(nowMs / 1000));

  const wsOpts = {
    defaultHosts: ['localhost'],
    password: storedHash,
    secret,
    now: () => nowMs,
    rateLimiter: sharedLimiter,
    rateLimitWindowMs: 60_000,
    rateLimitMaxFailures: 3,
  };
  const makeReq = (remoteAddress: string, headers: Record<string, string> = {}) =>
    ({
      headers: { host: 'localhost:3210', origin: 'http://localhost:3210', ...headers },
      socket: { remoteAddress },
    }) as unknown as http.IncomingMessage;

  const wrongBearer = 'ws-wrong-secret-token';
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
    for (let i = 0; i < 3; i += 1) {
      const res = verifyWebSocketUpgradeRequest(
        makeReq('203.0.113.88', {
          authorization: `Bearer ${wrongBearer}-${i}`,
          // 非回环对端伪造 XFF 必须被忽略
          'x-forwarded-for': '127.0.0.1',
        }),
        wsOpts,
      );
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.status, 401);
    }
    assert.equal(scryptCalls, 3);
    assert.equal(
      warnings.some((line) => line.includes('Bearer 鉴权失败') && line.includes('203.0.113.88')),
      true,
    );
    assert.equal(
      warnings.some((line) => line.includes(wrongBearer)),
      false,
    );

    const blocked = verifyWebSocketUpgradeRequest(
      makeReq('203.0.113.88', { authorization: `Bearer ${realPassword}` }),
      wsOpts,
    );
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.status, 429);
      assert.equal(blocked.statusText, 'Too Many Requests');
      assert.equal(blocked.body.code, 'too_many_attempts');
    }
    assert.equal(scryptCalls, 3, 'WS 命中 429 后不得再执行 scryptSync');

    // 不带 Authorization 头的 WS 请求仍返回 401
    const anon = verifyWebSocketUpgradeRequest(makeReq('203.0.113.88'), wsOpts);
    assert.equal(anon.ok, false);
    if (!anon.ok) assert.equal(anon.status, 401);

    // 同一 IP 携带正确 Cookie（无 Bearer）仍放行
    assert.deepEqual(
      verifyWebSocketUpgradeRequest(
        makeReq('203.0.113.88', { cookie: `${AUTH_COOKIE_NAME}=${cookieToken}` }),
        wsOpts,
      ),
      { ok: true },
    );

    // 回环反代应按 x-forwarded-for 最右侧的非回环地址归桶（左侧由客户端自报，每次换一个也不能换桶），并与直连同 IP 共享限流
    const mini = new Hono();
    registerAuth(mini, {
      password: storedHash,
      secret,
      now: () => nowMs,
      rateLimiter: sharedLimiter,
      rateLimitWindowMs: 60_000,
      rateLimitMaxFailures: 3,
    });
    for (let i = 0; i < 3; i += 1) {
      const res = verifyWebSocketUpgradeRequest(
        makeReq('::ffff:127.0.0.1', {
          authorization: `Bearer ${wrongBearer}-p-${i}`,
          'x-forwarded-for': `10.0.0.${i}, 198.51.100.77`,
        }),
        wsOpts,
      );
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.status, 401);
    }
    const httpCrossBlocked = await mini.request(
      'http://localhost/api/auth/status',
      { headers: { authorization: `Bearer ${realPassword}` } },
      { incoming: { socket: { remoteAddress: '198.51.100.77' } } } as never,
    );
    assert.equal(httpCrossBlocked.status, 429);
    assert.equal(scryptCalls, 6, '跨 WS 与 HTTP 共享桶命中 429 后不得再执行 scryptSync');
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
