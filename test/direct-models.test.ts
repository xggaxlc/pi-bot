import './helpers/hermetic-models.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { connectModels, DirectConnection, DIRECT } from '../src/runtime/direct-models.js';
import type { guardedFetch } from '../src/security/net-guard.js';

test('direct account discovery, native routing, unknown capabilities, stale retention and logout isolation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-'));
  const previous = globalThis.fetch;
  try {
    async function runtime(name: string, credential: object) {
      const dir = path.join(root, name); fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'models.json'), '{}');
      fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ openai: credential }));
      return ModelRuntime.create({ modelsPath: path.join(dir, 'models.json'), authPath: path.join(dir, 'auth.json'), modelsStorePath: path.join(dir, 'store.json') });
    }
    const base = await runtime('key', { type: 'api_key', key: 'fixture-key' });
    const direct = await runtime('sub', { type: 'oauth', access: 'fixture-direct', refresh: 'fixture-refresh', expires: Date.now() + 3600000, scopes: ['chatgpt.tokens.use.direct'], clientId: 'fixture-client' });
    const model = direct.getModels('openai').find(m => m.api === 'openai-responses')!;
    let fail = false;
    let calls = 0;
    const connection = new DirectConnection(direct, (async (url, options) => {
      calls++;
      assert.equal(url, 'https://api.openai.com/v1/models');
      assert.equal(options?.maxHops, 0);
      assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer fixture-direct');
      if (fail) return { ok: false, error: 'fixture-private' };
      return { ok: true, body: JSON.stringify({ models: [{ slug: model.id, display_name: model.name }, { slug: 'future/id exact', display_name: 'Future' }] }) };
    }) as typeof guardedFetch);
    const models = connectModels(base, connection);
    assert.equal(models.getProvider(DIRECT)?.id, DIRECT);
    await connection.refresh();
    assert.equal(connection.status, 'available');
    assert.equal(connection.entries[1].selectable, false);
    assert.equal(models.getModel(DIRECT, 'future/id exact'), undefined);
    const routed = models.getModel(DIRECT, model.id)!;
    assert.equal(routed.provider, DIRECT);
    assert.equal(models.getModelOfType('chat', DIRECT, model.id)?.provider, DIRECT);
    assert(models.getModelsOfType('chat', DIRECT).every(m => m.provider === DIRECT));
    assert(models.getProvider(DIRECT)!.getModels().every(m => m.provider === DIRECT));
    assert(models.getProvider(DIRECT)!.getAllModels!().every(m => m.provider === DIRECT));
    assert.equal(direct.getModel('openai', model.id)?.provider, 'openai');
    assert.equal((await models.getAuth(DIRECT))?.auth.apiKey, 'fixture-direct');
    assert.equal((await models.getAuth('openai'))?.auth.apiKey, 'fixture-key');
    const requests: string[] = [];
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.url, 'https://api.openai.com/v1/responses');
      const body = await request.json() as { model: string };
      assert.equal(body.model, model.id);
      requests.push(request.headers.get('authorization')!);
      return new Response('data: {"type":"response.completed","response":{"id":"fixture","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    };
    const context = { messages: [{ role: 'user' as const, content: 'fixture', timestamp: 0 }] };
    const [a, b] = await Promise.all([
      models.completeSimple(routed, context, { transport: 'sse', maxRetries: 0 }),
      models.completeSimple(base.getModel('openai', model.id)!, context, { transport: 'sse', maxRetries: 0 }),
    ]);
    assert.equal(a.provider, DIRECT); assert.equal(b.provider, 'openai');
    assert.deepEqual(requests.sort(), ['Bearer fixture-direct', 'Bearer fixture-key']);
    const providerStream = models.getProvider(DIRECT)!.streamSimple(routed, context, { transport: 'sse', maxRetries: 0 });
    for await (const event of providerStream) if (event.type === 'done') assert.equal(event.message.provider, DIRECT);
    assert.equal(requests.at(-1), 'Bearer fixture-direct');
    fail = true; await connection.refresh();
    assert.equal(connection.status, 'stale'); assert.equal(connection.entries.length, 2);
    connection.clear(); await models.logout(DIRECT);
    await connection.refresh(); assert.equal(calls, 2);
    assert.equal(await models.getAuth(DIRECT), undefined);
    assert.throws(() => models.completeSimple(routed, context), /不会改用/);
    assert.equal((await models.getAuth('openai'))?.auth.apiKey, 'fixture-key');
  } finally { globalThis.fetch = previous; fs.rmSync(root, { recursive: true, force: true }); }
});

