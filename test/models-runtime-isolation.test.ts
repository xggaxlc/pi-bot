import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'model-isolation-'));
process.env.PI_BOT_DATA = path.join(root, 'data');
process.env.PI_CODING_AGENT_DIR = path.join(root, 'cli');
process.env.PI_MODELS_PATH = path.join(root, 'config', 'models.json');
process.env.PI_OFFLINE = '1';
const { ModelManager } = await import('../src/runtime/models.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));
const modelsPath = process.env.PI_MODELS_PATH;
const cli = process.env.PI_CODING_AGENT_DIR;
fs.mkdirSync(cli, { recursive: true });
fs.mkdirSync(path.dirname(modelsPath), { recursive: true });
const sentinel = JSON.stringify({ openai: { type: 'api_key', key: 'mock-cli-only' } });
fs.writeFileSync(path.join(cli, 'auth.json'), sentinel);
fs.writeFileSync(path.join(cli, 'models.json'), JSON.stringify({ providers: {
  'cli-only': { api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'mock-cli-config', models: [{ id: 'cli-only' }] },
} }));
const writeConfig = (id: string) => fs.writeFileSync(modelsPath, JSON.stringify({ providers: {
  local: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'mock-config-key', models: [{ id }] },
} }));

test('real runtime isolates credentials and cache while preserving configured API keys and reload', async () => {
  writeConfig('first');
  const manager = new ModelManager();
  await manager.init();
  assert.equal(await manager.models.checkAuth('openai'), undefined, 'must not inherit CLI auth');
  assert.ok(await manager.models.checkAuth('local'), 'models.json API keys remain usable');
  assert.deepEqual(manager.list().map(m => m.id), ['first']);
  await manager.models.login('openai', 'api_key', { prompt: async () => 'mock-instance-only', notify: () => {} });
  const authPath = path.join(process.env.PI_BOT_DATA!, 'model-runtime', 'auth.json');
  assert.equal(JSON.parse(fs.readFileSync(authPath, 'utf8')).openai.key, 'mock-instance-only');
  assert.equal(fs.statSync(authPath).mode & 0o777, 0o600, 'instance auth.json must be 0600');
  assert.equal(fs.statSync(path.dirname(authPath)).mode & 0o777, 0o700, 'instance auth dir must be 0700');
  assert.ok(fs.existsSync(path.join(process.env.PI_BOT_DATA!, 'model-runtime', 'models-store.json')));
  assert.equal(fs.existsSync(path.join(path.dirname(modelsPath), 'models-store.json')), false);
  assert.equal(fs.readFileSync(path.join(cli, 'auth.json'), 'utf8'), sentinel);
  writeConfig('second');
  await manager.reload();
  assert.deepEqual(manager.list().filter(m => m.provider === 'local').map(m => m.id), ['second']);
  assert.ok(manager.list().some(m => m.provider === 'openai'), 'stored instance login extends configured catalog');
  assert.ok(await manager.models.checkAuth('openai'), 'reload reuses instance credentials');
  assert.equal(manager.catalogVersion, 2);
  await manager.models.logout('openai');
});

test('missing config plus incidental environment credentials never lists the builtin catalog', async () => {
  fs.rmSync(modelsPath, { force: true });
  process.env.ANTHROPIC_API_KEY = 'mock-environment-only';
  try {
    const manager = new ModelManager();
    await manager.init();
    assert.deepEqual(manager.list(), []);
    assert.equal(manager.defaultModelRef(), undefined);
    assert.equal(manager.models.getModel('cli-only', 'cli-only'), undefined);
  } finally { delete process.env.ANTHROPIC_API_KEY; }
});

