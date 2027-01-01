/**
 * 访问密码设置 / 修改（scrypt 哈希，D269）。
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
const { AUTH_PASSWORD_ENV_VAR, isAcceptedScryptParams } = await import('../src/runtime/auth-service.js');
const { writeGuard } = await import('../src/routes/write-guard.js');
const { defaultBrowserSessions } = await import('../src/runtime/browser-ext/sessions.js');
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
 * 迷你应用：与 `src/server.ts` 一致地挂 `writeGuard` + `authGuard` + `registerAuth` + `onError`，
 * 但**不传 `password` override**，所以走真实的「环境变量 → auth.password 文件」解析链。
 *
 * `remoteAddress` 用来伪造 socket 对端地址：`getConnInfo()` 读的就是 `c.env.incoming.socket.remoteAddress`，
 * 这样能在 `app.request`（没有真 socket）下验证「非回环对端不采信 x-forwarded-for」。
 */
function buildApp(
  options: { rateLimitMaxFailures?: number; remoteAddress?: string; sessions?: unknown } = {},
): Hono {
  const app = new Hono();
  app.onError((err, c) => {
    const status = (err as { status?: number }).status;
    const code = (err as { code?: string }).code;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return c.json({ error: err.message, code: code ?? (status === 400 ? 'bad_request' : 'http_error') }, status as 400);
    }
    throw err;
  });
  if (options.remoteAddress) {
    const address = options.remoteAddress;
    app.use('*', async (c, next) => {
      (c as { env: unknown }).env = { incoming: { socket: { remoteAddress: address } } };
      await next();
    });
  }
  app.use('*', writeGuard());
  app.use('*', authGuard());
  registerAuth(app, {
    rateLimitMaxFailures: options.rateLimitMaxFailures ?? 10,
    ...(options.sessions ? { sessions: options.sessions as never } : {}),
  });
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
  // 保留前缀：以 scrypt$ 开头的值会被当成凭据哈希，写成密码等于下次一定登不进
  const reserved = validateNewPassword('scrypt$a-hash-looking-password');
  assert.equal(reserved.ok, false);
  assert.equal(reserved.ok === false ? reserved.code : '', 'password_reserved_prefix');

  const app = buildApp();
  for (const [newPassword, code] of [
    ['short', 'password_too_short'],
    ['long-enough\nwith-newline', 'password_invalid_chars'],
    ['x'.repeat(201), 'password_too_long'],
    ['', 'password_required'],
    ['scrypt$a-hash-looking-password', 'password_reserved_prefix'],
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

// ------------------------------------------------------------------ 8. 恶意 scrypt 参数（review 阻塞项 1）

/** 构造一个「参数看着都合法、合起来能烧穿 CPU」的哈希串。 */
function hostileHash(N: number, r: number, p: number): string {
  const salt = Buffer.alloc(16, 7).toString('base64url');
  const digest = Buffer.alloc(32, 9).toString('base64url');
  return `scrypt$1$${N}$${r}$${p}$${salt}$${digest}`;
}

test('哈希串里的恶意 scrypt 参数不会被照着算：未知组合立即 false', () => {
  // 已知组合才接受（我们只写 32768:8:1）；其它一律不算
  assert.equal(isAcceptedScryptParams(32768, 8, 1), true);
  assert.equal(isAcceptedScryptParams(2 ** 20, 32, 16), false);
  assert.equal(isAcceptedScryptParams(2 ** 20, 8, 1), false);
  assert.equal(isAcceptedScryptParams(16384, 8, 1), false);
  assert.equal(isAcceptedScryptParams(32768, 8, 2), false);

  // 两种「参数各自都合法、合起来能烧穿 CPU」的组合：都必须在毫秒级返回 false。
  //  (2^20, 32, 16) → 约 113 秒 / ~4.3 GB；(2^20, 8, 1) → 约 3 秒 / 1 GB（退回「各自有界」的实现就会照算）。
  for (const evil of [hostileHash(2 ** 20, 32, 16), hostileHash(2 ** 20, 8, 1)]) {
    const start = process.hrtime.bigint();
    assert.equal(verifyHashedPassword('anything-at-all', evil), false);
    assert.equal(verifyCredential('anything-at-all', evil), false);
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(elapsedMs < 100, `恶意参数必须立即返回，实际 ${elapsedMs.toFixed(1)}ms`);
  }
});

test('恶意参数哈希写在文件里：登录在限流窗口内快速 401，不会把 CPU 交给文件作者', async () => {
  resetCredentials();
  fs.writeFileSync(PASSWORD_FILE, `${hostileHash(2 ** 20, 32, 16)}\n`, { encoding: 'utf8', mode: 0o600 });
  const app = buildApp({ rateLimitMaxFailures: 100 });
  const started = process.hrtime.bigint();
  const res = await app.request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'try-me' }),
  });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(res.status, 401);
  assert.ok(elapsedMs < 500, `一次登录不该超过 500ms，实际 ${elapsedMs.toFixed(1)}ms`);
});

