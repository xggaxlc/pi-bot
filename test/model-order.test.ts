import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

const { sortModelOptions } = await importWeb('lib/modelOrder');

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
