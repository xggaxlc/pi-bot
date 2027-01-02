/**
 * 独立 UI 验收：EditBotModal 页签栏「更多」溢出收纳 + 桌面端 52rem 弹窗。
 *
 * 与实现方自带用例互补，全部**真挂载（react-test-renderer）+ 驱动交互**（点击、键盘、打开/关闭菜单、
 * 改容器宽度、跨断点切换），不是只断言 SSR 字符串或类名：
 *  - 0 / 1 / 2 / 8 个插件页签的可见与收纳划分、完整名称（不截断）、菜单项图标；
 *  - 刚好放下全部 / 差 1px 的边界（依赖实测宽度 + 4px gap）；
 *  - 打开菜单 → 点条目 → 面板激活 / 菜单关闭 / 焦点回触发器 / 触发器显示被收纳页签名称与选中态；
 *  - Esc（菜单项 / 触发器 / 根节点）、点击外部、Tab 离开、再次点触发器都能收起菜单并还焦点；
 *  - 菜单打开时点核心页签、切换 Bot、关闭弹窗再打开、窗口 resize（ResizeObserver 与 window resize 两条路径）；
 *  - 键盘方向键顺序/环绕、Home/End、触发器 Enter/Space/ArrowDown 打开并聚焦首项、菜单内上下/Home/End、
 *    激活被收纳页签后的方向键行为；
 *  - 容器宽度 0 / 容器 ref 为 null / 测量元素全为 0 时全部显示（不会全收走）；
 *  - 窄屏无触发器/菜单/测量行、tablist 横向滚动且页签 flex-none 不压缩、跨断点实时切换；
 *  - 弹窗桌面 52rem（无 44rem 残留）与移动端抽屉类完整保留；
 *  - 回归：面板始终挂载、页脚未保存提示、跨页签草稿保留并提交、aria-selected / aria-controls /
 *    aria-labelledby / roving tabindex / 同一时刻插件页签 id 只出现一次。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { installMinimalDom } from './helpers/web-render.js';
import { h, importWeb, installSsrDialogPortal, react, readWebSource, webRoot } from './helpers/web.js';

installSsrDialogPortal();

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer') as {
  act: (fn: () => void | Promise<void>) => void | Promise<void>;
  create: (element: any, options?: { createNodeMock?: (element: any) => any }) => any;
};
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { EditBotModal } = await importWeb<{ EditBotModal: any }>('components/EditBotModal');
const { EDIT_BOT_TABS } = await importWeb<{ EDIT_BOT_TABS: ReadonlyArray<{ id: string }> }>(
  'features/bot-editor/useEditBotForm',
);
const { slotRegistry } = await importWeb<{ slotRegistry: any }>('plugins/slotRegistry');

const CORE_IDS = EDIT_BOT_TABS.map((tab) => tab.id);
const CORE_TAB_IDS = CORE_IDS.map((id) => `edit-bot-tab-${id}`);
const LONG_LABEL = 'Very Long Plugin Tab Name 超长插件页签名称 That Must Stay Complete';

const makeBot = (id: string, name: string) => ({
  id,
  name,
  title: '',
  avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
  createdAt: 1,
  updatedAt: 1,
});
const BOT_A = makeBot('bot-a', 'ALPHA');
const BOT_B = makeBot('bot-b', 'BETA');
const BOT_C = makeBot('bot-c', 'GAMMA');

// ---------------------------------------------------------------------------
// 插件页签注册
// ---------------------------------------------------------------------------

const PluginIcon = ({ className }: { className?: string }) =>
  react().createElement('svg', { 'data-test-plugin-tab-icon': '1', className });

interface PluginSpec {
  id: string;
  label: string;
  shortLabel: string;
  scope?: { scope: 'global' | 'selected' | 'off'; bots?: string[]; deny?: string[] };
}

function pluginSpecs(
  count: number,
  options: { prefix?: string; labelPrefix?: string; longLabelFor?: number; scope?: PluginSpec['scope'] } = {},
): PluginSpec[] {
  const prefix = options.prefix ?? 'p';
  const labelPrefix = options.labelPrefix ?? 'Plugin Tab';
  const specs: PluginSpec[] = [];
  for (let index = 1; index <= count; index += 1) {
    specs.push({
      id: `${prefix}${index}`,
      label: options.longLabelFor === index ? LONG_LABEL : `${labelPrefix} ${index}`,
      shortLabel: `${prefix.toUpperCase()}${index}`,
      ...(options.scope ? { scope: options.scope } : {}),
    });
  }
  return specs;
}

function registerPlugins(specs: readonly PluginSpec[]): void {
  slotRegistry.clear();
  for (const spec of specs) {
    slotRegistry.registerKeyed(
      'bot.settings.tab',
      spec.id,
      (props: any) =>
        h(
          'div',
          { 'data-plugin-panel': spec.id, 'data-plugin-active': String(Boolean(props.active)) },
          `${spec.label} Panel`,
        ),
      {
        pluginId: 'test-plugin',
        meta: { id: spec.id, label: spec.label, shortLabel: spec.shortLabel, icon: PluginIcon },
        ...(spec.scope ? { scope: spec.scope } : {}),
      },
    );
  }
}

// ---------------------------------------------------------------------------
// 可变宽度的节点桩 + 最小 DOM（react-test-renderer 无布局，用 createNodeMock 提供实测宽度）
// ---------------------------------------------------------------------------

interface WidthConfig {
  container: number;
  core: Record<string, number>;
  plugins: Record<string, number>;
  trigger: number;
  nullTablist: boolean;
  focusLog: string[];
}

function makeWidthConfig(
  pluginIds: readonly string[],
  overrides: Partial<Pick<WidthConfig, 'container' | 'core' | 'plugins' | 'trigger' | 'nullTablist'>> = {},
): WidthConfig {
  return {
    container: overrides.container ?? 500,
    core: overrides.core ?? Object.fromEntries(CORE_IDS.map((id) => [id, 80])),
    plugins: overrides.plugins ?? Object.fromEntries(pluginIds.map((id) => [id, 70])),
    trigger: overrides.trigger ?? 60,
    nullTablist: overrides.nullTablist ?? false,
    focusLog: [],
  };
}

function mockNode(label: string, width: () => number, config: WidthConfig, containsInside: boolean): any {
  const node: any = {
    style: {},
    focus() {
      config.focusLog.push(label);
    },
    blur() {},
    click() {},
    contains(target: any) {
      if (target === node) return true;
      return containsInside && Boolean(target && target.__insideTabsRoot === true);
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    getAttribute() {
      return null;
    },
    setAttribute() {},
    removeAttribute() {},
    getBoundingClientRect() {
      const value = width();
      return { top: 0, left: 0, right: value, bottom: 0, width: value, height: 0 };
    },
    get clientWidth() {
      return width();
    },
    scrollIntoView() {},
  };
  return node;
}

function makeTabNodeMock(config: WidthConfig) {
  return (element: any) => {
    const props = element?.props ?? {};
    const measureKind = props['data-edit-bot-tab-measure'];
    if (measureKind) {
      const id = String(props['data-edit-bot-measure-id'] ?? 'trigger');
      const width = () => {
        if (measureKind === 'trigger') return config.trigger;
        if (measureKind === 'core') return config.core[id] ?? 0;
        return config.plugins[id] ?? 0;
      };
      return mockNode(`measure-${measureKind}-${id}`, width, config, false);
    }
    if (props['data-edit-bot-tab-row'] === 'true') {
      if (config.nullTablist) return null;
      return mockNode('tablist', () => config.container, config, false);
    }
    if (props['data-edit-bot-tabs-root'] === 'true') {
      return mockNode('tabs-root', () => 0, config, true);
    }
    if (typeof props.id === 'string' && props.id.startsWith('edit-bot-tab-')) {
      return mockNode(props.id, () => 0, config, false);
    }
    return null;
  };
}

interface InteractiveDom {
  restore: () => void;
  pointerDownCaptureHandlers: () => Array<(event: any) => void>;
  resize: { trigger: () => void; observed: () => number; disconnected: () => number };
  windowResizeHandlers: () => Array<(event: any) => void>;
  /** window 上 type==='keydown' 的监听（含 capture 标记），用于断言 window capture 拦截的注册/移除。 */
  windowKeydownListeners: () => Array<{ fn: (event: any) => void; capture: boolean }>;
  fireWindowResize: () => void;
  setDesktop: (desktop: boolean) => void;
}

