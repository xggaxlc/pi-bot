import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { zstdDecompressSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import test, { after } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coexist-'));
process.env.PI_BOT_DATA = root;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_PASSWORD = 'fixture-browser-password';
process.env.PI_MODELS_PATH = path.join(root, 'models.json');
fs.writeFileSync(process.env.PI_MODELS_PATH, '{"providers":{}}');
const jwt = 'e30.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } })).toString('base64url') + '.fixture';
const requests: { provider: string; authorization: string | null; model: string }[] = [];
let releaseDevice: (() => void) | undefined;
let refreshes = 0;
let rejectRefresh = false;
let rejectInference: boolean | 'network' = false;
let secretDevice = 'PRIVATE_DEVICE_SECRET';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const oldFetch = globalThis.fetch;
const oldWebSocket = globalThis.WebSocket;
const oldServer = http.createServer;
// A real native device login must never open a callback server or a real websocket.
http.createServer = (() => { throw new Error('Unexpected callback listener'); }) as typeof http.createServer;
syncBuiltinESMExports();
globalThis.WebSocket = class { constructor() { throw new Error('Fixture websocket unavailable; native SSE fallback'); } } as unknown as typeof WebSocket;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url === 'https://auth.openai.com/api/accounts/deviceauth/usercode') return json({ device_auth_id: secretDevice, user_code: 'FIXTURE-USER-CODE', interval: 0 });
  if (url === 'https://auth.openai.com/api/accounts/deviceauth/token') {
    assert.equal(JSON.parse(String(init.body)).device_auth_id, secretDevice);
    await new Promise<void>((resolve, reject) => {
      const signal = init.signal;
      const abort = () => reject(new DOMException('Cancelled', 'AbortError'));
      signal?.addEventListener('abort', abort, { once: true });
      releaseDevice = () => { signal?.removeEventListener('abort', abort); resolve(); };
      if (signal?.aborted) abort();
    });
    return json({ authorization_code: 'PRIVATE_CODE', code_verifier: 'PRIVATE_VERIFIER' });
  }
  if (url === 'https://auth.openai.com/oauth/token') {
    const params = new URLSearchParams(String(init.body));
    if (params.get('grant_type') === 'refresh_token') {
      refreshes++;
      if (rejectRefresh) return json({ error: 'invalid_grant' }, 401);
    }
    return json({ access_token: jwt, refresh_token: 'PRIVATE_REFRESH', expires_in: 3600 });
  }
  const provider = url === 'https://chatgpt.com/backend-api/codex/responses' ? 'openai-codex' : url === 'https://api.openai.com/v1/responses' ? 'openai' : undefined;
  assert.ok(provider, `Unexpected network endpoint blocked: ${new URL(url).origin}`);
  const headers = new Headers(init.headers);
  const body = JSON.parse(headers.get('content-encoding') === 'zstd' ? zstdDecompressSync(init.body as Uint8Array).toString() : String(init.body));
  assert.equal(headers.get('authorization'), provider === 'openai' ? 'Bearer PRIVATE_KEY' : `Bearer ${jwt}`);
  if (provider === 'openai-codex') assert.equal(headers.get('chatgpt-account-id'), 'fixture-account');
  requests.push({ provider, authorization: headers.get('authorization'), model: body.model });
  if (provider === 'openai-codex' && rejectInference) return json({ error: { message: rejectInference === 'network' ? 'ECONNRESET' : 'fixture unauthorized' } }, rejectInference === 'network' ? 400 : 401);
  const item = { id: 'msg_fixture', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: `fixture ${provider} answer`, annotations: [] }] };
  const response = { id: 'resp_fixture', object: 'response', status: 'completed', model: body.model, output: [item], usage: { input_tokens: 2, output_tokens: 2, total_tokens: 4, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
  const events = [{ type: 'response.output_item.added', output_index: 0, item }, { type: 'response.output_text.delta', output_index: 0, delta: `fixture ${provider} answer` }, { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response }];
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
};
const { app, platform, maintenance, desktopService } = await import('../src/server.js');
after(async () => {
  releaseDevice?.();
  maintenance.stop();
  await desktopService.stop();
  await platform.stop();
  globalThis.fetch = oldFetch;
  globalThis.WebSocket = oldWebSocket;
  http.createServer = oldServer;
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
});
const wait = async <T>(probe: () => Promise<T | false | undefined> | T | false | undefined): Promise<T> => {
  const end = Date.now() + 12000;
  for (;;) { const result = await probe(); if (result) return result; assert.ok(Date.now() < end, 'fixture lifecycle timeout'); await delay(10); }
};
const request = (url: string, cookie = '', body?: unknown) => app.request(`http://localhost${url}`, {
  method: body === undefined ? 'GET' : 'POST', headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const login = async () => {
  const r = await request('/api/auth/login', '', { password: 'fixture-browser-password' }); assert.equal(r.status, 200);
  return r.headers.get('set-cookie')!.split(';')[0];
};

test('native SDK device HTTP login → concurrent Harness bots → refresh/logout/failure isolate subscription from API key', async () => {
  const a = await login(), b = await login();
  const methods = await (await request('/api/provider-auth/methods', a)).json();
  assert.ok(methods.find((p: any) => p.providerId === 'openai-codex').methods.some((m: any) => m.type === 'oauth' && m.isSubscription));
  assert.deepEqual(methods.find((p: any) => p.providerId === 'openai').methods.map((m: any) => m.type), ['api_key']);
  assert.equal((await request('/api/provider-auth/start', a, { providerId: 'openai', type: 'oauth' })).status, 400, 'direct mutually-exclusive OAuth is fail closed');
  const start = async (providerId: string, type: string) => {
    const r = await request('/api/provider-auth/start', a, { providerId, type }); assert.equal(r.status, 202, await r.clone().text());
    return (await r.json()).id as string;
  };
  const status = async (id: string) => {
    const r = await request(`/api/provider-auth/${id}`, a); assert.equal(r.status, 200);
    const raw = await r.text(); assert.doesNotMatch(raw, /PRIVATE_|device_auth_id|deviceAuthId|device_code"\s*:/);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    return JSON.parse(raw);
  };
  const key = await start('openai', 'api_key');
  const prompt = await wait(async () => (await status(key)).interaction.prompt);
  assert.equal((await request(`/api/provider-auth/${key}/answer`, a, { stepId: prompt.id, value: 'PRIVATE_KEY' })).status, 200);
  await wait(async () => (await status(key)).settled);
  const codex = await start('openai-codex', 'oauth');
  await wait(async () => (await status(codex)).interaction.events.some((e: any) => e.type === 'device_code' && e.userCode === 'FIXTURE-USER-CODE'));
  assert.equal((await request(`/api/provider-auth/${codex}`, b)).status, 404);
  assert.equal((await request(`/api/provider-auth/${codex}/cancel`, b, {})).status, 404);
  await wait(() => releaseDevice); releaseDevice!();
  await wait(async () => (await status(codex)).settled);
  const credentials = await platform.models.models.listCredentials();
  assert.ok(credentials.some(c => c.providerId === 'openai' && c.type === 'api_key'));
  assert.ok(credentials.some(c => c.providerId === 'openai-codex' && c.type === 'oauth'));
  const catalog = platform.models.list();
  assert.ok(catalog.some(m => m.provider === 'openai-codex'));
  const keyModel = platform.models.models.getModels('openai').find(m => m.api === 'openai-responses')!;
  const subModel = platform.models.models.getModels('openai-codex')[0];
  const alpha = platform.store.createBot({ name: 'KEY', model: { provider: 'openai', modelId: keyModel.id } });
  const beta = platform.store.createBot({ name: 'SUB', model: { provider: 'openai-codex', modelId: subModel.id }, fallbackModel: `openai/${keyModel.id}` });
  const send = async (botId: string) => {
    const r = await request(`/api/bots/${botId}/messages`, a, { text: 'fixture coexist prompt' }); assert.equal(r.status, 200, await r.clone().text()); return r.json();
  };
  const sent = await Promise.all([send(alpha.id), send(beta.id)]);
  for (const [index, message] of sent.entries()) {
    await wait(async () => {
      const r = await request(`/api/threads/${message.conversationId}/entries`, a);
      const raw = await r.text(); assert.doesNotMatch(raw, /PRIVATE_|FIXTURE-USER-CODE|fixture-account/);
      return raw.includes(index === 0 ? 'fixture openai answer' : 'fixture openai-codex answer');
    });
  }
  assert.ok(requests.some(r => r.provider === 'openai' && r.model === keyModel.id));
  assert.ok(requests.some(r => r.provider === 'openai-codex' && r.model === subModel.id));
  assert.deepEqual((await (await request('/health')).json()).subscription, { preflight: 'ready' });
  const authFile = path.join(root, 'model-runtime/auth.json');
  const auth = JSON.parse(fs.readFileSync(authFile, 'utf8')); auth['openai-codex'].expires = 0; fs.writeFileSync(authFile, JSON.stringify(auth));
  await Promise.all([platform.models.assertSubscriptionAvailable(beta.model), platform.models.assertSubscriptionAvailable(beta.model)]);
  assert.equal(refreshes, 1, 'one locked refresh for concurrent subscribers');
  assert.equal(JSON.parse(fs.readFileSync(authFile, 'utf8')).openai.key, 'PRIVATE_KEY');
  rejectInference = true;
  const before = requests.length;
  const failed = await platform.models.models.completeSimple(subModel, { messages: [{ role: 'user', content: 'fixture', timestamp: 0 }] }, { transport: 'sse', maxRetries: 0 });
  assert.equal(failed.stopReason, 'error'); assert.equal(requests.length, before + 1); assert.equal(requests.at(-1)!.provider, 'openai-codex');
  rejectInference = 'network';
  const offline = platform.store.createBot({ name: 'SUB-OFFLINE', model: beta.model, fallbackModel: `openai/${keyModel.id}` });
  const failing = await send(offline.id);
  const errors = async () => (await platform.transcriptWindow(failing.conversationId)).entries.filter(e => e.role === 'assistant' && e.error).length;
  await wait(async () => (await errors()) === 1);
  const networkStart = requests.length;
  await send(offline.id); await wait(() => requests.length > networkStart);
  assert.ok(requests.slice(networkStart).every(r => r.provider === 'openai-codex'), 'even transport failures never switch the subscription bot to its key fallback');
  await wait(async () => (await errors()) === 2);
  assert.equal(platform.threads.fallbackActive(offline.id), false);
  rejectInference = false;
  const afterNetwork = requests.length;
  auth['openai-codex'].expires = 0; fs.writeFileSync(authFile, JSON.stringify(auth)); rejectRefresh = true;
  const rejected = await request(`/api/bots/${beta.id}/messages`, a, { text: 'must not accept expired subscription' });
  const rejectedBody = await rejected.json();
  assert.equal(rejected.status, 409); assert.equal(rejectedBody.code, 'subscription_unavailable');
  // 提示要指向当下可做的事：重新连接订阅 / 刷新模型目录，不再指向已不存在的 Codex 入口与迁移。
  assert.match(rejectedBody.error, /重新连接 ChatGPT 订阅/); assert.match(rejectedBody.error, /刷新模型目录/);
  assert.doesNotMatch(rejectedBody.error, /旧模型引用|Codex 登录/);
  assert.equal(requests.length, afterNetwork, 'failed refresh must not create inference/key fallback');
  const health = await request('/health'); assert.equal(health.status, 200); const healthText = await health.text(); assert.match(healthText, /unavailable/); assert.doesNotMatch(healthText, /PRIVATE_|fixture-account/);
  assert.equal((await request('/health?deep=1')).status, 503);
  rejectRefresh = false;
  assert.equal((await request('/api/provider-auth/logout', a, { providerId: 'openai-codex' })).status, 200);
  assert.ok(platform.models.list().some(m => m.provider === 'openai')); assert.ok(!platform.models.list().some(m => m.provider === 'openai-codex'));
  assert.equal((await request(`/api/bots/${beta.id}/messages`, a, { text: 'missing subscription' })).status, 409);
  assert.equal((await platform.models.models.getAuth('openai'))!.auth.apiKey, 'PRIVATE_KEY');
  assert.equal((await platform.models.models.completeSimple(keyModel, { messages: [{ role: 'user', content: 'still key', timestamp: 0 }] }, { transport: 'sse', maxRetries: 0 })).stopReason, 'stop');
  const cancelled = await start('openai-codex', 'oauth');
  await wait(async () => (await status(cancelled)).interaction.events.length > 0);
  assert.equal((await request(`/api/provider-auth/${cancelled}/cancel`, a, {})).status, 200);
  await wait(async () => (await status(cancelled)).settled);
  assert.deepEqual((await status(cancelled)).interaction, { closed: true, events: [] });
  await platform.models.reload();
  assert.equal(await platform.models.models.getAuth('openai-codex'), undefined);
  // Successful re-login, then the reverse logout preserves subscription inference.
  secretDevice = 'PRIVATE_SECOND_DEVICE'; releaseDevice = undefined;
  const again = await start('openai-codex', 'oauth'); await wait(() => releaseDevice); releaseDevice!(); await wait(async () => (await status(again)).settled);
  assert.equal((await request('/api/provider-auth/logout', a, { providerId: 'openai' })).status, 200);
  assert.equal((await platform.models.models.completeSimple(subModel, { messages: [{ role: 'user', content: 'still sub', timestamp: 0 }] }, { transport: 'sse', maxRetries: 0 })).stopReason, 'stop');
  const legacy = platform.store.createBot({ name: 'OLD', model: { provider: 'chatgpt-subscription', modelId: 'unsupported-old-slug' } });
  assert.equal((await request(`/api/bots/${legacy.id}/messages`, a, { text: 'migration must be explicit' })).status, 409);
  process.env.PI_BOT_MODEL = 'chatgpt-subscription/old-dynamic-slug';
  assert.deepEqual(platform.models.defaultModelRef(), { provider: 'chatgpt-subscription', modelId: 'old-dynamic-slug' });
  const oldDefault = platform.store.createBot({ name: 'OLD-DEFAULT' });
  assert.equal((await request(`/api/bots/${oldDefault.id}/messages`, a, { text: 'default migration must be explicit' })).status, 409);
  delete process.env.PI_BOT_MODEL;
});
