import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, react, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const { SlotRegistry, slotRegistry, CORE_SLOT_SHAPES, isSlotEntryEnabledForBot } =
  await importWeb<any>('plugins/slotRegistry');
const { ListSlot, KeyedSlot, SingleSlot, ChainSlot } = await importWeb<any>('plugins/Slot');
const { KernelClientPluginLoader } = await importWeb<any>('plugins/clientLoader');
const { installPlatformModules, createPlatformModules, defineClientPlugin } = await importWeb<any>('plugins/platformModules');
const { ErrorBoundary } = await importWeb<any>('components/ErrorBoundary');
const { markAuthRequired, onAuthRequired, resetAuthState } = await importWeb<any>('lib/auth');

const BOT: any = {
  id: 'bot-a',
  name: 'Alpha',
  title: '',
  avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
  createdAt: 1,
  updatedAt: 1,
};

test('SlotRegistry: supports single/list/keyed/chain shapes, priority/order sorting, disposer, and removePlugin', () => {
  const reg = new SlotRegistry();
  let notifications = 0;
  const unsub = reg.subscribe(() => {
    notifications += 1;
  });

  const CompA = () => h('span', null, 'A');
  const CompB = () => h('span', null, 'B');
  const CompC = () => h('span', null, 'C');
  const CompD = () => h('span', null, 'D');

  assert.equal(reg.getVersion(), 0);
  const emptyList1 = reg.getList('custom.list');
  const emptyList2 = reg.getList('custom.list');
  assert.equal(emptyList1.length, 0);
  assert.equal(emptyList1, emptyList2, 'empty list snapshot must be referentially stable');

  // single: priority desc, then order asc, then seq asc
  const d1 = reg.registerSingle('custom.single', CompA, { pluginId: 'p1', priority: 1, order: 10 });
  const d2 = reg.registerSingle('custom.single', CompB, { pluginId: 'p2', priority: 5, order: 50 });
  const d3 = reg.registerSingle('custom.single', CompC, { pluginId: 'p3', priority: 5, order: 5 });
  assert.equal(reg.getSingle('custom.single')?.component, CompC);
  d3();
  assert.equal(reg.getSingle('custom.single')?.component, CompB);
  const versionBeforeDoubleDispose = reg.getVersion();
  d3(); // idempotent
  assert.equal(reg.getVersion(), versionBeforeDoubleDispose, 'double dispose must be a no-op');
  d2();
  assert.equal(reg.getSingle('custom.single')?.component, CompA);
  d1();
  assert.equal(reg.getSingle('custom.single'), undefined);

  // list: sorting + snapshot stability
  reg.registerList('inspector.section', CompA, { pluginId: 'p1', order: 20 });
  reg.registerList('inspector.section', CompB, { pluginId: 'p2', order: 10 });
  reg.registerList('inspector.section', CompC, { pluginId: 'p3', priority: 1, order: 99 });
  reg.registerList('inspector.section', CompD, { pluginId: 'p1', order: 15 });
  const listSnap1 = reg.getList('inspector.section');
  const listSnap2 = reg.getList('inspector.section');
  assert.equal(listSnap1, listSnap2, 'unchanged list must return cached snapshot');
  assert.deepEqual(
    listSnap1.map((e: any) => e.component),
    [CompC, CompB, CompD, CompA],
  );

  // keyed: winner per key + sorted unique winners
  reg.registerKeyed('entry.renderer', 'ext.alpha', CompA, { pluginId: 'p1', order: 10 });
  const overrideDispose = reg.registerKeyed('entry.renderer', 'ext.alpha', CompB, {
    pluginId: 'p2',
    priority: 10,
  });
  reg.registerKeyed('entry.renderer', 'ext.beta', CompC, { pluginId: 'p2', order: 5 });
  assert.equal(reg.getKeyed('entry.renderer', 'ext.alpha')?.component, CompB);
  assert.equal(reg.getKeyed('entry.renderer', 'ext.missing'), undefined);
  assert.deepEqual(
    reg.getKeyedEntries('entry.renderer').map((e: any) => [e.key, e.component]),
    [
      ['ext.alpha', CompB],
      ['ext.beta', CompC],
    ],
  );
  overrideDispose();
  assert.equal(reg.getKeyed('entry.renderer', 'ext.alpha')?.component, CompA);

  // chain: ordered middleware entries
  reg.registerChain('custom.chain', CompA, { pluginId: 'p1', order: 20 });
  reg.registerChain('custom.chain', CompB, { pluginId: 'p2', order: 10 });
  assert.deepEqual(
    reg.getChain('custom.chain').map((e: any) => e.component),
    [CompB, CompA],
  );

  // shape mismatch guards
  assert.throws(() => reg.registerList('entry.renderer', CompA), /requires shape "keyed"/);
  assert.throws(() => reg.registerSingle('inspector.section', CompA), /requires shape "list"/);
  assert.throws(() => reg.registerKeyed('entry.renderer', '   ', CompA), /non-empty key/);
  assert.throws(() => reg.registerSingle('custom.chain', CompA), /already uses shape/);

  // removePlugin removes all entries belonging to p1 across slots
  const removed = reg.removePlugin('p1');
  assert.equal(removed, 4);
  assert.equal(reg.getList('inspector.section').length, 2);
  assert.equal(reg.getKeyed('entry.renderer', 'ext.alpha'), undefined);
  assert.equal(reg.getChain('custom.chain').length, 1);

  const versionAfterP1 = reg.getVersion();
  assert.equal(reg.removePlugin('nonexistent'), 0);
  assert.equal(reg.getVersion(), versionAfterP1, 'removing absent plugin must not bump version');
  assert.ok(notifications > 0);
  assert.equal(CORE_SLOT_SHAPES['bot.settings.tab'], 'keyed');
  assert.equal(CORE_SLOT_SHAPES['app.settings.tab'], 'keyed');
  assert.equal(CORE_SLOT_SHAPES['chat.overlay'], 'list');
  assert.equal(CORE_SLOT_SHAPES['sidebar.section'], 'list');

  unsub();
});

