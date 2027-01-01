/**
 * 聊天底部「模型 / 思考深度」显示什么 —— 纯函数 + 一次服务端渲染。
 *
 * 现场（用户报的）：底部显示 Bot 的**默认**模型，这一轮真正跑的是会话自己的 `pi.agent.model`；Bot 没配模型时还会
 * 拿目录第一项冒充「当前模型」。于是界面写着 A、实际跑 B，而屏幕上一个说真话的地方都没有。
 *
 * 显示口径（`lib/modelSelectorState.ts`）：**会话实际模型 → Bot 默认 → 全局默认 `model.default` → 目录第一项**，
 * 最后那一步只在前面全都没有（全新实例 / 会话还没建）时才走。`source` 字段把来源写出来，排查时不用猜。
 *
 * 负对照（已实跑）：把 `resolveModelSelectorState` 的候选顺序改成「Bot 优先」，本文件立刻红 3 条 ——
 * 「会话实际模型优先」「会话模型不在目录里时保留它」和那条服务端渲染的触发器用例。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

interface ModelInfoFixture {
  id: string;
  name: string;
  provider: string;
  reasoning?: boolean;
  thinkingLevels: string[];
}
interface ModelRefFixture {
  provider: string;
  modelId: string;
}
interface StateFixture {
  currentModelKey: string;
  currentModelRef: ModelRefFixture | undefined;
  currentModelObj: ModelInfoFixture | undefined;
  currentModelName: string;
  currentThinking: string;
  currentHasThinking: boolean;
  requestedThinking: string | undefined;
  thinkingUnsupported: boolean;
  source: string;
  pendingSettled: boolean;
}

const { resolveModelSelectorState, parseGlobalDefault, selectionPatch, modelSelectorScope, pendingForScope, errorForScope } =
  await importWeb<{
  resolveModelSelectorState: (source: {
    runtimeModel?: ModelRefFixture | null;
    botModel?: ModelRefFixture | null;
    globalDefault?: string | null;
    runtimeThinkingLevel?: string | null;
    botThinkingLevel?: string | null;
    pending?: { model: ModelRefFixture; thinkingLevel?: string } | null;
    availableModels: readonly ModelInfoFixture[];
  }) => StateFixture;
  parseGlobalDefault: (value: string | null | undefined) => ModelRefFixture | undefined;
  selectionPatch: (
    model: ModelInfoFixture,
    level?: string,
    fallbackLevel?: string,
  ) => { model: ModelRefFixture; thinkingLevel: string };
  modelSelectorScope: (botId: string | null | undefined, conversationId: string | null | undefined) => string;
  pendingForScope: (
    pending: ({ scope: string } & { model: ModelRefFixture; thinkingLevel?: string }) | null,
    scope: string,
  ) => { model: ModelRefFixture; thinkingLevel?: string } | null;
  errorForScope: (error: { scope: string; message: string } | null, scope: string) => string | null;
}>('lib/modelSelectorState');
const { modelKey } = await importWeb<{ modelKey: (model: { provider: string; id: string }) => string }>(
  'lib/modelIdentity',
);

const REASONING: ModelInfoFixture = {
  id: 'test-reasoning',
  name: 'Test Reasoning',
  provider: 'pi-test',
  reasoning: true,
  thinkingLevels: ['off', 'low', 'high'],
};
const PLAIN: ModelInfoFixture = {
  id: 'test-plain',
  name: 'Test Plain',
  provider: 'pi-test',
  thinkingLevels: ['off'],
};
const CATALOG: ModelInfoFixture = {
  id: 'test-catalog-levels',
  name: 'Test Catalog Levels',
  provider: 'pi-test',
  thinkingLevels: ['off', 'low', 'medium', 'high'],
};
const MODEL_LIST = [REASONING, PLAIN, CATALOG];

const ref = (model: ModelInfoFixture): ModelRefFixture => ({ provider: model.provider, modelId: model.id });
const keyOf = (model: ModelInfoFixture) => modelKey(model);

test('会话实际模型（liveState.model）优先于 Bot 默认', () => {
  const state = resolveModelSelectorState({
    runtimeModel: ref(PLAIN),
    botModel: ref(REASONING),
    availableModels: MODEL_LIST,
  });

  assert.equal(state.source, 'runtime');
  assert.equal(state.currentModelKey, keyOf(PLAIN), '底部显示的是这一轮真正跑的模型');
  assert.equal(state.currentModelName, 'Test Plain');
  assert.deepEqual(state.currentModelRef, ref(PLAIN));
});

test('会话还没说自己用哪个时用 Bot 默认', () => {
  const state = resolveModelSelectorState({ botModel: ref(REASONING), availableModels: MODEL_LIST });
  assert.equal(state.source, 'bot');
  assert.equal(state.currentModelName, 'Test Reasoning');
});

test('Bot 也没配时用全局默认 model.default（按第一个 / 拆）', () => {
  assert.deepEqual(parseGlobalDefault('pi-test/test-plain'), ref(PLAIN));
  assert.deepEqual(parseGlobalDefault('a/b/c'), { provider: 'a', modelId: 'b/c' }, 'modelId 里可以有斜杠');
  assert.equal(parseGlobalDefault(''), undefined);
  assert.equal(parseGlobalDefault('noprovider'), undefined, '缺斜杠 = 没配');
  assert.equal(parseGlobalDefault('/x'), undefined);
  assert.equal(parseGlobalDefault('x/'), undefined);

  const state = resolveModelSelectorState({ globalDefault: 'pi-test/test-plain', availableModels: MODEL_LIST });
  assert.equal(state.source, 'global');
  assert.equal(state.currentModelName, 'Test Plain');
  assert.equal(state.currentModelObj?.id, 'test-plain', '目录里找得到就带上完整信息（档位要用它）');
});

test('前三者都没有时才回退目录第一项，且来源写清楚', () => {
  const state = resolveModelSelectorState({ availableModels: MODEL_LIST });
  assert.equal(state.source, 'first');
  assert.equal(state.currentModelKey, keyOf(REASONING), '这是兜底，不是「Bot 的模型」');

  const empty = resolveModelSelectorState({ availableModels: [] });
  assert.equal(empty.source, 'none');
  assert.equal(empty.currentModelKey, '');
  assert.equal(empty.currentModelName, '默认模型');
});

test('会话模型不在目录里时保留它（菜单按「当前使用」钉住），不换成别的模型', () => {
  const ghost: ModelRefFixture = { provider: 'gone', modelId: 'retired-model' };
  const state = resolveModelSelectorState({ runtimeModel: ghost, botModel: ref(PLAIN), availableModels: MODEL_LIST });

  assert.equal(state.source, 'runtime');
  assert.equal(state.currentModelObj, undefined, '不凭空造一条目录项');
  assert.equal(state.currentModelName, 'retired-model', '至少让用户看见它在跑什么');
  assert.deepEqual(state.currentModelRef, ghost);
});

test('思考档：会话的档优先，并钳到模型支持的档位', () => {
  const clamped = resolveModelSelectorState({
    runtimeModel: ref(PLAIN),
    runtimeThinkingLevel: 'high',
    availableModels: MODEL_LIST,
  });
  assert.equal(clamped.requestedThinking, 'high');
  assert.equal(clamped.currentThinking, 'off', '不分档的模型只有 off');
  assert.equal(clamped.currentHasThinking, false);
  assert.equal(clamped.thinkingUnsupported, false, '不支持档位的模型不显示「档位被钳」提示（那个提示只对多档模型有意义）');

  const supported = resolveModelSelectorState({
    runtimeModel: ref(REASONING),
    runtimeThinkingLevel: 'high',
    availableModels: MODEL_LIST,
  });
  assert.equal(supported.currentThinking, 'high');
  assert.equal(supported.thinkingUnsupported, false);

  // 模型支持 off/low/high，请求 medium：钳到 high，并且提示「实际使用 High」。
  const unsupported = resolveModelSelectorState({
    runtimeModel: ref(REASONING),
    runtimeThinkingLevel: 'medium',
    availableModels: MODEL_LIST,
  });
  assert.equal(unsupported.currentThinking, 'high');
  assert.equal(unsupported.thinkingUnsupported, true);

  // 谁都没写档位时用模型列表的中间档（与后端 `effectiveThinkingLevel` 同一条规则）。
  const middle = resolveModelSelectorState({ runtimeModel: ref(REASONING), availableModels: MODEL_LIST });
  assert.equal(middle.requestedThinking, undefined);
  assert.equal(middle.currentThinking, 'low');
});

test('刚点的选择先显示（pending），实际模型追上或档位对上才算 settled', () => {
  const pending = { model: ref(PLAIN), thinkingLevel: 'off' };

  const before = resolveModelSelectorState({
    runtimeModel: ref(REASONING),
    runtimeThinkingLevel: 'high',
    pending,
    availableModels: MODEL_LIST,
  });
  assert.equal(before.source, 'pending', '点完立刻显示新模型，别出现「点完还是旧模型」');
  assert.equal(before.currentModelName, 'Test Plain');
  assert.equal(before.pendingSettled, false);

  const after = resolveModelSelectorState({
    runtimeModel: ref(PLAIN),
    runtimeThinkingLevel: 'off',
    pending,
    availableModels: MODEL_LIST,
  });
  assert.equal(after.pendingSettled, true, '实际模型与档位都对上了，可以撤掉 pending');

  const halfWay = resolveModelSelectorState({
    runtimeModel: ref(PLAIN),
    runtimeThinkingLevel: 'low',
    pending: { model: ref(REASONING), thinkingLevel: 'high' },
    availableModels: MODEL_LIST,
  });
  assert.equal(halfWay.pendingSettled, false, '模型对上了但档位还没：不能提前撤');
});

test('选一个新模型时把档位按新模型钳一次', () => {
  assert.deepEqual(selectionPatch(REASONING, 'high'), { model: ref(REASONING), thinkingLevel: 'high' });
  assert.deepEqual(
    selectionPatch(PLAIN, 'high'),
    { model: ref(PLAIN), thinkingLevel: 'off' },
    '新模型不支持的档不能写出去，否则先显示一个用不到的档',
  );
  assert.deepEqual(selectionPatch(CATALOG, undefined, 'high'), { model: ref(CATALOG), thinkingLevel: 'high' });
  assert.deepEqual(
    selectionPatch(CATALOG),
    { model: ref(CATALOG), thinkingLevel: 'low' },
    '没指定就用中间档（4 个档的中间是 floor(3/2)=1，与后端 middleLevel 同一条规则）',
  );
});

test('切窗口（换会话 / 换 Bot）后，上一个窗口没回执的选择不得跟过来', () => {
  // `ModelSelector` 在切 Bot / 切会话时不卸载，`pending` 是组件 state。用户在 A 会话点了模型（乐观显示），
  // 马上切到 B：只有把「这次选择属于哪个窗口」记下来，B 才不会显示 A 的模型。
  const scopeA = modelSelectorScope('bot-a', '11');
  const scopeB = modelSelectorScope('bot-a', '22');
  const scopeOtherBot = modelSelectorScope('bot-b', '11');
  assert.notEqual(scopeA, scopeB, '同 Bot 换会话 = 换窗口');
  assert.notEqual(scopeA, scopeOtherBot, '换 Bot = 换窗口');
  assert.equal(modelSelectorScope('bot-a', null), modelSelectorScope('bot-a', undefined), '没会话不该因为 null/undefined 抖动');

  const pendingA = { scope: scopeA, model: ref(PLAIN), thinkingLevel: 'off' };
  const own = pendingForScope(pendingA, scopeA);
  assert.deepEqual({ model: own?.model, thinkingLevel: own?.thinkingLevel }, { model: ref(PLAIN), thinkingLevel: 'off' }, '自己窗口的照常显示');
  assert.equal(pendingForScope(pendingA, scopeB), null, 'B 会话看不到 A 的乐观选择');
  assert.equal(pendingForScope(pendingA, scopeOtherBot), null, '另一个 Bot 也看不到');
  assert.equal(pendingForScope(null, scopeA), null);

  // 报错同样按窗口归属：A 的失败原因不该挂在 B 的菜单里。
  assert.equal(errorForScope({ scope: scopeA, message: '切换失败' }, scopeA), '切换失败');
  assert.equal(errorForScope({ scope: scopeA, message: '切换失败' }, scopeB), null);

  // 落到显示上：B 窗口的显示必须以 B 的会话实际模型为准，不是 A 刚点的那个。
  const state = resolveModelSelectorState({
    runtimeModel: ref(REASONING),
    availableModels: MODEL_LIST,
    pending: pendingForScope(pendingA, scopeB),
  });
  assert.equal(state.source, 'runtime');
  assert.equal(state.currentModelName, 'Test Reasoning');
});

test('底部的触发器（服务端渲染）显示会话实际模型，而不是 Bot 默认模型', async () => {
  const { ModelSelector } = await importWeb<{ ModelSelector: any }>('components/ModelSelector');
  const bot = {
    id: 'bot-a',
    name: 'ALPHA',
    title: '',
    avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
    model: ref(REASONING),
    thinkingLevel: 'high',
    createdAt: 1,
    updatedAt: 1,
  };
  const markup = await renderUi(
    h(ModelSelector, {
      activeBot: bot,
      availableModels: MODEL_LIST,
      runtimeModel: ref(PLAIN),
      runtimeThinkingLevel: 'off',
      onSelectModel: async () => ({ ok: true }),
    }),
  );

  assert.match(markup, /Test Plain/, '这一轮跑的是 test-plain，底部就得写它');
  assert.doesNotMatch(markup, /Test Reasoning/, 'Bot 默认模型不该出现在触发器上');
});

test('没有会话信息时触发器仍显示 Bot 默认模型（老行为不回退）', async () => {
  const { ModelSelector } = await importWeb<{ ModelSelector: any }>('components/ModelSelector');
  const bot = {
    id: 'bot-b',
    name: 'BETA',
    title: '',
    avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
    model: ref(REASONING),
    createdAt: 1,
    updatedAt: 1,
  };
  const markup = await renderUi(
    h(ModelSelector, {
      activeBot: bot,
      availableModels: MODEL_LIST,
      onSelectModel: async () => ({ ok: true }),
    }),
  );
  assert.match(markup, /Test Reasoning/);
});

test('选中的模型必须同时写 Bot 默认与当前会话；没有会话时只写 Bot', () => {
  const selector = readWebSource('components/ModelSelector.tsx');
  // 显示不再自己推算：交给纯函数，来源（会话 / Bot / 全局 / 兜底）才有单一出处。
  assert.match(selector, /resolveModelSelectorState\(\{/, '显示口径来自纯函数');
  assert.doesNotMatch(
    selector,
    /modelKey\(availableModels\[0\]\)/,
    '拿目录第一项冒充当前模型是这个 bug 的第二个来源',
  );
  // 切窗口必须清掉上一个窗口的乐观显示 / 报错（组件在切 Bot、切会话时不卸载）。
  assert.match(selector, /conversationId\?: string \| null/, '组件要拿到会话 id 才分得清窗口');
  assert.match(selector, /modelSelectorScope\(activeBot\?\.id, conversationId\)/, '窗口键 = Bot + 会话');
  assert.match(selector, /pendingForScope\(pending, scope\)/, '渲染时按窗口过滤乐观显示');
  assert.match(selector, /\}, \[scope\]\)/, '窗口一变就清 pending / 错误');

  // 选择统一走 `onSelectModel`（它才知道要写会话 + Bot），失败要把乐观显示撤回去并说出来。
  const pickerPanel = readWebSource('components/ModelPickerPanel.tsx');
  assert.match(selector, /await onSelectModel\(patch\)/, '选择走统一回调');
  assert.match(selector, /setPending\(null\)/, '请求失败要把乐观显示撤掉');
  assert.match(selector, /setSelectError\(/, '失败不能静默');
  assert.match(selector, /errorMessage=\{errorForScope\(selectError, scope\)\}/, '把窗口作用域内的错误传给共用弹窗面板');
  assert.match(pickerPanel, /role="alert"/, '错误要让用户看得见');

  const bar = readWebSource('features/chat/ChatInputBar.tsx');
  const threadWrite = bar.indexOf('/agent`, { method: \'PATCH\'');
  const botWrite = bar.indexOf('await onUpdateBot(activeBot.id, patch)');
  assert.ok(threadWrite > 0, '会话侧必须真的发 PATCH /api/threads/:cid/agent');
  assert.ok(botWrite > 0, 'Bot 默认照旧更新');
  assert.ok(threadWrite < botWrite, '会话先写、Bot 后写：反了会让 refreshMemory 把会话改回 Bot 默认');
  assert.match(bar, /if \(conversationId\) \{/, '没有会话（新窗口）时只写 Bot');
  assert.match(bar, /<ModelSelector[\s\S]*?conversationId=\{conversationId\}/, '会话 id 要传到选择器（它靠这个分窗口）');

  const area = readWebSource('features/chat/area/ChatComposerDock.tsx');
  assert.match(area, /conversationId=\{activeConversationId\}/, '把会话 id 传下去');
  assert.match(area, /runtimeModel=\{liveState\?\.model\}/, '底部读的是 `pi.agent.model`');
  assert.match(area, /runtimeThinkingLevel=\{liveState\?\.thinkingLevel\}/);
});
