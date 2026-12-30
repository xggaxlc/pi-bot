import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { h, importWeb } from './helpers/web.js';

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

const { KernelPluginsSection } = await importWeb<{ KernelPluginsSection: any }>(
  'features/settings/extensions/KernelPluginsSection.tsx',
);
const { kernelClientPluginLoader } = await importWeb<{ kernelClientPluginLoader: { sync: () => Promise<void> } }>(
  'plugins/clientLoader',
);
const { setLocalePreference } = await importWeb<typeof import('../web/src/lib/i18n')>('lib/i18n');

function textOf(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return textOf(node.children);
  return '';
}

function makePluginView(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    version: '1.0.0',
    description: `${id} desc`,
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

function previewFixture(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    draftSaved: true,
    draftHash: 'hash-v1',
    id: 'demo-pkg',
    files: ['index.ts', 'plugin.json'],
    manifest: {
      id: 'demo-pkg',
      name: 'Demo Pkg',
      version: '2.0.0',
      description: 'A demo plugin',
      entry: 'index.ts',
    },
    errors: [],
    warnings: [],
    alreadyInstalled: true,
    installedVersion: '1.0.0',
    hasDependencies: false,
    ...overrides,
  };
}

async function uploadAndClickApply(tree: any) {
  let openBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-open'] !== undefined);
  assert.ok(openBtn);
  await act(async () => { openBtn.props.onClick(); });
  const fileInput = tree.root.findByProps({ 'data-kernel-plugin-upload-input': '' });
  await act(async () => {
    await fileInput.props.onChange({
      target: { files: [new File([new Uint8Array([1, 2, 3])], 'demo.zip', { type: 'application/zip' })], value: 'demo.zip' },
    });
  });
  const applyBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-apply'] !== undefined);
  assert.ok(applyBtn);
  await act(async () => { await applyBtn.props.onClick(); });
}

