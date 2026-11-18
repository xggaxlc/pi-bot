import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createProvider, type ProviderAuthInteraction } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AuthSessionService } from '../src/runtime/auth-session.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-session-'));
process.env.PI_BOT_DATA = path.join(root, 'data');
process.env.PI_MODELS_PATH = path.join(root, 'models.json');
process.env.PI_OFFLINE = '1';
fs.writeFileSync(process.env.PI_MODELS_PATH, '{"providers":{}}');
const { ModelManager } = await import('../src/runtime/models.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));
const credential = { type: 'oauth' as const, access: 'NEVER_PUBLIC_ACCESS', refresh: 'NEVER_PUBLIC_REFRESH', expires: Date.now() + 3600000 };
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Mock authorization did not settle');
    await delay(1);
  }
}

test('authorization service drives real runtime, owns lifecycle and fails closed', async (t) => {
  let login = async (interaction: ProviderAuthInteraction) => {
    const value = await interaction.prompt({ type: 'secret', message: 'Secret' });
    assert.equal(value, 'NEVER_PUBLIC_ANSWER');
    return credential;
  };
  const create = ModelRuntime.create.bind(ModelRuntime);
  const createMock = t.mock.method(ModelRuntime, 'create', async (options: Parameters<typeof ModelRuntime.create>[0]) => {
    const runtime = await create(options);
    runtime.registerNativeProvider(createProvider({
      id: 'mock-auth',
      models: [{ id: 'mock-chat', api: 'openai-completions', provider: 'mock-auth', reasoning: false,
        input: ['text'], contextWindow: 4096, maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      api: { stream() { throw new Error('Unexpected inference'); }, streamSimple() { throw new Error('Unexpected inference'); } },
      auth: { oauth: { name: 'Mock', isSubscription: true, login: interaction => login(interaction),
        async refresh() { throw new Error('Unexpected network'); },
        async toAuth(c) { return { apiKey: c.access }; } } },
    }));
    return runtime;
  });
  const manager = new ModelManager();
  await manager.init();
  const service = new AuthSessionService(manager);
  const owner = Object.freeze({});
  const other = Object.freeze({});
  const id = service.start(owner, 'mock-auth', 'oauth');
  await until(() => !!service.snapshot(owner, id)?.interaction.prompt);
  const step = service.snapshot(owner, id)!.interaction.prompt!;
  assert.equal(service.snapshot(other, id), undefined);
  assert.equal(service.answer(other, id, step.id, 'NEVER_PUBLIC_ANSWER'), false);
  assert.equal(service.cancel(other, id), false);
  assert.throws(() => service.start(other, 'mock-auth', 'oauth'), /already in progress/);
  assert.equal(service.answer(owner, id, 'wrong-step', 'NEVER_PUBLIC_ANSWER'), false);
  assert.equal(service.answer(owner, id, step.id, 'NEVER_PUBLIC_ANSWER'), true);
  assert.equal(service.answer(owner, id, step.id, 'NEVER_PUBLIC_ANSWER'), false);
  await until(() => service.snapshot(owner, id)?.state === 'succeeded');
  assert.deepEqual(manager.list().map(m => m.id), ['mock-chat']);
  assert.doesNotMatch(JSON.stringify(service.snapshot(owner, id)), /NEVER_PUBLIC/);
  assert.deepEqual(service.snapshot(owner, id)!.interaction, { closed: true, events: [] });
  await manager.logout('mock-auth');
  assert.deepEqual(manager.list(), []);

  // Park at the runtime boundary, not inside provider.login: pi-ai itself races provider promises
  // with abort and fences late credentials. A runtime promise that is still settling (e.g. a store
  // mutation) must keep our queue occupied even after the UI has closed.
  let release!: () => void;
  let entered = false;
  const parkedLogin = t.mock.method(manager.models, 'login', async () => {
    entered = true;
    await new Promise<void>(r => { release = r; });
    return credential;
  });
  const slow = service.start(owner, 'mock-auth', 'oauth');
  await until(() => entered);
  assert.equal(service.snapshot(owner, id), undefined, 'previous handles discarded');
  assert.equal(service.cancel(owner, slow), true);
  assert.equal(service.snapshot(owner, slow)!.state, 'cancelled');
  assert.throws(() => service.start(owner, 'mock-auth', 'oauth'), /already in progress/);
  const previous = manager.models;
  const count = createMock.mock.callCount();
  const reload = manager.reload();
  await delay(10);
  assert.equal(manager.models, previous);
  assert.equal(createMock.mock.callCount(), count, 'reload must not even create a candidate during login');
  release();
  await reload;
  parkedLogin.mock.restore();
  assert.notEqual(manager.models, previous);
  assert.equal(service.snapshot(owner, slow)!.state, 'cancelled');
  await manager.logout('mock-auth');

  // Actual pi-ai provider ignores abort and resolves late. Its credential must never be stored.
  entered = false;
  login = async () => {
    entered = true;
    await new Promise<void>(r => { release = r; });
    return credential;
  };
  const lateProvider = service.start(owner, 'mock-auth', 'oauth');
  await until(() => entered);
  assert.equal(service.cancel(owner, lateProvider), true);
  await manager.reload(); // real runtime abort has settled, unlike the parked runtime above
  release();
  await delay(10);
  await manager.reload();
  assert.deepEqual(manager.list(), [], 'late provider credential must not resurrect authorization');
  assert.equal(service.snapshot(owner, lateProvider)!.state, 'cancelled');

  login = async interaction => {
    await interaction.prompt({ type: 'text', message: 'Waiting' });
    return credential;
  };
  const expiring = new AuthSessionService(manager, 30);
  const expired = expiring.start(owner, 'mock-auth', 'oauth');
  await until(() => expiring.snapshot(owner, expired)?.state === 'expired');
  await manager.reload();
  assert.deepEqual(manager.list(), []);
  assert.equal(expiring.answer(owner, expired, 'late', 'NEVER_PUBLIC_ANSWER'), false);

  login = async (interaction) => {
    interaction.notify({ type: 'device_code', userCode: 'EPHEMERAL_CODE', verificationUri: 'https://example.invalid' });
    throw new Error('NEVER_PUBLIC_ACCESS raw provider error');
  };
  const failed = service.start(owner, 'mock-auth', 'oauth');
  await until(() => service.snapshot(owner, failed)?.state === 'failed');
  assert.doesNotMatch(JSON.stringify(service.snapshot(owner, failed)), /NEVER_PUBLIC|EPHEMERAL_CODE/);
  assert.deepEqual(service.snapshot(owner, failed)!.interaction, { closed: true, events: [] });
  await manager.reload(); // rejected login did not poison the queue

  // Resolve runtime only when login gets its queue turn, not at start/constructor time.
  login = async () => credential;
  const oldRuntime = manager.models;
  const staleLogin = t.mock.method(oldRuntime, 'login', async () => { throw new Error('Stale runtime'); });
  const beforeLogin = manager.reload();
  const current = service.start(owner, 'mock-auth', 'oauth');
  await beforeLogin;
  await until(() => service.snapshot(owner, current)?.state === 'succeeded');
  assert.equal(staleLogin.mock.callCount(), 0);
  assert.deepEqual(manager.list().map(m => m.id), ['mock-chat']);

  // Credentials changed but availability synchronization fails: remove authenticated extras,
  // never report login success or leak CredentialSynchronizationError. No API key fallback.
  const unavailable = t.mock.method(manager.models, 'getAvailable', async () => { throw new Error('NEVER_PUBLIC_REFRESH'); });
  const broken = service.start(owner, 'mock-auth', 'oauth');
  await until(() => service.snapshot(owner, broken)?.state === 'failed');
  assert.deepEqual(manager.list(), []);
  assert.doesNotMatch(JSON.stringify(service.snapshot(owner, broken)), /NEVER_PUBLIC/);
  unavailable.mock.restore();
  await manager.logout('mock-auth');
  await manager.reload();
  assert.deepEqual(manager.list(), []);
});
