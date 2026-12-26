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

const logic = await importWeb<typeof import('../web/src/features/settings/extensions/kernelPluginPackage')>(
  'features/settings/extensions/kernelPluginPackage',
);
const { KernelPluginsSection } = await importWeb<{ KernelPluginsSection: any }>(
  'features/settings/extensions/KernelPluginsSection.tsx',
);
const { kernelClientPluginLoader } = await importWeb<{ kernelClientPluginLoader: { sync: () => Promise<void> } }>(
  'plugins/clientLoader',
);

function previewFixture(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    draftSaved: true,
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
    alreadyInstalled: false,
    hasDependencies: false,
    ...overrides,
  };
}

test('kernelPluginPackage pure logic: canApply gates on static ok + preview phase, dry-run also respects safeMode', () => {
  const okPreview = previewFixture() as never;
  const badPreview = previewFixture({ ok: false, errors: ['Syntax error in index.ts'] }) as never;

  assert.equal(logic.canApplyPackage(okPreview, 'preview'), true);
  assert.equal(logic.canApplyPackage(badPreview, 'preview'), false, 'static validation failure must hard-block install');
  assert.equal(logic.canApplyPackage(null, 'preview'), false);
  assert.equal(logic.canApplyPackage(okPreview, 'applying'), false);
  assert.equal(logic.canApplyPackage(okPreview, 'uploading'), false);

  assert.equal(logic.canDryRunPackage(okPreview, 'preview', false), true);
  assert.equal(logic.canDryRunPackage(okPreview, 'preview', true), false, 'dry-run must be blocked in safe mode');
  assert.equal(logic.canDryRunPackage(badPreview, 'preview', false), false);

  assert.equal(logic.isPackageBusy('uploading'), true);
  assert.equal(logic.isPackageBusy('preview'), false);
  assert.equal(logic.isPackageBusy('installing_deps'), true);
});

