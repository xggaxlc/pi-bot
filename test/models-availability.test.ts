import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { createProvider } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AuthInteractionBridge } from '../src/runtime/auth-interaction.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'availability-'));
process.env.PI_BOT_DATA = path.join(root, 'data');
process.env.PI_MODELS_PATH = path.join(root, 'models.json');
process.env.PI_OFFLINE = '1';
const { ModelManager } = await import('../src/runtime/models.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('real runtime: explicit keyless catalog plus stored OAuth snapshot, refresh failure and reload ordering', async (t) => {
  const config = JSON.stringify({ providers: { local: {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', models: [{ id: 'local-model' }],
  } } });
  fs.writeFileSync(process.env.PI_MODELS_PATH!, config);
  const create = ModelRuntime.create.bind(ModelRuntime);
  const createMock = t.mock.method(ModelRuntime, 'create', async (options: Parameters<typeof ModelRuntime.create>[0]) => {
    const runtime = await create(options);
    runtime.registerNativeProvider(createProvider({
      id: 'mock-subscription',
      models: [{ id: 'mock-chat', name: 'Mock Chat', api: 'openai-completions', provider: 'mock-subscription',
        reasoning: false, input: ['text'], contextWindow: 4096, maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      api: {
        stream() { throw new Error('Unexpected inference'); },
        streamSimple() { throw new Error('Unexpected inference'); },
      },
      auth: { oauth: {
        name: 'Mock', isSubscription: true,
        async login() { return { type: 'oauth', access: 'mock-access', refresh: 'mock-refresh', expires: Date.now() + 3600000 }; },
        async refresh() { throw new Error('Unexpected network refresh'); },
        async toAuth(credential) { return { apiKey: credential.access }; },
      } },
    }));
    return runtime;
  });
  const manager = new ModelManager();
  await manager.init();
  const ids = () => manager.list().map(m => m.id);
  assert.deepEqual(ids(), ['local-model']);
  const bridge = new AuthInteractionBridge();
  await manager.models.login('mock-subscription', 'oauth', bridge);
  assert.deepEqual(ids(), ['local-model'], 'readers retain snapshot until explicit refresh');
  await manager.refreshAvailability();
  assert.deepEqual(ids(), ['local-model', 'mock-chat']);
  const returned = manager.list();
  returned.pop();
  assert.equal(manager.list().length, 2, 'caller cannot mutate snapshot');

  fs.unlinkSync(process.env.PI_MODELS_PATH!);
  assert.deepEqual(ids(), ['mock-chat'], 'missing config does not hide deliberately authenticated extras');
  fs.writeFileSync(process.env.PI_MODELS_PATH!, config);

  const version = manager.catalogVersion;
  const runtime = manager.models;
  const original = runtime.getAvailable.bind(runtime);
  const failure = t.mock.method(runtime, 'getAvailable', async () => { throw new Error('mock availability failure'); });
  await assert.rejects(manager.refreshAvailability(), /mock availability failure/);
  assert.equal(manager.catalogVersion, version);
  assert.deepEqual(ids(), ['local-model', 'mock-chat']);
  failure.mock.restore();

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const blocked = t.mock.method(runtime, 'getAvailable', async (...args: Parameters<typeof runtime.getAvailable>) => {
    await gate;
    return original(...args);
  });
  // Park the queue instead of watching it finish: with the earlier refresh still blocked, reload must
  // have done nothing yet. "It eventually finished" stays green when `updates.then(operation)` is dropped,
  // a create count and a published runtime do not.
  const drainQueue = async () => {
    for (let i = 0; i < 25; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const createsBeforeReload = createMock.mock.callCount();
  const refresh = manager.refreshAvailability();
  const reload = manager.reload();
  await drainQueue();
  assert.equal(
    createMock.mock.callCount(),
    createsBeforeReload,
    'reload must not build a runtime while an earlier refresh is still in flight',
  );
  assert.equal(
    manager.models,
    runtime,
    'reload must not publish its runtime while an earlier refresh is still in flight',
  );
  assert.equal(manager.catalogVersion, version, 'a refresh parked on the queue publishes no catalog version');
  release();
  await Promise.all([refresh, reload]);
  blocked.mock.restore();
  assert.equal(
    createMock.mock.callCount(),
    createsBeforeReload + 1,
    'the queued reload builds exactly one runtime once the earlier refresh settles',
  );
  assert.notEqual(manager.models, runtime);
  assert.equal(manager.catalogVersion, version + 2);
  assert.deepEqual(ids(), ['local-model', 'mock-chat']);
  const stable = manager.models;
  const stableVersion = manager.catalogVersion;
  const failedCandidate = t.mock.method(ModelRuntime, 'create', async (options: Parameters<typeof ModelRuntime.create>[0]) => {
    const candidate = await create(options);
    t.mock.method(candidate, 'listCredentials', async () => { throw new Error('mock candidate failure'); });
    return candidate;
  });
  await assert.rejects(manager.reload(), /mock candidate failure/);
  assert.equal(manager.models, stable);
  assert.equal(manager.catalogVersion, stableVersion);
  assert.deepEqual(ids(), ['local-model', 'mock-chat']);
  failedCandidate.mock.restore();
  await manager.models.logout('mock-subscription');
  assert.equal(manager.list().length, 2);
  await manager.refreshAvailability();
  assert.deepEqual(ids(), ['local-model']);
  assert.equal(fs.readFileSync(process.env.PI_MODELS_PATH!, 'utf8'), config);
  bridge.close();
});
