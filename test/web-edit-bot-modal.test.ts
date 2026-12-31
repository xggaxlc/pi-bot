/**
 * 编辑智能体弹窗（EditBotModal）分区布局、移动端适配与页签栏溢出收纳回归测试。
 *
 * 1. 四分区 tab（基础信息 / 人设与记忆 / 模型与运行 / 安全与技能）均按 WAI-ARIA tablist/tab/tabpanel 渲染；
 * 2. 所有表单面板始终挂载在 DOM（非激活面板用 `hidden` 隐藏）且 `<form noValidate>`，保证跨页签提交与校验跳转正常；
 * 3. 移动端底部抽屉（`max-sm:`）与安全区 bottom padding（`safe-area-inset-bottom`）在位；
 * 4. 桌面端弹窗 52rem；插件页签按实测宽度收纳进「更多」菜单，窄屏退化为横向滚动。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { installMinimalDom } from './helpers/web-render.js';
import { h, importWeb, installSsrDialogPortal, react, readWebSource, renderUi, webRoot } from './helpers/web.js';

installSsrDialogPortal();

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer') as {
  act: (fn: () => void | Promise<void>) => void | Promise<void>;
  create: (element: any, options?: { createNodeMock?: (element: any) => any }) => any;
};
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { EditBotModal } = await importWeb<{ EditBotModal: any }>('components/EditBotModal');
const { computeVisiblePluginTabCount } = await importWeb<{
  computeVisiblePluginTabCount: (input: {
    containerWidth: number;
    coreWidths: readonly number[];
    pluginWidths: readonly number[];
    triggerWidth: number;
    gap: number;
  }) => number;
}>('features/bot-editor/tabOverflow');
const { slotRegistry } = await importWeb<{ slotRegistry: any }>('plugins/slotRegistry');

const BOT = {
  id: 'bot-a',
  name: 'ALPHA',
  title: '',
  avatar: { icon: 'robot', color: 'emerald', shape: 'squircle' },
  createdAt: 1,
  updatedAt: 1,
};

const PluginIcon = ({ className }: { className?: string }) =>
  react().createElement('svg', { 'data-test-plugin-tab-icon': '1', className });

function registerPluginTabs(count: number): void {
  slotRegistry.clear();
  for (let index = 1; index <= count; index += 1) {
    const id = `p${index}`;
    const label = `Plugin Tab ${index}`;
    slotRegistry.registerKeyed(
      'bot.settings.tab',
      id,
      (props: any) =>
        h('div', { 'data-plugin-panel': id, 'data-plugin-active': String(Boolean(props.active)) }, `${label} Panel`),
      {
        pluginId: 'test-plugin',
        meta: { id, label, shortLabel: `P${index}`, icon: PluginIcon },
      },
    );
  }
}

interface TabWidthConfig {
  container: number;
  core: Record<string, number>;
  plugins: Record<string, number>;
  trigger: number;
  focusLog: string[];
}

function makeMockNode(label: string, width: () => number, config: TabWidthConfig, containsInside: boolean): any {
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

/** react-test-renderer 的 createNodeMock：只给页签栏相关元素返回可量宽 / 可聚焦的桩，其余交回 null。 */
function makeTabNodeMock(config: TabWidthConfig) {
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
      return makeMockNode(`measure-${measureKind}-${id}`, width, config, false);
    }
    if (props['data-edit-bot-tab-row'] === 'true') {
      return makeMockNode('tablist', () => config.container, config, false);
    }
    if (props['data-edit-bot-tabs-root'] === 'true') {
      return makeMockNode('tabs-root', () => 0, config, true);
    }
    if (typeof props.id === 'string' && props.id.startsWith('edit-bot-tab-')) {
      return makeMockNode(props.id, () => 0, config, false);
    }
    return null;
  };
}

interface InteractiveDom {
  restore: () => void;
  pointerDownCaptureHandlers: () => Array<(event: any) => void>;
}

/** 在 installMinimalDom 上补齐 Radix 与弹窗所需的桩，并记录 document 级监听（用于点击外部）。 */
function installInteractiveDom(options: { desktop?: boolean } = {}): InteractiveDom {
  const restore = installMinimalDom();
  const g = globalThis as any;
  const win = g.window;
  const doc = g.document;
  const prevMutationObserver = g.MutationObserver;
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

  const listeners = new Map<string, Array<{ fn: (event: any) => void; capture: boolean }>>();
  doc.addEventListener = (type: string, fn: any, opts?: any) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = listeners.get(type) ?? [];
    list.push({ fn, capture });
    listeners.set(type, list);
  };
  doc.removeEventListener = (type: string, fn: any, opts?: any) => {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = listeners.get(type);
    if (!list) return;
    const index = list.findIndex((entry) => entry.fn === fn && entry.capture === capture);
    if (index >= 0) list.splice(index, 1);
  };
  const desktop = options.desktop !== false;
  win.matchMedia = (query: string) => ({
    matches: desktop && query.includes('min-width'),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
  return {
    restore: () => {
      if (prevMutationObserver === undefined) delete g.MutationObserver;
      else g.MutationObserver = prevMutationObserver;
      restore();
    },
    pointerDownCaptureHandlers: () =>
      (listeners.get('pointerdown') ?? []).filter((entry) => entry.capture).map((entry) => entry.fn),
  };
}

function jsonRes(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function withModalFetch<T>(fn: () => Promise<T>): Promise<T> {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    if (url.endsWith('/settings')) return jsonRes({ schema: [], defaults: {}, overrides: {} });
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
      return jsonRes({ ...BOT, soul: 'hello', memory: { text: '', used: 0, limit: 4000 } });
    }
    return jsonRes({});
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
  }
}

