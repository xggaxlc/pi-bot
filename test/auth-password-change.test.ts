/**
 * 访问密码设置 / 修改（scrypt 哈希，D-auth-password）。
 *
 * 覆盖五层：
 * 1. 哈希本身：格式、随机盐、正确/错误密码、各种损坏串、旧明文仍可校验；
 * 2. 未启用 → 设置：文件变哈希（0600）、旧的无密码访问变 401、新密码可登录；
 * 3. 已启用（旧明文文件）→ 修改：原密码错 401 + 沿用登录限流、成功后旧 Cookie 401、文件不含明文；
 * 4. 环境变量来源：只读、改密码 409、不写文件；
 * 5. 文件边界（符号链接 / 目录）与新密码规则。
 *
 * 全部读写都在 `mkdtemp` 出来的隔离数据目录里（`PI_BOT_DATA` 在 import 之前改掉），绝不碰生产数据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-auth-password-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const auth = await import('../src/routes/auth.js');
const { AUTH_PASSWORD_ENV_VAR } = await import('../src/runtime/auth-service.js');
const { writeGuard } = await import('../src/routes/write-guard.js');
const {
  AUTH_COOKIE_NAME,
  AUTH_SCRYPT_PREFIX,
  authGuard,
  authPasswordFile,
  createSessionToken,
  hashPassword,
  isHashedCredential,
  parseCookieValue,
  readPasswordFile,
  registerAuth,
  resolvePasswordSource,
  validateNewPassword,
  verifyCredential,
  verifyHashedPassword,
  verifySessionToken,
  writePasswordCredential,
} = auth;

after(() => {
  delete process.env[AUTH_PASSWORD_ENV_VAR];
  fs.rmSync(data, { recursive: true, force: true });
});

const PASSWORD_FILE = authPasswordFile(data);

/** 每个用例一个干净起点：删掉密码文件、清掉环境变量。 */
function resetCredentials(): void {
  fs.rmSync(PASSWORD_FILE, { force: true, recursive: true });
  delete process.env[AUTH_PASSWORD_ENV_VAR];
}

/**
 * 迷你应用：与 `src/server.ts` 一致地挂 `writeGuard` + `authGuard` + `registerAuth`，
 * 但**不传 `password` override**，所以走真实的「环境变量 → auth.password 文件」解析链。
 */
function buildApp(options: { rateLimitMaxFailures?: number } = {}): Hono {
  const app = new Hono();
  app.use('*', writeGuard());
  app.use('*', authGuard());
  registerAuth(app, { rateLimitMaxFailures: options.rateLimitMaxFailures ?? 10 });
  app.get('/api/ping', (c) => c.json({ ok: true }));
  return app;
}

async function login(app: Hono, password: string): Promise<string> {
  const res = await app.request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  assert.equal(res.status, 200, `登录失败：${await res.clone().text()}`);
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie, '登录响应缺少 Set-Cookie');
  const token = parseCookieValue(setCookie.split(';')[0], AUTH_COOKIE_NAME);
  assert.ok(token);
  return token;
}

