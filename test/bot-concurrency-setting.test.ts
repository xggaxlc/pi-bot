import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// In-process server + throwaway data dir; no listener, no network.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-concurrency-test-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { writeGlobalSettings } = await import('../src/domain/settings.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('GET and PUT /api/bots/:id/settings for runtime.concurrency override and reset', async () => {
  const botA = platform.store.createBot({ name: 'BotA' });
  const botB = platform.store.createBot({ name: 'BotB' });

  // 1. Initial GET: defaults is 2, no overrides, inherits default
  const getInitial = await app.request(`/api/bots/${botA.id}/settings`);
  assert.equal(getInitial.status, 200);
  const initialBody = (await getInitial.json()) as {
    values: Record<string, unknown>;
    overrides: Record<string, unknown>;
    defaults?: Record<string, unknown>;
    sources: Record<string, string>;
  };
  assert.equal(initialBody.values['runtime.concurrency'], 2);
  assert.equal(initialBody.defaults?.['runtime.concurrency'], 2);
  assert.equal(initialBody.overrides['runtime.concurrency'], undefined);
  assert.equal(initialBody.sources['runtime.concurrency'], 'default');

  // 2. PUT override: set concurrency to 5
  const putOverride = await app.request(`/api/bots/${botA.id}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ overrides: { 'runtime.concurrency': 5 } }),
  });
  assert.equal(putOverride.status, 200);
  const overrideBody = (await putOverride.json()) as {
    values: Record<string, unknown>;
    overrides: Record<string, unknown>;
    defaults?: Record<string, unknown>;
    sources: Record<string, string>;
  };
  assert.equal(overrideBody.values['runtime.concurrency'], 5);
  assert.equal(overrideBody.overrides['runtime.concurrency'], 5);
  assert.equal(overrideBody.sources['runtime.concurrency'], 'bot');
  assert.equal(overrideBody.defaults?.['runtime.concurrency'], 2);

  // Re-read botA via GET: persistent
  const getOverridden = await app.request(`/api/bots/${botA.id}/settings`);
  assert.equal(getOverridden.status, 200);
  const reReadBody = (await getOverridden.json()) as {
    values: Record<string, unknown>;
    overrides: Record<string, unknown>;
    defaults?: Record<string, unknown>;
    sources: Record<string, string>;
  };
  assert.equal(reReadBody.values['runtime.concurrency'], 5);
  assert.equal(reReadBody.overrides['runtime.concurrency'], 5);
  assert.equal(reReadBody.sources['runtime.concurrency'], 'bot');

  // 3. Change global settings: concurrency becomes 4
  writeGlobalSettings({ 'runtime.concurrency': 4 });

  // BotA still has override 5, but defaults reflects global 4
  const getBotAAfterGlobal = await app.request(`/api/bots/${botA.id}/settings`);
  assert.equal(getBotAAfterGlobal.status, 200);
  const botABodyAfterGlobal = (await getBotAAfterGlobal.json()) as {
    values: Record<string, unknown>;
    overrides: Record<string, unknown>;
    defaults?: Record<string, unknown>;
    sources: Record<string, string>;
  };
  assert.equal(botABodyAfterGlobal.values['runtime.concurrency'], 5);
  assert.equal(botABodyAfterGlobal.defaults?.['runtime.concurrency'], 4);
  assert.equal(botABodyAfterGlobal.sources['runtime.concurrency'], 'bot');

  // BotB (no override) now follows global 4
  const getBotB = await app.request(`/api/bots/${botB.id}/settings`);
  assert.equal(getBotB.status, 200);
  const botBBody = (await getBotB.json()) as {
    values: Record<string, unknown>;
    overrides: Record<string, unknown>;
    defaults?: Record<string, unknown>;
    sources: Record<string, string>;
  };
  assert.equal(botBBody.values['runtime.concurrency'], 4);
  assert.equal(botBBody.defaults?.['runtime.concurrency'], 4);
  assert.equal(botBBody.overrides['runtime.concurrency'], undefined);
  assert.equal(botBBody.sources['runtime.concurrency'], 'global');

  // 4. Reset override: pass null to clear runtime.concurrency override on botA
  const putReset = await app.request(`/api/bots/${botA.id}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ overrides: { 'runtime.concurrency': null } }),
  });
  assert.equal(putReset.status, 200);
  const resetBody = (await putReset.json()) as {
    values: Record<string, unknown>;
    overrides: Record<string, unknown>;
    defaults?: Record<string, unknown>;
    sources: Record<string, string>;
  };
  assert.equal(resetBody.values['runtime.concurrency'], 4);
  assert.equal(resetBody.overrides['runtime.concurrency'], undefined);
  assert.equal(resetBody.sources['runtime.concurrency'], 'global');
  assert.equal(resetBody.defaults?.['runtime.concurrency'], 4);

  // 5. Error handling
  const missingBotGet = await app.request('/api/bots/non-existent-bot/settings');
  assert.equal(missingBotGet.status, 404);

  const missingBotPut = await app.request('/api/bots/non-existent-bot/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ overrides: {} }),
  });
  assert.equal(missingBotPut.status, 404);

  const invalidPut = await app.request(`/api/bots/${botA.id}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ overrides: 'not-an-object' }),
  });
  assert.equal(invalidPut.status, 400);
});