test('kernelPluginPackage pure logic: error formatting prefers full errors[] from 400 body, filename sanitize, deps summary', () => {
  const multi = logic.describePackageError(
    { message: 'HTTP 400', body: { ok: false, errors: ['err one', 'err two'], error: 'summary' } },
    'fallback',
  );
  assert.deepEqual(multi, ['err one', 'err two']);
  assert.deepEqual(logic.describePackageError(new Error('boom'), 'fallback'), ['boom']);
  assert.deepEqual(logic.describePackageError(null, '兜底错误'), ['兜底错误']);

  assert.equal(logic.sanitizeZipDownloadName('demo-1.0.0.zip', 'demo'), 'demo-1.0.0.zip');
  assert.equal(logic.sanitizeZipDownloadName('evil"\r\n.zip.exe', 'demo'), 'demo-plugin.zip');
  assert.equal(logic.sanitizeZipDownloadName('', 'demo'), 'demo-plugin.zip');

  assert.deepEqual(
    logic.dependencyEntries(previewFixture({ dependencies: { zod: '^3.0.0', axios: '^1.0.0' } }) as never),
    [['axios', '^1.0.0'], ['zod', '^3.0.0']],
  );
  assert.equal(logic.shouldOfferDepsInstall({ ok: true, id: 'demo-pkg', plugin: { hasNodeModules: false } } as never, previewFixture({ hasDependencies: true }) as never), true);
  assert.equal(logic.shouldOfferDepsInstall({ ok: true, id: 'demo-pkg', plugin: { hasNodeModules: true } } as never, previewFixture({ hasDependencies: true }) as never), false);
  assert.equal(
    logic.shouldOfferDepsInstall(
      { ok: false, id: 'demo-pkg', errors: ["Cannot find package 'left-pad'"], plugin: { status: 'error', hasNodeModules: false } } as never,
      previewFixture({ hasDependencies: true }) as never,
    ),
    true,
  );
  assert.equal(
    logic.shouldOfferDepsInstall(
      { ok: false, id: 'demo-pkg', errors: ['ERR_MODULE_NOT_FOUND'], plugin: { status: 'error', hasPackageJson: true, hasDependencies: true } } as never,
      previewFixture({ hasDependencies: false }) as never,
    ),
    true,
  );
  assert.equal(
    logic.shouldOfferDepsInstall(
      { ok: false, id: 'demo-pkg', errors: ['Plugin entry must export an apply(ctx, config) function'], plugin: { status: 'error', hasPackageJson: true, hasDependencies: false } } as never,
      previewFixture({ hasDependencies: false }) as never,
    ),
    false,
  );
  assert.equal(
    logic.shouldOfferDepsInstall(
      { ok: false, id: 'demo-pkg', errors: ['Plugin entry must export an apply(ctx, config) function'], plugin: { status: 'error', hasPackageJson: true, hasDependencies: true } } as never,
      previewFixture({ hasDependencies: true }) as never,
    ),
    false,
  );
  assert.equal(
    logic.shouldOfferDepsInstall(
      { ok: false, id: 'demo-pkg', errors: ['draft missing'] } as never,
      previewFixture({ hasDependencies: true }) as never,
    ),
    false,
  );
  // #1080 regression: plugins declaring dayjs must NOT be blamed on missing deps for local paths,
  // missing named exports, generic "Could not resolve" prose, or node:/file: URLs.
  const dayjsPreview = previewFixture({ hasDependencies: true, dependencies: { dayjs: '^1.11.0' } });
  for (const errMsg of [
    "Cannot find module './missing-local-file'",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/abs/path/missing-local-file.js' imported from /abs/path/index.js",
    "Cannot find module '../shared.js'",
    "Cannot find module 'node:nonexistent'",
    "Cannot find module 'file:///abs/path/local.js'",
    "Cannot find module 'http://example.com/x'",
    "Cannot find module 'https://example.com/x.js'",
    "Cannot find module 'bun:sqlite'",
    "Cannot find module 'deno:std'",
    "Cannot find module 'fs'",
    "Cannot find module 'fs/promises'",
    "Cannot find module 'path'",
    'Could not resolve "./missing-local-file"',
    'Could not resolve host api.example.com',
    'Failed to resolve import "./missing-local-file" from "client.tsx"',
    "Cannot find export 'foo' in './client.tsx'",
    'No matching export in "client.tsx" for import "missing"',
    "The requested module 'dayjs' does not provide an export named 'missing'",
  ]) {
    assert.equal(
      logic.shouldOfferDepsInstall(
        { ok: false, id: 'demo-pkg', errors: [errMsg], plugin: { status: 'error', hasPackageJson: true, hasDependencies: true } } as never,
        dayjsPreview as never,
      ),
      false,
      `must not offer deps install for: ${errMsg}`,
    );
  }
  for (const errMsg of [
    "Cannot find package 'dayjs'",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'dayjs' imported from /abs/path/index.js",
    "Cannot find module 'dayjs/plugin/utc'",
    'Could not resolve "dayjs"',
    "Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath './plugin/foo' is not defined by \"exports\" in /app/node_modules/dayjs/package.json",
    'Package subpath "./plugin/foo" is not defined by "exports"',
  ]) {
    assert.equal(
      logic.shouldOfferDepsInstall(
        { ok: false, id: 'demo-pkg', errors: [errMsg], plugin: { status: 'error', hasPackageJson: true, hasDependencies: true } } as never,
        dayjsPreview as never,
      ),
      true,
      `must offer deps install for: ${errMsg}`,
    );
  }

  assert.equal(logic.isApplyLiveLoadFailure({ ok: false, plugin: { status: 'error' } }), true);
  assert.equal(logic.isApplyLiveLoadFailure({ body: { ok: false, plugin: { status: 'error' } } }), true);
  assert.equal(logic.isApplyLiveLoadFailure({ ok: false, errors: ['static error'] }), false);
  assert.equal(logic.isApplyLiveLoadFailure({ ok: true, plugin: { status: 'active' } }), false);
  assert.equal(logic.isApplyLiveLoadFailure(new Error('network error')), false);

  assert.equal(logic.hasApplyBackup({ backupId: '2026-12-26-01' }), true);
  assert.equal(logic.hasApplyBackup({ body: { backupId: 'b1' } }), true);
  assert.equal(logic.hasApplyBackup({ body: { backupId: '' } }), false);
  assert.equal(logic.hasApplyBackup({ body: { ok: false, plugin: { status: 'error' } } }), false);

  const longOutput = `${'x'.repeat(700)}npm ERR! 404 Not Found`;
  const formattedDepsErr = logic.describeInstallDepsError(
    { message: 'HTTP 400', body: { ok: false, error: 'npm install failed with exit code 1', output: longOutput } },
    'fallback',
  );
  assert.equal(formattedDepsErr[0], 'npm install failed with exit code 1');
  assert.ok(formattedDepsErr[1]?.startsWith('…'), 'long output should be tail-truncated');
  assert.ok(formattedDepsErr[1]?.includes('npm ERR! 404 Not Found'));

  const plainDepsErr = logic.describeInstallDepsError(
    { ok: false, error: 'deps boom', output: 'tail line' },
    'fallback',
  );
  assert.deepEqual(plainDepsErr, ['deps boom', 'tail line']);

  const failTest = logic.testResultSummary({ ok: false, id: 'demo-pkg', errors: ['boom mount'], warnings: [] });
  assert.equal(failTest.ok, false);
  assert.match(failTest.detail, /boom mount/);
});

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