test('custom no-key providers remain listed independently of authenticated availability', async () => {
  fs.writeFileSync(modelsPath, JSON.stringify({ providers: {
    local: { api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', models: [{ id: 'no-key' }] },
  } }));
  const manager = new ModelManager();
  await manager.init();
  assert.equal(await manager.models.checkAuth('local'), undefined);
  assert.deepEqual(manager.list().map(m => m.id), ['no-key']);
  assert.deepEqual(await manager.models.getAvailable('local'), []);
});

test('initial recovery and failed reload never fall back to implicit CLI paths', async (t) => {
  writeConfig('stable');
  const create = ModelRuntime.create.bind(ModelRuntime);
  const calls: Parameters<typeof ModelRuntime.create>[0][] = [];
  let fail = true;
  t.mock.method(ModelRuntime, 'create', async (options: Parameters<typeof ModelRuntime.create>[0]) => {
    calls.push(options);
    if (fail) { fail = false; throw new Error('mock creation failure'); }
    return create(options);
  });
  const manager = new ModelManager();
  await manager.init();
  assert.equal(calls.length, 3, 'recovered base plus independent direct runtime');
  assert.equal(calls[1]?.modelsPath, null, 'recovery must explicitly disable config loading');
  assert.equal(manager.models.getModel('cli-only', 'cli-only'), undefined);
  await manager.reload();
  const runtime = manager.models;
  const version = manager.catalogVersion;
  fail = true;
  await assert.rejects(manager.reload(), /mock creation failure/);
  assert.equal(manager.models, runtime);
  assert.equal(manager.catalogVersion, version);
  assert.deepEqual(manager.list().map(m => m.id), ['stable']);
  for (const options of calls) {
    const scope = options?.authPath?.includes(`${path.sep}direct${path.sep}`) ? 'direct' : '';
    assert.equal(options?.authPath, path.join(process.env.PI_BOT_DATA!, 'model-runtime', scope, 'auth.json'));
    assert.equal(options?.modelsStorePath, path.join(process.env.PI_BOT_DATA!, 'model-runtime', scope, 'models-store.json'));
    assert.notEqual(options?.modelsPath, undefined);
  }
});

test('reload disposes retired base and direct runtimes on success and failed candidates on error', async (t) => {
  writeConfig('dispose-v1');
  const create = ModelRuntime.create.bind(ModelRuntime);
  const created: Array<{ label: string; disposed: number }> = [];
  let seq = 0;
  t.mock.method(ModelRuntime, 'create', async (options: Parameters<typeof ModelRuntime.create>[0]) => {
    const instance = await create(options);
    const label = options?.authPath?.includes(`${path.sep}direct${path.sep}`) ? `direct-${seq}` : `base-${seq}`;
    if (!label.startsWith('direct-')) seq += 1;
    const record = { label, disposed: 0 };
    created.push(record);
    const origDispose = instance.dispose.bind(instance);
    instance.dispose = async () => {
      record.disposed += 1;
      await origDispose();
    };
    return instance;
  });

  const manager = new ModelManager();
  await manager.init();
  assert.equal(created.length, 2);
  assert.deepEqual(created.map((r) => r.disposed), [0, 0]);

  writeConfig('dispose-v2');
  await manager.reload();
  assert.equal(created.length, 4);
  assert.deepEqual(created.map((r) => r.disposed), [1, 1, 0, 0], 'reload must dispose both old runtimes only');

  // Force authenticatedCatalog() to throw on the candidate runtime during reload.
  const origListCredentials = ModelRuntime.prototype.listCredentials;
  let failCandidateList = true;
  t.mock.method(ModelRuntime.prototype, 'listCredentials', async function (this: ModelRuntime, options?: Parameters<ModelRuntime['listCredentials']>[0]) {
    if (failCandidateList) {
      failCandidateList = false;
      throw new Error('candidate listCredentials failure');
    }
    return origListCredentials.call(this, options);
  });
  await assert.rejects(manager.reload(), /candidate listCredentials failure/);
  assert.equal(created.length, 6);
  assert.deepEqual(
    created.map((r) => r.disposed),
    [1, 1, 0, 0, 1, 1],
    'failed reload must keep active runtimes live and dispose both failed candidates',
  );

  // manager.dispose() disposes active base + direct and is idempotent.
  await manager.dispose();
  assert.deepEqual(created.map((r) => r.disposed), [1, 1, 1, 1, 1, 1]);
  await manager.dispose();
  assert.deepEqual(created.map((r) => r.disposed), [1, 1, 1, 1, 1, 1]);
});

test('concurrent dispose() awaits settlement and post-dispose refresh/sync no-op cleanly', async (t) => {
  writeConfig('dispose-race');
  const create = ModelRuntime.create.bind(ModelRuntime);
  let releaseDispose!: () => void;
  const disposeGate = new Promise<void>((resolve) => { releaseDispose = resolve; });
  let baseSettled = false;
  t.mock.method(ModelRuntime, 'create', async (options: Parameters<typeof ModelRuntime.create>[0]) => {
    const instance = await create(options);
    if (!options?.authPath?.includes(`${path.sep}direct${path.sep}`)) {
      const origDispose = instance.dispose.bind(instance);
      instance.dispose = async () => {
        await disposeGate;
        await origDispose();
        baseSettled = true;
      };
    }
    return instance;
  });

  const manager = new ModelManager();
  await manager.init();
  const d1 = manager.dispose();
  const d2 = manager.dispose();
  let d2Done = false;
  void d2.then(() => { d2Done = true; });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(d2Done, false, 'concurrent dispose() must wait for first dispose to settle');
  releaseDispose();
  await Promise.all([d1, d2]);
  assert.equal(baseSettled, true);
  assert.equal(d2Done, true);

  await manager.refreshDirect();
  assert.deepEqual(await manager.syncRemoteCatalogs(), { modelCount: 0 });
});

/** Serves one OpenAI-compatible answer per request. */
async function startAnswerServer(): Promise<{ baseUrl: string; close: () => void }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, close: () => { server.closeAllConnections(); server.close(); } };
}

