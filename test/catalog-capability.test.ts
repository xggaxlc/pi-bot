import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import test from 'node:test';
import { defaultCatalogStorePath, pruneCatalogBackedModels, providerCatalog } from '../src/domain/catalog-coverage.js';
import { refreshProviderCatalog } from '../src/domain/provider-refresh.js';
import { readModelsJson, saveProvider, writeModelsJson } from '../src/domain/providers.js';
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
  id: 'gpt-99-astra-test',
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

/** `models` may be bare ids or full discovery entries: some vendors report a context window too. */
async function startDiscoveryServer(
  models: (string | Record<string, unknown>)[],
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: models.map((m) => (typeof m === 'string' ? { id: m } : m)) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

async function seededProvider(
  ids: (string | Record<string, unknown>)[],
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

/** Edits one saved entry the way the settings UI or a hand edit would: only the given keys change. */
function patchEntry(id: string, patch: Record<string, unknown>): void {
  const data = readModelsJson(modelsFile);
  const models = data.providers!.openai.models as Record<string, unknown>[];
  const entry = models.find((m) => m.id === id);
  assert.ok(entry, `entry ${id} not found`);
  Object.assign(entry, patch);
  writeModelsJson(data, modelsFile);
}

test('a catalog-covered model is not written as an ID-only entry and keeps its thinking levels', async () => {
  const provider = await seededProvider(['gpt-99-astra-test', 'gpt-99-sol-test'], []);
  try {
    writeCatalog([astra], Date.now());
    // Only `sol` is unknown to the catalog: `astra` must not be degraded into an entry of its own.
    assert.deepEqual(await provider.refresh(), { added: 1, discovered: 2, unknown: 1 });
    assert.deepEqual(modelEntries(), [
      {
        id: 'gpt-99-sol-test',
        name: 'gpt-99-sol-test',
        catalogMetadata: 'unknown',
        catalogBaseline: { name: 'gpt-99-sol-test' },
      },
    ]);

    const manager = await freshManager();
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-99-astra-test' }), CATALOG_LEVELS);
    // The id the catalog really does not know stays honest: no fabricated capability.
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-99-sol-test' }), ['off']);
  } finally {
    await provider.close();
  }
});

// Negative control for the test above: with no catalog coverage the very same id yields ['off'],
// which is exactly what #487 reported (no thinking selector). Drop the `catalog.has()` skip in
// provider-refresh.ts and the first test goes red instead.
test('without catalog coverage the same id is still stored as an unknown, off-only model', async () => {
  const provider = await seededProvider(['gpt-99-astra-test'], []);
  try {
    writeCatalog([], 0);
    assert.deepEqual(await provider.refresh(), { added: 1, discovered: 1, unknown: 1 });
    assert.deepEqual(modelEntries(), [
      {
        id: 'gpt-99-astra-test',
        name: 'gpt-99-astra-test',
        catalogMetadata: 'unknown',
        catalogBaseline: { name: 'gpt-99-astra-test' },
      },
    ]);
    const manager = await freshManager();
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-99-astra-test' }), ['off']);
  } finally {
    await provider.close();
  }
});

// Negative control for the red line "the user's explicit capability always wins": drop the
// `CAPABILITY_KEYS` guard in catalog-coverage.ts and this test goes red.
test('an explicit reasoning:false survives both a refresh and the startup heal', async () => {
  const declared = [
    { id: 'gpt-99-astra-test', name: 'Turned off on purpose', reasoning: false },
    // The "not in the catalog" marker alone does not make the user's own declaration disposable.
    { id: 'gpt-99-sol-test', catalogMetadata: 'unknown', reasoning: false },
  ];
  const provider = await seededProvider(['gpt-99-astra-test', 'gpt-99-sol-test'], declared);
  try {
    writeCatalog([astra, { ...astra, id: 'gpt-99-sol-test', name: 'GPT 6.2 Sol' }], Date.now());
    await provider.refresh();
    assert.deepEqual(modelEntries(), declared);
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 0, filled: 0 });
    assert.deepEqual(modelEntries(), declared);

    const manager = await freshManager();
    for (const modelId of ['gpt-99-astra-test', 'gpt-99-sol-test']) {
      assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId }), ['off']);
    }
  } finally {
    await provider.close();
  }
});

/**
 * Issue #494 — the heal may only drop a thin entry when nothing of the user's is lost.
 *
 * A thin entry is `{id, name, contextWindow?, catalogMetadata}`, so "did the user touch it?" cannot be
 * answered from the field *names*: a model the user only renamed, or only re-scoped, leaves exactly the
 * field set the writer produced. The writer therefore records the values it wrote (`catalogBaseline`)
 * and the heal compares against them.
 */
