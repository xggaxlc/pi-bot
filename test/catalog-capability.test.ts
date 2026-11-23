import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import test from 'node:test';
import { defaultCatalogStorePath, pruneCatalogBackedModels, providerCatalog } from '../src/domain/catalog-coverage.js';
import { refreshProviderCatalog } from '../src/domain/provider-refresh.js';
import { readModelsJson, writeModelsJson } from '../src/domain/providers.js';
import { ModelManager } from '../src/runtime/models.js';

/**
 * Issue #487 — a discovered model id must not erase what the catalog declares about it.
 *
 * The whole chain is exercised for real: a local discovery endpoint -> `refreshProviderCatalog` ->
 * models.json -> `ModelManager.list()` -> `resolveThinkingLevels`. Nothing here stubs the catalog or the
 * resolver, so the negative controls below fail for the right reason (they remove the skip of ID-only
 * entries / the "explicit capability wins" rule, not a mock).
 */

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-capability-'));
const modelsFile = path.join(dir, 'models.json');
process.env.PI_MODELS_PATH = modelsFile;
process.env.PI_BOT_ALLOW_PRIVATE_FETCH = '1';

/** The API channel's pi.dev declaration: reasoning, and `minimal` explicitly unsupported. */
const THINKING_MAP = {
  off: null,
  minimal: null,
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
} as const;

/** What `resolveThinkingLevels` must answer for a model carrying the map above. */
const CATALOG_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

const astra = {
  id: 'gpt-6.2-astra',
  name: 'GPT 6.2 Astra',
  type: 'chat',
  provider: 'openai',
  api: 'openai-responses',
  baseUrl: 'https://api.openai.com/v1',
  reasoning: true,
  thinkingLevelMap: { ...THINKING_MAP },
  input: ['text', 'image'],
  contextWindow: 400_000,
  maxTokens: 128_000,
  cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
};

/**
 * Writes pi-ai's persisted remote catalog (`models-store.json`) for `openai`.
 *
 * The `nonce` keeps the file revision distinct between tests: pi-ai caches the parsed store per path and
 * only re-reads it when the file revision changes, while `providerCatalog` always reads the file itself.
 */
function writeCatalog(models: Record<string, unknown>[], lastModified: number): void {
  const storePath = defaultCatalogStorePath();
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(
    storePath,
    JSON.stringify(
      {
        openai: {
          models,
          lastModified,
          checkedAt: Date.now(),
          nonce: 'x'.repeat(1 + Math.floor(Math.random() * 8)),
        },
      },
      null,
      2,
    ),
  );
}

/** models.json for the API channel: a saved connection, plus whatever model list the test starts from. */
function seedProvider(
  models: Record<string, unknown>[],
  baseUrl = 'http://127.0.0.1:1/v1',
  api = 'openai-responses',
): void {
  writeModelsJson(
    {
      providers: {
        openai: { api, apiKey: 'fixture-key', baseUrl, models },
      },
    },
    modelsFile,
  );
}

async function startDiscoveryServer(ids: string[]): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

async function seededProvider(
  ids: string[],
  models: Record<string, unknown>[],
  api = 'openai-responses',
): Promise<{
  close: () => Promise<void>;
  refresh: () => Promise<{ added: number; discovered: number; unknown: number }>;
}> {
  const server = await startDiscoveryServer(ids);
  seedProvider(models, server.baseUrl, api);
  return { close: server.close, refresh: () => refreshProviderCatalog('openai', modelsFile) };
}

async function freshManager(): Promise<ModelManager> {
  const manager = new ModelManager();
  await manager.init();
  return manager;
}

const modelEntries = (): Record<string, unknown>[] =>
  readModelsJson(modelsFile).providers!.openai.models as Record<string, unknown>[];

test('a catalog-covered model is not written as an ID-only entry and keeps its thinking levels', async () => {
  const provider = await seededProvider(['gpt-6.2-astra', 'gpt-6.2-sol'], []);
  try {
    writeCatalog([astra], Date.now());
    // Only `sol` is unknown to the catalog: `astra` must not be degraded into an entry of its own.
    assert.deepEqual(await provider.refresh(), { added: 1, discovered: 2, unknown: 1 });
    assert.deepEqual(modelEntries(), [{ id: 'gpt-6.2-sol', name: 'gpt-6.2-sol', catalogMetadata: 'unknown' }]);

    const manager = await freshManager();
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-6.2-astra' }), CATALOG_LEVELS);
    // The id the catalog really does not know stays honest: no fabricated capability.
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-6.2-sol' }), ['off']);
  } finally {
    await provider.close();
  }
});

// Negative control for the test above: with no catalog coverage the very same id yields ['off'],
// which is exactly what #487 reported (no thinking selector). Drop the `catalog.has()` skip in
// provider-refresh.ts and the first test goes red instead.
test('without catalog coverage the same id is still stored as an unknown, off-only model', async () => {
  const provider = await seededProvider(['gpt-6.2-astra'], []);
  try {
    writeCatalog([], 0);
    assert.deepEqual(await provider.refresh(), { added: 1, discovered: 1, unknown: 1 });
    assert.deepEqual(modelEntries(), [{ id: 'gpt-6.2-astra', name: 'gpt-6.2-astra', catalogMetadata: 'unknown' }]);
    const manager = await freshManager();
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-6.2-astra' }), ['off']);
  } finally {
    await provider.close();
  }
});