test('KernelPluginsSection renders upload button, hides export for builtin, and runs upload → preview → apply flow', async () => {
  const { setLocalePreference } = await importWeb<typeof import('../web/src/lib/i18n')>('lib/i18n');
  setLocalePreference('zh-Hans');

  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  const calls: Array<{ url: string; method: string; contentType?: string; bodyText?: string }> = [];

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const ct = init?.headers?.['Content-Type'] ?? init?.headers?.['content-type'];
    const bodyText = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, method, ...(ct ? { contentType: ct } : {}), ...(bodyText ? { bodyText } : {}) });

    if (url === '/api/kernel-plugins' && method === 'GET') {
      return new Response(
        JSON.stringify({
          plugins: [makePluginView('builtin-x', { builtin: true }), makePluginView('demo-pkg', { builtin: false })],
          services: [],
          safeMode: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/import' && method === 'POST') {
      assert.ok(init.body instanceof FormData, 'upload must send FormData');
      assert.equal(ct, undefined, 'must NOT manually set Content-Type header on multipart fetch');
      return new Response(JSON.stringify(previewFixture({ warnings: ['missing-svc warning'] })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/creator/apply' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          id: 'demo-pkg',
          backupId: '2026-12-26-01',
          plugin: makePluginView('demo-pkg', { version: '2.0.0' }),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/demo-pkg/export' && method === 'GET') {
      return new Response(new Blob([Buffer.from('PK\x05\x06zipbytes')]), {
        status: 200,
        headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="demo-pkg-1.0.0.zip"' },
      });
    }
    if (url.includes('/backups')) {
      return new Response(JSON.stringify({ backups: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, plugins: [], services: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  // Stub anchor download via minimal document stub so saveBlobAsFile works in node.
  const g = globalThis as unknown as Record<string, unknown>;
  const prevDoc = g.document;
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  let createdAnchor: any = null;
  let clickCount = 0;
  let removeCount = 0;
  g.document = {
    createElement: () => {
      createdAnchor = {
        click() { clickCount += 1; },
        remove() { removeCount += 1; },
        style: {},
      };
      return createdAnchor;
    },
    body: { appendChild() {} },
  };
  URL.createObjectURL = () => 'blob:fake-url';
  URL.revokeObjectURL = () => {};

  let tree: any;
  try {
    await act(async () => {
      tree = create(h(KernelPluginsSection, { bots: [] }));
    });

    // Expand demo-pkg and builtin-x to verify export visibility.
    const demoCard = tree.root.findAll((n: any) => n.props?.['data-kernel-plugin-card'] === 'demo-pkg')[0];
    const builtinCard = tree.root.findAll((n: any) => n.props?.['data-kernel-plugin-card'] === 'builtin-x')[0];
    assert.ok(demoCard && builtinCard);
    const clickCardHeader = async (card: any) => {
      const headerBtn = card.findAllByType('button')[0];
      await act(async () => { await headerBtn.props.onClick(); });
    };
    await clickCardHeader(demoCard);
    await clickCardHeader(builtinCard);

    const demoExportBtn = demoCard.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-export'] === 'demo-pkg');
    const builtinExportBtn = builtinCard.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-export']);
    assert.ok(demoExportBtn, 'non-builtin plugin must render export button');
    assert.equal(builtinExportBtn, undefined, 'builtin plugin must NOT render export button');

    await act(async () => { await demoExportBtn.props.onClick(); });
    const exportCall = calls.find((c) => c.url === '/api/kernel-plugins/demo-pkg/export');
    assert.ok(exportCall, 'export endpoint must be fetched');
    assert.equal(createdAnchor?.download, 'demo-pkg-1.0.0.zip', 'export anchor download filename must match header');
    assert.equal(createdAnchor?.href, 'blob:fake-url', 'export anchor href must point to object URL');
    assert.equal(clickCount, 1, 'export anchor click must be triggered once');
    assert.equal(removeCount, 1, 'export anchor must be removed after click');

    // Open upload modal.
    const uploadOpen = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-open'] !== undefined);
    assert.ok(uploadOpen, 'upload button must exist in section header');
    await act(async () => { uploadOpen.props.onClick(); });

    const fileInput = tree.root.findAllByType('input').find((i: any) => i.props['data-kernel-plugin-upload-input'] !== undefined);
    assert.ok(fileInput, 'file input must render inside modal');
    const file = new File([new Uint8Array([80, 75, 3, 4])], 'demo.zip', { type: 'application/zip' });
    await act(async () => {
      await fileInput.props.onChange({ target: { files: [file], value: file.name } });
    });

    const importCall = calls.find((c) => c.url === '/api/kernel-plugins/import');
    assert.ok(importCall, 'import API called');
    assert.ok(textOf(tree.toJSON()).includes('Demo Pkg'), 'preview card shows plugin name');

    const applyBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-apply'] !== undefined);
    assert.ok(applyBtn, 'apply button rendered');
    assert.equal(applyBtn.props.disabled, false, 'apply enabled when preview.ok is true');

    await act(async () => { await applyBtn.props.onClick(); });
    const applyCall = calls.find((c) => c.url === '/api/kernel-plugins/creator/apply');
    assert.ok(applyCall, 'apply endpoint called');
    assert.deepEqual(JSON.parse(applyCall.bodyText ?? '{}'), { id: 'demo-pkg', enable: true, discardDraft: true });
    assert.ok(textOf(tree.toJSON()).includes('已安装并启用'), 'success notice shown');
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
    g.document = prevDoc;
    URL.createObjectURL = prevCreate;
    URL.revokeObjectURL = prevRevoke;
  }
});

test('Upload modal hard-disables install when import returns ok:false static errors and surfaces HTTP 400 apply errors', async () => {
  const { setLocalePreference } = await importWeb<typeof import('../web/src/lib/i18n')>('lib/i18n');
  setLocalePreference('zh-Hans');

  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  let syncCalls = 0;
  kernelClientPluginLoader.sync = async () => { syncCalls += 1; };
  let importShouldFailStatic = true;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/kernel-plugins' && method === 'GET') {
      return new Response(JSON.stringify({ plugins: [], services: [], safeMode: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/import') {
      if (importShouldFailStatic) {
        return new Response(
          JSON.stringify(previewFixture({ ok: false, errors: ['Syntax error in index.ts: bad token'] })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify(previewFixture()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/creator/apply') {
      // Route returns HTTP 400 with { ok: false, errors: [...] } (not `error`).
      return new Response(
        JSON.stringify({ ok: false, id: 'demo-pkg', errors: ['plugin load failed: missing dep xyz'] }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => { tree = create(h(KernelPluginsSection, { bots: [] })); });
    const uploadOpen = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-open'] !== undefined);
    await act(async () => { uploadOpen.props.onClick(); });
    const input = tree.root.findAllByType('input').find((i: any) => i.props['data-kernel-plugin-upload-input'] !== undefined);

    const pick = async () => {
      await act(async () => {
        await input.props.onChange({ target: { files: [new File(['x'], 'a.zip')], value: 'a.zip' } });
      });
    };
    await pick();
    let applyBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-apply'] !== undefined);
    assert.equal(applyBtn.props.disabled, true, 'static error preview must disable apply');
    assert.ok(textOf(tree.toJSON()).includes('Syntax error in index.ts: bad token'));

    // Re-select a valid zip -> apply enabled -> apply fails with HTTP 400 errors array shown verbatim.
    importShouldFailStatic = false;
    await pick();
    applyBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-apply'] !== undefined);
    assert.equal(applyBtn.props.disabled, false);
    await act(async () => { await applyBtn.props.onClick(); });
    const modalText = textOf(tree.toJSON());
    assert.ok(
      modalText.includes('plugin load failed: missing dep xyz'),
      `expected full apply error text in modal, got: ${modalText}`,
    );
    assert.ok(!modalText.includes('回滚'), `must not show rollback hint without backupId, got: ${modalText}`);
    assert.equal(syncCalls, 1, 'client plugin loader sync must run on apply failure');
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});

test('Upload modal handles live load failure due to missing deps without rollback hint, supports retry/install, restartRequired, and backupId hint', async () => {
  const { setLocalePreference } = await importWeb<typeof import('../web/src/lib/i18n')>('lib/i18n');
  setLocalePreference('zh-Hans');

  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  let syncCalls = 0;
  let listCalls = 0;
  let installDepsBodies: string[] = [];
  let applyResponse: { status: number; body: Record<string, unknown> } = {
    status: 400,
    body: {
      ok: false,
      id: 'demo-pkg',
      errors: ["Cannot find package 'left-pad' imported from index.ts"],
      plugin: makePluginView('demo-pkg', {
        status: 'error',
        error: "Cannot find package 'left-pad' imported from index.ts",
        hasPackageJson: true,
        hasNodeModules: false,
      }),
    },
  };
  let installDepsResponse: { status: number; body: Record<string, unknown> } = {
    status: 200,
    body: {
      ok: true,
      id: 'demo-pkg',
      plugin: makePluginView('demo-pkg', { status: 'active', hasPackageJson: true, hasNodeModules: true }),
    },
  };

  kernelClientPluginLoader.sync = async () => { syncCalls += 1; };
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/kernel-plugins' && method === 'GET') {
      listCalls += 1;
      return new Response(JSON.stringify({ plugins: [], services: [], safeMode: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/import' && method === 'POST') {
      return new Response(
        JSON.stringify(
          previewFixture({
            alreadyInstalled: false,
            hasDependencies: true,
            dependencies: { 'left-pad': '^1.3.0' },
          }),
        ),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/creator/apply' && method === 'POST') {
      return new Response(JSON.stringify(applyResponse.body), {
        status: applyResponse.status,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/demo-pkg/install-deps' && method === 'POST') {
      installDepsBodies.push(typeof init?.body === 'string' ? init.body : '');
      return new Response(JSON.stringify(installDepsResponse.body), {
        status: installDepsResponse.status,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const openAndApply = async (tree: any) => {
    const uploadOpen = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-open'] !== undefined);
    await act(async () => { uploadOpen.props.onClick(); });
    const input = tree.root.findAllByType('input').find((i: any) => i.props['data-kernel-plugin-upload-input'] !== undefined);
    await act(async () => {
      await input.props.onChange({ target: { files: [new File(['x'], 'dep.zip')], value: 'dep.zip' } });
    });
    const applyBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-apply'] !== undefined);
    assert.ok(applyBtn);
    await act(async () => { await applyBtn.props.onClick(); });
  };

  let tree: any;
  try {
    await act(async () => { tree = create(h(KernelPluginsSection, { bots: [] })); });

    // Case 1: first install (no backupId), live load error with deps -> offer install-deps, no rollback hint, sync called.
    const listBefore1 = listCalls;
    await openAndApply(tree);
    let text = textOf(tree.toJSON());
    assert.ok(text.includes("Cannot find package 'left-pad'"), `expected backend error, got: ${text}`);
    assert.ok(text.includes('文件已安装，但因缺少依赖未能加载'), `expected deps guidance, got: ${text}`);
    assert.ok(!text.includes('回滚'), `first install without backupId must NOT mention rollback, got: ${text}`);
    assert.equal(syncCalls, 1, 'sync must run when apply returns 400 with plugin.status=error');
    assert.equal(listCalls, listBefore1 + 1, 'parent list must refresh after apply failure');

    let installBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-install-deps'] !== undefined);
    assert.ok(installBtn, 'install-deps button must remain accessible on live load failure');
    assert.ok(textOf(installBtn.props.children).includes('安装依赖（禁用脚本）'));

    // Click install-deps when backend returns HTTP 400 with error + output -> display both, keep retry button, refresh parent & sync.
    installDepsResponse = {
      status: 400,
      body: {
        ok: false,
        id: 'demo-pkg',
        error: 'npm install failed with exit code 1',
        output: 'npm ERR! 404 Not Found - GET https://registry.npmjs.org/left-pad',
      },
    };
    const syncBeforeErr = syncCalls;
    const listBeforeErr = listCalls;
    await act(async () => { await installBtn.props.onClick(); });
    text = textOf(tree.toJSON());
    assert.deepEqual(JSON.parse(installDepsBodies[0] || 'null'), {}, 'install-deps must keep scripts disabled by default');
    assert.ok(text.includes('npm install failed with exit code 1'), `expected install-deps error, got: ${text}`);
    assert.ok(text.includes('npm ERR! 404 Not Found'), `expected output tail, got: ${text}`);
    assert.equal(syncCalls, syncBeforeErr + 1, 'sync must run after install-deps failure');
    assert.equal(listCalls, listBeforeErr + 1, 'parent list must refresh after install-deps failure');
    installBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-install-deps'] !== undefined);
    assert.ok(installBtn, 'retry install-deps button must remain visible after failure');

    // Retry install-deps succeeds -> refresh parent, sync, show normal hot-reload success.
    installDepsResponse = {
      status: 200,
      body: {
        ok: true,
        id: 'demo-pkg',
        plugin: makePluginView('demo-pkg', { status: 'active', hasPackageJson: true, hasNodeModules: true }),
      },
    };
    const syncBeforeOk = syncCalls;
    const listBeforeOk = listCalls;
    await act(async () => { await installBtn.props.onClick(); });
    text = textOf(tree.toJSON());
    assert.equal(syncCalls, syncBeforeOk + 1, 'sync must run after install-deps success');
    assert.equal(listCalls, listBeforeOk + 1, 'parent list must refresh after install-deps success');
    assert.ok(text.includes('依赖已安装并完成热重载'), `expected success notice, got: ${text}`);
    assert.ok(!text.includes('请重启服务'), `must not show restart warning when restartRequired is false, got: ${text}`);

    // Close modal, then Case 2: backupId present on 400 -> rollback hint shown; install-deps returns restartRequired: true.
    const doneBtn = tree.root.findAllByType('button').find((b: any) => textOf(b.props.children) === '完成');
    assert.ok(doneBtn);
    await act(async () => { doneBtn.props.onClick(); });

    applyResponse = {
      status: 400,
      body: {
        ok: false,
        id: 'demo-pkg',
        backupId: '2026-12-26-01',
        errors: ['Cannot find package after upgrade'],
        plugin: makePluginView('demo-pkg', { status: 'error', hasPackageJson: true, hasNodeModules: true }),
      },
    };
    const syncBeforeBackup = syncCalls;
    await openAndApply(tree);
    text = textOf(tree.toJSON());
    assert.ok(text.includes('可在下方主列表展开该插件并点击「回滚」恢复备份'), `expected rollback hint when backupId exists, got: ${text}`);
    assert.equal(syncCalls, syncBeforeBackup + 1, 'sync must run on overwrite apply failure');

    installDepsResponse = {
      status: 200,
      body: {
        ok: true,
        id: 'demo-pkg',
        restartRequired: true,
        warning: 'previously loaded packages may remain cached',
        plugin: makePluginView('demo-pkg', { status: 'active', hasPackageJson: true, hasNodeModules: true }),
      },
    };
    installBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-install-deps'] !== undefined);
    assert.ok(installBtn);
    await act(async () => { await installBtn.props.onClick(); });
    text = textOf(tree.toJSON());
    assert.ok(text.includes('请重启服务使其完全生效'), `expected restartRequired notice, got: ${text}`);
    assert.ok(!text.includes('依赖已安装并完成热重载'), `must not claim full hot-reload when restartRequired is true, got: ${text}`);
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
  }
});
