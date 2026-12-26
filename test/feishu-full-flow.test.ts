/**
 * All Feishu parts together: the web routes, the scan session, the real SDK adapter over the real
 * `@larksuiteoapi/node-sdk`, the message service, and a native and an ACP bot. Only Feishu itself and the model are
 * local fakes; every other Feishu test replaces at least one of these parts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import {
  APP_ID, AUTH_URL_CANARY, BOT_OPEN_ID, messageEvent, SECRET_CANARY, sendJson, startFakeFeishu, TOKEN_CANARY, waitFor,
} from './helpers/fake-feishu-lark.js';
import { fixture, model, world } from './helpers/feishu-e2e.js';

const w = world();
process.env.HOME = w.home;
process.env.PI_BOT_DATA = w.data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_TEST = '1';

let printed = '';
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    printed += String(chunk);
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof stream.write;
}

const { app, platform } = await import('../src/server.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');
const { createLarkPlatformWith } = await import('../kernel-plugins/feishu/server/lark-platform.js');
const sdk = await import('@larksuiteoapi/node-sdk');
await platform.ready;
const feishuPlugin = platform.kernel.root.get('feishu' as never) as
  | {
      link: {
        loader: unknown;
        deps: { secrets: { read(botId: string): unknown; hasMetadata(botId: string): boolean } };
      };
    }
  | undefined;
if (!feishuPlugin) throw new Error('feishu kernel plugin is not active');

type Sent = { replyTo?: string; chatId?: string; uuid: string; text: string };
const sent: Sent[] = [];
/** Codes answered to the next sends; 0 once empty. */
const codes: number[] = [];
const feishu = await startFakeFeishu((req, res, body) => {
  const url = new URL(req.url ?? '', 'http://feishu.test');
  const ok = (data: unknown) => sendJson(res, 200, { code: 0, data });
  if (url.pathname === '/callback/ws/endpoint') {
    return ok({ URL: feishu.wsUrl, ClientConfig: { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0 } });
  }
  if (url.pathname === '/open-apis/bot/v3/info') return sendJson(res, 200, { code: 0, bot: { open_id: BOT_OPEN_ID, app_name: '机器人' } });
  if (/\/chats\/[^/]+\/members$/.test(url.pathname)) {
    return ok({ items: [{ member_id: 'ou_owner', name: '甲' }, { member_id: 'ou_other', name: '乙' }], has_more: false });
  }
  if (/\/chats\/[^/]+$/.test(url.pathname)) return ok({ name: '测试群', external: false, chat_status: 'normal' });
  const reply = /\/messages\/([^/]+)\/reply$/.exec(url.pathname);
  if (reply || url.pathname === '/open-apis/im/v1/messages') {
    const input = body as { content: string; msg_type: string; uuid: string; receive_id?: string };
    assert.equal(input.msg_type, 'post');
    const text = (JSON.parse(input.content) as { zh_cn: { content: Array<Array<{ text: string }>> } }).zh_cn.content[0]![0]!.text;
    sent.push({ ...(reply ? { replyTo: reply[1] } : { chatId: input.receive_id }), uuid: input.uuid, text });
    return sendJson(res, 200, { code: codes.shift() ?? 0, data: {} });
  }
  sendJson(res, 404, { code: 404 });
});

// `registerApp` always calls the real host through the SDK's own HTTP instance: answer the scan here and let the
// rest through to the local server.
const http = sdk.defaultHttpInstance as unknown as { defaults: { adapter: unknown } };
const adapter = http.defaults.adapter;
let confirmed = false;
http.defaults.adapter = async (config: { url?: string; method?: string; data?: unknown; params?: Record<string, string>; headers?: object }) => {
  const url = new URL(config.url ?? '');
  const answer = (data: unknown) => ({ data, status: 200, statusText: 'OK', headers: {}, config });
  if (url.origin !== feishu.baseUrl) {
    const action = new URLSearchParams(String(config.data ?? '')).get('action');
    assert.ok(action, `unexpected request to ${url.host}`);
    if (action === 'begin') return answer({ device_code: 'dev_canary', verification_uri_complete: AUTH_URL_CANARY, interval: 0.02, expires_in: 120 });
    if (!confirmed) return answer({ error: 'authorization_pending' });
    return answer({ client_id: APP_ID, client_secret: SECRET_CANARY, user_info: { open_id: 'ou_owner' } });
  }
  for (const [key, value] of Object.entries(config.params ?? {})) url.searchParams.set(key, String(value));
  const method = (config.method ?? 'get').toUpperCase();
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(method === 'GET' || config.data === undefined ? {} : { body: typeof config.data === 'string' ? config.data : JSON.stringify(config.data) }),
  });
  return { ...answer(await res.json()), status: res.status };
};
feishuPlugin.link.loader = async (deps: never) =>
  createLarkPlatformWith(deps, { loadSdk: async () => sdk, apiDomain: feishu.baseUrl });

after(async () => {
  await platform.stop();
  await closeAllAcpClients();
  await feishu.close();
  http.defaults.adapter = adapter;
});

