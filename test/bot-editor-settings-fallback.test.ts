import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { DEFAULT_BOT_CONCURRENCY as BACKEND_DEFAULT_CONCURRENCY, SETTINGS } from '../src/domain/settings.js';
import { h, importWeb, readWebSource, renderUi, webRoot } from './helpers/web.js';
import { installMinimalDom } from './helpers/web-render.js';

const {
  useEditBotForm,
  buildBotSettingsOverrides,
  DEFAULT_BOT_CONCURRENCY,
  BOT_CONCURRENCY_MIN,
  BOT_CONCURRENCY_MAX,
} = await importWeb<{
  DEFAULT_BOT_CONCURRENCY: number;
  BOT_CONCURRENCY_MIN: number;
  BOT_CONCURRENCY_MAX: number;
  buildBotSettingsOverrides: (
    loaded: boolean,
    draft: {
      concurrency: number | null;
      showThinking: 'inherit' | 'show' | 'hide';
      showTools: 'inherit' | 'show' | 'hide';
    },
  ) => Record<string, unknown>;
  useEditBotForm: (options: {
    bot: { id: string; name: string } | null;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSaved: () => Promise<void>;
  }) => {
    loading: boolean;
    error: string;
    globalConcurrency: number;
    concurrencyDraft: string;
    setConcurrencyDraft: (next: string) => void;
    handleSubmit: (event: { preventDefault: () => void }) => Promise<void>;
    globalShowThinking: boolean;
    globalShowTools: boolean;
    settingsLoaded: boolean;
    settingsLoadFailed: boolean;
    name: string;
    setName: (next: string) => void;
    showThinkingDraft: 'inherit' | 'show' | 'hide';
    setShowThinkingDraft: (next: 'inherit' | 'show' | 'hide') => void;
    showToolsDraft: 'inherit' | 'show' | 'hide';
    setShowToolsDraft: (next: 'inherit' | 'show' | 'hide') => void;
  };
}>('features/bot-editor/useEditBotForm');

const { saveBotFromEditor } = await importWeb<{
  saveBotFromEditor: (
    deps: {
      patchBot: (body: Record<string, unknown>) => Promise<unknown>;
      saveSettings: (body: Record<string, unknown>) => Promise<unknown>;
      readBot: () => Promise<{ fallbackModel?: unknown }>;
    },
    input: {
      bot: Record<string, unknown>;
      settings: Record<string, unknown> | null;
      fallbackDraft: string;
      loadedFallback?: string | null;
    },
  ) => Promise<
    { ok: true; fallbackModel: string | undefined } | { ok: false; reason: 'fallback' | 'save' | 'readback'; error: string }
  >;
}>('lib/fallbackModel');

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer') as {
  act: (fn: () => void | Promise<void>) => Promise<void>;
  create: (element: any) => any;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('useEditBotForm: settings GET 503 falls back globalConcurrency to DEFAULT_BOT_CONCURRENCY (6)', async () => {
  const restoreDom = installMinimalDom();
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const origFetch = globalThis.fetch;
  const requested: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requested.push(url);
    if (url === '/api/bots/bot-ok/settings') {
      return jsonResponse({
        schema: [{ key: 'runtime.concurrency', default: 6 }],
        defaults: { 'runtime.concurrency': 3, 'ui.showThinking': false, 'ui.showTools': true },
        overrides: { 'runtime.concurrency': 4 },
      });
    }
    if (url === '/api/bots/bot-503/settings') {
      return jsonResponse({ error: 'Service Unavailable' }, 503);
    }
    if (url === '/api/bots/bot-ok' || url === '/api/bots/bot-503') {
      const id = url.endsWith('bot-ok') ? 'bot-ok' : 'bot-503';
      return jsonResponse({ id, name: id, soul: '', memory: { text: '', used: 0, limit: 4000 } });
    }
    if (url === '/api/security') return jsonResponse({ policy: { preset: 'standard' } });
    if (url === '/api/settings') return jsonResponse({ values: {} });
    if (url === '/api/plugins') return jsonResponse({});
    if (url.startsWith('/api/skills/')) return jsonResponse({ private: [], shared: [] });
    throw new Error(`Unexpected fetch URL in test: ${url}`);
  }) as typeof fetch;

  let latest: ReturnType<typeof useEditBotForm> | null = null;
  function Harness({ bot }: { bot: { id: string; name: string } }) {
    latest = useEditBotForm({
      bot,
      open: true,
      onOpenChange: () => {},
      onSaved: async () => {},
    });
    return null;
  }

  let tree: any;
  const waitLoaded = async () => {
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (latest && !latest.loading) return;
    }
  };

  try {
    await act(async () => {
      tree = create(h(Harness, { bot: { id: 'bot-ok', name: 'OK Bot' } }));
    });
    await waitLoaded();
    assert.ok(requested.includes('/api/bots/bot-ok/settings'));
    assert.equal(latest!.loading, false);
    assert.equal(latest!.globalConcurrency, 3, 'Sanity check: 200 settings response applies global concurrency');
    assert.equal(latest!.concurrencyDraft, '4');
    assert.equal(latest!.globalShowThinking, false);
    assert.equal(latest!.globalShowTools, true);

    await act(async () => {
      tree.update(h(Harness, { bot: { id: 'bot-503', name: 'Fallback Bot' } }));
    });
    await waitLoaded();
    assert.ok(requested.includes('/api/bots/bot-503/settings'));
    assert.equal(latest!.loading, false);
    assert.equal(latest!.globalConcurrency, 6, '503 settings response must fall back to DEFAULT_BOT_CONCURRENCY (6)');
    assert.equal(latest!.concurrencyDraft, '');
    assert.equal(latest!.globalShowThinking, true);
    assert.equal(latest!.globalShowTools, false);
  } finally {
    if (tree) {
      await act(async () => tree.unmount());
    }
    globalThis.fetch = origFetch;
    restoreDom();
  }
});

