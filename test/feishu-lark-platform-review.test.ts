/**
 * Review regression tests for `kernel-plugins/feishu/server/lark-platform.ts` and `kernel-plugins/feishu/server/platform.ts`.
 * Uses only local fake HTTP/WS servers and in-process SDK adapters. Never contacts real Feishu.
 */
import assert from 'node:assert/strict';
import type http from 'node:http';
import test from 'node:test';
import type * as LarkSdk from '@larksuiteoapi/node-sdk';
import { createLarkPlatformWith } from '../kernel-plugins/feishu/server/lark-platform.js';
import { FeishuRegisterError, type FeishuConnectionProblem } from '../kernel-plugins/feishu/server/platform.js';
import { FeishuSendRejected } from '../kernel-plugins/feishu/server/transport.js';
import {
  APP_ID,
  AUTH_URL_CANARY,
  BODY_CANARY,
  BOT_OPEN_ID,
  CHAT_ID_CANARY,
  CREDS,
  OPEN_ID_CANARY,
  SECRET_CANARY,
  TOKEN_CANARY,
  assertNoCanaries,
  captureConsole,
  credsLookup,
  messageEvent,
  sendJson,
  startFakeFeishu,
  waitFor,
  withSdkAdapter,
} from './helpers/fake-feishu-lark.js';

test('close: returns within closeTimeoutMs when handler awaits close() itself or never resolves', { timeout: 5_000 }, async () => {
  const cap = captureConsole();
  const fake = await startFakeFeishu((req, res) => {
    if (req.url === '/callback/ws/endpoint') {
      return sendJson(res, 200, {
        code: 0,
        data: { URL: fake.wsUrl, ClientConfig: { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 0.05, ReconnectNonce: 0 } },
      });
    }
    sendJson(res, 404, { code: 404, msg: 'not found' });
  });
  try {
    const platform = createLarkPlatformWith({ credentials: credsLookup }, { apiDomain: fake.baseUrl, closeTimeoutMs: 80 });

    // Case 1: handler awaits conn.close() directly (previously deadlocked forever).
    let handlerDone!: () => void;
    const handlerDoneP = new Promise<void>((r) => { handlerDone = r; });
    let conn1Ready = false;
    const conn1 = await platform.connect(CREDS, BOT_OPEN_ID, {
      onMessage: async () => {
        await conn1.close();
        handlerDone();
      },
      onGroupLost: async () => {},
      onState: (state) => { if (state === 'connected') conn1Ready = true; },
    });
    await waitFor(() => conn1Ready && fake.sockets.length === 1, 'ws1 connected');
    const t0 = Date.now();
    fake.sendEvent(fake.sockets[0]!, 'om_self_close', messageEvent({ messageId: 'om_self_close', content: JSON.stringify({ text: 'close me' }) }));
    await handlerDoneP;
    const elapsed1 = Date.now() - t0;
    assert.ok(elapsed1 < 1_000, `self-await close took too long: ${elapsed1}ms`);

    // Case 2: handler never returns (previously hung forever).
    let entered!: () => void;
    const enteredP = new Promise<void>((r) => { entered = r; });
    let conn2Ready = false;
    const conn2 = await platform.connect(CREDS, BOT_OPEN_ID, {
      onMessage: async () => {
        entered();
        await new Promise(() => {});
      },
      onGroupLost: async () => {},
      onState: (state) => { if (state === 'connected') conn2Ready = true; },
    });
    await waitFor(() => conn2Ready && fake.sockets.length === 2, 'ws2 connected');
    fake.sendEvent(fake.sockets[1]!, 'om_hang', messageEvent({ messageId: 'om_hang', content: JSON.stringify({ text: 'hang' }) }));
    await enteredP;
    const t1 = Date.now();
    await conn2.close();
    const elapsed2 = Date.now() - t1;
    assert.ok(elapsed2 >= 60 && elapsed2 < 1_000, `hung handler close elapsed unexpected: ${elapsed2}ms`);
    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
    await fake.close();
  }
});