function postPassword(app: Hono, body: Record<string, unknown>, token?: string) {
  return app.request('http://localhost/api/auth/password', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { cookie: `${AUTH_COOKIE_NAME}=${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

function passwordFileText(): string {
  return fs.readFileSync(PASSWORD_FILE, 'utf8');
}

// ------------------------------------------------------------------ 1. 哈希本身

test('scrypt 哈希：格式、随机盐、正确/错误密码', () => {
  const hashed = hashPassword('correct-horse-1');
  assert.match(hashed, /^scrypt\$1\$32768\$8\$1\$[A-Za-z0-9_-]{10,}\$[A-Za-z0-9_-]{43}$/);
  assert.ok(isHashedCredential(hashed));
  assert.ok(!isHashedCredential('plain-password'));

  // 同一个密码两次哈希必须不同（随机盐），但两者都认。
  const again = hashPassword('correct-horse-1');
  assert.notEqual(again, hashed);
  assert.equal(verifyHashedPassword('correct-horse-1', again), true);

  assert.equal(verifyCredential('correct-horse-1', hashed), true);
  assert.equal(verifyCredential('Correct-horse-1', hashed), false);
  assert.equal(verifyCredential('correct-horse', hashed), false);
  assert.equal(verifyCredential('', hashed), false);

  // 旧明文：读写兼容，行为不变（verifyPassword 的老语义）。
  assert.equal(verifyCredential('legacy-plain', 'legacy-plain'), true);
  assert.equal(verifyCredential('legacy-plain ', 'legacy-plain'), false);

  // 哈希串里不能出现明文密码。
  assert.ok(!hashed.includes('correct-horse-1'));
});

test('scrypt 哈希：格式损坏一律拒绝而不是抛错', () => {
  const hashed = hashPassword('correct-horse-1');
  const parts = hashed.split('$');
  const broken = [
    'scrypt$',
    hashed.replace('$1$', '$2$'), // 未知版本
    hashed.replace('$32768$', '$0$'), // 参数非法
    hashed.replace('$32768$', '$99999999$'), // 参数过大（防 CPU 被吃光）
    parts.slice(0, 6).join('$'), // 字段缺失
    `${hashed}$extra`, // 字段多余
    parts.slice(0, 5).concat(['AAAA', parts[6]!]).join('$'), // 盐太短
    `${parts.slice(0, 6).join('$')}$AAAA`, // 摘要太短
    parts.slice(0, 5).concat([`${parts[5]!}*`, parts[6]!]).join('$'), // base64url 往返不一致
  ];
  for (const candidate of broken) {
    assert.equal(verifyHashedPassword('correct-horse-1', candidate), false, candidate);
    assert.equal(verifyCredential('correct-horse-1', candidate), false, candidate);
  }
});

// ------------------------------------------------------------------ 2. 未启用 → 设置

test('未启用时设置密码：写入哈希 0600、旧的无密码访问变 401、新密码可登录', async () => {
  resetCredentials();
  assert.equal(resolvePasswordSource().source, 'none');

  const app = buildApp();
  assert.equal((await app.request('http://localhost/api/ping')).status, 200);

  // 未启用时 password-status 可匿名读，且明说「可以设置、不能修改」
  const statusRes = await app.request('http://localhost/api/auth/password-status');
  assert.equal(statusRes.status, 200);
  assert.deepEqual(await statusRes.json(), {
    enabled: false,
    source: 'none',
    hashed: false,
    canSet: true,
    canChange: false,
  });

  const setRes = await postPassword(app, { newPassword: 'brand-new-password' });
  assert.equal(setRes.status, 200, await setRes.clone().text());
  assert.deepEqual(await setRes.json(), { ok: true, relogin: true });
  assert.match(setRes.headers.get('set-cookie') ?? '', /Max-Age=0/, '成功后只清 Cookie，不签新 Cookie');

  // 文件：一行 scrypt 哈希、0600、目录 0700、不含明文、不留下临时文件
  const text = passwordFileText();
  assert.ok(text.startsWith(AUTH_SCRYPT_PREFIX), text);
  assert.equal(text.trim().split(/\r?\n/).length, 1);
  assert.ok(!text.includes('brand-new-password'));
  assert.equal(fs.statSync(PASSWORD_FILE).mode & 0o777, 0o600);
  assert.equal(fs.statSync(data).mode & 0o777, 0o700);
  assert.deepEqual(
    fs.readdirSync(data).filter((name) => name.startsWith('.auth.password.')),
    [],
    '不应残留临时文件',
  );

  // 旧状态（无密码直接访问）立刻变成 401
  assert.equal((await app.request('http://localhost/api/ping')).status, 401);

  // 新密码可登录
  const token = await login(app, 'brand-new-password');
  const ping = await app.request('http://localhost/api/ping', {
    headers: { cookie: `${AUTH_COOKIE_NAME}=${token}` },
  });
  assert.equal(ping.status, 200);

  // 差一个字符就登不进
  const wrongLogin = await app.request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'brand-new-passwor' }),
  });
  assert.equal(wrongLogin.status, 401);

  // 现在来源是文件、已哈希、可修改
  const status2 = await app.request('http://localhost/api/auth/password-status', {
    headers: { cookie: `${AUTH_COOKIE_NAME}=${token}` },
  });
  assert.deepEqual(await status2.json(), {
    enabled: true,
    source: 'file',
    hashed: true,
    canSet: false,
    canChange: true,
  });
});

test('已启用时 password-status 必须带登录态，且响应里不出现哈希或盐', async () => {
  resetCredentials();
  writePasswordCredential(hashPassword('status-guard-pw'));
  const app = buildApp();

  const anonymous = await app.request('http://localhost/api/auth/password-status');
  assert.equal(anonymous.status, 401);
  assert.equal(((await anonymous.json()) as { code: string }).code, 'unauthorized');

  const token = await login(app, 'status-guard-pw');
  const authed = await app.request('http://localhost/api/auth/password-status', {
    headers: { cookie: `${AUTH_COOKIE_NAME}=${token}` },
  });
  const raw = await authed.text();
  assert.equal(authed.status, 200);
  const salt = passwordFileText().trim().split('$')[5]!;
  assert.ok(!raw.includes('scrypt$'), raw);
  assert.ok(!raw.includes(salt), raw);
  assert.equal((JSON.parse(raw) as { hashed: boolean }).hashed, true);
});

// ------------------------------------------------------------------ 3. 文件来源 → 修改

test('修改密码：原密码错 401，成功后旧 Cookie 全部失效且明文被哈希取代', async () => {
  resetCredentials();
  // 旧版明文文件（老用户的处境）
  fs.writeFileSync(PASSWORD_FILE, 'legacy-plain-password\n', { encoding: 'utf8', mode: 0o600 });
  assert.equal(resolvePasswordSource().source, 'file');
  assert.equal(resolvePasswordSource().hashed, false);

  const app = buildApp();
  const oldToken = await login(app, 'legacy-plain-password');

  // 旧明文状态要告诉前端「改完自动升级」
  const legacyStatus = await app.request('http://localhost/api/auth/password-status', {
    headers: { cookie: `${AUTH_COOKIE_NAME}=${oldToken}` },
  });
  assert.deepEqual(await legacyStatus.json(), {
    enabled: true,
    source: 'file',
    hashed: false,
    canSet: false,
    canChange: true,
  });

  // 原密码错 → 401 invalid_password，文件不动
  const wrongCurrent = await postPassword(app, {
    currentPassword: 'not-the-old-one',
    newPassword: 'rotated-password-9',
  }, oldToken);
  assert.equal(wrongCurrent.status, 401);
  assert.equal(((await wrongCurrent.json()) as { code: string }).code, 'invalid_password');
  assert.equal(passwordFileText().trim(), 'legacy-plain-password');

  // 新密码与当前密码相同 → 400
  const samePassword = await postPassword(app, {
    currentPassword: 'legacy-plain-password',
    newPassword: 'legacy-plain-password',
  }, oldToken);
  assert.equal(samePassword.status, 400);
  assert.equal(((await samePassword.json()) as { code: string }).code, 'password_unchanged');

  // 改成功
  const changed = await postPassword(app, {
    currentPassword: 'legacy-plain-password',
    newPassword: 'rotated-password-9',
  }, oldToken);
  assert.equal(changed.status, 200, await changed.clone().text());
  assert.deepEqual(await changed.json(), { ok: true, relogin: true });

  const text = passwordFileText().trim();
  assert.ok(text.startsWith(AUTH_SCRYPT_PREFIX), text);
  assert.ok(!text.includes('legacy-plain-password'));
  assert.ok(!text.includes('rotated-password-9'));
  assert.equal(fs.statSync(PASSWORD_FILE).mode & 0o777, 0o600);

  // 旧 Cookie（改密码前签发）必须立刻 401
  const stale = await app.request('http://localhost/api/ping', {
    headers: { cookie: `${AUTH_COOKIE_NAME}=${oldToken}` },
  });
  assert.equal(stale.status, 401, '改密码后旧 Cookie 必须失效');
  assert.match(stale.headers.get('set-cookie') ?? '', /Max-Age=0/);

  // 旧密码登不进，新密码可以
  const oldLogin = await app.request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'legacy-plain-password' }),
  });
  assert.equal(oldLogin.status, 401);
  const newToken = await login(app, 'rotated-password-9');
  const ping = await app.request('http://localhost/api/ping', {
    headers: { cookie: `${AUTH_COOKIE_NAME}=${newToken}` },
  });
  assert.equal(ping.status, 200);
});

test('改密码沿用登录限流：连续错误后即使原密码正确也返回 429，且密码未被改', async () => {
  resetCredentials();
  writePasswordCredential(hashPassword('limit-me-password'));
  const app = buildApp({ rateLimitMaxFailures: 3 });
  const token = await login(app, 'limit-me-password');

  for (let i = 0; i < 3; i++) {
    const res = await postPassword(app, { currentPassword: `wrong-${i}`, newPassword: 'another-password' }, token);
    assert.equal(res.status, 401);
  }
  const blocked = await postPassword(app, {
    currentPassword: 'limit-me-password',
    newPassword: 'another-password',
  }, token);
  assert.equal(blocked.status, 429);
  assert.equal(((await blocked.json()) as { code: string }).code, 'too_many_attempts');
  assert.ok(verifyCredential('limit-me-password', resolvePasswordSource().credential));
  const ping = await app.request('http://localhost/api/ping', {
    headers: { cookie: `${AUTH_COOKIE_NAME}=${token}` },
  });
  assert.equal(ping.status, 200, '限流只挡改密码，不影响已登录会话');
});

test('修改密码未带登录态：401，且不会写文件', async () => {
  resetCredentials();
  writePasswordCredential(hashPassword('need-session-password'));
  const app = buildApp();
  const before = passwordFileText();
  const res = await postPassword(app, {
    currentPassword: 'need-session-password',
    newPassword: 'another-password',
  });
  assert.equal(res.status, 401);
  assert.equal(passwordFileText(), before);
});

// ------------------------------------------------------------------ 4. 环境变量来源

test('环境变量来源：只读，改密码 409 password_managed_by_env，文件未被创建', async () => {
  resetCredentials();
  process.env[AUTH_PASSWORD_ENV_VAR] = 'env-managed-password';
  try {
    const app = buildApp();
    const token = await login(app, 'env-managed-password');

    const statusRes = await app.request('http://localhost/api/auth/password-status', {
      headers: { cookie: `${AUTH_COOKIE_NAME}=${token}` },
    });
    assert.deepEqual(await statusRes.json(), {
      enabled: true,
      source: 'env',
      hashed: false,
      canSet: false,
      canChange: false,
    });

    const res = await postPassword(app, {
      currentPassword: 'env-managed-password',
      newPassword: 'try-to-write-file',
    }, token);
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { code: string }).code, 'password_managed_by_env');
    assert.equal(fs.existsSync(PASSWORD_FILE), false, '环境变量来源不得写密码文件');
    assert.equal(readPasswordFile(), undefined);
  } finally {
    delete process.env[AUTH_PASSWORD_ENV_VAR];
  }
});

// ------------------------------------------------------------------ 5. 新密码规则

test('新密码规则：太短 / 太长 / 含换行 / 首尾空白 / 缺失都被拒', async () => {
  resetCredentials();
  assert.equal(validateNewPassword('short').ok, false);
  assert.equal(validateNewPassword('x'.repeat(201)).ok, false);
  assert.equal(validateNewPassword('long-enough\nwith-newline').ok, false);
  assert.equal(validateNewPassword('long-enough\0with-nul').ok, false);
  assert.equal(validateNewPassword(' padded-password ').ok, false);
  assert.equal(validateNewPassword('').ok, false);
  assert.equal(validateNewPassword(undefined).ok, false);
  assert.equal(validateNewPassword('八个字的中文密码').ok, true);
  assert.equal(validateNewPassword('x'.repeat(200)).ok, true);

  const app = buildApp();
  for (const [newPassword, code] of [
    ['short', 'password_too_short'],
    ['long-enough\nwith-newline', 'password_invalid_chars'],
    ['x'.repeat(201), 'password_too_long'],
    ['', 'password_required'],
  ] as const) {
    const res = await postPassword(app, { newPassword });
    assert.equal(res.status, 400, `${code} 应返回 400`);
    assert.equal(((await res.json()) as { code: string }).code, code);
  }
  assert.equal(fs.existsSync(PASSWORD_FILE), false, '校验失败不应写出密码文件');
});

// ------------------------------------------------------------------ 6. 文件边界

test('密码文件是符号链接或目录时拒绝写入，读取也按未配置处理', async () => {
  resetCredentials();
  const outside = path.join(data, 'outside-target');
  fs.writeFileSync(outside, 'do-not-touch\n', 'utf8');
  fs.symlinkSync(outside, PASSWORD_FILE);
  try {
    assert.equal(readPasswordFile(), undefined);
    assert.equal(resolvePasswordSource().source, 'none');

    const app = buildApp();
    const res = await postPassword(app, { newPassword: 'linked-file-password' });
    assert.equal(res.status, 500);
    assert.equal(((await res.json()) as { code: string }).code, 'password_write_failed');
    assert.equal(fs.readFileSync(outside, 'utf8'), 'do-not-touch\n', '符号链接目标不得被写入');
  } finally {
    fs.rmSync(PASSWORD_FILE, { force: true });
    fs.rmSync(outside, { force: true });
  }

  // 目录占位同样拒绝
  fs.mkdirSync(PASSWORD_FILE);
  try {
    const app = buildApp();
    const res = await postPassword(app, { newPassword: 'directory-password' });
    assert.equal(res.status, 500);
    assert.equal(((await res.json()) as { code: string }).code, 'password_write_failed');
  } finally {
    fs.rmSync(PASSWORD_FILE, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 7. Cookie 签名跟着凭据走

test('Cookie 签名材料是「当前凭据字符串」：换凭据即失效', () => {
  const secret = 'instance-secret-for-signing';
  const plainToken = createSessionToken({ password: 'plain-credential', secret, nowMs: 1_000_000, maxAgeSec: 3600 });
  const hashedCredential = hashPassword('hashed-credential');
  const hashedToken = createSessionToken({ password: hashedCredential, secret, nowMs: 1_000_000, maxAgeSec: 3600 });

  assert.equal(verifySessionToken(plainToken, { password: 'plain-credential', secret, nowMs: 1_100_000 }).valid, true);
  assert.equal(verifySessionToken(hashedToken, { password: hashedCredential, secret, nowMs: 1_100_000 }).valid, true);
  // 凭据一变（明文 → 哈希，或换了密码）旧 Cookie 立刻失效
  assert.equal(verifySessionToken(plainToken, { password: hashedCredential, secret, nowMs: 1_100_000 }).valid, false);
  assert.equal(verifySessionToken(hashedToken, { password: hashPassword('other'), secret, nowMs: 1_100_000 }).valid, false);
});
