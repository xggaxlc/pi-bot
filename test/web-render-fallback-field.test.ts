/**
 * 设置页的「备用模型」下拉选择（R-14 段 3 / G-8）。
 *
 * 段 1 把字段存住了、段 2 让它真的生效，段 3 只剩「用户能不能可靠地选它」。四条输入各守一条：
 * ① 留空 → PATCH 体里**没有** `fallbackModel` 这个键（段 1 的反控在 UI 侧：没配就不许凭空写出这个键）；
 * ② 合法值 → 提交体带这个字段，**保存后回读**还在（服务端把它丢了要当场看见）；
 * ③ 非法值（缺斜杠 / 含空格）→ 一句人话，**一个请求都不发**；
 * ④ 清空已配的值 → 提交 `null`，回读确认键真的没了（否则用户没法关掉备用模型）。
 *
 * 下拉选项行为：
 * - 首项为「不启用」（value=""）；
 * - 按供应商 `<optgroup>` 分组，沿用 `modelIdentity` 区分同名/同前缀模型；
 * - 当前值不在目录中时保留为未知项并给出状态提示，不被吞；
 * - 模型目录为空时现有值仍可见且不清空，给出温和说明。
 *
 * 全部零 DOM：`renderUi`（`react-dom/server`）+ 记账桩（`saveBotFromEditor` 的三个请求都是注入的，
 * 所以「发了几个请求」可数）。见 `test/helpers/web.ts`。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

// Radix 的 Portal 在服务端渲染 null，必须在 import 弹窗之前换成直通组件（G-20）。
installSsrDialogPortal();

interface SaveDeps {
  patchBot: (body: Record<string, unknown>) => Promise<unknown>;
  saveSettings: (body: Record<string, unknown>) => Promise<unknown>;
  readBot: () => Promise<{ fallbackModel?: unknown }>;
}

interface CatalogModel {
  id: string;
  name: string;
  provider: string;
  thinkingLevels: string[];
}

const { FALLBACK_MODEL_EXAMPLE, FALLBACK_MODEL_HINTS, fallbackModelError, fallbackModelPatch, saveBotFromEditor } =
  await importWeb<{
    FALLBACK_MODEL_EXAMPLE: string;
    FALLBACK_MODEL_HINTS: readonly string[];
    fallbackModelError: (value: string) => string | undefined;
    fallbackModelPatch: (draft: string, loaded?: string | null) => { fallbackModel?: string | null };
    saveBotFromEditor: (
      deps: SaveDeps,
      input: {
        bot: Record<string, unknown>;
        settings: Record<string, unknown>;
        fallbackDraft: string;
        loadedFallback?: string | null;
      },
    ) => Promise<
      { ok: true; fallbackModel: string | undefined } | { ok: false; reason: 'fallback' | 'save' | 'readback'; error: string }
    >;
  }>('lib/fallbackModel');

const { FallbackModelField } = await importWeb<{ FallbackModelField: any }>('components/FallbackModelField');
const { EditBotModal } = await importWeb<{ EditBotModal: any }>('components/EditBotModal');
const { store } = await importWeb<{ store: { get: () => any; set: (fn: (s: any) => any) => void } }>('store/state');

const BOT = {
  id: 'bot-a',
  name: 'ALPHA',
  title: '',
  avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
  createdAt: 1,
  updatedAt: 1,
};

const SAMPLE_MODELS: CatalogModel[] = [
  { provider: 'team-gateway', id: 'mini-1', name: 'Mini 1', thinkingLevels: ['off', 'low', 'medium'] },
  { provider: 'openai', id: 'gpt-4o-mini', name: 'GPT-4o mini', thinkingLevels: ['off', 'low', 'medium'] },
  { provider: 'anthropic', id: 'claude-3-5-sonnet', name: 'Claude 3.5 Sonnet', thinkingLevels: ['off', 'low', 'medium', 'high'] },
  { provider: 'magpie-local', id: 'cpa/grok-4.7', name: 'Grok 4.7', thinkingLevels: ['off', 'low', 'medium'] },
  { provider: 'magpie-local', id: 'relay/grok-4.7', name: 'Grok 4.7', thinkingLevels: ['off', 'low', 'medium'] },
  { provider: 'magpie-local', id: 'grok/grok-4.7', name: 'Grok 4.7', thinkingLevels: ['off', 'low', 'medium'] },
];

/** 弹窗里其它字段的提交体（与真实 `handleSubmit` 同形，只是值固定）。 */
const input = (over: { fallbackDraft?: string; loadedFallback?: string | null } = {}) => ({
  bot: {
    name: 'ALPHA',
    avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
    soul: '人设',
    memory: '记忆',
    approvalMode: null,
  },
  settings: { overrides: { 'runtime.concurrency': null } },
  fallbackDraft: '',
  loadedFallback: null,
  ...over,
});

