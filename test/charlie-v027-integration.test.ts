import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { importWeb, readWebSource } from './helpers/web.js';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineTask } from '@earendil-works/pi-durable';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'charlie-v027-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { writeYaml, readYaml } = await import('../src/util/files.js');
const { readGlobalSettings, writeGlobalSettings } = await import('../src/domain/settings.js');
after(async () => { await platform.stop(); fs.rmSync(data, { recursive: true, force: true }); });

test('dream removal preserves unknown stored keys while model.default still round trips', async () => {
  const legacy = { 'memory.dreamEnabled': true, 'memory.dreamModel': 'legacy/model' };
  writeYaml(PATHS.settings, { keys: legacy });
  writeGlobalSettings({ 'model.default': 'fixture/model', 'memory.dreamEnabled': false });
  assert.equal(readGlobalSettings()['model.default'], 'fixture/model');
  assert.equal(readGlobalSettings()['memory.dreamEnabled'], undefined);
  const stored = readYaml<{ keys: Record<string, unknown> }>(PATHS.settings, { keys: {} });
  assert.equal(stored.keys['memory.dreamEnabled'], true);
  assert.equal(stored.keys['memory.dreamModel'], 'legacy/model');
  const response = await app.request('/api/settings');
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.values['model.default'], 'fixture/model');
  assert.equal('defaultModel' in payload, false, 'removed field was only dream display metadata');
  assert.equal(payload.schema.some((spec: { key: string }) => spec.key.startsWith('memory.dream')), false);
  writeGlobalSettings({ 'model.default': '' });
  assert.equal(readGlobalSettings()['model.default'], '');
});

test('unregistered legacy dream task stays pending without executing or breaking health', async () => {
  let invoked = false;
  const legacyDream = defineTask<object, { phase: 'run' }, void, object>({
    name: 'app.memory.dream', version: 1, initial: () => ({ phase: 'run' }),
    phases: { run: async () => { invoked = true; } },
  });
  const bot = platform.store.createBot({ name: 'Legacy dream fixture' });
  const conversation = await platform.ensureDmThread(bot.id);
  const id = await platform.harnessInstance.commit((tx) => tx.createTask(legacyDream, {}, {
    ownership: { kind: 'conversation' }, conversationId: conversation.id, background: true,
  }), BACKGROUND_CONTEXT);
  platform.harnessInstance.resume();
  const health = await app.request('/health');
  assert.equal(health.status, 200);
  const task = await platform.harnessInstance.getTask(id, BACKGROUND_CONTEXT);
  assert.equal(task?.state.status, 'pending');
  assert.equal(invoked, false, 'removed definition is not reinstalled or run');
});

test('Charlie subscription entry and label survive upstream model menu polishing', async () => {
  assert.match(readWebSource('features/settings/ProvidersTab.tsx'), /<SubscriptionAuthSection onModelsChanged=\{onProvidersChanged\}/);
  const { providerLabel } = await importWeb('lib/modelGroups');
  const { buildMenuGroups } = await importWeb('lib/modelMenu');
  const { modelKey } = await importWeb('lib/modelIdentity');
  assert.equal(providerLabel('chatgpt-subscription'), 'ChatGPT / Codex 订阅');
  const api = { provider: 'openai', id: 'same', name: 'API' };
  const subscription = { provider: 'chatgpt-subscription', id: 'same', name: 'Subscription' };
  const groups = buildMenuGroups([api, subscription], 'unmatched', new Set(['openai/same']), modelKey(subscription));
  assert.deepEqual(groups.map((group: { models: unknown[] }) => group.models), [[subscription]]);
});
