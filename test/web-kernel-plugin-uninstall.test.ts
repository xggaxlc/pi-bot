import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import module, { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { h, importWeb, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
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

const { KernelPluginsSection } = await importWeb<any>(
  'features/settings/extensions/KernelPluginsSection.tsx',
);
const { kernelClientPluginLoader } = await importWeb<any>('plugins/clientLoader');
const { setLocalePreference, getActiveLocale } = await importWeb<typeof import('../web/src/lib/i18n')>('lib/i18n');

function nodeText(n: any): string {
  if (n === null || n === undefined || typeof n === 'boolean') return '';
  if (typeof n === 'string') return n;
  if (typeof n === 'number') return String(n);
  if (Array.isArray(n)) return n.map(nodeText).join('');
  if (n?.children) return nodeText(n.children);
  if (n?.props?.children) return nodeText(n.props.children);
  return '';
}

function makePlugin(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: id === 'demo-custom' ? 'Demo Custom Plugin' : id,
    version: '1.2.3',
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

async function mount(plugins: any[]) {
  const prevLocale = getActiveLocale();
  setLocalePreference('zh-Hans');
  let serverPlugins = structuredClone(plugins);
  const calls: Array<{ method: string; url: string }> = [];
  let deleteShouldFail = false;
  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ method, url });
    if (method === 'GET' && url === '/api/kernel-plugins') {
      return new Response(JSON.stringify({ plugins: serverPlugins, services: [], safeMode: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (method === 'DELETE' && url.startsWith('/api/kernel-plugins/')) {
      const id = decodeURIComponent(url.slice('/api/kernel-plugins/'.length));
      if (deleteShouldFail) {
        return new Response(JSON.stringify({ ok: false, error: 'simulated uninstall failure' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      serverPlugins = serverPlugins.filter((p) => p.id !== id);
      return new Response(JSON.stringify({ ok: true, id, uninstalled: true, plugins: serverPlugins, services: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  let tree: any;
  await act(async () => {
    tree = create(h(KernelPluginsSection, { bots: [] }));
  });

  const cleanup = async () => {
    await act(async () => { tree?.unmount(); });
    await new Promise((r) => setTimeout(r, 200));
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
    setLocalePreference(prevLocale);
  };

  const cardOf = (id: string) =>
    tree.root.findAll((n: any) => typeof n.type === 'string' && n.props?.['data-kernel-plugin-card'] === id)[0];

  const trashOf = (id: string) =>
    tree.root.findAll((n: any) => typeof n.type === 'string' && n.props?.['data-kernel-plugin-uninstall'] === id)[0];

  const isExpanded = (id: string) => cardOf(id)?.props?.['data-kernel-plugin-expanded'] === 'true';

  const clickNode = async (node: any) => {
    assert.ok(node, 'node to click must exist');
    await act(async () => {
      if (node.props.onClick) node.props.onClick({ stopPropagation() {} });
      await new Promise((r) => setTimeout(r, 20));
    });
  };

  const openDialogButtons = () => {
    const dialogs = tree.root.findAll((n: any) => typeof n.type === 'string' && typeof n.props?.className === 'string' && n.props.className.includes('fixed left-1/2 top-1/2') && n.findAll((c: any) => c.props?.['data-kernel-plugin-uninstall-dialog']).length > 0);
    if (!dialogs.length) return { dialog: undefined as any, confirm: undefined as any, cancel: undefined as any };
    const dialog = dialogs[0];
    const footerBtns = dialog.findAllByType('button').filter((b: any) => {
      const txt = nodeText(b.props.children).trim();
      return txt === '取消' || txt === '卸载';
    });
    return {
      dialog,
      cancel: footerBtns.find((b: any) => nodeText(b.props.children).trim() === '取消'),
      confirm: footerBtns.find((b: any) => nodeText(b.props.children).trim() === '卸载'),
    };
  };

  return {
    get tree() { return tree; },
    calls,
    cardOf,
    trashOf,
    isExpanded,
    clickNode,
    openDialogButtons,
    setDeleteShouldFail(v: boolean) { deleteShouldFail = v; },
    cleanup,
  };
}

test('kernel plugin uninstall entry: visible when collapsed only for non-builtin, opens ConfirmDialog without expanding, cancel/delete semantics', async (t) => {
  const h = await mount([
    makePlugin('app-skins', { builtin: true, name: '主题与外观中心' }),
    makePlugin('demo-custom', { builtin: false }),
    makePlugin('demo-no-builtin-flag'),
  ]);
  t.after(() => h.cleanup());

  // 1. Collapsed visibility: non-builtin shows trash, builtin does not (collapsed and expanded)
  assert.ok(h.trashOf('demo-custom'), 'non-builtin card shows uninstall button in collapsed state');
  assert.ok(h.trashOf('demo-no-builtin-flag'), 'non-builtin (undefined builtin) shows uninstall button');
  assert.equal(h.trashOf('app-skins'), undefined, 'builtin card must NOT show uninstall button');
  assert.equal(h.isExpanded('demo-custom'), false, 'demo-custom starts collapsed');
  assert.equal(h.isExpanded('app-skins'), false, 'app-skins starts collapsed');

  // Also verify builtin expanded still has no uninstall button anywhere
  const builtinHeader = h.cardOf('app-skins').findAllByType('button').find((b: any) =>
    typeof b.props.className === 'string' && b.props.className.includes('text-left min-w-0 flex-1'),
  );
  await h.clickNode(builtinHeader);
  assert.equal(h.isExpanded('app-skins'), true, 'builtin card expanded');
  assert.equal(h.trashOf('app-skins'), undefined, 'builtin still has no uninstall button after expand');
  assert.equal(
    h.cardOf('app-skins').findAll((n: any) => typeof n.type === 'string' && n.props?.type === 'button' && nodeText(n.props.children).trim() === '卸载').length,
    0,
    'builtin expanded card has no uninstall text button',
  );

  // 2. Click trash with stopPropagation spy: must call stopPropagation, NOT toggle card, open ConfirmDialog, NO DELETE
  let stopped = 0;
  const customTrash = h.trashOf('demo-custom');
  await act(async () => {
    customTrash.props.onClick({ stopPropagation: () => { stopped += 1; } });
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.equal(stopped, 1, 'header trash click must call e.stopPropagation()');
  assert.equal(h.isExpanded('demo-custom'), false, 'clicking trash must NOT expand the card');
  assert.equal(h.isExpanded('app-skins'), true, 'unrelated expanded state unchanged');

  let { dialog, confirm, cancel } = h.openDialogButtons();
  assert.ok(dialog, 'ConfirmDialog renders DialogShell content');
  assert.ok(confirm && cancel, 'dialog renders cancel and uninstall buttons');
  const dialogText = nodeText(dialog);
  assert.ok(dialogText.includes('卸载'), 'dialog title says uninstall');
  assert.ok(dialogText.includes('Demo Custom Plugin'), 'dialog body includes plugin name');
  assert.ok(dialogText.includes('1.2.3'), 'dialog body includes plugin version');
  assert.ok(dialogText.includes('7 天'), 'dialog body states 7-day backup retention');
  assert.ok(dialogText.includes('plugin-data'), 'dialog body states plugin-data is preserved');
  assert.ok(!dialogText.includes('可恢复'), 'dialog body must not promise UI recovery');
  assert.equal(h.calls.filter((c) => c.method === 'DELETE').length, 0, 'no DELETE before confirmation');

  // 3. Cancel does NOT send DELETE and closes dialog
  await h.clickNode(cancel);
  assert.equal(h.calls.filter((c) => c.method === 'DELETE').length, 0, 'cancel sends no DELETE');
  assert.equal(h.openDialogButtons().dialog, undefined, 'dialog closes after cancel');

  // 4. Reopen via footer button too -> failure keeps error banner & does not remove plugin
  await h.clickNode(h.cardOf('demo-custom').findAllByType('button')[0]);
  assert.equal(h.isExpanded('demo-custom'), true, 'demo-custom now expanded');
  h.setDeleteShouldFail(true);
  await h.clickNode(h.cardOf('demo-custom').findAll((n: any) => n.props?.['data-kernel-plugin-footer-uninstall'])[0]);
  ({ dialog, confirm } = h.openDialogButtons());
  assert.ok(dialog && confirm, 'footer uninstall opens same dialog');
  await h.clickNode(confirm);
  assert.equal(h.calls.filter((c) => c.method === 'DELETE').length, 1, 'confirm sends DELETE');
  assert.ok(h.cardOf('demo-custom'), 'plugin card remains on failed uninstall');
  assert.ok(nodeText(h.tree.toJSON()).includes('simulated uninstall failure'), 'error surfaced via section alert');

  // 5. Retry confirm -> succeeds, removes card from list
  h.setDeleteShouldFail(false);
  ({ confirm } = h.openDialogButtons());
  await h.clickNode(confirm);
  assert.equal(h.calls.filter((c) => c.method === 'DELETE').length, 2, 'retry sends second DELETE');
  assert.equal(h.cardOf('demo-custom'), undefined, 'uninstalled plugin removed from list');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(h.openDialogButtons().dialog, undefined, 'dialog closed after successful uninstall');
});