test('send: token fetch failures are classified as not-sent without hitting message endpoint', { timeout: 5_000 }, async () => {
  const cap = captureConsole();
  const fake = await startFakeFeishu((_req, res) => sendJson(res, 200, { code: 0, data: { message_id: 'om_should_not_send' } }));
  try {
    const cases: Array<{
      name: string;
      kind: FeishuSendRejected['kind'];
      handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
    }> = [
      { name: 'token_disconnect', kind: 'retry', handler: (req) => { req.socket.destroy(); } },
      { name: 'token_timeout', kind: 'retry', handler: (_req, res) => { setTimeout(() => { if (!res.destroyed) sendJson(res, 200, { code: 0, tenant_access_token: TOKEN_CANARY, expire: 7200 }); }, 400).unref(); } },
      { name: 'token_503', kind: 'retry', handler: (_req, res) => sendJson(res, 503, { code: 2200, msg: SECRET_CANARY }) },
      { name: 'token_429', kind: 'retry', handler: (_req, res) => sendJson(res, 429, { msg: TOKEN_CANARY }) },
      { name: 'token_200_ratelimit', kind: 'retry', handler: (_req, res) => sendJson(res, 200, { code: 99991400, msg: `${SECRET_CANARY} ${TOKEN_CANARY}` }) },
      { name: 'token_200_missing_token', kind: 'retry', handler: (_req, res) => sendJson(res, 200, { code: 0, msg: SECRET_CANARY }) },
      { name: 'token_200_bad_secret', kind: 'permanent', handler: (_req, res) => sendJson(res, 200, { code: 10014, msg: `${SECRET_CANARY} ${TOKEN_CANARY}` }) },
      { name: 'token_400_bad_secret', kind: 'permanent', handler: (_req, res) => sendJson(res, 400, { code: 10014, msg: `${SECRET_CANARY} ${APP_ID}` }) },
      { name: 'token_400_ratelimit', kind: 'retry', handler: (_req, res) => sendJson(res, 400, { code: 99991400, msg: SECRET_CANARY }) },
    ];

    for (const c of cases) {
      // Fresh platform per case so no prior cached token masks the fetch failure.
      const platform = createLarkPlatformWith({ credentials: credsLookup }, { apiDomain: fake.baseUrl, httpTimeoutMs: 120 });
      fake.setTokenHandler(c.handler);
      const msgBefore = fake.requests.length;
      const tokBefore = fake.tokenRequests.length;
      await assert.rejects(
        () => platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: `u_${c.name}`, content: { kind: 'markdown', markdown: BODY_CANARY } }),
        (err) => {
          assert.ok(err instanceof FeishuSendRejected && err.kind === c.kind, `${c.name}: got ${String(err)}`);
          assertNoCanaries(err, c.name);
          return true;
        },
      );
      assert.equal(fake.requests.length - msgBefore, 0, `${c.name} must send 0 message requests`);
      assert.equal(fake.tokenRequests.length - tokBefore, 1, `${c.name} must attempt 1 token request`);
    }

    // Missing credentials -> permanent.
    const noCredPlatform = createLarkPlatformWith({ credentials: () => undefined }, { apiDomain: fake.baseUrl });
    await assert.rejects(
      () => noCredPlatform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_nocred', content: { kind: 'markdown', markdown: BODY_CANARY } }),
      (err) => {
        assert.ok(err instanceof FeishuSendRejected && err.kind === 'permanent', `missing creds got ${String(err)}`);
        assertNoCanaries(err, 'missing creds');
        return true;
      },
    );

    // SDK load failure -> retry.
    const badSdkPlatform = createLarkPlatformWith(
      { credentials: credsLookup },
      { loadSdk: async () => { throw new Error(`import fail ${SECRET_CANARY}`); } },
    );
    await assert.rejects(
      () => badSdkPlatform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_badsdk', content: { kind: 'markdown', markdown: BODY_CANARY } }),
      (err) => {
        assert.ok(err instanceof FeishuSendRejected && err.kind === 'retry', `sdk load fail got ${String(err)}`);
        assertNoCanaries(err, 'sdk load fail');
        return true;
      },
    );

    // Short TTL (expire < 180s) still sends with only 1 token request (no hidden re-fetch inside Client.request).
    const shortTtlPlatform = createLarkPlatformWith({ credentials: credsLookup }, { apiDomain: fake.baseUrl });
    const tokBeforeShort = fake.tokenRequests.length;
    fake.setTokenHandler((_req, res) => sendJson(res, 200, { code: 0, tenant_access_token: TOKEN_CANARY, expire: 60 }));
    await shortTtlPlatform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_short_ttl', content: { kind: 'markdown', markdown: 'ok' } });
    assert.equal(fake.tokenRequests.length - tokBeforeShort, 1, 'short TTL must not trigger hidden token refetch');
    assert.equal(fake.requests.at(-1)?.headers.authorization, `Bearer ${TOKEN_CANARY}`);

    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
    await fake.close();
  }
});

