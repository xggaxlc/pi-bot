import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { SystemMessage, ToolResultMessage } from '@earendil-works/pi-ai';

const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-subscription-models-'));
process.env.PI_BOT_DATA = path.join(parent, 'data');
process.env.PI_CODING_AGENT_DIR = path.join(parent, 'agent');
process.env.PI_MODELS_PATH = path.join(parent, 'models.json');
process.env.HOME = path.join(parent, 'home');
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_BOT_SUBSCRIPTION_ENABLED = '1';
const { ModelManager } = await import('../src/runtime/models.js');
const { ProviderAuth } = await import('../src/runtime/provider-auth.js');
const { SUBSCRIPTION_PROVIDER } = await import('../src/contracts/provider-auth.js');
after(() => fs.rmSync(parent, { recursive: true, force: true }));

const dir = path.join(process.env.PI_BOT_DATA, 'provider-auth');
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
const issuer = 'https://auth.openai.com';

function account(inferenceFetch: typeof fetch) {
  let nonce = '';
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const endpoint = String(url);
    if (endpoint === `${issuer}/api/accounts/oauth/token`) {
      const now = Math.floor(Date.now() / 1000);
      const claims = { iss: issuer, aud: 'oaiapp_mock', sub: 'mock', nonce, iat: now, exp: now + 3600 };
      const encode = (item: object) => Buffer.from(JSON.stringify(item)).toString('base64url');
      const unsigned = `${encode({ alg: 'RS256', kid: jwk.kid })}.${encode(claims)}`;
      const signature = sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url');
      return Response.json({
        access_token: 'TEST_SUBSCRIPTION_ACCESS', refresh_token: 'TEST_SUBSCRIPTION_REFRESH',
        token_type: 'Bearer', expires_in: 3600, id_token: `${unsigned}.${signature}`,
        scope: 'openid offline_access resource.invoke chatgpt.tokens.use.direct',
      });
    }
    if (endpoint === `${issuer}/.well-known/jwks.json`) return Response.json({ keys: [jwk] });
    if (endpoint === `${issuer}/.well-known/openid-configuration`) return Response.json({}, { status: 503 });
    if (endpoint === 'https://api.openai.com/v1/models') {
      return Response.json({ models: [{ slug: 'account-only-model', display_name: 'Account only model', visibility: 'list' }] });
    }
    return inferenceFetch(url, init);
  };
  const connect = async (service: Pick<InstanceType<typeof ProviderAuth>, 'start' | 'callback'>) => {
    const { attempt } = await service.start('browser');
    assert.ok(attempt?.authorizationUrl && attempt.callbackBase);
    const authorize = new URL(attempt.authorizationUrl);
    nonce = authorize.searchParams.get('nonce')!;
    const callback = new URL(attempt.callbackBase);
    callback.search = new URLSearchParams({
      code: 'TEST_CODE', state: authorize.searchParams.get('state')!, client_id: 'oaiapp_mock',
    }).toString();
    assert.equal((await service.callback('browser', attempt.id, callback.href)).connection, 'connected');
  };
  return { fetch, connect };
}

const keyFile = JSON.stringify({ providers: {
  'opencode-go': {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:3457/v1', apiKey: 'TEST_GROK_API_KEY',
    models: [{ id: 'grok-test', name: 'Grok Mock' }],
  },
  openai: {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:3457/v1', apiKey: 'TEST_OPENAI_API_KEY',
    models: [{ id: 'account-only-model', name: 'OpenAI Key model' }],
  },
} });
fs.writeFileSync(process.env.PI_MODELS_PATH, keyFile, { mode: 0o600 });