test('DirectConnection picks up dynamically refreshed native models without restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-dyn-'));
  try {
    fs.writeFileSync(path.join(root, 'models.json'), '{}');
    fs.writeFileSync(path.join(root, 'auth.json'), JSON.stringify({
      openai: { type: 'oauth', access: 'fixture-direct', refresh: 'fixture-refresh', expires: Date.now() + 3600000, scopes: ['chatgpt.tokens.use.direct'], clientId: 'fixture-client' },
    }));
    const direct = await ModelRuntime.create({ modelsPath: path.join(root, 'models.json'), authPath: path.join(root, 'auth.json'), modelsStorePath: path.join(root, 'store.json') });
    const sample = direct.getModels('openai').find(m => m.api === 'openai-responses')!;
    const connection = new DirectConnection(direct, (async () => ({
      ok: true,
      body: JSON.stringify({ models: [{ slug: sample.id, display_name: sample.name }, { slug: 'gpt-6.2-dynamic-test', display_name: 'GPT-6.2 Dynamic' }] }),
    })) as typeof guardedFetch);
    await connection.refresh();
    assert.equal(connection.entries.find(e => e.id === 'gpt-6.2-dynamic-test')?.selectable, false);
    const native = (connection as unknown as { native: { getModels: () => (typeof sample)[] } }).native;
    const orig = native.getModels.bind(native);
    native.getModels = () => [...orig(), { ...sample, id: 'gpt-6.2-dynamic-test', name: 'GPT-6.2 Dynamic' }];
    await connection.refresh();
    assert.equal(connection.entries.find(e => e.id === 'gpt-6.2-dynamic-test')?.selectable, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('connectModels.refresh does not mark unconnected DirectConnection as stale', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-unconn-'));
  try {
    fs.writeFileSync(path.join(root, 'models.json'), '{}');
    const base = await ModelRuntime.create({ modelsPath: path.join(root, 'models.json'), authPath: path.join(root, 'base-auth.json'), modelsStorePath: path.join(root, 'base-store.json') });
    const direct = await ModelRuntime.create({ modelsPath: path.join(root, 'models.json'), authPath: path.join(root, 'direct-auth.json'), modelsStorePath: path.join(root, 'direct-store.json') });
    const connection = new DirectConnection(direct, (async () => { throw new Error('must not call network when unconnected'); }) as typeof guardedFetch);
    const models = connectModels(base, connection);
    await models.refresh({ allowNetwork: true, providers: [DIRECT] });
    assert.equal(connection.status, 'empty');
    await connection.refresh();
    assert.equal(connection.status, 'empty');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('connectModels.dispose() disposes both base and direct runtimes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-dispose-'));
  try {
    fs.writeFileSync(path.join(root, 'models.json'), '{}');
    const base = await ModelRuntime.create({ modelsPath: path.join(root, 'models.json'), authPath: path.join(root, 'base-auth.json'), modelsStorePath: path.join(root, 'base-store.json') });
    const direct = await ModelRuntime.create({ modelsPath: path.join(root, 'models.json'), authPath: path.join(root, 'direct-auth.json'), modelsStorePath: path.join(root, 'direct-store.json') });
    let baseDisposed = 0;
    let directDisposed = 0;
    const origBaseDispose = base.dispose.bind(base);
    const origDirectDispose = direct.dispose.bind(direct);
    base.dispose = async () => { baseDisposed += 1; await origBaseDispose(); };
    direct.dispose = async () => { directDisposed += 1; await origDirectDispose(); };

    const connection = new DirectConnection(direct);
    const connected = connectModels(base, connection);
    await connected.dispose();
    assert.equal(baseDisposed, 1);
    assert.equal(directDisposed, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('connectModels.dispose() still settles direct.dispose() when base.dispose() rejects', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-dispose-err-'));
  try {
    fs.writeFileSync(path.join(root, 'models.json'), '{}');
    const base = await ModelRuntime.create({ modelsPath: path.join(root, 'models.json'), authPath: path.join(root, 'base-auth.json'), modelsStorePath: path.join(root, 'base-store.json') });
    const direct = await ModelRuntime.create({ modelsPath: path.join(root, 'models.json'), authPath: path.join(root, 'direct-auth.json'), modelsStorePath: path.join(root, 'direct-store.json') });
    const origBaseDispose = base.dispose.bind(base);
    const origDirectDispose = direct.dispose.bind(direct);
    let directSettled = false;
    base.dispose = async () => {
      await origBaseDispose();
      throw new Error('base dispose failure');
    };
    direct.dispose = async () => {
      await new Promise((r) => setTimeout(r, 20));
      await origDirectDispose();
      directSettled = true;
    };

    const connection = new DirectConnection(direct);
    const connected = connectModels(base, connection);
    await assert.rejects(() => connected.dispose(), /base dispose failure/);
    assert.equal(directSettled, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
