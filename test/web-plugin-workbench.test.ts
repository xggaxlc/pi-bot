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
  assert.equal(headerAfter.includes('data-header-plugin-panel="ext-term"'), false);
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