const ref = { provider: SUBSCRIPTION_PROVIDER, modelId: 'account-only-model' };
const user = { role: 'user', content: 'Say Test OK.', timestamp: Date.now() } as const;
const system: SystemMessage = {
  role: 'system', content: 'Stay in the Bot role.', timestamp: 0,
  toolsAdded: [{ name: 'tool_search', description: 'Search tools provided by the Bot', parameters: { type: 'object' } }],
};
const responseItem = {
  id: 'msg_1', type: 'message', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: 'Test OK', annotations: [] }],
};
const toolCall = {
  id: 'fc_1', call_id: 'call_1', type: 'function_call', name: 'tool_search', arguments: '{}', status: 'completed',
};
function sse(events: object[]) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
function completedToolCall() {
  return sse([
    { type: 'response.output_item.added', output_index: 0, item: { ...toolCall, arguments: '', status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item: toolCall },
    { type: 'response.completed', response: { id: 'res_1', status: 'completed', model: ref.modelId, output: [toolCall] } },
  ]);
}
function completedText() {
  return sse([
    { type: 'response.output_item.added', output_index: 0, item: { ...responseItem, content: [] } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'Test ' },
    { type: 'response.output_text.delta', output_index: 0, delta: 'OK' },
    { type: 'response.output_item.done', output_index: 0, item: responseItem },
    { type: 'response.completed', response: { id: 'res_1', status: 'completed', model: ref.modelId, output: [responseItem] } },
  ]);
}

test('catalog, default model and actual streaming preserve the subscription and OpenAI Key distinction', async () => {
  let inferenceRequests = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), 'https://api.openai.com/v1/responses');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), 'Bearer TEST_SUBSCRIPTION_ACCESS');
    assert.equal(headers.get('wrong-header'), null);
    const data = JSON.parse(String(init?.body));
    assert.equal(data.model, ref.modelId);
    assert.equal(data.store, false);
    assert.equal(data.stream, true);
    for (const field of ['max_output_tokens', 'temperature', 'prompt_cache_retention', 'previous_response_id', 'service_tier']) {
      assert.equal(data[field], undefined);
    }
    assert.equal(data.tools, undefined, 'SIWC forbids top-level flat functions');
    assert.ok(!data.input.some((item: { role?: string }) => item.role === 'system'));
    const [tools, instructions] = data.input;
    assert.equal(tools.type, 'additional_tools');
    assert.equal(tools.role, 'developer');
    assert.deepEqual(tools.tools.map((tool: { type: string; name: string }) => [tool.type, tool.name]), [['function', 'tool_search']]);
    assert.deepEqual(instructions, { role: 'developer', content: system.content });
    inferenceRequests++;
    if (inferenceRequests === 1) return completedToolCall();
    const call = data.input.find((item: { type?: string }) => item.type === 'function_call');
    const result = data.input.find((item: { type?: string }) => item.type === 'function_call_output');
    assert.equal(call.name, 'tool_search');
    assert.equal(result.call_id, call.call_id);
    assert.match(JSON.stringify(result.output), /Matched tool/);
    return completedText();
  };
  const mock = account(mockFetch);
  const service = new ProviderAuth(dir, { fetch: mock.fetch });
  const manager = new ModelManager(service);
  await manager.init();
  await mock.connect(service);
  assert.ok(manager.list().some((entry) => entry.provider === 'openai' && entry.id === ref.modelId));
  assert.ok(manager.list().some((entry) => entry.provider === 'opencode-go' && entry.id === 'grok-test'));
  assert.equal(manager.list().find((entry) => entry.provider === SUBSCRIPTION_PROVIDER)?.name, 'Account only model');
  assert.notEqual(manager.defaultModelRef()?.provider, SUBSCRIPTION_PROVIDER);
  assert.deepEqual(manager.resolve(ref), ref);
  assert.equal(manager.resolve({ provider: SUBSCRIPTION_PROVIDER, modelId: 'grok-test' }), undefined);
  assert.equal(manager.findModel({ provider: SUBSCRIPTION_PROVIDER, modelId: 'grok-test' }), undefined);
  const model = manager.models.getModel(ref.provider, ref.modelId)!;
  assert.equal(model?.api, 'openai-responses');
  assert.equal(model?.baseUrl, 'https://api.openai.com/v1');
  const first = await manager.models.completeSimple(model, { messages: [system, user] }, {
    apiKey: 'TEST_WRONG_CALLER_KEY', maxRetries: 4, maxTokens: 20, temperature: 0.2,
    headers: { 'wrong-header': 'value' }, samplingParams: { previous_response_id: 'injected' },
  });
  assert.equal(first.stopReason, 'toolUse');
  const block = first.content.find((content) => content.type === 'toolCall')!;
  assert.equal(block.name, 'tool_search');
  const result: ToolResultMessage = {
    role: 'toolResult', toolCallId: block.id, toolName: block.name, isError: false,
    content: [{ type: 'text', text: 'Matched tool' }], timestamp: Date.now(),
  };
  const events = manager.models.streamSimple(model, { messages: [system, user, first, result] });
  const deltas: string[] = [];
  for await (const event of events) if (event.type === 'text_delta') deltas.push(event.delta);
  assert.deepEqual(deltas, ['Test ', 'OK']);
  const reply = await events.result();
  assert.equal(reply.stopReason, 'stop');
  assert.equal(reply.provider, SUBSCRIPTION_PROVIDER);
  assert.equal(reply.model, ref.modelId);
  assert.equal(inferenceRequests, 2);
  assert.equal(fs.readFileSync(process.env.PI_MODELS_PATH!, 'utf8'), keyFile);
  await manager.reload();
  assert.ok(manager.models.getModel(ref.provider, ref.modelId));
  await service.stop();
});