test('Slot components: empty slots render nothing; ListSlot/KeyedSlot/SingleSlot/ChainSlot wrap entries in ErrorBoundary', async () => {
  const reg = new SlotRegistry();

  // zero-cost empty slots
  assert.equal(await renderUi(h(ListSlot, { name: 'inspector.section', registry: reg })), '');
  assert.equal(await renderUi(h(KeyedSlot, { name: 'entry.renderer', slotKey: 'x', registry: reg })), '');
  assert.equal(await renderUi(h(SingleSlot, { name: 'custom.single', registry: reg })), '');
  assert.equal(
    await renderUi(h(ChainSlot, { name: 'custom.chain', registry: reg }, h('span', null, 'core-body'))),
    '<span>core-body</span>',
  );

  // ListSlot normal render + ErrorBoundary wrapper verification
  reg.registerList(
    'inspector.section',
    (props: { label: string }) => h('div', { 'data-ok': '1' }, `one:${props.label}`),
    { pluginId: 'plugin-one', order: 1 },
  );
  reg.registerList(
    'inspector.section',
    (props: { label: string }) => h('div', { 'data-ok': '2' }, `two:${props.label}`),
    { pluginId: 'plugin-two', order: 2 },
  );
  const listHtml = await renderUi(
    h(ListSlot, { name: 'inspector.section', slotProps: { label: 'hi' }, registry: reg }),
  );
  assert.match(listHtml, /one:hi/);
  assert.match(listHtml, /two:hi/);

  // Direct ErrorBoundary fault isolation check (simulates React catching a throwing plugin component)
  const listRendered = renderComponentTreeWithFakeHooks(() =>
    ListSlot({ name: 'inspector.section', slotProps: { label: 'hi' }, registry: reg }),
  );
  const listBoundaries = collectElementsOfType(listRendered, ErrorBoundary);
  assert.equal(listBoundaries.length, 2, 'every ListSlot plugin entry must be wrapped in ErrorBoundary');
  const brokenBoundary = new ErrorBoundary({
    title: listBoundaries[0].props.title,
    fallback: listBoundaries[0].props.fallback,
  });
  brokenBoundary.state.hasError = true;
  brokenBoundary.state.error = new Error('list plugin exploded');
  const isolatedListHtml = await renderUi(
    h(
      'div',
      null,
      brokenBoundary.render(),
      h('div', { 'data-sibling': 'ok' }, 'two:hi'),
    ),
  );
  assert.match(isolatedListHtml, /data-plugin-slot-error="plugin-one"/);
  assert.match(isolatedListHtml, /list plugin exploded/);
  assert.match(isolatedListHtml, /two:hi/);

  // KeyedSlot normal render + ErrorBoundary wrapper verification
  reg.registerKeyed(
    'entry.renderer',
    'plugin.card',
    (props: { entry: { text: string } }) => h('div', { 'data-card': '1' }, props.entry.text),
    { pluginId: 'plugin-card' },
  );
  const keyedHtml = await renderUi(
    h(KeyedSlot, {
      name: 'entry.renderer',
      slotKey: 'plugin.card',
      slotProps: { entry: { text: 'custom-entry' }, activeBot: BOT, allBots: [BOT] },
      registry: reg,
    }),
  );
  assert.match(keyedHtml, /custom-entry/);

  const keyedElement = renderComponentTreeWithFakeHooks(() =>
    KeyedSlot({
      name: 'entry.renderer',
      slotKey: 'plugin.card',
      slotProps: { entry: { text: 'custom-entry' }, activeBot: BOT, allBots: [BOT] },
      registry: reg,
    }),
  );
  const keyedBoundaries = collectElementsOfType(keyedElement, ErrorBoundary);
  assert.equal(keyedBoundaries.length, 1, 'KeyedSlot plugin entry must be wrapped in ErrorBoundary');
  const brokenKeyed = new ErrorBoundary({
    title: keyedBoundaries[0].props.title,
    fallback: keyedBoundaries[0].props.fallback,
  });
  brokenKeyed.state.hasError = true;
  brokenKeyed.state.error = new Error('keyed plugin crashed');
  const isolatedKeyedHtml = await renderUi(brokenKeyed.render());
  assert.match(isolatedKeyedHtml, /data-plugin-slot-error="plugin-card"/);
  assert.match(isolatedKeyedHtml, /keyed plugin crashed/);

  // ChainSlot composes middlewares in order and wraps each in ErrorBoundary falling back to next()
  reg.registerChain(
    'custom.chain',
    ({ next }: { next: () => any }) => h('div', { 'data-chain': 'outer' }, next()),
    { pluginId: 'chain-outer', order: 1 },
  );
  reg.registerChain(
    'custom.chain',
    ({ next }: { next: () => any }) => h('div', { 'data-chain': 'inner' }, next()),
    { pluginId: 'chain-inner', order: 2 },
  );
  const chainHtml = await renderUi(
    h(ChainSlot, { name: 'custom.chain', registry: reg }, h('span', null, 'leaf')),
  );
  assert.equal(
    chainHtml,
    '<div data-chain="outer"><div data-chain="inner"><span>leaf</span></div></div>',
  );
  const chainElement = renderComponentTreeWithFakeHooks(() =>
    ChainSlot({ name: 'custom.chain', registry: reg, children: h('span', null, 'leaf') }),
  );
  const chainBoundary = collectElementsOfType(chainElement, ErrorBoundary)[0];
  assert.ok(chainBoundary, 'ChainSlot outer plugin must be wrapped in ErrorBoundary');
  const brokenChain = new ErrorBoundary({
    title: chainBoundary.props.title,
    fallback: chainBoundary.props.fallback,
  });
  brokenChain.state.hasError = true;
  brokenChain.state.error = new Error('outer middleware failed');
  const fallbackChainHtml = await renderUi(brokenChain.render());
  assert.equal(
    fallbackChainHtml,
    '<div data-chain="inner"><span>leaf</span></div>',
    'throwing ChainSlot middleware must fall back to next()',
  );
});

