/**
 * 设置页的「备用模型」输入框（R-14 段 3 / G-8）。
 *
 * 段 1 把字段存住了、段 2 让它真的生效，段 3 只剩「用户能不能可靠地填它」。四条输入各守一条：
 * ① 留空 → PATCH 体里**没有** `fallbackModel` 这个键（段 1 的反控在 UI 侧：没配就不许凭空写出这个键）；
 * ② 合法值 → 提交体带这个字段，**保存后回读**还在（服务端把它丢了要当场看见）；
 * ③ 非法值（缺斜杠 / 含空格）→ 一句人话，**一个请求都不发**；
 * ④ 清空已配的值 → 提交 `null`，回读确认键真的没了（否则用户没法关掉备用模型）。
 *
 * 三句说明单独守着：它们是这个字段唯一的「什么时候有用、什么时候没用」的解释，被删掉用户就只能猜。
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

const BOT = {
  id: 'bot-a',
  name: 'ALPHA',
  title: '',
  avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
  createdAt: 1,
  updatedAt: 1,
};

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

// ------------------------------------------------------------------ 说明文字 / 输入框本体

test('三句说明逐句出现在 DOM 里，输入框的 placeholder 是那个例子', async () => {
  const html = await renderUi(h(FallbackModelField, { value: '', onChange: () => {} }));

  assert.ok(html.includes(`placeholder="${FALLBACK_MODEL_EXAMPLE}"`), 'placeholder 要是那个能直接用的例子');
  assert.ok(html.includes(`id="edit-bot-fallback-model"`));
  assert.ok(html.includes(`aria-describedby="edit-bot-fallback-model-hint"`), '说明与输入框要有关联');
  for (const hint of FALLBACK_MODEL_HINTS) {
    assert.ok(html.includes(hint), `说明文字缺失：${hint}`);
  }
});

test('错误态：一行人话 + aria-invalid', async () => {
  const message = fallbackModelError('deepseek-v4.1-flash') ?? '';
  assert.ok(message.length > 0);
  const html = await renderUi(h(FallbackModelField, { value: 'deepseek-v4.1-flash', error: message, onChange: () => {} }));

  assert.ok(html.includes('role="alert"'));
  assert.ok(html.includes(message));
  assert.ok(html.includes('aria-invalid="true"'));
});

test('编辑智能体的弹窗本体接了这块：备用模型输入框与三句说明在弹窗里，工作区目录输入框已经移除', async () => {
  const html = await renderUi(
    h(EditBotModal, { open: true, onOpenChange: () => {}, bot: BOT, onSaved: async () => {} }),
  );

  assert.ok(html.includes('编辑 Bot'), '弹窗本体没渲染出来（这条是地标）');
  assert.equal(html.includes('id="edit-bot-workspace"'), false, '弹窗里不该再有工作区目录输入框');
  assert.equal(html.includes('工作区目录（Workspace）'), false, '旧标题也该一起下线（工作区固定为私有目录）');
  assert.ok(html.includes('id="edit-bot-fallback-model"'), '弹窗里没有这个输入框：接线漏了');
  for (const hint of FALLBACK_MODEL_HINTS) {
    assert.ok(html.includes(hint), `弹窗里少了这句说明：${hint}`);
  }
});