async function flushUi(steps = 10): Promise<void> {
  await act(async () => {
    for (let index = 0; index < steps; index += 1) await Promise.resolve();
  });
}

async function withMountedModal(
  config: TabWidthConfig,
  pluginCount: number,
  fn: (tree: any, dom: InteractiveDom) => Promise<void>,
  options: { desktop?: boolean } = {},
): Promise<void> {
  registerPluginTabs(pluginCount);
  const dom = installInteractiveDom({ desktop: options.desktop !== false });
  let tree: any;
  try {
    await withModalFetch(async () => {
      await act(async () => {
        tree = create(h(EditBotModal, { open: true, onOpenChange: () => {}, bot: BOT, onSaved: async () => {} }), {
          createNodeMock: makeTabNodeMock(config),
        });
      });
      await flushUi();
      try {
        await fn(tree, dom);
      } finally {
        await act(async () => {
          tree?.unmount();
        });
      }
    });
  } finally {
    dom.restore();
    slotRegistry.clear();
  }
}

function isHost(node: any): boolean {
  return typeof node.type === 'string';
}

function findById(tree: any, id: string): any {
  return tree.root.find((node: any) => isHost(node) && node.props.id === id);
}

function findAllById(tree: any, id: string): any[] {
  return tree.root.findAll((node: any) => isHost(node) && node.props.id === id);
}

function roleNodes(tree: any, role: string): any[] {
  return tree.root.findAll((node: any) => isHost(node) && node.props.role === role);
}

function nodeText(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (typeof node === 'object' && Array.isArray(node.children)) return node.children.map(nodeText).join('');
  return '';
}