test('KernelClientPluginLoader: lazy installModules, diff/hot-reload/dispose, export shapes, and error isolation', async () => {
  const reg = new SlotRegistry();
  const events: string[] = [];
  const errors: Array<{ id: string; msg: string }> = [];
  let installCount = 0;

  let response: any = { clients: [], safeMode: false };
  const modulesByUrl = new Map<string, any>();

  const loader = new KernelClientPluginLoader({
    registry: reg,
    fetcher: async () => response,
    importer: async (url: string) => {
      events.push(`import:${url}`);
      const mod = modulesByUrl.get(url);
      if (mod instanceof Error) throw mod;
      return mod;
    },
    installModules: () => {
      installCount += 1;
      events.push('installModules');
    },
    onError: (id: string, err: unknown) => {
      errors.push({ id, msg: err instanceof Error ? err.message : String(err) });
    },
  });

  // 1. Empty list: must NOT install PLATFORM_MODULES
  await loader.sync();
  assert.equal(installCount, 0, 'installModules must stay lazy when no plugins are enabled');
  assert.deepEqual(loader.getActiveIds(), []);

  // 2. Load 2 plugins using different export shapes (defineClientPlugin default + named apply)
  const CompV1 = () => h('div', null, 'p1-v1');
  const CompP2 = () => h('div', null, 'p2');
  modulesByUrl.set('/p/p1-h1.js', {
    default: defineClientPlugin({
      apply(ctx: any) {
        events.push(`apply:p1-h1:${ctx.pluginId}:${ctx.config.flag}`);
        ctx.slots.registerList('sidebar.section', CompV1);
        ctx.effect(() => {
          events.push('effect:p1-h1:start');
          return () => {
            events.push('effect:p1-h1:stop');
          };
        });
        return () => {
          events.push('dispose:p1-h1');
        };
      },
    }),
  });
  modulesByUrl.set('/p/p2-h1.js', {
    apply(ctx: any) {
      events.push(`apply:p2-h1:${ctx.pluginId}`);
      ctx.slots.registerList('chat.overlay', CompP2);
    },
  });
  modulesByUrl.set('/p/bad-h1.js', {
    apply(ctx: any) {
      ctx.slots.registerList('inspector.section', CompP2);
      ctx.effect(() => () => events.push('cleanup:bad'));
      throw new Error('boom during apply');
    },
  });

  response = {
    safeMode: false,
    clients: [
      {
        id: 'p1',
        name: 'Plugin 1',
        version: '1.0.0',
        clientEntry: 'client.ts',
        bundleHash: 'h1',
        bundleUrl: '/p/p1-h1.js',
        scope: { scope: 'global' },
        config: { flag: true },
        botConfigs: {},
      },
      {
        id: 'p2',
        name: 'Plugin 2',
        version: '1.0.0',
        clientEntry: 'client.ts',
        bundleHash: 'h1',
        bundleUrl: '/p/p2-h1.js',
        scope: { scope: 'global' },
        config: {},
        botConfigs: {},
      },
      {
        id: 'bad',
        name: 'Bad Plugin',
        version: '1.0.0',
        clientEntry: 'client.ts',
        bundleHash: 'h1',
        bundleUrl: '/p/bad-h1.js',
        scope: { scope: 'global' },
        config: {},
        botConfigs: {},
      },
    ],
  };

  await loader.sync();
  assert.equal(installCount, 1);
  assert.equal(events[0], 'installModules', 'PLATFORM_MODULES must install BEFORE importing bundles');
  assert.deepEqual(loader.getActiveIds(), ['p1', 'p2']);
  assert.equal(reg.getList('sidebar.section').length, 1);
  assert.equal(reg.getList('chat.overlay').length, 1);
  assert.equal(reg.getList('inspector.section').length, 0, 'failed plugin slots must be rolled back');
  assert.ok(events.includes('cleanup:bad'), 'failed plugin effects must be cleaned up');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].id, 'bad');

  // 3. Re-sync with unchanged p2 and hot-reloaded p1 (h1 -> h2), using default function export
  events.length = 0;
  const CompV2 = () => h('div', null, 'p1-v2');
  modulesByUrl.set('/p/p1-h2.js', {
    default(ctx: any) {
      events.push('apply:p1-h2');
      ctx.slots.registerList('sidebar.section', CompV2);
      return () => events.push('dispose:p1-h2');
    },
  });
  response = {
    safeMode: false,
    clients: [
      {
        id: 'p1',
        name: 'Plugin 1',
        version: '1.1.0',
        clientEntry: 'client.ts',
        bundleHash: 'h2',
        bundleUrl: '/p/p1-h2.js',
        scope: { scope: 'global' },
        config: { flag: false },
        botConfigs: {},
      },
      {
        id: 'p2',
        name: 'Plugin 2',
        version: '1.0.0',
        clientEntry: 'client.ts',
        bundleHash: 'h1',
        bundleUrl: '/p/p2-h1.js',
        scope: { scope: 'global' },
        config: {},
        botConfigs: {},
      },
    ],
  };

  await loader.sync();
  assert.equal(events.includes('import:/p/p2-h1.js'), false, 'unchanged plugin must not be reloaded');
  assert.ok(events.indexOf('dispose:p1-h1') < events.indexOf('import:/p/p1-h2.js'), 'old plugin must dispose before loading new hash');
  assert.ok(events.includes('effect:p1-h1:stop'));
  assert.equal(loader.getActiveHash('p1'), 'h2');
  assert.equal(reg.getList('sidebar.section')[0]?.component, CompV2);

  // 4. safeMode disposes all active plugins without installing modules or importing
  events.length = 0;
  response = { safeMode: true, clients: response.clients };
  await loader.sync();
  assert.deepEqual(loader.getActiveIds(), []);
  assert.equal(reg.getList('sidebar.section').length, 0);
  assert.equal(reg.getList('chat.overlay').length, 0);
  assert.ok(events.includes('dispose:p1-h2'));
});

test('installPlatformModules exposes required host modules idempotently without lucide-react', () => {
  const prev = (globalThis as any).__PI_BOT_MODULES__;
  const prevTheme = (globalThis as any).__PI_BOT_THEME__;
  delete (globalThis as any).__PI_BOT_MODULES__;
  delete (globalThis as any).__PI_BOT_THEME__;
  try {
    const mod1 = installPlatformModules();
    const mod2 = installPlatformModules();
    assert.equal(mod1, mod2);
    assert.equal((globalThis as any).__PI_BOT_MODULES__, mod1);
    assert.deepEqual(Object.keys(mod1).sort(), [
      'motion/react',
      'pi-bot/client',
      'react',
      'react-dom',
      'react/jsx-runtime',
    ]);
    assert.equal(mod1.react.default, react());
    assert.equal(typeof mod1['react/jsx-runtime'].jsx, 'function');
    assert.equal(typeof mod1['react/jsx-runtime'].jsxs, 'function');
    assert.ok(mod1['react/jsx-runtime'].Fragment);
    assert.ok(mod1['react-dom'].default);
    const sdk = mod1['pi-bot/client'];
    assert.equal(sdk.default.slots, sdk.slots);
    assert.equal(typeof sdk.api, 'function');
    assert.equal(typeof sdk.useSlice, 'function');
    assert.equal(typeof sdk.useI18n, 'function');
    assert.ok(sdk.Button);
    assert.ok(sdk.Switch);
    assert.equal(sdk.ErrorBoundary, ErrorBoundary);
    assert.equal(sdk.defineClientPlugin, defineClientPlugin);
    assert.equal(sdk.motion, mod1['motion/react'].motion);
    assert.equal(sdk.AnimatePresence, mod1['motion/react'].AnimatePresence);
    assert.equal(typeof sdk.useReducedMotion, 'function');
    assert.ok(mod1['motion/react'].LayoutGroup);
    assert.ok(mod1['motion/react'].MotionConfig);
    assert.ok(sdk.theme, 'pi-bot/client sdk 应导出 theme 命名空间');
    assert.equal(typeof sdk.theme.registerThemePack, 'function');
    assert.equal(typeof sdk.theme.useThemePreset, 'function');
    assert.equal(typeof sdk.theme.useThemeMode, 'function');
    assert.equal((globalThis as any).__PI_BOT_THEME__, sdk.theme, '__PI_BOT_THEME__ 指向同一个 theme 对象实例');
    const prevGlobalTheme = (globalThis as any).__PI_BOT_THEME__;
    assert.equal(sdk.theme, prevGlobalTheme);
    // Sanity check standalone factory
    assert.ok(createPlatformModules()['pi-bot/client']);
  } finally {
    if (prev === undefined) delete (globalThis as any).__PI_BOT_MODULES__;
    else (globalThis as any).__PI_BOT_MODULES__ = prev;
    if (prevTheme === undefined) delete (globalThis as any).__PI_BOT_THEME__;
    else (globalThis as any).__PI_BOT_THEME__ = prevTheme;
  }
});