function installInteractiveDom(options: { desktop?: boolean; resizeObserver?: boolean } = {}): InteractiveDom {
  const restoreMinimal = installMinimalDom();
  const g = globalThis as any;
  const win = g.window;
  const doc = g.document;
  const prevMutationObserver = g.MutationObserver;
  const prevResizeObserver = g.ResizeObserver;
  g.MutationObserver = class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
  if (doc.body) {
    doc.body.insertAdjacentElement = () => {};
    doc.body.contains = () => false;
  }
  const origCreateElement = doc.createElement;
  doc.createElement = (...args: any[]) => {
    const el = origCreateElement(...args);
    el.remove = () => {};
    el.insertAdjacentElement = () => {};
    el.contains = () => false;
    return el;
  };
  doc.querySelectorAll = () => [];
  doc.querySelector = () => null;
  doc.activeElement = doc.body;
  if (win) win.MutationObserver = g.MutationObserver;

  const documentListeners = new Map<string, Array<{ fn: (event: any) => void; capture: boolean }>>();
  doc.addEventListener = (type: string, fn: any, opts?: any) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = documentListeners.get(type) ?? [];
    list.push({ fn, capture });
    documentListeners.set(type, list);
  };
  doc.removeEventListener = (type: string, fn: any, opts?: any) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = documentListeners.get(type);
    if (!list) return;
    const index = list.findIndex((entry) => entry.fn === fn && entry.capture === capture);
    if (index >= 0) list.splice(index, 1);
  };

  // 可控 matchMedia：既能给 Radix/usePresence 提供桩，也能模拟跨 sm 断点的 change 事件。
  let desktopMatches = options.desktop !== false;
  interface MediaStub {
    media: string;
    widthQuery: boolean;
    matches: boolean;
    listeners: Set<(event: any) => void>;
    addEventListener: (type: string, fn: any) => void;
    removeEventListener: (type: string, fn: any) => void;
    addListener: (fn: any) => void;
    removeListener: (fn: any) => void;
  }
  const mediaStubs: MediaStub[] = [];
  win.matchMedia = (query: string) => {
    const widthQuery = query.includes('min-width: 640px');
    const stub: MediaStub = {
      media: query,
      widthQuery,
      matches: widthQuery ? desktopMatches : false,
      listeners: new Set(),
      addEventListener(type: string, fn: any) {
        if (type === 'change') stub.listeners.add(fn);
      },
      removeEventListener(type: string, fn: any) {
        if (type === 'change') stub.listeners.delete(fn);
      },
      addListener(fn: any) {
        stub.listeners.add(fn);
      },
      removeListener(fn: any) {
        stub.listeners.delete(fn);
      },
    };
    mediaStubs.push(stub);
    return stub;
  };
  const setDesktop = (next: boolean) => {
    desktopMatches = next;
    for (const stub of mediaStubs) {
      if (!stub.widthQuery) continue;
      stub.matches = next;
      for (const fn of Array.from(stub.listeners)) fn({ matches: next, media: stub.media });
    }
  };
  // 行间距固定 4px（对应 sm:gap-1）；组件读 computedStyle 的 columnGap/gap。
  win.getComputedStyle = () => ({
    paddingRight: '0px',
    paddingLeft: '0px',
    paddingTop: '0px',
    paddingBottom: '0px',
    overflow: 'visible',
    overflowX: 'visible',
    overflowY: 'visible',
    columnGap: '4px',
    gap: '4px',
  });

  interface WindowListenerEntry {
    fn: (event: any) => void;
    capture: boolean;
  }
  const readCapture = (opts?: any): boolean => (typeof opts === 'boolean' ? opts : Boolean(opts?.capture));
  const windowListeners = new Map<string, WindowListenerEntry[]>();
  win.addEventListener = (type: string, fn: any, opts?: any) => {
    const list = windowListeners.get(type) ?? [];
    list.push({ fn, capture: readCapture(opts) });
    windowListeners.set(type, list);
  };
  win.removeEventListener = (type: string, fn: any, opts?: any) => {
    const list = windowListeners.get(type);
    if (!list) return;
    const capture = readCapture(opts);
    const index = list.findIndex((entry) => entry.fn === fn && entry.capture === capture);
    if (index >= 0) list.splice(index, 1);
  };

  const resizeCallbacks: Array<() => void> = [];
  let resizeObserved = 0;
  let resizeDisconnected = 0;
  if (options.resizeObserver !== false) {
    g.ResizeObserver = class {
      callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
        resizeCallbacks.push(callback);
      }
      observe() {
        resizeObserved += 1;
      }
      unobserve() {}
      disconnect() {
        resizeDisconnected += 1;
      }
    };
  } else {
    delete g.ResizeObserver;
  }

  return {
    restore: () => {
      if (prevMutationObserver === undefined) delete g.MutationObserver;
      else g.MutationObserver = prevMutationObserver;
      if (prevResizeObserver === undefined) delete g.ResizeObserver;
      else g.ResizeObserver = prevResizeObserver;
      restoreMinimal();
    },
    pointerDownCaptureHandlers: () =>
      (documentListeners.get('pointerdown') ?? []).filter((entry) => entry.capture).map((entry) => entry.fn),
    resize: {
      trigger: () => {
        for (const callback of Array.from(resizeCallbacks)) callback();
      },
      observed: () => resizeObserved,
      disconnected: () => resizeDisconnected,
    },
    windowResizeHandlers: () => (windowListeners.get('resize') ?? []).map((entry) => entry.fn),
    windowKeydownListeners: () => (windowListeners.get('keydown') ?? []).map((entry) => ({ ...entry })),
    fireWindowResize: () => {
      for (const entry of (windowListeners.get('resize') ?? []).slice()) entry.fn({});
    },
    setDesktop,
  };
}

// ---------------------------------------------------------------------------
// fetch 桩 + 挂载脚手架
// ---------------------------------------------------------------------------

function jsonRes(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

interface FetchCall {
  method: string;
  url: string;
  body: any;
}

function installFetch(records: FetchCall[]): () => void {
  const prev = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    const method = String(init?.method ?? 'GET').toUpperCase();
    let body: any;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    if (method !== 'GET') records.push({ method, url, body });
    if (url.endsWith('/settings')) {
      if (method === 'PUT') return jsonRes({ ok: true });
      return jsonRes({ schema: [], defaults: {}, overrides: {} });
    }
    if (url.startsWith('/api/skills/')) {
      return jsonRes({
        counts: { private: 0, shared: 0, indexVisible: 0 },
        roots: { private: '/tmp/skills', shared: '/tmp/shared' },
        private: [],
        shared: [],
      });
    }
    if (url === '/api/security') return jsonRes({ policy: { preset: 'standard' } });
    if (url === '/api/settings') return jsonRes({ values: {} });
    if (url === '/api/plugins') return jsonRes({});
    if (url.startsWith('/api/bots/')) {
      const bot = url.includes('/bot-b') ? BOT_B : url.includes('/bot-c') ? BOT_C : BOT_A;
      return jsonRes({ ...bot, soul: 'hello', memory: { text: '', used: 0, limit: 4000 } });
    }
    return jsonRes({});
  }) as typeof fetch;
  return () => {
    globalThis.fetch = prev;
  };
}

interface MountedState {
  onOpenChange: boolean[];
  saved: number;
}

interface MountedModal {
  tree: any;
  dom: InteractiveDom;
  config: WidthConfig;
  state: MountedState;
  records: FetchCall[];
  flush: () => Promise<void>;
  rerender: (props: Record<string, any>) => Promise<void>;
  unmount: () => Promise<void>;
}

async function withMountedModal(
  config: WidthConfig,
  options: { plugins?: readonly PluginSpec[]; desktop?: boolean; resizeObserver?: boolean; bot?: any },
  fn: (mounted: MountedModal) => Promise<void>,
): Promise<void> {
  registerPlugins(options.plugins ?? []);
  const dom = installInteractiveDom({
    desktop: options.desktop !== false,
    resizeObserver: options.resizeObserver !== false,
  });
  const records: FetchCall[] = [];
  const restoreFetch = installFetch(records);
  const state: MountedState = { onOpenChange: [], saved: 0 };
  let currentProps: Record<string, any> = {
    open: true,
    onOpenChange: (next: boolean) => {
      state.onOpenChange.push(next);
    },
    bot: options.bot ?? BOT_A,
    onSaved: async () => {
      state.saved += 1;
    },
  };
  let tree: any;
  let unmounted = false;
  const unmountTree = async () => {
    if (unmounted || !tree) return;
    unmounted = true;
    await act(async () => {
      tree.unmount();
    });
  };
  const flush = async (steps = 16) => {
    await act(async () => {
      for (let index = 0; index < steps; index += 1) await Promise.resolve();
    });
  };
  try {
    await act(async () => {
      tree = create(h(EditBotModal, currentProps), { createNodeMock: makeTabNodeMock(config) });
    });
    await flush();
    const mounted: MountedModal = {
      tree,
      dom,
      config,
      state,
      records,
      flush,
      rerender: async (patch) => {
        currentProps = { ...currentProps, ...patch };
        await act(async () => {
          tree.update(h(EditBotModal, currentProps));
        });
        await flush();
      },
      unmount: unmountTree,
    };
    await fn(mounted);
    await unmountTree();
  } finally {
    await unmountTree();
    restoreFetch();
    dom.restore();
    slotRegistry.clear();
  }
}

// ---------------------------------------------------------------------------
// 查询与断言小工具
// ---------------------------------------------------------------------------

function isHost(node: any): boolean {
  return typeof node?.type === 'string';
}

function allById(tree: any, id: string): any[] {
  return tree.root.findAll((node: any) => isHost(node) && node.props.id === id);
}

function byId(tree: any, id: string): any {
  const nodes = allById(tree, id);
  assert.equal(nodes.length, 1, `期望恰好一个 #${id}，实际 ${nodes.length}`);
  return nodes[0];
}

function roleNodes(tree: any, role: string): any[] {
  return tree.root.findAll((node: any) => isHost(node) && node.props.role === role);
}

function textOf(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && Array.isArray(node.children)) return node.children.map(textOf).join('');
  return '';
}

function tabIds(tree: any): string[] {
  return roleNodes(tree, 'tab').map((node: any) => String(node.props.id));
}

function visiblePluginTabIds(tree: any): string[] {
  return tabIds(tree)
    .filter((id) => id.startsWith('edit-bot-tab-plugin-'))
    .map((id) => id.slice('edit-bot-tab-plugin-'.length));
}

function menuItemIds(tree: any): string[] {
  return roleNodes(tree, 'menuitem').map((node: any) => String(node.props.id).slice('edit-bot-tab-plugin-'.length));
}

function hasClass(node: any, cls: string): boolean {
  const className = node?.props?.className;
  return typeof className === 'string' && className.split(/\s+/).includes(cls);
}

function desktopLabelOf(tab: any): string {
  const spans = tab.findAll(
    (node: any) => isHost(node) && node.type === 'span' && hasClass(node, 'hidden') && hasClass(node, 'sm:inline'),
  );
  return spans.length === 1 ? textOf(spans[0]) : '';
}

function shortLabelOf(tab: any): string {
  const spans = tab.findAll((node: any) => isHost(node) && node.type === 'span' && hasClass(node, 'sm:hidden'));
  return spans.length === 1 ? textOf(spans[0]) : '';
}

function hasTrigger(tree: any): boolean {
  return allById(tree, 'edit-bot-tab-overflow').length > 0;
}

function triggerNode(tree: any): any {
  return byId(tree, 'edit-bot-tab-overflow');
}

function buttonsByText(tree: any, text: string): any[] {
  return tree.root.findAll((node: any) => isHost(node) && node.type === 'button' && textOf(node).trim() === text);
}

function lastFocus(config: WidthConfig): string | undefined {
  return config.focusLog[config.focusLog.length - 1];
}

function keyEvent(key: string): {
  key: string;
  prevented: number;
  stopped: number;
  preventDefault: () => void;
  stopPropagation: () => void;
} {
  const event = {
    key,
    prevented: 0,
    stopped: 0,
    preventDefault() {
      event.prevented += 1;
    },
    stopPropagation() {
      event.stopped += 1;
    },
  };
  return event;
}

async function clickNode(m: MountedModal, node: any): Promise<void> {
  await act(async () => {
    node.props.onClick();
  });
  await m.flush();
}

async function pressKey(
  m: MountedModal,
  node: any,
  key: string,
): Promise<{ key: string; prevented: number; stopped: number }> {
  const event = keyEvent(key);
  await act(async () => {
    node.props.onKeyDown(event);
  });
  await m.flush();
  return event;
}

async function openOverflowMenu(m: MountedModal): Promise<void> {
  await clickNode(m, triggerNode(m.tree));
  assert.equal(roleNodes(m.tree, 'menu').length, 1, '点击触发器应展开菜单');
  assert.equal(triggerNode(m.tree).props['aria-expanded'], true);
  const firstItem = roleNodes(m.tree, 'menuitem')[0];
  assert.ok(firstItem, '展开后的菜单应有条目');
  assert.equal(lastFocus(m.config), String(firstItem.props.id), '打开菜单后焦点落在第一项');
}