test('send: token-invalid codes clear cache and resend once with same uuid; repeat failure is retry; secret rotation drops old token', { timeout: 5_000 }, async () => {
  const cap = captureConsole();
  let tokenSeq = 0;
  let currentSecret = SECRET_CANARY;
  let msgHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => sendJson(res, 200, { code: 0 });
  const fake = await startFakeFeishu((req, res) => msgHandler(req, res));
  fake.setTokenHandler((_req, res) => {
    tokenSeq += 1;
    sendJson(res, 200, { code: 0, tenant_access_token: `t-seq-${tokenSeq}`, expire: 7200 });
  });
  try {
    const platform = createLarkPlatformWith(
      { credentials: (id) => (id === APP_ID ? { appId: APP_ID, appSecret: currentSecret } : undefined) },
      { apiDomain: fake.baseUrl, httpTimeoutMs: 150 },
    );

    // 1. 99991663 (HTTP 200) -> clears cache, refreshes token, resends once with same uuid -> succeeds.
    let attempt = 0;
    msgHandler = (_req, res) => {
      attempt += 1;
      if (attempt === 1) return sendJson(res, 200, { code: 99991663, msg: `${TOKEN_CANARY} ${SECRET_CANARY}` });
      sendJson(res, 200, { code: 0, data: { message_id: 'om_ok' } });
    };
    await platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_99991663_ok', content: { kind: 'markdown', markdown: 'hi' } });
    assert.equal(fake.tokenRequests.length, 2);
    assert.equal(fake.requests.length, 2);
    assert.equal(fake.requests[0]!.headers.authorization, 'Bearer t-seq-1');
    assert.equal(fake.requests[1]!.headers.authorization, 'Bearer t-seq-2');
    assert.equal((fake.requests[0]!.body as Record<string, unknown>).uuid, 'u_99991663_ok');
    assert.equal((fake.requests[1]!.body as Record<string, unknown>).uuid, 'u_99991663_ok');

    // 2. 99991663 (HTTP 401) twice -> clears cache, resends once, still fails as retry (never permanent).
    const tokBefore2 = fake.tokenRequests.length;
    const msgBefore2 = fake.requests.length;
    msgHandler = (_req, res) => sendJson(res, 401, { code: 99991663, msg: `${TOKEN_CANARY} ${SECRET_CANARY}` });
    await assert.rejects(
      () => platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_99991663_fail', content: { kind: 'markdown', markdown: 'hi' } }),
      (err) => {
        assert.ok(err instanceof FeishuSendRejected && err.kind === 'retry', `repeat 99991663 got ${String(err)}`);
        assertNoCanaries(err, 'repeat 99991663');
        return true;
      },
    );
    assert.equal(fake.tokenRequests.length - tokBefore2, 1, 'first attempt used cached t-seq-2, retry fetched t-seq-3');
    assert.equal(fake.requests.length - msgBefore2, 2);
    assert.equal((fake.requests.at(-1)!.body as Record<string, unknown>).uuid, 'u_99991663_fail');

    // 2b. 99991663 followed by token refresh failure classifies as not-sent.
    const msgBefore2b = fake.requests.length;
    msgHandler = (_req, res) => sendJson(res, 200, { code: 99991663, msg: 'stale' });
    fake.setTokenHandler((_req, res) => sendJson(res, 503, { code: 2200, msg: SECRET_CANARY }));
    await assert.rejects(
      () => platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_99991663_tok503', content: { kind: 'markdown', markdown: 'hi' } }),
      (err) => {
        assert.ok(err instanceof FeishuSendRejected && err.kind === 'retry');
        assertNoCanaries(err, '99991663 tok 503');
        return true;
      },
    );
    assert.equal(fake.requests.length - msgBefore2b, 1, '99991663 refresh 503 must not resend message');

    fake.setTokenHandler((_req, res) => {
      tokenSeq += 1;
      sendJson(res, 200, { code: 0, tenant_access_token: `t-seq-${tokenSeq}`, expire: 7200 });
    });
    // Seed token t-seq-4 so 99991663 fires before refresh returns 10014.
    msgHandler = (_req, res) => sendJson(res, 200, { code: 0, data: { message_id: 'om_seed' } });
    await platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_seed', content: { kind: 'markdown', markdown: 'hi' } });
    const msgBefore2c = fake.requests.length;
    msgHandler = (_req, res) => sendJson(res, 200, { code: 99991663, msg: 'stale' });
    fake.setTokenHandler((_req, res) => sendJson(res, 200, { code: 10014, msg: SECRET_CANARY }));
    await assert.rejects(
      () => platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_99991663_tok10014', content: { kind: 'markdown', markdown: 'hi' } }),
      (err) => {
        assert.ok(err instanceof FeishuSendRejected && err.kind === 'permanent');
        assertNoCanaries(err, '99991663 tok 10014');
        return true;
      },
    );
    assert.equal(fake.requests.length - msgBefore2c, 1, '99991663 refresh 10014 must not resend message');
    fake.setTokenHandler((_req, res) => {
      tokenSeq += 1;
      sendJson(res, 200, { code: 0, tenant_access_token: `t-seq-${tokenSeq}`, expire: 7200 });
    });

    // 3. 99991665 clears cache and succeeds on resend.
    let attempt3 = 0;
    const tokBefore3 = fake.tokenRequests.length;
    msgHandler = (_req, res) => {
      attempt3 += 1;
      if (attempt3 === 1) return sendJson(res, 200, { code: 99991665, msg: 'invalid tenant code' });
      sendJson(res, 200, { code: 0, data: { message_id: 'om_ok_3' } });
    };
    await platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_99991665_ok', content: { kind: 'markdown', markdown: 'hi' } });
    assert.equal(fake.tokenRequests.length - tokBefore3, 2);
    assert.equal(fake.requests.at(-1)!.headers.authorization, 'Bearer t-seq-6');

    // 4. Secret rotation must not reuse old cached token.
    const tokBeforeRot = fake.tokenRequests.length;
    currentSecret = 'sec_rotated_new';
    msgHandler = (_req, res) => sendJson(res, 200, { code: 0, data: { message_id: 'om_rot' } });
    await platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_rot', content: { kind: 'markdown', markdown: 'hi' } });
    assert.equal(fake.tokenRequests.length - tokBeforeRot, 1, 'secret rotation must fetch a fresh token');
    assert.equal((fake.tokenRequests.at(-1)!.body as Record<string, unknown>).app_secret, 'sec_rotated_new');
    assert.equal(fake.requests.at(-1)!.headers.authorization, 'Bearer t-seq-7');

    // 5. Independent Client cache per platform instance (must not share SDK internalCache).
    const tokBeforeInst2 = fake.tokenRequests.length;
    const platform2 = createLarkPlatformWith(
      { credentials: (id) => (id === APP_ID ? { appId: APP_ID, appSecret: currentSecret } : undefined) },
      { apiDomain: fake.baseUrl },
    );
    await platform2.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_inst2', content: { kind: 'markdown', markdown: 'hi' } });
    assert.equal(fake.tokenRequests.length - tokBeforeInst2, 1, 'separate instance must not reuse SDK internalCache');
    assert.equal(fake.requests.at(-1)!.headers.authorization, 'Bearer t-seq-8');

    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
    await fake.close();
  }
});