function keyEvent(key: string): { key: string; prevented: number; stopped: number; preventDefault: () => void; stopPropagation: () => void } {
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

function overlappingWidths(pluginCount: number, container = 500): TabWidthConfig {
  const plugins: Record<string, number> = {};
  for (let index = 1; index <= pluginCount; index += 1) plugins[`p${index}`] = 70;
  return {
    container,
    core: { basic: 80, persona: 80, runtime: 80, security: 80 },
    plugins,
    trigger: 60,
    focusLog: [],
  };
}

test('EditBotModal 渲染四分区 tablist 与对应 tabpanel，且所有字段留在表单 DOM 中', async () => {
  const html = await renderUi(
    h(EditBotModal, { open: true, onOpenChange: () => {}, bot: BOT, onSaved: async () => {} }),
  );

  assert.ok(html.includes('role="dialog"'));
  assert.ok(html.includes('role="tablist"'));
  assert.ok(html.includes('novalidate=""') || html.includes('novalidate'), 'form 应启用 noValidate，防止切到别的页签时隐藏字段阻断提交');

  for (const tabId of ['basic', 'persona', 'runtime', 'security']) {
    assert.ok(html.includes(`id="edit-bot-tab-${tabId}"`), `缺少 tab ${tabId}`);
    assert.ok(html.includes(`id="edit-bot-panel-${tabId}"`), `缺少 tabpanel ${tabId}`);
  }

  for (const label of ['基础信息', '人设与记忆', '模型与运行', '安全与技能']) {
    assert.ok(html.includes(label), `缺少页签文案：${label}`);
  }

  // 非默认 tabpanel 初始带 hidden，避免页面同时摊开过长
  assert.ok(html.includes('id="edit-bot-panel-basic" aria-labelledby="edit-bot-tab-basic"'));
  assert.ok(html.includes('id="edit-bot-panel-persona" aria-labelledby="edit-bot-tab-persona" hidden=""'));
  assert.ok(html.includes('id="edit-bot-panel-runtime" aria-labelledby="edit-bot-tab-runtime" hidden=""'));
  assert.ok(html.includes('id="edit-bot-panel-security" aria-labelledby="edit-bot-tab-security" hidden=""'));

  // 四个分区的核心控件全部保留在表单中（记忆已改为只读摘要卡，不再提供原始 textarea）
  for (const id of [
    'edit-bot-name',
    'edit-bot-id',
    'edit-bot-soul',
    'edit-bot-memory-summary',
    'edit-bot-fallback-model',
    'edit-bot-concurrency',
    'edit-bot-show-thinking',
    'edit-bot-show-tools',
    'edit-bot-skills',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `缺少表单控件 #${id}`);
  }
  // 工作区固定为 Bot 自己的私有目录：编辑面板里不再有「目录输入 / 已有工作目录选择」这类入口。
  assert.equal(html.includes('id="edit-bot-workspace"'), false, '不应再有工作区目录输入框');
  assert.equal(html.includes('name="workspace"'), false, '不应再提交 workspace 字段');
  assert.ok(html.includes('工作区'), '但「工作区」这一项仍在（只说明它是私有目录）');
  assert.equal(html.includes('id="edit-bot-memory"'), false, '不应再渲染原始 MEMORY.md textarea');
  assert.equal(html.includes('name="memory"'), false, '不应再保留 name="memory" 表单字段');
  assert.ok(html.includes('核心记忆：0 字符'), '应渲染只读核心记忆摘要');

  // 桌面端弹窗宽度放宽到 52rem（移动端抽屉尺寸照旧）。
  assert.ok(html.includes('max-w-[52rem]'), 'EditBotModal 应使用 52rem 最大宽度');
  assert.ok(html.includes('sm:w-[min(92vw,52rem)]'), '桌面端宽度应放宽到 min(92vw, 52rem)');
  assert.equal(html.includes('44rem'), false, '不应残留旧的 44rem 宽度');
});

test('EditBotModal 记忆摘要卡：传入 onOpenMemory 时展示「打开记忆管理」按钮，且保存不回传 memory 覆盖字段', async () => {
  const htmlWithCallback = await renderUi(
    h(EditBotModal, {
      open: true,
      onOpenChange: () => {},
      bot: BOT,
      onSaved: async () => {},
      onOpenMemory: () => {},
    }),
  );
  assert.ok(htmlWithCallback.includes('打开记忆管理'), '有回调时应展示「打开记忆管理」按钮');

  const htmlWithoutCallback = await renderUi(
    h(EditBotModal, { open: true, onOpenChange: () => {}, bot: BOT, onSaved: async () => {} }),
  );
  assert.equal(htmlWithoutCallback.includes('打开记忆管理'), false, '无回调时不渲染空按钮');
  assert.ok(htmlWithoutCallback.includes('工作台 → 运行与记忆 → 核心记忆'), '无回调时应提示前往工作台管理');

  const formSource = readWebSource('features/bot-editor/useEditBotForm.ts');
  assert.ok(formSource.includes('memoryBodyLength'), '应使用 memoryBodyLength 与后端同口径计算正文长度');
  const patchBlock = formSource.match(/saveBotFromEditor\([\s\S]*?bot:\s*\{([\s\S]*?)\}/);
  assert.ok(patchBlock, '应找到 saveBotFromEditor 的 bot 参数块');
  assert.equal(/\bmemory\b/.test(patchBlock[1]), false, 'PATCH /api/bots/:id 提交体不应携带 memory 覆盖记忆');
});

test('EditBotModal 移动端底部抽屉、安全区适配与 AvatarColorPicker 语义化主题在位', () => {
  const modalSource = readWebSource('components/EditBotModal.tsx');
  assert.ok(modalSource.includes('max-sm:bottom-0'), '移动端应贴底弹出');
  assert.ok(modalSource.includes('safe-area-inset-bottom'), '移动端底部按钮区应避让安全区');
  assert.ok(modalSource.includes('overscroll-contain'), '弹窗滚动区域应阻止滚动穿透');
  assert.ok(!modalSource.includes('--accent-brand-subtle'), '应使用已定义的 --accent-brand-soft 变量');

  const pickerSource = readWebSource('components/AvatarColorPicker.tsx');
  assert.ok(!pickerSource.includes('bg-zinc-50/70'), 'AvatarColorPicker 不应写死浅色 zinc 背景');
  assert.ok(pickerSource.includes('var(--border-subtle)'), 'AvatarColorPicker 应使用语义化边框变量');
});

test('computeVisiblePluginTabCount：刚好放下 / 差 1px / 容器未测量 / 无插件 / 只剩触发器等边界', () => {
  const base = { coreWidths: [10, 10, 10, 10], gap: 4, triggerWidth: 20 };
  const plugins = [30, 30, 30, 30];

  // 无插件页签：0（即使容器宽度未测量）
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: [], containerWidth: 0 }), 0);

  // 容器宽度 <= 0 / NaN：测量不可用时全部显示
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: 0 }), 4);
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: -20 }), 4);
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: Number.NaN }), 4);

  // 全部插件页签刚好放下（不需要触发器）：40 + 120 + 7*4 = 188
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: 188 }), 4);
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: 1000 }), 4);
  // 差 1px 就要出触发器：最多放 3 个（40 + 90 + 20 + 7*4 = 178）
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: 187 }), 3);
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: 178 }), 3);
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: 177 }), 2);

  // 放 2 个 + 触发器的精确边界：40 + 60 + 20 + 6*4 = 144
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: 144 }), 2);
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: 143 }), 1);

  // 刚好只剩触发器：40 + 20 + 4*4 = 76 → 全部插件页签收进菜单
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: 76 }), 0);
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: 75 }), 0);
  assert.equal(computeVisiblePluginTabCount({ ...base, pluginWidths: plugins, containerWidth: 1 }), 0);

  // #1254 边界场景：容器 600、核心 [100×4]、插件 [90,30,90]、gap 4
  // 触发器宽度固定为 60 时稳定为 1；若随选中短标题缩小到 48，则会跳到 2 引发 2→1→2→1 震荡
  const jitterBase = { containerWidth: 600, coreWidths: [100, 100, 100, 100], pluginWidths: [90, 30, 90], gap: 4 };
  assert.equal(computeVisiblePluginTabCount({ ...jitterBase, triggerWidth: 60 }), 1);
  assert.equal(computeVisiblePluginTabCount({ ...jitterBase, triggerWidth: 48 }), 2);
});