function allHostIds(tree: any): Map<string, number> {
  const counts = new Map<string, number>();
  for (const node of tree.root.findAll((n: any) => isHost(n))) {
    const id = node.props.id;
    if (typeof id === 'string') counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/** 同一时刻 `edit-bot-tab*` / `edit-bot-panel*` 的 id 一律只能出现一次（尤其插件页签 id）。 */
function assertUniqueEditBotIds(tree: any): void {
  for (const [id, count] of allHostIds(tree)) {
    if (id.startsWith('edit-bot-tab') || id.startsWith('edit-bot-panel')) {
      assert.equal(count, 1, `同一时刻 id=#${id} 只能出现一次，实际出现 ${count} 次`);
    }
  }
}

/** role=tab 的 aria-selected / aria-controls 必须完整，激活中的插件面板 aria-labelledby 必须能解析到唯一节点。 */
function assertTabAriaContract(tree: any): void {
  const counts = allHostIds(tree);
  for (const tab of roleNodes(tree, 'tab')) {
    const id = String(tab.props.id);
    assert.equal(typeof tab.props['aria-selected'], 'boolean', `#${id} 缺 aria-selected`);
    const controls = tab.props['aria-controls'];
    assert.ok(typeof controls === 'string' && controls.length > 0, `#${id} 缺 aria-controls`);
    assert.equal(counts.get(controls) ?? 0, 1, `#${id} 的 aria-controls=${controls} 应指向唯一面板`);
  }
  for (const panel of roleNodes(tree, 'tabpanel')) {
    const id = String(panel.props.id);
    const labelledBy = panel.props['aria-labelledby'];
    assert.ok(typeof labelledBy === 'string' && labelledBy.length > 0, `#${id} 缺 aria-labelledby`);
    if (panel.props.hidden === false && id.startsWith('edit-bot-panel-plugin-')) {
      assert.equal(
        counts.get(labelledBy) ?? 0,
        1,
        `激活面板 #${id} 的 aria-labelledby=${labelledBy} 在 DOM 中应恰好指向一个节点`,
      );
    }
  }
}

/** roving tabindex：同时只能有一个可 Tab 到的页签（含触发器）。 */
function assertRoving(tree: any, expectedId?: string): void {
  const stops = tree.root.findAll(
    (node: any) =>
      isHost(node) &&
      ((node.props.role === 'tab' && node.props.tabIndex === 0) ||
        (node.props.id === 'edit-bot-tab-overflow' && node.props.tabIndex === 0)),
  );
  assert.equal(
    stops.length,
    1,
    `roving tabindex 应同时只有一个可 Tab 项，实际：${stops.map((node: any) => node.props.id).join(',') || '（无）'}`,
  );
  if (expectedId) assert.equal(stops[0].props.id, expectedId, '可 Tab 项应是当前选中项');
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

test('桌面端：0 / 1 / 2 / 8 个插件页签的可见与收纳划分、完整名称不截断、菜单项带图标', async () => {
  // 0 个：只有 4 个核心页签，无触发器
  await withMountedModal(makeWidthConfig([]), { plugins: [] }, async (m) => {
    assert.deepEqual(tabIds(m.tree), CORE_TAB_IDS);
    assert.equal(hasTrigger(m.tree), false, '0 个插件页签不应渲染触发器');
    assert.equal(roleNodes(m.tree, 'menu').length, 0);
    assertRoving(m.tree, 'edit-bot-tab-basic');
    assertUniqueEditBotIds(m.tree);
    assertTabAriaContract(m.tree);
  });

  // 1 个：放得下 → 5 个页签都可见，无触发器
  await withMountedModal(makeWidthConfig(['p1'], { container: 500 }), { plugins: pluginSpecs(1) }, async (m) => {
    assert.deepEqual(tabIds(m.tree), [...CORE_TAB_IDS, 'edit-bot-tab-plugin-p1']);
    assert.equal(hasTrigger(m.tree), false);
    const p1 = byId(m.tree, 'edit-bot-tab-plugin-p1');
    assert.equal(desktopLabelOf(p1), 'Plugin Tab 1', '可见页签应显示完整名称');
    assert.ok(hasClass(p1, 'flex-none') && hasClass(p1, 'whitespace-nowrap'), '可见页签应 flex-none 且不换行');
    assert.equal(
      hasClass(p1, 'truncate') || hasClass(p1, 'flex-auto') || hasClass(p1, 'min-w-0'),
      false,
      '可见页签不应截断或被压缩',
    );
    assertUniqueEditBotIds(m.tree);
    assertTabAriaContract(m.tree);
  });

  // 2 个：第二个是超长名称，仍然完整渲染且不截断
  await withMountedModal(
    makeWidthConfig(['p1', 'p2'], { container: 1000 }),
    { plugins: pluginSpecs(2, { longLabelFor: 2 }) },
    async (m) => {
      assert.deepEqual(visiblePluginTabIds(m.tree), ['p1', 'p2']);
      assert.equal(hasTrigger(m.tree), false);
      const p2 = byId(m.tree, 'edit-bot-tab-plugin-p2');
      assert.equal(desktopLabelOf(p2), LONG_LABEL, '可见页签完整显示超长名称');
      assert.equal(hasClass(p2, 'truncate'), false, '长名称不应被 truncate 截断');
      assert.ok(hasClass(p2, 'flex-none'), '名称完整依赖 flex-none');
      assertUniqueEditBotIds(m.tree);
      assertTabAriaContract(m.tree);
    },
  );

  // 8 个：500px 容器 → 核心 4 + p1 可见，p2..p8 进「更多」菜单
  const specs = pluginSpecs(8);
  await withMountedModal(
    makeWidthConfig(
      specs.map((spec) => spec.id),
      { container: 500 },
    ),
    { plugins: specs },
    async (m) => {
      assert.deepEqual(tabIds(m.tree), [...CORE_TAB_IDS, 'edit-bot-tab-plugin-p1']);
      const trigger = triggerNode(m.tree);
      assert.equal(trigger.props['aria-haspopup'], 'menu');
      assert.equal(trigger.props['aria-expanded'], false);
      assert.equal(textOf(trigger), '更多');
      const visibleP1 = byId(m.tree, 'edit-bot-tab-plugin-p1');
      assert.equal(desktopLabelOf(visibleP1), 'Plugin Tab 1');
      assert.equal(hasClass(visibleP1, 'truncate'), false);
      assert.equal(roleNodes(m.tree, 'menu').length, 0, '初始不渲染菜单');
      for (let index = 1; index <= 8; index += 1) {
        byId(m.tree, `edit-bot-panel-plugin-p${index}`);
      }
      assertRoving(m.tree, 'edit-bot-tab-basic');
      assertUniqueEditBotIds(m.tree);
      assertTabAriaContract(m.tree);

      await openOverflowMenu(m);
      assert.deepEqual(menuItemIds(m.tree), ['p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8']);
      for (let index = 2; index <= 8; index += 1) {
        const item = byId(m.tree, `edit-bot-tab-plugin-p${index}`);
        assert.ok(textOf(item).includes(`Plugin Tab ${index}`), `菜单项应显示完整名称 Plugin Tab ${index}`);
        const icons = item.findAll((node: any) => isHost(node) && node.props['data-test-plugin-tab-icon'] === '1');
        assert.equal(icons.length, 1, `菜单项 Plugin Tab ${index} 应带图标`);
      }
      assertUniqueEditBotIds(m.tree);
      assertTabAriaContract(m.tree);
    },
  );
});

test('桌面端边界：刚好放下全部时无触发器，差 1px 就出现并只能把最后一个页签收进菜单', async () => {
  const specs = pluginSpecs(8);
  const ids = specs.map((spec) => spec.id);

  // 核心 4×80 + 插件 8×70 + 11 个 4px gap = 924，刚好放下全部
  await withMountedModal(makeWidthConfig(ids, { container: 924 }), { plugins: specs }, async (m) => {
    assert.equal(hasTrigger(m.tree), false, '924px 刚好放下全部插件页签，不应出现触发器');
    assert.equal(roleNodes(m.tree, 'tab').length, 12);
    assert.deepEqual(visiblePluginTabIds(m.tree), ids);
    assertRoving(m.tree, 'edit-bot-tab-basic');
    assertUniqueEditBotIds(m.tree);
  });

  await withMountedModal(makeWidthConfig(ids, { container: 923 }), { plugins: specs }, async (m) => {
    assert.equal(hasTrigger(m.tree), true, '923px 差 1px 就必须出现触发器');
    assert.deepEqual(visiblePluginTabIds(m.tree), ids.slice(0, 7), '只能放下前 7 个插件页签');
    assert.equal(roleNodes(m.tree, 'tab').length, 11);
    await openOverflowMenu(m);
    assert.deepEqual(menuItemIds(m.tree), ['p8']);
    assertUniqueEditBotIds(m.tree);
  });

  // 1 个插件页签：320 + 70 + 4×4 = 406 刚好放下；405 就只剩 4 个核心 + 触发器
  await withMountedModal(makeWidthConfig(['p1'], { container: 406 }), { plugins: pluginSpecs(1) }, async (m) => {
    assert.equal(hasTrigger(m.tree), false);
    assert.deepEqual(visiblePluginTabIds(m.tree), ['p1']);
  });
  await withMountedModal(makeWidthConfig(['p1'], { container: 405 }), { plugins: pluginSpecs(1) }, async (m) => {
    assert.equal(hasTrigger(m.tree), true);
    assert.deepEqual(visiblePluginTabIds(m.tree), []);
    await openOverflowMenu(m);
    assert.deepEqual(menuItemIds(m.tree), ['p1']);
  });
});

test('桌面端交互：打开菜单→点条目→面板激活/菜单关闭/焦点回触发器，激活被收纳页签显示名称与选中态', async () => {
  const specs = pluginSpecs(8);
  await withMountedModal(
    makeWidthConfig(
      specs.map((spec) => spec.id),
      { container: 500 },
    ),
    { plugins: specs },
    async (m) => {
      await openOverflowMenu(m);
      const menu = roleNodes(m.tree, 'menu')[0];
      assert.equal(menu.props.id, 'edit-bot-overflow-menu');
      assert.equal(menu.props['aria-label'], '更多页签');
      assert.equal(triggerNode(m.tree).props['aria-controls'], 'edit-bot-overflow-menu');
      assert.equal(triggerNode(m.tree).props.tabIndex, -1, '未激活被收纳页签时触发器不在 Tab 顺位');

      await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p8'));
      assert.equal(roleNodes(m.tree, 'menu').length, 0, '选择后菜单应关闭');
      const panel = byId(m.tree, 'edit-bot-panel-plugin-p8');
      assert.equal(panel.props.hidden, false, '被收纳页签的面板被激活');
      assert.equal(panel.props['aria-labelledby'], 'edit-bot-tab-plugin-p8');
      assert.equal(byId(m.tree, 'edit-bot-panel-plugin-p1').props.hidden, true, '其他插件面板仍隐藏');
      const trigger = triggerNode(m.tree);
      assert.equal(trigger.props['aria-expanded'], false);
      assert.equal(trigger.props['aria-controls'], undefined);
      assert.equal(trigger.props['data-active'], 'true', '被收纳页签激活时触发器带选中态标记');
      assert.equal(textOf(trigger), 'Plugin Tab 8', '触发器显示被收纳页签的完整名称');
      assert.ok(hasClass(trigger, 'bg-[var(--bg-elevated)]'), '触发器呈选中样式');
      assert.equal(trigger.props.tabIndex, 0);
      assert.equal(lastFocus(m.config), 'edit-bot-tab-overflow', '选择后焦点回到触发器');
      assert.equal(
        roleNodes(m.tree, 'tab').filter((node: any) => node.props['aria-selected'] === true).length,
        0,
        '激活项在菜单里时栏上不应有 aria-selected=true 的 tab',
      );
      assertRoving(m.tree, 'edit-bot-tab-overflow');
      assertUniqueEditBotIds(m.tree);
      assertTabAriaContract(m.tree);

      // 再次打开菜单：当前激活项在菜单里呈选中样式，id 仍唯一（菜单项拿 id，触发器 span 让出 id）
      await openOverflowMenu(m);
      const selectedItems = roleNodes(m.tree, 'menuitem').filter((node: any) =>
        hasClass(node, 'bg-[var(--bg-elevated)]'),
      );
      assert.deepEqual(
        selectedItems.map((node: any) => node.props.id),
        ['edit-bot-tab-plugin-p8'],
        '菜单里只有当前激活项呈选中样式',
      );
      assert.equal(triggerNode(m.tree).props['data-active'], 'true');
      assertUniqueEditBotIds(m.tree);
      assertTabAriaContract(m.tree);

      // 菜单里换选 p3：触发器名称跟着变
      await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p3'));
      assert.equal(roleNodes(m.tree, 'menu').length, 0);
      assert.equal(byId(m.tree, 'edit-bot-panel-plugin-p3').props.hidden, false);
      assert.equal(byId(m.tree, 'edit-bot-panel-plugin-p8').props.hidden, true);
      assert.equal(textOf(triggerNode(m.tree)), 'Plugin Tab 3');
      assert.equal(lastFocus(m.config), 'edit-bot-tab-overflow');
      assertUniqueEditBotIds(m.tree);

      // 点栏上可见插件页签 p1：触发器回到「更多」且不再选中
      await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p1'));
      assert.equal(byId(m.tree, 'edit-bot-tab-plugin-p1').props['aria-selected'], true);
      assert.equal(byId(m.tree, 'edit-bot-panel-plugin-p1').props.hidden, false);
      const resetTrigger = triggerNode(m.tree);
      assert.equal(textOf(resetTrigger), '更多');
      assert.equal(resetTrigger.props['data-active'], undefined);
      assert.equal(resetTrigger.props.tabIndex, -1);
      assert.equal(hasClass(resetTrigger, 'bg-[var(--bg-elevated)]'), false);
      assertRoving(m.tree, 'edit-bot-tab-plugin-p1');
      assertUniqueEditBotIds(m.tree);
      assertTabAriaContract(m.tree);
    },
  );
});

test('收起菜单：Esc（菜单项/触发器/根节点）、点击外部、Tab 离开、再次点触发器都生效且焦点归还', async () => {
  const specs = pluginSpecs(8);
  await withMountedModal(
    makeWidthConfig(
      specs.map((spec) => spec.id),
      { container: 500 },
    ),
    { plugins: specs },
    async (m) => {
      const rootNode = () =>
        m.tree.root.find((node: any) => isHost(node) && node.props['data-edit-bot-tabs-root'] === 'true');

      // 1) 菜单项上按 Esc
      await openOverflowMenu(m);
      let esc = keyEvent('Escape');
      await act(async () => {
        roleNodes(m.tree, 'menuitem')[0].props.onKeyDown(esc);
      });
      await m.flush();
      assert.equal(esc.prevented, 1);
      assert.equal(esc.stopped, 1);
      assert.equal(roleNodes(m.tree, 'menu').length, 0, '菜单项 Esc 应收起菜单');
      assert.equal(triggerNode(m.tree).props['aria-expanded'], false);
      assert.equal(lastFocus(m.config), 'edit-bot-tab-overflow', 'Esc 后焦点回到触发器');
      assertUniqueEditBotIds(m.tree);

      // 2) 触发器上按 Esc
      await openOverflowMenu(m);
      esc = keyEvent('Escape');
      await act(async () => {
        triggerNode(m.tree).props.onKeyDown(esc);
      });
      await m.flush();
      assert.equal(esc.prevented, 1);
      assert.equal(esc.stopped, 1);
      assert.equal(roleNodes(m.tree, 'menu').length, 0, '触发器 Esc 应收起菜单');
      assert.equal(lastFocus(m.config), 'edit-bot-tab-overflow');
      assertUniqueEditBotIds(m.tree);

      // 3) 根节点（冒泡）Esc
      await openOverflowMenu(m);
      esc = keyEvent('Escape');
      await act(async () => {
        rootNode().props.onKeyDown(esc);
      });
      await m.flush();
      assert.equal(esc.prevented, 1);
      assert.equal(esc.stopped, 1);
      assert.equal(roleNodes(m.tree, 'menu').length, 0);
      assert.equal(lastFocus(m.config), 'edit-bot-tab-overflow');

      // 4) Tab 离开
      await openOverflowMenu(m);
      const tabEvent = keyEvent('Tab');
      await act(async () => {
        rootNode().props.onKeyDown(tabEvent);
      });
      await m.flush();
      assert.equal(tabEvent.prevented, 0, 'Tab 不应被拦截');
      assert.equal(roleNodes(m.tree, 'menu').length, 0, 'Tab 离开应收起菜单');
      assert.equal(triggerNode(m.tree).props['aria-expanded'], false);

      // 5) 点击外部（document capture pointerdown）关菜单并还焦点；点内部不关
      await openOverflowMenu(m);
      let handlers = m.dom.pointerDownCaptureHandlers();
      assert.equal(handlers.length, 1, '菜单打开时只注册一个外部 pointerdown 监听');
      await act(async () => {
        handlers[0]({ target: { __insideTabsRoot: true } });
      });
      await m.flush();
      assert.equal(roleNodes(m.tree, 'menu').length, 1, '点击页签栏内部不关菜单');
      handlers = m.dom.pointerDownCaptureHandlers();
      await act(async () => {
        handlers[0]({ target: { __insideTabsRoot: false } });
      });
      await m.flush();
      assert.equal(roleNodes(m.tree, 'menu').length, 0, '点击外部应关菜单');
      assert.equal(triggerNode(m.tree).props['aria-expanded'], false);
      assert.equal(lastFocus(m.config), 'edit-bot-tab-overflow', '外部点击后焦点回到触发器');
      assert.equal(m.dom.pointerDownCaptureHandlers().length, 0, '关菜单后应移除 document 监听');

      // 6) 再次点击触发器切换关闭
      await openOverflowMenu(m);
      await act(async () => {
        triggerNode(m.tree).props.onClick();
      });
      await m.flush();
      assert.equal(roleNodes(m.tree, 'menu').length, 0, '再次点触发器应收起菜单');
      assert.equal(triggerNode(m.tree).props['aria-expanded'], false);
      assertUniqueEditBotIds(m.tree);
    },
  );
});

test('菜单打开时点核心页签：菜单收起、核心面板激活、触发器回到未选中态', async () => {
  const specs = pluginSpecs(8);
  await withMountedModal(
    makeWidthConfig(
      specs.map((spec) => spec.id),
      { container: 500 },
    ),
    { plugins: specs },
    async (m) => {
      await openOverflowMenu(m);
      await clickNode(m, byId(m.tree, 'edit-bot-tab-persona'));
      assert.equal(roleNodes(m.tree, 'menu').length, 0, '点核心页签应收起菜单');
      assert.equal(byId(m.tree, 'edit-bot-tab-persona').props['aria-selected'], true);
      assert.equal(byId(m.tree, 'edit-bot-panel-persona').props.hidden, false);
      assert.equal(byId(m.tree, 'edit-bot-tab-basic').props['aria-selected'], false);
      const trigger = triggerNode(m.tree);
      assert.equal(textOf(trigger), '更多');
      assert.equal(trigger.props['data-active'], undefined);
      assert.equal(trigger.props['aria-expanded'], false);
      assertRoving(m.tree, 'edit-bot-tab-persona');
      assertUniqueEditBotIds(m.tree);
      assertTabAriaContract(m.tree);
    },
  );
});

test('菜单打开时切换 Bot：按新 Bot 的插件页签重算，不残留旧 Bot 页签、不出现重复 id', async () => {
  const specsA = pluginSpecs(8, { prefix: 'p', scope: { scope: 'selected', bots: ['bot-a'] } });
  const specsB = pluginSpecs(2, { prefix: 'q', labelPrefix: 'Beta Tab', scope: { scope: 'selected', bots: ['bot-b'] } });
  const specsC = pluginSpecs(8, { prefix: 'r', labelPrefix: 'Gamma Tab', scope: { scope: 'selected', bots: ['bot-c'] } });
  const allSpecs = [...specsA, ...specsB, ...specsC];
  const config = makeWidthConfig(
    allSpecs.map((spec) => spec.id),
    { container: 500 },
  );

  await withMountedModal(config, { plugins: allSpecs, bot: BOT_A }, async (m) => {
    assert.deepEqual(visiblePluginTabIds(m.tree), ['p1']);
    await openOverflowMenu(m);
    assert.deepEqual(menuItemIds(m.tree), ['p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8']);

    // bot-a → bot-b（只有 2 个插件页签，500px 放得下）：触发器与菜单消失，不残留 bot-a 的页签
    await m.rerender({ bot: BOT_B });
    assert.equal(hasTrigger(m.tree), false, '切到不再溢出的 Bot 后触发器应消失');
    assert.equal(roleNodes(m.tree, 'menu').length, 0, '切 Bot 后菜单不应残留');
    assert.deepEqual(visiblePluginTabIds(m.tree), ['q1', 'q2']);
    assert.equal(byId(m.tree, 'edit-bot-tab-basic').props['aria-selected'], true, '切 Bot 后回到默认基础页签');
    assert.equal(allById(m.tree, 'edit-bot-panel-plugin-p1').length, 0, '旧 Bot 的插件面板应消失');
    byId(m.tree, 'edit-bot-panel-plugin-q1');
    byId(m.tree, 'edit-bot-panel-plugin-q2');
    assertUniqueEditBotIds(m.tree);
    assertTabAriaContract(m.tree);

    // bot-b → bot-a 再次溢出；打开菜单后切到 bot-c（同样溢出、但页签是 r*）：菜单只反映 bot-c，不混入旧项
    await m.rerender({ bot: BOT_A });
    assert.deepEqual(visiblePluginTabIds(m.tree), ['p1']);
    await openOverflowMenu(m);
    await m.rerender({ bot: BOT_C });
    assert.deepEqual(visiblePluginTabIds(m.tree), ['r1'], '重算按 bot-c 的页签宽度');
    assert.equal(hasTrigger(m.tree), true);
    if (roleNodes(m.tree, 'menu').length > 0) {
      assert.deepEqual(menuItemIds(m.tree), ['r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'], '菜单只能含 bot-c 的收纳页签');
    }
    for (let index = 1; index <= 8; index += 1) {
      assert.equal(allById(m.tree, `edit-bot-tab-plugin-p${index}`).length, 0, '旧 bot 的页签 id 不应残留');
    }
    byId(m.tree, 'edit-bot-panel-plugin-r1');
    assertUniqueEditBotIds(m.tree);
    assertTabAriaContract(m.tree);
  });
});

test('菜单打开时关闭弹窗再打开：菜单不残留、激活页签复位、所有状态从头开始', async () => {
  const specs = pluginSpecs(8);
  await withMountedModal(
    makeWidthConfig(
      specs.map((spec) => spec.id),
      { container: 500 },
    ),
    { plugins: specs },
    async (m) => {
      await openOverflowMenu(m);
      await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p8'));
      assert.equal(textOf(triggerNode(m.tree)), 'Plugin Tab 8');
      await openOverflowMenu(m);

      await m.rerender({ open: false });
      // DialogShell 的 usePresence 需要等退出动画计时器（DIALOG_EXIT_MS = 260ms）结束后才卸载弹窗。
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 320));
      });
      await m.flush();
      assert.equal(
        m.tree.root.findAll((node: any) => isHost(node) && node.props.role === 'dialog').length,
        0,
        '关闭弹窗后对话框应卸载',
      );

      await m.rerender({ open: true });
      assert.equal(roleNodes(m.tree, 'menu').length, 0, '重新打开弹窗不应残留菜单');
      assert.equal(triggerNode(m.tree).props['aria-expanded'], false);
      assert.equal(textOf(triggerNode(m.tree)), '更多', '重新打开弹窗后触发器回到「更多」');
      assert.equal(triggerNode(m.tree).props['data-active'], undefined);
      assert.equal(byId(m.tree, 'edit-bot-tab-basic').props['aria-selected'], true, '重新打开弹窗回到基础页签');
      assert.equal(byId(m.tree, 'edit-bot-panel-plugin-p8').props.hidden, true);
      assert.deepEqual(visiblePluginTabIds(m.tree), ['p1']);
      assertRoving(m.tree, 'edit-bot-tab-basic');
      assertUniqueEditBotIds(m.tree);
      assertTabAriaContract(m.tree);
    },
  );
});

