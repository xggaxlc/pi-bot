import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const globalDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-test-data-'));
process.env.PI_BOT_DATA = globalDataDir;
process.env.PI_BOT_NO_SERVE = '1';

const {
  buildThinkingLevelMap,
  extractModelsFromResponse,
  readModelsJson,
  saveProvider,
  toProviderSummary,
} = await import('../src/domain/providers.js');
const { ModelManager } = await import('../src/runtime/models.js');

after(() => {
  fs.rmSync(globalDataDir, { recursive: true, force: true });
});

test('buildThinkingLevelMap maps upstream levels correctly and sets missing to null', () => {
  const map1 = buildThinkingLevelMap(['low', 'high', 'max']);
  assert.deepEqual(map1, {
    minimal: null,
    low: 'low',
    medium: null,
    high: 'high',
    xhigh: null,
    max: 'max',
  });

  // Case insensitivity
  const map2 = buildThinkingLevelMap(['MINIMAL', 'Medium', 'XHIGH']);
  assert.deepEqual(map2, {
    minimal: 'minimal',
    low: null,
    medium: 'medium',
    high: null,
    xhigh: 'xhigh',
    max: null,
  });

  // Empty list
  const mapEmpty = buildThinkingLevelMap([]);
  assert.deepEqual(mapEmpty, {
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  });

  // Non-standard extraneous tiers ignored from standard keys
  const mapExtra = buildThinkingLevelMap(['low', 'ultra_expert', 'max']);
  assert.deepEqual(mapExtra, {
    minimal: null,
    low: 'low',
    medium: null,
    high: null,
    xhigh: null,
    max: 'max',
  });
});

test('extractModelsFromResponse extracts thinkingLevels and builds thinkingLevelMap', () => {
  const rawResponse = {
    data: [
      {
        id: 'upstream-reasoner',
        name: 'Upstream Reasoner',
        reasoning_levels: ['low', 'high', 'max'],
        context_window: 200000,
      },
      {
        id: 'upstream-normal',
        name: 'Upstream Normal',
        context_length: 32768,
      },
    ],
  };

  const models = extractModelsFromResponse(rawResponse);
  assert.equal(models.length, 2);

  assert.equal(models[0].id, 'upstream-reasoner');
  assert.equal(models[0].reasoning, true);
  assert.deepEqual(models[0].thinkingLevels, ['low', 'high', 'max']);
  assert.deepEqual(models[0].thinkingLevelMap, {
    minimal: null,
    low: 'low',
    medium: null,
    high: 'high',
    xhigh: null,
    max: 'max',
  });

  assert.equal(models[1].id, 'upstream-normal');
  assert.equal(models[1].reasoning, false);
  assert.equal(models[1].thinkingLevels, undefined);
  assert.equal(models[1].thinkingLevelMap, undefined);
});

test('saveProvider auto-completes thinkingLevelMap and persists to models.json', () => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-persist-test-'));
  const modelsPath = path.join(testDir, 'models.json');

  try {
    saveProvider(
      'custom-upstream',
      {
        name: 'Custom Upstream Provider',
        api: 'openai-completions',
        baseUrl: 'http://localhost:8080/v1',
        models: [
          {
            id: 'model-with-levels-only',
            name: 'Model Levels Only',
            reasoning: true,
            thinkingLevels: ['minimal', 'high', 'xhigh'],
          },
          {
            id: 'model-with-explicit-map',
            name: 'Model Explicit Map',
            reasoning: true,
            thinkingLevels: ['low', 'max'],
            thinkingLevelMap: {
              minimal: null,
              low: 'low',
              medium: null,
              high: null,
              xhigh: null,
              max: 'max',
            },
          },
        ],
      },
      modelsPath,
    );

    const onDisk = readModelsJson(modelsPath);
    const providerOnDisk = onDisk.providers?.['custom-upstream'] as any;
    assert.ok(providerOnDisk);
    assert.equal(providerOnDisk.models.length, 2);

    // 1. model-with-levels-only auto-generated thinkingLevelMap
    assert.deepEqual(providerOnDisk.models[0].thinkingLevels, ['minimal', 'high', 'xhigh']);
    assert.deepEqual(providerOnDisk.models[0].thinkingLevelMap, {
      minimal: 'minimal',
      low: null,
      medium: null,
      high: 'high',
      xhigh: 'xhigh',
      max: null,
    });

    // 2. model-with-explicit-map preserved
    assert.deepEqual(providerOnDisk.models[1].thinkingLevels, ['low', 'max']);
    assert.deepEqual(providerOnDisk.models[1].thinkingLevelMap, {
      minimal: null,
      low: 'low',
      medium: null,
      high: null,
      xhigh: null,
      max: 'max',
    });

    // 3. toProviderSummary returns them
    const summary = toProviderSummary('custom-upstream', providerOnDisk);
    assert.deepEqual(summary.models[0].thinkingLevels, ['minimal', 'high', 'xhigh']);
    assert.deepEqual(summary.models[0].thinkingLevelMap, {
      minimal: 'minimal',
      low: null,
      medium: null,
      high: 'high',
      xhigh: 'xhigh',
      max: null,
    });
  } finally {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
});

