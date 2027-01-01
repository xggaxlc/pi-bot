/**
 * 设置导航重构守卫：
 * - TAB_GROUPS 6 个分组，外观组内置 general+about；模型与运行含 providers/context/limits/swarm
 * - app.settings.tab 的 meta.group='appearance' 插在「通用」后、「关于」前（带 icon）；未声明 group 的进末尾「功能扩展」组
 * - 手机端第一屏是分组列表（MobileSettingsHome），详情页同级切换 ≤4 用 SegmentedControl、>4 用网格，均无横向滚动类
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-settings-nav-test-'));
process.env.PI_BOT_DATA = testDataDir;
test.after(() => {
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

import { h, importWeb, installSsrDialogPortal, renderUi } from './helpers/web.js';

installSsrDialogPortal();
// 真挂载 SettingsModal 时，后注册的 hook 优先于上面的 SSR portal shim，Dialog 走不摸布局 API 的直通替身。
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@radix-ui/react-dialog') {
      return {
        url: pathToFileURL(
          path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'renderer-dialog-stub.mjs'),
        ).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { TAB_GROUPS, TABS } = await importWeb<any>('features/settings/modal/tabs');
const { buildSettingsNavGroups, findGroupIdForEntry, normalizePluginTab } = await importWeb<any>(
  'features/settings/modal/settingsNavigation',
);
const { MobileSettingsHome, MobileSettingsSwitcher } = await importWeb<any>(
  'features/settings/modal/MobileSettingsHome',
);

const t = (key: string) => {
  const found = TABS.find((item: any) => item.labelKey === key);
  return found ? found.label : key;
};

test('TAB_GROUPS 收敛为 6 个分组，外观组内置通用与关于', () => {
  assert.equal(TAB_GROUPS.length, 6);
  assert.deepEqual(
    TAB_GROUPS.map((g: any) => g.id),
    ['appearance', 'models', 'automation', 'env', 'data', 'extensions'],
  );
  assert.deepEqual(TAB_GROUPS[0].tabIds, ['general', 'about']);
  assert.deepEqual(TAB_GROUPS[1].tabIds, ['providers', 'context', 'limits', 'swarm']);
  assert.ok(TAB_GROUPS.every((g: any) => Boolean(g.icon)));
});

test('插件 app.settings.tab 按 meta.group 归类：appearance 在通用后关于前，未声明 group 的进末尾扩展组', () => {
  const skins = normalizePluginTab(
    { key: 'app-skins', id: 'x1', meta: { id: 'app-skins', label: '主题与外观', group: 'appearance' } },
    TAB_GROUPS[0].icon,
  );
  const other = normalizePluginTab(
    { key: 'legacy-panel', id: 'x2', meta: { id: 'legacy-panel', label: '旧插件面板' } },
    TAB_GROUPS[0].icon,
  );
  const groups = buildSettingsNavGroups({
    groups: TAB_GROUPS,
    tabs: TABS,
    plugins: [other, skins],
    dirtyTabs: new Set(['limits']),
    t: t as any,
    locale: 'zh-Hans',
  });

  assert.deepEqual(
    groups.map((g: any) => g.title),
    ['通用', '模型与运行', '能力与接入', '环境与安全', '数据与用量', '功能扩展'],
  );
  const appearanceLabels = groups[0].entries.map((e: any) => e.label);
  assert.deepEqual(appearanceLabels, ['通用', '主题与外观', '关于']);
  assert.equal(groups[0].entries[1].icon, skins.icon, '插件入口带图标（默认外观组图标或 meta.icon）');
  assert.deepEqual(
    groups[5].entries.map((e: any) => e.label),
    ['扩展管理', '旧插件面板'],
    '扩展管理与插件设置页同组，管理页在前',
  );
  assert.equal(groups[1].dirty, true, 'limits 草稿未保存时模型与运行分组带未保存标记');
  assert.equal(groups[0].dirty, false);
});

test('手机第一屏分组列表与详情页切换器均无横向滚动类', async () => {
  const groups = buildSettingsNavGroups({
    groups: TAB_GROUPS,
    tabs: TABS,
    plugins: [],
    dirtyTabs: new Set(),
    t: t as any,
    locale: 'zh-Hans',
  });

  const homeHtml = await renderUi(
    h(MobileSettingsHome, { title: '平台设置', groups, onOpenGroup: () => {}, onClose: () => {} }),
  );
  assert.ok(homeHtml.includes('data-testid="settings-mobile-home"'));
  for (const g of groups) {
    assert.ok(homeHtml.includes(`settings-mobile-group-${g.id}`), `首页包含分组入口 ${g.title}`);
  }
  assert.ok(!homeHtml.includes('overflow-x-auto'), '手机首页绝不横向滚动');
  assert.ok(!homeHtml.includes('rounded-full'), '手机首页按钮与卡片不用药丸圆角');

  const four = await renderUi(
    h(MobileSettingsSwitcher, {
      label: '切换',
      group: groups[1],
      activeKey: 'providers',
      onSelectEntry: () => {},
    }),
  );
  assert.ok(four.includes('role="radiogroup"'), '≤4 个子页用 SegmentedControl');
  assert.ok(!four.includes('overflow-x-auto'), '≤4 子页切换不横滑');

  const seven = await renderUi(
    h(MobileSettingsSwitcher, {
      label: '切换',
      group: groups[2],
      activeKey: 'skills',
      onSelectEntry: () => {},
    }),
  );
  assert.ok(seven.includes('grid-cols-4'), '>4 个子页用 4 列网格');
  assert.ok(!seven.includes('overflow-x-auto'), '>4 子页切换不横滑');
});

// ---------------------------------------------------------------------------
// 真挂载 SettingsModal（模拟 App 的 store↔hash 同步回路）
// ---------------------------------------------------------------------------

test('手机端切换分组详情不被 initialTab 回声弹回列表，外部路由跳转与标题/分段保持一致', async () => {
  const { installMinimalDom, renderer } = await import('./helpers/web-render.js');
  const { react } = await import('./helpers/web.js');
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const restoreDom = installMinimalDom();
  const prevLocalStorage = (globalThis as unknown as Record<string, unknown>).localStorage;
  const memoryStore = new Map<string, string>();
  (globalThis as unknown as Record<string, unknown>).localStorage = {
    getItem: (k: string) => memoryStore.get(k) ?? null,
    setItem: (k: string, v: string) => void memoryStore.set(k, String(v)),
    removeItem: (k: string) => void memoryStore.delete(k),
    clear: () => memoryStore.clear(),
  };

  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    let body: unknown = null;
    if (url.includes('/api/bots')) body = [{ id: 'bot-1', name: 'Bot 1', model: 'p/m' }];
    else if (url.includes('/api/models')) body = [];
    else if (url.includes('/api/settings')) body = { schema: [], values: {}, sources: {}, modelCompaction: {} };
    else if (url.includes('/api/security')) body = { policy: null, presets: {} };
    else if (url.includes('/api/plugins')) body = { plugins: {} };
    else if (url.includes('/api/providers/presets')) body = [];
    else if (url.includes('/api/provider-auth')) body = { connected: false, methods: [] };
    else if (url.includes('/api/providers')) body = [];
    else if (url.includes('/api/schedules')) body = [];
    else if (url.includes('/api/skills/')) body = { shared: [], counts: { shared: 0 }, roots: {} };
    else if (url.includes('/api/kernel-plugins')) body = [];
    const ok = body !== null;
    if (!ok) body = { error: 'not stubbed' };
    const text = JSON.stringify(body);
    return {
      ok,
      status: ok ? 200 : 404,
      json: async () => body,
      text: async () => text,
    } as unknown as Response;
  }) as typeof fetch;
  const boundaryErrors: unknown[][] = [];
  const prevConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    if (String(args[0]).includes('[ErrorBoundary caught error]')) boundaryErrors.push(args);
    else prevConsoleError(...args);
  };

  const { SettingsModal } = await importWeb<{ SettingsModal: any }>('features/settings/SettingsModal');
  const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');

  // 模拟 App：settingsTab 在 null 与 TabId 之间变化（null = 关闭弹窗），open 期间 initialTab 跟随 settingsTab。
  const host: { routeTab: string | null; setRouteTab: (v: string | null) => void } = {
    routeTab: 'providers',
    setRouteTab: () => {},
  };
  let lastTabChange: string | null = null;
  const AppHarness = () => {
    const [routeTab, setRouteTab] = react().useState<string | null>('providers');
    host.routeTab = routeTab;
    host.setRouteTab = setRouteTab;
    const open = routeTab !== null;
    return h(TooltipProvider, null,
      h(SettingsModal, {
        open,
        onOpenChange: (next: boolean) => {
          if (!next) setRouteTab(null);
        },
        initialTab: (routeTab ?? 'general') as any,
        onTabChange: (tab: string) => {
          lastTabChange = tab;
          setRouteTab((prev: string | null) => (prev === null ? prev : tab));
        },
        templates: [],
      }),
    );
  };

  const tree = renderer.create(h(AppHarness));
  const allNodes = () => tree.root.findAll(() => true);
  const byTestId = (id: string) =>
    allNodes().find((n: any) => n.props?.['data-testid'] === id && typeof n.type === 'string');
  const findButtonByText = (text: string) =>
    allNodes().find(
      (n: any) =>
        typeof n.type === 'string' && n.type === 'button' && flattenText(n).includes(text),
    );
  const flattenText = (node: any): string => {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(flattenText).join('');
    if (node?.props) return flattenText(node.props.children);
    return '';
  };
  const isHomeVisible = () => Boolean(byTestId('settings-mobile-home'));

  try {
    await renderer.act(async () => {
      tree.update(h(AppHarness));
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(isHomeVisible(), false, '从 #/settings/providers 打开直接进详情页');

    // 1) 「‹ 返回」→ 一级列表
    const backBtn = findButtonByText('返回');
    assert.ok(backBtn, '详情页有「‹ 返回」按钮');
    await renderer.act(async () => {
      backBtn.props.onClick();
    });
    assert.equal(isHomeVisible(), true, '点返回回到一级分组列表');

    // 2) 点「外观与通用」→ 一次点击直达，initialTab 回写成 'general' 后也不退回列表
    const appearanceBtn = byTestId('settings-mobile-group-appearance');
    assert.ok(appearanceBtn, '首页有「外观与通用」入口');
    await renderer.act(async () => {
      appearanceBtn.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(lastTabChange, 'general', '进入外观组时 tab 切到默认项 general 并同步给路由');
    assert.equal(isHomeVisible(), false, 'initialTab 变 general 后仍停留在详情页（不闪回列表）');

    // 详情页内切到「关于」（其分段选中项与顶栏标题应同步），再连续切分组
    const switcherAbout = allNodes().find(
      (n: any) => n.props?.role === 'radio' && flattenText(n).includes('关于'),
    );
    assert.ok(switcherAbout, '外观组详情页分段切换器有「关于」');
    await renderer.act(async () => {
      switcherAbout.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(lastTabChange, 'about', '分段切换器切到关于');
    assert.equal(isHomeVisible(), false, '切到关于后仍在详情页');

    // 3) 连续切换：模型与运行（落在 context）→ 返回 → 能力与接入 → 返回 → 数据与用量
    const openGroupThenCheck = async (groupId: string, expectedTab: string) => {
      await renderer.act(async () => {
        const b = findButtonByText('返回');
        assert.ok(b, '当前在详情页可点返回');
        b.props.onClick();
      });
      assert.equal(isHomeVisible(), true, `返回列表后准备进入 ${groupId}`);
      await renderer.act(async () => {
        const g = byTestId(`settings-mobile-group-${groupId}`);
        assert.ok(g, `首页存在分组 ${groupId}`);
        g.props.onClick();
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(isHomeVisible(), false, `一次点击直达 ${groupId} 详情页`);
      assert.equal(host.routeTab, expectedTab, `${groupId} 当前 tab 与路由一致`);
    };

    await openGroupThenCheck('models', 'providers');
    // 当前 tab 属于目标组时再次进入保留该项：切到 context → 返回 → 再进 models 仍在 context
    const contextRadio = allNodes().find(
      (n: any) => n.props?.role === 'radio' && flattenText(n).includes('上下文'),
    );
    assert.ok(contextRadio, '模型与运行分段有「上下文」');
    await renderer.act(async () => {
      contextRadio.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(host.routeTab, 'context');
    assert.equal(isHomeVisible(), false);
    await renderer.act(async () => {
      findButtonByText('返回')?.props.onClick();
    });
    await renderer.act(async () => {
      byTestId('settings-mobile-group-models')?.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(isHomeVisible(), false);
    assert.equal(host.routeTab, 'context', '当前 tab 属于目标组时保留当前项');

    await openGroupThenCheck('automation', 'skills');
    await openGroupThenCheck('data', 'data');

    // 4) 外部路由主动指定新 tab（如命令面板跳 usage）：跳到目标所在分组详情并显示该页
    await renderer.act(async () => {
      host.setRouteTab('usage');
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(isHomeVisible(), false, '外部路由跳转保持在详情页');
    const usageSelected = allNodes().some(
      (n: any) =>
        n.props?.role === 'radio' &&
        n.props?.['aria-checked'] === true &&
        flattenText(n).includes('用量'),
    );
    assert.ok(usageSelected, '外部跳 usage 时分段选中「用量」');

    // 5) 关闭（App 退场动画期间 SettingsModal 保持挂载、open=false）再重开 general → 按打开边沿落一级列表
    await renderer.act(async () => {
      host.setRouteTab(null);
    });
    await renderer.act(async () => {
      host.setRouteTab('general');
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(isHomeVisible(), true, '以 general 重新打开设置时落在一级列表');
    assert.deepEqual(boundaryErrors, [], '导航过程中各 Tab 内容区不应抛错触发 ErrorBoundary');
  } finally {
    console.error = prevConsoleError;
    await renderer.act(async () => {
      tree.unmount();
    });
    restoreDom();
    if (prevLocalStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevLocalStorage;
    globalThis.fetch = prevFetch;
  }
});

test('#1095 findGroupIdForEntry resolves builtin tabs, grouped plugin tabs, and ungrouped extensions plugins', () => {
  const skins = normalizePluginTab(
    { key: 'app-skins', id: 'x1', meta: { id: 'app-skins', label: '主题与外观', group: 'appearance' } },
    TAB_GROUPS[0].icon,
  );
  const other = normalizePluginTab(
    { key: 'legacy-panel', id: 'x2', meta: { id: 'legacy-panel', label: '旧插件面板' } },
    TAB_GROUPS[0].icon,
  );
  const groups = buildSettingsNavGroups({
    groups: TAB_GROUPS,
    tabs: TABS,
    plugins: [other, skins],
    dirtyTabs: new Set(),
    t: t as any,
    locale: 'zh-Hans',
  });
  assert.equal(findGroupIdForEntry(groups, { key: 'security' }), 'env');
  assert.equal(findGroupIdForEntry(groups, { key: 'providers' }), 'models');
  assert.equal(findGroupIdForEntry(groups, { key: 'plugin:app-skins' }), 'appearance');
  assert.equal(findGroupIdForEntry(groups, { key: 'plugin:legacy-panel' }), 'extensions');
  assert.equal(findGroupIdForEntry(groups, { key: 'missing' }), null);
});

test('#1095 desktop cross-group switch (builtin & plugin) syncs mobile header title and segmented switcher', async () => {
  const { installMinimalDom, renderer } = await import('./helpers/web-render.js');
  const { react } = await import('./helpers/web.js');
  const { slotRegistry } = await importWeb<{ slotRegistry: any }>('plugins');
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const restoreDom = installMinimalDom();
  const prevLocalStorage = (globalThis as unknown as Record<string, unknown>).localStorage;
  const memoryStore = new Map<string, string>();
  (globalThis as unknown as Record<string, unknown>).localStorage = {
    getItem: (k: string) => memoryStore.get(k) ?? null,
    setItem: (k: string, v: string) => void memoryStore.set(k, String(v)),
    removeItem: (k: string) => void memoryStore.delete(k),
    clear: () => memoryStore.clear(),
  };

  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    let body: unknown = null;
    if (url.includes('/api/bots')) body = [{ id: 'bot-1', name: 'Bot 1', model: 'p/m' }];
    else if (url.includes('/api/models')) body = [];
    else if (url.includes('/api/settings')) body = { schema: [], values: {}, sources: {}, modelCompaction: {} };
    else if (url.includes('/api/security')) body = { policy: null, presets: {} };
    else if (url.includes('/api/plugins')) body = { plugins: {} };
    else if (url.includes('/api/providers/presets')) body = [];
    else if (url.includes('/api/provider-auth')) body = { connected: false, methods: [] };
    else if (url.includes('/api/providers')) body = [];
    else if (url.includes('/api/schedules')) body = [];
    else if (url.includes('/api/skills/')) body = { shared: [], counts: { shared: 0 }, roots: {} };
    else if (url.includes('/api/kernel-plugins')) body = [];
    const ok = body !== null;
    const text = JSON.stringify(body ?? { error: 'not stubbed' });
    return {
      ok,
      status: ok ? 200 : 404,
      json: async () => body ?? { error: 'not stubbed' },
      text: async () => text,
    } as unknown as Response;
  }) as typeof fetch;

  slotRegistry.clear();
  slotRegistry.registerKeyed(
    'app.settings.tab',
    'app-skins',
    () => h('div', null, 'SKINS_BODY'),
    { pluginId: 'app-skins', meta: { id: 'app-skins', label: '主题与外观', group: 'appearance' } },
  );
  slotRegistry.registerKeyed(
    'app.settings.tab',
    'legacy-panel',
    () => h('div', null, 'LEGACY_BODY'),
    { pluginId: 'legacy-panel', meta: { id: 'legacy-panel', label: '旧插件面板' } },
  );

  const { SettingsModal } = await importWeb<{ SettingsModal: any }>('features/settings/SettingsModal');
  const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');

  const AppHarness = () => {
    const [routeTab, setRouteTab] = react().useState<string | null>('providers');
    return h(TooltipProvider, null,
      h(SettingsModal, {
        open: routeTab !== null,
        onOpenChange: (next: boolean) => { if (!next) setRouteTab(null); },
        initialTab: (routeTab ?? 'general') as any,
        onTabChange: (nextTab: string) => {
          setRouteTab((prev: string | null) => (prev === null ? prev : nextTab));
        },
        templates: [],
      }),
    );
  };

  const flattenText = (node: any): string => {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(flattenText).join('');
    if (node?.props) return flattenText(node.props.children);
    return '';
  };

  const tree = renderer.create(h(AppHarness));
  const allNodes = () => tree.root.findAll(() => true);
  const byTestId = (id: string) =>
    allNodes().find((n: any) => n.props?.['data-testid'] === id && typeof n.type === 'string');
  const mobileHeaderTitle = () => {
    const header = allNodes().find(
      (n: any) => typeof n.type === 'string' && n.type === 'div' && String(n.props?.className ?? '').includes('sm:hidden flex items-center justify-between h-12 px-2'),
    );
    assert.ok(header, 'mobile detail header must be mounted');
    const span = header.children.find((n: any) => n && typeof n === 'object' && n.type === 'span');
    return flattenText(span);
  };
  const mobileSwitcherContainer = () =>
    allNodes().find(
      (n: any) =>
        typeof n.type === 'string' &&
        (n.type === 'div' || n.type === 'nav') &&
        String(n.props?.className ?? '').includes('sm:hidden px-3 pt-2.5 pb-2'),
    );
  const checkedMobileRadioText = () => {
    const box = mobileSwitcherContainer();
    const radio = box?.findAll((n: any) => n.props?.role === 'radio' && n.props?.['aria-checked'] === true)[0];
    return radio ? flattenText(radio) : null;
  };
  const mobileRadioTexts = () => {
    const box = mobileSwitcherContainer();
    if (!box) return [];
    return box
      .findAll((n: any) => n.props?.role === 'radio')
      .map((n: any) => flattenText(n));
  };

  try {
    await renderer.act(async () => {
      tree.update(h(AppHarness));
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(mobileHeaderTitle(), '模型厂商');
    assert.equal(checkedMobileRadioText(), '模型厂商');

    // Cross-group desktop sidebar click: providers (models) -> security (env)
    await renderer.act(async () => {
      byTestId('settings-nav-security')?.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(mobileHeaderTitle(), '安全', 'mobile header title must sync to security');
    assert.equal(checkedMobileRadioText(), '安全', 'mobile segmented control must highlight security');
    assert.deepEqual(mobileRadioTexts(), ['远程机器', '安全'], 'mobile segmented options must match env group');

    // Cross-group desktop sidebar click to grouped plugin tab (appearance group)
    await renderer.act(async () => {
      byTestId('settings-nav-plugin:app-skins')?.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(mobileHeaderTitle(), '主题与外观', 'mobile header title must sync to grouped plugin');
    assert.equal(checkedMobileRadioText(), '主题与外观', 'mobile segmented control must highlight grouped plugin');
    assert.deepEqual(mobileRadioTexts(), ['通用', '主题与外观', '关于']);

    // Cross-group desktop sidebar click to ungrouped plugin tab (extensions group, manager page + plugin page)
    await renderer.act(async () => {
      byTestId('settings-nav-plugin:legacy-panel')?.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(mobileHeaderTitle(), '旧插件面板', 'mobile header title must sync to extensions plugin');
    assert.deepEqual(mobileRadioTexts(), ['扩展管理', '旧插件面板'], 'extensions group lists manager page and plugin pages');

    // Cross-group back to builtin tab 'data' from plugin tab
    await renderer.act(async () => {
      byTestId('settings-nav-data')?.props.onClick();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(mobileHeaderTitle(), '数据');
    assert.equal(checkedMobileRadioText(), '数据');
  } finally {
    slotRegistry.clear();
    await renderer.act(async () => {
      tree.unmount();
    });
    restoreDom();
    if (prevLocalStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevLocalStorage;
    globalThis.fetch = prevFetch;
  }
});

test('分组标题与说明文案：第一组改「通用」保留明暗说明，功能扩展说明去掉「第三方」，app-skins 与 external-mcp-tools 元信息正确', async () => {
  const { getSettingsCopy, isSettingsSectionHosted } = await importWeb<any>('features/settings/modal/settingsNavigation');
  const fsMod = await import('node:fs');
  const pathMod = await import('node:path');

  const copyZh = getSettingsCopy('zh-Hans');
  const copyHant = getSettingsCopy('zh-Hant');
  const copyEn = getSettingsCopy('en');
  assert.equal(copyZh.groupTitle('appearance', ''), '通用');
  assert.equal(copyHant.groupTitle('appearance', ''), '通用');
  assert.equal(copyEn.groupTitle('appearance', ''), 'General');
  assert.ok(copyZh.groupDesc('appearance').includes('明暗'));
  assert.ok(copyHant.groupDesc('appearance').includes('明暗'));
  assert.ok(copyEn.groupDesc('appearance').toLowerCase().includes('theme mode'));
  assert.equal(copyZh.groupDesc('extensions'), '扩展的安装启停与各扩展的设置');
  assert.equal(copyHant.groupDesc('extensions'), '擴充的安裝啟停與各擴充的設定');
  assert.equal(copyEn.groupDesc('extensions'), 'Manage extensions and their settings');

  for (const [locale, expected] of [
    ['zh-Hans', '通用'],
    ['zh-Hant', '通用'],
    ['en', 'General'],
  ] as const) {
    const coreText = fsMod.readFileSync(
      pathMod.resolve(`web/src/lib/i18n/locales/${locale}/settingsGeneral.ts`),
      'utf8',
    );
    assert.ok(
      coreText.includes(`'settings.group.appearance': '${expected}'`),
      `${locale} settings.group.appearance must be ${expected}`,
    );
  }

  assert.equal(isSettingsSectionHosted([], 'external-mcp'), false);
  assert.equal(
    isSettingsSectionHosted([{ meta: { hostedSections: ['other'] } }], 'external-mcp'),
    false,
  );
  assert.equal(
    isSettingsSectionHosted([{ meta: { hostedSections: ['external-mcp'] } }], 'external-mcp'),
    true,
  );

  // Verify app-skins registers in extensions group with a custom palette icon (not Puzzle fallback)
  const { createRequire } = await import('node:module');
  const { webRoot } = await import('./helpers/web.js');
  const { createPluginI18n } = await importWeb<{ createPluginI18n: any }>('plugins/createPluginI18n');
  const reqFromWeb = createRequire(pathMod.join(webRoot, 'package.json'));
  const { Puzzle } = reqFromWeb('lucide-react');
  const { KernelClientBundler } = await import('../src/kernel/host/client-bundler.js');
  const bundler = new KernelClientBundler();
  const evalPluginMeta = async (pluginDir: string) => {
    const compiled = await bundler.bundle(pathMod.basename(pluginDir), pathMod.resolve(pluginDir), 'client.tsx');
    assert.ok(compiled, `${pluginDir} client bundle should compile`);
    const registrations: Array<{ slot: string; key: string; meta: Record<string, any> }> = [];
    const fakeReact = reqFromWeb('react');
    const fakeJsx = reqFromWeb('react/jsx-runtime');
    const { PI_BOT_CLIENT_EXPORTS } = await import('../src/contracts/kernel-client.js');
    const fakeSdk = {
      ...Object.fromEntries(PI_BOT_CLIENT_EXPORTS.map((k) => [k, () => null])),
      defineClientPlugin: (def: any) => def,
      Button: () => null,
      Switch: () => null,
      ExternalMcpSection: () => null,
      api: async () => ({}),
      useI18n: () => ({ locale: 'zh-Hans', t: (k: string) => k }),
      createPluginI18n,
      theme: {
        DEFAULT_THEME_PRESET: 'imessage',
        THEME_STORAGE_KEY: 't',
        THEME_PRESET_STORAGE_KEY: 'tp',
        SKIN_BOOT_STORAGE_KEY: 'sb',
        registerThemePack: () => () => {},
        getRegisteredThemePacks: () => [],
        getThemePack: () => undefined,
        subscribeThemePacks: () => () => {},
        getStoredThemePreset: () => 'imessage',
        setStoredThemePreset: () => {},
        applyThemeToDocument: () => true,
        applyThemePresetToDocument: () => {},
        persistThemeBootSnapshot: () => {},
        getStoredTheme: () => 'auto',
        setStoredTheme: () => true,
        resolveIsDark: () => false,
      },
    };
    const prevModules = (globalThis as any).__PI_BOT_MODULES__;
    const prevDocument = (globalThis as any).document;
    const prevWindow = (globalThis as any).window;
    const prevMutationObserver = (globalThis as any).MutationObserver;
    (globalThis as any).MutationObserver = class {
      observe() {}
      disconnect() {}
    };
    const fakeEl = {
      dataset: {} as Record<string, string>,
      style: { setProperty: () => {}, removeProperty: () => {} },
      setAttribute: () => {},
      removeAttribute: () => {},
      getAttribute: () => null,
      hasAttribute: () => false,
      classList: { contains: () => false, add: () => {}, remove: () => {}, toggle: () => false },
      remove: () => {},
    };
    const fakeDoc = {
      documentElement: fakeEl,
      head: { appendChild: () => {}, querySelector: () => null },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ ...fakeEl }),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    (globalThis as any).document = fakeDoc;
    (globalThis as any).window = {
      document: fakeDoc,
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    };
    (globalThis as any).__PI_BOT_MODULES__ = {
      react: { ...fakeReact, default: fakeReact },
      'react/jsx-runtime': fakeJsx,
      'pi-bot/client': { default: fakeSdk, ...fakeSdk },
    };
    try {
      const dataUrl = `data:text/javascript;base64,${Buffer.from(compiled.code, 'utf8').toString('base64')}`;
      const mod = await import(dataUrl);
      const plugin = mod.default ?? mod;
      const cleanups: Array<() => void> = [];
      const ret = plugin.apply({
        pluginId: pathMod.basename(pluginDir),
        config: {},
        botConfigs: {},
        effect: (fn: () => unknown) => {
          const off = fn();
          if (typeof off === 'function') cleanups.push(off as () => void);
        },
        commands: { register: () => () => {} },
        panels: { register: () => () => {} },
        toolLabels: { register: () => () => {} },
        slots: {
          registerList: () => () => {},
          registerSingle: () => () => {},
          registerChain: () => () => {},
          registerKeyed: (slot: string, key: string, _comp: unknown, opts?: { meta?: Record<string, any> }) => {
            registrations.push({ slot, key, meta: opts?.meta ?? {} });
            return () => {};
          },
        },
      });
      if (typeof ret === 'function') cleanups.push(ret);
      for (const off of cleanups) off();
    } finally {
      if (prevModules === undefined) delete (globalThis as any).__PI_BOT_MODULES__;
      else (globalThis as any).__PI_BOT_MODULES__ = prevModules;
      if (prevDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDocument;
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
      if (prevMutationObserver === undefined) delete (globalThis as any).MutationObserver;
      else (globalThis as any).MutationObserver = prevMutationObserver;
    }
    return registrations;
  };

  const skinRegs = await evalPluginMeta('kernel-plugins/app-skins');
  const skinTab = skinRegs.find((r) => r.slot === 'app.settings.tab' && r.key === 'app-skins');
  assert.ok(skinTab, 'app-skins must register app.settings.tab');
  assert.equal(skinTab.meta.group, 'extensions');
  const normalizedSkins = normalizePluginTab(
    { key: skinTab.key, id: 's1', meta: skinTab.meta },
    TAB_GROUPS[0].icon,
    'zh-Hans',
  );
  assert.equal(normalizedSkins.group, 'extensions');
  assert.equal(normalizedSkins.icon, skinTab.meta.icon);
  assert.notEqual(normalizedSkins.icon, Puzzle, 'app-skins must preserve its palette icon, not Puzzle');
  const iconHtml = await renderUi(h(normalizedSkins.icon, { className: 'w-4 h-4' }));
  assert.ok(iconHtml.includes('M12 2C6.5 2'), 'app-skins icon should render the palette SVG');

  const mcpRegs = await evalPluginMeta('kernel-plugins/external-mcp-tools');
  const mcpTab = mcpRegs.find((r) => r.slot === 'app.settings.tab' && r.key === 'external-mcp-tools');
  assert.ok(mcpTab, 'external-mcp-tools must register app.settings.tab');
  assert.deepEqual(mcpTab.meta.hostedSections, ['external-mcp']);
  assert.equal(normalizePluginTab({ key: mcpTab.key, id: 'm1', meta: mcpTab.meta }, TAB_GROUPS[0].icon, 'zh-Hans').label, '外部 MCP 工具');
  assert.equal(normalizePluginTab({ key: mcpTab.key, id: 'm1', meta: mcpTab.meta }, TAB_GROUPS[0].icon, 'en').label, 'External MCP Tools');
});