// ------------------------------------------------------------------ 9. Bearer 语义（review 测试缺口）

test('文件里是哈希时：Bearer <明文> 通过，Bearer <哈希串> 被拒', async () => {
  resetCredentials();
  const hashed = hashPassword('bearer-plaintext-password');
  writePasswordCredential(hashed);
  const app = buildApp();

  const ok = await app.request('http://localhost/api/ping', {
    headers: { authorization: 'Bearer bearer-plaintext-password' },
  });
  assert.equal(ok.status, 200);

  const hashAsToken = await app.request('http://localhost/api/ping', {
    headers: { authorization: `Bearer ${hashed}` },
  });
  assert.equal(hashAsToken.status, 401, '哈希串本身不是密码');

  const wrong = await app.request('http://localhost/api/ping', {
    headers: { authorization: 'Bearer bearer-plaintext-passwor' },
  });
  assert.equal(wrong.status, 401);
});

// ------------------------------------------------------------------ 10. 环境变量与密码文件同存

test('环境变量与密码文件同时存在时 env 优先；改密码 409 且文件一个字节都不动', async () => {
  resetCredentials();
  writePasswordCredential('file-but-shadowed-password');
  const before = fs.readFileSync(PASSWORD_FILE);
  process.env[AUTH_PASSWORD_ENV_VAR] = 'env-wins-password';
  try {
    const app = buildApp();

    // 文件里的密码被环境变量压住，登不进
    const fileLogin = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'file-but-shadowed-password' }),
    });
    assert.equal(fileLogin.status, 401);

    const token = await login(app, 'env-wins-password');
    const statusRes = await app.request('http://localhost/api/auth/password-status', {
      headers: { cookie: `${AUTH_COOKIE_NAME}=${token}` },
    });
    const status = (await statusRes.json()) as { source: string; canChange: boolean };
    assert.equal(status.source, 'env');
    assert.equal(status.canChange, false);

    const res = await postPassword(app, {
      currentPassword: 'env-wins-password',
      newPassword: 'try-to-shadow-env-password',
    }, token);
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { code: string }).code, 'password_managed_by_env');
    assert.deepEqual(fs.readFileSync(PASSWORD_FILE), before, '被 env 压住的文件不得被改写');
  } finally {
    delete process.env[AUTH_PASSWORD_ENV_VAR];
  }
});

// ------------------------------------------------------------------ 11. 请求体类型负路径

test('请求体类型不对一律 400，且不写出密码文件', async () => {
  resetCredentials();
  const app = buildApp();
  const bodies: unknown[] = [
    { newPassword: 123 },
    { newPassword: ['a'] },
    { newPassword: {} },
    null,
    [],
  ];
  for (const body of bodies) {
    const res = await app.request('http://localhost/api/auth/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, `body=${JSON.stringify(body)} 应 400，实际 ${res.status}`);
  }

  // 非法 JSON 也走 400，不是 500
  const malformed = await app.request('http://localhost/api/auth/password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not-json',
  });
  assert.equal(malformed.status, 400);
  assert.equal(fs.existsSync(PASSWORD_FILE), false);
});

// ------------------------------------------------------------------ 12. 限流键不采信可伪造的 XFF

test('登录限流的桶键不采信可伪造的 x-forwarded-for（拿不到 socket 时共用一个桶）', async () => {
  resetCredentials();
  writePasswordCredential(hashPassword('xff-real-password'));
  const app = buildApp({ rateLimitMaxFailures: 3 });

  for (let i = 0; i < 3; i++) {
    const res = await app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `203.0.113.${i}` },
      body: JSON.stringify({ password: `guess-number-${i}` }),
    });
    assert.equal(res.status, 401, '错误密码应 401（还没到限流）');
  }

  const blocked = await app.request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.77' },
    body: JSON.stringify({ password: 'xff-real-password' }),
  });
  assert.equal(blocked.status, 429, '换一个伪造 XFF 不能换一个新桶');
});