test('EditBotModal SSR：0/1/2 个插件页签不渲染「更多」触发器，页签 id / panel / aria 关系不回归', async () => {
  try {
    for (const count of [0, 1, 2]) {
      registerPluginTabs(count);
      const html = await renderUi(
        h(EditBotModal, { open: true, onOpenChange: () => {}, bot: BOT, onSaved: async () => {} }),
      );
      assert.equal(html.includes('edit-bot-tab-overflow'), false, `count=${count} 不应渲染溢出触发器`);
      assert.equal(html.includes('role="menu"'), false, `count=${count} 不应渲染菜单`);
      for (let index = 1; index <= count; index += 1) {
        const id = `edit-bot-tab-plugin-p${index}`;
        assert.ok(html.includes(`id="${id}"`), `count=${count} 缺少插件页签 ${id}`);
        assert.ok(
          html.includes(`id="edit-bot-panel-plugin-p${index}" aria-labelledby="${id}"`),
          `count=${count} 插件页签面板 aria 关系不回归`,
        );
      }
      for (const tabId of ['basic', 'persona', 'runtime', 'security']) {
        assert.ok(html.includes(`id="edit-bot-tab-${tabId}"`), '核心页签不回归');
        assert.ok(html.includes(`id="edit-bot-panel-${tabId}"`), '核心面板不回归');
      }
    }
  } finally {
    slotRegistry.clear();
  }
});

test('EditBotModal SSR 首帧（水合前）：插件页签全部渲染且不出触发器，避免 hydration mismatch', async () => {
  try {
    registerPluginTabs(6);
    const html = await renderUi(
      h(EditBotModal, { open: true, onOpenChange: () => {}, bot: BOT, onSaved: async () => {} }),
    );
    for (let index = 1; index <= 6; index += 1) {
      assert.ok(html.includes(`id="edit-bot-tab-plugin-p${index}"`), `首帧应渲染全部插件页签 p${index}`);
    }
    assert.equal(html.includes('edit-bot-tab-overflow'), false, '首帧不渲染触发器');
    assert.equal(html.includes('role="menu"'), false, '首帧不渲染菜单');
    assert.equal(html.includes('data-edit-bot-tab-measure'), false, 'SSR 不渲染测量行');
  } finally {
    slotRegistry.clear();
  }
});

test('EditBotModal 窄屏退化为横向滚动：tablist overflow-x-auto、页签 flex-none 且不截断', async () => {
  try {
    registerPluginTabs(1);
    const html = await renderUi(
      h(EditBotModal, { open: true, onOpenChange: () => {}, bot: BOT, onSaved: async () => {} }),
    );
    const tablistTag = html.match(/<div[^>]*role="tablist"[^>]*>/);
    assert.ok(tablistTag, '缺少 role="tablist"');
    assert.ok(tablistTag![0].includes('overflow-x-auto'), 'tablist 应可横向滚动');
    for (const id of [
      'edit-bot-tab-basic',
      'edit-bot-tab-persona',
      'edit-bot-tab-runtime',
      'edit-bot-tab-security',
      'edit-bot-tab-plugin-p1',
    ]) {
      const button = html.match(new RegExp(`<button[^>]*id="${id}"[^>]*>[\\s\\S]*?<\\/button>`));
      assert.ok(button, `缺少页签按钮 ${id}`);
      const openTag = button![0].match(/^<button[^>]*>/)?.[0] ?? '';
      assert.ok(openTag.includes('flex-none'), `${id} 应 flex-none，不再被 flex-auto 压缩`);
      assert.equal(openTag.includes('flex-auto'), false, `${id} 不应残留 flex-auto`);
      assert.equal(openTag.includes('min-w-0'), false, `${id} 不应残留 min-w-0 压缩`);
      assert.equal(button![0].includes('truncate'), false, `${id} 名称不应截断`);
    }
    assert.ok(html.includes('sm:hidden'), '窄屏应显示 shortLabel');
  } finally {
    slotRegistry.clear();
  }
});

