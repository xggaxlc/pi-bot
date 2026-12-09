/**
 * `availableModels` 接线守卫：**`App` 把模型目录真的传给了 `ChatArea`**，且这条线断了之后
 * 聊天区「发不出去」是可观测的。
 *
 * 背景（#670 同批 review 发现）：把 `App.tsx` 里 `availableModels={availableModels}` 改成空数组 `[]`，
 * 全量测试依然全绿。症状评估是 P1 级现象 —— 发送 / 排队 / 跟随等按钮全部禁用，**整个聊天区发不出消息**；
 * 而当前接线逐条核对是正确的，缺的只是守卫。
 *
 * 为什么必须挂**真 `App`**：`App` → `useAppSessionSlices()` → `ChatArea` → `ChatInputBar` → `Composer`
 * → `ComposerActionButtons` 是一条五跳的接线，中间任何一跳传错（空数组、默认值、条件短路）都只表现为
 * 「按钮灰了」。所以这里挂载整棵树、从 `App` 走一遍真实的 `useAppBootstrap`（`/api/bootstrap` 返回的
 * `models` 进 store → 再下发），然后断两件事：
 * 1. `ChatArea` 收到的 `availableModels` 就是 bootstrap 里那份目录（不是空数组）；
 * 2. 目录为空时，发送按钮真的是禁用的、并弹出「还没有可用的模型」引导卡 —— 因果钉在这里，
 *    而不只是「传了个数组」。
 *
 * 负对照（实跑过，报告里贴了两次输出）：把 `App.tsx` 的 `availableModels={availableModels}` 改成
 * `availableModels={[]}`，第一条用例红；把 `ChatInputBar` 的
 * `modelsAvailable={isAcpDirectBot ? true : availableModels.length > 0}` 改成恒 `true`，第二条用例红。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, preloadMarkdownRuntime, webRoot } from './helpers/web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer');
// `web/src` 里有 3 个 `.tsx` 没 import React（走 classic JSX 变换，要求自由变量 `React` 存在）。
// `App` 的渲染树会经过它们，所以先把这份实例摆到全局 —— 与 `web/src/**` 里 import 到的是同一份。
(globalThis as unknown as Record<string, unknown>).React = requireFromWeb('react');
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// markdown / 高亮是按需加载的：拿不到时 `MessageRenderer` 会挂起。
await preloadMarkdownRuntime();

const { store, resetStore } = await importWeb<{
  store: { get: () => any; set: (recipe: (state: any) => any) => void };
  resetStore: () => void;
}>('store/state');
const { ChatArea } = await importWeb<{ ChatArea: any }>('features/chat/ChatArea');
const App = (await importWeb<{ default: any }>('app/App')).default;

const BOT = { id: 'bot-a', name: '豆见', soul: '', group: 'default', icon: 'robot', color: 'emerald' };
const MODEL_A = { id: 'test-plain', name: 'Test Plain', provider: 'pi-test', thinkingLevels: ['off'] };
const MODEL_B = { id: 'test-reasoning', name: 'Test Reasoning', provider: 'pi-test', reasoning: true, thinkingLevels: ['off', 'high'] };
const CATALOG = [MODEL_A, MODEL_B];

// ------------------------------------------------------------------ DOM 桩

/**
 * `App` 的渲染树比单个组件宽得多（Sidebar / ChatArea / Radix → `document` / `localStorage` /
 * `ResizeObserver` / `EventSource`）。这里给一份「只够它挂上」的最小桩，用完还原。
 *
 * 刻意不实现布局与事件：本文件断言的是**挂载后的 props 与 DOM 标记**，不是「点了会怎样」。
 */
function fakeElement(tag = 'div'): any {
  const classes = new Set<string>();
  return {
    tagName: tag.toUpperCase(),
    style: {},
    dataset: {},
    attributes: {} as Record<string, string>,
    classList: {
      add: (...names: string[]) => names.forEach((name) => classes.add(name)),
      remove: (...names: string[]) => names.forEach((name) => classes.delete(name)),
      toggle: (name: string, force?: boolean) => {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) classes.add(name);
        else classes.delete(name);
        return classes.has(name);
      },
      contains: (name: string) => classes.has(name),
    },
    getAttribute(name: string) {
      return this.attributes[name] ?? null;
    },
    setAttribute(name: string, value: string) {
      this.attributes[name] = String(value);
    },
    removeAttribute(name: string) {
      delete this.attributes[name];
    },
    hasAttribute(name: string) {
      return name in this.attributes;
    },
    appendChild(child: any) {
      return child;
    },
    removeChild(child: any) {
      return child;
    },
    insertBefore(child: any) {
      return child;
    },
    replaceChild(child: any) {
      return child;
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    focus() {},
    blur() {},
    select() {},
    click() {},
    matches: () => false,
    closest: () => null,
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [] as any[],
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    getClientRects: () => [],
    scrollIntoView() {},
    scrollTo() {},
    setSelectionRange() {},
    offsetWidth: 0,
    offsetHeight: 0,
    clientWidth: 0,
    clientHeight: 0,
    scrollHeight: 0,
    scrollTop: 0,
    textContent: '',
    value: '',
    parentNode: null,
    ownerDocument: null,
    firstChild: null,
  };
}

