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
  g.document = {
    createElement: () => {
      createdAnchor = { click() {}, remove() {}, style: {} };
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
    assert.ok(
      textOf(tree.toJSON()).includes('plugin load failed: missing dep xyz'),
      `expected full apply error text in modal, got: ${textOf(tree.toJSON())}`,
    );
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
  }
});