test('EditBotModal 桌面端溢出：触发器出现、只保留能放下的页签，点条目激活面板并关闭菜单', async () => {
  const config = overlappingWidths(5, 500);
  await withMountedModal(config, 5, async (tree) => {
    const trigger = findById(tree, 'edit-bot-tab-overflow');
    assert.equal(trigger.props['aria-haspopup'], 'menu');
    assert.equal(trigger.props['aria-expanded'], false);
    assert.equal(trigger.props['aria-controls'], undefined);
    assert.ok(nodeText(trigger).includes('更多'), '触发器应显示 i18n「更多」');

    const visibleTabs = roleNodes(tree, 'tab').map((node: any) => node.props.id);
    assert.deepEqual(visibleTabs, [
      'edit-bot-tab-basic',
      'edit-bot-tab-persona',
      'edit-bot-tab-runtime',
      'edit-bot-tab-security',
      'edit-bot-tab-plugin-p1',
    ]);
    assert.equal(roleNodes(tree, 'menu').length, 0, '初始不渲染菜单');
    for (let index = 1; index <= 5; index += 1) {
      const panel = findById(tree, `edit-bot-panel-plugin-p${index}`);
      assert.equal(panel.props.hidden, true, `插件面板 p${index} 仍然常驻挂载`);
    }

    await act(async () => {
      findById(tree, 'edit-bot-tab-overflow').props.onClick();
    });
    await flushUi();

    const menu = roleNodes(tree, 'menu')[0];
    assert.ok(menu, '点触发器应展开菜单');
    assert.equal(menu.props.id, 'edit-bot-overflow-menu');
    const items = tree.root.findAll((node: any) => isHost(node) && node.props.role === 'menuitem');
    assert.deepEqual(
      items.map((item: any) => item.props.id),
      ['edit-bot-tab-plugin-p2', 'edit-bot-tab-plugin-p3', 'edit-bot-tab-plugin-p4', 'edit-bot-tab-plugin-p5'],
    );
    for (const [index, item] of items.entries()) {
      assert.ok(nodeText(item).includes(`Plugin Tab ${index + 2}`), '菜单项应显示完整名称');
    }
    const openedTrigger = findById(tree, 'edit-bot-tab-overflow');
    assert.equal(openedTrigger.props['aria-expanded'], true);
    assert.equal(openedTrigger.props['aria-controls'], 'edit-bot-overflow-menu');
    assert.equal(config.focusLog[config.focusLog.length - 1], 'edit-bot-tab-plugin-p2', '打开菜单后焦点落第一项');
    assert.equal(findAllById(tree, 'edit-bot-tab-plugin-p2').length, 1, '同一 id 只出现一次');

    const p3Item = items.find((item: any) => item.props.id === 'edit-bot-tab-plugin-p3');
    await act(async () => {
      p3Item.props.onClick();
    });
    await flushUi();

    assert.equal(roleNodes(tree, 'menu').length, 0, '选择后关闭菜单');
    const panelP3 = findById(tree, 'edit-bot-panel-plugin-p3');
    assert.equal(panelP3.props.hidden, false, '被收纳页签的面板照常渲染并激活');
    assert.equal(panelP3.props['aria-labelledby'], 'edit-bot-tab-plugin-p3');
    const activeTrigger = findById(tree, 'edit-bot-tab-overflow');
    assert.equal(activeTrigger.props['data-active'], 'true', '被收纳页签激活时触发器呈选中态');
    assert.ok(nodeText(activeTrigger).includes('Plugin Tab 3'), '触发器显示激活页签名称');
    assert.equal(activeTrigger.props.tabIndex, 0);
    assert.equal(config.focusLog[config.focusLog.length - 1], 'edit-bot-tab-overflow');
    const activeIdNodes = findAllById(tree, 'edit-bot-tab-plugin-p3');
    assert.equal(activeIdNodes.length, 1, '被收纳页签的 id 在触发器里仍真实存在');
    assert.ok(
      tree.root.findAll(
        (node: any) => isHost(node) && (node.props.role === 'tab' || node.props.id === 'edit-bot-tab-overflow') && node.props.tabIndex === 0,
      ).length === 1,
      'roving tabindex 同时只有一个可 Tab 到',
    );
  });
});

