import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

/**
 * Issue #495 — the catalog self-heal must not blank the ChatGPT subscription models.
 *
 * #492 heals models.json after a catalog refresh and then rebuilds the runtime so the picker picks the
 * healed file up. That rebuild also recreated the *subscription* runtime, whose account catalog exists in
 * memory only (its own models.json is `{}`): the ChatGPT 订阅 group went empty and stayed empty until the
 * next manual catalog sync (#495).
 *
 * Everything below walks the real path: a real `ModelManager`, the real pi-ai runtimes, the real heal and the
 * real rebuild. Only the account catalog HTTP call is stubbed (`DirectConnection.fetchCatalog`) — there is no
 * offline equivalent of `https://api.openai.com/v1/models`, and a test must never call it.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subscription-heal-'));
process.env.PI_BOT_DATA = path.join(root, 'data');
process.env.PI_CODING_AGENT_DIR = path.join(root, 'cli');
process.env.PI_OFFLINE = '1';
process.env.PI_MODELS_PATH = path.join(root, 'models.json');

const dataDir = process.env.PI_BOT_DATA;
const modelsFile = process.env.PI_MODELS_PATH;
/** The subscription runtime's own credential store (`ModelManager.createRuntime`). */
const directAuth = path.join(dataDir, 'model-runtime', 'direct', 'auth.json');

const { ModelManager } = await import('../src/runtime/models.js');
const { DIRECT } = await import('../src/runtime/direct-models.js');
const { defaultCatalogStorePath } = await import('../src/domain/catalog-coverage.js');
const { readModelsJson, writeModelsJson } = await import('../src/domain/providers.js');

after(() => fs.rmSync(root, { recursive: true, force: true }));

/** Only the parts of `DirectConnection` this file needs (its account catalog is stubbed). */
interface SubscriptionConnection {
  entries: { id: string; name: string; selectable: boolean }[];
  status: 'empty' | 'available' | 'stale';
  fetchCatalog: unknown;
  refresh: () => Promise<void>;
}

const connection = (manager: InstanceType<typeof ModelManager>): SubscriptionConnection =>
  (manager as unknown as { directConnection: SubscriptionConnection }).directConnection;

/** Feed `DirectConnection.refresh()` the account catalog it would have fetched. */
function stubAccountCatalog(target: SubscriptionConnection, slugs: string[]): void {
  target.fetchCatalog = async (url: string) => {
    assert.equal(url, 'https://api.openai.com/v1/models');
    return { ok: true, body: JSON.stringify({ models: slugs.map((slug) => ({ slug, display_name: slug })) }) };
  };
}

const OAUTH = {
  type: 'oauth',
  access: 'fixture-direct-access',
  refresh: 'fixture-direct-refresh',
  expires: Date.now() + 3_600_000,
  scopes: ['chatgpt.tokens.use.direct'],
  clientId: 'fixture-client',
};

