import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, renderUi } from './helpers/web.js';

const { KernelPluginCard } = await importWeb<any>('features/settings/extensions/KernelPluginCard.tsx');
const { setLocalePreference, getActiveLocale } = await importWeb<typeof import('../web/src/lib/i18n')>('lib/i18n');

function makePlugin(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `${id} 插件`,
    version: '1.0.0',
    description: `${id} description`,
    entry: 'index.ts',
    enabled: true,
    scope: { scope: 'global' },
    config: { mode: 'auto', endpoint: 'http://localhost', port: 5900, enabledFlag: false },
    botConfigs: {},
    status: 'active',
    inject: [],
    provides: [],
    missingServices: [],
    registeredTools: [],
    registeredRoutes: [],
    configSchema: [
      {
        key: 'mode',
        label: '默认画质',
        type: 'select',
        default: 'auto',
        description: '选择画质',
        options: [
          { value: 'auto', label: '自动' },
          { value: 'hd', label: '高清' },
        ],
      },
      {
        key: 'endpoint',
        label: '服务地址',
        type: 'string',
        default: '',
        description: '留空使用默认值',
      },
      {
        key: 'port',
        label: '端口',
        type: 'number',
        default: 0,
      },
      {
        key: 'enabledFlag',
        label: '开启胶囊',
        type: 'boolean',
        default: false,
      },
    ],
    installedAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function baseProps(plugin: Record<string, unknown>) {
  return {
    plugin,
    expanded: true,
    busy: false,
    scopeDraft: plugin.scope,
    configDraft: plugin.config,
    backups: [],
    bots: [{ id: 'bot-a', name: 'Alpha' }],
    onToggleExpand: () => {},
    onReload: () => {},
    onUpdate: () => {},
    onInstallDeps: () => {},
    onRollback: () => {},
    onRequestUninstall: () => {},
    onScopeDraftChange: () => {},
    onConfigDraftChange: () => {},
  };
}

test('KernelPluginCard hides scope editor for platformWide plugins and keeps it for regular plugins', async (t) => {
  const prevLocale = getActiveLocale();
  setLocalePreference('zh-Hans');
  t.after(() => setLocalePreference(prevLocale));

  const pwHtml = await renderUi(h(KernelPluginCard, baseProps(makePlugin('app-skins', { platformWide: true }))));
  assert.doesNotMatch(pwHtml, /保存范围/);
  assert.doesNotMatch(pwHtml, /指定智能体/);
  assert.match(pwHtml, /role="switch"[^>]*aria-label="app-skins 插件"/);

  const regularHtml = await renderUi(h(KernelPluginCard, baseProps(makePlugin('perf-metrics'))));
  assert.match(regularHtml, /保存范围/);
  assert.match(regularHtml, /指定智能体/);
});

test('KernelPluginCard uses ui Select, aligns inputs, links labels with plugin-scoped ids, and names switches', async (t) => {
  const prevLocale = getActiveLocale();
  setLocalePreference('zh-Hans');
  t.after(() => setLocalePreference(prevLocale));

  const html = await renderUi(h(KernelPluginCard, baseProps(makePlugin('desktop', { platformWide: true }))));

  const findTag = (tag: string, id: string): string => {
    const match = html.match(new RegExp(`<${tag}\\b[^>]*\\bid="${id}"[^>]*>`));
    assert.ok(match, `missing <${tag} id="${id}">`);
    return match[0];
  };

  // Select uses web/src/ui/Select.tsx classes + decorative chevron icon
  const selectTag = findTag('select', 'kplug-desktop-cfg-mode');
  assert.match(selectTag, /appearance-none/);
  assert.match(selectTag, /h-9/);
  assert.match(selectTag, /text-\[13px\]/);
  assert.match(selectTag, /rounded-\[var\(--radius-md\)\]/);
  assert.match(html, /<svg[^>]*aria-hidden="true"/);

  // Text & number inputs match h-9 / 13px / radius-md / border / padding / focus styles
  for (const fieldKey of ['endpoint', 'port']) {
    const inputTag = findTag('input', `kplug-desktop-cfg-${fieldKey}`);
    for (const cls of ['h-9', 'px-3', 'py-1.5', 'rounded-[var(--radius-md)]', 'border-[var(--border-subtle)]', 'text-[13px]', 'focus:border-[var(--accent-brand)]']) {
      assert.ok(inputTag.includes(cls), `${fieldKey} input missing class ${cls}: ${inputTag}`);
    }
  }

  // Every config label explicitly points to its plugin-scoped control id
  for (const fieldKey of ['mode', 'endpoint', 'port', 'enabledFlag']) {
    assert.match(html, new RegExp(`<label[^>]*for="kplug-desktop-cfg-${fieldKey}"`));
  }
  const boolSwitchTag = findTag('button', 'kplug-desktop-cfg-enabledFlag');
  assert.match(boolSwitchTag, /role="switch"/);

  // Descriptions are linked via aria-describedby on select/input
  assert.match(html, /id="kplug-desktop-cfg-mode-desc"/);
  assert.match(selectTag, /aria-describedby="kplug-desktop-cfg-mode-desc"/);
  assert.match(html, /id="kplug-desktop-cfg-endpoint-desc"/);
  assert.match(findTag('input', 'kplug-desktop-cfg-endpoint'), /aria-describedby="kplug-desktop-cfg-endpoint-desc"/);
});
