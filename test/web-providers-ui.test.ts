import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, renderUi } from './helpers/web.js';

const {
  COMMON_APIS,
  modelDraftsFromFetched,
  modelDraftsFromSummary,
  validateAndBuildProviderPayload,
} = await importWeb('features/settings/provider/providerFormHelpers');
const { ModelListEditor } = await importWeb('features/settings/provider/ModelListEditor');
const {
  PRESET_PROVIDERS,
  findPresetById,
  isPresetProvider,
  mergeBuiltinProviderPresets,
  searchPresets,
} = await importWeb('features/settings/presetProviders');

test('COMMON_APIS includes openai-responses alongside openai-completions', () => {
  const values = COMMON_APIS.map((a: { value: string }) => a.value);
  assert.ok(values.includes('openai-completions'));
  assert.ok(values.includes('openai-responses'));
  assert.ok(values.includes('azure-openai-responses'));
  assert.ok(values.includes('anthropic-messages'));
  assert.ok(values.includes('google-generative-ai'));
});

test('ModelListEditor renders only model ID input without a separate display-name box', async () => {
  const fetched = modelDraftsFromFetched([
    {
      id: 'opencode-go/deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash 1017',
      contextWindow: 1000000,
      maxTokens: 384000,
      reasoning: true,
      input: ['text', 'image'],
      cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
    },
  ]);

  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].id, 'opencode-go/deepseek-v4.1-flash');
  assert.equal(fetched[0].maxTokens, '384000');
  assert.equal(fetched[0].vision, true);
  assert.equal('name' in fetched[0], false);

  const html = await renderUi(
    h(ModelListEditor, {
      models: fetched,
      fetchingModels: false,
      fetchSuccess: null,
      fetchError: null,
      onFetchModels: () => {},
      onAddModel: () => {},
      onRemoveModel: () => {},
      onModelChange: () => {},
    }),
  );

  assert.match(html, /value="opencode-go\/deepseek-v4\.1-flash"/);
  assert.match(html, /输出 384k/);
  assert.doesNotMatch(html, /显示名称/);
  assert.doesNotMatch(html, /DeepSeek V4\.1 Flash 1017/);

  const built = validateAndBuildProviderPayload({
    id: 'magpie-local',
    name: '本机 Magpie',
    apiProtocol: 'openai-responses',
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: '',
    mode: 'custom',
    models: fetched,
    selectedPreset: null,
  });

  assert.equal(built.ok, true);
  if (built.ok) {
    assert.equal(built.payload.api, 'openai-responses');
    assert.equal(built.payload.models?.length, 1);
    assert.equal(built.payload.models?.[0].id, 'opencode-go/deepseek-v4.1-flash');
    assert.equal(built.payload.models?.[0].name, '');
    assert.equal(built.payload.models?.[0].maxTokens, 384000);
    assert.deepEqual(built.payload.models?.[0].input, ['text', 'image']);
    assert.deepEqual(built.payload.models?.[0].cost, { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 });
  }
});

test('mergeBuiltinProviderPresets exposes newly added pi-ai providers before custom', () => {
  const merged = mergeBuiltinProviderPresets([
    {
      id: 'openai',
      apiProtocol: 'openai-responses',
      defaultBaseUrl: 'https://api.openai.com/v1',
      envKeyHint: 'OPENAI_API_KEY',
      modelCount: 44,
    },
    {
      id: 'future-pi-provider',
      name: 'Future Pi Provider',
      apiProtocol: 'openai-responses',
      defaultBaseUrl: 'https://api.future.example/v1',
      envKeyHint: 'FUTURE_API_KEY',
      modelCount: 12,
    },
  ]);

  assert.ok(merged.length >= PRESET_PROVIDERS.length + 1);
  assert.equal(merged[merged.length - 1].isCustom, true);
  assert.equal(isPresetProvider('future-pi-provider'), true);
  assert.equal(findPresetById('future-pi-provider')?.name, 'Future Pi Provider');
  assert.equal(findPresetById('future-pi-provider')?.apiProtocol, 'openai-responses');
  assert.equal(findPresetById('opencode-go')?.id, 'opencode-go');
  assert.equal(findPresetById('openai')?.apiProtocol, 'openai-responses');

  const apiKeyPresets = searchPresets('', { apiKeyOnly: true });
  assert.equal(apiKeyPresets.some((p: { id: string }) => p.id === 'openai-codex'), false, 'OAuth-only openai-codex is excluded from API key presets');
  assert.equal(apiKeyPresets.some((p: { id: string }) => p.id === 'openai'), true);
});

test('verifying an unknown-capability model clears catalogMetadata via null marker', () => {
  const built = validateAndBuildProviderPayload({
    id: 'openai',
    name: 'OpenAI',
    apiProtocol: 'openai-responses',
    baseUrl: '',
    apiKey: '',
    mode: 'preset',
    models: [
      {
        key: 'k1',
        id: 'gpt-6.2-sol',
        contextWindow: '272000',
        reasoning: true,
        vision: true,
        wasUnknown: true,
        unknownMetadata: false,
      },
    ],
    provider: { id: 'openai', name: 'OpenAI', hasKey: true, models: [{ id: 'gpt-6.2-sol', name: 'gpt-6.2-sol', catalogMetadata: 'unknown' }] },
    selectedPreset: findPresetById('openai') ?? null,
  });
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.equal(built.payload.models?.length, 1);
    assert.equal(built.payload.models?.[0].catalogMetadata, null);
  }
});


test('provider form helpers round-trip, clear, and validate maxTokens', () => {
  const drafts = modelDraftsFromSummary([
    { id: 'm1', name: 'm1', contextWindow: 1000000, maxTokens: 384000, reasoning: true },
  ]);
  assert.equal(drafts[0].maxTokens, '384000');

  // Clearing maxTokens on an existing model emits null so backend removes it.
  const cleared = validateAndBuildProviderPayload({
    id: 'magpie-local',
    name: 'Magpie',
    apiProtocol: 'openai-responses',
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: '',
    mode: 'custom',
    models: [{ ...drafts[0], maxTokens: '' }],
    provider: {
      id: 'magpie-local',
      name: 'Magpie',
      hasKey: true,
      models: [{ id: 'm1', name: 'm1', contextWindow: 1000000, maxTokens: 384000, reasoning: true }],
    },
    selectedPreset: null,
  });
  assert.equal(cleared.ok, true);
  if (cleared.ok) {
    assert.equal(cleared.payload.models?.[0].maxTokens, null);
  }

  // Non-positive maxTokens fails client-side validation.
  const invalid = validateAndBuildProviderPayload({
    id: 'magpie-local',
    name: 'Magpie',
    apiProtocol: 'openai-responses',
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: '',
    mode: 'custom',
    models: [{ ...drafts[0], maxTokens: '0' }],
    selectedPreset: null,
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.match(invalid.error, /最大输出长度必须为正整数/);
  }
});
