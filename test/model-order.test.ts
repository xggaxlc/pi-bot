import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

const { sortModelOptions } = await importWeb('lib/modelOrder');
const { groupModelOptions } = await importWeb('lib/modelGroups');

test('model picker orders OpenAI generations and snapshots newest first', () => {
  const ids = [
    'chat-latest', 'gpt-4o-2024-05-13', 'gpt-4o-2024-11-20', 'gpt-4o',
    'gpt-6.9', 'gpt-6.10', 'gpt-6', 'o1', 'o4-mini',
  ];
  const models = ids.map((id) => ({ id, provider: 'openai' }));
  assert.deepEqual(sortModelOptions(models).map(({ id }: { id: string }) => id), [
    'chat-latest', 'gpt-6.10', 'gpt-6.9', 'gpt-6', 'gpt-4o',
    'gpt-4o-2024-11-20', 'gpt-4o-2024-05-13', 'o4-mini', 'o1',
  ]);
  assert.deepEqual(models.map(({ id }) => id), ids);
});

test('model picker keeps other providers and unversioned aliases in catalog order', () => {
  const older = { id: 'gpt-4', provider: 'openai' };
  const custom = { id: 'gpt-4', provider: 'custom' };
  const alias = { id: 'gpt-daybreak-blue-latest', provider: 'openai' };
  const newer = { id: 'gpt-6', provider: 'openai' };
  assert.deepEqual(sortModelOptions([older, custom, alias, newer]), [newer, custom, alias, older]);
});

test('model picker groups providers in catalog order and sorts versions within each group', () => {
  const apiOld = { id: 'gpt-4o', name: 'GPT 4o', provider: 'openai' };
  const apiNew = { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', provider: 'openai' };
  const subscriptionSameId = { ...apiNew, provider: 'chatgpt-subscription' };
  const subscriptionOld = { id: 'gpt-5', name: 'GPT 5', provider: 'chatgpt-subscription' };
  const deepSeek = { id: 'deepseek-v4-flash', name: 'V4 Flash', provider: 'deepseek' };
  const proxy = { ...apiNew, provider: 'team-gateway' };
  const models = [apiOld, deepSeek, subscriptionOld, apiNew, subscriptionSameId, proxy];

  assert.deepEqual(groupModelOptions(models, ''), [
    { provider: 'openai', label: 'OpenAI API', models: [apiNew, apiOld] },
    { provider: 'deepseek', label: 'DeepSeek', models: [deepSeek] },
    { provider: 'chatgpt-subscription', label: 'ChatGPT / Codex 订阅', models: [subscriptionSameId, subscriptionOld] },
    { provider: 'team-gateway', label: 'team-gateway', models: [proxy] },
  ]);
  assert.deepEqual(groupModelOptions(models, ' OpenAI API '), [
    { provider: 'openai', label: 'OpenAI API', models: [apiNew, apiOld] },
  ]);
  assert.deepEqual(groupModelOptions(models, 'flash'), [
    { provider: 'deepseek', label: 'DeepSeek', models: [deepSeek] },
  ]);
  assert.deepEqual(groupModelOptions(models, 'unknown-model'), []);
});