test('connect: validates appId, reports terminal code with/without data, handles initial timeout and recovery, deduplicates state+problem', { timeout: 10_000 }, async () => {
  const cap = captureConsole();
  let endpointMode: 'with_data' | 'without_data' | 'delay_then_ok' = 'with_data';
  const fake = await startFakeFeishu((req, res) => {
    if (req.url === '/callback/ws/endpoint') {
      if (endpointMode === 'with_data') {
        return sendJson(res, 200, { code: 1000040345, msg: `bad creds ${SECRET_CANARY}`, data: {} });
      }
      if (endpointMode === 'without_data') {
        return sendJson(res, 200, { code: 1000040346, msg: `no data ${SECRET_CANARY}` });
      }
      setTimeout(() => {
        if (!res.destroyed) {
          sendJson(res, 200, {
            code: 0,
            data: { URL: fake.wsUrl, ClientConfig: { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 0.05, ReconnectNonce: 0 } },
          });
        }
      }, 450).unref();
    }
  });
  try {
    // 1. Invalid appId rejected synchronously before SDK load.
    let loaded = false;
    const pInvalid = createLarkPlatformWith(
      { credentials: credsLookup },
      { loadSdk: async () => { loaded = true; return await import('@larksuiteoapi/node-sdk'); } },
    );
    for (const badId of ['bad_app', 'cli_1234', 'cli_0123456789abcdeg']) {
      await assert.rejects(
        () => pInvalid.connect({ appId: badId, appSecret: SECRET_CANARY }, BOT_OPEN_ID, {
          onMessage: async () => {},
          onGroupLost: async () => {},
          onState: () => {},
        }),
        (err) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message.includes(badId), false);
          assertNoCanaries(err, `bad appId ${badId}`);
          return true;
        },
      );
    }
    assert.equal(loaded, false, 'invalid appId must not load SDK');

    // 2. Non-zero endpoint code WITH data -> disconnected { terminal: true, code: 1000040345 }.
    // Use generous connectTimeoutMs so loopback HTTP never races the timer under parallel CI load.
    const platformError = createLarkPlatformWith(
      { credentials: credsLookup },
      { apiDomain: fake.baseUrl, connectTimeoutMs: 400 },
    );
    const events1: Array<{ state: string; problem?: FeishuConnectionProblem }> = [];
    const conn1 = await platformError.connect(CREDS, BOT_OPEN_ID, {
      onMessage: async () => {},
      onGroupLost: async () => {},
      onState: (state, problem) => events1.push({ state, ...(problem ? { problem } : {}) }),
    });
    await waitFor(() => events1.some((e) => e.state === 'disconnected' && e.problem?.terminal === true), 'terminal with data');
    assert.deepEqual(events1.at(-1), { state: 'disconnected', problem: { terminal: true, code: 1000040345 } });
    assertNoCanaries(events1, 'events1');
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(events1.filter((e) => e.state === 'disconnected').length, 1, 'connect timer must be cleared on onError');
    await conn1.close();
    // close() must not overwrite terminal problem with bare disconnected.
    assert.deepEqual(events1.at(-1), { state: 'disconnected', problem: { terminal: true, code: 1000040345 } });

    // 3. Non-zero endpoint code WITHOUT data -> disconnected { terminal: true, code: 1000040346 }.
    endpointMode = 'without_data';
    const events2: Array<{ state: string; problem?: FeishuConnectionProblem }> = [];
    const conn2 = await platformError.connect(CREDS, BOT_OPEN_ID, {
      onMessage: async () => {},
      onGroupLost: async () => {},
      onState: (state, problem) => events2.push({ state, ...(problem ? { problem } : {}) }),
    });
    await waitFor(() => events2.some((e) => e.state === 'disconnected' && e.problem?.terminal === true), 'terminal without data');
    assert.deepEqual(events2.at(-1), { state: 'disconnected', problem: { terminal: true, code: 1000040346 } });
    assertNoCanaries(events2, 'events2');
    await conn2.close();

    // 4. First connect timeout emits { terminal: false }, then SDK connecting later transitions back to connected.
    const platform = createLarkPlatformWith(
      { credentials: credsLookup },
      { apiDomain: fake.baseUrl, connectTimeoutMs: 150 },
    );
    endpointMode = 'delay_then_ok';
    const events3: Array<{ state: string; problem?: FeishuConnectionProblem }> = [];
    const conn3 = await platform.connect(CREDS, BOT_OPEN_ID, {
      onMessage: async () => {},
      onGroupLost: async () => {},
      onState: (state, problem) => events3.push({ state, ...(problem ? { problem } : {}) }),
    });
    await waitFor(() => events3.some((e) => e.state === 'disconnected'), 'initial timeout');
    assert.deepEqual(events3[1], { state: 'disconnected', problem: { terminal: false } });
    await waitFor(() => events3.some((e) => e.state === 'connected'), 'recovered connected');
    assert.deepEqual(events3.map((e) => e.state), ['connecting', 'disconnected', 'connected']);
    await conn3.close();

    // 5. Same state 'disconnected' with changing problem is NOT swallowed by dedup.
    const sdk = await import('@larksuiteoapi/node-sdk');
    let savedOnError: ((err: Error) => void) | undefined;
    const MockWsSdk = {
      ...sdk,
      WSClient: class {
        constructor(params: { onError?: (err: Error) => void }) { savedOnError = params.onError; }
        async start() {}
        close() {}
      },
    } as unknown as typeof LarkSdk;
    const pDedup = createLarkPlatformWith(
      { credentials: credsLookup },
      { loadSdk: async () => MockWsSdk, connectTimeoutMs: 50 },
    );
    const events4: Array<{ state: string; problem?: FeishuConnectionProblem }> = [];
    const conn4 = await pDedup.connect(CREDS, BOT_OPEN_ID, {
      onMessage: async () => {},
      onGroupLost: async () => {},
      onState: (state, problem) => events4.push({ state, ...(problem ? { problem } : {}) }),
    });
    await waitFor(() => events4.some((e) => e.state === 'disconnected'), 'timeout before onError');
    savedOnError?.(new Error(`pullConnectConfig failed: code=1000040347, msg=${SECRET_CANARY}`));
    assert.deepEqual(events4, [
      { state: 'connecting' },
      { state: 'disconnected', problem: { terminal: false } },
      { state: 'disconnected', problem: { terminal: true, code: 1000040347 } },
    ]);
    assertNoCanaries(events4, 'events4');
    await conn4.close();

    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
    await fake.close();
  }
});