test('对端不是回环地址时忽略 x-forwarded-for；只有回环（本机反代）才按它分桶', async () => {
  resetCredentials();
  writePasswordCredential(hashPassword('xff-boundary-password'));

  // 1) 远端直连：XFF 怎么换都是同一个桶 → 正确密码也 429
  const remote = buildApp({ rateLimitMaxFailures: 2, remoteAddress: '203.0.113.9' });
  for (let i = 0; i < 2; i++) {
    const res = await remote.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.0.${i}` },
      body: JSON.stringify({ password: `wrong-remote-${i}` }),
    });
    assert.equal(res.status, 401);
  }
  const remoteBlocked = await remote.request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.99' },
    body: JSON.stringify({ password: 'xff-boundary-password' }),
  });
  assert.equal(remoteBlocked.status, 429, '非回环对端不得采信 XFF');

  // 2) 本机反代（对端回环）：XFF 第一段就是真实客户端，分桶按它来
  const loopback = buildApp({ rateLimitMaxFailures: 2, remoteAddress: '::ffff:127.0.0.1' });
  for (let i = 0; i < 3; i++) {
    const res = await loopback.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.1.0.${i}` },
      body: JSON.stringify({ password: `wrong-loopback-${i}` }),
    });
    assert.equal(res.status, 401, '每个 XFF 一个桶，还没到限流');
  }
  // 同一个 XFF 连续失败才会被限流
  for (let i = 0; i < 2; i++) {
    const res = await loopback.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.9' },
      body: JSON.stringify({ password: `wrong-same-xff-${i}` }),
    });
    assert.equal(res.status, 401);
  }
  const loopbackBlocked = await loopback.request('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.9' },
    body: JSON.stringify({ password: 'xff-boundary-password' }),
  });
  assert.equal(loopbackBlocked.status, 429);
});

// ------------------------------------------------------------------ 13. 落盘后收尾失败不翻成 500

test('rename 后的 chmod 失败不影响结果：改密仍然 200，文件内容正确', async (t) => {
  resetCredentials();
  t.mock.method(fs, 'chmodSync', () => {
    throw Object.assign(new Error('EPERM: mocked chmod'), { code: 'EPERM' });
  });
  const app = buildApp();
  const res = await postPassword(app, { newPassword: 'chmod-fails-password' });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), { ok: true, relogin: true });
  assert.ok(verifyCredential('chmod-fails-password', passwordFileText().trim()));
});

test('会话注册表清理失败不会把已经成功的改密变成 500', async () => {
  resetCredentials();
  writePasswordCredential(hashPassword('registry-down-password'));
  // 只让 `revokeAll` 失效，其余（登录注册 / Cookie 校验）照旧走真注册表。
  const flakySessions = Object.create(defaultBrowserSessions()) as {
    revokeAll(): void;
  };
  flakySessions.revokeAll = () => {
    throw new Error('registry unavailable');
  };
  const app = buildApp({ sessions: flakySessions });
  const token = await login(app, 'registry-down-password');
  const res = await postPassword(app, {
    currentPassword: 'registry-down-password',
    newPassword: 'changed-after-registry-fail',
  }, token);
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), { ok: true, relogin: true });
  assert.ok(passwordFileText().startsWith(AUTH_SCRYPT_PREFIX));
});

// ------------------------------------------------------------------ 14. 状态接口不可缓存

test('password-status 带 Cache-Control: no-store（未启用与已启用都一样）', async () => {
  resetCredentials();
  const app = buildApp();
  const noneRes = await app.request('http://localhost/api/auth/password-status');
  assert.equal(noneRes.status, 200);
  assert.equal(noneRes.headers.get('cache-control'), 'no-store');

  writePasswordCredential(hashPassword('no-store-password'));
  const token = await login(app, 'no-store-password');
  const enabledRes = await app.request('http://localhost/api/auth/password-status', {
    headers: { cookie: `${AUTH_COOKIE_NAME}=${token}` },
  });
  assert.equal(enabledRes.status, 200);
  assert.equal(enabledRes.headers.get('cache-control'), 'no-store');
});