test('useEditBotForm: settings GET 503 后仅改名称保存：不发设置 PUT，已有覆盖不会被清空（#1002）', async () => {
  const restoreDom = installMinimalDom();
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const origFetch = globalThis.fetch;
  let settingsGets = 0;
  const settingsPuts: Array<Record<string, unknown>> = [];
  const botPatches: Array<Record<string, unknown>> = [];
  let savedCount = 0;
  let closedCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    if (url === '/api/bots/bot-503/settings' && method === 'GET') {
      settingsGets += 1;
      // 复现 #1002：首次读取设置 503，之后恢复正常；Bot 已有三项显式覆盖。
      if (settingsGets === 1) return jsonResponse({ error: 'Service Unavailable' }, 503);
      return jsonResponse({
        schema: [{ key: 'runtime.concurrency', default: 6 }],
        defaults: { 'runtime.concurrency': 6, 'ui.showThinking': true, 'ui.showTools': false },
        overrides: { 'runtime.concurrency': 3, 'ui.showThinking': false, 'ui.showTools': true },
      });
    }
    if (url === '/api/bots/bot-503/settings' && method === 'PUT') {
      settingsPuts.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true });
    }
    if (url === '/api/bots/bot-503' && method === 'PATCH') {
      botPatches.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true });
    }
    if (url === '/api/bots/bot-503') {
      return jsonResponse({ id: 'bot-503', name: 'Renamed Bot', soul: '', memory: { text: '', used: 0, limit: 4000 } });
    }
    if (url === '/api/security') return jsonResponse({ policy: { preset: 'standard' } });
    if (url === '/api/settings') return jsonResponse({ values: {} });
    if (url === '/api/plugins') return jsonResponse({});
    if (url.startsWith('/api/skills/')) return jsonResponse({ private: [], shared: [] });
    throw new Error(`Unexpected fetch URL in test: ${method} ${url}`);
  }) as typeof fetch;

  let latest: ReturnType<typeof useEditBotForm> | null = null;
  function Harness() {
    latest = useEditBotForm({
      bot: { id: 'bot-503', name: 'Fallback Bot' },
      open: true,
      onOpenChange: (next) => {
        if (!next) closedCount += 1;
      },
      onSaved: async () => {
        savedCount += 1;
      },
    });
    return null;
  }

  let tree: any;
  try {
    await act(async () => {
      tree = create(h(Harness));
    });
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (latest && !latest.loading) break;
    }
    assert.equal(latest!.loading, false);
    assert.equal(settingsGets, 1);
    assert.equal(latest!.settingsLoaded, false, '设置读取失败不能被当成已加载');
    assert.equal(latest!.settingsLoadFailed, true, '设置读取失败应留下提示标记');
    assert.equal(latest!.concurrencyDraft, '', '读失败后表单回填的是兜底默认，不是用户选择的继承');

    await act(async () => {
      latest!.setName('Renamed Bot');
    });
    await act(async () => {
      await latest!.handleSubmit({ preventDefault() {} });
    });

    assert.equal(latest!.error, '');
    assert.deepEqual(
      botPatches.map((body) => body.name),
      ['Renamed Bot'],
      '名称仍应正常保存',
    );
    assert.deepEqual(settingsPuts, [], '设置未读到且未改动：不能向设置 PUT 发全 null/空对象去清空已有覆盖');
    assert.equal(settingsGets, 1);
    assert.equal(savedCount, 1);
    assert.equal(closedCount, 1);
  } finally {
    if (tree) {
      await act(async () => tree.unmount());
    }
    globalThis.fetch = origFetch;
    restoreDom();
  }
});

