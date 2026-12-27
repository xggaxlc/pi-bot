/**
 * P0-2（v0.27.0 打磨）：「清空勾选」一点就把 `ui.visibleModels` 存成 `[]` —— 聊天菜单一个模型都不显示，且没有二次确认。
 *
 * 取证顺序（与 `web-render-bot-delete.test.ts` 同一套基座：`react-dom/server`，无 jsdom / RTL）：
 * 1. **确认框长什么样**：`ClearVisibleModels` 是受控的（`pending` 从外面喂），所以「开着」这一态能直接渲染。
 *    文案必须说清两件事：清空后菜单不显示任何模型、怎么恢复（「显示全部」）。
 * 2. **点一下不清空**：面板源码里「清空勾选」接的是 `onRequestClear={requestClear}`（只开确认框），
 *    确认才 `onConfirmClear={confirmClear}` → `edit(new Set())`。这条是源码断言 —— 组件点不动，
 *    但“把按钮直接接回 `edit(new Set())`”这种回退恰好是这次要防的那一行，字符级判据足够。
 *
 * 负对照：把面板里 `onRequestClear={requestClear}` 换回 `onRequestClear={() => edit(new Set())}`
 * （等于回到修复前的“一次点清空”），第 2 组断言当场变红。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi } from './helpers/web.js';

/** `ConfirmDialog` 走 Radix `Dialog.Portal`，服务端渲染前必须换成直通组件（只对本文件生效）。 */
installSsrDialogPortal();

const visibility = await importWeb<{
  ClearVisibleModels: any;
  VisibleModelRow: any;
  buildVisibleModelItems: (groupModels: ReadonlyArray<{ provider: string; id: string; name?: string }>) => Array<{
    key: string;
    model: { provider: string; id: string; name?: string };
    label: string;
    tag?: string;
  }>;
  CLEAR_ALL_TITLE: string;
  CLEAR_ALL_DESCRIPTION: string;
  CLEAR_ALL_CONFIRM_TEXT: string;
}>('features/settings/provider/ModelVisibilitySettings');

const noop = () => {};

test('清空勾选前弹确认：说清「菜单将不显示任何模型」和恢复方式', async () => {
  const html = await renderUi(h(visibility.ClearVisibleModels, {
    pending: true,
    onRequestClear: noop,
    onPendingChange: noop,
    onConfirmClear: noop,
  }));

  assert.ok(html.includes(visibility.CLEAR_ALL_TITLE), '标题要说清是在清空');
  assert.match(html, /聊天菜单将不显示任何模型/, '必须写清后果');
  assert.match(html, /显示全部（含新模型）/, '必须写清怎么恢复');
  assert.ok(html.includes(visibility.CLEAR_ALL_CONFIRM_TEXT), '确认按钮的文案要能看出这是最后一步');
});

test('确认框关着时只有「清空勾选」按钮，确认文案一个字都不出现', async () => {
  const html = await renderUi(h(visibility.ClearVisibleModels, {
    pending: false,
    onRequestClear: noop,
    onPendingChange: noop,
    onConfirmClear: noop,
  }));

  assert.match(html, />清空勾选</);
  assert.ok(!html.includes(visibility.CLEAR_ALL_DESCRIPTION), '没开确认框就不该出现确认文案');
  assert.ok(!html.includes(visibility.CLEAR_ALL_CONFIRM_TEXT));
});

test('面板把「清空勾选」接到确认流程上，而不是直接清空草稿', () => {
  const source = readWebSource('features/settings/provider/ModelVisibilitySettings.tsx');
  assert.match(source, /onRequestClear=\{requestClear\}/, '按钮只开确认框');
  assert.match(source, /onConfirmClear=\{confirmClear\}/, '确认后才清空');
  assert.ok(
    !/onClick=\{\(\) => edit\(new Set\(\)\)\}/.test(source),
    '「清空勾选」不许直接写草稿（修复前就是这样：一次点击 = 存 []）',
  );
});

test('ModelVisibilitySettings 使用 modelTag 渲染右侧渠道徽标', () => {
  const source = readWebSource('features/settings/provider/ModelVisibilitySettings.tsx');
  assert.match(source, /import \{[^}]*\bmodelTag\b[^}]*\} from ['"]\.\.\/\.\.\/\.\.\/lib\/modelIdentity['"]/);
  assert.match(source, /const tag = modelTag\(model\);/);
  assert.match(source, /<VisibleModelRow\b/);
});

