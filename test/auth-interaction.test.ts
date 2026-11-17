import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createProvider } from '@earendil-works/pi-ai';
import { AuthInteractionBridge } from '../src/runtime/auth-interaction.js';

test('isolated launcher drops inherited socket/agent/credential variables before module import', () => {
  const output = execFileSync(process.execPath, ['scripts/with-test-isolation.mjs', process.execPath, '-e', `
    const assert = require('node:assert/strict');
    assert.equal(process.env.PI_BOT_SUBSCRIPTION_SOCKET, undefined);
    assert.equal(process.env.SSH_AUTH_SOCK, undefined);
    assert.equal(process.env.OPENAI_API_KEY, undefined);
    assert.equal(process.env.PI_BOT_TEST, '1');
    for (const key of ['HOME', 'PI_BOT_DATA', 'PI_CODING_AGENT_DIR', 'TMPDIR']) {
      assert.ok(process.env[key].startsWith(process.cwd() + '/scratch/i-'));
    }
    console.log('isolated');
  `], { encoding: 'utf8', env: {
    ...process.env, PI_BOT_SUBSCRIPTION_SOCKET: '/nonexistent/must-not-connect.sock',
    SSH_AUTH_SOCK: '/nonexistent/agent.sock', OPENAI_API_KEY: 'mock-not-a-key',
  } });
  assert.equal(output.trim(), 'isolated');
});

for (const type of ['manual_code', 'text', 'secret', 'select'] as const) {
  test(`auth bridge: ${type}, single-use answer and no answer retention`, async () => {
    const bridge = new AuthInteractionBridge();
    const promise = bridge.prompt(type === 'select'
      ? { type, message: 'Choose', options: [{ id: 'answer', label: 'Answer' }] }
      : { type, message: 'Enter' });
    const snapshot = bridge.snapshot();
    const id = snapshot.prompt!.id;
    assert.equal(bridge.answer('stale', 'answer'), false);
    if (type === 'select') assert.equal(bridge.answer(id, 'invalid'), false);
    snapshot.prompt!.step.message = 'mutated';
    assert.notEqual(bridge.snapshot().prompt!.step.message, 'mutated');
    assert.equal(bridge.answer(id, 'answer'), true);
    assert.equal(await promise, 'answer');
    assert.equal(bridge.answer(id, 'answer'), false);
    assert.equal(bridge.snapshot().prompt, undefined);
    assert.ok(!JSON.stringify(bridge.snapshot()).includes('answer'));
    bridge.close();
  });
}

test('auth bridge: notifications, bounded history, detached snapshots, close clears sensitive UI data', () => {
  const bridge = new AuthInteractionBridge();
  bridge.notify({ type: 'auth_url', url: 'https://example.invalid/auth' });
  bridge.notify({ type: 'device_code', userCode: 'CODE', verificationUri: 'https://example.invalid/device' });
  bridge.notify({ type: 'info', message: 'Info', links: [{ url: 'https://example.invalid' }] });
  bridge.notify({ type: 'progress', message: 'Waiting' });
  assert.deepEqual(bridge.snapshot().events.map((event) => event.type), ['auth_url', 'device_code', 'info', 'progress']);
  bridge.snapshot().events.splice(0);
  assert.equal(bridge.snapshot().events.length, 4);
  for (let i = 0; i < 40; i++) bridge.notify({ type: 'progress', message: 'Waiting' });
  assert.equal(bridge.snapshot().events.length, 32);
  bridge.close();
  bridge.notify({ type: 'progress', message: 'Late' });
  assert.deepEqual(bridge.snapshot(), { closed: true, events: [] });
});

test('auth bridge: prompt cancellation does not cancel login; late answer cannot satisfy next prompt', async () => {
  const bridge = new AuthInteractionBridge();
  const controller = new AbortController();
  const promise = bridge.prompt({ type: 'manual_code', message: 'Code', signal: controller.signal });
  const oldId = bridge.snapshot().prompt!.id;
  const rejected = assert.rejects(promise, { name: 'AbortError' });
  controller.abort();
  await rejected;
  assert.equal(bridge.signal.aborted, false);
  const next = bridge.prompt({ type: 'secret', message: 'Next' });
  assert.equal(bridge.answer(oldId, 'late'), false);
  const cancelled = assert.rejects(next, { name: 'AbortError' });
  bridge.close();
  await cancelled;
  await assert.rejects(bridge.prompt({ type: 'text', message: 'Late' }), { name: 'AbortError' });
  bridge.close();
});

test('auth bridge: pre-aborted prompt and overlapping prompt are rejected without replacing active prompt', async () => {
  const bridge = new AuthInteractionBridge();
  await assert.rejects(bridge.prompt({ type: 'text', message: 'Aborted', signal: AbortSignal.abort() }), { name: 'AbortError' });
  const first = bridge.prompt({ type: 'text', message: 'First' });
  const id = bridge.snapshot().prompt!.id;
  await assert.rejects(bridge.prompt({ type: 'text', message: 'Second' }), /already pending/);
  bridge.answer(id, 'ok');
  assert.equal(await first, 'ok');
  bridge.close();
});

test('auth bridge drives actual ModelRuntime.login/logout with mock provider and isolated stores', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-bridge-'));
  try {
    const runtime = await ModelRuntime.create({
      modelsPath: path.join(dir, 'models.json'), authPath: path.join(dir, 'auth.json'),
      modelsStorePath: path.join(dir, 'models-store.json'), refreshOnCreate: false,
    });
    const bridge = new AuthInteractionBridge();
    let requested = false;
    runtime.registerNativeProvider(createProvider({
      id: 'mock-subscription', models: [],
      api: {
        stream() { throw new Error('Unexpected inference'); },
        streamSimple() { throw new Error('Unexpected inference'); },
      },
      auth: { oauth: {
        name: 'Mock', isSubscription: true,
        async login(interaction, options) {
          assert.equal(options?.agentName, 'pi-bot');
          interaction.notify({ type: 'info', message: 'Mock login' });
          requested = true;
          assert.equal(await interaction.prompt({ type: 'secret', message: 'Mock secret' }), 'mock-input');
          return { type: 'oauth', access: 'mock-access', refresh: 'mock-refresh', expires: Date.now() + 3600000 };
        },
        async refresh() { throw new Error('Unexpected refresh'); },
        async toAuth(credential) { return { apiKey: credential.access }; },
      } },
    }));
    const login = runtime.login('mock-subscription', 'oauth', bridge, { agentName: 'pi-bot' });
    // Credential operations are queued asynchronously; no timers/network needed.
    for (let i = 0; i < 100 && !requested; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(requested);
    bridge.answer(bridge.snapshot().prompt!.id, 'mock-input');
    await login; // The returned credential must not be sent to Web clients.
    bridge.close();
    assert.equal((await runtime.checkAuth('mock-subscription'))?.type, 'oauth');
    assert.equal((fs.statSync(path.join(dir, 'auth.json')).mode & 0o777), 0o600);
    assert.ok(!JSON.stringify(bridge.snapshot()).includes('mock-'));
    await runtime.logout('mock-subscription');
    assert.equal(await runtime.checkAuth('mock-subscription'), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