/**
 * 记账用的后端：三次调用各记一条，`readBot` 返回**真的存住了什么**（PATCH 体里是字符串就存、null 就删）。
 * 这样「保存后再读回来还在」测的是回读比对那条逻辑，而不是「把请求体原样回显」。
 */
function fakeServer(initial?: string) {
  const calls: Array<{ op: 'patchBot' | 'saveSettings' | 'readBot'; body?: Record<string, any> }> = [];
  let stored = initial;
  const deps: SaveDeps = {
    patchBot: async (body) => {
      calls.push({ op: 'patchBot', body });
      const value = body.fallbackModel;
      if (typeof value === 'string' && value.trim()) stored = value.trim();
      if (value === null || value === '') stored = undefined;
      return {};
    },
    saveSettings: async (body) => {
      calls.push({ op: 'saveSettings', body });
      return {};
    },
    readBot: async () => {
      calls.push({ op: 'readBot' });
      return { fallbackModel: stored };
    },
  };
  return {
    deps,
    ops: () => calls.map((call) => call.op),
    patchBody: () => calls.find((call) => call.op === 'patchBot')?.body,
    stored: () => stored,
  };
}

// ------------------------------------------------------------------ ① 留空 = 不启用

test('反控：留空且从来没配过 → PATCH 体里没有 fallbackModel 这个键', async () => {
  const server = fakeServer();
  const result = await saveBotFromEditor(server.deps, input());

  assert.equal(result.ok, true);
  const body = server.patchBody();
  assert.ok(body);
  assert.equal('fallbackModel' in body, false, '留空不许往 PATCH 体里塞这个键（哪怕空串）');
  assert.deepEqual(fallbackModelPatch('', null), {});
  assert.deepEqual(fallbackModelPatch('   ', undefined), {}, '纯空白也算留空');
  // 三个请求照常发（保存本身没受影响），回读也确认「没有」。
  assert.deepEqual(server.ops(), ['patchBot', 'saveSettings', 'readBot']);
  assert.equal(server.stored(), undefined);
});

// ------------------------------------------------------------------ ② 合法值 + 回读

test('合法值：提交体带这个字段，保存后回读还在（逐字相同）', async () => {
  const server = fakeServer();
  const result = await saveBotFromEditor(server.deps, input({ fallbackDraft: FALLBACK_MODEL_EXAMPLE }));

  assert.equal(result.ok, true);
  assert.equal(server.patchBody()?.fallbackModel, FALLBACK_MODEL_EXAMPLE);
  assert.equal(server.stored(), FALLBACK_MODEL_EXAMPLE);
  assert.equal(result.ok && result.fallbackModel, FALLBACK_MODEL_EXAMPLE);
  // 回读在两次写之后（先存、再核对）。
  assert.deepEqual(server.ops(), ['patchBot', 'saveSettings', 'readBot']);
});

test('合法值两侧的空白被去掉（与 saveBot() 的收口一致），回读按去空白后的值比', async () => {
  const server = fakeServer();
  const result = await saveBotFromEditor(server.deps, input({ fallbackDraft: `  ${FALLBACK_MODEL_EXAMPLE}  ` }));

  assert.equal(result.ok, true);
  assert.equal(server.patchBody()?.fallbackModel, FALLBACK_MODEL_EXAMPLE);
});

