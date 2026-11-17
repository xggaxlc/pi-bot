import test from 'node:test';
import assert from 'node:assert/strict';
import { h, importWeb, renderUi } from './helpers/web.js';

const { SettingsModelPicker } = await importWeb('components/SettingsModelPicker');
const models = [{ provider: 'openai', id: 'gpt-5', name: 'GPT 5' }, { provider: 'other', id: 'gpt-5', name: 'Other GPT' }];
for (const [value, expected] of [['', '自动选择（推荐）'], ['other/gpt-5', 'Other GPT · other'], ['missing/old', 'missing/old（当前不可用）']]) {
  test(`settings picker renders current value: ${value || 'auto'}`, async () => {
    const html = await renderUi(h(SettingsModelPicker, { id: 'model', label: '全局默认模型', models, value, disabled: true, onChange: () => assert.fail('render must not mutate settings') }));
    assert.ok(html.includes(expected));
    assert.match(html, /disabled=""/);
    assert.match(html, /aria-haspopup="dialog"/);
  });
}
