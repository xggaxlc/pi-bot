import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();

const {
  CommandRegistry,
  PanelRegistry,
  commandRegistry,
  panelRegistry,
  resolvePluginText,
} = await importWeb<any>('plugins/workbenchRegistry');
const { WorkspacePanelDock, clampWorkspacePanelWidth } = await importWeb<any>('plugins/WorkspacePanelDock');
const { KernelClientPluginLoader } = await importWeb<any>('plugins/clientLoader');
const { ChatHeaderBar } = await importWeb<any>('features/chat/area/ChatHeaderBar');
const { CommandPalette } = await importWeb<any>('shell/CommandPalette');
const { ErrorBoundary } = await importWeb<any>('components/ErrorBoundary');

const BOT: any = {
  id: 'bot-a',
  name: 'Alpha',
  title: '',
  avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
  createdAt: 1,
  updatedAt: 1,
};

const DummyIcon = ({ className }: { className?: string }) => h('svg', { className, 'data-dummy-icon': '1' });

test('PanelRegistry and CommandRegistry: register, scope filtering, open/close/toggle, and removePlugin', () => {
  const panels = new PanelRegistry();
  const commands = new CommandRegistry();
  let panelNotifs = 0;
  let cmdNotifs = 0;
  panels.subscribe(() => { panelNotifs += 1; });
  commands.subscribe(() => { cmdNotifs += 1; });

  const scopedP = panels.forPlugin('demo', { scope: 'selected', bots: ['bot-a'] });
  const offP = scopedP.register({
    id: 'demo-panel',
    title: () => 'Demo Panel',
    openLabel: 'Open Demo',
    closeLabel: 'Close Demo',
    icon: DummyIcon,
    component: () => h('div', null, 'panel-body'),
  });
  assert.equal(panels.list().length, 1);
  assert.equal(panels.isOpen('demo-panel'), false);
  panels.toggle('demo-panel');
  assert.equal(panels.isOpen('demo-panel'), true);
  assert.deepEqual(panels.getOpenIds(), ['demo-panel']);
  assert.equal(resolvePluginText(panels.list()[0].title), 'Demo Panel');

  // Snapshot stability
  assert.equal(panels.list(), panels.list());
  assert.equal(panels.getOpenIds(), panels.getOpenIds());

  // removePlugin closes open panels and clears registrations
  assert.equal(panels.removePlugin('demo'), 1);
  assert.equal(panels.list().length, 0);
  assert.equal(panels.isOpen('demo-panel'), false);
  offP(); // idempotent

  const scopedC = commands.forPlugin('demo', { scope: 'global' });
  scopedC.register({
    id: 'cmd-1',
    label: 'Run Demo',
    run: () => {},
  });
  assert.equal(commands.list().length, 1);
  assert.equal(commands.removePlugin('demo'), 1);
  assert.equal(commands.list().length, 0);

  assert.ok(panelNotifs > 0);
  assert.ok(cmdNotifs > 0);
});

test('WorkspacePanelDock: closed renders empty, open renders aside with resize handle and width clamp', async () => {
  const panels = new PanelRegistry();
  panels.register(
    {
      id: 'dock-test',
      title: 'Dock Test',
      icon: DummyIcon,
      component: ({ fullscreen }: { fullscreen: boolean }) =>
        h('div', { 'data-dock-body': fullscreen ? 'fs' : 'normal' }, 'hello-dock'),
    },
    'dock-plugin',
  );

  assert.equal(await renderUi(h(WorkspacePanelDock, { activeBot: BOT, conversationId: 'c1', registry: panels })), '');

  panels.open('dock-test');
  const html = await renderUi(h(WorkspacePanelDock, { activeBot: BOT, conversationId: 'c1', registry: panels }));
  assert.ok(html.includes('<aside'));
  assert.ok(html.includes('data-plugin-panel="dock-test"'));
  assert.ok(html.includes('animate-sheet-right'));
  assert.ok(html.includes('role="separator"'));
  assert.ok(html.includes('hello-dock'));

  // Width clamping sanity check
  assert.equal(clampWorkspacePanelWidth(100, 420, 0.72, 1440), 420);
  assert.equal(clampWorkspacePanelWidth(640, 420, 0.72, 1440), 640);
  assert.equal(clampWorkspacePanelWidth(2000, 420, 0.72, 1440), Math.floor(1440 * 0.72));

  // ErrorBoundary fallback renders alert cleanly without crashing sibling UI
  const boundary = new ErrorBoundary({
    title: 'Dock Test',
    fallback: (err: Error) => h('div', { role: 'alert', 'data-plugin-panel-error': 'dock-plugin' }, err.message),
  });
  boundary.state.hasError = true;
  boundary.state.error = new Error('boom');
  const errHtml = await renderUi(boundary.render());
  assert.ok(errHtml.includes('data-plugin-panel-error="dock-plugin"'));
  assert.ok(errHtml.includes('boom'));
});