test('a saved plan selection requires reauthorization after a restart without key fallback', async () => {
  const service = new ProviderAuth(dir, { fetch: async () => assert.fail('unexpected network request') });
  const manager = new ModelManager(service);
  await manager.init();
  assert.throws(() => manager.requireSubscriptionModel(ref), { code: 'reauthorization_required' });
  assert.equal(manager.resolve(ref), undefined);
  assert.equal(manager.findModel(ref), undefined);
  assert.equal(manager.models.getModel(ref.provider, ref.modelId), undefined);
  assert.equal(manager.findModel({ provider: 'openai', modelId: ref.modelId })?.provider, 'openai');
  await service.stop();
});

test('subscription limits and invalid credentials stay redacted, with no retries or fallback', async () => {
  let calls = 0;
  const mockFetch: typeof fetch = async () => {
    calls++;
    if (calls === 1) return sse([{ type: 'response.failed', response: {
      status: 'failed', error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'TEST_SUBSCRIPTION_ACCESS' },
    } }]);
    return Response.json({ error: 'TEST_SUBSCRIPTION_REFRESH' }, { status: 401 });
  };
  const mock = account(mockFetch);
  const service = new ProviderAuth(dir, { fetch: mock.fetch });
  const manager = new ModelManager(service);
  await manager.init();
  await mock.connect(service);
  const model = manager.models.getModel(ref.provider, ref.modelId)!;
  const chat = () => manager.models.completeSimple(model, { messages: [user] }, { maxRetries: 9 });
  const limited = await chat();
  assert.equal(limited.stopReason, 'error');
  assert.match(limited.errorMessage!, /用量已用完/);
  assert.doesNotMatch(JSON.stringify(limited), /TEST_SUBSCRIPTION/);
  assert.equal(calls, 1);
  const revoked = await chat();
  assert.equal(revoked.stopReason, 'error');
  assert.match(revoked.errorMessage!, /重新登录/);
  assert.doesNotMatch(JSON.stringify(revoked), /TEST_SUBSCRIPTION/);
  assert.equal(calls, 2);
  assert.equal(service.status('test').connection, 'reauthorization_required');
  assert.equal(manager.list().some((model) => model.provider === SUBSCRIPTION_PROVIDER), false);
  await service.stop();
});

test('an ordinary Bot message reaches the strict subscription endpoint with its built-in tools', async (t) => {
  let calls = 0;
  const mock = account(async (input, init) => {
    assert.equal(String(input), 'https://api.openai.com/v1/responses');
    const data = JSON.parse(String(init?.body));
    calls++;
    if (data.tools || data.input.some((item: { role?: string }) => item.role === 'system')) {
      return Response.json({ error: { code: 'subscription_sharing_unsupported_capability' } }, { status: 400 });
    }
    const first = data.input[0];
    assert.equal(first.type, 'additional_tools');
    assert.equal(first.role, 'developer');
    assert.ok(first.tools.some((tool: { type: string; name: string }) => tool.type === 'function' && tool.name === 'tool_search'));
    assert.ok(data.input.some((item: { role?: string; content?: unknown }) =>
      item.role === 'developer' && typeof item.content === 'string' && item.content.includes('Strict subscription Bot')));
    return completedText();
  });
  t.mock.method(globalThis, 'fetch', mock.fetch);
  const { app, platform } = await import('../src/server.js');
  t.after(() => platform.stop());
  await mock.connect(platform.providerAuth);
  const bot = platform.store.createBot({ name: 'Strict subscription Bot', model: ref, fallbackModel: `openai/${ref.modelId}` });
  const thread = String((await platform.ensureDmThread(bot.id)).id);
  const send = () => app.request(`http://localhost/api/bots/${bot.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: user.content }),
  });
  const res = await send();
  assert.equal(res.status, 200, await res.text());
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const { entries } = await platform.transcriptWindow(thread);
    const answer = entries.find((entry) => entry.role === 'assistant');
    if (answer) {
      assert.ok(!answer.error);
      assert.equal(answer.text, 'Test OK');
      assert.equal(calls, 1);
      await platform.providerAuth.disconnect('browser');
      const disconnected = await send();
      assert.equal(disconnected.status, 409);
      assert.equal((await disconnected.json()).code, 'reauthorization_required');
      assert.equal(calls, 1, 'the saved fallback and matching OpenAI key model are not invoked');
      return;
    }
    await delay(20);
  }
  assert.fail('the Bot did not receive the completed mock response');
});