/** Hold the first base runtime's getAuth() until `release()`, as a slow OAuth refresh does. */
function gateFirstBaseAuth(t: TestContext) {
  const create = ModelRuntime.create.bind(ModelRuntime);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const state = { entered: false, disposed: false, release: () => release() };
  let gated = false;
  t.mock.method(ModelRuntime, 'create', async (options: Parameters<typeof ModelRuntime.create>[0]) => {
    const instance = await create(options);
    if (gated || options?.authPath?.includes(`${path.sep}direct${path.sep}`)) return instance;
    gated = true;
    const getAuth = instance.getAuth.bind(instance) as (...args: unknown[]) => ReturnType<ModelRuntime['getAuth']>;
    instance.getAuth = (async (...args: unknown[]) => {
      state.entered = true;
      await gate;
      return getAuth(...args);
    }) as ModelRuntime['getAuth'];
    const dispose = instance.dispose.bind(instance);
    instance.dispose = async () => { state.disposed = true; await dispose(); };
    return instance;
  });
  return state;
}

const writeServerConfig = (baseUrl: string) => fs.writeFileSync(modelsPath, JSON.stringify({ providers: {
  local: { api: 'openai-completions', baseUrl, apiKey: 'mock-config-key', models: [{ id: 'm' }] },
} }));
const userTurn = { messages: [{ role: 'user' as const, content: 'hi', timestamp: 1 }] };

test('reload lets a request that is still resolving auth on the old runtime finish', async (t) => {
  const server = await startAnswerServer();
  try {
    writeServerConfig(server.baseUrl);
    const old = gateFirstBaseAuth(t);
    const manager = new ModelManager();
    await manager.init();
    const before = manager.models;
    const answer = before.completeSimple(before.getModel('local', 'm')!, userTurn, { maxRetries: 0 });
    while (!old.entered) await new Promise((r) => setImmediate(r));

    const reloading = manager.reload();
    while (manager.models === before) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(old.disposed, false, 'the retired runtime must outlive the auth resolution in flight');
    old.release();
    const message = await answer;
    assert.equal(message.stopReason, 'stop', message.errorMessage);
    await reloading;
    assert.equal(old.disposed, true, 'and is disposed once that settled');
    await manager.dispose();
  } finally { server.close(); }
});

test('shutdown does not wait for a retired runtime to drain', async (t) => {
  const server = await startAnswerServer();
  try {
    writeServerConfig(server.baseUrl);
    const old = gateFirstBaseAuth(t);
    const manager = new ModelManager();
    await manager.init();
    const before = manager.models;
    const answer = before.completeSimple(before.getModel('local', 'm')!, userTurn, { maxRetries: 0 });
    while (!old.entered) await new Promise((r) => setImmediate(r));
    const reloading = manager.reload();
    while (manager.models === before) await new Promise((r) => setImmediate(r));

    await manager.dispose();
    assert.equal(old.disposed, true, 'dispose() must cover the runtime that is still draining');
    await reloading;
    old.release();
    assert.equal((await answer).stopReason, 'error');
  } finally { server.close(); }
});
