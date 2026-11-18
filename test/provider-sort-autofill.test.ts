import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { ApiKeyField } = await importWeb<{ ApiKeyField: any }>('features/settings/provider/ApiKeyField');
const { PresetProviderSelector } = await importWeb<{ PresetProviderSelector: any }>(
  'features/settings/provider/PresetProviderSelector',
);

test('ModelVisibilitySettings reuses groupModelOptions and isolates search from autofill', () => {
  const source = readWebSource('features/settings/provider/ModelVisibilitySettings.tsx');
  assert.match(source, /import \{ groupModelOptions \} from ['"]\.\.\/\.\.\/\.\.\/lib\/modelGroups['"]/);
  assert.match(source, /const groups = groupModelOptions\(models, query\);/);
  assert.doesNotMatch(source, /\[\.\.\.new Set\(models\.map\(/);
  assert.match(source, /<search>/);
  assert.match(source, /autoComplete="off"/);
});

test('ProvidersTab and ProviderAccounts sort preview models newest first with sortModelOptions', () => {
  const providersTab = readWebSource('features/settings/ProvidersTab.tsx');
  const providerAccounts = readWebSource('features/settings/provider/ProviderAccounts.tsx');
  assert.match(providersTab, /sortModelOptions\(\(p\.models \?\? \[\]\)\.map/);
  assert.match(providerAccounts, /sortModelOptions\(\s*\(direct\?\.models \?\? \[\]\)\.map/);
});

test('EditProviderModal keeps preset search outside credential form with anti-autofill attributes', async () => {
  const modalSource = readWebSource('features/settings/EditProviderModal.tsx');
  const selectorIdx = modalSource.indexOf('<PresetProviderSelector');
  const formIdx = modalSource.indexOf('<form onSubmit={form.handleSubmit}');
  assert.ok(selectorIdx > 0 && formIdx > selectorIdx, 'provider selector must render before credential <form>');
  assert.match(modalSource, /<form onSubmit=\{form\.handleSubmit\} autoComplete="off"/);

  const html = await renderUi(
    h(PresetProviderSelector, {
      searchQuery: '',
      onSearchChange: () => {},
      filteredPresets: [],
      selectedPreset: null,
      onSelectPreset: () => {},
      onSwitchToCustom: () => {},
    }),
  );
  assert.match(html, /<search\b/);
  assert.match(html, /type="search"/);
  assert.match(html, /name="provider-search"/);
  assert.match(html, /autoComplete="off"/i);
  assert.match(html, /autoCorrect="off"/i);
  assert.match(html, /autoCapitalize="none"/i);
  assert.match(html, /spellCheck="false"/i);
});

test('ApiKeyField masks key without type="password" to prevent Chrome password autofill', async () => {
  const hiddenHtml = await renderUi(
    h(ApiKeyField, {
      label: 'API Key 密钥',
      apiKey: 'sk-test',
      onApiKeyChange: () => {},
      showApiKey: false,
      onToggleShowApiKey: () => {},
      placeholder: '输入 API Key',
    }),
  );
  assert.doesNotMatch(hiddenHtml, /type="password"/);
  assert.match(hiddenHtml, /type="text"/);
  assert.match(hiddenHtml, /autoComplete="off"/i);
  assert.match(hiddenHtml, /name="provider-api-key"/);
  assert.match(hiddenHtml, /<label[^>]+for="/);
  assert.match(hiddenHtml, /-webkit-text-security:\s*disc/i);
  assert.match(hiddenHtml, /aria-pressed="false"/);

  const visibleHtml = await renderUi(
    h(ApiKeyField, {
      label: 'API Key 密钥',
      apiKey: 'sk-test',
      onApiKeyChange: () => {},
      showApiKey: true,
      onToggleShowApiKey: () => {},
      placeholder: '输入 API Key',
    }),
  );
  assert.doesNotMatch(visibleHtml, /-webkit-text-security/i);
  assert.match(visibleHtml, /aria-pressed="true"/);
});
