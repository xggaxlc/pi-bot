import test from 'node:test';
import assert from 'node:assert/strict';
import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { SettingsModelPicker, AUTO_MODEL_OPTION_KEY, AUTO_MODEL_OPTION_VALUE } = await importWeb('components/SettingsModelPicker');
const models = [{ provider: 'openai', id: 'gpt-5', name: 'GPT 5' }, { provider: 'other', id: 'gpt-5', name: 'Other GPT' }];
for (const [value, expected] of [['', '自动选择（推荐）'], ['other/gpt-5', 'Other GPT · other'], ['missing/old', 'missing/old（当前不可用）']]) {
  test(`settings picker renders current value: ${value || 'auto'}`, async () => {
    const html = await renderUi(h(SettingsModelPicker, { id: 'model', label: '全局默认模型', models, value, disabled: true, onChange: () => assert.fail('render must not mutate settings') }));
    assert.ok(html.includes(expected));
    assert.match(html, /disabled=""/);
    assert.match(html, /aria-haspopup="dialog"/);
  });
}

/**
 * P1-3：「自动选择」这一行的 React key 曾经是空串 `''`。
 *
 * key 与「写回设置的值」是两件事：key 必须非空（空 key 的兄弟选项会互相顶替），写回的值必须是空串
 * （空串才是“跟随系统默认”的语义）。React key 不进 DOM，所以除了断言两个常量，还要钉住调用处
 * **第四个参数**传的是 `AUTO_MODEL_OPTION_VALUE` —— 把 key 改成非空、值顺手也改掉，是这条最容易犯的错。
 *
 * 负对照：把调用改回 `option('', '自动选择（推荐）', '留空，由系统选择可用模型', '')`，本用例变红。
 */
test('settings picker renders custom autoLabel when value is empty', async () => {
  const html = await renderUi(
    h(SettingsModelPicker, {
      id: 'sched-model',
      label: '执行模型',
      models,
      value: '',
      autoLabel: '跟随 Bot 默认（GPT 5）',
      autoHint: '跟随所属 Bot 当前默认模型',
      onChange: () => assert.fail('render must not mutate settings'),
    }),
  );
  assert.ok(html.includes('跟随 Bot 默认（GPT 5）'));
});

test('「自动选择」那一行有显式 React key，写回的值仍是空串', () => {
  assert.equal(AUTO_MODEL_OPTION_KEY, '__auto__');
  assert.equal(AUTO_MODEL_OPTION_VALUE, '');
  const source = readWebSource('components/SettingsModelPicker.tsx');
  assert.ok(!/option\(''/.test(source), '「自动选择」的 React key 不许再用空串');
  assert.match(source, /resolvedAutoLabel = autoLabel \?\? t\('dialogs\.settingsModelPicker\.auto'\)/);
  assert.match(source, /resolvedAutoHint = autoHint \?\? t\('dialogs\.settingsModelPicker\.autoHint'\)/);
  assert.match(source, /option\(AUTO_MODEL_OPTION_KEY, resolvedAutoLabel, resolvedAutoHint, AUTO_MODEL_OPTION_VALUE\)/);
});
