/**
 * 复审 #747 的两条回归：
 * 1. findModel 的字符串分支里，「配置过的供应商优先」只应有价时生效。配置条目复用了内置模型 id 却
 *    没填 cost 时，目录价必须继续生效，否则 usage-post 会按 0 价估算。
 * 2. scalePerMillion 不能把溢出成 Infinity 的单价写进 models.json（JSON 序列化成 null 后就永远补不回）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import type { Api, Model } from '@earendil-works/pi-ai';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'findmodel-cost-priority-'));
const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const modelsPath = path.join(root, 'models.json');
fs.writeFileSync(
  modelsPath,
  JSON.stringify({
    providers: {
      proxy: {
        name: 'Proxy',
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:9/v1',
        models: [
          { id: 'shared-model' },
          { id: 'missing-cost-model' },
          { id: 'shared-priced-model' },
          { id: 'foo/openai/gpt-5' },
        ],
      },
    },
  }),
  { mode: 0o600 },
);
process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = modelsPath;

const { ModelManager } = await import('../src/runtime/models.js');
const { extractModelsFromResponse, parseModelCost } = await import('../src/domain/providers.js');

after(() => fs.rmSync(root, { recursive: true, force: true }));

type FakeCost = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };

function fakeModel(provider: string, id: string, cost?: FakeCost): Model<Api> {
  return {
    id,
    name: id,
    provider,
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:9/v1',
    input: ['text'],
    reasoning: false,
    contextWindow: 100_000,
    maxTokens: 4_096,
    ...(cost === undefined ? {} : { cost }),
  } as unknown as Model<Api>;
}

/** A ModelManager whose catalog is fixed by the test, while `configuredProviderIds()` still reads models.json. */
function managerWith(models: Model<Api>[]): ModelManager {
  const manager = new ModelManager();
  (manager as unknown as { runtime: { getModels: () => readonly Model<Api>[]; getModel: () => undefined } }).runtime = {
    getModels: () => models,
    getModel: () => undefined,
  };
  return manager;
}

test('findModel: 配置供应商无 cost 的同 id 条目让位给内置目录价', () => {
  const builtin = fakeModel('builtin-catalog', 'shared-model', {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
  });
  const zeroCost = fakeModel('proxy', 'shared-model', { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const builtinMissingCost = fakeModel('builtin-catalog', 'missing-cost-model', {
    input: 2,
    output: 8,
    cacheRead: 0.2,
    cacheWrite: 2.5,
  });
  const missingCost = fakeModel('proxy', 'missing-cost-model');

  const manager = managerWith([builtin, builtinMissingCost, zeroCost, missingCost]);
  const byZeroCost = manager.findModel('shared-model');
  assert.equal(byZeroCost?.provider, 'builtin-catalog', '全零 cost 的配置条目不能压过内置目录价');
  assert.ok((byZeroCost?.cost?.input ?? 0) > 0, '命中的内置条目必须带非零单价');

  const byMissingCost = manager.findModel('missing-cost-model');
  assert.equal(byMissingCost?.provider, 'builtin-catalog', '缺 cost 字段的配置条目同样不能优先命中');
});

test('findModel: 配置供应商有真实单价时仍优先命中', () => {
  const builtin = fakeModel('builtin-catalog', 'shared-priced-model', {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 3.75,
  });
  const configured = fakeModel('proxy', 'shared-priced-model', {
    input: 1,
    output: 2,
    cacheRead: 0.1,
    cacheWrite: 0.2,
  });

  const found = managerWith([builtin, configured]).findModel('shared-priced-model');
  assert.equal(found?.provider, 'proxy', '#747 的配置供应商优先在有价时保持');
  assert.equal(found?.cost?.input, 1);
});

test('findModel: 显式 provider/modelId 全名不会被后缀条目劫持', () => {
  const exact = fakeModel('openai', 'gpt-5', { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 });
  const suffixTrap = fakeModel('proxy', 'foo/openai/gpt-5', { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 });

  const found = managerWith([exact, suffixTrap]).findModel('openai/gpt-5');
  assert.equal(found?.provider, 'openai', '通用精确命中必须排在配置供应商的后缀命中之前');
  assert.equal(found?.id, 'gpt-5');
});

test('parseModelCost: pricing 溢出不会写出 Infinity/null 成本', () => {
  const cost = parseModelCost({
    pricing: {
      prompt: 1e303,
      completion: 2e303,
      input_cache_read: 1e303,
      input_cache_write: 1e303,
    },
  });
  assert.equal(cost, undefined, '四个方向都溢出时按无价处理，交给下游继续补齐');

  // 只有溢出的字段按无价回落，同一份 pricing 里有限的值仍要保留。
  const mixed = parseModelCost({ pricing: { prompt: 1e303, completion: 5e-6 } });
  assert.deepEqual(mixed, { input: 0, output: 5, cacheRead: 0, cacheWrite: 0 });
  for (const [field, value] of Object.entries(mixed!)) {
    assert.equal(Number.isFinite(value), true, `${field} must stay finite, got ${String(value)}`);
  }
  assert.doesNotMatch(JSON.stringify(mixed), /null/, '溢出值不能 JSON 序列化成 null');

  const [extracted] = extractModelsFromResponse([
    { id: 'overflow-model', pricing: { prompt: 1e303, completion: 5e-6 } },
  ]);
  assert.deepEqual(extracted?.cost, { input: 0, output: 5, cacheRead: 0, cacheWrite: 0 });
});
