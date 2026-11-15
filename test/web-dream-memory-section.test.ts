/**
 * D238 的界面一半：「上下文」里的跨会话记忆整理。
 *
 * 组件是受控的（specs / drafts / models / defaultModel 全部由 props 给，自己不取数），所以能直接 `renderUi`
 * 断真渲染出来的 HTML：
 *   - 模型留空时第一项写的是**真实生效**的模型名（`跟随全局默认：<名字>`），不是空占位；
 *   - 思考级别的可选项来自**当前选中模型的 `thinkingLevels`**，换模型后选项跟着变（不许写死固定列表）；
 *   - 模型不支持思考时整行置灰并写明「该模型不支持思考」；
 *   - 存着的级别模型不支持时，显示钳制后的实际值并给一句说明（不偷偷改存储值）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { DreamMemorySection } = await importWeb<{ DreamMemorySection: any }>(
  'features/settings/modal/DreamMemorySection',
);

const THINKING_OPTIONS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((level) => ({
  value: level,
  label: level,
}));

const SPECS = [
  {
    key: 'memory.dreamEnabled',
    group: 'context',
    label: '定期跨会话记忆整理',
    type: 'boolean',
    default: true,
    overridable: true,
  },
  {
    key: 'memory.dreamIntervalHours',
    group: 'context',
    label: '记忆整理周期（小时）',
    type: 'int',
    unit: 'count',
    default: 24,
    overridable: false,
    min: 1,
    max: 168,
  },
  {
    key: 'memory.dreamModel',
    group: 'context',
    label: '记忆整理用的模型',
    type: 'string',
    default: '',
    overridable: false,
  },
  {
    key: 'memory.dreamThinking',
    group: 'context',
    label: '记忆整理思考级别',
    type: 'enum',
    default: 'medium',
    overridable: false,
    options: THINKING_OPTIONS,
  },
];

const model = (id: string, name: string, thinkingLevels: string[]) => ({
  id,
  name,
  provider: 'fake',
  thinkingLevels,
});

const MODELS = [
  model('think-all', 'Think All', ['off', 'low', 'medium', 'high']),
  model('think-lite', 'Think Lite', ['off', 'minimal', 'high']),
  model('plain-only', 'Plain Only', ['off']),
];

const DEFAULT_REF = { provider: 'fake', modelId: 'think-all' };

const render = (props: Record<string, unknown> = {}) =>
  renderUi(
    h(DreamMemorySection, {
      specs: SPECS,
      drafts: {},
      sources: {},
      models: MODELS,
      defaultModel: DEFAULT_REF,
      disabled: false,
      onDraftChange: () => {},
      ...props,
    }),
  );

/** 只截出某一个 `<select>` 的一整段，免得被另一个下拉里的 `<option>` 干扰。 */
const selectBlock = (html: string, id: string): string => {
  const start = html.indexOf(`id="${id}"`);
  assert.notEqual(start, -1, `渲染结果里找不到 #${id}`);
  const end = html.indexOf('</select>', start);
  assert.notEqual(end, -1, `#${id} 没有闭合`);
  return html.slice(start, end);
};

test('模型留空：第一项显示真实生效的全局默认模型名', async () => {
  const html = await render();
  const block = selectBlock(html, 'setting-memory-dream-model');
  assert.match(block, /跟随全局默认：Think All/);
  // 目录里的模型都能选
  assert.match(block, /value="fake\/think-lite"/);
  assert.match(block, /value="fake\/plain-only"/);
});

test('一个可用模型都没有时不写空占位', async () => {
  const html = await render({ defaultModel: null, models: [] });
  assert.match(selectBlock(html, 'setting-memory-dream-model'), /跟随全局默认：尚未配置可用模型/);
});

test('思考级别：选项就是当前模型的 thinkingLevels，默认选 medium', async () => {
  const html = await render();
  const block = selectBlock(html, 'setting-memory-dream-thinking');
  for (const level of ['off', 'low', 'medium', 'high']) {
    assert.match(block, new RegExp(`value="${level}"`), `该模型支持 ${level}`);
  }
  assert.doesNotMatch(block, /value="xhigh"/, '该模型不支持 xhigh，选项里就不该出现');
  assert.doesNotMatch(block, /value="minimal"/, '该模型不支持 minimal');
  assert.match(block, /value="medium" selected/);
});

test('换模型后思考级别的选项重新计算', async () => {
  const lite = selectBlock(await render({ drafts: { 'memory.dreamModel': 'fake/think-lite' } }), 'setting-memory-dream-thinking');
  assert.match(lite, /value="minimal"/, 'think-lite 支持 minimal');
  assert.doesNotMatch(lite, /value="medium"/, 'think-lite 不支持 medium');

  const all = selectBlock(await render({ drafts: { 'memory.dreamModel': 'fake/think-all' } }), 'setting-memory-dream-thinking');
  assert.match(all, /value="medium"/);
  assert.doesNotMatch(all, /value="minimal"/);
});

test('模型不支持思考：整行置灰，下拉禁用并写明「该模型不支持思考」', async () => {
  const html = await render({ drafts: { 'memory.dreamModel': 'fake/plain-only' } });
  assert.match(html, /该模型不支持思考/);
  const block = selectBlock(html, 'setting-memory-dream-thinking');
  assert.match(block, /disabled/, '不支持思考时下拉必须禁用');
  assert.doesNotMatch(block, /value="medium"/);
});

test('存着的级别模型不支持：显示钳制后的实际值并说明', async () => {
  const html = await render({ drafts: { 'memory.dreamThinking': 'xhigh' } });
  const block = selectBlock(html, 'setting-memory-dream-thinking');
  assert.match(block, /value="high" selected/, 'think-all 没有 xhigh → 实际用 high');
  assert.match(html, /当前保存的是 XHigh，该模型不支持，实际会使用 High/);
});

test('保存失败或禁用时不渲染交互：disabled 透传到两个下拉', async () => {
  const html = await render({ disabled: true });
  assert.match(selectBlock(html, 'setting-memory-dream-model'), /disabled/);
  assert.match(selectBlock(html, 'setting-memory-dream-thinking'), /disabled/);
});

test('四个设置项都在：开关、周期、模型、思考级别', async () => {
  const html = await render();
  assert.match(html, /定期跨会话记忆整理/);
  assert.match(html, /记忆整理周期（小时）/);
  assert.match(html, /记忆整理用的模型/);
  assert.match(html, /记忆整理思考级别/);
});
