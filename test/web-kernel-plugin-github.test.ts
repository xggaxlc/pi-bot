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
const { KernelPluginUploadButton } = await importWeb<{ KernelPluginUploadButton: any }>(
  'features/settings/extensions/KernelPluginPackageActions.tsx',
);
const { setLocalePreference } = await importWeb<typeof import('../web/src/lib/i18n')>('lib/i18n');

function textOf(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.children) return textOf(node.children);
  return '';
}

function previewFixture(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    draftSaved: true,
    draftHash: 'hash-1',
    id: 'gh-demo',
    files: ['index.ts', 'plugin.json'],
    manifest: {
      id: 'gh-demo',
      name: 'GitHub Demo',
      version: '1.0.0',
      description: 'Demo from GitHub',
      entry: 'index.ts',
    },
    errors: [],
    warnings: [],
    alreadyInstalled: false,
    hasDependencies: false,
    ...overrides,
  };
}

test('kernelPluginPackage: fetching phase counts as busy and formatPackageSource shortens commit', () => {
  assert.equal(logic.isPackageBusy('fetching'), true);
  assert.deepEqual(
    logic.formatPackageSource({
      repo: 'acme/demo',
      ref: 'feat/v2',
      commit: '1234567890abcdef1234567890abcdef12345678',
      subdir: 'plugins/gh-demo',
    }),
    {
      repo: 'acme/demo',
      ref: 'feat/v2',
      shortCommit: '1234567',
      subdir: 'plugins/gh-demo',
    },
  );
  assert.equal(logic.formatPackageSource(undefined), null);
});

test('Import modal submits GitHub URL, previews source, installs, shows errors, and clears source on zip switch or draft_changed', async () => {
  setLocalePreference('zh-Hans');
  const prevFetch = globalThis.fetch;
  let mode: 'ok' | 'error' | 'draft_changed' = 'ok';
  const calls: Array<{ url: string; method: string; body?: string }> = [];

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, method, ...(body ? { body } : {}) });

    if (url === '/api/kernel-plugins/import-github' && method === 'POST') {
      if (mode === 'error') {
        return new Response(
          JSON.stringify({ ok: false, code: 'github_repo_not_found', error: '仓库不存在或非公开' }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify(
          previewFixture({
            source: {
              repo: 'acme/demo',
              ref: 'feat/v2',
              commit: 'abcdef1234567890abcdef1234567890abcdef12',
              subdir: 'plugins/gh-demo',
            },
          }),
        ),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/import' && method === 'POST') {
      return new Response(JSON.stringify(previewFixture({ id: 'zip-demo', draftHash: 'hash-zip' })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/kernel-plugins/creator/apply' && method === 'POST') {
      if (mode === 'draft_changed') {
        return new Response(
          JSON.stringify({ ok: false, id: 'gh-demo', code: 'draft_changed', errors: ['草稿已变更'] }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, id: 'gh-demo', plugin: { id: 'gh-demo', hasNodeModules: true } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === '/api/kernel-plugins/drafts/gh-demo' && method === 'GET') {
      return new Response(
        JSON.stringify(previewFixture({ draftHash: 'hash-2' })),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  let tree: any;
  try {
    await act(async () => {
      tree = create(h(KernelPluginUploadButton, { safeMode: false, onInstalled: () => {} }));
    });
    const openBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-open'] !== undefined);
    await act(async () => { openBtn.props.onClick(); });

    const submitGitHub = async (urlValue: string) => {
      const ghInput = tree.root.findAllByType('input').find((i: any) => i.props['data-kernel-plugin-github-input'] !== undefined);
      const ghForm = tree.root.findAllByType('form').find((f: any) => f.props['data-kernel-plugin-github-form'] !== undefined);
      assert.ok(ghInput && ghForm);
      await act(async () => { ghInput.props.onChange({ target: { value: urlValue } }); });
      await act(async () => { await ghForm.props.onSubmit({ preventDefault() {} }); });
    };

    // 1. Error display
    mode = 'error';
    await submitGitHub('https://github.com/missing/repo');
    assert.ok(textOf(tree.toJSON()).includes('仓库不存在或非公开'));
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-kernel-plugin-upload-source'] !== undefined).length, 0);

    // 2. GitHub fetch → preview shows repo, ref, short commit, subdir
    mode = 'ok';
    await submitGitHub('https://github.com/acme/demo/tree/feat/v2/plugins/gh-demo');
    const sourceNode = tree.root.findAll((n: any) => n.props?.['data-kernel-plugin-upload-source'] !== undefined)[0];
    assert.ok(sourceNode, 'source info should render for GitHub import');
    const sourceText = textOf(sourceNode.toJSON ? sourceNode.toJSON() : sourceNode);
    assert.match(sourceText, /acme\/demo/);
    assert.match(sourceText, /feat\/v2/);
    assert.match(sourceText, /abcdef1/);
    assert.match(sourceText, /plugins\/gh-demo/);

    // 3. Switching to zip clears GitHub source info
    const fileInput = tree.root.findAllByType('input').find((i: any) => i.props['data-kernel-plugin-upload-input'] !== undefined);
    const file = new File([new Uint8Array([80, 75, 3, 4])], 'demo.zip', { type: 'application/zip' });
    await act(async () => {
      await fileInput.props.onChange({ target: { files: [file], value: 'demo.zip' } });
    });
    assert.equal(
      tree.root.findAll((n: any) => n.props?.['data-kernel-plugin-upload-source'] !== undefined).length,
      0,
      'stale GitHub source must clear after switching to zip',
    );

    // 4. draft_changed refresh clears stale GitHub source info
    await submitGitHub('https://github.com/acme/demo/tree/feat/v2/plugins/gh-demo');
    assert.equal(tree.root.findAll((n: any) => n.props?.['data-kernel-plugin-upload-source'] !== undefined).length, 1);
    mode = 'draft_changed';
    const applyBtn = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-apply'] !== undefined);
    await act(async () => { await applyBtn.props.onClick(); });
    assert.equal(
      tree.root.findAll((n: any) => n.props?.['data-kernel-plugin-upload-source'] !== undefined).length,
      0,
      'stale GitHub source must clear after draft_changed preview refresh',
    );

    // 5. Full submit → apply succeeds
    mode = 'ok';
    const applyBtn2 = tree.root.findAllByType('button').find((b: any) => b.props['data-kernel-plugin-upload-apply'] !== undefined);
    await act(async () => { await applyBtn2.props.onClick(); });
    assert.ok(textOf(tree.toJSON()).includes('已安装并启用'));
    assert.ok(calls.some((c) => c.url === '/api/kernel-plugins/import-github' && c.method === 'POST'));
  } finally {
    await act(async () => { tree?.unmount(); });
    globalThis.fetch = prevFetch;
  }
});