// Negative control for the red line "the user's explicit capability always wins": drop the
// `CAPABILITY_KEYS` guard in catalog-coverage.ts and this test goes red.
test('an explicit reasoning:false survives both a refresh and the startup heal', async () => {
  const declared = [
    { id: 'gpt-6.2-astra', name: 'Turned off on purpose', reasoning: false },
    // The "not in the catalog" marker alone does not make the user's own declaration disposable.
    { id: 'gpt-6.2-sol', catalogMetadata: 'unknown', reasoning: false },
  ];
  const provider = await seededProvider(['gpt-6.2-astra', 'gpt-6.2-sol'], declared);
  try {
    writeCatalog([astra, { ...astra, id: 'gpt-6.2-sol', name: 'GPT 6.2 Sol' }], Date.now());
    await provider.refresh();
    assert.deepEqual(modelEntries(), declared);
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 0, filled: 0 });
    assert.deepEqual(modelEntries(), declared);

    const manager = await freshManager();
    for (const modelId of ['gpt-6.2-astra', 'gpt-6.2-sol']) {
      assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId }), ['off']);
    }
  } finally {
    await provider.close();
  }
});

test('an upgraded instance heals itself on startup: the ID-only entry is dropped and levels come back', async () => {
  const provider = await seededProvider([], [
    { id: 'gpt-6.2-astra', name: 'gpt-6.2-astra', catalogMetadata: 'unknown' },
  ]);
  try {
    writeCatalog([astra], Date.now());
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 1, filled: 0 });
    assert.deepEqual(modelEntries(), []);

    // Real startup path: `ModelManager.init()` heals before the runtime reads models.json.
    seedProvider([{ id: 'gpt-6.2-astra', name: 'gpt-6.2-astra', catalogMetadata: 'unknown' }]);
    const manager = await freshManager();
    assert.deepEqual(modelEntries(), []);
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-6.2-astra' }), CATALOG_LEVELS);
  } finally {
    await provider.close();
  }
});

test('a thin entry that also carries user fields is backfilled instead of deleted', async () => {
  const provider = await seededProvider([], [
    {
      id: 'gpt-6.2-astra',
      name: 'My label',
      contextWindow: 1234,
      input: ['text', 'image'],
      catalogMetadata: 'unknown',
    },
  ]);
  try {
    writeCatalog([astra], Date.now());
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 0, filled: 1 });
    const [entry] = modelEntries();
    assert.equal(entry.name, 'My label');
    assert.equal(entry.contextWindow, 1234);
    assert.deepEqual(entry.input, ['text', 'image']);
    assert.equal(entry.reasoning, true);
    assert.deepEqual(entry.thinkingLevelMap, { ...THINKING_MAP });
    assert.equal('catalogMetadata' in entry, false);

    const manager = await freshManager();
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-6.2-astra' }), CATALOG_LEVELS);
  } finally {
    await provider.close();
  }
});

test('a catalog older than the built-in model data is not treated as fact', async () => {
  const provider = await seededProvider(['gpt-6.2-astra'], [
    { id: 'gpt-6.2-astra', name: 'gpt-6.2-astra', catalogMetadata: 'unknown' },
  ]);
  try {
    // 1970: older than the data shipped with pi, so pi-ai itself would ignore this overlay.
    writeCatalog([astra], 1);
    assert.equal(providerCatalog('openai').has('gpt-6.2-astra'), false);
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 0, filled: 0 });
    assert.deepEqual(await provider.refresh(), { added: 0, discovered: 1, unknown: 0 });
    assert.deepEqual(modelEntries(), [{ id: 'gpt-6.2-astra', name: 'gpt-6.2-astra', catalogMetadata: 'unknown' }]);

    const manager = await freshManager();
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-6.2-astra' }), ['off']);
  } finally {
    await provider.close();
  }
});

// A catalog entry only answers for a connection that routes through the same API: here models.json is
// what declares the routing, so the entry has to survive even though the catalog knows the id.
test('a connection speaking another API keeps its own entry instead of trusting the catalog', async () => {
  const declared = [{ id: 'gpt-6.2-astra', name: 'Routed elsewhere', catalogMetadata: 'unknown' }];
  const provider = await seededProvider(['gpt-6.2-astra'], declared, 'anthropic-messages');
  try {
    writeCatalog([astra], Date.now());
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 0, filled: 0 });
    assert.deepEqual(modelEntries(), declared);
    assert.deepEqual(await provider.refresh(), { added: 0, discovered: 1, unknown: 0 });
    assert.deepEqual(modelEntries(), declared);
  } finally {
    await provider.close();
  }
});