test('EditBotModal 键盘：Arrow 在核心→可见插件→触发器移动，菜单内 ArrowUp/Down、Esc 与外部点击关闭', async () => {
  const config = overlappingWidths(5, 500);
  await withMountedModal(config, 5, async (tree, dom) => {
    const coreIds = ['edit-bot-tab-basic', 'edit-bot-tab-persona', 'edit-bot-tab-runtime', 'edit-bot-tab-security'];
    for (let index = 0; index < coreIds.length; index += 1) {
      const current = findById(tree, coreIds[index]);
      const right = keyEvent('ArrowRight');
      await act(async () => {
        current.props.onKeyDown(right);
      });
      await flushUi();
      assert.equal(right.prevented, 1);
      const expected = index + 1 < coreIds.length ? coreIds[index + 1] : 'edit-bot-tab-plugin-p1';
      assert.equal(config.focusLog[config.focusLog.length - 1], expected, 'ArrowRight 在核心页签后进入第一个可见插件页签');
      assert.equal(findById(tree, expected).props['aria-selected'], true);
      assert.equal(
        tree.root.findAll(
          (node: any) => isHost(node) && (node.props.role === 'tab' || node.props.id === 'edit-bot-tab-overflow') && node.props.tabIndex === 0,
        ).length,
        1,
      );
    }

    const p1 = findById(tree, 'edit-bot-tab-plugin-p1');
    await act(async () => {
      p1.props.onKeyDown(keyEvent('ArrowRight'));
    });
    await flushUi();
    assert.equal(config.focusLog[config.focusLog.length - 1], 'edit-bot-tab-overflow', '可见插件页签之后是触发器');
    assert.equal(roleNodes(tree, 'menu').length, 0, '移动到触发器只聚焦不展开菜单');

    // 触发器上 Enter / Space / ArrowDown 都能打开菜单；Esc 关闭并还焦点
    for (const openKey of ['Enter', ' ', 'ArrowDown']) {
      const trigger = findById(tree, 'edit-bot-tab-overflow');
      await act(async () => {
        trigger.props.onKeyDown(keyEvent(openKey));
      });
      await flushUi();
      assert.equal(roleNodes(tree, 'menu').length, 1, `${JSON.stringify(openKey)} 应打开菜单`);
      assert.equal(config.focusLog[config.focusLog.length - 1], 'edit-bot-tab-plugin-p2');
      assert.equal(findById(tree, 'edit-bot-tab-overflow').props['aria-expanded'], true);

      const rootNode = tree.root.find(
        (node: any) => isHost(node) && node.props['data-edit-bot-tabs-root'] === 'true',
      );
      const esc = keyEvent('Escape');
      await act(async () => {
        rootNode.props.onKeyDown(esc);
      });
      await flushUi();
      assert.equal(esc.prevented, 1);
      assert.equal(esc.stopped, 1);
      assert.equal(roleNodes(tree, 'menu').length, 0, 'Esc 应关闭菜单');
      assert.equal(findById(tree, 'edit-bot-tab-overflow').props['aria-expanded'], false);
      assert.equal(config.focusLog[config.focusLog.length - 1], 'edit-bot-tab-overflow', 'Esc 后焦点回到触发器');
    }

    // 菜单内 ArrowDown / ArrowUp 环绕移动焦点
    await act(async () => {
      findById(tree, 'edit-bot-tab-overflow').props.onKeyDown(keyEvent('Enter'));
    });
    await flushUi();
    let items = tree.root.findAll((node: any) => isHost(node) && node.props.role === 'menuitem');
    await act(async () => {
      items[3].props.onKeyDown(keyEvent('ArrowDown'));
    });
    assert.equal(config.focusLog[config.focusLog.length - 1], 'edit-bot-tab-plugin-p2', '末项 ArrowDown 回到首项');
    await act(async () => {
      items[0].props.onKeyDown(keyEvent('ArrowUp'));
    });
    assert.equal(config.focusLog[config.focusLog.length - 1], 'edit-bot-tab-plugin-p5', '首项 ArrowUp 环绕到末项');

    // 点击菜单内部不关闭；点击外部关闭并把焦点还给触发器
    const handlersInside = dom.pointerDownCaptureHandlers();
    assert.equal(handlersInside.length, 1, '菜单打开时注册外部 pointerdown 监听');
    await act(async () => {
      handlersInside[0]({ target: { __insideTabsRoot: true } });
    });
    await flushUi();
    assert.equal(roleNodes(tree, 'menu').length, 1, '菜单内部点击不应关闭菜单');

    const handlersOutside = dom.pointerDownCaptureHandlers();
    await act(async () => {
      handlersOutside[0]({ target: { __insideTabsRoot: false } });
    });
    await flushUi();
    assert.equal(roleNodes(tree, 'menu').length, 0, '点击外部应关闭菜单');
    assert.equal(config.focusLog[config.focusLog.length - 1], 'edit-bot-tab-overflow', '外部点击后焦点回到触发器');
    assert.equal(dom.pointerDownCaptureHandlers().length, 0, '关闭后移除外部点击监听');
  });
});