test('ModelManager accurately relays upstream thinking levels and clamps correctly', async () => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-manager-test-'));
  const modelsPath = path.join(testDir, 'models.json');
  const oldModelsPath = process.env.PI_MODELS_PATH;
  process.env.PI_MODELS_PATH = modelsPath;

  try {
    saveProvider(
      'precision-provider',
      {
        name: 'Precision Provider',
        api: 'openai-completions',
        baseUrl: 'http://localhost:8080/v1',
        models: [
          {
            id: 'upstream-no-medium',
            name: 'Upstream No Medium',
            reasoning: true,
            thinkingLevels: ['low', 'high', 'max'],
            thinkingLevelMap: {
              minimal: null,
              low: 'low',
              medium: null,
              high: 'high',
              xhigh: null,
              max: 'max',
            },
          },
          {
            id: 'upstream-with-xhigh',
            name: 'Upstream With XHigh',
            reasoning: true,
            thinkingLevels: ['minimal', 'xhigh'],
          },
        ],
      },
      modelsPath,
    );

    const manager = new ModelManager();
    await manager.init();

    // 1. list() output
    const list = manager.list();
    const model1 = list.find((m) => m.id === 'upstream-no-medium');
    assert.ok(model1);
    // Must contain off, low, high, max; must NOT contain medium or minimal or xhigh
    assert.deepEqual(model1.thinkingLevels, ['off', 'low', 'high', 'max']);

    const model2 = list.find((m) => m.id === 'upstream-with-xhigh');
    assert.ok(model2);
    assert.deepEqual(model2.thinkingLevels, ['off', 'minimal', 'xhigh']);

    // 2. supportedThinkingLevels()
    const ref1 = { provider: 'precision-provider', modelId: 'upstream-no-medium' };
    assert.deepEqual(manager.supportedThinkingLevels(ref1), ['off', 'low', 'high', 'max']);

    const ref2 = { provider: 'precision-provider', modelId: 'upstream-with-xhigh' };
    assert.deepEqual(manager.supportedThinkingLevels(ref2), ['off', 'minimal', 'xhigh']);

    // 3. clampThinkingLevel()
    // Supported: [off, low, high, max]
    // medium is missing -> clamps to nearest supported level (high)
    const clampedMedium = manager.clampThinkingLevel(ref1, 'medium');
    assert.equal(model1.thinkingLevels.includes(clampedMedium), true);
    assert.notEqual(clampedMedium, 'medium');

    // minimal is missing -> clamps to low
    const clampedMinimal = manager.clampThinkingLevel(ref1, 'minimal');
    assert.equal(model1.thinkingLevels.includes(clampedMinimal), true);
    assert.equal(clampedMinimal, 'low');

    // max exists -> remains max
    assert.equal(manager.clampThinkingLevel(ref1, 'max'), 'max');
    // xhigh is missing -> clamps to max or high
    const clampedXhigh = manager.clampThinkingLevel(ref1, 'xhigh');
    assert.equal(model1.thinkingLevels.includes(clampedXhigh), true);
  } finally {
    if (oldModelsPath !== undefined) {
      process.env.PI_MODELS_PATH = oldModelsPath;
    } else {
      delete process.env.PI_MODELS_PATH;
    }
    fs.rmSync(testDir, { recursive: true, force: true });
  }
});