test('服务器把字段吞了（回读不一致）→ 不静默通过，给一句人话', async () => {
  const deps: SaveDeps = {
    patchBot: async () => ({}),
    saveSettings: async () => ({}),
    // 存得进、读不回：段 1 的 `BOT_FIELDS` / `getBot()` 漏一处就是这个形状。
    readBot: async () => ({ fallbackModel: undefined }),
  };
  const result = await saveBotFromEditor(deps, input({ fallbackDraft: FALLBACK_MODEL_EXAMPLE }));

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, 'readback');
  assert.match(!result.ok ? result.error : '', /回读/);
});

test('回读这一步自己失败（网络 / 500）也不许当成保存成功', async () => {
  const deps: SaveDeps = {
    patchBot: async () => ({}),
    saveSettings: async () => ({}),
    readBot: async () => {
      throw new Error('HTTP 500');
    },
  };
  const result = await saveBotFromEditor(deps, input({ fallbackDraft: FALLBACK_MODEL_EXAMPLE }));

  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.reason, 'readback');
  assert.match(!result.ok ? result.error : '', /HTTP 500/);
});

// ------------------------------------------------------------------ ③ 非法值：一个请求都不发

test('非法值（缺斜杠 / 含空格 / 空段）→ 当场报错，并且一个请求都不发', async () => {
  const bad = [
    'deepseek-v4.1-flash',
    'home/opencode-go/deep seek',
    'home//deepseek-v4.1-flash',
    '/home/opencode-go', // deploy-facts: allow（模型 id 片段，不是路径）
    'home/opencode-go/',
  ];
  for (const draft of bad) {
    const server = fakeServer();
    const result = await saveBotFromEditor(server.deps, input({ fallbackDraft: draft }));

    assert.equal(result.ok, false, draft);
    assert.equal(!result.ok && result.reason, 'fallback', draft);
    assert.ok(!result.ok && result.error.length > 0, draft);
    assert.deepEqual(server.ops(), [], `${draft} 不许发出任何请求`);
  }
  // 校验函数本身的口径：合法值 / 留空都不是错误。
  assert.equal(fallbackModelError(''), undefined);
  assert.equal(fallbackModelError(FALLBACK_MODEL_EXAMPLE), undefined);
  assert.equal(typeof fallbackModelError('deepseek-v4.1-flash'), 'string');
  assert.equal(typeof fallbackModelError('home/deep seek'), 'string');
});

// ------------------------------------------------------------------ ④ 清空已配的值

test('清空已配的值：提交 null，回读确认键真的没了', async () => {
  const server = fakeServer(FALLBACK_MODEL_EXAMPLE);
  const result = await saveBotFromEditor(
    server.deps,
    input({ fallbackDraft: '', loadedFallback: FALLBACK_MODEL_EXAMPLE }),
  );

  assert.equal(result.ok, true);
  const body = server.patchBody();
  assert.ok(body);
  assert.equal('fallbackModel' in body, true, '配过的值要显式清掉，不能靠「不传」');
  assert.equal(body.fallbackModel, null);
  assert.equal(server.stored(), undefined);
});

// ------------------------------------------------------------------ 下拉选择本体与说明文字

test('三句说明逐句出现在 DOM 里，控件是 select 且首项为「不启用」', async () => {
  const html = await renderUi(h(FallbackModelField, { value: '', models: SAMPLE_MODELS, onChange: () => {} }));

  assert.ok(html.includes('<select'), '应渲染为 select 下拉框');
  assert.equal(html.includes('<input'), false, '不应保留旧 input 文本框（禁双轨）');
  assert.ok(html.includes('id="edit-bot-fallback-model"'));
  assert.ok(html.includes('aria-describedby="edit-bot-fallback-model-hint"'), '说明与下拉框要有关联');
  assert.match(html, /<select[^>]*>[\s\S]*?<option value="" selected="">不启用<\/option>/);
  for (const hint of FALLBACK_MODEL_HINTS) {
    assert.ok(html.includes(hint), `说明文字缺失：${hint}`);
  }
  assert.equal(html.includes('填 provider/modelId'), false, '第三条提示应改为选择口径');
});