test('memberName: refreshes missing member after 15s cooldown, negative-caches failures for 30s, caps total fetch time', { timeout: 5_000 }, async () => {
  const cap = captureConsole();
  let mode: 'initial' | 'with_new' | 'fail' | 'slow_pages' = 'initial';
  let clock = 1_000;
  const fake = await startFakeFeishu((req, res) => {
    const token = new URL(req.url ?? '', 'http://127.0.0.1').searchParams.get('page_token') ?? '';
    if (mode === 'fail') return sendJson(res, 200, { code: 230002, msg: `${OPEN_ID_CANARY} ${CHAT_ID_CANARY}` });
    if (mode === 'slow_pages') {
      const delay = token ? 150 : 60;
      setTimeout(() => {
        if (!res.destroyed) {
          sendJson(res, 200, {
            code: 0,
            data: {
              items: [{ member_id: token ? 'ou_p2' : 'ou_p1', name: token ? '二页' : '一页' }],
              has_more: !token,
              page_token: token ? '' : 'p2',
            },
          });
        }
      }, delay).unref();
      return;
    }
    const items = mode === 'with_new'
      ? [{ member_id: 'ou_1', name: '张三' }, { member_id: 'ou_new', name: '新人' }]
      : [{ member_id: 'ou_1', name: '张三' }];
    sendJson(res, 200, { code: 0, data: { items, has_more: false } });
  });
  try {
    const platform = createLarkPlatformWith(
      { credentials: credsLookup },
      {
        apiDomain: fake.baseUrl,
        now: () => clock,
        memberCacheTtlMs: 120_000,
        memberRefreshCooldownMs: 15_000,
        memberNegativeCacheTtlMs: 30_000,
        memberFetchTimeoutMs: 100,
      },
    );

    // 1. Initial fetch caches ou_1; missing ou_new within 15s does NOT refresh.
    assert.equal(await platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_1'), '张三');
    assert.equal(fake.requests.length, 1);
    mode = 'with_new';
    clock += 10_000;
    assert.equal(await platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_new'), '');
    assert.equal(fake.requests.length, 1, 'must not refresh within 15s cooldown');

    // After 15s cooldown, missing member triggers one refresh and finds ou_new.
    clock += 5_000;
    assert.equal(await platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_new'), '新人');
    assert.equal(fake.requests.length, 2, 'must refresh once after 15s cooldown');

    // 2. Refresh failure keeps cached ou_1 working while negative-caching missing lookups for 30s.
    mode = 'fail';
    clock += 16_000;
    assert.equal(await platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_ghost'), '');
    assert.equal(fake.requests.length, 3);
    assert.equal(await platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_1'), '张三');
    clock += 29_000;
    assert.equal(await platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_ghost'), '');
    assert.equal(fake.requests.length, 3, 'negative cache must hold for 30s');
    clock += 2_000;
    assert.equal(await platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_ghost'), '');
    assert.equal(fake.requests.length, 4, 'retries after 30s negative cache expires');

    // 3. Total timeout across pagination returns '' promptly and negative-caches.
    mode = 'slow_pages';
    const slowChat = 'oc_slow_chat';
    const t0 = Date.now();
    assert.equal(await platform.memberName(APP_ID, slowChat, 'ou_p2'), '');
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 80 && elapsed < 200, `memberName total timeout elapsed unexpected: ${elapsed}ms`);
    const slowReqCount = fake.requests.filter((r) => r.url.includes(slowChat)).length;
    assert.equal(await platform.memberName(APP_ID, slowChat, 'ou_p2'), '');
    assert.equal(fake.requests.filter((r) => r.url.includes(slowChat)).length, slowReqCount, 'timeout result must be negative-cached');

    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
    await fake.close();
  }
});

test('register: begin phase honors immediate abort and begin timeout without late onUrl; polling outlasts begin timeout', { timeout: 5_000 }, async () => {
  const cap = captureConsole();
  try {
    // 1. Abort during hung begin rejects immediately and ignores late begin response.
    let releaseBegin1!: () => void;
    let pollCalls1 = 0;
    let lateUrl1 = false;
    await withSdkAdapter(async (params) => {
      if (params.get('action') === 'begin') {
        await new Promise<void>((r) => { releaseBegin1 = r; });
        return { status: 200, data: { device_code: 'dev_canary', verification_uri_complete: AUTH_URL_CANARY, interval: 0.01 } };
      }
      pollCalls1 += 1;
      return { status: 200, data: { client_id: APP_ID, client_secret: SECRET_CANARY } };
    }, async (sdk) => {
      const platform = createLarkPlatformWith({ credentials: credsLookup }, { loadSdk: async () => sdk, registerBeginTimeoutMs: 5_000 });
      const ac = new AbortController();
      const t0 = Date.now();
      const p = platform.register({ signal: ac.signal, onUrl: () => { lateUrl1 = true; } });
      await new Promise((r) => setTimeout(r, 20));
      ac.abort();
      await assert.rejects(() => p, (err) => {
        assert.ok(err instanceof FeishuRegisterError && err.kind === 'aborted');
        assertNoCanaries(err, 'begin abort');
        return true;
      });
      assert.ok(Date.now() - t0 < 500, 'begin abort must settle immediately');
      releaseBegin1();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(lateUrl1, false, 'late begin must not invoke onUrl after abort');
      assert.equal(pollCalls1, 0, 'late begin must not start polling after abort');
    });

    // 2. Begin timeout rejects with failed and ignores late begin response.
    let releaseBegin2!: () => void;
    let pollCalls2 = 0;
    let lateUrl2 = false;
    await withSdkAdapter(async (params) => {
      if (params.get('action') === 'begin') {
        await new Promise<void>((r) => { releaseBegin2 = r; });
        return { status: 200, data: { device_code: 'dev_canary', verification_uri_complete: AUTH_URL_CANARY, interval: 0.01 } };
      }
      pollCalls2 += 1;
      return { status: 200, data: { client_id: APP_ID, client_secret: SECRET_CANARY } };
    }, async (sdk) => {
      const platform = createLarkPlatformWith({ credentials: credsLookup }, { loadSdk: async () => sdk, registerBeginTimeoutMs: 60 });
      const t0 = Date.now();
      await assert.rejects(
        () => platform.register({ signal: new AbortController().signal, onUrl: () => { lateUrl2 = true; } }),
        (err) => {
          assert.ok(err instanceof FeishuRegisterError && err.kind === 'failed');
          assertNoCanaries(err, 'begin timeout');
          return true;
        },
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 45 && elapsed < 500, `begin timeout elapsed unexpected: ${elapsed}ms`);
      releaseBegin2();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(lateUrl2, false, 'late begin must not invoke onUrl after timeout');
      assert.equal(pollCalls2, 0, 'late begin must not start polling after timeout');
    });

    // 3. Begin timeout does not affect waiting for QR scan once URL is ready.
    let urlCalls3 = 0;
    await withSdkAdapter(async (params) => {
      if (params.get('action') === 'begin') {
        return { status: 200, data: { device_code: 'dev_canary', verification_uri_complete: AUTH_URL_CANARY, interval: 0.14 } };
      }
      return { status: 200, data: { client_id: APP_ID, client_secret: SECRET_CANARY } };
    }, async (sdk) => {
      const platform = createLarkPlatformWith({ credentials: credsLookup }, { loadSdk: async () => sdk, registerBeginTimeoutMs: 50 });
      const res = await platform.register({ signal: new AbortController().signal, onUrl: () => { urlCalls3 += 1; } });
      assert.equal(urlCalls3, 1);
      assert.equal(res.appId, APP_ID);
    });

    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
  }
});
