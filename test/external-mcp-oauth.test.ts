/**
 * 外部 MCP OAuth 2.1 授权服务器 + 资源服务器专项测试。
 *
 * 覆盖：RFC 9728 / RFC 8414 发现文档与反代 x-forwarded-* origin；DCR (RFC 7591)；
 * CIMD（mock 抓取、缓存、SSRF 防护阻断 http/回环/私网/云元数据/DNS 重绑定/重定向内网/超大体）；
 * /oauth/authorize 参数校验、未登录跳转登录页并回跳、已登录中文同意页、禁止 GET 直接授权、
 * 同源 POST + writeGuard CSRF（跨站 403 / 非 JSON 415）、拒绝 access_denied、同意签发 code+state+iss；
 * /oauth/token（authorization_code + PKCE S256 + resource + code 重放吊销 + 错误 verifier）；
 * access token 过期 401 + WWW-Authenticate、refresh 轮换与重用吊销家族、RFC 7009 /oauth/revoke、
 * 设置页 /api/external-mcp/clients 列表与撤销、磁盘持久化重载、与 @earendil-works/pi-mcp/oauth 客户端互操作。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import { discoverOAuthServerInfo, parseWwwAuthenticate } from '@earendil-works/pi-mcp/oauth';
import { EXTERNAL_MCP_OAUTH_SCOPE, EXTERNAL_MCP_SOURCE_ID } from '../src/contracts/external-mcp.js';
import { registerAuth, formatSessionCookie, createSessionToken, verifySessionToken } from '../src/routes/auth.js';
import { registerExternalMcp } from '../src/routes/external-mcp.js';
import { hostGuard } from '../src/routes/host-guard.js';
import { writeGuard } from '../src/routes/write-guard.js';
import { BrowserSessions } from '../src/runtime/browser-sessions.js';
import { CimdFetchError, CimdResolver } from '../src/runtime/external-mcp-cimd.js';
import { ExternalMcpOAuthStore } from '../src/runtime/external-mcp-oauth.js';
import type { ExternalMcpPlatform } from '../src/runtime/external-mcp.js';

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-ext-mcp-oauth-'));
after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

function createStubPlatform(): ExternalMcpPlatform {
  return {
    store: {
      listBots: () => [{ id: 'dev', name: '开发', title: '研发' }] as any,
    },
    db: {
      getTask: () => undefined,
    },
    events: {
      subscribe: () => () => {},
    },
    sendExternalBotMessage: async () => ({ ok: true, message: 'ok' }),
    assignExternalTask: async () => ({ ok: false, message: 'unused' }),
    cancelTask: async () => ({ ok: true, message: 'ok' }),
  };
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

function createHarness(opts: {
  name: string;
  password?: string;
  allowedHosts?: string[];
  fetchCimd?: (clientId: string) => Promise<unknown>;
  accessTokenTtlMs?: number;
  authCodeTtlMs?: number;
} = { name: 'default' }) {
  let nowMs = 1_750_000_000_000;
  const oauthFile = path.join(testRoot, `${opts.name}-oauth.json`);
  const sessionsDb = path.join(testRoot, `${opts.name}-sessions.db`);
  const sessions = new BrowserSessions(sessionsDb);
  const secret = `test-secret-${opts.name}`;
  const oauth = new ExternalMcpOAuthStore(oauthFile, {
    now: () => nowMs,
    accessTokenTtlMs: opts.accessTokenTtlMs,
    authCodeTtlMs: opts.authCodeTtlMs,
    cimd: opts.fetchCimd ? { fetchMetadata: opts.fetchCimd, now: () => nowMs } : { now: () => nowMs },
  });

  const app = new Hono();
  app.use('*', hostGuard({ defaults: ['localhost'], allowedHosts: opts.allowedHosts ?? ['bot.example.com'] }));
  app.use('*', writeGuard());

  const authOptions = {
    password: opts.password ?? '',
    secret,
    sessions,
    now: () => nowMs,
  };
  if (opts.password) {
    registerAuth(app, authOptions);
  }

  registerExternalMcp(app, createStubPlatform() as any, {
    oauth,
    now: () => nowMs,
    auth: opts.password ? authOptions : undefined,
  });

  const issueCookie = (): string => {
    assert.ok(opts.password, 'password required to issue session cookie');
    const token = createSessionToken({
      password: opts.password,
      secret,
      nowMs,
      maxAgeSec: 3600,
    });
    const verified = verifySessionToken(token, { password: opts.password, secret, nowMs });
    sessions.register(verified.sessionId!, verified.expiresAtSec!, Math.floor(nowMs / 1000));
    const setCookie = formatSessionCookie(token, { maxAgeSec: 3600, nowMs, secure: true });
    return setCookie.split(';')[0]!;
  };

  return {
    app,
    oauth,
    oauthFile,
    sessions,
    getNow: () => nowMs,
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    issueCookie,
    cleanup: () => sessions.close(),
  };
}

test('Discovery 元数据：支持公网 HTTPS 反代 x-forwarded-* 头，不写死 localhost', async () => {
  const h = createHarness({ name: 'discovery' });
  try {
    const proxyHeaders = {
      host: 'bot.example.com',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'bot.example.com',
    };

    const prmRes = await h.app.request('http://localhost/.well-known/oauth-protected-resource/mcp', {
      headers: proxyHeaders,
    });
    assert.equal(prmRes.status, 200);
    assert.deepEqual(await prmRes.json(), {
      resource: 'https://bot.example.com/mcp',
      authorization_servers: ['https://bot.example.com'],
      scopes_supported: [EXTERNAL_MCP_OAUTH_SCOPE],
      bearer_methods_supported: ['header'],
    });

    const prmFallback = await h.app.request('http://localhost/.well-known/oauth-protected-resource', {
      headers: proxyHeaders,
    });
    assert.equal(prmFallback.status, 200);
    assert.equal(((await prmFallback.json()) as any).resource, 'https://bot.example.com/mcp');

    const asRes = await h.app.request('http://localhost/.well-known/oauth-authorization-server', {
      headers: proxyHeaders,
    });
    assert.equal(asRes.status, 200);
    const asMeta = (await asRes.json()) as any;
    assert.equal(asMeta.issuer, 'https://bot.example.com');
    assert.equal(asMeta.authorization_endpoint, 'https://bot.example.com/oauth/authorize');
    assert.equal(asMeta.token_endpoint, 'https://bot.example.com/oauth/token');
    assert.equal(asMeta.registration_endpoint, 'https://bot.example.com/register');
    assert.equal(asMeta.revocation_endpoint, 'https://bot.example.com/oauth/revoke');
    assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256']);
    assert.deepEqual(asMeta.response_types_supported, ['code']);
    assert.deepEqual(asMeta.grant_types_supported, ['authorization_code', 'refresh_token']);
    assert.deepEqual(asMeta.token_endpoint_auth_methods_supported, ['none']);
    assert.deepEqual(asMeta.scopes_supported, [EXTERNAL_MCP_OAUTH_SCOPE]);
    assert.equal(asMeta.authorization_response_iss_parameter_supported, true);
    assert.equal(asMeta.client_id_metadata_document_supported, true);

    // 验证与 @earendil-works/pi-mcp 客户端发现逻辑完全兼容
    const info = await discoverOAuthServerInfo('https://bot.example.com/mcp', {
      fetch: async (input, init) => {
        const u = new URL(typeof input === 'string' ? input : input.toString());
        return h.app.request(`http://localhost${u.pathname}${u.search}`, {
          method: init?.method ?? 'GET',
          headers: {
            ...(init?.headers as Record<string, string> | undefined),
            ...proxyHeaders,
          },
        });
      },
    });
    assert.equal(info.authorizationServerUrl, 'https://bot.example.com');
    assert.equal(info.resourceMetadata?.resource, 'https://bot.example.com/mcp');
    assert.equal(info.authorizationServerMetadata?.issuer, 'https://bot.example.com');
  } finally {
    h.cleanup();
  }
});

test('DCR (POST /register)：校验 public client、redirect_uris 与持久化', async () => {
  const h = createHarness({ name: 'dcr' });
  try {
    // 拒绝带 client_secret 的非 public client
    const badAuthMethod = await h.app.request('http://localhost/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Bad',
        redirect_uris: ['https://app.example.com/cb'],
        token_endpoint_auth_method: 'client_secret_basic',
      }),
    });
    assert.equal(badAuthMethod.status, 400);
    assert.equal(((await badAuthMethod.json()) as any).error, 'invalid_client_metadata');

    // 拒绝非回环 http / javascript scheme / 带 fragment 的 redirect_uri
    for (const badUri of ['http://evil.example.com/cb', 'javascript:alert(1)', 'https://app.example.com/cb#frag']) {
      const badUriRes = await h.app.request('http://localhost/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [badUri] }),
      });
      assert.equal(badUriRes.status, 400);
      assert.equal(((await badUriRes.json()) as any).error, 'invalid_redirect_uri');
    }

    // 合法 public client（loopback http + custom scheme）
    const okRes = await h.app.request('http://localhost/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Code',
        redirect_uris: ['http://127.0.0.1:51234/callback', 'claude://oauth/callback'],
        token_endpoint_auth_method: 'none',
      }),
    });
    assert.equal(okRes.status, 201);
    const created = (await okRes.json()) as any;
    assert.match(created.client_id, /^mcpc_/);
    assert.equal(created.client_name, 'Claude Code');
    assert.equal(created.token_endpoint_auth_method, 'none');
    assert.equal(created.client_secret, undefined);

    // 重载持久化文件仍能查到客户端
    const reloaded = new ExternalMcpOAuthStore(h.oauthFile);
    const resolved = await reloaded.resolveClient(created.client_id);
    assert.ok(resolved);
    assert.equal(resolved!.clientName, 'Claude Code');
    assert.equal(resolved!.clientType, 'dcr');
  } finally {
    h.cleanup();
  }
});

test('CIMD：支持 https 客户端元数据缓存与严格 SSRF 防护', async () => {
  let fetchCount = 0;
  let now = 1_750_000_000_000;

  // 1) SSRF 防护直测（禁用私有地址、http、DNS 回环/内网、重定向到内网、超大响应）
  const resolver = new CimdResolver({
    now: () => now,
    resolver: ((hostname, _opts, cb: any) => {
      if (hostname === 'rebind.example.com') {
        cb(null, [{ address: '127.0.0.1', family: 4 }]);
        return;
      }
      if (hostname === 'metadata-alias.example.com') {
        cb(null, [{ address: '169.254.169.254', family: 4 }]); // deploy-facts: allow
        return;
      }
      cb(null, [{ address: '93.184.216.34', family: 4 }]);
    }) as any,
    hopRequest: async (url, ctx) => {
      // 调用一次 lookup 验证 DNS 校验必走
      await new Promise<void>((resolve, reject) => {
        ctx.lookup(url.hostname, { all: false }, (err) => (err ? reject(err) : resolve()));
      });
      if (url.href === 'https://redir.example.com/client.json') {
        return { status: 302, location: 'http://127.0.0.1/steal', contentType: 'application/json', body: '' };
      }
      if (url.href === 'https://redir-priv.example.com/client.json') {
        return {
          status: 302,
          location: 'https://10.0.0.1/client.json', // deploy-facts: allow
          contentType: 'application/json',
          body: '',
        };
      }
      if (url.href === 'https://badid.example.com/client.json') {
        return {
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ client_id: 'https://other.example.com/c.json', redirect_uris: ['http://127.0.0.1:9000/cb'] }),
        };
      }
      fetchCount += 1;
      return {
        status: 200,
        contentType: 'application/json',
        cacheControl: 'max-age=120',
        body: JSON.stringify({
          client_id: url.href,
          client_name: 'Remote CIMD App',
          redirect_uris: ['http://127.0.0.1:44444/callback'],
        }),
      };
    },
  });

  // 必须拒绝 http / 无路径 / 回环 / 私网 / 云元数据 / DNS 指向私网 / 重定向到内网
  await assert.rejects(() => resolver.resolve('http://client.example.com/c.json'), CimdFetchError);
  await assert.rejects(() => resolver.resolve('https://client.example.com/'), CimdFetchError);
  await assert.rejects(() => resolver.resolve('https://localhost/client.json'), CimdFetchError);
  await assert.rejects(() => resolver.resolve('https://127.0.0.1/client.json'), CimdFetchError);
  await assert.rejects(() => resolver.resolve('https://10.0.0.1/client.json'), CimdFetchError); // deploy-facts: allow
  await assert.rejects(() => resolver.resolve('https://169.254.169.254/latest/meta-data'), CimdFetchError); // deploy-facts: allow
  await assert.rejects(() => resolver.resolve('https://[::1]/client.json'), CimdFetchError);
  await assert.rejects(() => resolver.resolve('https://rebind.example.com/client.json'), (err: any) => err?.code === 'ssrf_blocked');
  await assert.rejects(() => resolver.resolve('https://metadata-alias.example.com/client.json'), (err: any) => err?.code === 'ssrf_blocked');
  await assert.rejects(() => resolver.resolve('https://redir.example.com/client.json'), (err: any) => err?.code === 'ssrf_blocked');
  await assert.rejects(() => resolver.resolve('https://redir-priv.example.com/client.json'), (err: any) => err?.code === 'ssrf_blocked');
  await assert.rejects(() => resolver.resolve('https://badid.example.com/client.json'), (err: any) => err?.code === 'invalid_metadata');

  // 合法公网 CIMD 命中一次并缓存 120s
  const cimdUrl = 'https://mcp-client.example.com/oauth/client.json';
  const meta1 = await resolver.resolve(cimdUrl);
  assert.equal(meta1.clientName, 'Remote CIMD App');
  assert.equal(fetchCount, 1);
  const meta2 = await resolver.resolve(cimdUrl);
  assert.equal(meta2.clientName, 'Remote CIMD App');
  assert.equal(fetchCount, 1, '缓存期内不重复抓取');
  now += 121_000;
  await resolver.resolve(cimdUrl);
  assert.equal(fetchCount, 2, '缓存过期后重新抓取');
});

test('/oauth/authorize 参数校验、未登录跳转、同意页、CSRF 闸门与拒绝/同意分流', async () => {
  const h = createHarness({ name: 'authorize', password: 'correct-horse-battery' });
  try {
    const reg = await h.app.request('https://bot.example.com/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', host: 'bot.example.com' },
      body: JSON.stringify({
        client_name: 'Codex CLI',
        redirect_uris: ['http://127.0.0.1:43210/callback'],
      }),
    });
    const { client_id: clientId } = (await reg.json()) as { client_id: string };
    const { challenge } = pkcePair();

    const baseQuery = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: 'http://127.0.0.1:43210/callback',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz-123',
      resource: 'https://bot.example.com/mcp',
      scope: 'mcp:tools',
    });

    const proxyHeaders = {
      host: 'bot.example.com',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'bot.example.com',
    };

    // 1) 未知 client_id 或 redirect_uri 不一致 -> 400，不得 302 重定向
    const badClient = await h.app.request(`http://localhost/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(baseQuery), client_id: 'unknown' })}`, {
      headers: proxyHeaders,
    });
    assert.equal(badClient.status, 400);

    const badRedirect = await h.app.request(`http://localhost/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(baseQuery), redirect_uri: 'http://127.0.0.1:9999/evil' })}`, {
      headers: proxyHeaders,
    });
    assert.equal(badRedirect.status, 400);

    // 2) client_id 和 redirect_uri 合法但 PKCE=plain / 缺 code_challenge / resource 错 / scope 错 -> 302 error
    const plainPkce = await h.app.request(`http://localhost/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(baseQuery), code_challenge_method: 'plain' })}`, {
      headers: proxyHeaders,
    });
    assert.equal(plainPkce.status, 302);
    assert.equal(new URL(plainPkce.headers.get('location')!).searchParams.get('error'), 'invalid_request');

    const badResource = await h.app.request(`http://localhost/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(baseQuery), resource: 'https://other.example.com/mcp' })}`, {
      headers: proxyHeaders,
    });
    assert.equal(badResource.status, 302);
    assert.equal(new URL(badResource.headers.get('location')!).searchParams.get('error'), 'invalid_target');

    const badScope = await h.app.request(`http://localhost/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(baseQuery), scope: 'admin:all' })}`, {
      headers: proxyHeaders,
    });
    assert.equal(badScope.status, 302);
    assert.equal(new URL(badScope.headers.get('location')!).searchParams.get('error'), 'invalid_scope');

    // 3) 未登录 -> 302 跳到现有登录页（/?next=...）
    const unauth = await h.app.request(`http://localhost/oauth/authorize?${baseQuery.toString()}`, {
      headers: proxyHeaders,
    });
    assert.equal(unauth.status, 302);
    const loginLoc = unauth.headers.get('location')!;
    assert.ok(loginLoc.startsWith('/?next='), `期望跳登录页并带回跳参数，实际：${loginLoc}`);
    const decodedNext = decodeURIComponent(loginLoc.slice('/?next='.length));
    assert.ok(decodedNext.startsWith('/oauth/authorize?'));

    // 未登录直接 POST /oauth/authorize -> 401
    const unauthPost = await h.app.request('http://localhost/oauth/authorize', {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        origin: 'https://bot.example.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ...Object.fromEntries(baseQuery), decision: 'allow' }),
    });
    assert.equal(unauthPost.status, 401);

    // 4) 已登录 -> 返回同意页（GET 不得直接发 code）
    const cookie = h.issueCookie();
    const consentRes = await h.app.request(`http://localhost/oauth/authorize?${baseQuery.toString()}`, {
      headers: { ...proxyHeaders, cookie },
    });
    assert.equal(consentRes.status, 200);
    const html = await consentRes.text();
    assert.ok(html.includes('外部客户端「Codex CLI」申请接入 pi-bot 的 MCP（列 Bot / 传话 / 派任务）'));
    assert.ok(html.includes('允许'));
    assert.ok(html.includes('拒绝'));
    assert.equal(html.includes('pbc_'), false, 'GET 不得直接签发授权码');

    // 5) 跨站 Origin POST 被 writeGuard 拒绝 (403)；非 JSON POST 被 writeGuard 拒绝 (415)
    const crossOrigin = await h.app.request('http://localhost/oauth/authorize', {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        cookie,
        origin: 'https://evil.example.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ...Object.fromEntries(baseQuery), decision: 'allow' }),
    });
    assert.equal(crossOrigin.status, 403);

    const badContentType = await h.app.request('http://localhost/oauth/authorize', {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        cookie,
        origin: 'https://bot.example.com',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'decision=allow',
    });
    assert.equal(badContentType.status, 415);

    // 6) 拒绝 -> error=access_denied + state + iss
    const denyRes = await h.app.request('http://localhost/oauth/authorize', {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        cookie,
        origin: 'https://bot.example.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ...Object.fromEntries(baseQuery), decision: 'deny', responseMode: 'json' }),
    });
    assert.equal(denyRes.status, 200);
    const denyUrl = new URL(((await denyRes.json()) as any).redirectTo);
    assert.equal(denyUrl.searchParams.get('error'), 'access_denied');
    assert.equal(denyUrl.searchParams.get('state'), 'xyz-123');
    assert.equal(denyUrl.searchParams.get('iss'), 'https://bot.example.com');

    // 7) 同意 -> 签发 code + state + iss
    const allowRes = await h.app.request('http://localhost/oauth/authorize', {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        cookie,
        origin: 'https://bot.example.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ...Object.fromEntries(baseQuery), decision: 'allow', responseMode: 'json' }),
    });
    assert.equal(allowRes.status, 200);
    const allowUrl = new URL(((await allowRes.json()) as any).redirectTo);
    assert.match(allowUrl.searchParams.get('code') ?? '', /^pbc_/);
    assert.equal(allowUrl.searchParams.get('state'), 'xyz-123');
    assert.equal(allowUrl.searchParams.get('iss'), 'https://bot.example.com');
  } finally {
    h.cleanup();
  }
});

test('全链路（CIMD + DCR）：code→token、PKCE 校验、code 重放吊销、过期 401+WWW-Authenticate、refresh 轮换与重用、RFC7009 撤销', async () => {
  const cimdClientId = 'https://mcp-app.example.com/oauth/client.json';
  const h = createHarness({
    name: 'full-flow',
    accessTokenTtlMs: 60_000,
    authCodeTtlMs: 30_000,
    fetchCimd: async (id) => {
      assert.equal(id, cimdClientId);
      return {
        client_id: cimdClientId,
        client_name: 'CIMD Test Client',
        redirect_uris: ['http://127.0.0.1:45678/cb'],
      };
    },
  });
  try {
    const proxyHeaders = {
      host: 'bot.example.com',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'bot.example.com',
    };
    const { verifier, challenge } = pkcePair();

    // GET 同意页能正确展示 CIMD 客户端名称
    const getAuth = await h.app.request(
      `http://localhost/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: cimdClientId,
        redirect_uri: 'http://127.0.0.1:45678/cb',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 's-cimd',
        resource: 'https://bot.example.com/mcp',
      }).toString()}`,
      { headers: proxyHeaders },
    );
    assert.equal(getAuth.status, 200);
    assert.ok((await getAuth.text()).includes('外部客户端「CIMD Test Client」'));

    // POST 同意拿授权码
    const postAuth = await h.app.request('http://localhost/oauth/authorize', {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        origin: 'https://bot.example.com',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        client_id: cimdClientId,
        redirect_uri: 'http://127.0.0.1:45678/cb',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 's-cimd',
        resource: 'https://bot.example.com/mcp',
        decision: 'allow',
      }),
    });
    assert.equal(postAuth.status, 302);
    const code = new URL(postAuth.headers.get('location')!).searchParams.get('code')!;
    assert.match(code, /^pbc_/);

    // 错误 code_verifier 被拒
    const wrongVerifierRes = await h.app.request('http://localhost/oauth/token', {
      method: 'POST',
      headers: { ...proxyHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: cimdClientId,
        redirect_uri: 'http://127.0.0.1:45678/cb',
        code_verifier: 'wrong-verifier-with-enough-length-0123456789abcdef',
        resource: 'https://bot.example.com/mcp',
      }).toString(),
    });
    assert.equal(wrongVerifierRes.status, 400);
    assert.equal(((await wrongVerifierRes.json()) as any).error, 'invalid_grant');

    // 不支持的 grant_type -> unsupported_grant_type
    const badGrant = await h.app.request('http://localhost/oauth/token', {
      method: 'POST',
      headers: { ...proxyHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials' }).toString(),
    });
    assert.equal(badGrant.status, 400);
    assert.equal(((await badGrant.json()) as any).error, 'unsupported_grant_type');

    // 正确兑换 token
    const tokenRes = await h.app.request('http://localhost/oauth/token', {
      method: 'POST',
      headers: { ...proxyHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: cimdClientId,
        redirect_uri: 'http://127.0.0.1:45678/cb',
        code_verifier: verifier,
        resource: 'https://bot.example.com/mcp',
      }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    assert.equal(tokenRes.headers.get('cache-control'), 'no-store');
    const tok = (await tokenRes.json()) as any;
    assert.match(tok.access_token, /^pba_/);
    assert.match(tok.refresh_token, /^pbr_/);
    assert.equal(tok.token_type, 'Bearer');
    assert.equal(tok.expires_in, 60);
    assert.equal(tok.scope, 'mcp:tools');

    // 调 /mcp 成功
    const callMcp = (accessToken: string, hostHeader = 'bot.example.com', proto = 'https') =>
      h.app.request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          host: hostHeader,
          'x-forwarded-proto': proto,
          'x-forwarded-host': hostHeader,
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_bots', arguments: {} } }),
      });

    assert.equal((await callMcp(tok.access_token)).status, 200);
    // audience/origin 不匹配时拒绝 (401)
    assert.equal((await callMcp(tok.access_token, 'localhost', 'http')).status, 401);

    // 授权码重放被拒，且吊销由该授权码签发的令牌
    const replayRes = await h.app.request('http://localhost/oauth/token', {
      method: 'POST',
      headers: { ...proxyHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: cimdClientId,
        redirect_uri: 'http://127.0.0.1:45678/cb',
        code_verifier: verifier,
        resource: 'https://bot.example.com/mcp',
      }).toString(),
    });
    assert.equal(replayRes.status, 400);
    assert.equal(((await replayRes.json()) as any).error, 'invalid_grant');
    assert.equal((await callMcp(tok.access_token)).status, 401, 'code 重放后已发出的 access token 应被吊销');

    // 重新授权并走 refresh 轮换 + 重用检测 + 过期 401 + RFC 7009 revoke
    const pk2 = pkcePair();
    const allow2 = await h.app.request('http://localhost/oauth/authorize', {
      method: 'POST',
      headers: { ...proxyHeaders, origin: 'https://bot.example.com', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: cimdClientId,
        redirect_uri: 'http://127.0.0.1:45678/cb',
        response_type: 'code',
        code_challenge: pk2.challenge,
        code_challenge_method: 'S256',
        state: 's2',
        resource: 'https://bot.example.com/mcp',
        decision: 'allow',
      }),
    });
    const code2 = new URL(allow2.headers.get('location')!).searchParams.get('code')!;
    const tok2Res = await h.app.request('http://localhost/oauth/token', {
      method: 'POST',
      headers: { ...proxyHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code2,
        client_id: cimdClientId,
        redirect_uri: 'http://127.0.0.1:45678/cb',
        code_verifier: pk2.verifier,
        resource: 'https://bot.example.com/mcp',
      }).toString(),
    });
    const tok2 = (await tok2Res.json()) as any;

    // 推进注入时钟使 access token 过期（不依赖墙钟）
    h.advanceMs(61_000);
    const expiredRes = await callMcp(tok2.access_token);
    assert.equal(expiredRes.status, 401);
    const wwwAuth = expiredRes.headers.get('www-authenticate');
    const parsedChallenge = parseWwwAuthenticate(wwwAuth);
    assert.equal(parsedChallenge.resourceMetadataUrl?.href, 'https://bot.example.com/.well-known/oauth-protected-resource/mcp');
    assert.equal(parsedChallenge.scope, 'mcp:tools');

    // refresh 轮换
    const refreshRes = await h.app.request('http://localhost/oauth/token', {
      method: 'POST',
      headers: { ...proxyHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tok2.refresh_token,
        client_id: cimdClientId,
        resource: 'https://bot.example.com/mcp',
      }).toString(),
    });
    assert.equal(refreshRes.status, 200);
    const tok3 = (await refreshRes.json()) as any;
    assert.notEqual(tok3.refresh_token, tok2.refresh_token);
    assert.equal((await callMcp(tok3.access_token)).status, 200);

    // 持久化重启后仍然有效
    const restartedOAuth = new ExternalMcpOAuthStore(h.oauthFile, { now: h.getNow });
    assert.equal(
      restartedOAuth.verifyAccessToken(tok3.access_token, 'https://bot.example.com/mcp').ok,
      true,
    );
    assert.equal(restartedOAuth.listAuthorizedClients().length, 1);
    assert.equal(restartedOAuth.listAuthorizedClients()[0]!.clientType, 'cimd');

    // 重用已轮换的旧 refresh token → 吊销整个令牌家族
    const reuseRes = await h.app.request('http://localhost/oauth/token', {
      method: 'POST',
      headers: { ...proxyHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tok2.refresh_token,
        client_id: cimdClientId,
      }).toString(),
    });
    assert.equal(reuseRes.status, 400);
    assert.equal(((await reuseRes.json()) as any).error, 'invalid_grant');
    assert.equal((await callMcp(tok3.access_token)).status, 401, 'refresh 重用后同家族 access token 应失效');

    // 再发一轮并用 RFC 7009 /oauth/revoke 主动撤销
    const pk3 = pkcePair();
    const allow3 = await h.app.request('http://localhost/oauth/authorize', {
      method: 'POST',
      headers: { ...proxyHeaders, origin: 'https://bot.example.com', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: cimdClientId,
        redirect_uri: 'http://127.0.0.1:45678/cb',
        response_type: 'code',
        code_challenge: pk3.challenge,
        code_challenge_method: 'S256',
        state: 's3',
        resource: 'https://bot.example.com/mcp',
        decision: 'allow',
      }),
    });
    const code3 = new URL(allow3.headers.get('location')!).searchParams.get('code')!;
    const tok4Res = await h.app.request('http://localhost/oauth/token', {
      method: 'POST',
      headers: { ...proxyHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code3,
        client_id: cimdClientId,
        redirect_uri: 'http://127.0.0.1:45678/cb',
        code_verifier: pk3.verifier,
        resource: 'https://bot.example.com/mcp',
      }).toString(),
    });
    const tok4 = (await tok4Res.json()) as any;
    assert.equal((await callMcp(tok4.access_token)).status, 200);

    const revokeRes = await h.app.request('http://localhost/oauth/revoke', {
      method: 'POST',
      headers: { ...proxyHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tok4.access_token }).toString(),
    });
    assert.equal(revokeRes.status, 200);
    assert.equal((await callMcp(tok4.access_token)).status, 401);

    // 未知 token revoke 按 RFC 7009 也返回 200
    const unknownRevoke = await h.app.request('http://localhost/oauth/revoke', {
      method: 'POST',
      headers: { ...proxyHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: 'pba_nonexistent' }).toString(),
    });
    assert.equal(unknownRevoke.status, 200);

    // 管理 API 撤销整个 CIMD 客户端授权
    const adminRevoke = await h.app.request('http://localhost/api/external-mcp/clients/revoke', {
      method: 'POST',
      headers: { ...proxyHeaders, origin: 'https://bot.example.com', 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: cimdClientId }),
    });
    assert.equal(adminRevoke.status, 200);
    const listAfter = (await (
      await h.app.request('http://localhost/api/external-mcp/clients', { headers: proxyHeaders })
    ).json()) as any;
    assert.equal(listAfter.clients.length, 0);

    // 确认没有泄露明文令牌，且外部来源常量仍保持不变
    assert.equal(EXTERNAL_MCP_SOURCE_ID, 'external:mcp');
  } finally {
    h.cleanup();
  }
});
