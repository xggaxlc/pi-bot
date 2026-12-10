import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, renderUi, readWebSource } from './helpers/web.js';

const { ProviderRowActions, RefreshModelsButton, resolvePresetProviderMeta } = await importWeb('features/settings/ProvidersTab');
const { refreshProviderModels } = await importWeb('lib/api');

test('remote refresh action renders enabled and per-provider loading states', async () => {
  const idle = await renderUi(h(RefreshModelsButton, { busy: false, onRefresh: () => {} }));
  assert.match(idle, /刷新模型/);
  assert.doesNotMatch(idle, /disabled=""/);
  const loading = await renderUi(h(RefreshModelsButton, { busy: true, onRefresh: () => {} }));
  assert.match(loading, /刷新中…/);
  assert.match(loading, /disabled=""/);
  assert.match(loading, /animate-spin/);
});

test('UI API sends a real vendor-specific POST with no credentials or metadata', async () => {
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (url, init) => {
      assert.equal(url, '/api/providers/example/refresh-models');
      assert.equal(init?.method, 'POST');
      assert.equal(init?.body, '{}');
      return Response.json({ added: 2, discovered: 3, unknown: 2 });
    }) as typeof fetch;
    assert.deepEqual(await refreshProviderModels('example'), { added: 2, discovered: 3, unknown: 2 });
    globalThis.fetch = (async () => Response.json({ error: 'Refresh failed safely' }, { status: 502 })) as typeof fetch;
    await assert.rejects(refreshProviderModels('example'), /Refresh failed safely/);
  } finally { globalThis.fetch = oldFetch; }
});

test('card action is wired to discovery; result, error and unknown survive explicit UI paths', () => {
  const source = readWebSource('features/settings/ProvidersTab.tsx');
  assert.match(source, /onRefresh=\{\(\) => handleCatalogRefresh\(p\)\}/);
  assert.match(source, /await refreshProviderModels\(provider.id\)/);
  assert.match(source, /await onProvidersChanged\?\.\(\)/);
  assert.match(source, /catalogResults\[p.id\].ok \? 'status' : 'alert'/);
  assert.match(source, /t\('prov\.tab\.unverifiedHint'\)/);
  assert.match(
    readWebSource('lib/i18n/locales/zh-Hans/settingsProviders.ts'),
    /能力待核实/,
    '简体目录保留「能力待核实」口径',
  );
  assert.match(source, /catalogMetadata === 'unknown'/);
  assert.match(source, /t\('prov\.tab\.syncCatalog'\)/);
  assert.match(
    readWebSource('lib/i18n/locales/zh-Hans/settingsProviders.ts'),
    /同步最新模型/,
  );
});

test('custom endpoints omit the card refresh button while presets keep it', async () => {
  assert.ok(resolvePresetProviderMeta('openai'));
  assert.ok(resolvePresetProviderMeta('moonshot'));
  assert.equal(resolvePresetProviderMeta('team-gateway-local'), undefined);
  assert.equal(resolvePresetProviderMeta('custom'), undefined);

  const presetHtml = await renderUi(
    h(ProviderRowActions, {
      showRefresh: Boolean(resolvePresetProviderMeta('openai')),
      refreshing: false,
      probing: false,
      onRefresh: () => {},
      onProbe: () => {},
      onEdit: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(presetHtml, /刷新模型/);
  assert.match(presetHtml, /测试/);
  assert.match(presetHtml, /编辑/);

  const customHtml = await renderUi(
    h(ProviderRowActions, {
      showRefresh: Boolean(resolvePresetProviderMeta('team-gateway-local')),
      refreshing: false,
      probing: false,
      onRefresh: () => {},
      onProbe: () => {},
      onEdit: () => {},
      onDelete: () => {},
    }),
  );
  assert.doesNotMatch(customHtml, /刷新模型/);
  assert.match(customHtml, /测试/);
  assert.match(customHtml, /编辑/);
  assert.match(customHtml, /删除厂商配置/);
});
