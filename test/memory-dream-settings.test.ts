/**
 * D238：记忆整理的**模型**与**思考级别**从「各 Bot 自己的模型 + 硬编码 off」改成全局设置。
 *
 * 这个文件只测解析逻辑，不启服务：
 *   - 两个设置项的默认值（模型留空 = 跟随全局默认；思考 `medium`），以及老 `settings.yaml` 没有这两个键时的行为；
 *   - `resolveDreamChatModel` 只看全局设置 → 全局默认模型。签名里根本没有 bot，`bot.model` 无从参与，
 *     这正是「不要再 per-bot 配置」的结构性证据；
 *   - `invokeDistillModel` 把 thinking 钳制到模型**真实支持**的级别，且不传时仍是 `off`（trace / dm / risk 不变）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-dream-settings-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_TEST = '1';
process.env.PI_BOT_NO_SERVE = '1';

const { THINKING_LEVELS } = await import('../src/contracts/bot.js');
const { PATHS } = await import('../src/config.js');
const { getSpec, readGlobalSettings, resolveSettings, writeGlobalSettings } = await import('../src/domain/settings.js');
const { resolveDreamChatModel, resolveDreamThinking } = await import('../src/memory/distill-dream.js');
const { invokeDistillModel } = await import('../src/memory/distill-trace.js');
type ModelManager = import('../src/runtime/models.js').ModelManager;
type Model = import('@earendil-works/pi-ai').Model;
type Api = import('@earendil-works/pi-ai').Api;

test.after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

test('registry：两个新设置项都是 context 组的全局项', () => {
  const model = getSpec('memory.dreamModel');
  assert.ok(model, 'memory.dreamModel 必须注册');
  assert.equal(model.group, 'context');
  assert.equal(model.type, 'string', '模型引用沿用 model.default 的 "<provider>/<modelId>" 写法，不新造类型');
  assert.equal(model.default, '', '留空 = 跟随全局默认模型');
  assert.equal(model.overridable, false, '这是全局设置，不允许按 Bot 覆盖');

  const thinking = getSpec('memory.dreamThinking');
  assert.ok(thinking, 'memory.dreamThinking 必须注册');
  assert.equal(thinking.group, 'context');
  assert.equal(thinking.type, 'enum');
  assert.equal(thinking.default, 'medium');
  assert.equal(thinking.overridable, false);
  assert.deepEqual(
    (thinking.options ?? []).map((option) => option.value),
    [...THINKING_LEVELS],
    '存下来的取值集合就是 ThinkingLevel 全集；界面再按所选模型的 thinkingLevels 过滤',
  );
});

test('默认值：模型留空 + 思考 medium，两层都是 default', () => {
  const resolved = resolveSettings();
  assert.equal(resolved.values['memory.dreamModel'], '');
  assert.equal(resolved.values['memory.dreamThinking'], 'medium');
  assert.equal(resolved.sources['memory.dreamModel'], 'default');
  assert.equal(resolved.sources['memory.dreamThinking'], 'default');
});

test('老 settings.yaml 没有这两个键 → 仍是默认值，不需要迁移', () => {
  // 模拟升级前留下的配置文件：只有旧的布尔开关。
  fs.writeFileSync(PATHS.settings, "keys:\n  'memory.dreamEnabled': false\n", 'utf8');

  const resolved = resolveSettings();
  assert.equal(resolved.values['memory.dreamModel'], '');
  assert.equal(resolved.values['memory.dreamThinking'], 'medium');
  assert.equal(resolved.sources['memory.dreamModel'], 'default');
  assert.equal(resolved.sources['memory.dreamThinking'], 'default');
  // 老键照常生效，没有被这次改动影响。
  assert.equal(resolved.values['memory.dreamEnabled'], false);
  assert.equal(resolved.sources['memory.dreamEnabled'], 'global');
});

test('写入会持久化；非法思考级别被拒；改回默认后不再留在文件里', () => {
  writeGlobalSettings({ 'memory.dreamModel': 'fake/fake-2', 'memory.dreamThinking': 'high' });
  assert.equal(readGlobalSettings()['memory.dreamModel'], 'fake/fake-2');
  assert.equal(resolveSettings().values['memory.dreamThinking'], 'high');

  assert.throws(() => writeGlobalSettings({ 'memory.dreamThinking': 'turbo' }), /只能取/);

  writeGlobalSettings({ 'memory.dreamModel': null, 'memory.dreamThinking': 'medium' });
  assert.equal(readGlobalSettings()['memory.dreamModel'], '');
  assert.equal(readGlobalSettings()['memory.dreamThinking'], 'medium');
  const yamlText = fs.readFileSync(PATHS.settings, 'utf8');
  assert.equal(yamlText.includes('memory.dreamThinking'), false, '等于默认值的键不写进文件');
});

/** 一个只认 `<provider>/<id>` 的假 ModelManager：本文件不碰真模型目录。 */
function fakeModels(defaultRef: { provider: string; modelId: string } | undefined): ModelManager {
  const catalog = [
    { provider: 'fake', id: 'fake-1' },
    { provider: 'fake', id: 'fake-2' },
  ];
  return {
    findModel: (ref: unknown) => {
      const key =
        typeof ref === 'string'
          ? ref.trim()
          : ref && typeof ref === 'object'
            ? `${(ref as { provider: string }).provider}/${(ref as { modelId: string }).modelId}`
            : '';
      const hit = catalog.find((model) => `${model.provider}/${model.id}` === key);
      return hit ? { id: hit.id, provider: hit.provider } : undefined;
    },
    defaultModelRef: () => defaultRef,
  } as unknown as ModelManager;
}