test('目录有模型时列出选项并按供应商分组，同名模型带区分标记', async () => {
  const html = await renderUi(h(FallbackModelField, { value: '', models: SAMPLE_MODELS, onChange: () => {} }));

  assert.ok(html.includes('<optgroup label="Anthropic">'));
  assert.ok(html.includes('<optgroup label="OpenAI API">'));
  assert.ok(html.includes('<optgroup label="Magpie Local">'));
  assert.ok(html.includes('<optgroup label="Team Gateway">'));

  // 预设供应商（Anthropic / OpenAI）排在未知供应商（Magpie Local / Team Gateway）之前。
  assert.ok(html.indexOf('label="Anthropic"') < html.indexOf('label="OpenAI API"'));
  assert.ok(html.indexOf('label="OpenAI API"') < html.indexOf('label="Magpie Local"'));
  assert.ok(html.indexOf('label="Magpie Local"') < html.indexOf('label="Team Gateway"'));

  assert.ok(html.includes('value="anthropic/claude-3-5-sonnet"'));
  assert.ok(html.includes('Claude 3.5 Sonnet · anthropic'));
  assert.ok(html.includes('value="openai/gpt-4o-mini"'));
  assert.ok(html.includes('GPT-4o mini · openai'));
  assert.ok(html.includes('value="team-gateway/mini-1"'));
  assert.ok(html.includes('Mini 1 · team-gateway'));

  // 同一 provider 下同名不同前缀的模型通过 modelIdentity 区分（与 ModelSelector 口径一致：label 已含 grok 时不重复标）。
  assert.ok(html.includes('value="magpie-local/cpa/grok-4.7"'));
  assert.ok(html.includes('Grok 4.7 · cpa · magpie-local'));
  assert.ok(html.includes('value="magpie-local/relay/grok-4.7"'));
  assert.ok(html.includes('Grok 4.7 · relay · magpie-local'));
  assert.ok(html.includes('value="magpie-local/grok/grok-4.7"'));
  assert.ok(html.includes('Grok 4.7 · magpie-local'));
});

test('选中目录模型：选项标记 selected，提交值正确且回读通过', async () => {
  const chosen = 'openai/gpt-4o-mini';
  const html = await renderUi(h(FallbackModelField, { value: chosen, models: SAMPLE_MODELS, onChange: () => {} }));
  assert.match(html, new RegExp(`<option value="${chosen}"[^>]*selected=""`));
  assert.equal(html.includes('不在模型目录中'), false);

  const server = fakeServer();
  const result = await saveBotFromEditor(server.deps, input({ fallbackDraft: chosen }));
  assert.equal(result.ok, true);
  assert.equal(server.patchBody()?.fallbackModel, chosen);
  assert.equal(server.stored(), chosen);
});

test('选「不启用」：已配过的目录模型切回空串提交 null 并回读清除', async () => {
  const previous = 'anthropic/claude-3-5-sonnet';
  const server = fakeServer(previous);
  const result = await saveBotFromEditor(
    server.deps,
    input({ fallbackDraft: '', loadedFallback: previous }),
  );
  assert.equal(result.ok, true);
  assert.equal(server.patchBody()?.fallbackModel, null);
  assert.equal(server.stored(), undefined);
});

test('当前值不在模型目录中：保留为未知项并给出状态提示，不被吞', async () => {
  const legacy = 'legacy/retired-model';
  const html = await renderUi(h(FallbackModelField, { value: legacy, models: SAMPLE_MODELS, onChange: () => {} }));

  assert.ok(html.includes(`value="${legacy}"`), '未知旧值必须保留在 option 中');
  assert.match(html, new RegExp(`<option value="${legacy}"[^>]*selected="">${legacy}（不在模型目录中）</option>`));
  assert.ok(html.includes('role="status"'));
  assert.ok(html.includes('当前配置的模型不在模型目录中，已保留原值'));
  assert.equal(html.includes('value="" selected=""'), false, '不能静默退回「不启用」');

  // 原值提交时不会被清空
  const server = fakeServer(legacy);
  const result = await saveBotFromEditor(server.deps, input({ fallbackDraft: legacy, loadedFallback: legacy }));
  assert.equal(result.ok, true);
  assert.equal(server.patchBody()?.fallbackModel, legacy);
});