test("saveProvider defaults missing or null apiKey to 'dummy' for keyless endpoints", () => {
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-dummy-key-test-'));
  const modelsPath = path.join(testDir, 'models.json');

  try {
    saveProvider(
      'ollama-local',
      {
        name: 'Ollama Local',
        api: 'openai-completions',
        baseUrl: 'http://localhost:11434/v1',
        models: [{ id: 'llama3:latest', name: 'Llama 3' }],
      },
      modelsPath,
    );

    const onDisk = readModelsJson(modelsPath);
    assert.equal(
      (onDisk.providers?.['ollama-local'] as any)?.apiKey,
      'dummy',
      "unspecified key must default to 'dummy' to keep models available to Pi",
    );
  } finally {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
});

test('createBot and createBotFromTemplate generate pure alphanumeric safe IDs for Chinese names', async () => {
  const { DomainStore } = await import('../src/domain/store.js');
  const store = new DomainStore();

  // 1. Chinese name produces bot-<fingerprint>
  const botChinese = store.createBot({ name: '中文助理' });
  assert.equal(botChinese.name, '中文助理');
  assert.match(botChinese.id, /^bot-[a-z0-9]{4}$/);
  // 正则里就是要匹配「ASCII 之外」的字符，控制字符区间是有意的（不是笔误）。
  // oxlint-disable-next-line eslint/no-control-regex -- explicitly assert pure ASCII IDs
  assert.equal(/[^\x00-\x7F]/.test(botChinese.id), false, 'ID must not contain non-ASCII characters');

  // 2. English name is preserved as slug
  const botEnglish = store.createBot({ name: 'EnglishHelper' });
  assert.equal(botEnglish.name, 'EnglishHelper');
  assert.equal(botEnglish.id, 'englishhelper');

  // 3. createBotFromTemplate with Chinese name uses template prefix + fingerprint
  const botFromTpl = store.createBotFromTemplate('dev', { name: '开发专家' });
  assert.equal(botFromTpl.name, '开发专家');
  assert.match(botFromTpl.id, /^dev-[a-z0-9]{4}$/);
  // oxlint-disable-next-line eslint/no-control-regex -- explicitly assert pure ASCII IDs
  assert.equal(/[^\x00-\x7F]/.test(botFromTpl.id), false, 'Template bot ID must be pure ASCII');
});

test('toThreadEntry preserves assistant error messages instead of dropping them', async () => {
  const { createLiveView } = await import('../src/runtime/live-view.js');
  const live = createLiveView({} as any);

  // 1. Assistant message with stopReason === 'error' and errorMessage
  const errorEntry = live.toThreadEntry({
    id: 101,
    kind: 'pi.message',
    model: [
      {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: 'Provider is not configured: custom-llm',
      },
    ],
  } as any);
  assert.ok(errorEntry);
  assert.equal(errorEntry.role, 'assistant');
  assert.equal(errorEntry.error, 'Provider is not configured: custom-llm');
  assert.equal(errorEntry.text, '[调用失败: Provider is not configured: custom-llm]');

  // 2. Assistant message without text and without error is dropped as before
  const emptyEntry = live.toThreadEntry({
    id: 102,
    kind: 'pi.message',
    model: [
      {
        role: 'assistant',
        content: [],
      },
    ],
  } as any);
  assert.equal(emptyEntry, undefined);
});


test('extractModelsFromResponse parses max output token conventions without confusing legacy max_tokens', () => {
  const models = extractModelsFromResponse({
    data: [
      {
        id: 'team-gateway-openkodo',
        context_window: 1000000,
        max_output_tokens: 384000,
      },
      {
        id: 'openrouter-style',
        context_length: 200000,
        top_provider: { max_completion_tokens: 64000 },
      },
      {
        id: 'gemini-style',
        inputTokenLimit: 1048576,
        outputTokenLimit: 65536,
      },
      {
        id: 'anthropic-proxy-style',
        max_input_tokens: 200000,
        max_tokens: 32000,
      },
      {
        id: 'legacy-max-tokens-as-context',
        max_tokens: 32768,
      },
    ],
  });

  assert.equal(models[0].contextWindow, 1000000);
  assert.equal(models[0].maxTokens, 384000);

  assert.equal(models[1].contextWindow, 200000);
  assert.equal(models[1].maxTokens, 64000);

  assert.equal(models[2].contextWindow, 1048576);
  assert.equal(models[2].maxTokens, 65536);

  assert.equal(models[3].contextWindow, 200000);
  assert.equal(models[3].maxTokens, 32000);

  assert.equal(models[4].contextWindow, 32768);
  assert.equal(models[4].maxTokens, undefined);
});