test('窗口 resize：变宽收起菜单/触发器，变窄重算并同步触发器选中态；window resize 兜底路径也生效', async () => {
  const specs = pluginSpecs(8);
  const ids = specs.map((spec) => spec.id);
  const config = makeWidthConfig(ids, { container: 500 });
  await withMountedModal(config, { plugins: specs }, async (m) => {
    // 先点可见插件页签 p1，让它成为激活项
    await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p1'));
    assert.equal(byId(m.tree, 'edit-bot-tab-plugin-p1').props['aria-selected'], true);
    await openOverflowMenu(m);

    // 变宽到 1000：全部放得下 → 触发器与菜单消失，激活的 p1 仍在栏上选中
    config.container = 1000;
    await act(async () => {
      m.dom.resize.trigger();
    });
    await m.flush();
    assert.equal(hasTrigger(m.tree), false, '变宽后不再溢出，触发器应移除');
    assert.equal(roleNodes(m.tree, 'menu').length, 0, '溢出消失后菜单应收起');
    assert.equal(roleNodes(m.tree, 'tab').length, 12);
    assert.equal(byId(m.tree, 'edit-bot-tab-plugin-p1').props['aria-selected'], true);
    assertUniqueEditBotIds(m.tree);

    // 变窄到 400：核心 320 + 触发器 60 + 16 > 400... 恰好 396 ≤ 400，但加 p1 就放不下 → p1 被收进菜单
    config.container = 400;
    await act(async () => {
      m.dom.resize.trigger();
    });
    await m.flush();
    assert.equal(hasTrigger(m.tree), true);
    assert.deepEqual(visiblePluginTabIds(m.tree), [], '400px 下没有任何插件页签能留在栏上');
    assert.equal(roleNodes(m.tree, 'tab').length, 4);
    const trigger = triggerNode(m.tree);
    assert.equal(textOf(trigger), 'Plugin Tab 1', '正在激活的可见页签被收进菜单后，触发器显示它的名称');
    assert.equal(trigger.props['data-active'], 'true');
    assert.equal(trigger.props.tabIndex, 0);
    assertRoving(m.tree, 'edit-bot-tab-overflow');
    assertUniqueEditBotIds(m.tree);
    assertTabAriaContract(m.tree);

    // 菜单打开时再变宽：菜单随溢出消失收起，被收纳的激活页签回到栏上选中
    await openOverflowMenu(m);
    assert.deepEqual(menuItemIds(m.tree), ids);
    await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p8'));
    assert.equal(textOf(triggerNode(m.tree)), 'Plugin Tab 8');
    config.container = 1000;
    await act(async () => {
      m.dom.resize.trigger();
    });
    await m.flush();
    assert.equal(hasTrigger(m.tree), false, '变宽后触发器消失');
    assert.equal(byId(m.tree, 'edit-bot-tab-plugin-p8').props['aria-selected'], true, '重算后激活的 p8 回到栏上并保持选中');
    assert.equal(byId(m.tree, 'edit-bot-panel-plugin-p8').props.hidden, false);
    assertRoving(m.tree, 'edit-bot-tab-plugin-p8');
    assertUniqueEditBotIds(m.tree);

    await m.unmount();
    assert.ok(m.dom.resize.disconnected() >= 1, '卸载后应断开 ResizeObserver');
  });

  // 没有 ResizeObserver 时退回 window resize 监听
  const fallbackConfig = makeWidthConfig(ids, { container: 500 });
  await withMountedModal(fallbackConfig, { plugins: specs, resizeObserver: false }, async (m) => {
    assert.equal(hasTrigger(m.tree), true);
    await openOverflowMenu(m);
    assert.ok(m.dom.windowResizeHandlers().length >= 1, '无 ResizeObserver 时应注册 window resize 监听');
    fallbackConfig.container = 1000;
    await act(async () => {
      m.dom.fireWindowResize();
    });
    await m.flush();
    assert.equal(hasTrigger(m.tree), false, 'window resize 后应按新宽度重算并移除触发器');
    assert.equal(roleNodes(m.tree, 'menu').length, 0, '菜单随溢出消失收起');
    assert.equal(roleNodes(m.tree, 'tab').length, 12);
    await m.unmount();
    assert.equal(m.dom.windowResizeHandlers().length, 0, '卸载后应移除 window resize 监听');
  });
});

