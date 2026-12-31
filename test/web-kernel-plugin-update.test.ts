import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { h, importWeb, renderUi } from './helpers/web.js';

const requireFromWeb = (await import('node:module')).createRequire(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'package.json'),
);
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const dialogStubUrl = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'renderer-dialog-stub.mjs'),
).href;
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@radix-ui/react-dialog') return { url: dialogStubUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { KernelPluginCard } = await importWeb<{ KernelPluginCard: any }>(
  'features/settings/extensions/KernelPluginCard.tsx',
);
const { KernelPluginsSection } = await importWeb<{ KernelPluginsSection: any }>(
  'features/settings/extensions/KernelPluginsSection.tsx',
);
const { kernelClientPluginLoader } = await importWeb<{ kernelClientPluginLoader: { sync: () => Promise<void> } }>(
  'plugins/clientLoader',
);
const { setLocalePreference, getActiveLocale } = await importWeb<typeof import('../web/src/lib/i18n')>('lib/i18n');

function textOf(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return textOf(node.children);
  return '';
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makePlugin(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `${id} 插件`,
    version: '1.0.0',
    description: `${id} description`,
    entry: 'index.ts',
    enabled: true,
    scope: { scope: 'global' },
    config: {},
    botConfigs: {},
    status: 'active',
    inject: [],
    provides: [],
    missingServices: [],
    registeredTools: [],
    registeredRoutes: [],
    installedAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function updateCheck(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    sourceUrl: `https://github.com/acme/${id}`,
    currentVersion: '1.0.0',
    latestVersion: '2.0.0',
    hasUpdate: true,
    ...overrides,
  };
}

function baseCardProps(plugin: Record<string, unknown>) {
  return {
    plugin,
    expanded: false,
    busy: false,
    scopeDraft: plugin.scope,
    configDraft: plugin.config,
    backups: [],
    bots: [],
    onToggleExpand: () => {},
    onReload: () => {},
    onUpdate: () => {},
    onInstallDeps: () => {},
    onRollback: () => {},
    onRequestUninstall: () => {},
    onScopeDraftChange: () => {},
    onConfigDraftChange: () => {},
  };
}

function buttonHtmlByAttr(html: string, attr: string): string | undefined {
  const match = html.match(new RegExp(`<button[^>]*${attr}[^>]*>[\\s\\S]*?</button>`));
  return match?.[0];
}

test('KernelPluginCard shows 更新 button and 有新版本 badge only for non-builtin GitHub plugin with hasUpdate', async (t) => {
  const prevLocale = getActiveLocale();
  setLocalePreference('zh-Hans');
  t.after(() => setLocalePreference(prevLocale));

  const sourceUrl = 'https://github.com/acme/demo';
  const ghPlugin = makePlugin('gh-upd', { sourceUrl });

  // 1. GitHub 来源 + hasUpdate:true → 显示「更新」按钮与「有新版本 2.0.0」
  const html = await renderUi(
    h(KernelPluginCard, {
      ...baseCardProps(ghPlugin),
      updateInfo: updateCheck('gh-upd', { sourceUrl }),
      updating: false,
      onUpdateFromGithub: () => {},
    }),
  );
  assert.match(html, /data-kernel-plugin-update-badge="gh-upd"/);
  assert.match(html, /有新版本 2\.0\.0/);
  const updateBtn = buttonHtmlByAttr(html, 'data-kernel-plugin-update="gh-upd"');
  assert.ok(updateBtn, 'update button must render');
  assert.match(updateBtn!, /更新<\/button>/);
  assert.doesNotMatch(updateBtn!, /\bdisabled=""/);

  // pending：文案变「更新中…」且按钮禁用
  const pendingHtml = await renderUi(
    h(KernelPluginCard, {
      ...baseCardProps(ghPlugin),
      updateInfo: updateCheck('gh-upd', { sourceUrl }),
      updating: true,
      onUpdateFromGithub: () => {},
    }),
  );
  const pendingBtn = buttonHtmlByAttr(pendingHtml, 'data-kernel-plugin-update="gh-upd"');
  assert.ok(pendingBtn, 'update button must render while updating');
  assert.match(pendingBtn!, /更新中…<\/button>/);
  assert.match(pendingBtn!, /\bdisabled=""/);

  // 2. 没有 sourceUrl → 不显示任何更新 UI
  const noSourceHtml = await renderUi(
    h(KernelPluginCard, {
      ...baseCardProps(makePlugin('local-only')),
      updateInfo: updateCheck('local-only'),
      onUpdateFromGithub: () => {},
    }),
  );
  assert.doesNotMatch(noSourceHtml, /data-kernel-plugin-update=/);
  assert.doesNotMatch(noSourceHtml, /data-kernel-plugin-update-badge=/);

  // 3. 内置插件 → 不显示
  const builtinHtml = await renderUi(
    h(KernelPluginCard, {
      ...baseCardProps(makePlugin('builtin-x', { builtin: true, sourceUrl })),
      updateInfo: updateCheck('builtin-x', { sourceUrl }),
      onUpdateFromGithub: () => {},
    }),
  );
  assert.doesNotMatch(builtinHtml, /data-kernel-plugin-update=/);
  assert.doesNotMatch(builtinHtml, /data-kernel-plugin-update-badge=/);

  // 4. hasUpdate:false → 不显示
  const upToDateHtml = await renderUi(
    h(KernelPluginCard, {
      ...baseCardProps(ghPlugin),
      updateInfo: updateCheck('gh-upd', { sourceUrl, hasUpdate: false, latestVersion: '1.0.0' }),
      onUpdateFromGithub: () => {},
    }),
  );
  assert.doesNotMatch(upToDateHtml, /data-kernel-plugin-update=/);
  assert.doesNotMatch(upToDateHtml, /data-kernel-plugin-update-badge=/);

  // 5. 检查报错 → 不显示
  const errorHtml = await renderUi(
    h(KernelPluginCard, {
      ...baseCardProps(ghPlugin),
      updateInfo: updateCheck('gh-upd', { sourceUrl, hasUpdate: true, error: '拉取 GitHub 失败' }),
      onUpdateFromGithub: () => {},
    }),
  );
  assert.doesNotMatch(errorHtml, /data-kernel-plugin-update=/);
  assert.doesNotMatch(errorHtml, /data-kernel-plugin-update-badge=/);

  // 6. 没有 updateInfo → 不显示
  const noInfoHtml = await renderUi(h(KernelPluginCard, baseCardProps(ghPlugin)));
  assert.doesNotMatch(noInfoHtml, /data-kernel-plugin-update=/);

  // 7. latestVersion 与当前 plugin.version 相同（含 v 前缀）→ 不显示更新入口（#1253 兜底）
  for (const latestVersion of ['1.0.0', 'v1.0.0']) {
    const sameVersionHtml = await renderUi(
      h(KernelPluginCard, {
        ...baseCardProps(ghPlugin),
        updateInfo: updateCheck('gh-upd', { sourceUrl, hasUpdate: true, latestVersion }),
        onUpdateFromGithub: () => {},
      }),
    );
    assert.doesNotMatch(sameVersionHtml, /data-kernel-plugin-update=/);
    assert.doesNotMatch(sameVersionHtml, /data-kernel-plugin-update-badge=/);
  }
});

test('KernelPluginsSection auto-checks updates and runs one-click update: pending, single request, refresh, forced re-check, success notice', async (t) => {
  const prevLocale = getActiveLocale();
  setLocalePreference('zh-Hans');
  t.after(() => setLocalePreference(prevLocale));

  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  let serverPlugins = [
    makePlugin('gh-upd', { sourceUrl: 'https://github.com/acme/gh-upd', version: '1.0.0' }),
    makePlugin('local-only', { version: '1.0.0' }),
    makePlugin('builtin-x', { builtin: true, sourceUrl: 'https://github.com/acme/builtin-x', version: '1.0.0' }),
    makePlugin('gh-current', { sourceUrl: 'https://github.com/acme/gh-current', version: '1.0.0' }),
    makePlugin('gh-err', { sourceUrl: 'https://github.com/acme/gh-err', version: '1.0.0' }),
  ];
  const updates = [
    updateCheck('gh-upd', { sourceUrl: 'https://github.com/acme/gh-upd', latestVersion: '2.0.0', hasUpdate: true }),
    updateCheck('local-only', { latestVersion: '2.0.0', hasUpdate: true }),
    updateCheck('builtin-x', { sourceUrl: 'https://github.com/acme/builtin-x', latestVersion: '2.0.0', hasUpdate: true }),
    updateCheck('gh-current', { sourceUrl: 'https://github.com/acme/gh-current', latestVersion: '1.0.0', hasUpdate: false }),
    updateCheck('gh-err', {
      sourceUrl: 'https://github.com/acme/gh-err',
      latestVersion: null,
      hasUpdate: false,
      error: '仓库里的 plugin.json 缺少版本号',
    }),
  ];

  const calls: Array<{ method: string; url: string; body?: string }> = [];
  let postCount = 0;
  let resolveUpdate: ((res: Response) => void) | null = null;

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });

    if (method === 'GET' && url === '/api/kernel-plugins') {
      return jsonResponse({ plugins: serverPlugins, services: [], safeMode: false });
    }
    if (method === 'GET' && url.startsWith('/api/kernel-plugins/updates')) {
      if (url.includes('force=1')) return jsonResponse({ updates: [] });
      return jsonResponse({ updates });
    }
    if (method === 'GET' && url.includes('/backups')) {
      return jsonResponse({ backups: [] });
    }
    if (method === 'POST' && url === '/api/kernel-plugins/gh-upd/update-from-github') {
      postCount += 1;
      return new Promise<Response>((resolve) => {
        resolveUpdate = resolve;
      });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => {
      tree = create(h(KernelPluginsSection, { bots: [] }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const updateBtn = (id: string) =>
      tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-update'] === id);
    const badge = (id: string) =>
      tree.root.findAll((n: any) => n.props?.['data-kernel-plugin-update-badge'] === id)[0];

    // 自动检查一次，按插件 id 存结果：只有 GitHub 来源 + 非内置 + hasUpdate 才有更新入口。
    assert.equal(
      calls.filter((c) => c.method === 'GET' && c.url === '/api/kernel-plugins/updates').length,
      1,
      'update check must run exactly once after the list loads',
    );
    assert.ok(updateBtn('gh-upd'), 'GitHub plugin with hasUpdate must show the update button');
    assert.equal(textOf(updateBtn('gh-upd')), '更新');
    assert.ok(!updateBtn('local-only'), 'plugin without sourceUrl must not show update button');
    assert.ok(!updateBtn('builtin-x'), 'builtin plugin must not show update button');
    assert.ok(!updateBtn('gh-current'), 'hasUpdate=false must not show update button');
    assert.ok(!updateBtn('gh-err'), 'update check error must not show update button');
    assert.ok(badge('gh-upd'), 'badge must render');
    assert.match(textOf(badge('gh-upd')), /有新版本 2\.0\.0/);

    // 点击「更新」→ 一次请求，进入「更新中…」且按钮禁用
    await act(async () => {
      updateBtn('gh-upd')!.props.onClick();
    });
    assert.equal(postCount, 1, 'one click must send exactly one update request');
    const pendingBtn = updateBtn('gh-upd');
    assert.ok(pendingBtn, 'update button remains visible while pending');
    assert.equal(textOf(pendingBtn), '更新中…');
    assert.equal(pendingBtn.props.disabled, true, 'update button must be disabled while pending');
    const postCall = calls.find((c) => c.method === 'POST' && c.url === '/api/kernel-plugins/gh-upd/update-from-github');
    assert.ok(postCall);
    assert.deepEqual(JSON.parse(postCall!.body ?? '{}'), {});

    // 再次点击（pending 中）不得重复发请求
    await act(async () => {
      pendingBtn.props.onClick();
    });
    assert.equal(postCount, 1, 'clicking while pending must not send a second request');

    // 成功：刷新列表拿新版本号 → 强制重查更新（badge 消失）→ 成功提示
    serverPlugins = serverPlugins.map((p) => (p.id === 'gh-upd' ? { ...p, version: '2.0.0' } : p));
    assert.ok(resolveUpdate, 'update request must be in flight');
    await act(async () => {
      resolveUpdate!(
        jsonResponse({
          ok: true,
          id: 'gh-upd',
          updated: true,
          version: '2.0.0',
          reloaded: true,
          plugin: makePlugin('gh-upd', { sourceUrl: 'https://github.com/acme/gh-upd', version: '2.0.0' }),
        }),
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    const listGets = calls.filter((c) => c.method === 'GET' && c.url === '/api/kernel-plugins');
    assert.ok(listGets.length >= 2, 'plugin list must be refreshed after a successful update');
    assert.ok(
      calls.some((c) => c.method === 'GET' && c.url === '/api/kernel-plugins/updates?force=1'),
      'successful update must force a fresh update check (bypassing the backend cache)',
    );
    const text = textOf(tree.toJSON());
    assert.ok(text.includes('已更新到 2.0.0'), `success notice must include the new version: ${text}`);
    assert.ok(text.includes('gh-upd@2.0.0'), 'card must display the refreshed plugin version');
    assert.equal(updateBtn('gh-upd'), undefined, 'update button must disappear after re-check');
    assert.equal(badge('gh-upd'), undefined, 'update badge must disappear after re-check');
  } finally {
    await act(async () => {
      tree?.unmount();
    });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});

test('KernelPluginsSection update failure refreshes the list, keeps backend error text and adds rollback hint only with backupId', async (t) => {
  const prevLocale = getActiveLocale();
  setLocalePreference('zh-Hans');
  t.after(() => setLocalePreference(prevLocale));

  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  let mode: 'http400' | 'okFalseBackup' | 'http400Backup' = 'http400';
  let serverVersion = '1.0.0';
  let postCount = 0;
  const calls: Array<{ method: string; url: string }> = [];

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url });

    if (method === 'GET' && url === '/api/kernel-plugins') {
      return jsonResponse({
        plugins: [makePlugin('gh-upd', { sourceUrl: 'https://github.com/acme/gh-upd', version: serverVersion })],
        services: [],
        safeMode: false,
      });
    }
    if (method === 'GET' && url.startsWith('/api/kernel-plugins/updates')) {
      return jsonResponse({
        updates: [updateCheck('gh-upd', { sourceUrl: 'https://github.com/acme/gh-upd', latestVersion: '2.0.0', hasUpdate: true })],
      });
    }
    if (method === 'POST' && url === '/api/kernel-plugins/gh-upd/update-from-github') {
      postCount += 1;
      if (mode === 'http400') {
        return jsonResponse(
          {
            ok: false,
            id: 'gh-upd',
            updated: false,
            error: '入口文件校验失败',
            errors: ['入口文件校验失败: 缺少 apply 导出'],
            code: 'invalid_plugin_package',
          },
          400,
        );
      }
      if (mode === 'okFalseBackup') {
        // 200 + ok:false：live 目录已换成新代码（旧版已备份，可回滚）。
        serverVersion = '2.0.0';
        return jsonResponse({
          ok: false,
          id: 'gh-upd',
          updated: false,
          backupId: 'bk-2',
          errors: ['插件包缺少 plugin.json'],
        });
      }
      // 400 + backupId（reload/客户端打包失败：旧版本已备份，live 已是新代码）。
      serverVersion = '2.0.0';
      return jsonResponse(
        {
          ok: false,
          id: 'gh-upd',
          updated: false,
          backupId: 'bk-3',
          errors: ['客户端包加载失败: syntax error'],
          code: 'client_bundle_failed',
        },
        400,
      );
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const listGets = () => calls.filter((c) => c.method === 'GET' && c.url === '/api/kernel-plugins').length;
  const updateCheckGets = () =>
    calls.filter((c) => c.method === 'GET' && c.url.startsWith('/api/kernel-plugins/updates')).length;

  let tree: any;
  try {
    await act(async () => {
      tree = create(h(KernelPluginsSection, { bots: [] }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const updateBtn = () =>
      tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-update'] === 'gh-upd');
    const updateBadge = () =>
      tree.root.findAll((n: any) => n.props?.['data-kernel-plugin-update-badge'] === 'gh-upd')[0];
    assert.ok(updateBtn(), 'update button must render');
    assert.equal(listGets(), 1);
    assert.equal(updateCheckGets(), 1);

    // 1. 400 + { ok:false, error, errors[], code }（无 backupId）→ 展示 errors[]、刷新一次列表、不重查更新
    await act(async () => {
      updateBtn()!.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(postCount, 1);
    assert.equal(listGets(), 2, 'failed update must still refresh the plugin list');
    assert.equal(updateCheckGets(), 1, 'failure refresh must skip the update check');
    let text = textOf(tree.toJSON());
    assert.ok(text.includes('入口文件校验失败: 缺少 apply 导出'), `must show backend error text: ${text}`);
    assert.ok(text.includes('gh-upd@1.0.0'), 'plugin must keep the old version when the live dir was not swapped');
    assert.equal(text.includes('旧版本已备份'), false, 'no rollback hint without backupId');
    assert.equal(text.includes('已更新到'), false, 'no success notice on failure');

    // 2. 200 + ok:false + backupId（live 已换新码）→ 刷新列表反映新版本 + 可回滚提示 + 旧更新提示失效（#1253）
    mode = 'okFalseBackup';
    await act(async () => {
      updateBtn()!.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(postCount, 2);
    assert.equal(listGets(), 3, '200 ok:false failure must also refresh the plugin list');
    assert.equal(updateCheckGets(), 1, 'failure refresh must not trigger a fresh update check');
    text = textOf(tree.toJSON());
    assert.ok(text.includes('插件包缺少 plugin.json'), `must show backend errors[] on 200 ok:false: ${text}`);
    assert.ok(text.includes('旧版本已备份，可用「回滚」恢复旧版本'), `must show rollback hint with backupId: ${text}`);
    assert.ok(text.includes('gh-upd@2.0.0'), 'card must reflect the plugin already swapped on the server');
    assert.ok(!updateBtn(), 'update button must disappear once refreshed version changed to 2.0.0');
    assert.ok(!updateBadge(), 'update badge must disappear once refreshed version changed to 2.0.0');
    assert.equal(text.includes('已更新到'), false, 'failure is not a success notice');

    // 3. 400 + backupId（抛错，body 带 backupId）→ 重新挂载回到 1.0.0，验证错误文案 + 回滚提示 + 旧更新提示失效
    await act(async () => {
      tree?.unmount();
    });
    serverVersion = '1.0.0';
    mode = 'http400Backup';
    await act(async () => {
      tree = create(h(KernelPluginsSection, { bots: [] }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.ok(updateBtn(), 'fresh mount at 1.0.0 must show update button');
    await act(async () => {
      updateBtn()!.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(postCount, 3);
    assert.equal(listGets(), 5, 'thrown 400 failure with backupId must also refresh the plugin list');
    text = textOf(tree.toJSON());
    assert.ok(text.includes('客户端包加载失败: syntax error'), `must show thrown backend errors[]: ${text}`);
    assert.ok(
      text.includes('旧版本已备份，可用「回滚」恢复旧版本'),
      `must show rollback hint for thrown error with backupId: ${text}`,
    );
    assert.ok(text.includes('gh-upd@2.0.0'), 'card must reflect the plugin already swapped on the server');
    assert.ok(!updateBtn(), 'update button must disappear after thrown failure that swapped to 2.0.0');
    assert.ok(!updateBadge(), 'update badge must disappear after thrown failure that swapped to 2.0.0');
  } finally {
    await act(async () => {
      tree?.unmount();
    });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});

test('KernelPluginsSection drops stale in-flight update checks after failed update swaps version (#1253)', async (t) => {
  const prevLocale = getActiveLocale();
  setLocalePreference('zh-Hans');
  t.after(() => setLocalePreference(prevLocale));

  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  const sourceUrl = 'https://github.com/acme/gh-upd';
  let serverVersion = '1.0.0';
  let updatesGets = 0;
  let resolveInflightUpdates: ((res: Response) => void) | null = null;
  let resolveUpdatePost: ((res: Response) => void) | null = null;

  const pluginList = () => [makePlugin('gh-upd', { sourceUrl, version: serverVersion })];

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url === '/api/kernel-plugins') {
      return jsonResponse({ plugins: pluginList(), services: [], safeMode: false });
    }
    if (method === 'GET' && url.startsWith('/api/kernel-plugins/updates')) {
      updatesGets += 1;
      if (updatesGets === 1) {
        return jsonResponse({ updates: [updateCheck('gh-upd', { sourceUrl, latestVersion: '2.0.0', hasUpdate: true })] });
      }
      if (updatesGets === 2) {
        return new Promise<Response>((resolve) => {
          resolveInflightUpdates = resolve;
        });
      }
      return jsonResponse({ updates: [] });
    }
    if (method === 'POST' && url === '/api/kernel-plugins/reload') {
      return jsonResponse({ ok: true, plugins: pluginList(), services: [], safeMode: false });
    }
    if (method === 'POST' && url === '/api/kernel-plugins/gh-upd/update-from-github') {
      return new Promise<Response>((resolve) => {
        resolveUpdatePost = resolve;
      });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => {
      tree = create(h(KernelPluginsSection, { bots: [] }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const updateBtn = () =>
      tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-update'] === 'gh-upd');
    const updateBadge = () =>
      tree.root.findAll((n: any) => n.props?.['data-kernel-plugin-update-badge'] === 'gh-upd')[0];
    const rescanBtn = () =>
      tree.root.findAllByType('button').find((b: any) => b.props['aria-label'] === '重新扫描内核插件');

    assert.ok(updateBtn(), 'initial update button must render');
    assert.ok(updateBadge(), 'initial update badge must render');

    // Start one-click update (POST stays pending).
    await act(async () => {
      updateBtn()!.props.onClick();
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.ok(resolveUpdatePost, 'update POST must be in flight');

    // While update is in flight, trigger rescan → starts a second, still-pending update check.
    await act(async () => {
      rescanBtn()!.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(updatesGets, 2, 'rescan must start a second update check');
    assert.ok(resolveInflightUpdates, 'second update check must be in flight');

    // Update fails after swapping live files to 2.0.0 (400 + backupId).
    serverVersion = '2.0.0';
    await act(async () => {
      resolveUpdatePost!(
        jsonResponse(
          {
            ok: false,
            id: 'gh-upd',
            updated: false,
            backupId: 'bk-inflight',
            error: '客户端包加载失败: syntax error',
            errors: ['客户端包加载失败: syntax error'],
            code: 'client_bundle_failed',
          },
          400,
        ),
      );
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.equal(updatesGets, 2, 'failure refresh must not start a new update check');
    let text = textOf(tree.toJSON());
    assert.ok(text.includes('gh-upd@2.0.0'), `card must show refreshed 2.0.0: ${text}`);
    assert.ok(text.includes('客户端包加载失败: syntax error'), `failure error kept: ${text}`);
    assert.ok(text.includes('旧版本已备份，可用「回滚」恢复旧版本'), `rollback hint kept: ${text}`);
    assert.equal(updateBtn(), undefined, 'update button gone after version change');
    assert.equal(updateBadge(), undefined, 'update badge gone after version change');

    // Late response of the pre-existing in-flight check (computed against old 1.0.0) must not resurrect it.
    await act(async () => {
      resolveInflightUpdates!(
        jsonResponse({
          updates: [updateCheck('gh-upd', { sourceUrl, currentVersion: '1.0.0', latestVersion: '2.0.0', hasUpdate: true })],
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    text = textOf(tree.toJSON());
    assert.equal(updateBtn(), undefined, 'late stale check must not restore update button');
    assert.equal(updateBadge(), undefined, 'late stale check must not restore update badge');
    assert.ok(text.includes('客户端包加载失败: syntax error'), 'failure error still shown after late check');
    assert.ok(text.includes('旧版本已备份，可用「回滚」恢复旧版本'), 'rollback hint still shown after late check');

    // Control: version_not_newer rejection without live version change shows mismatch text, never shows
    // rollback hint, and keeps the still-valid 2.0.0 update entry.
    await act(async () => {
      tree.unmount();
    });
    serverVersion = '1.0.0';
    updatesGets = 0;
    resolveUpdatePost = null;
    await act(async () => {
      tree = create(h(KernelPluginsSection, { bots: [] }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.ok(updateBtn(), 'fresh mount at 1.0.0 shows update button');
    await act(async () => {
      updateBtn()!.props.onClick();
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.ok(resolveUpdatePost, 'second update POST in flight');
    await act(async () => {
      resolveUpdatePost!(
        jsonResponse(
          {
            ok: false,
            id: 'gh-upd',
            updated: false,
            code: 'version_not_newer',
            error: '仓库标签版本（v2.0.0）与实际插件版本不一致，不执行降级（当前 1.0.0，包内 1.2.0）',
            errors: ['仓库标签版本（v2.0.0）与实际插件版本不一致，不执行降级（当前 1.0.0，包内 1.2.0）'],
          },
          400,
        ),
      );
      await new Promise((r) => setTimeout(r, 30));
    });
    text = textOf(tree.toJSON());
    assert.ok(text.includes('gh-upd@1.0.0'), `live version unchanged: ${text}`);
    assert.ok(text.includes('仓库标签版本（v2.0.0）与实际插件版本不一致'), `version_not_newer message shown: ${text}`);
    assert.equal(text.includes('旧版本已备份'), false, 'no rollback hint without backupId');
    assert.equal(updatesGets, 1, 'version_not_newer failure must skip update re-check');
    assert.ok(updateBtn(), 'update entry stays when version did not change');
  } finally {
    await act(async () => {
      tree?.unmount();
    });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});

test('KernelPluginsSection update-check failure stays silent and does not block the plugin list', async (t) => {
  const prevLocale = getActiveLocale();
  setLocalePreference('zh-Hans');
  t.after(() => setLocalePreference(prevLocale));

  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url === '/api/kernel-plugins') {
      return jsonResponse({
        plugins: [makePlugin('gh-upd', { sourceUrl: 'https://github.com/acme/gh-upd', version: '1.0.0' })],
        services: [],
        safeMode: false,
      });
    }
    if (method === 'GET' && url.startsWith('/api/kernel-plugins/updates')) {
      return jsonResponse({ ok: false, error: '检查更新失败' }, 500);
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => {
      tree = create(h(KernelPluginsSection, { bots: [] }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const text = textOf(tree.toJSON());
    assert.ok(text.includes('gh-upd@1.0.0'), 'plugin list must still render when update check fails');
    assert.equal(text.includes('检查更新失败'), false, 'update check failure must stay silent (no error banner)');
    assert.equal(
      tree.root.findAllByType('button').some((b: any) => b.props['data-kernel-plugin-update'] !== undefined),
      false,
      'no update button when the check failed',
    );
  } finally {
    await act(async () => {
      tree?.unmount();
    });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});