test('EditBotModal 测量：宽度为 0 时全部显示；能全部放下时不渲染触发器；容器变宽后 ResizeObserver 重算', async () => {
  // 1) 测量不可用（宽度 0）：全部页签保持显示，不出现触发器
  {
    const config = overlappingWidths(4, 0);
    for (const key of Object.keys(config.core)) config.core[key] = 0;
    for (const key of Object.keys(config.plugins)) config.plugins[key] = 0;
    config.trigger = 0;
    await withMountedModal(config, 4, async (tree) => {
      assert.equal(findAllById(tree, 'edit-bot-tab-overflow').length, 0);
      assert.deepEqual(
        roleNodes(tree, 'tab').map((node: any) => node.props.id),
        [
          'edit-bot-tab-basic',
          'edit-bot-tab-persona',
          'edit-bot-tab-runtime',
          'edit-bot-tab-security',
          'edit-bot-tab-plugin-p1',
          'edit-bot-tab-plugin-p2',
          'edit-bot-tab-plugin-p3',
          'edit-bot-tab-plugin-p4',
        ],
      );
    });
  }

  // 2) 能全部放下：不渲染触发器、不渲染菜单
  {
    const config = overlappingWidths(4, 1000);
    await withMountedModal(config, 4, async (tree) => {
      assert.equal(findAllById(tree, 'edit-bot-tab-overflow').length, 0);
      assert.equal(roleNodes(tree, 'menu').length, 0);
      assert.equal(roleNodes(tree, 'tab').length, 8);
    });
  }

  // 3) 容器从小变大：ResizeObserver 回调后重新计算，页签全部回到栏上、触发器消失
  {
    const prevResizeObserver = (globalThis as any).ResizeObserver;
    let resizeCallback: (() => void) | null = null;
    (globalThis as any).ResizeObserver = class {
      constructor(callback: () => void) {
        resizeCallback = callback;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    };
    try {
      const config = overlappingWidths(5, 500);
      await withMountedModal(config, 5, async (tree) => {
        assert.ok(findById(tree, 'edit-bot-tab-overflow'), '初始窄容器应 overflow');
        assert.equal(roleNodes(tree, 'tab').length, 5, '4 个核心页签 + 1 个可放下的插件页签');
        config.container = 1000;
        await act(async () => {
          resizeCallback?.();
        });
        await flushUi();
        assert.equal(findAllById(tree, 'edit-bot-tab-overflow').length, 0, '容器变宽后触发器应消失');
        assert.equal(roleNodes(tree, 'tab').length, 9, '容器变宽后全部插件页签回到栏上');
      });
    } finally {
      if (prevResizeObserver === undefined) delete (globalThis as any).ResizeObserver;
      else (globalThis as any).ResizeObserver = prevResizeObserver;
    }
  }
});

test('EditBotModal 窄屏环境（< sm）：不启用更多收纳，不出现触发器/菜单且不渲染测量行', async () => {
  const config = overlappingWidths(5, 300);
  await withMountedModal(config, 5, async (tree) => {
    assert.equal(findAllById(tree, 'edit-bot-tab-overflow').length, 0, '窄屏不出现触发器');
    assert.equal(roleNodes(tree, 'menu').length, 0, '窄屏没有更多菜单');
    assert.equal(roleNodes(tree, 'tab').length, 9, '窄屏全部页签都在横向滚动条里');
    assert.equal(tree.root.findAll((node: any) => isHost(node) && node.props['data-edit-bot-tab-measure-row'] === 'true').length, 0);
    const tablist = tree.root.find((node: any) => isHost(node) && node.props.role === 'tablist');
    assert.ok(tablist.props.className.includes('overflow-x-auto'));
  }, { desktop: false });
});

test('EditBotModal 溢出结构：触发器在 tablist 外、测量行 aria-hidden、菜单限高且条目可截断、触发器无障碍名', async () => {
  const config = overlappingWidths(5, 500);
  await withMountedModal(config, 5, async (tree) => {
    const row = tree.root.find(
      (node: any) => isHost(node) && node.props['data-edit-bot-tab-row'] === 'true',
    );
    const tablist = roleNodes(tree, 'tablist')[0];
    assert.ok(row, '外层测量行应存在');
    assert.ok(tablist, 'tablist 应存在');
    assert.equal(
      tablist.findAll((node: any) => isHost(node) && node.props.id === 'edit-bot-tab-overflow').length,
      0,
      '触发器不应混入 role=tablist',
    );
    assert.equal(
      row.findAll((node: any) => isHost(node) && node.props.id === 'edit-bot-tab-overflow').length,
      1,
      '触发器应是外层行的兄弟节点',
    );
    assert.equal(row.findAll((node: any) => isHost(node) && node.props.role === 'tablist').length, 1);
    assert.ok(tablist.props.className.includes('flex-1'), 'tablist 应 flex-1 占据剩余宽度');
    assert.ok(tablist.props.className.includes('min-w-0'), 'tablist 应 min-w-0 允许收缩');
    assert.ok(tablist.props.className.includes('overflow-x-auto'), 'tablist 仍须可横向滚动');

    const measureRow = tree.root.find(
      (node: any) => isHost(node) && node.props['data-edit-bot-tab-measure-row'] === 'true',
    );
    assert.equal(measureRow.props['aria-hidden'], 'true', '测量行应对辅助技术隐藏');

    await act(async () => {
      findById(tree, 'edit-bot-tab-overflow').props.onClick();
    });
    await flushUi();
    const menu = roleNodes(tree, 'menu')[0];
    assert.ok(menu.props.className.includes('max-h-[min(60vh,20rem)]'), '菜单应有限高，避免条目被弹窗裁切');
    assert.ok(menu.props.className.includes('overflow-y-auto'), '菜单应可纵向滚动');
    const menuItems = roleNodes(tree, 'menuitem');
    assert.ok(menuItems.length > 0);
    for (const item of menuItems) {
      const labelSpans = item.findAll(
        (node: any) =>
          isHost(node) &&
          node.type === 'span' &&
          typeof node.props.className === 'string' &&
          node.props.className.includes('truncate'),
      );
      assert.equal(labelSpans.length, 1, '菜单项标签应有 truncate 防超长名超出菜单右边界');
      assert.ok(labelSpans[0].props.className.includes('min-w-0'), 'truncate 需配 min-w-0 才能在 flex 项内生效');
    }

    // 选被收纳页签 p3：触发器带可读的无障碍名（更多语义 + 当前页签名），且 id 仍唯一
    const p3Item = menuItems.find((item: any) => item.props.id === 'edit-bot-tab-plugin-p3');
    assert.ok(p3Item);
    await act(async () => {
      p3Item.props.onClick();
    });
    await flushUi();
    const activeTrigger = findById(tree, 'edit-bot-tab-overflow');
    assert.equal(activeTrigger.props['data-active'], 'true');
    assert.ok(String(activeTrigger.props.className).includes('w-[9rem]'), '触发器应保持固定宽度 w-[9rem]');
    const measureTrigger = tree.root.find(
      (node: any) => isHost(node) && node.props['data-edit-bot-tab-measure'] === 'trigger',
    );
    assert.ok(String(measureTrigger.props.className).includes('w-[9rem]'), '测量触发器应保持固定宽度 w-[9rem]');
    const measureLabel = measureTrigger.find(
      (node: any) => isHost(node) && node.type === 'span' && node !== measureTrigger,
    );
    assert.equal(
      Array.isArray(measureLabel.children) ? measureLabel.children.join('') : String(measureLabel.children ?? ''),
      '更多',
      '选中被收纳页签后测量触发器文本仍为「更多」，不随选中项变化',
    );
    const ariaLabel = String(activeTrigger.props['aria-label'] ?? '');
    assert.ok(ariaLabel.includes('更多'), `触发器无障碍名应含「更多」语义：${ariaLabel}`);
    assert.ok(ariaLabel.includes('Plugin Tab 3'), `触发器无障碍名应含当前页签名：${ariaLabel}`);
    assert.equal(findAllById(tree, 'edit-bot-tab-plugin-p3').length, 1, '激活被收纳页签时其 id 仍唯一');

    // 再次打开菜单：激活项在菜单里带 id，触发器内 span 让出 id，仍唯一
    await act(async () => {
      findById(tree, 'edit-bot-tab-overflow').props.onClick();
    });
    await flushUi();
    assert.equal(findAllById(tree, 'edit-bot-tab-plugin-p3').length, 1, '菜单打开时激活项 id 仍唯一');
    assert.equal(
      roleNodes(tree, 'menuitem').some((item: any) => item.props.id === 'edit-bot-tab-plugin-p3'),
      true,
      '菜单打开时激活项由菜单项承载 id',
    );
  });
});

test('EditBotModal 菜单打开时点可见插件页签：菜单收起、该页签激活', async () => {
  const config = overlappingWidths(5, 500);
  await withMountedModal(config, 5, async (tree) => {
    await act(async () => {
      findById(tree, 'edit-bot-tab-overflow').props.onClick();
    });
    await flushUi();
    assert.equal(roleNodes(tree, 'menu').length, 1);
    await act(async () => {
      findById(tree, 'edit-bot-tab-plugin-p1').props.onClick();
    });
    await flushUi();
    assert.equal(roleNodes(tree, 'menu').length, 0, '点可见插件页签应收起菜单');
    assert.equal(findById(tree, 'edit-bot-tab-overflow').props['aria-expanded'], false);
    assert.equal(findById(tree, 'edit-bot-tab-plugin-p1').props['aria-selected'], true);
    assert.equal(findById(tree, 'edit-bot-panel-plugin-p1').props.hidden, false);
    assert.equal(findById(tree, 'edit-bot-tab-overflow').props['data-active'], undefined);
  });
});