test('键盘：方向键顺序与环绕、Home/End、触发器 Enter/Space/ArrowDown 打开并聚焦首项、菜单内导航、收纳页签激活后的方向键', async () => {
  const specs = pluginSpecs(8);
  await withMountedModal(
    makeWidthConfig(
      specs.map((spec) => spec.id),
      { container: 500 },
    ),
    { plugins: specs },
    async (m) => {
      assert.deepEqual(tabIds(m.tree), [...CORE_TAB_IDS, 'edit-bot-tab-plugin-p1']);

      // 核心 → 可见插件 → 触发器：ArrowRight 一路走到底
      const forward: Array<[string, string]> = [
        ['edit-bot-tab-basic', 'edit-bot-tab-persona'],
        ['edit-bot-tab-persona', 'edit-bot-tab-runtime'],
        ['edit-bot-tab-runtime', 'edit-bot-tab-security'],
        ['edit-bot-tab-security', 'edit-bot-tab-plugin-p1'],
        ['edit-bot-tab-plugin-p1', 'edit-bot-tab-overflow'],
      ];
      for (const [from, to] of forward) {
        const event = await pressKey(m, byId(m.tree, from), 'ArrowRight');
        assert.equal(event.prevented, 1);
        assert.equal(lastFocus(m.config), to, `ArrowRight ${from} → ${to}`);
      }
      assert.equal(byId(m.tree, 'edit-bot-tab-plugin-p1').props['aria-selected'], true, '移到触发器不改变当前选中项');

      // 触发器上 ArrowRight 环绕回第一个核心页签
      let event = await pressKey(m, triggerNode(m.tree), 'ArrowRight');
      assert.equal(event.prevented, 1);
      assert.equal(lastFocus(m.config), 'edit-bot-tab-basic');
      assert.equal(byId(m.tree, 'edit-bot-tab-basic').props['aria-selected'], true);
      assertRoving(m.tree, 'edit-bot-tab-basic');

      // 第一个页签 ArrowLeft 环绕到最后一个 Tab 位（触发器）
      event = await pressKey(m, byId(m.tree, 'edit-bot-tab-basic'), 'ArrowLeft');
      assert.equal(event.prevented, 1);
      assert.equal(lastFocus(m.config), 'edit-bot-tab-overflow', '首项 ArrowLeft 环绕到触发器');

      // End → 触发器；Home → 第一个核心页签
      event = await pressKey(m, byId(m.tree, 'edit-bot-tab-basic'), 'End');
      assert.equal(lastFocus(m.config), 'edit-bot-tab-overflow');
      event = await pressKey(m, triggerNode(m.tree), 'Home');
      assert.equal(lastFocus(m.config), 'edit-bot-tab-basic');
      assert.equal(byId(m.tree, 'edit-bot-tab-basic').props['aria-selected'], true);

      // 可见插件页签上的 Home 回到核心首项
      await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p1'));
      event = await pressKey(m, byId(m.tree, 'edit-bot-tab-plugin-p1'), 'Home');
      assert.equal(lastFocus(m.config), 'edit-bot-tab-basic');

      // 触发器 Enter / Space / ArrowDown 都能打开并聚焦首项
      for (const openKey of ['Enter', ' ', 'ArrowDown']) {
        const openEvent = await pressKey(m, triggerNode(m.tree), openKey);
        assert.equal(openEvent.prevented, 1);
        assert.equal(openEvent.stopped, 1);
        assert.equal(roleNodes(m.tree, 'menu').length, 1, `${JSON.stringify(openKey)} 应打开菜单`);
        assert.equal(lastFocus(m.config), 'edit-bot-tab-plugin-p2', '打开后聚焦菜单首项');
        const closeEvent = await pressKey(m, roleNodes(m.tree, 'menuitem')[0], 'Escape');
        assert.equal(closeEvent.prevented, 1);
        assert.equal(roleNodes(m.tree, 'menu').length, 0);
        assert.equal(lastFocus(m.config), 'edit-bot-tab-overflow');
      }

      // 菜单内：ArrowDown / ArrowUp / Home / End 与环绕
      await pressKey(m, triggerNode(m.tree), 'Enter');
      await pressKey(m, roleNodes(m.tree, 'menuitem')[0], 'ArrowDown');
      assert.equal(lastFocus(m.config), 'edit-bot-tab-plugin-p3');
      await pressKey(m, roleNodes(m.tree, 'menuitem')[6], 'ArrowDown');
      assert.equal(lastFocus(m.config), 'edit-bot-tab-plugin-p2', '末项 ArrowDown 环绕到首项');
      await pressKey(m, roleNodes(m.tree, 'menuitem')[0], 'ArrowUp');
      assert.equal(lastFocus(m.config), 'edit-bot-tab-plugin-p8', '首项 ArrowUp 环绕到末项');
      await pressKey(m, roleNodes(m.tree, 'menuitem')[4], 'Home');
      assert.equal(lastFocus(m.config), 'edit-bot-tab-plugin-p2');
      await pressKey(m, roleNodes(m.tree, 'menuitem')[0], 'End');
      assert.equal(lastFocus(m.config), 'edit-bot-tab-plugin-p8');

      // 用菜单把 p4 激活（被收纳页签）→ 触发器变成唯一 Tab 位
      await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p4'));
      assert.equal(textOf(triggerNode(m.tree)), 'Plugin Tab 4');
      assertRoving(m.tree, 'edit-bot-tab-overflow');

      // 激活被收纳页签后，触发器 ArrowLeft 落到最后一个可见插件页签并选中它
      event = await pressKey(m, triggerNode(m.tree), 'ArrowLeft');
      assert.equal(event.prevented, 1);
      assert.equal(lastFocus(m.config), 'edit-bot-tab-plugin-p1');
      assert.equal(byId(m.tree, 'edit-bot-tab-plugin-p1').props['aria-selected'], true);
      assert.equal(textOf(triggerNode(m.tree)), '更多', '选中可见页签后触发器回到「更多」');
      assert.equal(triggerNode(m.tree).props['data-active'], undefined);
      assertRoving(m.tree, 'edit-bot-tab-plugin-p1');

      // 可见插件页签 ArrowRight 落到触发器（只聚焦、不展开）
      event = await pressKey(m, byId(m.tree, 'edit-bot-tab-plugin-p1'), 'ArrowRight');
      assert.equal(lastFocus(m.config), 'edit-bot-tab-overflow');
      assert.equal(roleNodes(m.tree, 'menu').length, 0, '方向键移到触发器不自动展开菜单');
      assert.equal(byId(m.tree, 'edit-bot-tab-plugin-p1').props['aria-selected'], true);

      // 再次激活被收纳页签 p2，触发器 ArrowRight 环绕回第一个核心页签
      await pressKey(m, triggerNode(m.tree), 'Enter');
      await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p2'));
      assert.equal(textOf(triggerNode(m.tree)), 'Plugin Tab 2');
      event = await pressKey(m, triggerNode(m.tree), 'ArrowRight');
      assert.equal(lastFocus(m.config), 'edit-bot-tab-basic');
      assert.equal(byId(m.tree, 'edit-bot-tab-basic').props['aria-selected'], true);
      assert.equal(textOf(triggerNode(m.tree)), '更多');
      assertRoving(m.tree, 'edit-bot-tab-basic');
      assertUniqueEditBotIds(m.tree);
      assertTabAriaContract(m.tree);
    },
  );
});