test('Core shell mounts render registered plugins for entry.renderer, inspector.section, sidebar.section, bot.settings.tab, and app.settings.tab', async () => {
  slotRegistry.clear();
  try {
    const { ChatEntryRow } = await importWeb<any>('features/chat/ChatEntryRow');
    const { RightTaskPanel } = await importWeb<any>('features/board/RightTaskPanel');
    const { Sidebar } = await importWeb<any>('features/sidebar/Sidebar');
    const { EditBotModal } = await importWeb<any>('components/EditBotModal');
    const { SettingsModal } = await importWeb<any>('features/settings/SettingsModal');

    slotRegistry.registerKeyed(
      'entry.renderer',
      'plugin.demo.entry',
      ({ entry }: any) => h('div', { 'data-plugin-entry': '1' }, `CUSTOM:${entry.text}`),
      { pluginId: 'demo' },
    );
    slotRegistry.registerList(
      'inspector.section',
      () => h('section', { 'data-plugin-inspector': '1' }, 'INSPECTOR_PLUGIN'),
      { pluginId: 'demo' },
    );
    slotRegistry.registerList(
      'sidebar.section',
      () => h('div', { 'data-plugin-sidebar': '1' }, 'SIDEBAR_PLUGIN'),
      { pluginId: 'demo' },
    );
    slotRegistry.registerKeyed(
      'bot.settings.tab',
      'demo-bot-tab',
      () => h('div', null, 'BOT_TAB_BODY'),
      { pluginId: 'demo', meta: { id: 'demo-bot-tab', label: 'Demo Bot Tab', shortLabel: 'Demo' } },
    );
    slotRegistry.registerKeyed(
      'app.settings.tab',
      'demo-app-tab',
      () => h('div', null, 'APP_TAB_BODY'),
      { pluginId: 'demo', meta: { id: 'demo-app-tab', label: 'Demo App Tab' } },
    );

    const entryHtml = await renderUi(
      h(ChatEntryRow, {
        entry: {
          id: 'e1',
          conversationId: 'c1',
          kind: 'plugin.demo.entry',
          role: 'note',
          text: 'hello-slot',
          ts: 1,
          seq: 1,
        },
        rowKey: 'e1\u00001',
        activeBot: BOT,
        allBots: [BOT],
        onSelectBot: () => {},
        onToggleReport: () => {},
        onToggleWorkCard: () => {},
        onContinueWork: () => {},
        onAnswerDecision: () => {},
      }),
    );
    assert.match(entryHtml, /CUSTOM:hello-slot/);

    const inspectorHtml = await renderUi(
      h(RightTaskPanel, {
        open: true,
        onClose: () => {},
        tasks: [],
        allBots: [BOT],
        activeBot: BOT,
        onSelectTask: () => {},
      }),
    );
    assert.match(inspectorHtml, /INSPECTOR_PLUGIN/);

    const sidebarHtml = await renderUi(
      h(Sidebar, {
        bots: [BOT],
        groups: [],
        activeBotId: BOT.id,
        onSelectBot: () => {},
        onOpenSettings: () => {},
        onCreateBot: () => {},
        onCreateGroup: () => {},
        onMoveBot: async () => {},
        onEditBot: () => {},
        onCloneBot: () => {},
        onDeleteBot: async () => {},
        onToggleBotPin: () => {},
        onToggleBotLocked: async () => {},
        onToggleGroupPin: () => {},
      }),
    );
    assert.match(sidebarHtml, /SIDEBAR_PLUGIN/);

    const editBotHtml = await renderUi(
      h(EditBotModal, { open: true, onOpenChange: () => {}, bot: BOT, onSaved: async () => {} }),
    );
    assert.match(editBotHtml, /edit-bot-tab-plugin-demo-bot-tab/);
    assert.match(editBotHtml, /Demo Bot Tab/);

    const settingsHtml = await renderUi(
      h(SettingsModal, { open: true, onOpenChange: () => {}, activeBot: BOT, allBots: [BOT] }),
    );
    assert.match(settingsHtml, /Demo App Tab/);
  } finally {
    slotRegistry.clear();
  }
});

test('KernelClientPluginLoader: re-applies plugin when config, botConfigs, or scope changes with identical bundleHash', async () => {
  const reg = new SlotRegistry();
  const events: string[] = [];

  let response: any = {
    safeMode: false,
    clients: [
      {
        id: 'cfg-plugin',
        name: 'Cfg Plugin',
        version: '1.0.0',
        clientEntry: 'client.tsx',
        bundleHash: 'same-hash',
        bundleUrl: '/api/kernel-plugins/cfg-plugin/client.js?h=same-hash',
        scope: { scope: 'global' },
        config: { prefix: 'A' },
        botConfigs: {},
      },
    ],
  };

  const loader = new KernelClientPluginLoader({
    registry: reg,
    fetcher: async () => response,
    installModules: () => {},
    importer: async () => ({
      default: defineClientPlugin({
        apply(ctx: any) {
          events.push(`apply:${ctx.config.prefix}:${ctx.scope?.scope}:${Object.keys(ctx.botConfigs).join(',')}`);
          const off = ctx.slots.registerList('inspector.section', () => h('span', null, ctx.config.prefix));
          ctx.effect(() => () => {
            events.push(`dispose:${ctx.config.prefix}:${ctx.scope?.scope}`);
            off();
          });
        },
      }),
    }),
  });

  await loader.sync();
  assert.deepEqual(events, ['apply:A:global:']);

  // No-op sync: identical hash, url, and stateKey must NOT re-apply
  await loader.sync();
  assert.deepEqual(events, ['apply:A:global:']);

  // Config change with identical bundleHash/bundleUrl MUST dispose & re-apply
  response = {
    ...response,
    clients: [{ ...response.clients[0], config: { prefix: 'B' } }],
  };
  await loader.sync();
  assert.deepEqual(events, ['apply:A:global:', 'dispose:A:global', 'apply:B:global:']);

  // botConfigs change MUST dispose & re-apply
  response = {
    ...response,
    clients: [{ ...response.clients[0], botConfigs: { 'bot-a': { muted: true } } }],
  };
  await loader.sync();
  assert.deepEqual(events, [
    'apply:A:global:',
    'dispose:A:global',
    'apply:B:global:',
    'dispose:B:global',
    'apply:B:global:bot-a',
  ]);

  // scope change MUST dispose & re-apply and update SlotEntry scope
  response = {
    ...response,
    clients: [{ ...response.clients[0], scope: { scope: 'selected', bots: ['bot-b'] } }],
  };
  await loader.sync();
  assert.deepEqual(reg.getList('inspector.section')[0]?.scope, { scope: 'selected', bots: ['bot-b'] });
  assert.equal(events.at(-1), 'apply:B:selected:bot-a');
});