test('ChatHeaderBar and CommandPalette render registered plugin panels and commands dynamically', async (t) => {
  panelRegistry.clear();
  commandRegistry.clear();
  t.after(() => {
    panelRegistry.clear();
    commandRegistry.clear();
  });

  const offPanel = panelRegistry.register(
    {
      id: 'ext-term',
      title: '终端',
      openLabel: '打开终端',
      closeLabel: '收起终端',
      description: '打开内嵌终端',
      keywords: 'terminal shell 终端',
      icon: DummyIcon,
      component: () => h('div', null, 'term'),
    },
    'terminal-plugin',
  );
  const offCmd = commandRegistry.register(
    {
      id: 'ext-ping',
      label: '执行插件自检',
      description: '运行自检指令',
      keywords: 'ping selfcheck 自检',
      run: () => {},
    },
    'terminal-plugin',
  );
  const offHiddenCmd = commandRegistry.register(
    {
      id: 'ext-hidden',
      label: '隐藏指令',
      when: () => false,
      run: () => {},
    },
    'terminal-plugin',
  );

  const headerHtml = await renderUi(
    h(ChatHeaderBar, {
      activeBot: BOT,
      unreadTotal: 0,
      turns: null,
      maxTurns: null,
      turnBudgetTight: false,
      contextTokens: null,
      contextWindow: null,
      enabledBotSchedulesCount: 0,
      runningBotSchedulesCount: 0,
      stoppableCount: 0,
      rightPanelOpen: false,
      hasRunningTasks: false,
      moreMenuOpen: true,
      onOpenMobileMenu: () => {},
      onOpenCommandPalette: () => {},
      onOpenSchedulesInspector: () => {},
      onOpenStopAll: () => {},
      onOpenConfirmReset: () => {},
      onToggleRightPanel: () => {},
    }),
  );
  assert.ok(headerHtml.includes('data-header-plugin-panel="ext-term"'));
  assert.ok(headerHtml.includes('aria-label="打开终端"'));
  assert.ok(headerHtml.includes('data-more-item="ext-term"'));

  const paletteHtml = await renderUi(
    h(CommandPalette, {
      open: true,
      onOpenChange: () => {},
      bots: [BOT],
      activeBotId: BOT.id,
      onSelectBot: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.ok(paletteHtml.includes('打开终端'));
  assert.ok(paletteHtml.includes('执行插件自检'));
  assert.equal(paletteHtml.includes('隐藏指令'), false);

  offPanel();
  offCmd();
  offHiddenCmd();

  const headerAfter = await renderUi(
    h(ChatHeaderBar, {
      activeBot: BOT,
      unreadTotal: 0,
      turns: null,
      maxTurns: null,
      turnBudgetTight: false,
      contextTokens: null,
      contextWindow: null,
      enabledBotSchedulesCount: 0,
      runningBotSchedulesCount: 0,
      stoppableCount: 0,
      rightPanelOpen: false,
      hasRunningTasks: false,
      onOpenMobileMenu: () => {},
      onOpenCommandPalette: () => {},
      onOpenSchedulesInspector: () => {},
      onOpenStopAll: () => {},
      onOpenConfirmReset: () => {},
      onToggleRightPanel: () => {},
    }),
  );
  assert.equal(headerAfter.includes('data-header-plugin-panel="'), false);
});

test('KernelClientPluginLoader manages plugin CSS style tags and removes panels/commands on dispose', async (t) => {
  const prevDoc = (globalThis as any).document;
  const styles: Array<{ attrs: Record<string, string>; textContent: string; removed: boolean }> = [];
  (globalThis as any).document = {
    head: {
      appendChild: (el: any) => { styles.push(el); },
    },
    createElement: () => {
      const el = {
        attrs: {} as Record<string, string>,
        textContent: '',
        removed: false,
        setAttribute(k: string, v: string) { this.attrs[k] = v; },
        remove() { this.removed = true; },
      };
      return el;
    },
    querySelectorAll: (sel: string) => {
      const m = /data-kernel-plugin-css="([^"]+)"/.exec(sel);
      if (!m) return [];
      return styles.filter((s) => !s.removed && s.attrs['data-kernel-plugin-css'] === m[1]);
    },
  };
  t.after(() => {
    if (prevDoc === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDoc;
  });

  const panels = new PanelRegistry();
  const commands = new CommandRegistry();
  let clientsList: any[] = [
    {
      id: 'css-demo',
      name: 'CSS Demo',
      version: '1.0.0',
      clientEntry: 'client.tsx',
      bundleHash: 'aaa111222333',
      bundleUrl: '/api/kernel-plugins/css-demo/client.js?h=aaa111222333',
      scope: { scope: 'global' },
      config: {},
      botConfigs: {},
    },
  ];
  let evalCount = 0;
  const loader = new KernelClientPluginLoader({
    panelRegistry: panels,
    commandRegistry: commands,
    installModules: () => {},
    fetcher: async () => ({ clients: clientsList, safeMode: false }),
    importer: async (url: string) => {
      // Simulate ES module caching: top-level CSS registration only runs once per URL.
      const seen = (loader as any).__seenUrls ?? ((loader as any).__seenUrls = new Set<string>());
      if (!seen.has(url)) {
        seen.add(url);
        evalCount += 1;
        const css = url.includes('bbb') ? '.css-demo{color:blue}' : '.css-demo{color:red}';
        globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__?.('css-demo', css);
      }
      return {
        default: {
          apply(ctx: any) {
            ctx.panels.register({
              id: 'css-panel',
              title: 'CSS Panel',
              icon: DummyIcon,
              component: () => null,
            });
            ctx.commands.register({
              id: 'css-cmd',
              label: 'CSS Cmd',
              run: () => {},
            });
          },
        },
      };
    },
  });

  await loader.sync();
  assert.equal(evalCount, 1);
  assert.equal(styles.filter((s) => !s.removed).length, 1);
  assert.equal(styles[0]!.attrs['data-kernel-plugin-css'], 'css-demo');
  assert.equal(styles[0]!.textContent, '.css-demo{color:red}');
  assert.equal(panels.list().length, 1);
  assert.equal(commands.list().length, 1);
  panels.open('css-panel');
  assert.equal(panels.isOpen('css-panel'), true);

  // Config change with identical bundleUrl re-mounts cached CSS
  clientsList = [{ ...clientsList[0], config: { theme: 'compact' } }];
  await loader.sync();
  assert.equal(evalCount, 1);
  const activeAfterConfig = styles.filter((s) => !s.removed);
  assert.equal(activeAfterConfig.length, 1);
  assert.equal(activeAfterConfig[0]!.textContent, '.css-demo{color:red}');

  // Removing plugin removes style tags, panels (closing them), and commands
  const savedEntry = clientsList[0];
  clientsList = [];
  await loader.sync();
  assert.equal(styles.filter((s) => !s.removed).length, 0);
  assert.equal(panels.list().length, 0);
  assert.equal(panels.isOpen('css-panel'), false);
  assert.equal(commands.list().length, 0);

  // Re-enabling same bundleUrl restores cached CSS
  clientsList = [savedEntry];
  await loader.sync();
  const activeAfterReenable = styles.filter((s) => !s.removed);
  assert.equal(activeAfterReenable.length, 1);
  assert.equal(activeAfterReenable[0]!.textContent, '.css-demo{color:red}');

  // Updating bundleUrl invalidates cache and mounts the new stylesheet
  clientsList = [
    {
      ...savedEntry,
      bundleHash: 'bbb444555666',
      bundleUrl: '/api/kernel-plugins/css-demo/client.js?h=bbb444555666',
    },
  ];
  await loader.sync();
  assert.equal(evalCount, 2);
  const activeAfterUpgrade = styles.filter((s) => !s.removed);
  assert.equal(activeAfterUpgrade.length, 1);
  assert.equal(activeAfterUpgrade[0]!.textContent, '.css-demo{color:blue}');
});


test('Registries isolate same local panel/command id across plugins on reload, dispose, and open state', () => {
  const panels = new PanelRegistry();
  const commands = new CommandRegistry();
  const scopeA = panels.forPlugin('plugin-a');
  const scopeB = panels.forPlugin('plugin-b');

  const offA1 = scopeA.register({
    id: 'shared',
    title: 'A panel v1',
    icon: DummyIcon,
    component: () => h('div', null, 'A1'),
  });
  const offA2 = scopeA.register({
    id: 'shared',
    title: 'A panel v2',
    icon: DummyIcon,
    component: () => h('div', null, 'A2'),
  });
  scopeB.register({
    id: 'shared',
    title: 'B panel',
    icon: DummyIcon,
    component: () => h('div', null, 'B'),
  });

  assert.equal(panels.list().length, 2, 'two plugins using the same local panel id must coexist');
  const titles = panels.list().map((p: any) => p.title).sort();
  assert.deepEqual(titles, ['A panel v2', 'B panel'], 'stale same-plugin disposer must not delete replacement');

  scopeA.open('shared');
  assert.equal(scopeA.isOpen('shared'), true);
  assert.equal(scopeB.isOpen('shared'), false, 'opening plugin A panel must not open plugin B same-id panel');

  // W1: when A has NO panel with this local id, A.close/toggle/isOpen must NOT touch B's same-id panel
  const offBOnly = scopeB.register({ id: 'b-only', title: 'B only', icon: DummyIcon, component: () => null });
  scopeB.open('b-only');
  scopeA.close('b-only');
  assert.equal(scopeB.isOpen('b-only'), true, 'A.close(b-only) must not close B-only panel');
  scopeA.toggle('b-only');
  assert.equal(scopeB.isOpen('b-only'), true, 'A.toggle(b-only) on missing local id must not toggle B-only panel');
  offBOnly();
  scopeB.open('shared');
  scopeA.close('shared');
  assert.equal(scopeA.isOpen('shared'), false);
  assert.equal(scopeB.isOpen('shared'), true, 'closing plugin A panel must not close plugin B same-id panel');

  offA2();
  offA1();
  assert.equal(panels.list().length, 1, 'disposing plugin A must leave plugin B panel registered');
  assert.equal(scopeB.isOpen('shared'), true, 'disposing plugin A must not close plugin B open state');

  const cmdA = commands.forPlugin('plugin-a');
  const cmdB = commands.forPlugin('plugin-b');
  const offCmdA = cmdA.register({ id: 'run', label: 'A run', run: () => {} });
  cmdB.register({ id: 'run', label: 'B run', run: () => {} });
  assert.equal(commands.list().length, 2, 'commands with same local id from two plugins must coexist');
  offCmdA();
  assert.deepEqual(commands.list().map((c) => c.label), ['B run']);
  assert.equal(commands.removePlugin('plugin-a'), 0);
  assert.equal(commands.list().length, 1);
});

test('CommandPalette survives a throwing command when() predicate and updates labels on locale change in a mounted instance', async (t) => {
  const { renderer, installMinimalDom } = await import('./helpers/web-render.js');
  const restoreDom = installMinimalDom();
  const prevMO = (globalThis as any).MutationObserver;
  (globalThis as any).MutationObserver = class {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };
  const prevDoc = (globalThis as any).document;
  prevDoc.activeElement = null;
  prevDoc.querySelectorAll = () => [];
  prevDoc.contains = () => true;
  for (const el of [prevDoc.body, prevDoc.documentElement]) {
    el.insertAdjacentElement = (_pos: string, node: any) => node;
    el.appendChild = (node: any) => node;
  }
  const origCreateElement = prevDoc.createElement;
  prevDoc.createElement = (...args: any[]) => {
    const el = origCreateElement(...args);
    if (typeof el.remove !== 'function') el.remove = () => {};
    return el;
  };
  panelRegistry.clear();
  commandRegistry.clear();
  const { setLocalePreference, resetLocaleStateForTests } = await importWeb<any>('lib/i18n');
  let tree: any;
  t.after(async () => {
    if (tree) await renderer.act(async () => { tree.unmount(); });
    resetLocaleStateForTests();
    panelRegistry.clear();
    commandRegistry.clear();
    if (prevMO === undefined) delete (globalThis as any).MutationObserver;
    else (globalThis as any).MutationObserver = prevMO;
    restoreDom();
  });

  await renderer.act(async () => { setLocalePreference('zh-Hans'); });
  panelRegistry.register(
    {
      id: 'locale-panel',
      title: () => (globalThis as any).__testCopy.title,
      openLabel: () => (globalThis as any).__testCopy.open,
      closeLabel: () => (globalThis as any).__testCopy.close,
      icon: DummyIcon,
      component: () => null,
    },
    'i18n-plugin',
  );
  commandRegistry.register(
    {
      id: 'throwing-when',
      label: 'Should not render',
      when: () => {
        throw new Error('bad predicate');
      },
      run: () => {},
    },
    'broken-plugin',
  );

  (globalThis as any).__testCopy = { title: '电脑桌面', open: '打开电脑桌面', close: '收起电脑桌面' };
  await renderer.act(async () => {
    tree = renderer.create(h(CommandPalette, {
      open: true,
      onOpenChange: () => {},
      bots: [],
      activeBotId: null,
      onSelectBot: () => {},
      onOpenSettings: () => {},
    }));
  });

  const textOf = () => JSON.stringify(tree.toJSON());
  assert.ok(textOf().includes('打开电脑桌面'), 'initial mounted palette renders Chinese open label');

  await renderer.act(async () => {
    (globalThis as any).__testCopy = { title: 'Desktop', open: 'Open Desktop', close: 'Hide Desktop' };
    setLocalePreference('en');
  });
  assert.ok(
    textOf().includes('Open Desktop'),
    'same mounted CommandPalette instance must recompute plugin label on locale change',
  );
  assert.equal(textOf().includes('Should not render'), false);
});

test('KernelClientPluginLoader cleans up CSS on apply error and disposeAll during async apply (coverage only, not a defect fix)', async (t) => {
  const prevDocument = (globalThis as any).document;
  const els: any[] = [];
  (globalThis as any).document = {
    head: { appendChild: (e: any) => { els.push(e); return e; } },
    createElement: () => {
      const e: any = {
        attrs: {} as Record<string, string>,
        textContent: '',
        setAttribute(k: string, v: string) { this.attrs[k] = v; },
        remove() { const i = els.indexOf(e); if (i >= 0) els.splice(i, 1); },
      };
      return e;
    },
    querySelectorAll: (sel: string) => {
      const m = /data-kernel-plugin-css="([^"]+)"/.exec(sel);
      return m ? els.filter((e) => e.attrs['data-kernel-plugin-css'] === m[1]) : [...els];
    },
  };
  const panels = new PanelRegistry();
  t.after(async () => {
    if (prevDocument === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDocument;
  });

  const { KernelClientPluginLoader } = await importWeb<any>('plugins/clientLoader');
  const mkLoader = (entry: any, applyFn: any) =>
    new KernelClientPluginLoader({
      panelRegistry: panels,
      fetcher: async () => ({ clients: [entry] }),
      installModules: () => {},
      onError: () => {},
      importer: async () => {
        (globalThis as any).__PI_BOT_REGISTER_PLUGIN_CSS__(entry.id, `.${entry.id} {}`);
        return { default: applyFn };
      },
    });

  els.length = 0;
  const lA = mkLoader(
    { id: 'cov-a', bundleUrl: '/cov-a.js', bundleHash: '1' },
    () => { throw new Error('apply boom'); },
  );
  await lA.sync();
  assert.equal(els.length, 0, 'CSS cleaned up when apply throws');

  els.length = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const lB = mkLoader(
    { id: 'cov-b', bundleUrl: '/cov-b.js', bundleHash: '1' },
    async (ctx: any) => {
      ctx.panels.register({ id: 'cov-panel', title: 'B', icon: DummyIcon, component: () => null });
      await gate;
    },
  );
  const syncB = lB.sync();
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && els.length === 0) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(els.length, 1);
  lB.disposeAll();
  release();
  await syncB;
  assert.equal(els.length, 0, 'CSS cleaned up when disposeAll runs during async apply');
  assert.equal(panels.list().length, 0);
});