test('useEditBotForm: settings GET 503 后用户改了运行设置：只提交改过的键，不补 null（#1002）', async () => {
  const restoreDom = installMinimalDom();
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const origFetch = globalThis.fetch;
  const settingsPuts: Array<Record<string, unknown>> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    if (url === '/api/bots/bot-edit/settings' && method === 'GET') {
      return jsonResponse({ error: 'Service Unavailable' }, 503);
    }
    if (url === '/api/bots/bot-edit/settings' && method === 'PUT') {
      settingsPuts.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true });
    }
    if (url === '/api/bots/bot-edit' && method === 'PATCH') {
      return jsonResponse({ ok: true });
    }
    if (url === '/api/bots/bot-edit') {
      return jsonResponse({ id: 'bot-edit', name: 'Edit Bot', soul: '', memory: { text: '', used: 0, limit: 4000 } });
    }
    if (url === '/api/security') return jsonResponse({ policy: { preset: 'standard' } });
    if (url === '/api/settings') return jsonResponse({ values: {} });
    if (url === '/api/plugins') return jsonResponse({});
    if (url.startsWith('/api/skills/')) return jsonResponse({ private: [], shared: [] });
    throw new Error(`Unexpected fetch URL in test: ${method} ${url}`);
  }) as typeof fetch;

  let latest: ReturnType<typeof useEditBotForm> | null = null;
  function Harness() {
    latest = useEditBotForm({
      bot: { id: 'bot-edit', name: 'Edit Bot' },
      open: true,
      onOpenChange: () => {},
      onSaved: async () => {},
    });
    return null;
  }

  let tree: any;
  try {
    await act(async () => {
      tree = create(h(Harness));
    });
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (latest && !latest.loading) break;
    }
    assert.equal(latest!.settingsLoadFailed, true);

    await act(async () => {
      latest!.setConcurrencyDraft('4');
      latest!.setShowThinkingDraft('hide');
    });
    await act(async () => {
      await latest!.handleSubmit({ preventDefault() {} });
    });

    assert.equal(settingsPuts.length, 1);
    assert.deepEqual(settingsPuts[0], {
      overrides: { 'runtime.concurrency': 4, 'ui.showThinking': false },
    });
    assert.equal(Object.values(settingsPuts[0].overrides as Record<string, unknown>).includes(null), false, '未加载状态下不能提交 null 去清空覆盖');
    assert.equal('ui.showTools' in (settingsPuts[0].overrides as Record<string, unknown>), false, '未改动的键不能提交');
  } finally {
    if (tree) {
      await act(async () => tree.unmount());
    }
    globalThis.fetch = origFetch;
    restoreDom();
  }
});