test('SlotRegistry & Slot components enforce bot scope (off, selected, deny, global) with fallback', async () => {
  assert.equal(isSlotEntryEnabledForBot({}, 'bot-a'), true);
  assert.equal(isSlotEntryEnabledForBot({ scope: { scope: 'global' } }, 'bot-a'), true);
  assert.equal(isSlotEntryEnabledForBot({ scope: { scope: 'global', deny: ['bot-a'] } }, 'bot-a'), false);
  assert.equal(isSlotEntryEnabledForBot({ scope: { scope: 'global', deny: ['bot-a'] } }, 'bot-b'), true);
  assert.equal(isSlotEntryEnabledForBot({ scope: { scope: 'off' } }, 'bot-a'), false);
  assert.equal(isSlotEntryEnabledForBot({ scope: { scope: 'off' } }, undefined), false);
  assert.equal(isSlotEntryEnabledForBot({ scope: { scope: 'selected', bots: ['bot-a'] } }, 'bot-a'), true);
  assert.equal(isSlotEntryEnabledForBot({ scope: { scope: 'selected', bots: ['bot-a'] } }, 'bot-b'), false);
  assert.equal(isSlotEntryEnabledForBot({ scope: { scope: 'selected', bots: ['bot-a'] } }, undefined), false);
  assert.equal(
    isSlotEntryEnabledForBot({ scope: { scope: 'selected', bots: ['bot-a'], deny: ['bot-a'] } }, 'bot-a'),
    false,
  );

  const reg = new SlotRegistry();
  // Host-assigned scope via forPlugin must win even if options try to spoof a wider scope
  const scopedA = reg.forPlugin('plugin-a', { scope: 'selected', bots: ['bot-a'] });
  scopedA.registerList('inspector.section', () => h('span', null, 'ONLY_A'), {
    scope: { scope: 'global' },
  });
  const scopedOff = reg.forPlugin('plugin-off', { scope: 'off' });
  scopedOff.registerList('inspector.section', () => h('span', null, 'OFF_PLUGIN'));
  const scopedDeny = reg.forPlugin('plugin-deny', { scope: 'global', deny: ['bot-a'] });
  scopedDeny.registerList('inspector.section', () => h('span', null, 'NOT_FOR_A'));

  const htmlA = await renderUi(h(ListSlot, { name: 'inspector.section', botId: 'bot-a', registry: reg }));
  assert.match(htmlA, /ONLY_A/);
  assert.doesNotMatch(htmlA, /OFF_PLUGIN/);
  assert.doesNotMatch(htmlA, /NOT_FOR_A/);

  const htmlB = await renderUi(h(ListSlot, { name: 'inspector.section', botId: 'bot-b', registry: reg }));
  assert.doesNotMatch(htmlB, /ONLY_A/);
  assert.doesNotMatch(htmlB, /OFF_PLUGIN/);
  assert.match(htmlB, /NOT_FOR_A/);

  // KeyedSlot falls back to lower-priority global entry when higher-priority entry is excluded for bot-a
  reg.registerKeyed('entry.renderer', 'k.shared', () => h('span', null, 'HIGH_B'), {
    pluginId: 'hi',
    priority: 10,
    scope: { scope: 'selected', bots: ['bot-b'] },
  });
  reg.registerKeyed('entry.renderer', 'k.shared', () => h('span', null, 'LOW_GLOBAL'), {
    pluginId: 'lo',
    priority: 0,
    scope: { scope: 'global' },
  });
  const keyedA = await renderUi(
    h(KeyedSlot, { name: 'entry.renderer', slotKey: 'k.shared', botId: 'bot-a', registry: reg }),
  );
  assert.match(keyedA, /LOW_GLOBAL/);

  // app.settings.tab is platform-level: ignores bots/deny even without botId, but still hides off
  assert.equal(isSlotEntryEnabledForBot({ slot: 'app.settings.tab', scope: { scope: 'selected', bots: ['bot-a'] } }, undefined), true);
  assert.equal(isSlotEntryEnabledForBot({ slot: 'app.settings.tab', scope: { scope: 'selected', bots: [] } }, undefined), true);
  assert.equal(isSlotEntryEnabledForBot({ slot: 'app.settings.tab', scope: { scope: 'selected', bots: ['bot-a'], deny: ['bot-a'] } }, 'bot-a'), true);
  assert.equal(isSlotEntryEnabledForBot({ slot: 'app.settings.tab', scope: { scope: 'global', deny: ['bot-a'] } }, 'bot-a'), true);
  assert.equal(isSlotEntryEnabledForBot({ slot: 'app.settings.tab', scope: { scope: 'off' } }, undefined), false);
  assert.equal(isSlotEntryEnabledForBot({ slot: 'app.settings.tab', scope: { scope: 'off' } }, 'bot-a'), false);

  for (const botSlot of ['bot.settings.tab', 'message.footer', 'runtime.metrics', 'chat.overlay'] as const) {
    assert.equal(isSlotEntryEnabledForBot({ slot: botSlot, scope: { scope: 'selected', bots: ['bot-a'] } }, undefined), false);
    assert.equal(isSlotEntryEnabledForBot({ slot: botSlot, scope: { scope: 'selected', bots: ['bot-a'] } }, 'bot-b'), false);
    assert.equal(isSlotEntryEnabledForBot({ slot: botSlot, scope: { scope: 'selected', bots: ['bot-a'] } }, 'bot-a'), true);
    assert.equal(isSlotEntryEnabledForBot({ slot: botSlot, scope: { scope: 'global', deny: ['bot-a'] } }, 'bot-a'), false);
  }

  const settingsReg = new SlotRegistry();
  settingsReg.forPlugin('ext-selected', { scope: 'selected', bots: ['bot-a'] }).registerKeyed(
    'app.settings.tab',
    'ext-selected',
    () => h('span', null, 'EXT_SELECTED_TAB'),
    { meta: { id: 'ext-selected', label: 'Selected Tab' } },
  );
  settingsReg.forPlugin('ext-deny', { scope: 'global', deny: ['bot-a'] }).registerKeyed(
    'app.settings.tab',
    'ext-deny',
    () => h('span', null, 'EXT_DENY_TAB'),
    { meta: { id: 'ext-deny', label: 'Deny Tab' } },
  );
  settingsReg.forPlugin('ext-off', { scope: 'off' }).registerKeyed(
    'app.settings.tab',
    'ext-off',
    () => h('span', null, 'EXT_OFF_TAB'),
    { meta: { id: 'ext-off', label: 'Off Tab' } },
  );
  const { useKeyedSlotEntries } = await importWeb<any>('plugins/Slot');
  const TabListProbe = () => {
    const entries = useKeyedSlotEntries('app.settings.tab', settingsReg);
    return h('div', null, entries.map((e: any) => e.key).join(','));
  };
  const tabListHtml = await renderUi(h(TabListProbe));
  assert.match(tabListHtml, /ext-selected/);
  assert.match(tabListHtml, /ext-deny/);
  assert.doesNotMatch(tabListHtml, /ext-off/);

  const selectedTabContent = await renderUi(
    h(KeyedSlot, { name: 'app.settings.tab', slotKey: 'ext-selected', registry: settingsReg }),
  );
  assert.match(selectedTabContent, /EXT_SELECTED_TAB/);
  const offTabContent = await renderUi(
    h(KeyedSlot, { name: 'app.settings.tab', slotKey: 'ext-off', registry: settingsReg }),
  );
  assert.equal(offTabContent, '');
  const keyedB = await renderUi(
    h(KeyedSlot, { name: 'entry.renderer', slotKey: 'k.shared', botId: 'bot-b', registry: reg }),
  );
  assert.match(keyedB, /HIGH_B/);
});