test('模型目录为空时：现有值仍可见且不清空并给出温和说明；空值时提示暂无可选模型', async () => {
  const legacy = 'legacy/offline-model';
  const withValueHtml = await renderUi(h(FallbackModelField, { value: legacy, models: [], onChange: () => {} }));

  assert.match(withValueHtml, new RegExp(`<option value="${legacy}"[^>]*selected="">${legacy}（不在模型目录中）</option>`));
  assert.ok(withValueHtml.includes('role="status"'));
  assert.ok(withValueHtml.includes('当前模型目录为空或尚未加载，已保留当前配置（不会自动清空）'));
  assert.equal(withValueHtml.includes('<optgroup'), false);

  const emptyHtml = await renderUi(h(FallbackModelField, { value: '', models: [], onChange: () => {} }));
  assert.match(emptyHtml, /<option value="" selected="">不启用<\/option>/);
  assert.ok(emptyHtml.includes('role="status"'));
  assert.ok(emptyHtml.includes('当前模型目录为空或尚未加载，暂无可选模型。'));
});

test('首尾带空白的已配值命中目录时正常选中，不误标「不在模型目录中」', async () => {
  const html = await renderUi(
    h(FallbackModelField, { value: '  anthropic/claude-3-5-sonnet  ', models: SAMPLE_MODELS, onChange: () => {} }),
  );
  assert.match(html, /<option value="anthropic\/claude-3-5-sonnet"[^>]*selected=""/);
  assert.equal(html.includes('不在模型目录中'), false);
});

test('错误态：一行人话 + aria-invalid', async () => {
  const message = fallbackModelError('deepseek-v4.1-flash') ?? '';
  assert.ok(message.length > 0);
  const html = await renderUi(
    h(FallbackModelField, { value: 'deepseek-v4.1-flash', models: SAMPLE_MODELS, error: message, onChange: () => {} }),
  );

  assert.ok(html.includes('role="alert"'));
  assert.ok(html.includes(message));
  assert.ok(html.includes('aria-invalid="true"'));
});

test('编辑智能体的弹窗本体接了这块：读取全局模型目录渲染 select 与三句说明，工作区目录输入框已移除', async () => {
  const prevModels = store.get().session.models;
  store.set((state: any) => ({ ...state, session: { ...state.session, models: SAMPLE_MODELS } }));
  try {
    const html = await renderUi(
      h(EditBotModal, { open: true, onOpenChange: () => {}, bot: BOT, onSaved: async () => {} }),
    );

    assert.ok(html.includes('编辑 Bot'), '弹窗本体没渲染出来（这条是地标）');
    assert.equal(html.includes('id="edit-bot-workspace"'), false, '弹窗里不该再有工作区目录输入框');
    assert.equal(html.includes('工作区目录（Workspace）'), false, '旧标题也该一起下线（工作区固定为私有目录）');
    assert.match(html, /<select[^>]*id="edit-bot-fallback-model"/, '弹窗里应渲染 select 备用模型控件');
    assert.equal(html.includes('<input id="edit-bot-fallback-model"'), false, '弹窗里不应再有旧 input');
    assert.ok(html.includes('<optgroup label="OpenAI API">'), '弹窗应从全局 store 传入模型目录');
    assert.ok(html.includes('value="anthropic/claude-3-5-sonnet"'));
    for (const hint of FALLBACK_MODEL_HINTS) {
      assert.ok(html.includes(hint), `弹窗里少了这句说明：${hint}`);
    }
  } finally {
    store.set((state: any) => ({ ...state, session: { ...state.session, models: prevModels } }));
  }
});