test('buildBotSettingsOverrides: 已加载按表单提交（含 null 清除），未加载只提交明确改动的键（#1002）', () => {
  assert.deepEqual(
    buildBotSettingsOverrides(true, { concurrency: null, showThinking: 'inherit', showTools: 'inherit' }),
    { 'runtime.concurrency': null, 'ui.showThinking': null, 'ui.showTools': null },
    '已成功读取时，inherit/留空是用户主动选择继承，照旧提交 null 清除覆盖',
  );
  assert.deepEqual(
    buildBotSettingsOverrides(true, { concurrency: 3, showThinking: 'hide', showTools: 'show' }),
    { 'runtime.concurrency': 3, 'ui.showThinking': false, 'ui.showTools': true },
  );
  assert.deepEqual(
    buildBotSettingsOverrides(false, { concurrency: null, showThinking: 'inherit', showTools: 'inherit' }),
    {},
    '未加载时未改动的项不能变成 null',
  );
  assert.deepEqual(
    buildBotSettingsOverrides(false, { concurrency: 3, showThinking: 'hide', showTools: 'inherit' }),
    { 'runtime.concurrency': 3, 'ui.showThinking': false },
  );
});

test('saveBotFromEditor: settings 为 null 时跳过设置 PUT，只 PATCH + 回读（#1002）', async () => {
  const ops: string[] = [];
  const result = await saveBotFromEditor(
    {
      patchBot: async (body) => {
        ops.push('patchBot');
        assert.equal(body.name, 'Renamed');
        return {};
      },
      saveSettings: async () => {
        ops.push('saveSettings');
        return {};
      },
      readBot: async () => {
        ops.push('readBot');
        return { fallbackModel: undefined };
      },
    },
    { bot: { name: 'Renamed' }, settings: null, fallbackDraft: '', loadedFallback: null },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(ops, ['patchBot', 'readBot']);
});

test('RuntimeModelTab: 设置读取失败时展示提示（#1002），备用模型按目录分组下拉且 ACP 分支隐藏', async () => {
  const { RuntimeModelTab } = await importWeb<{ RuntimeModelTab: any }>('features/bot-editor/RuntimeModelTab');
  const { t } = await importWeb<{ t: (key: string) => string }>('lib/i18n');
  const models = [
    { provider: 'openai', id: 'gpt-4o-mini', name: 'GPT-4o mini', thinkingLevels: ['off', 'low', 'medium'] },
    { provider: 'anthropic', id: 'claude-3-5-sonnet', name: 'Claude 3.5 Sonnet', thinkingLevels: ['off', 'low', 'medium', 'high'] },
  ];
  const html = await renderUi(
    h(RuntimeModelTab, {
      active: true,
      bot: { id: 'bot-a', name: 'A' },
      models,
      globalModel: '',
      fallbackDraft: 'openai/gpt-4o-mini',
      fallbackError: '',
      onFallbackChange: () => {},
      concurrencyDraft: '',
      onConcurrencyChange: () => {},
      settingsLoadFailed: true,
      globalConcurrency: 6,
      globalShowThinking: true,
      showThinkingDraft: 'inherit',
      onShowThinkingChange: () => {},
      globalShowTools: false,
      showToolsDraft: 'inherit',
      onShowToolsChange: () => {},
      globalCodemodeEnabled: false,
      codemodeDraft: 'inherit',
      onCodemodeChange: () => {},
    }),
  );
  assert.ok(html.includes('role="status"'), '设置读取失败应有状态提示');
  assert.ok(html.includes(t('dialogs.botEditor.settingsLoadFailed')));
  assert.match(html, /<select[^>]*id="edit-bot-fallback-model"/, '备用模型应渲染为 select');
  assert.ok(html.includes('<optgroup label="OpenAI API">'));
  assert.match(html, /<option value="openai\/gpt-4o-mini"[^>]*selected=""/);

  const acpHtml = await renderUi(
    h(RuntimeModelTab, {
      active: true,
      bot: { id: 'bot-acp', name: 'ACP', acpAgentId: 'codex' },
      models,
      globalModel: '',
      fallbackDraft: '',
      fallbackError: '',
      onFallbackChange: () => {},
      concurrencyDraft: '',
      onConcurrencyChange: () => {},
      settingsLoadFailed: false,
      globalConcurrency: 6,
      globalShowThinking: true,
      showThinkingDraft: 'inherit',
      onShowThinkingChange: () => {},
      globalShowTools: false,
      showToolsDraft: 'inherit',
      onShowToolsChange: () => {},
      globalCodemodeEnabled: false,
      codemodeDraft: 'inherit',
      onCodemodeChange: () => {},
    }),
  );
  assert.equal(acpHtml.includes('id="edit-bot-fallback-model"'), false, 'ACP Bot 不应展示原生备用模型选择');
});

test('useEditBotForm: concurrency constants match backend settings spec', () => {
  const spec = SETTINGS.find((s) => s.key === 'runtime.concurrency');
  assert.ok(spec, 'runtime.concurrency spec must exist in src/domain/settings.ts');
  assert.equal(DEFAULT_BOT_CONCURRENCY, BACKEND_DEFAULT_CONCURRENCY);
  assert.equal(DEFAULT_BOT_CONCURRENCY, spec.default);
  assert.equal(BOT_CONCURRENCY_MIN, spec.min);
  assert.equal(BOT_CONCURRENCY_MAX, spec.max);
});

test('useEditBotForm: ignores empty/non-numeric/zero global concurrency and accepts 1..16 on submit', async () => {
  const restoreDom = installMinimalDom();
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const origFetch = globalThis.fetch;
  const submittedOverrides: Array<Record<string, unknown>> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    if (url === '/api/bots/bot-empty/settings') {
      return jsonResponse({
        schema: [{ key: 'runtime.concurrency', default: '' }],
        defaults: { 'runtime.concurrency': '' },
        overrides: {},
      });
    }
    if (url === '/api/bots/bot-zero/settings') {
      return jsonResponse({
        schema: [{ key: 'runtime.concurrency', default: 6 }],
        defaults: { 'runtime.concurrency': 0 },
        overrides: {},
      });
    }
    if (url === '/api/bots/bot-over/settings') {
      return jsonResponse({
        schema: [{ key: 'runtime.concurrency', default: 20 }],
        defaults: { 'runtime.concurrency': 17 },
        overrides: {},
      });
    }
    if (url === '/api/bots/bot-neg/settings') {
      return jsonResponse({
        schema: [{ key: 'runtime.concurrency', default: 6 }],
        defaults: { 'runtime.concurrency': -2 },
        overrides: {},
      });
    }
    if (url === '/api/bots/bot-dec/settings') {
      return jsonResponse({
        schema: [{ key: 'runtime.concurrency', default: 6 }],
        defaults: { 'runtime.concurrency': 3.5 },
        overrides: {},
      });
    }
    if (url === '/api/bots/bot-submit/settings' && method === 'GET') {
      return jsonResponse({
        schema: [{ key: 'runtime.concurrency', default: 6 }],
        defaults: { 'runtime.concurrency': 6 },
        overrides: { 'runtime.concurrency': 12 },
      });
    }
    if (url === '/api/bots/bot-submit/settings' && method === 'PUT') {
      submittedOverrides.push(JSON.parse(String(init?.body ?? '{}')));
      return jsonResponse({ ok: true });
    }
    if (url === '/api/bots/bot-submit' && method === 'PATCH') {
      return jsonResponse({ ok: true });
    }
    if (['bot-empty', 'bot-zero', 'bot-over', 'bot-neg', 'bot-dec', 'bot-submit'].some((id) => url === `/api/bots/${id}`)) {
      const id = url.split('/').pop()!;
      return jsonResponse({ id, name: id, soul: '', memory: { text: '', used: 0, limit: 4000 } });
    }
    if (url === '/api/security') return jsonResponse({ policy: { preset: 'standard' } });
    if (url === '/api/settings') return jsonResponse({ values: {} });
    if (url === '/api/plugins') return jsonResponse({});
    if (url.startsWith('/api/skills/')) return jsonResponse({ private: [], shared: [] });
    throw new Error(`Unexpected fetch URL in test: ${method} ${url}`);
  }) as typeof fetch;

  let latest: ReturnType<typeof useEditBotForm> | null = null;
  function Harness({ bot }: { bot: { id: string; name: string } }) {
    latest = useEditBotForm({
      bot,
      open: true,
      onOpenChange: () => {},
      onSaved: async () => {},
    });
    return null;
  }

  let tree: any;
  const waitLoaded = async () => {
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (latest && !latest.loading) return;
    }
  };

  try {
    await act(async () => {
      tree = create(h(Harness, { bot: { id: 'bot-empty', name: 'Empty Bot' } }));
    });
    await waitLoaded();
    assert.equal(latest!.globalConcurrency, 6, 'empty string default must not coerce to 0');

    await act(async () => {
      tree.update(h(Harness, { bot: { id: 'bot-zero', name: 'Zero Bot' } }));
    });
    await waitLoaded();
    assert.equal(latest!.globalConcurrency, 6, 'zero global default must fall back to 6');

    await act(async () => {
      tree.update(h(Harness, { bot: { id: 'bot-over', name: 'Over Bot' } }));
    });
    await waitLoaded();
    assert.equal(latest!.globalConcurrency, 6, 'global default >16 and schema default >16 must fall back to 6');

    await act(async () => {
      tree.update(h(Harness, { bot: { id: 'bot-neg', name: 'Neg Bot' } }));
    });
    await waitLoaded();
    assert.equal(latest!.globalConcurrency, 6, 'negative global default must fall back to 6');

    await act(async () => {
      tree.update(h(Harness, { bot: { id: 'bot-dec', name: 'Dec Bot' } }));
    });
    await waitLoaded();
    assert.equal(latest!.globalConcurrency, 6, 'decimal global default must fall back to 6');

    await act(async () => {
      tree.update(h(Harness, { bot: { id: 'bot-submit', name: 'Submit Bot' } }));
    });
    await waitLoaded();
    assert.equal(latest!.concurrencyDraft, '12');

    // 17 is rejected without sending PUT
    await act(async () => {
      latest!.setConcurrencyDraft('17');
    });
    await act(async () => {
      await latest!.handleSubmit({ preventDefault() {} });
    });
    assert.match(latest!.error, /16/);
    assert.equal(submittedOverrides.length, 0);

    // 16 is accepted and sent to backend
    await act(async () => {
      latest!.setConcurrencyDraft('16');
    });
    await act(async () => {
      await latest!.handleSubmit({ preventDefault() {} });
    });
    assert.equal(latest!.error, '');
    assert.equal(submittedOverrides.length, 1);
    assert.equal((submittedOverrides[0].overrides as Record<string, unknown>)['runtime.concurrency'], 16);
  } finally {
    if (tree) {
      await act(async () => tree.unmount());
    }
    globalThis.fetch = origFetch;
    restoreDom();
  }
});

test('R2 P2-8 + P3-15: i18n permWorkspaceDesc safety semantics and workspace_edits naming parity', () => {
  const enSettings = readWebSource('lib/i18n/locales/en/settingsIntegrations.ts');
  const zhHansSettings = readWebSource('lib/i18n/locales/zh-Hans/settingsIntegrations.ts');
  const zhHantSettings = readWebSource('lib/i18n/locales/zh-Hant/settingsIntegrations.ts');
  const enDialogs = readWebSource('lib/i18n/locales/en/dialogs.ts');

  assert.ok(enSettings.includes('write/edit/delete/move'));
  assert.ok(enSettings.includes('Other calls follow the platform policy'));
  assert.ok(enSettings.includes('targets whose ownership cannot be resolved are always denied'));
  assert.ok(enSettings.includes("'acp.edit.permWorkspaceEdits': 'Workspace edits (workspace_edits)'"));
  assert.ok(zhHansSettings.includes("'acp.edit.permWorkspaceEdits': '仅工作区编辑（workspace_edits）'"));
  assert.ok(zhHantSettings.includes("'acp.edit.permWorkspaceEdits': '僅工作區編輯（workspace_edits）'"));
  assert.ok(enDialogs.includes('"Workspace edits"'));
});