test('onAuthRequired tears down active kernel client plugins via disposeAll()', async () => {
  resetAuthState();
  const reg = new SlotRegistry();
  let disposed = false;

  const loader = new KernelClientPluginLoader({
    registry: reg,
    installModules: () => {},
    fetcher: async () => ({
      safeMode: false,
      clients: [
        {
          id: 'auth-demo',
          name: 'Auth Demo',
          version: '1.0.0',
          clientEntry: 'client.tsx',
          bundleHash: 'h1',
          bundleUrl: '/p/auth-demo.js',
          scope: { scope: 'global' },
          config: {},
          botConfigs: {},
        },
      ],
    }),
    importer: async () => ({
      default: defineClientPlugin({
        apply(ctx: any) {
          const off = ctx.slots.registerList('chat.overlay', () => h('div', null, 'overlay'));
          ctx.effect(() => () => {
            disposed = true;
            off();
          });
        },
      }),
    }),
  });

  const offAuth = onAuthRequired(() => loader.disposeAll());
  try {
    await loader.sync();
    assert.deepEqual(loader.getActiveIds(), ['auth-demo']);
    assert.equal(reg.getList('chat.overlay').length, 1);

    markAuthRequired();
    assert.equal(disposed, true);
    assert.deepEqual(loader.getActiveIds(), []);
    assert.equal(reg.getList('chat.overlay').length, 0);
  } finally {
    offAuth();
    resetAuthState();
  }
});