test('测量容错：容器宽度为 0 / 容器 ref 为 null / 测量元素全为 0 时都保持全部页签可见且无触发器', async () => {
  const specs = pluginSpecs(8);
  const ids = specs.map((spec) => spec.id);

  // 1) 容器宽度 0（首帧 / 隐藏容器）但页签宽度正常
  await withMountedModal(makeWidthConfig(ids, { container: 0 }), { plugins: specs }, async (m) => {
    assert.equal(hasTrigger(m.tree), false, '容器宽度 0 时不应把页签收走');
    assert.equal(roleNodes(m.tree, 'tab').length, 12);
    assert.deepEqual(visiblePluginTabIds(m.tree), ids);
    assertUniqueEditBotIds(m.tree);
  });

  // 2) 容器 ref 为 null（量不到容器）
  await withMountedModal(makeWidthConfig(ids, { container: 500, nullTablist: true }), { plugins: specs }, async (m) => {
    assert.equal(hasTrigger(m.tree), false, '容器为 null 时全部显示');
    assert.equal(roleNodes(m.tree, 'tab').length, 12);
    assert.deepEqual(visiblePluginTabIds(m.tree), ids);
    assert.equal(m.dom.resize.observed(), 0, '容器为 null 时不注册 ResizeObserver');
    assertUniqueEditBotIds(m.tree);
  });

  // 3) 所有测量元素宽度为 0（测量行失效）→ 全部显示，而不是把所有页签都收走
  await withMountedModal(
    makeWidthConfig(ids, {
      container: 500,
      core: Object.fromEntries(CORE_IDS.map((id) => [id, 0])),
      plugins: Object.fromEntries(ids.map((id) => [id, 0])),
      trigger: 0,
    }),
    { plugins: specs },
    async (m) => {
      assert.equal(hasTrigger(m.tree), false, '测量值全 0 时全部显示（不全部收走）');
      assert.equal(roleNodes(m.tree, 'tab').length, 12);
      assert.deepEqual(visiblePluginTabIds(m.tree), ids);
    },
  );
});

test('窄屏（< sm）：无触发器/菜单/测量行，tablist 可横向滚动且页签 flex-none 不压缩，点页签可切换', async () => {
  const specs = pluginSpecs(8);
  await withMountedModal(
    makeWidthConfig(
      specs.map((spec) => spec.id),
      { container: 300 },
    ),
    { plugins: specs, desktop: false },
    async (m) => {
      assert.equal(hasTrigger(m.tree), false, '窄屏不出现触发器');
      assert.equal(roleNodes(m.tree, 'menu').length, 0, '窄屏没有更多菜单');
      assert.equal(roleNodes(m.tree, 'tab').length, 12, '窄屏全部页签都在横向滚动条里');
      assert.equal(
        m.tree.root.findAll(
          (node: any) => isHost(node) && node.props['data-edit-bot-tab-measure-row'] === 'true',
        ).length,
        0,
        '窄屏不渲染测量行',
      );
      const tablist = roleNodes(m.tree, 'tablist')[0];
      assert.ok(hasClass(tablist, 'overflow-x-auto'), 'tablist 应可横向滚动');
      for (const tab of roleNodes(m.tree, 'tab')) {
        assert.ok(hasClass(tab, 'flex-none'), `${tab.props.id} 应 flex-none 不被压缩`);
        assert.equal(hasClass(tab, 'flex-auto'), false, `${tab.props.id} 不应残留 flex-auto`);
        assert.equal(hasClass(tab, 'truncate'), false, `${tab.props.id} 名称不应截断`);
        assert.equal(hasClass(tab, 'min-w-0'), false, `${tab.props.id} 不应残留 min-w-0`);
      }
      const p8 = byId(m.tree, 'edit-bot-tab-plugin-p8');
      assert.equal(shortLabelOf(p8), 'P8', '窄屏显示 shortLabel');
      assert.equal(desktopLabelOf(p8), 'Plugin Tab 8');

      await clickNode(m, p8);
      assert.equal(byId(m.tree, 'edit-bot-tab-plugin-p8').props['aria-selected'], true);
      assert.equal(byId(m.tree, 'edit-bot-panel-plugin-p8').props.hidden, false);
      assertRoving(m.tree, 'edit-bot-tab-plugin-p8');
      assertUniqueEditBotIds(m.tree);
      assertTabAriaContract(m.tree);
    },
  );
});

test('跨断点 resize：窄屏 ↔ 桌面实时启用/关闭收纳，菜单随溢出消失收起，激活状态保留', async () => {
  const specs = pluginSpecs(8);
  const config = makeWidthConfig(
    specs.map((spec) => spec.id),
    { container: 300 },
  );
  await withMountedModal(config, { plugins: specs, desktop: false }, async (m) => {
    assert.equal(hasTrigger(m.tree), false);
    await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p8'));
    assert.equal(byId(m.tree, 'edit-bot-tab-plugin-p8').props['aria-selected'], true);

    // 切到桌面宽度（仍 300px 内容宽）：核心都放不下，全部插件页签进菜单，激活的 p8 由触发器承载
    await act(async () => {
      m.dom.setDesktop(true);
    });
    await m.flush();
    assert.equal(hasTrigger(m.tree), true, '切到桌面后应启用溢出收纳');
    assert.equal(
      m.tree.root.findAll(
        (node: any) => isHost(node) && node.props['data-edit-bot-tab-measure-row'] === 'true',
      ).length,
      1,
      '桌面模式渲染测量行',
    );
    assert.deepEqual(visiblePluginTabIds(m.tree), []);
    assert.equal(roleNodes(m.tree, 'tab').length, 4);
    const trigger = triggerNode(m.tree);
    assert.equal(textOf(trigger), 'Plugin Tab 8');
    assert.equal(trigger.props['data-active'], 'true');
    assert.equal(trigger.props.tabIndex, 0);
    assertRoving(m.tree, 'edit-bot-tab-overflow');

    await openOverflowMenu(m);
    assert.deepEqual(menuItemIds(m.tree), specs.map((spec) => spec.id));
    const selectedItems = roleNodes(m.tree, 'menuitem').filter((node: any) =>
      hasClass(node, 'bg-[var(--bg-elevated)]'),
    );
    assert.deepEqual(
      selectedItems.map((node: any) => node.props.id),
      ['edit-bot-tab-plugin-p8'],
    );
    assertUniqueEditBotIds(m.tree);

    // 切回窄屏：菜单收起，全部页签回到横向滚动条，p8 仍是选中的页签按钮
    await act(async () => {
      m.dom.setDesktop(false);
    });
    await m.flush();
    assert.equal(hasTrigger(m.tree), false, '切回窄屏不应有触发器');
    assert.equal(roleNodes(m.tree, 'menu').length, 0, '切回窄屏后菜单应收起');
    assert.equal(roleNodes(m.tree, 'tab').length, 12);
    assert.equal(byId(m.tree, 'edit-bot-tab-plugin-p8').props['aria-selected'], true);
    assert.equal(byId(m.tree, 'edit-bot-panel-plugin-p8').props.hidden, false);
    assertRoving(m.tree, 'edit-bot-tab-plugin-p8');
    assertUniqueEditBotIds(m.tree);
    assertTabAriaContract(m.tree);
  });
});

test('弹窗宽度：桌面 52rem、旧 44rem 无残留、移动端抽屉类完整保留', async () => {
  await withMountedModal(makeWidthConfig([]), { plugins: [] }, async (m) => {
    const dialog = m.tree.root.find((node: any) => isHost(node) && node.props.role === 'dialog');
    const className = String(dialog.props.className);
    const classList = className.split(/\s+/);
    for (const expected of [
      'max-w-[52rem]',
      'sm:w-[min(92vw,52rem)]',
      'sm:h-[min(86dvh,600px)]',
      'flex',
      'flex-col',
      'overflow-hidden',
      'overscroll-contain',
    ]) {
      assert.ok(classList.includes(expected), `弹窗缺少类 ${expected}`);
    }
    for (const expected of [
      'max-sm:top-auto',
      'max-sm:bottom-0',
      'max-sm:left-0',
      'max-sm:right-0',
      'max-sm:translate-x-0',
      'max-sm:translate-y-0',
      'max-sm:w-full',
      'max-sm:max-w-none',
      'max-sm:h-[88dvh]',
      'max-sm:max-h-[92dvh]',
      'max-sm:rounded-t-[var(--radius-xl)]',
      'max-sm:rounded-b-none',
      'max-sm:animate-sheet-bottom',
    ]) {
      assert.ok(classList.includes(expected), `移动端抽屉类缺失 ${expected}`);
    }
    assert.equal(className.includes('44rem'), false, '弹窗不应残留 44rem');
    assert.equal(JSON.stringify(m.tree.toJSON()).includes('44rem'), false, '整棵渲染树都不应出现 44rem');
    const safeAreaFooters = m.tree.root.findAll(
      (node: any) =>
        isHost(node) &&
        typeof node.props.className === 'string' &&
        node.props.className.includes('safe-area-inset-bottom'),
    );
    assert.equal(safeAreaFooters.length, 1, '底部按钮区应保留安全区 padding');
    assert.equal(
      readWebSource('components/EditBotModal.tsx').includes('44rem'),
      false,
      'EditBotModal 源码不应残留 44rem',
    );
  });
});