test('#1076 upload modal sends draftHash, handles 409 draft_changed by refreshing preview without auto-installing, and handles 404 refresh', async () => {
  setLocalePreference('zh-Hans');
  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  const applyBodies: Array<Record<string, unknown>> = [];
  let draftRefreshStatus = 200;
  let applyAttempt = 0;

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/kernel-plugins' && method === 'GET') {
      return new Response(JSON.stringify({ plugins: [makePluginView('demo-pkg')], services: [], safeMode: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/import' && method === 'POST') {
      return new Response(JSON.stringify(previewFixture({ draftHash: 'hash-v1', manifest: { id: 'demo-pkg', name: 'Demo', version: '1.0.0', description: 'v1', entry: 'index.ts' } })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/creator/apply' && method === 'POST') {
      applyAttempt += 1;
      const parsed = JSON.parse(init.body) as Record<string, unknown>;
      applyBodies.push(parsed);
      if (applyAttempt === 1) {
        return new Response(JSON.stringify({ ok: false, id: 'demo-pkg', code: 'draft_changed', errors: ['draft changed'] }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (applyAttempt === 2) {
        return new Response(
          JSON.stringify({ ok: true, id: 'demo-pkg', reloaded: true, plugin: makePluginView('demo-pkg', { version: '2.0.0' }) }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: false, id: 'demo-pkg', code: 'draft_changed', errors: ['draft gone'] }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/drafts/demo-pkg' && method === 'GET') {
      if (draftRefreshStatus === 404) {
        return new Response(JSON.stringify({ ok: false, code: 'not_found', error: 'gone' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify(previewFixture({ draftHash: 'hash-v2', manifest: { id: 'demo-pkg', name: 'Demo', version: '2.0.0', description: 'v2', entry: 'index.ts' } })),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => { tree = create(h(KernelPluginsSection, { bots: [] })); });
    await uploadAndClickApply(tree);

    assert.equal(applyBodies[0]?.draftHash, 'hash-v1');
    assert.equal(applyBodies.length, 1, 'must NOT silently auto-install refreshed draft');
    let text = textOf(tree.toJSON());
    assert.ok(text.includes('已自动刷新为最新预览'), text);
    assert.ok(text.includes('demo-pkg@2.0.0'), text);

    const applyBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-apply'] !== undefined);
    await act(async () => { await applyBtn.props.onClick(); });
    assert.equal(applyBodies[1]?.draftHash, 'hash-v2');

    // Close modal and trigger 404 draft refresh path.
    const doneBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '完成');
    await act(async () => { doneBtn.props.onClick(); });
    draftRefreshStatus = 404;
    await uploadAndClickApply(tree);
    text = textOf(tree.toJSON());
    assert.ok(text.includes('请重新导入确认后再安装'), text);
    assert.equal(tree.root.findAllByType('button').some((b: any) => b.props['data-kernel-plugin-upload-apply'] !== undefined && !b.props.disabled), false);
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});

test('#1077 expanded card refreshes backups automatically after overwrite install so Rollback targets newest backup', async () => {
  setLocalePreference('zh-Hans');
  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  let backups: Array<{ id: string; stamp: string; version: string }> = [];
  let pluginVersion = '1.0.0';
  const rollbackStamps: string[] = [];
  let backupFetchCount = 0;

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/kernel-plugins' && method === 'GET') {
      return new Response(
        JSON.stringify({ plugins: [makePluginView('demo-pkg', { version: pluginVersion })], services: [], safeMode: false }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/demo-pkg/backups' && method === 'GET') {
      backupFetchCount += 1;
      return new Response(JSON.stringify({ id: 'demo-pkg', backups }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/import' && method === 'POST') {
      return new Response(
        JSON.stringify(previewFixture({ draftHash: `h-${pluginVersion}`, manifest: { id: 'demo-pkg', name: 'Demo', version: '3.0.0', description: 'new', entry: 'index.ts' } })),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/creator/apply' && method === 'POST') {
      if (backups.length === 0) {
        backups = [{ id: 'demo-pkg', stamp: '2026-12-26-v1', version: '1.0.0' }];
        pluginVersion = '2.0.0';
      } else {
        backups = [
          { id: 'demo-pkg', stamp: '2026-12-26-v2', version: '2.0.0' },
          { id: 'demo-pkg', stamp: '2026-12-26-v1', version: '1.0.0' },
        ];
        pluginVersion = '3.0.0';
      }
      return new Response(
        JSON.stringify({ ok: true, id: 'demo-pkg', reloaded: true, backupId: backups[0]!.stamp, plugin: makePluginView('demo-pkg', { version: pluginVersion }) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/demo-pkg/rollback' && method === 'POST') {
      rollbackStamps.push((JSON.parse(init.body) as { stamp: string }).stamp);
      return new Response(
        JSON.stringify({ ok: true, id: 'demo-pkg', restoredFrom: rollbackStamps[rollbackStamps.length - 1], plugins: [makePluginView('demo-pkg', { version: '2.0.0' })], services: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => { tree = create(h(KernelPluginsSection, { bots: [] })); });
    // Expand demo-pkg while backups list is empty.
    const expandBtn = tree.root.findAllByType('button').find((b: any) => textOf(b).includes('demo-pkg@1.0.0'));
    assert.ok(expandBtn);
    await act(async () => { expandBtn.props.onClick(); });
    assert.equal(backupFetchCount, 1);
    assert.equal(tree.root.findAllByType('button').some((b: any) => textOf(b) === '回滚'), false);

    // First overwrite install creates backup v1 -> rollback button must appear immediately without toggling.
    await uploadAndClickApply(tree);
    assert.equal(backupFetchCount, 2);
    const done1 = tree.root.findAllByType('button').find((b: any) => textOf(b) === '完成');
    await act(async () => { done1.props.onClick(); });
    let rollbackBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '回滚');
    assert.ok(rollbackBtn, 'rollback button must appear after first backup is created');
    assert.equal(rollbackBtn.props.title, '2026-12-26-v1');

    // Second overwrite install (v2 -> v3) creates backup v2 -> rollback must target v2.
    await uploadAndClickApply(tree);
    assert.equal(backupFetchCount, 3);
    const done2 = tree.root.findAllByType('button').find((b: any) => textOf(b) === '完成');
    await act(async () => { done2.props.onClick(); });
    rollbackBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '回滚');
    assert.equal(rollbackBtn.props.title, '2026-12-26-v2');
    await act(async () => { await rollbackBtn.props.onClick(); });
    assert.deepEqual(rollbackStamps, ['2026-12-26-v2']);
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});

test('#1080 UI avoids false missing-deps prompt on apply-export errors and shows honest safeMode notice on installDeps', async () => {
  setLocalePreference('zh-Hans');
  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  let safeMode = false;
  let applyMode: 'export_err' | 'need_deps' = 'export_err';

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/kernel-plugins' && method === 'GET') {
      return new Response(JSON.stringify({ plugins: [makePluginView('demo-pkg', { hasPackageJson: true, hasDependencies: false })], services: [], safeMode }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/import' && method === 'POST') {
      return new Response(
        JSON.stringify(previewFixture({ hasDependencies: applyMode === 'need_deps' })),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/creator/apply' && method === 'POST') {
      if (applyMode === 'export_err') {
        return new Response(
          JSON.stringify({
            ok: false,
            id: 'demo-pkg',
            reloaded: true,
            errors: ['Plugin entry must export an apply(ctx, config) function'],
            plugin: makePluginView('demo-pkg', { status: 'error', hasPackageJson: true, hasDependencies: false }),
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, id: 'demo-pkg', reloaded: false, safeMode: true, plugin: makePluginView('demo-pkg', { status: 'active', hasPackageJson: true, hasDependencies: true, hasNodeModules: false }) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/demo-pkg/install-deps' && method === 'POST') {
      return new Response(
        JSON.stringify({ ok: true, id: 'demo-pkg', reloaded: false, safeMode: true, plugin: makePluginView('demo-pkg', { hasPackageJson: true, hasDependencies: true, hasNodeModules: true }) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => { tree = create(h(KernelPluginsSection, { bots: [] })); });
    await uploadAndClickApply(tree);
    let text = textOf(tree.toJSON());
    assert.ok(text.includes('Plugin entry must export an apply(ctx, config) function'), text);
    assert.ok(!text.includes('因缺少依赖未能加载'), `must not blame missing deps: ${text}`);
    assert.equal(tree.root.findAllByType('button').some((b: any) => b.props['data-kernel-plugin-upload-install-deps'] !== undefined), false);

    // Safe mode apply + installDeps must report safe mode, never hot-reload complete.
    const cancelBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '取消');
    await act(async () => { cancelBtn.props.onClick(); });
    safeMode = true;
    applyMode = 'need_deps';
    await uploadAndClickApply(tree);
    text = textOf(tree.toJSON());
    assert.ok(text.includes('当前处于安全模式，插件尚未加载'), text);
    assert.ok(!text.includes('已安装并启用'), text);

    const installBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-install-deps'] !== undefined);
    assert.ok(installBtn);
    await act(async () => { await installBtn.props.onClick(); });
    text = textOf(tree.toJSON());
    assert.ok(text.includes('依赖安装完成；当前处于安全模式，插件尚未加载'), text);
    assert.ok(!text.includes('完成热重载'), text);
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});

test('#1080 UI avoids false missing-deps prompt when dayjs is declared but apply fails on local file or missing export', async () => {
  setLocalePreference('zh-Hans');
  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  let applyError = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module './missing-local-file'";
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/kernel-plugins' && method === 'GET') {
      return new Response(
        JSON.stringify({ plugins: [makePluginView('demo-pkg', { hasPackageJson: true, hasDependencies: true })], services: [], safeMode: false }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/import' && method === 'POST') {
      return new Response(
        JSON.stringify(previewFixture({ hasDependencies: true, dependencies: { dayjs: '^1.11.0' } })),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/creator/apply' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: false,
          id: 'demo-pkg',
          reloaded: true,
          errors: [applyError],
          plugin: makePluginView('demo-pkg', { status: 'error', hasPackageJson: true, hasDependencies: true, error: applyError }),
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => { tree = create(h(KernelPluginsSection, { bots: [] })); });

    for (const errMsg of [
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find module './missing-local-file'",
      'No matching export in "client.tsx" for import "missing"',
      "Cannot find module 'http://example.com/x'",
      "Cannot find module 'bun:sqlite'",
      "Cannot find module 'fs'",
    ]) {
      applyError = errMsg;
      await uploadAndClickApply(tree);
      const text = textOf(tree.toJSON());
      assert.ok(text.includes(errMsg), text);
      assert.ok(!text.includes('因缺少依赖未能加载'), `must not blame missing deps for ${errMsg}: ${text}`);
      assert.equal(tree.root.findAllByType('button').some((b: any) => b.props['data-kernel-plugin-upload-install-deps'] !== undefined), false);
      const cancelBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '取消');
      await act(async () => { cancelBtn.props.onClick(); });
    }

    applyError = "Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath './plugin/foo' is not defined by \"exports\"";
    await uploadAndClickApply(tree);
    const text = textOf(tree.toJSON());
    assert.ok(text.includes('因缺少依赖未能加载'), text);
    assert.equal(tree.root.findAllByType('button').some((b: any) => b.props['data-kernel-plugin-upload-install-deps'] !== undefined), true);
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});

test('#1093 upload modal sends draftHash on test and refreshes preview on 409/200 draft_changed (including 404 cleanup)', async () => {
  setLocalePreference('zh-Hans');
  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  const testBodies: Array<Record<string, unknown>> = [];
  let testMode: 'conflict409' | 'conflict200' | 'ok' = 'conflict409';
  let draftRefreshStatus = 200;

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/kernel-plugins' && method === 'GET') {
      return new Response(JSON.stringify({ plugins: [], services: [], safeMode: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/import' && method === 'POST') {
      return new Response(
        JSON.stringify(previewFixture({ draftHash: 'hash-v1', manifest: { id: 'demo-pkg', name: 'Demo', version: '1.0.0', description: 'v1', entry: 'index.ts' } })),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/creator/test' && method === 'POST') {
      testBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      if (testMode === 'conflict409') {
        testMode = 'ok';
        return new Response(
          JSON.stringify({ ok: false, id: 'demo-pkg', code: 'draft_changed', errors: ['draft changed'], warnings: [] }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        );
      }
      if (testMode === 'conflict200') {
        return new Response(
          JSON.stringify({ ok: false, id: 'demo-pkg', code: 'draft_changed', errors: ['draft changed'], warnings: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, id: 'demo-pkg', errors: [], warnings: [], dryRunStatus: 'mounted' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/drafts/demo-pkg' && method === 'GET') {
      if (draftRefreshStatus === 404) {
        return new Response(JSON.stringify({ ok: false, code: 'not_found', error: 'gone' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify(previewFixture({ draftHash: 'hash-v2', manifest: { id: 'demo-pkg', name: 'Demo', version: '2.0.0', description: 'v2', entry: 'index.ts' } })),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => { tree = create(h(KernelPluginsSection, { bots: [] })); });
    const openBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-open'] !== undefined);
    await act(async () => { openBtn.props.onClick(); });
    const uploadZip = async () => {
      const fileInput = tree.root.findByProps({ 'data-kernel-plugin-upload-input': '' });
      await act(async () => {
        await fileInput.props.onChange({
          target: { files: [new File([new Uint8Array([1, 2, 3])], 'demo.zip', { type: 'application/zip' })], value: 'demo.zip' },
        });
      });
    };
    const clickTest = async () => {
      const testBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-test'] !== undefined);
      assert.ok(testBtn);
      await act(async () => { await testBtn.props.onClick(); });
    };

    await uploadZip();
    await clickTest();
    assert.equal(testBodies[0]?.draftHash, 'hash-v1');
    let text = textOf(tree.toJSON());
    assert.ok(text.includes('已自动刷新为最新预览'), text);
    assert.ok(text.includes('demo-pkg@2.0.0'), text);
    assert.ok(!text.includes('试挂载未通过'), `draft_changed must not show as test failure: ${text}`);

    await clickTest();
    assert.equal(testBodies[1]?.draftHash, 'hash-v2');
    text = textOf(tree.toJSON());
    assert.ok(text.includes('mounted'), text);

    // Resolved HTTP 200 draft_changed + 404 refresh must leave modal in idle (not preview).
    testMode = 'conflict200';
    draftRefreshStatus = 404;
    await clickTest();
    text = textOf(tree.toJSON());
    assert.ok(text.includes('请重新导入确认后再安装'), text);
    assert.equal(
      tree.root.findAllByType('button').some((b: any) => b.props['data-kernel-plugin-upload-test'] !== undefined),
      false,
      'after 404 draft refresh modal must stay idle with preview cleared',
    );
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});

test('#1094 createKeyedLatestGuard discards late success/failure responses and isolates keys', async () => {
  const { createKeyedLatestGuard } = await importWeb<any>(
    'features/settings/extensions/kernelPluginDrafts',
  );
  const guard = createKeyedLatestGuard();
  const a1 = guard.begin('alpha');
  const b1 = guard.begin('beta');
  const a2 = guard.begin('alpha');
  assert.equal(guard.isLatest('alpha', a1), false);
  assert.equal(guard.isLatest('alpha', a2), true);
  assert.equal(guard.isLatest('beta', b1), true);

  guard.invalidate('alpha');
  assert.equal(guard.isLatest('alpha', a2), false);
  assert.equal(guard.isLatest('beta', b1), true);
});

test('#1094 late backup response (success or failure) never overwrites newer rollback target after overwrite install', async () => {
  setLocalePreference('zh-Hans');
  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  const deferred = () => {
    let resolve!: (res: Response) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<Response>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  let pluginVersion = '2.0.0';
  let backupReqIndex = 0;
  let staleExpandReq = deferred();
  let freshPostInstallReq = deferred();

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/kernel-plugins' && method === 'GET') {
      return new Response(
        JSON.stringify({ plugins: [makePluginView('demo-pkg', { version: pluginVersion })], services: [], safeMode: false }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/demo-pkg/backups' && method === 'GET') {
      backupReqIndex += 1;
      if (backupReqIndex === 1) return staleExpandReq.promise;
      if (backupReqIndex === 2) return freshPostInstallReq.promise;
      if (backupReqIndex === 3) return staleExpandReq.promise;
      return freshPostInstallReq.promise;
    }
    if (url === '/api/kernel-plugins/import' && method === 'POST') {
      return new Response(
        JSON.stringify(previewFixture({ draftHash: 'h-v3', manifest: { id: 'demo-pkg', name: 'Demo', version: '3.0.0', description: 'v3', entry: 'index.ts' } })),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/creator/apply' && method === 'POST') {
      pluginVersion = '3.0.0';
      return new Response(
        JSON.stringify({ ok: true, id: 'demo-pkg', reloaded: true, backupId: '2026-12-27-v2', plugin: makePluginView('demo-pkg', { version: '3.0.0' }) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => { tree = create(h(KernelPluginsSection, { bots: [] })); });
    const expandBtn = tree.root.findAllByType('button').find((b: any) => textOf(b).includes('demo-pkg@2.0.0'));
    await act(async () => { expandBtn.props.onClick(); });
    assert.equal(backupReqIndex, 1);

    // Start overwrite install while #1 backup fetch is still pending.
    const openBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-open'] !== undefined);
    await act(async () => { openBtn.props.onClick(); });
    const fileInput = tree.root.findByProps({ 'data-kernel-plugin-upload-input': '' });
    await act(async () => {
      await fileInput.props.onChange({
        target: { files: [new File([new Uint8Array([1, 2, 3])], 'demo.zip', { type: 'application/zip' })], value: 'demo.zip' },
      });
    });
    const applyBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-apply'] !== undefined);
    let applyPromise!: Promise<void>;
    await act(async () => {
      applyPromise = applyBtn.props.onClick();
      await Promise.resolve();
    });
    assert.equal(backupReqIndex, 2);

    // Fresh backup list [v2, v1] resolves first.
    await act(async () => {
      freshPostInstallReq.resolve(
        new Response(JSON.stringify({ id: 'demo-pkg', backups: [{ id: 'demo-pkg', stamp: '2026-12-27-v2', version: '2.0.0' }, { id: 'demo-pkg', stamp: '2026-12-26-v1', version: '1.0.0' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await applyPromise;
    });
    const doneBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '完成');
    await act(async () => { doneBtn.props.onClick(); });

    let rollbackBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '回滚');
    assert.ok(rollbackBtn);
    assert.equal(rollbackBtn.props.title, '2026-12-27-v2');
    assert.equal(rollbackBtn.props.disabled, false);

    // Now the stale first response [v1] arrives late -> MUST be ignored.
    await act(async () => {
      staleExpandReq.resolve(
        new Response(JSON.stringify({ id: 'demo-pkg', backups: [{ id: 'demo-pkg', stamp: '2026-12-26-v1', version: '1.0.0' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    rollbackBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '回滚');
    assert.ok(rollbackBtn, 'rollback button must remain visible');
    assert.equal(rollbackBtn.props.title, '2026-12-27-v2', 'stale success response must not overwrite rollback target');

    // Now collapse & re-expand with stale request rejecting late while rollback button is disabled during refresh.
    staleExpandReq = deferred();
    freshPostInstallReq = deferred();
    const collapseBtn = tree.root.findAllByType('button').find((b: any) => textOf(b).includes('demo-pkg@3.0.0'));
    await act(async () => { collapseBtn.props.onClick(); });
    await act(async () => { collapseBtn.props.onClick(); }); // req #3 (will reject late)
    assert.equal(backupReqIndex, 3);
    rollbackBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '回滚');
    assert.equal(rollbackBtn.props.disabled, true, 'rollback button must be disabled while backup list is refreshing');
    assert.equal(rollbackBtn.props.title, undefined, 'stale stamp tooltip must be hidden while refreshing');

    await act(async () => { collapseBtn.props.onClick(); });
    await act(async () => { collapseBtn.props.onClick(); }); // req #4 (resolves fresh [v2, v1])
    assert.equal(backupReqIndex, 4);
    await act(async () => {
      freshPostInstallReq.resolve(
        new Response(JSON.stringify({ id: 'demo-pkg', backups: [{ id: 'demo-pkg', stamp: '2026-12-27-v2', version: '2.0.0' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    await act(async () => {
      staleExpandReq.reject(new Error('late network error'));
      await new Promise((r) => setTimeout(r, 10));
    });
    rollbackBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '回滚');
    assert.ok(rollbackBtn, 'late failed request must not clear newer backups');
    assert.equal(rollbackBtn.props.title, '2026-12-27-v2');
    assert.equal(rollbackBtn.props.disabled, false);
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});

test('#1103 overwrite install with failing list refresh disables stale rollback target until retry succeeds', async () => {
  setLocalePreference('zh-Hans');
  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  let pluginVersion = '2.0.0';
  let failListRefresh = false;
  let backupList = [{ id: 'demo-pkg', stamp: '2026-12-26-v1', version: '1.0.0' }];
  const rollbackStamps: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/kernel-plugins' && method === 'GET') {
      if (failListRefresh) {
        return new Response(JSON.stringify({ error: 'list refresh failed' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ plugins: [makePluginView('demo-pkg', { version: pluginVersion })], services: [], safeMode: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/demo-pkg/backups' && method === 'GET') {
      return new Response(JSON.stringify({ id: 'demo-pkg', backups: backupList }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/import' && method === 'POST') {
      return new Response(JSON.stringify(previewFixture({
        alreadyInstalled: true,
        installedVersion: '2.0.0',
        manifest: { id: 'demo-pkg', name: 'Demo', version: '3.0.0', description: 'v3', entry: 'index.ts' },
      })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/creator/apply' && method === 'POST') {
      pluginVersion = '3.0.0';
      backupList = [
        { id: 'demo-pkg', stamp: '2026-12-27-v2', version: '2.0.0' },
        { id: 'demo-pkg', stamp: '2026-12-26-v1', version: '1.0.0' },
      ];
      failListRefresh = true;
      return new Response(JSON.stringify({ ok: true, id: 'demo-pkg', reloaded: true, backupId: '2026-12-27-v2' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/demo-pkg/rollback' && method === 'POST') {
      rollbackStamps.push((JSON.parse(init?.body as string) as { stamp: string }).stamp);
      return new Response(JSON.stringify({ ok: true, id: 'demo-pkg', restoredFrom: rollbackStamps[rollbackStamps.length - 1], plugins: [makePluginView('demo-pkg', { version: '2.0.0' })], services: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => { tree = create(h(KernelPluginsSection, { bots: [] })); });
    const expandBtn = tree.root.findAllByType('button').find((b: any) => textOf(b).includes('demo-pkg@2.0.0'));
    await act(async () => { await expandBtn.props.onClick(); });

    let rollbackBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '回滚');
    assert.equal(rollbackBtn.props.disabled, false);
    assert.equal(rollbackBtn.props.title, '2026-12-26-v1');

    // Overwrite install v3 succeeds, next GET /api/kernel-plugins fails.
    const openBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-open'] !== undefined);
    await act(async () => { openBtn.props.onClick(); });
    const fileInput = tree.root.findByProps({ 'data-kernel-plugin-upload-input': '' });
    await act(async () => {
      await fileInput.props.onChange({
        target: { files: [new File([new Uint8Array([1, 2, 3])], 'demo.zip', { type: 'application/zip' })], value: 'demo.zip' },
      });
    });
    const applyBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-apply'] !== undefined);
    await act(async () => { await applyBtn.props.onClick(); });
    const doneBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '完成');
    await act(async () => { doneBtn.props.onClick(); });

    assert.ok(textOf(tree.toJSON()).includes('list refresh failed'));
    rollbackBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '回滚');
    assert.ok(rollbackBtn, 'rollback button stays visible in disabled state');
    assert.equal(rollbackBtn.props.disabled, true, 'stale rollback target must stay disabled after list refresh failure');
    assert.equal(rollbackBtn.props.title, '备份列表刷新失败，请刷新重试后再回滚');
    await act(async () => { await rollbackBtn.props.onClick(); });
    assert.deepEqual(rollbackStamps, [], 'guarded onClick must never submit stale v1 backup stamp');

    const bannerRetryBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugins-retry'] !== undefined);
    const cardRetryBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-retry-backups'] === 'demo-pkg');
    assert.ok(bannerRetryBtn, 'error banner must expose retry button');
    assert.ok(cardRetryBtn, 'stale card must expose retry button');

    // Retry succeeds -> list updates to v3 and rollback targets v2.
    failListRefresh = false;
    await act(async () => { await bannerRetryBtn.props.onClick(); });
    assert.ok(textOf(tree.toJSON()).includes('demo-pkg@3.0.0'));
    assert.ok(!textOf(tree.toJSON()).includes('list refresh failed'));
    rollbackBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '回滚');
    assert.equal(rollbackBtn.props.disabled, false);
    assert.equal(rollbackBtn.props.title, '2026-12-27-v2');
    await act(async () => { await rollbackBtn.props.onClick(); });
    assert.deepEqual(rollbackStamps, ['2026-12-27-v2']);
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});

test('#1103 backup fetch failure after overwrite install disables stale rollback until card retry succeeds', async () => {
  setLocalePreference('zh-Hans');
  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  let pluginVersion = '2.0.0';
  let failBackups = false;
  let backupList = [{ id: 'demo-pkg', stamp: '2026-12-26-v1', version: '1.0.0' }];
  const rollbackStamps: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/kernel-plugins' && method === 'GET') {
      return new Response(JSON.stringify({ plugins: [makePluginView('demo-pkg', { version: pluginVersion })], services: [], safeMode: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/demo-pkg/backups' && method === 'GET') {
      if (failBackups) {
        return new Response(JSON.stringify({ error: 'backup fetch failed' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: 'demo-pkg', backups: backupList }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/import' && method === 'POST') {
      return new Response(JSON.stringify(previewFixture({
        alreadyInstalled: true,
        installedVersion: '2.0.0',
        manifest: { id: 'demo-pkg', name: 'Demo', version: '3.0.0', description: 'v3', entry: 'index.ts' },
      })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/creator/apply' && method === 'POST') {
      pluginVersion = '3.0.0';
      backupList = [{ id: 'demo-pkg', stamp: '2026-12-27-v2', version: '2.0.0' }];
      failBackups = true;
      return new Response(JSON.stringify({ ok: true, id: 'demo-pkg', reloaded: true, backupId: '2026-12-27-v2' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/demo-pkg/rollback' && method === 'POST') {
      rollbackStamps.push((JSON.parse(init?.body as string) as { stamp: string }).stamp);
      return new Response(JSON.stringify({ ok: true, id: 'demo-pkg', restoredFrom: rollbackStamps[rollbackStamps.length - 1], plugins: [makePluginView('demo-pkg', { version: '2.0.0' })], services: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => { tree = create(h(KernelPluginsSection, { bots: [] })); });
    const expandBtn = tree.root.findAllByType('button').find((b: any) => textOf(b).includes('demo-pkg@2.0.0'));
    await act(async () => { await expandBtn.props.onClick(); });

    const openBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-open'] !== undefined);
    await act(async () => { openBtn.props.onClick(); });
    const fileInput = tree.root.findByProps({ 'data-kernel-plugin-upload-input': '' });
    await act(async () => {
      await fileInput.props.onChange({
        target: { files: [new File([new Uint8Array([1, 2, 3])], 'demo.zip', { type: 'application/zip' })], value: 'demo.zip' },
      });
    });
    const applyBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-apply'] !== undefined);
    await act(async () => { await applyBtn.props.onClick(); });
    const doneBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '完成');
    await act(async () => { doneBtn.props.onClick(); });

    let rollbackBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '回滚');
    assert.equal(rollbackBtn.props.disabled, true);
    assert.equal(rollbackBtn.props.title, '备份列表刷新失败，请刷新重试后再回滚');
    await act(async () => { await rollbackBtn.props.onClick(); });
    assert.deepEqual(rollbackStamps, []);

    failBackups = false;
    const cardRetryBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-retry-backups'] === 'demo-pkg');
    assert.ok(cardRetryBtn);
    await act(async () => { await cardRetryBtn.props.onClick(); });

    rollbackBtn = tree.root.findAllByType('button').find((b: any) => textOf(b) === '回滚');
    assert.equal(rollbackBtn.props.disabled, false);
    assert.equal(rollbackBtn.props.title, '2026-12-27-v2');
    await act(async () => { await rollbackBtn.props.onClick(); });
    assert.deepEqual(rollbackStamps, ['2026-12-27-v2']);
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});