/** What the pi.dev catalog says about `gpt-99-astra-test`: reasoning, with `minimal` unsupported. */
const THINKING_MAP = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
const CATALOG_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const KNOWN_MODEL = {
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

/** pi-ai's persisted pi.dev catalog, newer than the built-in data so `providerCatalog()` trusts it. */
function writeCatalog(models: Record<string, unknown>[]): void {
  const storePath = defaultCatalogStorePath();
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(
    storePath,
    JSON.stringify({ openai: { models, lastModified: Date.now(), checkedAt: Date.now() } }, null, 2),
  );
}

/** models.json written by the #487 build: an ID-only card the catalog already answers for. */
function seedThinCards(models: Record<string, unknown>[]): void {
  writeModelsJson(
    {
      providers: {
        openai: { api: 'openai-responses', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture-api-key', models },
      },
    },
    modelsFile,
  );
}

const configuredModels = (): Record<string, unknown>[] =>
  (readModelsJson(modelsFile).providers?.openai?.models ?? []) as Record<string, unknown>[];

const subscriptionIds = (manager: InstanceType<typeof ModelManager>): string[] =>
  manager
    .list()
    .filter((model) => model.provider === DIRECT)
    .map((model) => model.id);

/** Connect the subscription account the way a real login would leave it: credential + account catalog. */
async function connectSubscription(manager: InstanceType<typeof ModelManager>): Promise<string[]> {
  const slugs = manager
    .models.getModels('openai')
    .filter((model) => model.api === 'openai-responses')
    .slice(0, 2)
    .map((model) => model.id);
  assert.equal(slugs.length, 2, 'the built-in catalog must still offer ChatGPT subscription models');
  fs.mkdirSync(path.dirname(directAuth), { recursive: true });
  fs.writeFileSync(directAuth, JSON.stringify({ openai: OAUTH }));
  // The subscription runtime owns this credential store, so it has to re-read it before it counts as
  // connected (`isUsingSubscription`). Routing the refresh through DIRECT is what `refreshDirect()` does.
  await manager.models.refresh({ providers: [DIRECT], allowNetwork: false });
  const target = connection(manager);
  stubAccountCatalog(target, slugs);
  await target.refresh();
  assert.equal(target.status, 'available');
  await manager.refreshAvailability();
  assert.deepEqual(subscriptionIds(manager).sort(), [...slugs].sort());
  return slugs;
}

/** Forget any catalog a previous test persisted, so `init()` really has no idea what the id is. */
function clearCatalog(): void {
  fs.rmSync(defaultCatalogStorePath(), { force: true });
}

test('the self-heal leaves the ChatGPT subscription catalog untouched', async () => {
  // An upgraded instance: the ID-only card is on disk, and the catalog the last refresh persisted does not
  // know the id yet. No account connected, so `init()` has no reason to touch the network.
  fs.rmSync(directAuth, { force: true });
  clearCatalog();
  seedThinCards([{ id: KNOWN_MODEL.id, name: KNOWN_MODEL.id, catalogMetadata: 'unknown' }]);
  const manager = new ModelManager();
  await manager.init();
  assert.equal(manager.models.getModel('openai', KNOWN_MODEL.id)?.reasoning, false, 'the thin card degrades the model');
  assert.deepEqual(
    manager.supportedThinkingLevels({ provider: 'openai', modelId: KNOWN_MODEL.id }),
    ['off'],
    'the thin card left the model with no thinking levels to offer',
  );

  const slugs = await connectSubscription(manager);
  const before = subscriptionIds(manager);

  const internals = manager as unknown as {
    baseRuntime: { dispose: () => Promise<void> };
    directConnection: SubscriptionConnection & { runtime: { dispose: () => Promise<void> } };
  };
  const oldBase = internals.baseRuntime;
  const reusedDirect = internals.directConnection.runtime;
  let oldBaseDisposed = 0;
  let reusedDirectDisposed = 0;
  const origBaseDispose = oldBase.dispose.bind(oldBase);
  const origDirectDispose = reusedDirect.dispose.bind(reusedDirect);
  oldBase.dispose = async () => { oldBaseDisposed += 1; await origBaseDispose(); };
  reusedDirect.dispose = async () => { reusedDirectDisposed += 1; await origDirectDispose(); };

  // The live catalog now knows the id: the next refresh heals models.json and rebuilds the runtime (#492).
  writeCatalog([KNOWN_MODEL]);
  await manager.syncRemoteCatalogs();

  assert.equal(oldBaseDisposed, 1, 'rebuildRuntime must dispose the retired base runtime');
  assert.equal(reusedDirectDisposed, 0, 'rebuildRuntime must NOT dispose the reused direct subscription runtime');

  // The heal really ran — and under the #496 rules the card is not dropped: an entry without a recorded
  // baseline cannot be attributed to this build, so it keeps its fields and only gains the capability.
  assert.deepEqual(configuredModels(), [
    { id: KNOWN_MODEL.id, name: KNOWN_MODEL.id, reasoning: true, thinkingLevelMap: THINKING_MAP },
  ]);
  // The rebuilt runtime serves the healed file: the model grew from `['off']` to the catalog's five levels.
  assert.equal(manager.models.getModel('openai', KNOWN_MODEL.id)?.reasoning, true);
  assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: KNOWN_MODEL.id }), CATALOG_LEVELS);
  // …and the models.json side is the *only* side that was rebuilt: the account catalog survives it (#495).
  assert.deepEqual(subscriptionIds(manager), before);
  assert.deepEqual(subscriptionIds(manager).sort(), [...slugs].sort());
  assert.equal(manager.directStatus.connected, true);
  assert.deepEqual(manager.directStatus.models.map((entry) => entry.id).sort(), [...slugs].sort());
});

test('the same refresh still heals an ID-only card and backfills a user entry', async () => {
  fs.rmSync(directAuth, { force: true });
  seedThinCards([
    // No baseline recorded, so it is kept and backfilled rather than dropped (#496 moved the drop path onto
    // `catalogBaseline`; catalog-capability.test.ts owns that half of the rule).
    { id: KNOWN_MODEL.id, name: KNOWN_MODEL.id, catalogMetadata: 'unknown' },
    // Carries user fields: kept, only the capability is backfilled.
    { id: 'gpt-99-astra-mini-test', name: 'My label', input: ['text', 'image'], catalogMetadata: 'unknown' },
  ]);
  const manager = new ModelManager();
  await manager.init();

  writeCatalog([KNOWN_MODEL, { ...KNOWN_MODEL, id: 'gpt-99-astra-mini-test', name: 'GPT 6.2 Astra Mini' }]);
  await manager.syncRemoteCatalogs();

  assert.deepEqual(configuredModels(), [
    { id: KNOWN_MODEL.id, name: KNOWN_MODEL.id, reasoning: true, thinkingLevelMap: THINKING_MAP },
    { id: 'gpt-99-astra-mini-test', name: 'My label', input: ['text', 'image'], reasoning: true, thinkingLevelMap: THINKING_MAP },
  ]);
  // The rebuilt runtime reads the healed file, not the one it was built from.
  assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: KNOWN_MODEL.id }), CATALOG_LEVELS);
  assert.deepEqual(manager.supportedThinkingLevels({ provider: 'openai', modelId: 'gpt-99-astra-mini-test' }), CATALOG_LEVELS);
});