test('回归：面板始终挂载、页脚未保存提示、跨页签草稿保留并提交', async () => {
  const specs = pluginSpecs(8);
  await withMountedModal(
    makeWidthConfig(
      specs.map((spec) => spec.id),
      { container: 500 },
    ),
    { plugins: specs },
    async (m) => {
      // 4 个核心面板 + 8 个插件面板始终挂载
      assert.equal(roleNodes(m.tree, 'tabpanel').length, 12);
      for (let index = 1; index <= 8; index += 1) {
        assert.equal(byId(m.tree, `edit-bot-panel-plugin-p${index}`).props.hidden, true);
      }

      // 干净状态下点可见插件页签 p1：页脚是关闭按钮、无未保存提示、无保存按钮
      await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p1'));
      assert.equal(byId(m.tree, 'edit-bot-panel-plugin-p1').props.hidden, false);
      const unsavedStatuses = () =>
        roleNodes(m.tree, 'status').filter((node: any) => textOf(node).includes('其他页签有未保存的修改。'));
      assert.equal(unsavedStatuses().length, 0, '未修改时不应出现未保存提示');
      assert.ok(buttonsByText(m.tree, '关闭').length >= 1, '插件页签页脚提供关闭按钮');
      assert.equal(
        m.tree.root.findAll((node: any) => isHost(node) && node.props.form === 'edit-bot-form').length,
        0,
        '插件页签下不显示保存按钮',
      );

      // 回基础页签改名字
      await clickNode(m, byId(m.tree, 'edit-bot-tab-basic'));
      const nameInput = byId(m.tree, 'edit-bot-name');
      await act(async () => {
        nameInput.props.onChange({ target: { value: 'Renamed Bot' } });
      });
      await m.flush();
      assert.equal(byId(m.tree, 'edit-bot-name').props.value, 'Renamed Bot');

      // 通过「更多」菜单切到被收纳页签 p8：页脚提示未保存、核心表单 hidden、面板仍全挂载
      await openOverflowMenu(m);
      await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p8'));
      assert.equal(roleNodes(m.tree, 'tabpanel').length, 12, '切换后所有面板仍常驻挂载');
      assert.equal(byId(m.tree, 'edit-bot-panel-plugin-p8').props.hidden, false);
      const status = unsavedStatuses();
      assert.equal(status.length, 1, '页脚应出现未保存提示（且只有一条）');
      assert.ok(textOf(status[0]).includes('其他页签有未保存的修改。'));
      assert.equal(byId(m.tree, 'edit-bot-form').props.hidden, true, '插件页签下核心表单 hidden');
      assert.ok(buttonsByText(m.tree, '关闭').length >= 1);

      // 切回基础页签：草稿保留
      await clickNode(m, byId(m.tree, 'edit-bot-tab-basic'));
      assert.equal(byId(m.tree, 'edit-bot-name').props.value, 'Renamed Bot');
      assert.equal(byId(m.tree, 'edit-bot-form').props.hidden, false);

      // 跨页签提交：PATCH 带修改后的 name，保存后回调 onSaved 并关窗
      const submitForm = byId(m.tree, 'edit-bot-form');
      await act(async () => {
        await submitForm.props.onSubmit({ preventDefault() {} });
      });
      await m.flush();
      const patch = m.records.find((call) => call.method === 'PATCH' && call.url === '/api/bots/bot-a');
      assert.ok(patch, '提交应发出 PATCH /api/bots/bot-a');
      assert.equal(patch!.body.name, 'Renamed Bot', '跨页签修改的 name 进入提交体');
      assert.equal(patch!.body.avatar.icon, 'robot');
      assert.equal(m.state.saved, 1, '保存成功后调用 onSaved');
      assert.deepEqual(m.state.onOpenChange, [false], '保存成功后关闭弹窗');
    },
  );
});

test('window capture keydown 监听（P2-B）：菜单关 0 个 / 开 1 个 capture=true；Escape 拦截并收菜单还焦点、非 Escape 放行；关闭/溢出消失/卸载后移除', async () => {
  const specs = pluginSpecs(8);
  const config = makeWidthConfig(
    specs.map((spec) => spec.id),
    { container: 500 },
  );
  await withMountedModal(config, { plugins: specs }, async (m) => {
    const keydownListeners = () => m.dom.windowKeydownListeners();

    // 菜单关：window 上没有 keydown 监听
    assert.equal(hasTrigger(m.tree), true);
    assert.equal(keydownListeners().length, 0, '菜单关闭时不应注册 window keydown 监听');

    // 菜单开：恰好 1 个 capture=true 的监听
    await openOverflowMenu(m);
    let listeners = keydownListeners();
    assert.equal(listeners.length, 1, '菜单打开时应只注册一个 window keydown 监听');
    assert.equal(listeners[0].capture, true, '监听必须挂在 window capture 阶段（早于 Radix Dialog 的 document capture）');

    // 非 Escape 键：不 preventDefault / stopPropagation，菜单保持打开
    const other = keyEvent('ArrowDown');
    await act(async () => {
      listeners[0].fn(other);
    });
    await m.flush();
    assert.equal(other.prevented, 0, '非 Escape 键不应 preventDefault');
    assert.equal(other.stopped, 0, '非 Escape 键不应 stopPropagation');
    assert.equal(roleNodes(m.tree, 'menu').length, 1, '非 Escape 键不应收起菜单');
    assert.equal(keydownListeners().length, 1, '非 Escape 键后监听仍只有 1 个');

    // Escape：preventDefault + stopPropagation，收菜单并把焦点还给触发器
    const esc = keyEvent('Escape');
    await act(async () => {
      listeners[0].fn(esc);
    });
    await m.flush();
    assert.equal(esc.prevented, 1, 'Escape 应由 window capture 监听 preventDefault');
    assert.equal(esc.stopped, 1, 'Escape 应由 window capture 监听 stopPropagation');
    assert.equal(roleNodes(m.tree, 'menu').length, 0, 'Escape 应收起菜单');
    assert.equal(triggerNode(m.tree).props['aria-expanded'], false);
    assert.equal(lastFocus(m.config), 'edit-bot-tab-overflow', 'Escape 后焦点回到触发器');
    assert.equal(keydownListeners().length, 0, '菜单关闭后应移除 window keydown 监听');
    assertUniqueEditBotIds(m.tree);

    // 经菜单项 / 触发器 / 根节点关菜单后同样移除监听
    for (const closeVia of ['menuitem', 'trigger', 'root'] as const) {
      await openOverflowMenu(m);
      assert.equal(keydownListeners().length, 1, `菜单打开（${closeVia} 关闭场景）应注册 1 个监听`);
      if (closeVia === 'menuitem') {
        await pressKey(m, roleNodes(m.tree, 'menuitem')[0], 'Escape');
      } else if (closeVia === 'trigger') {
        await pressKey(m, triggerNode(m.tree), 'Escape');
      } else {
        const rootNode = m.tree.root.find(
          (node: any) => isHost(node) && node.props['data-edit-bot-tabs-root'] === 'true',
        );
        await pressKey(m, rootNode, 'Escape');
      }
      assert.equal(roleNodes(m.tree, 'menu').length, 0, `${closeVia} Escape 应收起菜单`);
      assert.equal(keydownListeners().length, 0, `经 ${closeVia} 关菜单后应移除 window keydown 监听`);
    }

    // 溢出消失（变宽）导致菜单被收起：监听也移除
    await openOverflowMenu(m);
    assert.equal(keydownListeners().length, 1);
    config.container = 1000;
    await act(async () => {
      m.dom.resize.trigger();
    });
    await m.flush();
    assert.equal(hasTrigger(m.tree), false, '变宽后不再溢出');
    assert.equal(roleNodes(m.tree, 'menu').length, 0);
    assert.equal(keydownListeners().length, 0, '溢出消失收起菜单后应移除 window keydown 监听');

    // 菜单打开状态下卸载：监听被移除
    config.container = 500;
    await act(async () => {
      m.dom.resize.trigger();
    });
    await m.flush();
    await openOverflowMenu(m);
    assert.equal(keydownListeners().length, 1);
    await m.unmount();
    assert.equal(keydownListeners().length, 0, '卸载后应移除 window keydown 监听');
  });
});

test('类契约（P2-A / 观察 2）：tab 焦点环 focus-visible:ring-inset；触发器标签与测量行触发器标签同类且带 9rem 上限', async () => {
  const specs = pluginSpecs(8, { longLabelFor: 8 });
  await withMountedModal(
    makeWidthConfig(
      specs.map((spec) => spec.id),
      { container: 500 },
    ),
    { plugins: specs },
    async (m) => {
      // P2-A：核心页签 / 可见插件页签 / 触发器的焦点环都画在边框内，不会被 tablist 的 overflow-x-auto 裁掉
      const ringed: any[] = [
        ...CORE_TAB_IDS.map((id) => byId(m.tree, id)),
        byId(m.tree, 'edit-bot-tab-plugin-p1'),
        triggerNode(m.tree),
      ];
      for (const node of ringed) {
        const id = String(node.props.id);
        assert.ok(hasClass(node, 'focus-visible:ring-2'), `#${id} 应有 focus-visible:ring-2 焦点环`);
        assert.ok(
          hasClass(node, 'focus-visible:ring-inset'),
          `#${id} 焦点环应画在边框内（focus-visible:ring-inset），避免被 overflow-x-auto 裁掉`,
        );
      }

      // 观察 2：触发器标签 span 与测量行触发器标签 span 必须同类（min-w-0 max-w-[9rem] truncate）
      const triggerLabelSpan = () => {
        const spans = triggerNode(m.tree).findAll((node: any) => isHost(node) && node.type === 'span');
        assert.equal(spans.length, 1, '触发器内应只有一个标签 span');
        return spans[0];
      };
      const measureTriggerLabelSpan = () => {
        const measureTrigger = m.tree.root.find(
          (node: any) => isHost(node) && node.props['data-edit-bot-tab-measure'] === 'trigger',
        );
        assert.ok(measureTrigger, '桌面端应渲染测量行的触发器');
        // findAll 会把测量行触发器自身（也是 span）算进去，这里只看它内部的标签 span
        const spans = measureTrigger.findAll(
          (node: any) => isHost(node) && node.type === 'span' && node !== measureTrigger,
        );
        assert.equal(spans.length, 1, '测量行触发器内应只有一个标签 span');
        return spans[0];
      };
      for (const cls of ['min-w-0', 'max-w-[9rem]', 'truncate']) {
        assert.ok(hasClass(triggerLabelSpan(), cls), `触发器标签缺少 ${cls}`);
        assert.ok(hasClass(measureTriggerLabelSpan(), cls), `测量行触发器标签缺少 ${cls}`);
      }
      assert.equal(
        triggerLabelSpan().props.className,
        measureTriggerLabelSpan().props.className,
        '触发器标签与测量行触发器标签必须同类，否则测量宽度与渲染宽度不一致',
      );

      // 激活被收纳的超长名页签（p8）后：触发器标签显示完整长名（截断只靠 CSS），两处标签仍同类
      await openOverflowMenu(m);
      await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p8'));
      assert.equal(roleNodes(m.tree, 'menu').length, 0);
      assert.equal(textOf(triggerNode(m.tree)), LONG_LABEL, '触发器应显示被收纳页签的完整长名');
      assert.equal(textOf(triggerLabelSpan()), LONG_LABEL);
      for (const cls of ['min-w-0', 'max-w-[9rem]', 'truncate']) {
        assert.ok(hasClass(triggerLabelSpan(), cls), `长名激活后触发器标签缺少 ${cls}`);
        assert.ok(hasClass(measureTriggerLabelSpan(), cls), `长名激活后测量行触发器标签缺少 ${cls}`);
      }
      assert.equal(
        triggerLabelSpan().props.className,
        measureTriggerLabelSpan().props.className,
        '长名激活后触发器标签与测量行触发器标签仍须同类',
      );
      assertUniqueEditBotIds(m.tree);
      assertTabAriaContract(m.tree);
    },
  );
});