test('KernelClientPluginLoader overlapping rounds keep newer round CSS when rounds finish in either order (coverage)', async (t) => {
  const prevDocument = (globalThis as any).document;
  const els: any[] = [];
  (globalThis as any).document = {
    head: { appendChild: (e: any) => { els.push(e); return e; } },
    createElement: () => {
      const e: any = {
        attrs: {} as Record<string, string>,
        textContent: '',
        setAttribute(k: string, v: string) { this.attrs[k] = v; },
        remove() { const i = els.indexOf(e); if (i >= 0) els.splice(i, 1); },
      };
      return e;
    },
    querySelectorAll: (sel: string) => {
      const m = /data-kernel-plugin-css="([^"]+)"/.exec(sel);
      return m ? els.filter((e) => e.attrs['data-kernel-plugin-css'] === m[1]) : [...els];
    },
  };
  t.after(async () => {
    if (prevDocument === undefined) delete (globalThis as any).document;
    else (globalThis as any).document = prevDocument;
  });

  const { KernelClientPluginLoader } = await importWeb<any>('plugins/clientLoader');
  const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
  const knownLimitationNote =
    'Known low-severity limitation on master (not changed in this PR): if an old apply() never settles, ' +
    'subsequent sync() waits behind inFlight. These tests only assert behavior once round 1 settles.';

  // Overlap case 1: old apply parked -> disposeAll -> sync same plugin -> old apply finishes later -> new CSS survives.
  {
    els.length = 0;
    let hash = '1';
    const gates: Array<() => void> = [];
    const loader = new KernelClientPluginLoader({
      fetcher: async () => ({
        clients: [{ id: 'ov1', bundleUrl: `/x?h=${hash}`, bundleHash: hash }],
      }),
      installModules: () => {},
      onError: () => {},
      importer: async (u: string) => {
        (globalThis as any).__PI_BOT_REGISTER_PLUGIN_CSS__('ov1', `.r${u.slice(-1)}`);
        return {
          default: () => {
            if (u.endsWith('h=1')) return new Promise<void>((r) => gates.push(r));
          },
        };
      },
    });
    const p1 = loader.sync();
    while (gates.length === 0) await tick(5);
    loader.disposeAll();
    hash = '2';
    const p2 = loader.sync();
    gates[0]!();
    await Promise.race([Promise.all([p1, p2]), tick(2000)]);
    await tick(10);
    assert.deepEqual(
      els.map((e) => e.textContent),
      ['.r2'],
      `old round-1 apply finishing later must not remove round-2 CSS. ${knownLimitationNote}`,
    );
  }

  // Overlap case 2: round-1 bundle download still pending at disposeAll, finishes after round 2 has loaded.
  {
    els.length = 0;
    let hash = '1';
    let releaseImport: (() => void) | undefined;
    let import1Started = false;
    const loader = new KernelClientPluginLoader({
      fetcher: async () => ({
        clients: [{ id: 'ov2', bundleUrl: `/y?h=${hash}`, bundleHash: hash }],
      }),
      installModules: () => {},
      onError: () => {},
      importer: async (u: string) => {
        const ver = u.slice(-1);
        if (ver === '1') {
          import1Started = true;
          await new Promise<void>((ok) => { releaseImport = ok; });
        }
        (globalThis as any).__PI_BOT_REGISTER_PLUGIN_CSS__('ov2', `.late-${ver}`);
        return { default: () => {} };
      },
    });
    const p1 = loader.sync();
    while (!import1Started) await tick(5);
    loader.disposeAll();
    hash = '2';
    const p2 = loader.sync();
    // release round 1 once it is allowed to finish; generation check in loader skips stale round-1 apply cleanly
    releaseImport!();
    await Promise.race([Promise.all([p1, p2]), tick(2000)]);
    await tick(20);
    assert.deepEqual(els.map((e) => e.textContent), ['.late-2']);
  }
});