test('KernelClientPluginLoader CSS generation ownership: drops late CSS, protects active styles, and cleans on disposeAll', async (t) => {
  const prevDocument = (globalThis as any).document;
  const styles: Array<{
    attrs: Record<string, string>;
    textContent: string;
    removed: boolean;
    setAttribute(k: string, v: string): void;
    remove(): void;
  }> = [];

  const createStyleEl = () => {
    const el = {
      attrs: {} as Record<string, string>,
      textContent: '',
      removed: false,
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      },
      remove() {
        this.removed = true;
      },
    };
    return el;
  };

  (globalThis as any).document = {
    head: {
      appendChild(el: any) {
        if (!styles.includes(el)) styles.push(el);
        return el;
      },
    },
    createElement: createStyleEl,
    querySelectorAll: (sel: string) => {
      const m = /data-kernel-plugin-css="([^"]+)"/.exec(sel);
      if (!m) return [];
      return styles.filter((s) => !s.removed && s.attrs['data-kernel-plugin-css'] === m[1]);
    },
  };
  t.after(() => {
    if (prevDocument === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDocument;
  });

  const liveCssFor = (pluginId: string) =>
    styles
      .filter((s) => !s.removed && s.attrs['data-kernel-plugin-css'] === pluginId)
      .map((s) => s.textContent);

  const makeDeferred = <T = void>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  // Case A1 & A2: late gen0 import CSS must not leak into gen1 DOM or pluginCssCache.
  {
    styles.length = 0;
    const id = 'css-gen-a';
    const d0ImportEntered = makeDeferred();
    const d0Import = makeDeferred();
    let currentUrl = '/css-gen-a.js?v=0';
    let currentHash = 'h0';
    const evaluatedUrls = new Set<string>();
    const loader = new KernelClientPluginLoader({
      fetcher: async () => ({
        safeMode: false,
        clients: [
          {
            id,
            name: id,
            version: '1.0.0',
            clientEntry: 'client.tsx',
            bundleHash: currentHash,
            bundleUrl: currentUrl,
            scope: { scope: 'global' },
            config: {},
            botConfigs: {},
          },
        ],
      }),
      installModules: () => {},
      onError: () => {},
      importer: async (url: string) => {
        if (url.endsWith('v=0')) {
          d0ImportEntered.resolve();
          await d0Import.promise;
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.from-old-v0{color:red}');
          return { default: () => {} };
        }
        if (!evaluatedUrls.has(url)) {
          evaluatedUrls.add(url);
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.from-new-v1{color:green}');
        }
        return { default: () => {} };
      },
    });

    const p0 = loader.sync();
    await d0ImportEntered.promise;

    loader.disposeAll();
    currentUrl = '/css-gen-a.js?v=1';
    currentHash = 'h1';
    await loader.sync();
    assert.deepEqual(liveCssFor(id), ['.from-new-v1{color:green}']);
    assert.deepEqual(loader.getActiveIds(), [id]);

    // Release stale gen0 import AFTER gen1 finished: CSS must be dropped entirely.
    d0Import.resolve();
    await p0;
    assert.deepEqual(liveCssFor(id), ['.from-new-v1{color:green}']);
    assert.ok(!liveCssFor(id).some((css) => css.includes('.from-old-v0')));
    assert.deepEqual(loader.getActiveIds(), [id]);

    // Replay from cache on same URL must only emit gen1 CSS.
    loader.disposeAll();
    assert.deepEqual(liveCssFor(id), []);
    await loader.sync();
    assert.deepEqual(liveCssFor(id), ['.from-new-v1{color:green}']);

    loader.disposeAll();
  }

  // Case A2: gen0 import resumes right after disposeAll() (before gen1 starts) — dropped immediately.
  {
    styles.length = 0;
    const id = 'css-gen-a2';
    const d0ImportEntered = makeDeferred();
    const d0Import = makeDeferred();
    let currentUrl = '/css-gen-a2.js?v=0';
    let currentHash = 'h0';
    const loader = new KernelClientPluginLoader({
      fetcher: async () => ({
        safeMode: false,
        clients: [
          {
            id,
            name: id,
            version: '1.0.0',
            clientEntry: 'client.tsx',
            bundleHash: currentHash,
            bundleUrl: currentUrl,
            scope: { scope: 'global' },
            config: {},
            botConfigs: {},
          },
        ],
      }),
      installModules: () => {},
      onError: () => {},
      importer: async (url: string) => {
        if (url.endsWith('v=0')) {
          d0ImportEntered.resolve();
          await d0Import.promise;
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.from-old-between{color:orange}');
          return { default: () => {} };
        }
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.from-new-after{color:purple}');
        return { default: () => {} };
      },
    });

    const p0 = loader.sync();
    await d0ImportEntered.promise;
    loader.disposeAll();
    d0Import.resolve();
    await p0;
    assert.deepEqual(liveCssFor(id), [], 'late CSS registered after disposeAll must be dropped before mount');

    currentUrl = '/css-gen-a2.js?v=1';
    currentHash = 'h1';
    await loader.sync();
    assert.deepEqual(liveCssFor(id), ['.from-new-after{color:purple}']);
    loader.disposeAll();
  }

  // Case B: stale gen0 apply cleanup (both normal exit and throw, with and without gen0 CSS)
  // must never delete gen1 CSS (tracked or externally mounted).
  {
    styles.length = 0;
    const id = 'css-gen-b';
    const d0Apply = makeDeferred();
    const d0ApplyEntered = makeDeferred();
    let genIndex = 0;
    const loader = new KernelClientPluginLoader({
      fetcher: async () => ({
        safeMode: false,
        clients: [
          {
            id,
            name: id,
            version: '1.0.0',
            clientEntry: 'client.tsx',
            bundleHash: `h${genIndex}`,
            bundleUrl: `/css-gen-b.js?v=${genIndex}`,
            scope: { scope: 'global' },
            config: {},
            botConfigs: {},
          },
        ],
      }),
      installModules: () => {},
      onError: () => {},
      importer: async (url: string) => {
        if (url.endsWith('v=0')) {
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.gen0-old{color:red}');
          return {
            default: async () => {
              d0ApplyEntered.resolve();
              await d0Apply.promise;
            },
          };
        }
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.gen1-active{color:blue}');
        return { default: () => {} };
      },
    });

    const p0 = loader.sync();
    await d0ApplyEntered.promise;
    assert.deepEqual(liveCssFor(id), ['.gen0-old{color:red}']);

    loader.disposeAll();
    genIndex = 1;
    await loader.sync();
    // Simulate an additional style node for the same pluginId in DOM (must not be wiped by stale gen0 cleanup).
    const externalEl = createStyleEl();
    externalEl.setAttribute('data-kernel-plugin-css', id);
    externalEl.textContent = '.gen1-external{display:block}';
    (globalThis as any).document.head.appendChild(externalEl);
    assert.deepEqual(liveCssFor(id), ['.gen1-active{color:blue}', '.gen1-external{display:block}']);

    d0Apply.resolve();
    await p0;
    assert.deepEqual(liveCssFor(id), ['.gen1-active{color:blue}', '.gen1-external{display:block}']);
    assert.deepEqual(loader.getActiveIds(), [id]);

    loader.disposeAll();
    assert.deepEqual(liveCssFor(id), []);
  }

  // Case B (sub-case): stale gen0 with zero own CSS throwing in apply must not wipe gen1 CSS.
  {
    styles.length = 0;
    const id = 'css-gen-b-empty';
    const d0Apply = makeDeferred();
    const d0ApplyEntered = makeDeferred();
    let genIndex = 0;
    const loader = new KernelClientPluginLoader({
      fetcher: async () => ({
        safeMode: false,
        clients: [
          {
            id,
            name: id,
            version: '1.0.0',
            clientEntry: 'client.tsx',
            bundleHash: `h${genIndex}`,
            bundleUrl: `/css-gen-b-empty.js?v=${genIndex}`,
            scope: { scope: 'global' },
            config: {},
            botConfigs: {},
          },
        ],
      }),
      installModules: () => {},
      onError: () => {},
      importer: async (url: string) => {
        if (url.endsWith('v=0')) {
          return {
            default: async () => {
              d0ApplyEntered.resolve();
              await d0Apply.promise;
              throw new Error('stale boom');
            },
          };
        }
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.gen1-safe{opacity:1}');
        return { default: () => {} };
      },
    });

    const p0 = loader.sync();
    await d0ApplyEntered.promise;
    loader.disposeAll();
    genIndex = 1;
    await loader.sync();
    assert.deepEqual(liveCssFor(id), ['.gen1-safe{opacity:1}']);

    d0Apply.resolve();
    await p0;
    assert.deepEqual(liveCssFor(id), ['.gen1-safe{opacity:1}']);
    assert.deepEqual(loader.getActiveIds(), [id]);
    loader.disposeAll();
  }

  // Case C: multi-chunk capture works in a single loadPlugin, disposeAll() clears immediately, and re-sync is clean.
  {
    styles.length = 0;
    const id = 'css-gen-c';
    let version = 1;
    const loader = new KernelClientPluginLoader({
      fetcher: async () => ({
        safeMode: false,
        clients: [
          {
            id,
            name: id,
            version: '1.0.0',
            clientEntry: 'client.tsx',
            bundleHash: `h${version}`,
            bundleUrl: `/css-gen-c.js?v=${version}`,
            scope: { scope: 'global' },
            config: {},
            botConfigs: {},
          },
        ],
      }),
      installModules: () => {},
      onError: () => {},
      importer: async () => {
        if (version === 1) {
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.chunk-1{color:black}');
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.chunk-2{color:white}');
        } else {
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.fresh-v2{color:teal}');
        }
        return { default: () => {} };
      },
    });

    await loader.sync();
    assert.deepEqual(liveCssFor(id), ['.chunk-1{color:black}', '.chunk-2{color:white}']);

    const strayEl = createStyleEl();
    strayEl.setAttribute('data-kernel-plugin-css', id);
    strayEl.textContent = '.stray{display:none}';
    (globalThis as any).document.head.appendChild(strayEl);

    loader.disposeAll();
    assert.deepEqual(liveCssFor(id), [], 'disposeAll must synchronously remove all plugin styles');
    assert.deepEqual(loader.getActiveIds(), []);

    version = 2;
    await loader.sync();
    assert.deepEqual(liveCssFor(id), ['.fresh-v2{color:teal}']);
    loader.disposeAll();
    assert.deepEqual(liveCssFor(id), []);
  }
});