test('同厂商下不同渠道前缀的同名模型各自渲染对应渠道徽标，已含前缀或裸 id 不重复出徽标', async () => {
  const opencodeHtml = await renderUi(h(visibility.VisibleModelRow, {
    model: {
      provider: 'magpie-local',
      id: 'opencode-go/deepseek-v4.1-flash',
      name: 'opencode-go/deepseek-v4.1-flash',
    },
    checked: true,
    onChange: noop,
  }));
  const workbuddyHtml = await renderUi(h(visibility.VisibleModelRow, {
    model: {
      provider: 'magpie-local',
      id: 'workbuddy/deepseek-v4.1-flash',
      name: 'workbuddy/deepseek-v4.1-flash',
    },
    checked: true,
    onChange: noop,
  }));

  assert.match(opencodeHtml, /title="opencode-go\/deepseek-v4\.1-flash"/);
  assert.match(opencodeHtml, />deepseek-v4\.1-flash<\/span>/);
  assert.match(opencodeHtml, /title="opencode-go"[^>]*>opencode-go<\/span>/);
  assert.match(opencodeHtml, /font-mono/);

  assert.match(workbuddyHtml, /title="workbuddy\/deepseek-v4\.1-flash"/);
  assert.match(workbuddyHtml, />deepseek-v4\.1-flash<\/span>/);
  assert.match(workbuddyHtml, /title="workbuddy"[^>]*>workbuddy<\/span>/);
  assert.match(workbuddyHtml, /font-mono/);

  const alreadyLabeledHtml = await renderUi(h(visibility.VisibleModelRow, {
    model: {
      provider: 'magpie-local',
      id: 'workbuddy/deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash · WorkBuddy',
    },
    checked: false,
    onChange: noop,
  }));
  assert.match(alreadyLabeledHtml, /title="workbuddy\/deepseek-v4\.1-flash"/);
  assert.match(alreadyLabeledHtml, />DeepSeek V4\.1 Flash · WorkBuddy<\/span>/);
  assert.ok(!alreadyLabeledHtml.includes('title="workbuddy"'), '名称已包含渠道前缀时不应重复渲染徽标');
  assert.ok(!alreadyLabeledHtml.includes('font-mono'), '无徽标时不应渲染徽标元素');

  const bareIdHtml = await renderUi(h(visibility.VisibleModelRow, {
    model: {
      provider: 'openai',
      id: 'gpt-4o',
      name: 'GPT-4o',
    },
    checked: true,
    onChange: noop,
  }));
  assert.match(bareIdHtml, />GPT-4o<\/span>/);
  assert.ok(!bareIdHtml.includes('font-mono'), '裸 id 模型不应渲染渠道徽标');
});

test('#1105: ModelVisibilitySettings uses disambiguateModelItems via buildVisibleModelItems per group', () => {
  const source = readWebSource('features/settings/provider/ModelVisibilitySettings.tsx');
  assert.match(source, /import \{[^}]*\bdisambiguateModelItems\b[^}]*\} from ['"]\.\.\/\.\.\/\.\.\/lib\/modelIdentity['"]/);
  assert.match(source, /buildVisibleModelItems\(group\.models\)/);
  assert.match(source, /label=\{label\}/);
  assert.match(source, /tag=\{tag\}/);
});

test('#1105: same-group grok/grok-4.7, grok-4.7, cpa/grok-4.7 render distinct labels/badges while preserving full keys', async () => {
  const groupModels = [
    { provider: 'magpie-local', id: 'grok/grok-4.7', name: 'Grok 4.7' },
    { provider: 'magpie-local', id: 'grok-4.7', name: 'Grok 4.7' },
    { provider: 'magpie-local', id: 'cpa/grok-4.7', name: 'Grok 4.7' },
    { provider: 'magpie-local', id: 'workbuddy/kimi-k3.2-flash', name: 'Kimi K3.2 Flash' },
  ];
  const items = visibility.buildVisibleModelItems(groupModels);
  assert.deepEqual(
    items.map((item) => ({ id: item.model.id, label: item.label, tag: item.tag })),
    [
      { id: 'grok/grok-4.7', label: 'Grok 4.7', tag: 'grok' },
      { id: 'grok-4.7', label: 'Grok 4.7', tag: undefined },
      { id: 'cpa/grok-4.7', label: 'Grok 4.7', tag: 'cpa' },
      { id: 'workbuddy/kimi-k3.2-flash', label: 'Kimi K3.2 Flash', tag: 'workbuddy' },
    ],
  );
  assert.equal(new Set(items.map((item) => item.key)).size, 4);
  assert.ok(items[0]!.key.includes('grok/grok-4.7'));
  assert.ok(items[1]!.key.includes('grok-4.7'));
  assert.ok(items[2]!.key.includes('cpa/grok-4.7'));

  const rendered = await Promise.all(
    items.slice(0, 3).map((item) =>
      renderUi(h(visibility.VisibleModelRow, {
        model: item.model,
        label: item.label,
        tag: item.tag,
        checked: true,
        onChange: noop,
      })),
    ),
  );
  assert.match(rendered[0]!, /title="grok\/grok-4\.7"/);
  assert.match(rendered[0]!, /title="grok"[^>]*>grok<\/span>/);
  assert.match(rendered[1]!, /title="grok-4\.7"/);
  assert.ok(!rendered[1]!.includes('font-mono'), 'bare id row should keep no badge when prefix distinguishes siblings');
  assert.match(rendered[2]!, /title="cpa\/grok-4\.7"/);
  assert.match(rendered[2]!, /title="cpa"[^>]*>cpa<\/span>/);
});