test('回归 #1254：选中短标题收纳页签后测量触发器保持「更多」且固定宽度，可见页签数收敛不震荡', async () => {
  const specs: PluginSpec[] = [
    { id: 'p1', label: 'Plugin Tab 1', shortLabel: 'P1' },
    { id: 'p2', label: '短', shortLabel: '短' },
    { id: 'p3', label: 'Plugin Tab 3', shortLabel: 'P3' },
  ];
  const config = makeWidthConfig(
    specs.map((spec) => spec.id),
    {
      container: 600,
      core: Object.fromEntries(CORE_IDS.map((id) => [id, 100])),
      plugins: { p1: 90, p2: 30, p3: 90 },
      trigger: 60,
    },
  );
  await withMountedModal(config, { plugins: specs }, async (m) => {
    const getMeasureTrigger = () =>
      m.tree.root.find((node: any) => isHost(node) && node.props['data-edit-bot-tab-measure'] === 'trigger');
    const getMeasureLabel = () => {
      const mt = getMeasureTrigger();
      return textOf(mt.find((node: any) => isHost(node) && node.type === 'span' && node !== mt));
    };
    const countMeasureIcons = () =>
      getMeasureTrigger().findAll((node: any) => isHost(node) && node.props['data-test-plugin-tab-icon'] === '1').length;

    // 初始：trigger=60 → 400 + 60 + 16 + 90 + 4 = 570 ≤ 600，再加 p2(30)+4=604 > 600 → 仅 p1 可见
    assert.deepEqual(visiblePluginTabIds(m.tree), ['p1']);
    assert.equal(getMeasureLabel(), '更多');
    assert.equal(countMeasureIcons(), 0, '测量触发器不应渲染激活页签的图标');
    assert.ok(hasClass(triggerNode(m.tree), 'w-[9rem]'), '触发器应使用固定预留宽度 w-[9rem]');
    assert.ok(hasClass(getMeasureTrigger(), 'w-[9rem]'), '测量触发器应使用与触发器一致的 w-[9rem]');

    // 从菜单选中短标题页签 p2，并按测量触发器当前文本反馈宽度（「更多」60 vs 「短」48）连跑 5 轮 ResizeObserver。
    // 必须先喂入模拟宽度再触发重测、循环内不提前断言文本，否则震荡实现会在第 1 轮因文本断言提前抛错，走不到 60↔48 反馈。
    await openOverflowMenu(m);
    await clickNode(m, byId(m.tree, 'edit-bot-tab-plugin-p2'));

    const observedVisible: string[][] = [];
    for (let round = 0; round < 5; round += 1) {
      // 模拟「触发器宽度由测量行内容决定」的旧模型：若选中短标题写进测量行，这里会切到 48，引发 1 → 2 → 1 → 2 震荡。
      config.trigger = getMeasureLabel() === '更多' ? 60 : 48;
      await act(async () => {
        m.dom.resize.trigger();
      });
      await m.flush();
      observedVisible.push(visiblePluginTabIds(m.tree));
    }

    assert.deepEqual(
      observedVisible,
      Array.from({ length: 5 }, () => ['p1']),
      `选中短标题收纳页签后多轮重测应收敛在 ['p1']，不应来回切换，实际轨迹：${JSON.stringify(observedVisible)}`,
    );
    assert.equal(getMeasureLabel(), '更多', '选中短标题后测量触发器文本仍为「更多」');
    assert.equal(countMeasureIcons(), 0, '选中短标题后测量触发器仍不渲染插件图标');
    assert.ok(hasClass(getMeasureTrigger(), 'w-[9rem]'), '选中后测量触发器仍保持固定宽度 w-[9rem]');
    const trigger = triggerNode(m.tree);
    assert.equal(textOf(trigger), '短', '触发器仍显示被选中的短标题页签名称');
    assert.equal(trigger.props['data-active'], 'true');
    assert.ok(String(trigger.props['aria-label'] ?? '').includes('更多'));
    assert.ok(String(trigger.props['aria-label'] ?? '').includes('短'));
    assert.ok(hasClass(trigger, 'w-[9rem]'), '选中后触发器仍保持固定预留宽度 w-[9rem]');
    assert.equal(byId(m.tree, 'edit-bot-panel-plugin-p2').props.hidden, false);
    assertUniqueEditBotIds(m.tree);
    assertTabAriaContract(m.tree);
  });
});

test('回归 #1254 补充：9rem=144px 下窄容器全收进「更多」时选中短/其他项仍收敛，切换语言布局不跳动', async () => {
  const i18n = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');
  const specs: PluginSpec[] = [
    { id: 'p1', label: 'Plugin Tab 1', shortLabel: 'P1' },
    { id: 'p2', label: '短', shortLabel: '短' },
    { id: 'p3', label: 'Plugin Tab 3', shortLabel: 'P3' },
  ];
  const config = makeWidthConfig(
    specs.map((spec) => spec.id),
    {
      container: 600,
      core: Object.fromEntries(CORE_IDS.map((id) => [id, 100])),
      plugins: { p1: 90, p2: 30, p3: 90 },
      trigger: 144, // 对应 w-[9rem] = 9 * 16px = 144px
    },
  );
  try {
    await withMountedModal(config, { plugins: specs }, async (m) => {
      const getMeasureTrigger = () =>
        m.tree.root.find((node: any) => isHost(node) && node.props['data-edit-bot-tab-measure'] === 'trigger');
      const getMeasureLabel = () => {
        const mt = getMeasureTrigger();
        return textOf(mt.find((node: any) => isHost(node) && node.type === 'span' && node !== mt));
      };

      // triggerWidth=144 时：核心 400 + 触发器 144 + gap 16 = 560 ≤ 600，再加任一插件（90/30 + 4）都超出 → 全部收进「更多」
      assert.deepEqual(visiblePluginTabIds(m.tree), []);
      assert.ok(hasClass(triggerNode(m.tree), 'w-[9rem]'));
      assert.ok(hasClass(getMeasureTrigger(), 'w-[9rem]'));

      // 依次选中短标题 p2、其他收纳项 p3 / p1、再回到 p2（p2 同时是菜单中间项），每次连跑 3 轮 ResizeObserver
      for (const targetId of ['p2', 'p3', 'p1', 'p2']) {
        await openOverflowMenu(m);
        await clickNode(m, byId(m.tree, `edit-bot-tab-plugin-${targetId}`));
        const rounds: string[][] = [];
        for (let round = 0; round < 3; round += 1) {
          await act(async () => {
            m.dom.resize.trigger();
          });
          await m.flush();
          rounds.push(visiblePluginTabIds(m.tree));
        }
        assert.deepEqual(rounds, [[], [], []], `选中 ${targetId} 后可见插件页签应始终收敛为空`);
        const trigger = triggerNode(m.tree);
        assert.equal(trigger.props['data-active'], 'true');
        assert.equal(trigger.props.tabIndex, 0);
        assertRoving(m.tree, 'edit-bot-tab-overflow');
        assert.equal(byId(m.tree, `edit-bot-panel-plugin-${targetId}`).props.hidden, false);
        assertUniqueEditBotIds(m.tree);
        assertTabAriaContract(m.tree);
      }

      // 语言切换：en 下测量触发器显示 More、aria-label 跟随语言，9rem 固定宽度与全收纳布局不变
      await act(async () => {
        i18n.setLocalePreference('en');
      });
      await m.flush();
      assert.equal(getMeasureLabel(), 'More');
      assert.equal(textOf(triggerNode(m.tree)), '短', '触发器仍显示插件页签自身名称');
      assert.ok(String(triggerNode(m.tree).props['aria-label'] ?? '').includes('短'));
      assert.deepEqual(visiblePluginTabIds(m.tree), []);
      await act(async () => {
        m.dom.resize.trigger();
      });
      await m.flush();
      assert.deepEqual(visiblePluginTabIds(m.tree), []);
      assertUniqueEditBotIds(m.tree);
      assertTabAriaContract(m.tree);

      await act(async () => {
        i18n.setLocalePreference('zh-Hans');
      });
      await m.flush();
      assert.equal(getMeasureLabel(), '更多');
      assert.deepEqual(visiblePluginTabIds(m.tree), []);
    });
  } finally {
    await act(async () => {
      i18n.setLocalePreference('zh-Hans');
    });
  }
});

test('测量依赖含 icon 有无（P2-C）：id/label/shortLabel 不变、只去掉 icon 也触发重算', async () => {
  const specs = pluginSpecs(8);
  const config = makeWidthConfig(
    specs.map((spec) => spec.id),
    { container: 500 },
  );
  await withMountedModal(config, { plugins: specs }, async (m) => {
    // 初始 70px/页签 × 8 → 只放得下 p1，溢出触发器在
    assert.deepEqual(visiblePluginTabIds(m.tree), ['p1']);
    assert.equal(hasTrigger(m.tree), true);

    // 把测量宽度改小（若重算：4×80 + 8×10 + 11×4 = 444 ≤ 500 → 全部可见、触发器消失），
    // 但不发 resize、不动 ResizeObserver：能否重算只取决于依赖 pluginSignature。
    config.plugins = Object.fromEntries(specs.map((spec) => [spec.id, 10]));
    config.trigger = 10;
    await act(async () => {
      for (const spec of specs) {
        slotRegistry.registerKeyed(
          'bot.settings.tab',
          spec.id,
          (props: any) =>
            h(
              'div',
              { 'data-plugin-panel': spec.id, 'data-plugin-active': String(Boolean(props.active)) },
              `${spec.label} Panel`,
            ),
          {
            pluginId: 'test-plugin-no-icon',
            priority: 1,
            // 同 id / label / shortLabel，仅去掉 icon
            meta: { id: spec.id, label: spec.label, shortLabel: spec.shortLabel },
          },
        );
      }
    });
    await m.flush();
    assert.equal(
      hasTrigger(m.tree),
      false,
      'pluginSignature 应含 icon 有无：只换 icon 存在性也应触发重算（全部放得下 → 触发器消失）',
    );
    assert.deepEqual(visiblePluginTabIds(m.tree), specs.map((spec) => spec.id));
    assertUniqueEditBotIds(m.tree);
    assertTabAriaContract(m.tree);
  });
});
