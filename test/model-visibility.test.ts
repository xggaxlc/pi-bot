import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { modelVisibilityKey, parseVisibleModels, VISIBLE_MODELS_SETTING } from '../src/contracts/model-visibility.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-model-visibility-'));
const modelsPath = path.join(data, 'models.json');
fs.writeFileSync(modelsPath, JSON.stringify({ providers: { openai: { apiKey: 'dummy' } } }));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = modelsPath;

const { app, platform } = await import('../src/server.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('chat visibility preference is saved instance-wide without shrinking the model catalog', async () => {
  const bootstrap = async () => (await app.request('http://localhost/api/bootstrap')).json();
  const save = (value: string) => app.request('http://localhost/api/settings', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ values: { [VISIBLE_MODELS_SETTING]: value } }),
  });
  const before = await bootstrap();
  assert.equal(parseVisibleModels(before.settings.values[VISIBLE_MODELS_SETTING]), null);
  assert.ok(before.models.length > 1);
  const model = before.models[0];
  const key = modelVisibilityKey(model);
  const wrongProviderKey = modelVisibilityKey({ provider: 'another-provider', id: model.id });

  assert.equal((await save(JSON.stringify([key, key]))).status, 200);
  const afterSave = await bootstrap();
  const selected = parseVisibleModels(afterSave.settings.values[VISIBLE_MODELS_SETTING]);
  assert.deepEqual(selected, new Set([key]));
  assert.equal(selected?.has(wrongProviderKey), false);
  assert.deepEqual(afterSave.models, before.models);
  assert.match(fs.readFileSync(path.join(data, 'settings.yaml'), 'utf8'), /ui\.visibleModels/);

  assert.equal((await save('["missing-provider"]')).status, 400);
  assert.equal((await bootstrap()).settings.values[VISIBLE_MODELS_SETTING], JSON.stringify([key]));
  assert.equal((await save('[]')).status, 200);
  assert.deepEqual(parseVisibleModels((await bootstrap()).settings.values[VISIBLE_MODELS_SETTING]), new Set());
  assert.equal((await save('')).status, 200);
  assert.equal(parseVisibleModels((await bootstrap()).settings.values[VISIBLE_MODELS_SETTING]), null);
});
