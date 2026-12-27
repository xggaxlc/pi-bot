/**
 * Tests for `kernel-plugins/feishu/server/lark-platform.ts` against the real `@larksuiteoapi/node-sdk` (1.78.0) using only
 * in-process adapters and local fake HTTP/WS servers. Never contacts real Feishu.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type http from 'node:http';
import test from 'node:test';
import type * as LarkSdk from '@larksuiteoapi/node-sdk';
import { createLarkPlatformWith } from '../kernel-plugins/feishu/server/lark-platform.js';
import { FeishuRegisterError } from '../kernel-plugins/feishu/server/platform.js';
import { FeishuSendRejected, type FeishuInboundMessage } from '../kernel-plugins/feishu/server/transport.js';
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
  decodeAddonsParam,
  messageEvent,
  sendJson,
  startFakeFeishu,
  waitFor,
  withSdkAdapter,
} from './helpers/fake-feishu-lark.js';

/** 给没有内建超时的等待（handler 进入信号、conn.close、fake.close）加有界超时，超时时报出具体步骤名。 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms waiting for: ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

test('importing lark-platform does not load @larksuiteoapi/node-sdk', () => {
  const source = fs.readFileSync('kernel-plugins/feishu/server/lark-platform.ts', 'utf8');
  assert.doesNotMatch(source, /^\s*import\s+(?!type\b).*@larksuiteoapi\/node-sdk/m, 'must not statically import SDK');
  const script = `
    import { createRequire } from 'node:module';
    import { createLarkPlatform } from './kernel-plugins/feishu/server/lark-platform.ts';
    const platform = createLarkPlatform({ credentials: () => undefined });
    const req = createRequire(import.meta.url);
    const loaded = Object.keys(req.cache).filter((k) => k.includes('@larksuiteoapi/node-sdk'));
    const methods = ['register', 'botInfo', 'connect', 'chatInfo', 'memberName', 'send'].filter(
      (k) => typeof platform[k] === 'function',
    );
    console.log(JSON.stringify({ loaded, methods }));
  `;
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    encoding: 'utf8',
  }).trim();
  const parsed = JSON.parse(out) as { loaded: string[]; methods: string[] };
  assert.deepEqual(parsed.loaded, []);
  assert.deepEqual(parsed.methods, ['register', 'botInfo', 'connect', 'chatInfo', 'memberName', 'send']);
});

test('register: no createOnly (new or existing app), preset=false, required scopes/events, maps url expiry and result', async () => {
  const cap = captureConsole();
  const calls: string[] = [];
  let gotUrl: { url: string; expiresAt: number } | undefined;
  const fixedNow = 1_700_000_000_000;
  try {
    await withSdkAdapter(async (params) => {
      const action = params.get('action') ?? '';
      calls.push(action);
      if (action === 'begin') {
        return { status: 200, data: { device_code: 'dev_canary', verification_uri_complete: AUTH_URL_CANARY, interval: 0.01, expires_in: 120 } };
      }
      if (calls.length === 2) return { status: 400, data: { error: 'authorization_pending' } };
      return { status: 200, data: { client_id: APP_ID, client_secret: SECRET_CANARY, user_info: { open_id: OPEN_ID_CANARY } } };
    }, async (sdk) => {
      const platform = createLarkPlatformWith({ credentials: credsLookup }, { loadSdk: async () => sdk, now: () => fixedNow });
      const res = await platform.register({ signal: new AbortController().signal, onUrl: (info) => { gotUrl = info; } });
      assert.deepEqual(res, { appId: APP_ID, appSecret: SECRET_CANARY, ownerOpenId: OPEN_ID_CANARY });
    });
    assert.ok(gotUrl);
    assert.equal(gotUrl.expiresAt, fixedNow + 120_000);
    const parsed = new URL(gotUrl.url);
    assert.equal(parsed.searchParams.has('createOnly'), false);
    assert.deepEqual(decodeAddonsParam(parsed.searchParams.get('addons') ?? ''), {
      preset: false,
      scopes: {
        tenant: [
          'im:message.group_at_msg:readonly', 'im:message:send_as_bot', 'im:chat:readonly', 'im:chat.members:read',
          'im:message:readonly', 'im:resource:upload',
        ],
      },
      events: {
        items: { tenant: ['im.message.receive_v1', 'im.chat.member.bot.deleted_v1', 'im.chat.disbanded_v1'] },
      },
    });
    assert.deepEqual(calls, ['begin', 'poll', 'poll']);
    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
  }
});

test('register: maps expired, denied, aborted, missing secret/ownerOpenId and single network failure cleanly', async () => {
  const cap = captureConsole();
  try {
    let loaded = false;
    const pre = createLarkPlatformWith(
      { credentials: credsLookup },
      { loadSdk: async () => { loaded = true; return await import('@larksuiteoapi/node-sdk'); } },
    );
    const preAc = new AbortController();
    preAc.abort();
    await assert.rejects(
      () => pre.register({ signal: preAc.signal, onUrl: () => assert.fail('must not emit url') }),
      (err) => {
        assert.ok(err instanceof FeishuRegisterError && err.kind === 'aborted');
        assertNoCanaries(err, 'pre-abort');
        return true;
      },
    );
    assert.equal(loaded, false);

    for (const [scenario, expectedKind] of [
      ['access_denied', 'denied'],
      ['expired_token', 'expired'],
      ['network_drop', 'failed'],
    ] as const) {
      let count = 0;
      await withSdkAdapter(async (params) => {
        count += 1;
        if (params.get('action') === 'begin') {
          return { status: 200, data: { device_code: 'dev_canary', verification_uri_complete: AUTH_URL_CANARY, interval: 0.01 } };
        }
        if (scenario === 'network_drop') throw new Error(`ECONNRESET ${AUTH_URL_CANARY} ${SECRET_CANARY}`);
        return { status: 400, data: { error: scenario, error_description: `${SECRET_CANARY} ${AUTH_URL_CANARY}` } };
      }, async (sdk) => {
        const platform = createLarkPlatformWith({ credentials: credsLookup }, { loadSdk: async () => sdk, now: () => 1000 });
        let urlExpiresAt = 0;
        await assert.rejects(
          () => platform.register({ signal: new AbortController().signal, onUrl: (u) => { urlExpiresAt = u.expiresAt; } }),
          (err) => {
            assert.ok(err instanceof FeishuRegisterError && err.kind === expectedKind);
            assertNoCanaries(err, scenario);
            return true;
          },
        );
        assert.equal(urlExpiresAt, 1000 + 600_000);
        assert.equal(count, 2, `${scenario} stops on first poll failure`);
      });
    }

    // Missing client_secret guard in our wrapper (SDK itself keeps polling on incomplete 200 payloads).
    const realSdk = await import('@larksuiteoapi/node-sdk');
    const incompletePlatform = createLarkPlatformWith(
      { credentials: credsLookup },
      { loadSdk: async () => ({ ...realSdk, registerApp: async () => ({ client_id: APP_ID, client_secret: '' }) }) },
    );
    await assert.rejects(
      () => incompletePlatform.register({ signal: new AbortController().signal, onUrl: () => {} }),
      (err) => err instanceof FeishuRegisterError && err.kind === 'failed',
    );

    // Abort mid-poll.
    await withSdkAdapter(async (params) => {
      if (params.get('action') === 'begin') {
        return { status: 200, data: { device_code: 'dev_canary', verification_uri_complete: AUTH_URL_CANARY, interval: 10 } };
      }
      return { status: 400, data: { error: 'authorization_pending' } };
    }, async (sdk) => {
      const platform = createLarkPlatformWith({ credentials: credsLookup }, { loadSdk: async () => sdk });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      await assert.rejects(
        () => platform.register({ signal: ac.signal, onUrl: () => {} }),
        (err) => {
          assert.ok(err instanceof FeishuRegisterError && err.kind === 'aborted');
          assertNoCanaries(err, 'mid-abort');
          return true;
        },
      );
    });

    // Abort during begin does not invoke onUrl.
    const beginAc = new AbortController();
    let urlCalled = false;
    await withSdkAdapter(async () => {
      beginAc.abort();
      return { status: 200, data: { device_code: 'dev_canary', verification_uri_complete: AUTH_URL_CANARY, interval: 1 } };
    }, async (sdk) => {
      const platform = createLarkPlatformWith({ credentials: credsLookup }, { loadSdk: async () => sdk });
      await assert.rejects(
        () => platform.register({ signal: beginAc.signal, onUrl: () => { urlCalled = true; } }),
        (err) => err instanceof FeishuRegisterError && err.kind === 'aborted',
      );
      assert.equal(urlCalled, false);
    });

    // Success without user_info.open_id omits ownerOpenId.
    await withSdkAdapter(async (params) => {
      if (params.get('action') === 'begin') {
        return { status: 200, data: { device_code: 'dev_canary', verification_uri_complete: AUTH_URL_CANARY, interval: 0.01 } };
      }
      return { status: 200, data: { client_id: APP_ID, client_secret: SECRET_CANARY } };
    }, async (sdk) => {
      const platform = createLarkPlatformWith({ credentials: credsLookup }, { loadSdk: async () => sdk });
      const res = await platform.register({ signal: new AbortController().signal, onUrl: () => {} });
      assert.equal('ownerOpenId' in res, false);
    });

    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
  }
});

test('connect: configures WSClient timeouts/silent logger, avoids LarkChannel, awaits handlers before ack, reconnects and closes idempotently', async () => {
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
    const sdk = await import('@larksuiteoapi/node-sdk');
    let capturedWsParams: Record<string, unknown> | undefined;
    const SpySdk = {
      ...sdk,
      LarkChannel: class { constructor() { throw new Error('must not instantiate LarkChannel'); } },
      WSClient: class extends sdk.WSClient {
        constructor(params: ConstructorParameters<typeof sdk.WSClient>[0]) {
          capturedWsParams = params as unknown as Record<string, unknown>;
          super(params);
        }
      },
    } as unknown as typeof LarkSdk;

    const platform = createLarkPlatformWith(
      { credentials: credsLookup },
      { loadSdk: async () => SpySdk, apiDomain: fake.baseUrl, pingTimeoutSec: 7, handshakeTimeoutMs: 2_500 },
    );
    const states: string[] = [];
    const messages: FeishuInboundMessage[] = [];
    const lost: Array<{ chatId: string; reason: string }> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    let firstEntered!: () => void;
    const firstEnteredP = new Promise<void>((r) => { firstEntered = r; });
    let throwNext = false;

    let conn: Awaited<ReturnType<typeof platform.connect>> | undefined;
    try {
    conn = await platform.connect(CREDS, BOT_OPEN_ID, {
      onMessage: async (msg) => {
        if (msg.messageId === 'om_slow') { firstEntered(); await firstGate; }
        if (throwNext) throw new Error(`boom ${SECRET_CANARY} ${TOKEN_CANARY} ${OPEN_ID_CANARY} ${CHAT_ID_CANARY} ${BODY_CANARY}`);
        messages.push(msg);
      },
      onGroupLost: async (chatId, reason) => {
        lost.push({ chatId, reason });
        if (throwNext) throw new Error(`lost boom ${SECRET_CANARY}`);
      },
      onState: (s) => states.push(s),
    });

    assert.equal(capturedWsParams?.handshakeTimeoutMs, 2_500);
    assert.deepEqual(capturedWsParams?.wsConfig, { pingTimeout: 7 });
    assert.equal(capturedWsParams?.autoReconnect, true);
    assert.equal(capturedWsParams?.loggerLevel, sdk.LoggerLevel.error);

    await waitFor(() => states.includes('connected') && fake.sockets.length === 1, 'initial connect: client state connected and 1 server ws socket', 5_000);
    const ws1 = fake.sockets[0]!;

    fake.sendEvent(ws1, 'om_slow', messageEvent({
      messageId: 'om_slow',
      content: JSON.stringify({ text: `@_user_1 ${BODY_CANARY} @_user_2` }),
      mentions: [
        { key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'MyBot' },
        { key: '@_user_2', id: { open_id: 'ou_alice' }, name: 'Alice' },
      ],
    }));
    await withTimeout(firstEnteredP, 5_000, 'om_slow handler entered (firstEnteredP)');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fake.acks.length, 0, 'must not ack while onMessage is pending');
    releaseFirst();
    await waitFor(() => fake.acks.some((a) => a.messageId === 'om_slow'), 'slow ack');
    assert.equal(fake.acks.find((a) => a.messageId === 'om_slow')?.code, 200);
    assert.equal(messages[0]?.text, `${BODY_CANARY} @Alice`);
    assert.equal(messages[0]?.mentionedBot, true);

    throwNext = true;
    fake.sendEvent(ws1, 'om_fail', messageEvent({ messageId: 'om_fail', content: JSON.stringify({ text: 'boom' }) }));
    await waitFor(() => fake.acks.some((a) => a.messageId === 'om_fail'), 'fail ack');
    assert.equal(fake.acks.find((a) => a.messageId === 'om_fail')?.code, 500);

    fake.sendEvent(ws1, 'ev_rm_fail', { schema: '2.0', header: { event_id: 'ev_rm_fail', event_type: 'im.chat.member.bot.deleted_v1' }, event: { chat_id: CHAT_ID_CANARY } });
    await waitFor(() => fake.acks.some((a) => a.messageId === 'ev_rm_fail'), 'rm fail ack');
    assert.equal(fake.acks.find((a) => a.messageId === 'ev_rm_fail')?.code, 500);
    throwNext = false;

    fake.sendEvent(ws1, 'ev_rm_ok', { schema: '2.0', header: { event_id: 'ev_rm_ok', event_type: 'im.chat.member.bot.deleted_v1' }, event: { chat_id: CHAT_ID_CANARY } });
    fake.sendEvent(ws1, 'ev_disband_ok', { schema: '2.0', header: { event_id: 'ev_disband_ok', event_type: 'im.chat.disbanded_v1' }, event: { chat_id: CHAT_ID_CANARY } });
    await waitFor(() => fake.acks.some((a) => a.messageId === 'ev_disband_ok'), 'group lost acks');
    assert.equal(fake.acks.find((a) => a.messageId === 'ev_rm_ok')?.code, 200);
    assert.equal(fake.acks.find((a) => a.messageId === 'ev_disband_ok')?.code, 200);
    assert.deepEqual(lost.slice(-2), [
      { chatId: CHAT_ID_CANARY, reason: 'bot_removed' },
      { chatId: CHAT_ID_CANARY, reason: 'chat_disbanded' },
    ]);

    ws1.close();
    await waitFor(() => fake.sockets.length >= 2 && states.filter((s) => s === 'connected').length >= 2, 'reconnect: 2 server sockets and 2 connected states', 5_000);
    assert.ok(states.includes('disconnected'));

    const ws2 = fake.sockets[1]!;
    fake.sendEvent(ws2, 'om_all', messageEvent({ messageId: 'om_all', content: JSON.stringify({ text: '@_all 大家好' }), mentions: [{ key: '@_all', id: {}, name: '所有人' }] }));
    fake.sendEvent(ws2, 'om_all_inline', messageEvent({ messageId: 'om_all_inline', content: JSON.stringify({ text: '@_all 没有mentions数组' }) }));
    fake.sendEvent(ws2, 'om_only_bot', messageEvent({ messageId: 'om_only_bot', content: JSON.stringify({ text: '@_user_1' }), mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'MyBot' }] }));
    fake.sendEvent(ws2, 'om_post', messageEvent({
      messageId: 'om_post',
      messageType: 'post',
      content: JSON.stringify({
        zh_cn: {
          title: '标题',
          content: [[
            { tag: 'at', user_id: BOT_OPEN_ID, user_name: 'MyBot' },
            { tag: 'text', text: ' 看下 ' },
            { tag: 'at', user_id: 'ou_bob', user_name: 'Bob' },
            { tag: 'img', image_key: 'img_1' },
            { tag: 'media', file_key: 'file_1' },
          ]],
        },
      }),
      mentions: [
        { key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: 'MyBot' },
        { key: '@_user_2', id: { open_id: 'ou_bob' }, name: 'Bob' },
      ],
    }));
    fake.sendEvent(ws2, 'om_post_unlisted', messageEvent({
      messageId: 'om_post_unlisted',
      messageType: 'post',
      content: JSON.stringify({ zh_cn: { content: [[{ tag: 'at', user_id: BOT_OPEN_ID, user_name: 'MyBot' }, { tag: 'text', text: ' hi' }]] } }),
    }));
    fake.sendEvent(ws2, 'om_audio', messageEvent({ messageId: 'om_audio', messageType: 'audio', content: JSON.stringify({ file_key: 'aud_1' }) }));
    fake.sendEvent(ws2, 'om_image', messageEvent({ messageId: 'om_image', messageType: 'image', content: JSON.stringify({ image_key: 'img_only' }) }));
    fake.sendEvent(ws2, 'om_no_sender_id', messageEvent({ messageId: 'om_no_sender_id', omitSenderId: true, content: JSON.stringify({ text: 'no sender id' }) }));
    await waitFor(() => fake.acks.some((a) => a.messageId === 'om_no_sender_id'), 'normalize cases acked');

    const byId = new Map(messages.map((m) => [m.messageId, m]));
    assert.equal(byId.get('om_all')?.mentionedBot, false);
    assert.equal(byId.get('om_all')?.text, '@所有人 大家好');
    assert.equal(byId.get('om_all_inline')?.mentionedBot, false);
    assert.equal(byId.get('om_only_bot')?.text, '');
    assert.equal(byId.get('om_only_bot')?.mentionedBot, true);
    assert.deepEqual(byId.get('om_post'), {
      messageId: 'om_post',
      chatId: CHAT_ID_CANARY,
      chatType: 'group',
      senderType: 'user',
      senderOpenId: OPEN_ID_CANARY,
      mentionedBot: true,
      text: '**标题**\n 看下 @Bob',
      attachments: 2, imageKeys: ['img_1'],
      unsupported: false,
    });
    assert.equal(byId.get('om_post_unlisted')?.mentionedBot, false);
    assert.equal(byId.get('om_audio')?.unsupported, true);
    assert.equal(byId.get('om_audio')?.text, '');
    assert.equal(byId.get('om_image')?.unsupported, true);
    assert.equal(byId.get('om_no_sender_id')?.senderOpenId, '');

    // Close waits for in-flight handlers, is idempotent, and suppresses further dispatches.
    await withTimeout(Promise.all([conn.close(), conn.close()]), 10_000, 'parallel idempotent conn.close()');
    await withTimeout(conn.close(), 10_000, 'repeated conn.close()');
    const countAfterClose = messages.length;
    assert.equal(states.at(-1), 'disconnected');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(messages.length, countAfterClose);
    assertNoCanaries(cap.entries.join('\n'), 'console');
    } finally {
      releaseFirst();
      await withTimeout(conn?.close() ?? Promise.resolve(), 10_000, 'cleanup conn.close() after connect test');
    }
  } finally {
    cap.restore();
    await withTimeout(fake.close(), 10_000, 'fake.close() after connect test');
  }
});

test('botInfo and chatInfo preserve undefined fields and never leak secrets/ids on errors', async () => {
  const cap = captureConsole();
  let mode: 'full' | 'partial' | 'bad_code' | 'http_err' = 'full';
  const fake = await startFakeFeishu((req, res) => {
    if (req.url === '/open-apis/bot/v3/info') {
      if (mode === 'http_err') return sendJson(res, 401, { code: 99991663, msg: `${SECRET_CANARY} ${TOKEN_CANARY}` });
      return sendJson(res, 200, { code: 0, bot: { open_id: BOT_OPEN_ID, app_name: '测试机器人' } });
    }
    if (req.url?.startsWith('/open-apis/im/v1/chats/')) {
      if (mode === 'full') return sendJson(res, 200, { code: 0, data: { name: '研发群', external: false, chat_status: 'normal' } });
      if (mode === 'partial') return sendJson(res, 200, { code: 0, data: { name: '缺字段群' } });
      if (mode === 'bad_code') return sendJson(res, 200, { code: 232001, msg: `${CHAT_ID_CANARY} ${OPEN_ID_CANARY}` });
      return sendJson(res, 500, { code: 2200, msg: `${CHAT_ID_CANARY} ${SECRET_CANARY}` });
    }
    sendJson(res, 404, { code: 404, msg: 'not found' });
  });
  try {
    const platform = createLarkPlatformWith({ credentials: credsLookup }, { apiDomain: fake.baseUrl });
    assert.deepEqual(await platform.botInfo(CREDS), { openId: BOT_OPEN_ID, name: '测试机器人' });
    assert.deepEqual(await platform.chatInfo(APP_ID, CHAT_ID_CANARY), { name: '研发群', external: false, chatStatus: 'normal' });

    mode = 'partial';
    const partial = await platform.chatInfo(APP_ID, CHAT_ID_CANARY);
    assert.equal(partial.name, '缺字段群');
    assert.equal(partial.external, undefined);
    assert.equal(partial.chatStatus, undefined);
    assert.equal('external' in partial, false);
    assert.equal('chatStatus' in partial, false);

    mode = 'bad_code';
    await assert.rejects(() => platform.chatInfo(APP_ID, CHAT_ID_CANARY), (err) => { assertNoCanaries(err, 'chatInfo bad_code'); return true; });
    mode = 'http_err';
    await assert.rejects(() => platform.chatInfo(APP_ID, CHAT_ID_CANARY), (err) => { assertNoCanaries(err, 'chatInfo http_err'); return true; });
    await assert.rejects(() => platform.botInfo(CREDS), (err) => { assertNoCanaries(err, 'botInfo http_err'); return true; });
    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
    await fake.close();
  }
});

test('memberName paginates with cap, stops on repeated token, caches briefly, coalesces and clears on secret rotation', async () => {
  const cap = captureConsole();
  let mode: 'normal' | 'cycle' | 'fail' = 'normal';
  let currentSecret = SECRET_CANARY;
  let clock = 1_000;
  const fake = await startFakeFeishu((req, res) => {
    if (mode === 'fail') return sendJson(res, 200, { code: 230002, msg: `${OPEN_ID_CANARY} ${CHAT_ID_CANARY}` });
    const token = new URL(req.url ?? '', 'http://127.0.0.1').searchParams.get('page_token') ?? '';
    if (mode === 'cycle') {
      return sendJson(res, 200, { code: 0, data: { items: [{ member_id: 'ou_p1', name: '第一页' }], has_more: true, page_token: 'loop_tok' } });
    }
    if (!token) return sendJson(res, 200, { code: 0, data: { items: [{ member_id: 'ou_1', name: '张三' }], has_more: true, page_token: 'tok_2' } });
    if (token === 'tok_2') return sendJson(res, 200, { code: 0, data: { items: [{ member_id: 'ou_2', name: '李四' }], has_more: true, page_token: 'tok_3' } });
    return sendJson(res, 200, { code: 0, data: { items: [{ member_id: 'ou_3', name: '王五' }], has_more: false } });
  });
  try {
    const platform = createLarkPlatformWith(
      { credentials: (id) => (id === APP_ID ? { appId: APP_ID, appSecret: currentSecret } : undefined) },
      { apiDomain: fake.baseUrl, memberMaxPages: 2, memberCacheTtlMs: 60_000, now: () => clock },
    );
    const [a, b] = await Promise.all([
      platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_1'),
      platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_2'),
    ]);
    assert.deepEqual([a, b], ['张三', '李四']);
    assert.equal(fake.requests.length, 2);
    assert.equal(await platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_3'), '');
    assert.equal(fake.requests.length, 2);

    currentSecret = 'sec_rotated_value';
    assert.equal(await platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_2'), '李四');
    assert.equal(fake.requests.length, 4);

    clock += 60_001;
    mode = 'cycle';
    assert.equal(await platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_p1'), '第一页');
    assert.equal(fake.requests.length, 6);

    clock += 60_001;
    mode = 'fail';
    assert.equal(await platform.memberName(APP_ID, CHAT_ID_CANARY, 'ou_1'), '');
    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
    await fake.close();
  }
});

test('send: post single md node, reply vs create, classifies rejections without retries, treats disconnect/timeout/malformed as unknown', async () => {
  const cap = captureConsole();
  let behavior: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => sendJson(res, 200, { code: 0, data: { message_id: 'om_out' } });
  const fake = await startFakeFeishu((req, res) => behavior(req, res));
  try {
    const platform = createLarkPlatformWith({ credentials: credsLookup }, { apiDomain: fake.baseUrl, httpTimeoutMs: 120 });

    await platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, replyTo: 'om_src', uuid: 'u_1', content: { kind: 'markdown', markdown: `# Hi ${BODY_CANARY}` } });
    const r1 = fake.requests.at(-1)!;
    assert.equal(r1.method, 'POST');
    assert.equal(r1.url, '/open-apis/im/v1/messages/om_src/reply');
    const b1 = r1.body as Record<string, unknown>;
    assert.equal(b1.msg_type, 'post');
    assert.equal(b1.reply_in_thread, false);
    assert.equal(b1.uuid, 'u_1');
    assert.deepEqual(JSON.parse(String(b1.content)), { zh_cn: { content: [[{ tag: 'md', text: `# Hi ${BODY_CANARY}` }]] } });

    assert.deepEqual(
      await platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, replyTo: 'om_src', uuid: 'u_img', content: { kind: 'image', imageKey: 'img_up' } }),
      { messageId: 'om_out' },
    );
    const image = fake.requests.at(-1)!.body as Record<string, unknown>;
    assert.equal(image.msg_type, 'image');
    assert.deepEqual(JSON.parse(String(image.content)), { image_key: 'img_up' });
    behavior = (_req, res) => sendJson(res, 200, { code: 0 });
    assert.deepEqual(
      await platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_noid', content: { kind: 'markdown', markdown: 'x' } }),
      { messageId: '' },
      'sent, but Feishu gave no id',
    );
    behavior = (_req, res) => sendJson(res, 200, { code: 0, data: { message_id: 'om_out' } });

    await platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_2', content: { kind: 'markdown', markdown: 'plain' } });
    const r2 = fake.requests.at(-1)!;
    assert.equal(r2.url, '/open-apis/im/v1/messages?receive_id_type=chat_id');
    const b2 = r2.body as Record<string, unknown>;
    assert.equal(b2.receive_id, CHAT_ID_CANARY);
    assert.equal(b2.msg_type, 'post');
    assert.equal(b2.uuid, 'u_2');
    assert.equal('reply_in_thread' in b2, false);

    const cases: Array<{ name: string; status: number; body: unknown; kind: FeishuSendRejected['kind'] }> = [
      { name: 'withdrawn_200', status: 200, body: { code: 230011, msg: `${OPEN_ID_CANARY} ${BODY_CANARY}` }, kind: 'withdrawn' },
      { name: 'withdrawn_400', status: 400, body: { code: 230011, msg: `${CHAT_ID_CANARY} ${SECRET_CANARY}` }, kind: 'withdrawn' },
      { name: 'rate_99991400', status: 400, body: { code: 99991400, msg: TOKEN_CANARY }, kind: 'retry' },
      { name: 'rate_11232', status: 200, body: { code: 11232, msg: 'limit' }, kind: 'retry' },
      { name: 'rate_230020', status: 400, body: { code: 230020, msg: 'limit' }, kind: 'retry' },
      { name: 'http_429', status: 429, body: 'too many requests', kind: 'retry' },
      { name: 'http_503', status: 503, body: { msg: SECRET_CANARY }, kind: 'retry' },
      { name: 'code_2200', status: 200, body: { code: 2200, msg: 'internal' }, kind: 'retry' },
      { name: 'perm_230002', status: 400, body: { code: 230002, msg: `${CHAT_ID_CANARY} ${BODY_CANARY}` }, kind: 'permanent' },
      { name: 'http_403', status: 403, body: 'forbidden', kind: 'permanent' },
    ];
    for (const c of cases) {
      const before = fake.requests.length;
      behavior = (_req, res) => {
        if (typeof c.body === 'string') {
          res.writeHead(c.status, { 'content-type': 'text/plain' });
          res.end(c.body);
          return;
        }
        sendJson(res, c.status, c.body);
      };
      await assert.rejects(
        () => platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, replyTo: 'om_src', uuid: `u_${c.name}`, content: { kind: 'markdown', markdown: BODY_CANARY } }),
        (err) => {
          assert.ok(err instanceof FeishuSendRejected && err.kind === c.kind, c.name);
          assertNoCanaries(err, c.name);
          return true;
        },
      );
      assert.equal(fake.requests.length - before, 1, `${c.name} must not retry internally`);
    }

    for (const [name, fn] of [
      ['disconnect', (req: http.IncomingMessage) => { req.socket.destroy(); }],
      ['timeout', (_req: http.IncomingMessage, res: http.ServerResponse) => { setTimeout(() => { if (!res.destroyed) sendJson(res, 200, { code: 0 }); }, 400).unref(); }],
      ['malformed_200', (_req: http.IncomingMessage, res: http.ServerResponse) => { sendJson(res, 200, { ok: true }); }],
    ] as const) {
      const before = fake.requests.length;
      behavior = fn;
      await assert.rejects(
        () => platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: `u_${name}`, content: { kind: 'markdown', markdown: BODY_CANARY } }),
        (err) => {
          assert.equal(err instanceof FeishuSendRejected, false, `${name} must not be FeishuSendRejected`);
          assert.ok(err instanceof Error);
          assertNoCanaries(err, name);
          return true;
        },
      );
      assert.equal(fake.requests.length - before, 1, `${name} must not retry internally`);
    }

    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    cap.restore();
    await fake.close();
  }
});

test('connect.close waits for in-flight handler and suppresses post-close dispatch; missing creds stay safe', async () => {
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
  let conn: { close(): Promise<void> } | undefined;
  let releaseInFlight: (() => void) | undefined;
  try {
    const platform = createLarkPlatformWith({ credentials: () => undefined }, { apiDomain: fake.baseUrl });
    assert.equal(await platform.memberName(APP_ID, CHAT_ID_CANARY, OPEN_ID_CANARY), '');
    await assert.rejects(() => platform.send({ appId: APP_ID, chatId: CHAT_ID_CANARY, uuid: 'u_nocred', content: { kind: 'markdown', markdown: BODY_CANARY } }), (err) => {
      assert.ok(err instanceof FeishuSendRejected && err.kind === 'permanent');
      assertNoCanaries(err, 'send missing creds');
      return true;
    });
    await assert.rejects(() => platform.chatInfo(APP_ID, CHAT_ID_CANARY), (err) => { assertNoCanaries(err, 'chatInfo missing creds'); return true; });
    await assert.rejects(() => platform.botInfo({ appId: APP_ID, appSecret: '' }), (err) => { assertNoCanaries(err, 'botInfo missing creds'); return true; });
    await assert.rejects(() => platform.connect({ appId: APP_ID, appSecret: '' }, BOT_OPEN_ID, {
      onMessage: async () => {},
      onGroupLost: async () => {},
      onState: () => {},
    }), (err) => { assertNoCanaries(err, 'connect missing creds'); return true; });

    let entered!: () => void;
    const enteredP = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { releaseInFlight = r; });
    const states: string[] = [];
    let finished = false;
    let received = 0;

    conn = await platform.connect(CREDS, BOT_OPEN_ID, {
      onMessage: async () => {
        received += 1;
        entered();
        await gate;
        finished = true;
      },
      onGroupLost: async () => {},
      onState: (s) => states.push(s),
    });
    // 服务端 fake.sockets.length === 1 只代表 TCP 升级完成；SDK 在 onReady(connected) 之前才由 communicate() 挂好
    // ws 'message' 监听（ws.start 本身不等待握手完成）。必须同时等客户端 connected，否则事件帧可能在监听挂上前到达而丢失。
    await waitFor(() => states.includes('connected') && fake.sockets.length === 1, 'close test: client state connected and 1 server ws socket', 5_000);
    fake.sendEvent(fake.sockets[0]!, 'om_inflight', messageEvent({ messageId: 'om_inflight', content: JSON.stringify({ text: 'hi' }) }));
    await withTimeout(enteredP, 5_000, 'om_inflight handler entered (enteredP)');
    let closeResolved = false;
    const closeP = conn.close().then(() => { closeResolved = true; });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(closeResolved, false, 'close must wait for in-flight handler');
    releaseInFlight?.();
    await withTimeout(closeP, 10_000, 'conn.close() after releasing in-flight handler');
    assert.equal(finished, true);
    assert.equal(received, 1);
    assertNoCanaries(cap.entries.join('\n'), 'console');
  } finally {
    releaseInFlight?.();
    await withTimeout(conn?.close() ?? Promise.resolve(), 10_000, 'cleanup conn.close() after close test');
    cap.restore();
    await withTimeout(fake.close(), 10_000, 'fake.close() after close test');
  }
});
