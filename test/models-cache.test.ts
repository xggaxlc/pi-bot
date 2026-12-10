import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-models-cache-'));
const modelsPath = path.join(root, 'models.json');
process.env.PI_BOT_DATA = path.join(root, 'data');
process.env.PI_MODELS_PATH = modelsPath;

const { ModelManager } = await import('../src/runtime/models.js');

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeModelsFile(providers: Record<string, unknown>): void {
  fs.writeFileSync(
    modelsPath,
    JSON.stringify(
      {
        $schema: 'https://pi.agent/models.json',
        providers,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
}

test('ModelManager reuses models.json cache across list() / supportedThinkingLevels() and invalidates on size, mtime, and reload()', async (t) => {
  writeModelsFile({
    'team-gateway': {
      name: 'Team Gateway',
      api: 'openai-completions',
      apiKey: 'test-key',
      baseUrl: 'http://127.0.0.1:9/v1',
      models: [
        {
          id: 'demo-think',
          name: 'Demo Think',
          reasoning: true,
          contextWindow: 100000,
          thinkingLevels: ['low', 'high'],
        },
        {
          id: 'demo-plain',
          name: 'Demo Plain',
          reasoning: false,
          contextWindow: 100000,
        },
      ],
    },
  });

  const manager = new ModelManager();
  await manager.init();

  let modelsJsonReads = 0;
  const origReadFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === modelsPath) modelsJsonReads += 1;
    return origReadFileSync(...args);
  });

  // init() already warmed the cache via log.info(this.list().length), so repeated list() and
  // supportedThinkingLevels() calls reuse the cached entry with zero additional disk reads.
  const firstList = manager.list();
  assert.equal(firstList.length, 2);
  assert.deepEqual(manager.supportedThinkingLevels({ provider: 'team-gateway', modelId: 'demo-think' }), [
    'off',
    'low',
    'high',
  ]);
  manager.list();
  manager.supportedThinkingLevels({ provider: 'team-gateway', modelId: 'demo-think' });
  assert.equal(modelsJsonReads, 0);

  // reload() clears modelsJsonCache (and re-warms during hot-reload logging).
  await manager.reload();
  const readsAfterReload = modelsJsonReads;
  assert.ok(readsAfterReload >= 1, 'reload() must invalidate and re-read models.json');
  manager.list();
  manager.supportedThinkingLevels({ provider: 'team-gateway', modelId: 'demo-think' });
  assert.equal(modelsJsonReads, readsAfterReload);

  // Changing size invalidates cache without reload().
  writeModelsFile({
    'team-gateway': {
      name: 'Team Gateway',
      api: 'openai-completions',
      apiKey: 'test-key',
      baseUrl: 'http://127.0.0.1:9/v1',
      models: [
        {
          id: 'demo-think',
          name: 'Demo Think',
          reasoning: true,
          contextWindow: 100000,
          thinkingLevels: ['low', 'medium', 'high'],
        },
      ],
    },
  });
  assert.deepEqual(manager.supportedThinkingLevels({ provider: 'team-gateway', modelId: 'demo-think' }), [
    'off',
    'low',
    'medium',
    'high',
  ]);
  assert.equal(modelsJsonReads, readsAfterReload + 1);
  // Subsequent list() reuses the new cache entry.
  manager.list();
  assert.equal(modelsJsonReads, readsAfterReload + 1);

  // Touching mtime with identical size also invalidates cache.
  const currentStat = fs.statSync(modelsPath);
  const bumpedSec = Math.floor(currentStat.mtimeMs / 1000) + 10;
  fs.utimesSync(modelsPath, bumpedSec, bumpedSec);
  manager.list();
  assert.equal(modelsJsonReads, readsAfterReload + 2);
  manager.supportedThinkingLevels({ provider: 'team-gateway', modelId: 'demo-think' });
  assert.equal(modelsJsonReads, readsAfterReload + 2);

  // Deleting models.json (ENOENT) clears cache and returns empty list without falling back to built-in catalog.
  fs.unlinkSync(modelsPath);
  assert.deepEqual(manager.list(), []);
  assert.equal(modelsJsonReads, readsAfterReload + 2);
});