test('a thin entry the user only renamed keeps the name and still gains the capability', async () => {
  const provider = await seededProvider(['gpt-99-astra-test'], []);
  try {
    writeCatalog([], 0);
    assert.deepEqual(await provider.refresh(), { added: 1, discovered: 1, unknown: 1 });
    // What the refresh wrote, baseline included — the only evidence the heal may trust.
    assert.deepEqual(modelEntries(), [
      {
        id: 'gpt-99-astra-test',
        name: 'gpt-99-astra-test',
        catalogMetadata: 'unknown',
        catalogBaseline: { name: 'gpt-99-astra-test' },
      },
    ]);
    const runtime = await freshManager();
    assert.equal(runtime.models.getError(), undefined); // bookkeeping must not break models.json parsing
    patchEntry('gpt-99-astra-test', { name: '我的 6.2' });

    // The catalog learns the id afterwards: the user's name has to survive the startup heal.
    writeCatalog([astra], Date.now());
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 0, filled: 1 });
    const [entry] = modelEntries();
    assert.equal(entry.name, '我的 6.2');
    assert.equal(entry.reasoning, true);
    assert.deepEqual(entry.thinkingLevelMap, { ...THINKING_MAP });
    assert.equal('catalogMetadata' in entry, false);
    assert.equal('catalogBaseline' in entry, false);

    const manager = await freshManager();
    assert.equal(manager.list().find((m) => m.id === 'gpt-99-astra-test')?.name, '我的 6.2');
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-99-astra-test' }), CATALOG_LEVELS);
  } finally {
    await provider.close();
  }
});

test('a thin entry the user only re-scoped keeps the context window and still gains the capability', async () => {
  // Discovery reports a context window here, so the writer records one in the baseline too.
  const provider = await seededProvider([{ id: 'gpt-99-astra-test', context_window: 128_000 }], []);
  try {
    writeCatalog([], 0);
    assert.deepEqual(await provider.refresh(), { added: 1, discovered: 1, unknown: 1 });
    assert.deepEqual(modelEntries(), [
      {
        id: 'gpt-99-astra-test',
        name: 'gpt-99-astra-test',
        contextWindow: 128_000,
        catalogMetadata: 'unknown',
        catalogBaseline: { name: 'gpt-99-astra-test', contextWindow: 128_000 },
      },
    ]);
    patchEntry('gpt-99-astra-test', { contextWindow: 200_000 });

    writeCatalog([astra], Date.now());
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 0, filled: 1 });
    const [entry] = modelEntries();
    assert.equal(entry.contextWindow, 200_000);
    assert.equal(entry.reasoning, true);

    const manager = await freshManager();
    assert.equal(manager.list().find((m) => m.id === 'gpt-99-astra-test')?.contextWindow, 200_000);
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-99-astra-test' }), CATALOG_LEVELS);
  } finally {
    await provider.close();
  }
});

// Negative control for the two tests above: judge "untouched" by field names again (drop every thin
// entry) and both go red — the rename and the re-scoped context window are silently thrown away.
test('an untouched entry this build wrote is still dropped once the catalog knows the id', async () => {
  const provider = await seededProvider(['gpt-99-astra-test'], []);
  try {
    writeCatalog([], 0);
    await provider.refresh();
    writeCatalog([astra], Date.now());
    // The baseline matches the current values: nothing user-authored, so the catalog answers again.
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 1, filled: 0 });
    assert.deepEqual(modelEntries(), []);

    const manager = await freshManager();
    const listed = manager.list().find((m) => m.id === 'gpt-99-astra-test');
    // The catalog's own numbers, not the runtime default a kept entry would pin.
    assert.equal(listed?.contextWindow, astra.contextWindow);
    assert.equal(listed?.name, astra.name);
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-99-astra-test' }), CATALOG_LEVELS);
  } finally {
    await provider.close();
  }
});

// The counterpart for an entry this build cannot attribute (written before the baseline existed): the
// origin of `name` / `contextWindow` is unknowable, so nothing is deleted — the capability is filled in.
// Negative control for the "capability is never lost" half: drop the backfill and this goes red on levels.
test('a legacy entry without a baseline is kept, and the startup heal only fills its capability', async () => {
  const declared = [
    { id: 'gpt-99-astra-test', name: 'gpt-99-astra-test', contextWindow: 64_000, catalogMetadata: 'unknown' },
  ];
  const provider = await seededProvider([], declared);
  try {
    writeCatalog([astra], Date.now());
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 0, filled: 1 });
    const [entry] = modelEntries();
    assert.equal(entry.name, 'gpt-99-astra-test');
    assert.equal(entry.contextWindow, 64_000);
    assert.equal(entry.reasoning, true);
    assert.deepEqual(entry.thinkingLevelMap, { ...THINKING_MAP });
    assert.equal('catalogMetadata' in entry, false);

    // Real startup path: `ModelManager.init()` heals before the runtime reads models.json.
    seedProvider(declared);
    const manager = await freshManager();
    assert.equal(modelEntries()[0]!.reasoning, true);
    const listed = manager.list().find((m) => m.id === 'gpt-99-astra-test');
    assert.equal(listed?.contextWindow, 64_000);
    assert.equal(listed?.name, 'gpt-99-astra-test');
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-99-astra-test' }), CATALOG_LEVELS);
  } finally {
    await provider.close();
  }
});