async function call(method: string, url: string, body?: unknown) {
  const res = await app.request(`http://localhost${url}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const text = await res.text();
  assert.ok(!text.includes(SECRET_CANARY) && !text.includes(TOKEN_CANARY), `${method} ${url} leaks a secret`);
  return { status: res.status, json: JSON.parse(text) };
}

const socket = () => feishu.sockets.filter((ws) => ws.readyState === ws.OPEN);
const to = (id: string) => sent.filter((s) => s.replyTo === id);
const acked = (id: string) => feishu.acks.find((a) => a.messageId === id)?.code;
function mention(id: string, senderOpenId: string, text: string) {
  feishu.sendEvent(socket()[0]!, id, messageEvent({
    messageId: id, chatId: 'oc_team', senderOpenId,
    content: JSON.stringify({ text: `@_user_1 ${text}` }),
    mentions: [{ key: '@_user_1', id: { open_id: BOT_OPEN_ID }, name: '机器人' }],
  }));
}

for (const kind of ['native', 'acp'] as const) {
  test(`${kind}: scan, bind by the first mention, answer, refuse others, lose the group, unbind`, async () => {
    if (kind === 'acp') {
      const put = await call('PUT', '/api/acp/fake', { name: 'F', command: process.execPath, args: [fixture], cwd: w.ws, permissionMode: 'auto_allow' });
      assert.equal(put.status, 200);
    }
    const bot = platform.store.createBot((kind === 'native' ? { name: 'N', model: { provider: 'fake', modelId: 'fake-1' } } : { name: 'A', acpAgentId: 'fake' }) as never).id;
    const base = `/api/p/feishu/bots/${bot}`;
    const binding = async () => (await call('GET', base)).json.binding;
    sent.length = 0;
    confirmed = false;

    // Scan. A page that was closed finds the same session again.
    const start = await call('POST', `${base}/register`);
    assert.equal(start.status, 200);
    assert.match(start.json.url, /^https:\/\//);
    assert.deepEqual((await call('GET', base)).json, { binding: null, registerSession: start.json });
    confirmed = true;
    let state = await binding();
    for (const end = Date.now() + 10_000; state?.connection !== 'connected' && Date.now() < end; state = await binding()) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([state.status, state.ownerKnown, state.connection], ['waiting_group', true, 'connected']);
    assert.deepEqual((await call('GET', `${base}/register/${start.json.sessionId}`)).json, { status: 'success' });
    assert.equal(socket().length, 1);

    // Another member is only a candidate; the scanning person binds the group with an ordinary mention.
    const id = (name: string) => `om_${kind}_${name}`;
    mention(id('other'), 'ou_other', 'MSG-early');
    await waitFor(() => acked(id('other')) !== undefined, 'candidate acknowledged');
    assert.equal(acked(id('other')), 200);
    assert.deepEqual((await binding()).candidates.map((c: { messageId: string }) => c.messageId), [id('other')]);
    mention(id('bind'), 'ou_owner', 'MSG-first');
    await waitFor(() => to(id('bind')).length > 0, 'the binding message is answered', 15_000);
    state = await binding();
    assert.deepEqual([state.status, state.ownerName, state.chatName, state.candidates], ['active', '甲', '测试群', []]);

    // An ordinary question, answered once under its own message, by a bot that knows who asked.
    mention(id('ask'), 'ou_owner', 'MSG-ask');
    await waitFor(() => to(id('ask')).length > 0, 'question answered', 15_000);
    assert.equal(to(id('ask')).length, 1);
    assert.match(to(id('ask'))[0]!.text, /MSG-ask/);
    if (kind === 'native') {
      assert.match(model.lastUserTexts.at(-1)!, /sender="甲"/);
      assert.match(model.lastUserTexts.at(-1)!, /role="主人"/);
    }

    // The token expired early: one more call for the same reply, with the same uuid.
    codes.push(99991663);
    mention(id('token'), 'ou_owner', 'MSG-token');
    await waitFor(() => to(id('token')).length === 2, 'reply repeated with a new token', 15_000);
    assert.equal(new Set(to(id('token')).map((s) => s.uuid)).size, 1);

    // Anybody else is not executed, and the same event delivered twice is answered once.
    const calls = model.calls.length;
    mention(id('stranger'), 'ou_other', 'MSG-stranger');
    await waitFor(() => acked(id('stranger')) !== undefined, 'stranger acknowledged');
    mention(id('ask'), 'ou_owner', 'MSG-ask');
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(sent.every((s) => !s.text.includes('MSG-stranger') && !s.text.includes('MSG-early')));
    assert.equal(to(id('ask')).length, 1);
    assert.equal(model.calls.length, calls);

    // Removed from the group, then unbound: the connection is gone and so are the credentials.
    feishu.sendEvent(socket()[0]!, id('gone'), { schema: '2.0', header: { event_id: id('gone'), event_type: 'im.chat.member.bot.deleted_v1' }, event: { chat_id: 'oc_team' } });
    await waitFor(() => acked(id('gone')) !== undefined, 'removal acknowledged');
    assert.equal((await binding()).status, 'suspended');
    assert.deepEqual((await call('DELETE', base)).json, { ok: true });
    await waitFor(() => socket().length === 0, 'connection closed');
    assert.deepEqual((await call('GET', base)).json, { binding: null });
    assert.equal(feishuPlugin.link.deps.secrets.read(bot), undefined);
    assert.equal(feishuPlugin.link.deps.secrets.hasMetadata(bot), false);
    const pluginSecretFile = path.join(w.data, 'secrets', 'plugins', 'feishu.json');
    if (fs.existsSync(pluginSecretFile)) {
      assert.equal(fs.readFileSync(pluginSecretFile, 'utf8').includes(SECRET_CANARY), false, 'plugin secret vault must not retain appSecret after unbind');
    }
    for (const secret of [SECRET_CANARY, TOKEN_CANARY, 'dev_canary']) assert.ok(!printed.includes(secret), `log leaks ${secret}`);
  });
}