interface StubOptions {
  /** `/api/bootstrap` 里的模型目录 —— 这是 `availableModels` 的唯一来源。 */
  models: any[];
}

/** 装上桩与 HTTP 替身，返回还原函数。 */
function installAppStubs(options: StubOptions): () => void {
  const g = globalThis as any;
  const previous = {
    fetch: g.fetch,
    window: g.window,
    document: g.document,
    EventSource: g.EventSource,
    ResizeObserver: g.ResizeObserver,
    CSS: g.CSS,
  };

  const bag = new Map<string, string>([['pibot:locale', 'zh-Hans']]);
  const storage = {
    getItem: (key: string) => bag.get(key) ?? null,
    setItem: (key: string, value: string) => void bag.set(key, String(value)),
    removeItem: (key: string) => void bag.delete(key),
    clear: () => bag.clear(),
    key: (index: number) => Array.from(bag.keys())[index] ?? null,
    get length() {
      return bag.size;
    },
  };

  const win: any = {
    location: { hash: '#/b/bot-a', pathname: '/', search: '', href: 'http://pi-bot.test/', replace() {}, assign() {} },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    localStorage: storage,
    innerWidth: 1280,
    innerHeight: 900,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (fn: (time: number) => void) => setTimeout(() => fn(0), 0),
    cancelAnimationFrame: (id: any) => clearTimeout(id),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    scrollTo() {},
  };
  win.window = win;

  const documentStub: any = {
    visibilityState: 'visible',
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
    createElement: (tag: string) => fakeElement(tag),
    createElementNS: (_ns: string, tag: string) => fakeElement(tag),
    createTextNode: (text: string) => ({ nodeValue: text, textContent: text }),
    querySelector: () => null,
    querySelectorAll: () => [] as any[],
    body: fakeElement('body'),
    documentElement: fakeElement('html'),
    head: fakeElement('head'),
    activeElement: null,
    readyState: 'complete',
  };

  g.window = win;
  g.document = documentStub;
  g.CSS = { escape: (value: string) => value, supports: () => true };
  if (g.ResizeObserver === undefined) {
    g.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  // SSE 在 `App` 挂载时就会建连：给一个永不发事件的替身，用例不依赖任何推送。
  g.EventSource = class {
    url: string;
    readyState = 0;
    constructor(url: string) {
      this.url = url;
    }
    addEventListener() {}
    removeEventListener() {}
    close() {}
  };

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  g.fetch = (async (input: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    if (url.includes('/api/bootstrap')) {
      return json({
        bots: [BOT],
        groups: [],
        models: options.models,
        templates: [],
        statuses: {},
        version: '0.0.0',
        settings: {},
        schedules: [],
        extensions: [],
        acpAgents: [],
        auth: { enabled: false },
        dmConversationIds: { [BOT.id]: '1' },
      });
    }
    if (url.includes('/api/threads?botId=')) return json([{ conversationId: '1', kind: 'dm', archived: false }]);
    if (url.includes('/api/threads/1')) {
      return json({
        thread: { conversationId: '1', botId: BOT.id, kind: 'dm', archived: false },
        entries: [],
        truncated: false,
        live: null,
        entriesCursor: null,
        topicSeq: null,
      });
    }
    if (url.includes('/api/unread') || url.includes('/api/tasks') || url.includes('/api/approvals')) return json([]);
    // 工作台「记忆与能力」卡片（`CapabilitiesSection`）挂载即读技能目录 / 记忆用量：
    // 给空目录而不是 `{}`，否则它会在取 `.counts.private` 时抛错、被 ErrorBoundary 兜住（噪音，不是本用例的事）。
    if (url.includes('/api/skills/')) {
      return json({
        botId: BOT.id,
        private: [],
        shared: [],
        counts: { private: 0, shared: 0, indexVisible: 0 },
        roots: { private: '', shared: '', agents: '', builtin: '' },
      });
    }
    if (url.includes('/api/memory/')) return json({ used: 0, limit: 4500, entries: [], topics: [] });
    // 工作台「工作区」区读编辑器目标：`ProjectSection` 只认 `env.isLocal`（不按 host 字符串猜），
    // 给一个「本机」的空响应就够它渲染，不必让 ErrorBoundary 吞一次 TypeError。
    if (url.includes('/api/editor/target')) {
      return json({ path: '/tmp/workspace', pathSource: 'bot', vscodeUri: 'vscode://file/tmp/workspace', env: { isLocal: true } });
    }
    return json({});
  }) as any;

  return () => {
    g.fetch = previous.fetch;
    g.window = previous.window;
    g.document = previous.document;
    g.EventSource = previous.EventSource;
    g.CSS = previous.CSS;
    if (previous.ResizeObserver === undefined) delete g.ResizeObserver;
    else g.ResizeObserver = previous.ResizeObserver;
  };
}

// ------------------------------------------------------------------ 查询

/** 挂载真 `App`，等 bootstrap 落地后返回它的树。 */
async function mountApp(): Promise<{ root: any; toJSON: () => unknown; unmount: () => void }> {
  let renderer: any;
  await act(async () => {
    renderer = create(h(App));
  });
  // bootstrap 是异步的：再放行一轮微任务，让 `/api/bootstrap` 的 `models` 进 store 并下发。
  await act(async () => {
    await Promise.resolve();
  });
  return renderer;
}

/** 树里 `ChatArea` 收到的 props（`App` 只渲染一个）。按类型身份找：`ChatArea` 不是 memo 包装。 */
function chatAreaNodes(renderer: { root: any }): any[] {
  return renderer.root.findAll((node: any) => node.type === ChatArea);
}

/**
 * 树里所有文案为 `label` 的按钮及其 `disabled`。
 *
 * 按 `aria-label` 找而不是按组件类型：`ComposerActionButtons` 里的按钮是 Hint 包着的裸 `<button>`，
 * 找 `aria-label` 就是用户看到的那颗按钮本身。
 */
function buttonsLabelled(renderer: { root: any }, label: string): Array<{ label: string; disabled: boolean }> {
  const found: Array<{ label: string; disabled: boolean }> = [];
  for (const node of renderer.root.findAll(
    (candidate: any) => candidate.props && candidate.props['aria-label'] === label && 'disabled' in candidate.props,
  )) {
    found.push({ label: String(node.props['aria-label']), disabled: Boolean(node.props.disabled) });
  }
  return found;
}

/** 宿主树上的可见文本 + 属性（`NoModelGuideCard` 用 `data-testid` 标自己）。 */
function treeText(renderer: { toJSON: () => unknown }): string {
  const walk = (node: unknown): string => {
    if (node == null || node === false) return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(walk).join('');
    if (typeof node === 'object' && node && 'props' in (node as object)) {
      const element = node as { props?: Record<string, unknown>; children?: unknown };
      const props = element.props ?? {};
      const attrs = Object.entries(props)
        .filter(([key]) => key.startsWith('data-') || key === 'aria-label' || key === 'role')
        .map(([key, value]) => `${key}=${String(value)}`)
        .join(' ');
      return `${attrs} ${walk(element.children)}`;
    }
    return '';
  };
  return walk(renderer.toJSON());
}

const runAppCase = async (models: any[], body: (tree: any) => Promise<void> | void): Promise<void> => {
  resetStore();
  const restore = installAppStubs({ models });
  let renderer: { root: any; toJSON: () => unknown; unmount: () => void } | undefined;
  try {
    renderer = await mountApp();
    await body(renderer);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    resetStore();
    restore();
  }
};

// ------------------------------------------------------------------ 用例

test('App 把 bootstrap 的模型目录真的传给了 ChatArea（不是空数组）', async () => {
  await runAppCase(CATALOG, (tree) => {
    const areas = chatAreaNodes(tree);
    assert.equal(areas.length, 1, 'App 必须渲染一个 ChatArea');
    const passed = areas[0].props.availableModels;
    assert.ok(Array.isArray(passed), `availableModels 必须是数组，实际：${typeof passed}`);
    assert.deepEqual(
      passed.map((model: any) => model.id),
      CATALOG.map((model) => model.id),
      'ChatArea 收到的目录必须就是 /api/bootstrap 下发的那份（断线 = 空数组，聊天区按钮全灰）',
    );
    // store 那一侧也核对一遍：证明这条线是「bootstrap 的 models → store → ChatArea」，
    // 不是用例自己塞进去的常量。
    assert.deepEqual(
      store.get().session.models.map((model: any) => model.id),
      CATALOG.map((model) => model.id),
      'store.session.models 是 availableModels 的唯一来源',
    );
  });
});

test('模型目录为空时，发送按钮真的被禁用并给出引导卡（因果在这一层钉住）', async () => {
  await runAppCase([], (tree) => {
    const sendButtons = buttonsLabelled(tree, '发送');
    assert.equal(sendButtons.length, 1, `空闲态只有一颗发送按钮，实际找到 ${sendButtons.length} 颗`);
    assert.equal(
      sendButtons[0].disabled,
      true,
      '模型目录为空时发送按钮必须禁用（后端会回 400，前端先拦住，见 G-14）',
    );
    assert.match(treeText(tree), /data-testid=no-model-guide/, '同时要给「还没有可用的模型」引导卡');
  });
});

test('模型目录非空时发送按钮不再被「没模型」拦住（同一层的正对照）', async () => {
  await runAppCase(CATALOG, (tree) => {
    const sendButtons = buttonsLabelled(tree, '发送');
    assert.equal(sendButtons.length, 1, `空闲态只有一颗发送按钮，实际找到 ${sendButtons.length} 颗`);
    // 输入框是空的，所以按钮仍会因 `!hasContent` 置灰 —— 那不是本用例要说的事。
    // 引导卡才是「没模型」的唯一签名：有模型时它必须消失。
    assert.equal(
      treeText(tree).includes('data-testid=no-model-guide'),
      false,
      '有模型时不应出现「还没有可用的模型」引导卡',
    );
  });
});