// Verifying an unknown model asserts its facts: the marker and the write baseline behind it both go, so
// the entry cannot later be mistaken for bookkeeping this platform still owns.
test('asserting a model\'s facts clears the write baseline along with the marker', () => {
  seedProvider([
    { id: 'gpt-99-astra-test', name: 'gpt-99-astra-test', catalogMetadata: 'unknown', catalogBaseline: { name: 'gpt-99-astra-test' } },
  ]);
  saveProvider('openai', { models: [{ id: 'gpt-99-astra-test', catalogMetadata: null, reasoning: true }] }, modelsFile);
  const [entry] = modelEntries();
  assert.equal(entry!.reasoning, true);
  assert.equal('catalogMetadata' in entry!, false);
  assert.equal('catalogBaseline' in entry!, false);
});

test('a thin entry that also carries user fields is backfilled instead of deleted', async () => {
  const provider = await seededProvider([], [
    {
      id: 'gpt-99-astra-test',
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
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-99-astra-test' }), CATALOG_LEVELS);
  } finally {
    await provider.close();
  }
});

test('a catalog older than the built-in model data is not treated as fact', async () => {
  const provider = await seededProvider(['gpt-99-astra-test'], [
    { id: 'gpt-99-astra-test', name: 'gpt-99-astra-test', catalogMetadata: 'unknown' },
  ]);
  try {
    // 1970: older than the data shipped with pi, so pi-ai itself would ignore this overlay.
    writeCatalog([astra], 1);
    assert.equal(providerCatalog('openai').has('gpt-99-astra-test'), false);
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 0, filled: 0 });
    assert.deepEqual(await provider.refresh(), { added: 0, discovered: 1, unknown: 0 });
    assert.deepEqual(modelEntries(), [{ id: 'gpt-99-astra-test', name: 'gpt-99-astra-test', catalogMetadata: 'unknown' }]);

    const manager = await freshManager();
    assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-99-astra-test' }), ['off']);
  } finally {
    await provider.close();
  }
});

// A catalog entry only answers for a connection that routes through the same API: here models.json is
// what declares the routing, so the entry has to survive even though the catalog knows the id.
test('a connection speaking another API keeps its own entry instead of trusting the catalog', async () => {
  const declared = [{ id: 'gpt-99-astra-test', name: 'Routed elsewhere', catalogMetadata: 'unknown' }];
  const provider = await seededProvider(['gpt-99-astra-test'], declared, 'anthropic-messages');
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


test('issue #494 baseline protects user-edited maxTokens while dropping untouched discovery maxTokens', async () => {
  const provider = await seededProvider([{ id: 'gpt-99-astra-test', context_window: 128_000, max_output_tokens: 64_000 }], []);
  try {
    writeCatalog([], 0);
    assert.deepEqual(await provider.refresh(), { added: 1, discovered: 1, unknown: 1 });
    assert.deepEqual(modelEntries(), [
      {
        id: 'gpt-99-astra-test',
        name: 'gpt-99-astra-test',
        contextWindow: 128_000,
        maxTokens: 64_000,
        catalogMetadata: 'unknown',
        catalogBaseline: { name: 'gpt-99-astra-test', contextWindow: 128_000, maxTokens: 64_000 },
      },
    ]);

    // Untouched entry is dropped once the catalog learns the id.
    writeCatalog([astra], Date.now());
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 1, filled: 0 });
    assert.deepEqual(modelEntries(), []);

    // Re-seed from discovery, then user edits maxTokens -> preserved and backfilled.
    writeCatalog([], 0);
    await provider.refresh();
    patchEntry('gpt-99-astra-test', { maxTokens: 384_000 });
    writeCatalog([astra], Date.now());
    assert.deepEqual(pruneCatalogBackedModels({ modelsPath: modelsFile }), { removed: 0, filled: 1 });
    const [entry] = modelEntries();
    assert.equal(entry!.maxTokens, 384_000);
    assert.equal(entry!.reasoning, true);
    assert.deepEqual(entry!.thinkingLevelMap, { ...THINKING_MAP });
  } finally {
    await provider.close();
  }
});