test('KernelClientPluginLoader: drops late CSS registration with mismatched sourceUrl while keeping query versions distinct and 2-arg calls compatible', async (t) => {
  const prevDocument = (globalThis as any).document;
  const prevWindow = (globalThis as any).window;
  const styles: any[] = [];
  const createStyleEl = () => {
    const el: any = {
      textContent: '',
      attrs: {} as Record<string, string>,
      removed: false,
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      },
      remove() {
        this.removed = true;
      },
    };
    return el;
  };

  (globalThis as any).window = {
    location: {
      origin: 'http://localhost:3210',
      href: 'http://localhost:3210/chat',
    },
  };
  (globalThis as any).document = {
    head: {
      appendChild(el: any) {
        if (!styles.includes(el)) styles.push(el);
        return el;
      },
    },
    createElement: createStyleEl,
    querySelectorAll: (sel: string) => {
      const m = /data-kernel-plugin-css="([^"]+)"/.exec(sel);
      if (!m) return [];
      return styles.filter((s) => !s.removed && s.attrs['data-kernel-plugin-css'] === m[1]);
    },
  };
  t.after(() => {
    if (prevDocument === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDocument;
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  });

  const liveCssFor = (pluginId: string) =>
    styles
      .filter((s) => !s.removed && s.attrs['data-kernel-plugin-css'] === pluginId)
      .map((s) => s.textContent);

  const makeDeferred = <T = void>() => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  // Sub-case 1: gen0 module body runs while gen1 importer is parked (activeCssCapture is gen1).
  // Same pathname with different ?h= query, different pathname, and different origin must all be dropped;
  // gen1 with matching origin+path+query (even with #hash) succeeds and is the only entry cached.
  {
    styles.length = 0;
    const id = 'css-source-url-race';
    const d0ImportEntered = makeDeferred();
    const d0Import = makeDeferred();
    const d1ImportEntered = makeDeferred();
    const d1Import = makeDeferred();
    let currentHash = 'h0';
    let currentUrl = `/api/kernel-plugins/${id}/client.js?h=h0`;
    let currentConfig: Record<string, unknown> = { step: 1 };
    const evaluatedUrls = new Set<string>();

    const loader = new KernelClientPluginLoader({
      fetcher: async () => ({
        safeMode: false,
        clients: [
          {
            id,
            name: id,
            version: '1.0.0',
            clientEntry: 'client.tsx',
            bundleHash: currentHash,
            bundleUrl: currentUrl,
            scope: { scope: 'global' },
            config: currentConfig,
            botConfigs: {},
          },
        ],
      }),
      installModules: () => {},
      onError: () => {},
      importer: async (url: string) => {
        if (url.endsWith('h=h0')) {
          d0ImportEntered.resolve();
          await d0Import.promise;
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(
            id,
            '.old-from-h0{color:red}',
            `http://localhost:3210/api/kernel-plugins/${id}/client.js?h=h0`,
          );
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(
            id,
            '.wrong-path{color:brown}',
            'http://localhost:3210/api/kernel-plugins/other/client.js?h=h1',
          );
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(
            id,
            '.wrong-origin{color:gray}',
            `https://evil.example/api/kernel-plugins/${id}/client.js?h=h1`,
          );
          return { default: () => {} };
        }
        if (!evaluatedUrls.has(url)) {
          evaluatedUrls.add(url);
          d1ImportEntered.resolve();
          await d1Import.promise;
          globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(
            id,
            '.new-from-h1{color:green}',
            `http://localhost:3210/api/kernel-plugins/${id}/client.js?h=h1#frag`,
          );
        }
        return { default: () => {} };
      },
    });

    const p0 = loader.sync();
    await d0ImportEntered.promise;

    loader.disposeAll();
    currentHash = 'h1';
    currentUrl = `/api/kernel-plugins/${id}/client.js?h=h1`;
    const p1 = loader.sync();
    await d1ImportEntered.promise;

    // activeCssCapture is now gen1; release gen0 so its module body executes right now.
    d0Import.resolve();
    await p0;
    assert.deepEqual(liveCssFor(id), [], 'stale gen0 sourceUrl must be dropped even while gen1 capture is active');

    d1Import.resolve();
    await p1;
    assert.deepEqual(liveCssFor(id), ['.new-from-h1{color:green}']);

    // Config-only re-sync reuses pluginCssCache without re-evaluating module: stale CSS must stay absent.
    currentConfig = { step: 2 };
    await loader.sync();
    assert.deepEqual(liveCssFor(id), ['.new-from-h1{color:green}']);

    loader.disposeAll();
    assert.deepEqual(liveCssFor(id), []);
  }

  // Sub-case 2: query version mismatch (?v=1 vs ?v=2) rejected; hash-normalized match and bare 2-arg call accepted.
  {
    styles.length = 0;
    const id = 'css-source-url-compat';
    const loader = new KernelClientPluginLoader({
      fetcher: async () => ({
        safeMode: false,
        clients: [
          {
            id,
            name: id,
            version: '1.0.0',
            clientEntry: 'client.tsx',
            bundleHash: 'h2',
            bundleUrl: '/bundle.js?v=2',
            scope: { scope: 'global' },
            config: {},
            botConfigs: {},
          },
        ],
      }),
      installModules: () => {},
      onError: () => {},
      importer: async () => {
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(
          id,
          '.stale-v1{color:red}',
          'http://localhost:3210/bundle.js?v=1',
        );
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(
          id,
          '.matched-v2{color:blue}',
          'http://localhost:3210/bundle.js?v=2#section',
        );
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.(id, '.compat-2arg{display:flex}');
        return { default: () => {} };
      },
    });

    await loader.sync();
    assert.deepEqual(liveCssFor(id), ['.matched-v2{color:blue}', '.compat-2arg{display:flex}']);
    loader.disposeAll();
    assert.deepEqual(liveCssFor(id), []);
  }
});

// ------------------------------------------------------------------ helpers

function renderComponentTreeWithFakeHooks(fn: () => any): any {
  const R = react();
  const internals = R.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE ?? R.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED?.ReactCurrentDispatcher;
  const target = internals && 'H' in internals ? internals : null;
  const key = target ? 'H' : 'current';
  const prev = target ? target.H : internals?.current;
  const dispatcher = {
    useSyncExternalStore: (_sub: any, getSnapshot: () => any) => getSnapshot(),
    useMemo: (factory: () => any) => factory(),
  };
  if (target) target.H = dispatcher;
  else if (internals) internals.current = dispatcher;
  try {
    return fn();
  } finally {
    if (target) target[key] = prev;
    else if (internals) internals[key] = prev;
  }
}

function collectElementsOfType(node: any, type: any, out: any[] = []): any[] {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElementsOfType(child, type, out);
    return out;
  }
  if (typeof node === 'object' && 'type' in node) {
    if (node.type === type) {
      out.push(node);
    }
    if (node.props?.children) {
      collectElementsOfType(node.props.children, type, out);
    }
  }
  return out;
}
