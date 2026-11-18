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

/**
 * P2-6：分组顺序不再跟着模型目录走（目录里厂商首次出现的顺序一变，菜单分组就跳）。
 * 已知厂商按 preset 的声明顺序（deepseek → anthropic → openai → openai-codex → …），
 * 未知厂商按字母序排在后面。下面第三条把输入顺序打乱了三次，输出必须一模一样。
 */
test('model picker groups providers in preset order and sorts versions within each group', () => {
  const apiOld = { id: 'gpt-4o', name: 'GPT 4o', provider: 'openai' };
  const apiNew = { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', provider: 'openai' };
  const subscriptionSameId = { ...apiNew, provider: 'openai-codex' };
  const subscriptionOld = { id: 'gpt-5', name: 'GPT 5', provider: 'openai-codex' };
  const deepSeek = { id: 'deepseek-v4-flash', name: 'V4 Flash', provider: 'deepseek' };
  const proxy = { ...apiNew, provider: 'team-gateway' };
  const models = [apiOld, deepSeek, subscriptionOld, apiNew, subscriptionSameId, proxy];

  assert.deepEqual(groupModelOptions(models, ''), [
    { provider: 'deepseek', label: 'DeepSeek', models: [deepSeek] },
    { provider: 'openai', label: 'OpenAI API', models: [apiNew, apiOld] },
    { provider: 'openai-codex', label: 'OpenAI Codex', models: [subscriptionSameId, subscriptionOld] },
    { provider: 'team-gateway', label: 'Team Gateway', models: [proxy] },
  ]);
  assert.deepEqual(groupModelOptions(models, ' OpenAI API '), [
    { provider: 'openai', label: 'OpenAI API', models: [apiNew, apiOld] },
  ]);
  assert.deepEqual(groupModelOptions(models, 'flash'), [
    { provider: 'deepseek', label: 'DeepSeek', models: [deepSeek] },
  ]);
  assert.deepEqual(groupModelOptions(models, 'unknown-model'), []);
});

test('model picker keeps the group order no matter how the catalog is ordered', () => {
  const openai = { id: 'gpt-5', name: 'GPT 5', provider: 'openai' };
  const deepSeek = { id: 'deepseek-v4', name: 'V4', provider: 'deepseek' };
  const codex = { id: 'gpt-5', name: 'GPT 5', provider: 'openai-codex' };
  const zeta = { id: 'm', name: 'M', provider: 'zeta-bridge' };
  const alpha = { id: 'm', name: 'M', provider: 'alpha-bridge' };
  const order = (models: { provider: string }[]) => groupModelOptions(models, '').map(({ provider }) => provider);

  const expected = ['deepseek', 'openai', 'openai-codex', 'alpha-bridge', 'zeta-bridge'];
  assert.deepEqual(order([openai, deepSeek, codex, zeta, alpha]), expected);
  assert.deepEqual(order([alpha, zeta, codex, deepSeek, openai]), expected);
  assert.deepEqual(order([codex, alpha, openai, zeta, deepSeek]), expected);
});

/** P1-5：preset 里没有的厂商，标题不再直接把原始 provider id 丢给用户看。 */
test('model picker labels unknown providers instead of printing the raw id', () => {
  const model = { id: 'gpt-5', name: 'GPT 5' };
  const label = (provider: string) => groupModelOptions([{ ...model, provider }], '')[0]!.label;

  assert.equal(label('team-gateway'), 'Team Gateway');
  assert.equal(label('my_custom_endpoint'), 'My Custom Endpoint');
  // preset 内的厂商仍用 preset 名；openai 单独写成「OpenAI API」，chatgpt-subscription 写成「ChatGPT 订阅」。
  assert.equal(label('deepseek'), 'DeepSeek');
  assert.equal(label('openai'), 'OpenAI API');
  assert.equal(label('openai-codex'), 'OpenAI Codex');
  assert.equal(label('chatgpt-subscription'), 'ChatGPT 订阅');
});