test('dream 的模型：全局设置 → 全局默认模型，配坏了退回默认而不是跳过', () => {
  const models = fakeModels({ provider: 'fake', modelId: 'fake-1' });

  assert.equal(resolveDreamChatModel(models, {})?.id, 'fake-1', '没设置 → 全局默认模型');
  assert.equal(resolveDreamChatModel(models, { 'memory.dreamModel': '' })?.id, 'fake-1');
  assert.equal(resolveDreamChatModel(models, { 'memory.dreamModel': '  ' })?.id, 'fake-1', '空白也算没设置');
  assert.equal(
    resolveDreamChatModel(models, { 'memory.dreamModel': 'fake/fake-2' })?.id,
    'fake-2',
    '显式选了就用它',
  );
  assert.equal(
    resolveDreamChatModel(models, { 'memory.dreamModel': 'gone/model' })?.id,
    'fake-1',
    '目录里没有这个模型 → 退回全局默认（整轮别跳过）',
  );
  assert.equal(resolveDreamChatModel(fakeModels(undefined), {}), undefined, '一个可用模型都没有');
});

test('思考级别解析：默认 medium，非法值落回 medium，合法值原样', () => {
  assert.equal(resolveDreamThinking({}), 'medium');
  assert.equal(resolveDreamThinking({ 'memory.dreamThinking': 'medium' }), 'medium');
  assert.equal(resolveDreamThinking({ 'memory.dreamThinking': 'xhigh' }), 'xhigh');
  assert.equal(resolveDreamThinking({ 'memory.dreamThinking': 'off' }), 'off');
  assert.equal(resolveDreamThinking({ 'memory.dreamThinking': 'turbo' }), 'medium');
  assert.equal(resolveDreamThinking({ 'memory.dreamThinking': 3 }), 'medium');
});

test('invokeDistillModel：thinking 钳制到模型真实支持的级别，不传仍是 off', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const models = {
    models: {
      completeSimple: async (_model: unknown, _request: unknown, options: Record<string, unknown>) => {
        seen.push(options);
        return { stopReason: 'stop', content: [{ type: 'text', text: '{"ops":[]}' }] };
      },
    },
  } as unknown as ModelManager;

  const withReasoning = { id: 'think-1', provider: 'fake', reasoning: true } as unknown as Model<Api>;
  const noReasoning = { id: 'plain-1', provider: 'fake', reasoning: false } as unknown as Model<Api>;
  // 支持思考但明确不支持 medium：这次请求必须落到最接近的更强级别。
  const noMedium = {
    id: 'think-2',
    provider: 'fake',
    reasoning: true,
    thinkingLevelMap: { medium: null },
  } as unknown as Model<Api>;

  const ok = await invokeDistillModel({
    models,
    model: withReasoning,
    messages: [],
    logContext: 'test',
    thinking: 'medium',
  });
  assert.equal(seen[0]?.reasoning, 'medium', '模型支持 medium → 请求就带 medium');
  assert.equal('rawText' in ok && ok.thinking, 'medium');

  // 不支持思考的模型：无论要求什么都只能 off，且请求里不带 reasoning。
  await invokeDistillModel({ models, model: noReasoning, messages: [], logContext: 'test', thinking: 'medium' });
  assert.equal(seen[1]?.reasoning, undefined);

  await invokeDistillModel({ models, model: noMedium, messages: [], logContext: 'test', thinking: 'medium' });
  assert.equal(seen[2]?.reasoning, 'high', 'medium 不被支持 → 最近的可升级别是 high');

  // 不传 thinking：trace / dm / risk 三条链路的老行为，永远是 off。
  await invokeDistillModel({ models, model: withReasoning, messages: [], logContext: 'test' });
  assert.equal(seen[3]?.reasoning, undefined);
});
