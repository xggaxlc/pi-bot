import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
// 模型目录来自仓库夹具：不能靠跑测试那台机器的 `~/.pi/agent/models.json`（CI 的干净 HOME 没有它）。
import './helpers/hermetic-models.js';

// Same harness as the other route tests: throwaway data dir, no listener, `app.request()` in-process.
// Nothing here reads or writes the live instance.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-models-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { THINKING_LEVELS } = await import('../src/domain/types.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

type ModelRow = {
  id: string;
  name: string;
  provider: string;
  reasoning?: boolean;
  thinkingLevels?: string[];
};

const models = async (): Promise<ModelRow[]> => {
  const response = await app.request('/api/models');
  assert.equal(response.status, 200);
  const body = (await response.json()) as ModelRow[] | { models?: ModelRow[] };
  const list = Array.isArray(body) ? body : body.models ?? [];
  assert.equal(Array.isArray(list), true, 'GET /api/models returns a list');
  return list;
};

test('every catalog model reports the thinking levels it really supports', async () => {
  const list = await models();
  assert.equal(list.length > 0, true, 'the catalog is never empty when the fixture models.json declares a provider');

  for (const model of list) {
    const levels = model.thinkingLevels;
    assert.equal(Array.isArray(levels), true, `${model.provider}/${model.id} has thinkingLevels`);
    assert.equal((levels ?? []).length > 0, true, `${model.provider}/${model.id} offers at least one level`);
    for (const level of levels ?? []) {
      assert.equal(
        (THINKING_LEVELS as string[]).includes(level),
        true,
        `${model.provider}/${model.id}: ${level} is a known level`,
      );
    }
    assert.equal(new Set(levels).size, levels?.length, 'levels are not repeated');
    if (model.reasoning === false) {
      assert.deepEqual(levels, ['off'], 'a model without reasoning only supports off');
    }
  }
});

test('an unresolvable model keeps every level instead of stripping the control', async () => {
  assert.deepEqual(platform.models.supportedThinkingLevels(undefined), THINKING_LEVELS);
  assert.deepEqual(platform.models.supportedThinkingLevels('no/such-model'), THINKING_LEVELS);
  assert.equal(platform.models.clampThinkingLevel(undefined, 'xhigh'), 'xhigh', 'unchanged when unknown');
});

test('clamping always lands on a level the model supports', async () => {
  const list = await models();
  for (const model of list) {
    const levels = model.thinkingLevels ?? [];
    const ref = { provider: model.provider, modelId: model.id };
    assert.deepEqual(platform.models.supportedThinkingLevels(ref), levels, 'catalog and lookup agree');
    for (const level of THINKING_LEVELS) {
      const clamped = platform.models.clampThinkingLevel(ref, level);
      assert.equal(levels.includes(clamped), true, `${model.id}: ${level} -> ${clamped} is supported`);
    }
  }
});

test('the agent doc gets a level the model supports, defaulted to the middle of its list', async () => {
  const list = await models();
  // A model that lacks `medium` is the interesting case; fall back to the first model when every model has it.
  const model = list.find((row) => !(row.thinkingLevels ?? []).includes('medium')) ?? list[0];
  const levels = model.thinkingLevels ?? [];
  const ref = { provider: model.provider, modelId: model.id };

  const withUnsupported = platform.store.createBot({
    name: 'ThinkLow',
    model: ref,
    thinkingLevel: levels.includes('medium') ? 'max' : 'medium',
  });
  const stored = withUnsupported.thinkingLevel!;
  const adjusted = platform.threads.agentChangeFor(withUnsupported, { kind: 'dm', title: 't', depth: 0 });
  assert.equal(levels.includes(stored), false, 'fixture: the bot asks for a level this model does not have');
  assert.equal(levels.includes(adjusted.thinkingLevel), true, 'the agent doc only records a supported level');
  assert.notEqual(adjusted.thinkingLevel, stored, 'an unsupported choice is clamped, not passed through');

  const noChoice = platform.store.createBot({ name: 'ThinkDefault', model: ref });
  const defaulted = platform.threads.agentChangeFor(noChoice, { kind: 'dm', title: 't', depth: 0 });
  assert.equal(
    defaulted.thinkingLevel,
    levels[Math.floor((levels.length - 1) / 2)],
    'without an explicit level the middle of the model list is used',
  );
  assert.equal(levels.includes(defaulted.thinkingLevel), true);
});
