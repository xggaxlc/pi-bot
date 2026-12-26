import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { h, importWeb, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const dialogStubUrl = pathToFileURL(
  path.join(path.dirname(new URL(import.meta.url).pathname), 'helpers', 'renderer-dialog-stub.mjs'),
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

function makePlugin(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    version: '1.0.0',
    description: `${id} description`,
    entry: 'index.mjs',
    enabled: true,
    scope: { scope: 'global' },
    config: { label: `${id}-orig`, flag: true },
    botConfigs: {},
    status: 'active',
    inject: [],
    provides: [],
    missingServices: [],
    registeredTools: [],
    registeredRoutes: [],
    configSchema: [
      { key: 'label', label: `${id}-label`, type: 'string' },
      { key: 'flag', label: `${id}-flag`, type: 'boolean' },
    ],
    installedAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

interface Harness {
  tree: any;
  setServerPlugins: (plugins: any[]) => void;
  getServerPlugins: () => any[];
  calls: Array<{ method: string; url: string; body?: any }>;
  setPutHandler: (
    handler: ((id: string, body: any, url: string) => Promise<{ ok: boolean; body: any }>) | null,
  ) => void;
  expand: (id: string) => Promise<void>;
  clickButton: (cardId: string | null, text: string, title?: string) => Promise<void>;
  clickSaveConfig: (cardId: string) => Promise<void>;
  readConfigInput: (cardId: string, fieldLabel: string) => string;
  editConfig: (cardId: string, fieldLabel: string, value: string) => Promise<void>;
  toggleSwitch: (cardId: string, label: string) => Promise<void>;
  clickScope: (cardId: string, text: string) => Promise<void>;
  hasSwitch: (cardId: string, label: string) => boolean;
}

async function mountSection(initialPlugins: any[]): Promise<Harness> {
  let serverPlugins = structuredClone(initialPlugins);
  const calls: Harness['calls'] = [];
  let putHandler:
    | ((id: string, body: any, url: string) => Promise<{ ok: boolean; body: any }>)
    | null = null;
  const prevFetch = globalThis.fetch;
  const prevSync = kernelClientPluginLoader.sync;
  kernelClientPluginLoader.sync = async () => {};

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });

    if (method === 'PUT' && putHandler) {
      const id = decodeURIComponent(url.split('/').slice(-2)[0]);
      const result = await putHandler(id, body, url);
      return new Response(JSON.stringify(result.body), {
        status: result.ok ? 200 : 400,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (method === 'GET' && url.startsWith('/api/kernel-plugins') && !url.includes('/backups')) {
      return new Response(
        JSON.stringify({ plugins: serverPlugins, services: [], safeMode: false }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/backups')) {
      return new Response(
        JSON.stringify({ backups: [{ id: 'b1', stamp: '2026-12-25-1' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'PUT' && url.endsWith('/state')) {
      const id = decodeURIComponent(url.split('/')[4]);
      serverPlugins = serverPlugins.map((p) => (p.id === id ? { ...p, ...body } : p));
      const plugin = serverPlugins.find((p) => p.id === id);
      return new Response(JSON.stringify({ ok: true, plugin, plugins: serverPlugins, services: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({ ok: true, plugin: serverPlugins[0], plugins: serverPlugins, services: [] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  let tree: any;
  await act(async () => {
    tree = create(h(KernelPluginsSection, { bots: [] }));
  });

  const cardOf = (cardId: string) =>
    tree.root.findAll(
      (node: any) =>
        typeof node.type === 'string' && node.props['data-kernel-plugin-card'] === cardId,
    )[0];

  const cardButton = (cardId: string | null, text: string, title?: string) => {
    const scope = cardId ? cardOf(cardId) : tree.root;
    return scope
      .findAllByType('button')
      .find(
        (b: any) =>
          (!text ||
            b.findAll((n: any) => typeof n.children?.[0] === 'string' && n.children[0] === text).length > 0 ||
            (typeof b.children?.[0] === 'string' && b.children[0] === text)) &&
          (!title || b.props.title === title),
      );
  };

  const harness: Harness = {
    tree,
    setServerPlugins(next) {
      serverPlugins = structuredClone(next);
    },
    getServerPlugins: () => serverPlugins,
    calls,
    setPutHandler(fn) {
      putHandler = fn;
    },
    async expand(id) {
      const card = cardOf(id);
      const btn = card
        .findAllByType('button')
        .find((b: any) => b.props.className?.includes('text-left min-w-0 flex-1'));
      if (!btn) throw new Error(`expand button not found for ${id}`);
      await act(async () => {
        btn.props.onClick();
      });
    },
    async clickButton(cardId, text, title) {
      const btn = cardButton(cardId, text, title);
      if (!btn) throw new Error(`button "${text}" not found (card=${cardId})`);
      await act(async () => {
        await btn.props.onClick();
      });
    },
    async clickSaveConfig(cardId) {
      await this.clickButton(cardId, '保存配置');
    },
    readConfigInput(cardId, fieldLabel) {
      const card = cardOf(cardId);
      const label = card.findAllByType('label').find((l: any) => l.children?.[0] === fieldLabel);
      if (!label) throw new Error(`label "${fieldLabel}" not found`);
      return label.parent.findAllByType('input')[0].props.value;
    },
    async editConfig(cardId, fieldLabel, value) {
      const card = cardOf(cardId);
      const label = card.findAllByType('label').find((l: any) => l.children?.[0] === fieldLabel);
      if (!label) throw new Error(`label "${fieldLabel}" not found`);
      const wrapper = label.parent;
      const input = wrapper.findAllByType('input')[0];
      await act(async () => {
        input.props.onChange({ target: { value } });
      });
    },
    async toggleSwitch(cardId, label) {
      const card = cardOf(cardId);
      const sw = card.findAllByType('button').find((b: any) => b.props['aria-label'] === label);
      if (!sw) throw new Error(`switch "${label}" not found`);
      await act(async () => {
        sw.props.onClick({ defaultPrevented: false });
      });
    },
    hasSwitch(cardId, label) {
      return Boolean(
        cardOf(cardId)
          .findAllByType('button')
          .find((b: any) => b.props['aria-label'] === label),
      );
    },
    async clickScope(cardId, text) {
      const btn = cardButton(cardId, text);
      if (!btn) throw new Error(`scope button "${text}" not found`);
      await act(async () => {
        btn.props.onClick();
      });
    },
  };

  const originalUnmount = async () => {
    globalThis.fetch = prevFetch;
    kernelClientPluginLoader.sync = prevSync;
    if (tree) await act(async () => tree.unmount());
  };
  (harness as any).cleanup = originalUnmount;
  return harness;
}

test('kernel plugin drafts: saving scope keeps own config draft and other plugins drafts', async (t) => {
  const h = await mountSection([makePlugin('alpha'), makePlugin('beta')]);
  t.after(() => (h as any).cleanup());

  await h.expand('alpha');
  await h.expand('beta');

  await h.editConfig('alpha', 'alpha-label', 'alpha-edited');
  await h.editConfig('beta', 'beta-label', 'beta-edited');
  await h.clickScope('alpha', '指定智能体');
  await h.clickButton('alpha', '保存范围');

  assert.equal(h.calls.some((c) => c.method === 'PUT' && c.body?.scope), true);

  // Re-expand / inspect input values
  const inputValue = (cardId: string, fieldLabel: string) => {
    const card = h.tree.root.findAll(
      (n: any) => typeof n.type === 'string' && n.props['data-kernel-plugin-card'] === cardId,
    )[0];
    const label = card.findAllByType('label').find((l: any) => l.children?.[0] === fieldLabel);
    return label.parent.findAllByType('input')[0].props.value;
  };
  assert.equal(inputValue('alpha', 'alpha-label'), 'alpha-edited');
  assert.equal(inputValue('beta', 'beta-label'), 'beta-edited');
});

test('kernel plugin drafts: saving config keeps own scope draft and other plugin scope draft', async (t) => {
  const h = await mountSection([
    makePlugin('alpha', { scope: { scope: 'selected', bots: [] } }),
    makePlugin('beta', { scope: { scope: 'global' } }),
  ]);
  t.after(() => (h as any).cleanup());

  await h.expand('alpha');
  await h.expand('beta');
  await h.clickScope('alpha', '停用');
  await h.clickScope('beta', '停用');
  await h.clickSaveConfig('alpha');

  const selectedScopeButtons = (cardId: string) => {
    const c = h.tree.root.findAll(
      (n: any) => typeof n.type === 'string' && n.props['data-kernel-plugin-card'] === cardId,
    )[0];
    return c
      .findAllByType('button')
      .filter((b: any) => b.props.className?.includes('bg-[color-mix(in_srgb,var(--accent-brand)_10%,transparent)]'))
      .map((b: any) => b.children?.[0]);
  };
  assert.deepEqual(selectedScopeButtons('alpha'), ['停用']);
  assert.deepEqual(selectedScopeButtons('beta'), ['停用']);
});

test('kernel plugin drafts: pure merge helpers preserve dirty drafts and follow clean ones', async () => {
  const mod = await importWeb<any>(
    'features/settings/extensions/kernelPluginDrafts',
  ).catch(() => null);
  assert.ok(mod, 'kernelPluginDrafts module should exist');
  const { mergeDraftSection, isScopeDraftDirty, isConfigDraftDirty, applySavedSection } = mod;

  const initial = [makePlugin('alpha')];
  const cleanScope = mergeDraftSection(
    { drafts: {}, bases: {} },
    initial,
    (p: any) => p.scope,
    (v: any) => ({ ...v }),
    isScopeDraftDirty,
  );
  const dirtyScope = {
    drafts: { alpha: { scope: 'off' } },
    bases: cleanScope.bases,
  };
  const nextPlugins = [makePlugin('alpha', { scope: { scope: 'selected', bots: ['b1'] } })];
  const merged = mergeDraftSection(
    dirtyScope,
    nextPlugins,
    (p: any) => p.scope,
    (v: any) => ({ ...v }),
    isScopeDraftDirty,
  );
  assert.deepEqual(merged.drafts.alpha, { scope: 'off' });
  assert.deepEqual(merged.bases.alpha, { scope: 'selected', bots: ['b1'] });

  const cleanMerged = mergeDraftSection(
    cleanScope,
    nextPlugins,
    (p: any) => p.scope,
    (v: any) => ({ ...v }),
    isScopeDraftDirty,
  );
  assert.deepEqual(cleanMerged.drafts.alpha, { scope: 'selected', bots: ['b1'] });

  const saved = applySavedSection(
    dirtyScope,
    'alpha',
    { scope: 'off' },
    { scope: 'off' },
    (v: any) => ({ ...v }),
  );
  assert.deepEqual(saved.drafts.alpha, { scope: 'off' });
  assert.deepEqual(saved.bases.alpha, { scope: 'off' });
  assert.equal(isScopeDraftDirty(saved.drafts, saved.bases, 'alpha'), false);

  const editedInFlight = {
    drafts: { alpha: { scope: 'global' } },
    bases: dirtyScope.bases,
  };
  const afterInflight = applySavedSection(
    editedInFlight,
    'alpha',
    { scope: 'off' },
    { scope: 'off' },
    (v: any) => ({ ...v }),
  );
  assert.deepEqual(afterInflight.drafts.alpha, { scope: 'global' });
  assert.deepEqual(afterInflight.bases.alpha, { scope: 'off' });

  assert.equal(isConfigDraftDirty({ alpha: { a: 1 } }, { alpha: { a: 1 } }, 'alpha'), false);
  assert.equal(isConfigDraftDirty({ alpha: { a: 2 } }, { alpha: { a: 1 } }, 'alpha'), true);
});

test('kernel plugin drafts: in-flight edit is not overwritten by save response', async (t) => {
  const h = await mountSection([makePlugin('alpha')]);
  t.after(() => (h as any).cleanup());
  await h.expand('alpha');
  await h.editConfig('alpha', 'alpha-label', 'before-submit');

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.setPutHandler(async (id, body) => {
    await gate;
    const plugin = makePlugin(id, {
      scope: body.scope ?? { scope: 'global' },
      config: body.config ?? { label: 'before-submit', flag: true },
    });
    return { ok: true, body: { ok: true, plugin, plugins: [plugin], services: [] } };
  });

  const card = h.tree.root.findAll(
    (n: any) => typeof n.type === 'string' && n.props['data-kernel-plugin-card'] === 'alpha',
  )[0];
  const saveBtn = card.findAllByType('button').find((b: any) =>
    b.findAll((n: any) => n.children?.[0] === '保存配置').length > 0,
  );
  assert.ok(saveBtn);
  let savePromise!: Promise<void>;
  await act(async () => {
    savePromise = Promise.resolve(saveBtn.props.onClick());
  });
  await h.editConfig('alpha', 'alpha-label', 'after-submit');
  release();
  await act(async () => {
    await savePromise;
  });

  assert.equal(h.readConfigInput('alpha', 'alpha-label'), 'after-submit');
});

test('kernel plugin drafts: failed save keeps draft and reload/toggle/rollback/uninstall keep dirty drafts', async (t) => {
  const h = await mountSection([
    makePlugin('alpha', { builtin: false }),
    makePlugin('beta', { builtin: false }),
  ]);
  t.after(() => (h as any).cleanup());
  await h.expand('alpha');
  await h.expand('beta');
  await h.editConfig('alpha', 'alpha-label', 'keep-me');
  await h.editConfig('beta', 'beta-label', 'beta-keep');

  h.setPutHandler(async () => ({ ok: false, body: { error: 'boom' } }));
  await h.clickSaveConfig('alpha');
  h.setPutHandler(null);
  assert.equal(h.readConfigInput('alpha', 'alpha-label'), 'keep-me');

  // Clean config on server update should follow, dirty should stay
  h.setServerPlugins([
    makePlugin('alpha', { config: { label: 'alpha-server-new', flag: true } }),
    makePlugin('beta', { config: { label: 'beta-server-new', flag: true } }),
  ]);
  await h.clickButton(null, '', '重新扫描内核插件');
  assert.equal(h.readConfigInput('alpha', 'alpha-label'), 'keep-me');
  assert.equal(h.readConfigInput('beta', 'beta-label'), 'beta-keep');

  await h.toggleSwitch('alpha', 'alpha');
  await h.clickButton('alpha', '热重载');
  await h.clickButton('alpha', '回滚');

  // Uninstall alpha must not drop beta's unsaved draft
  await h.clickButton('alpha', '卸载');
  const dialog = h.tree.root.findAll((n: any) => typeof n.type === 'string' && typeof n.props?.className === 'string' && n.props.className.includes('fixed left-1/2 top-1/2'))[0];
  assert.ok(dialog, 'uninstall ConfirmDialog should open');
  const btnText = (n: any): string =>
    typeof n === 'string' ? n : Array.isArray(n) ? n.map(btnText).join('') : n?.children ? btnText(n.children) : '';
  const confirmBtn = dialog
    .findAllByType('button')
    .find((b: any) => btnText(b.children).trim() === '卸载');
  assert.ok(confirmBtn, 'dialog confirm button should exist');
  await act(async () => {
    confirmBtn.props.onClick();
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.equal(h.readConfigInput('beta', 'beta-label'), 'beta-keep');
});


test('kernel plugin drafts: installing npm dependencies preserves unsaved config and scope drafts', async (t) => {
  const h = await mountSection([
    makePlugin('alpha', { hasPackageJson: true, hasNodeModules: false, builtin: false }),
  ]);
  t.after(() => (h as any).cleanup());

  await h.expand('alpha');
  await h.editConfig('alpha', 'alpha-label', 'draft-before-deps');
  await h.clickScope('alpha', '停用');

  const card = h.tree.root.findAll(
    (n: any) =>
      typeof n.type === 'string' && n.props['data-kernel-plugin-card'] === 'alpha',
  )[0];
  const depsBtn = card
    .findAllByType('button')
    .find((b: any) => b.props['data-kernel-plugin-install-deps'] === 'alpha');
  assert.ok(depsBtn, 'install deps button must render when plugin has package.json');

  await act(async () => {
    await depsBtn.props.onClick();
  });

  assert.ok(
    h.calls.some((c) => c.method === 'POST' && c.url.includes('/api/kernel-plugins/alpha/install-deps')),
    'install deps endpoint must be called',
  );
  assert.equal(h.readConfigInput('alpha', 'alpha-label'), 'draft-before-deps');
  const selectedScopeButtons = card
    .findAllByType('button')
    .filter((b: any) => b.props.className?.includes('bg-[color-mix(in_srgb,var(--accent-brand)_10%,transparent)]'))
    .map((b: any) => b.children?.[0]);
  assert.deepEqual(selectedScopeButtons, ['停用'], 'unsaved scope draft must remain selected after installing deps');
});
