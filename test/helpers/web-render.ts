/**
 * 前端组件「真渲染」的最小脚手架（`react-test-renderer` + 最小 DOM 桩）。
 *
 * 本仓库没有 jsdom（见 `test/helpers/web.ts` 的说明：前端测试基座是 `react-dom/server`）。但有两类断言
 * 静态渲染证明不了，必须真挂载：
 *  1. **传给子组件的 props** —— 例如「点复制到底复制什么」，值由 `MessageCopyButton` 的 `text` 决定，
 *     SSR 出来的 HTML 里只有按钮，看不到那个字符串；
 *  2. **有 effect 的容器** —— 例如历史话题弹窗要 `await api(...)` 才 setState 画内容，`renderToStaticMarkup`
 *     不跑 effect，永远是骨架屏。
 *
 * 这两类都能用 `react-test-renderer`（纯 JS、不需要 DOM），但 `MessageCopyButton` → `Hint` 用的是 Radix Tooltip，
 * 它在**渲染期**就要 `window.matchMedia` / `document.createElement`，没有 DOM 直接抛。这里给一份只够它挂上的
 * 最小桩：不实现布局、不支持事件，用完由调用方还原（`installMinimalDom()` 返回 restore）。
 *
 * React 一律从 `web/package.json` 取 `require`：根 `package.json` 里没有 react，`web/` 那份才能与
 * `web/src/**` import 到的是**同一个 CJS 实例**（两份 React 会让 hooks 直接报错），与 `test/helpers/web.ts`
 * 里 React 的取法一致。
 */
import { createRequire } from 'node:module';
import path from 'node:path';

import { react, webRoot } from './web.js';

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));

/** `react-test-renderer`（装在 `web/` 里，与 `web/src/**` 用同一份 React）。 */
export const renderer = requireFromWeb('react-test-renderer') as {
  act: (fn: () => void | Promise<void>) => void | Promise<void>;
  create: (element: any) => any;
};

export interface RenderedTree {
  root: any;
  /** `toJSON()` 序列化后的字符串：断言「画了什么」比逐个 fiber 好读。 */
  json: () => string;
  unmount: () => void;
}

/** `React.createElement`（本仓库测试是 `.ts` 而不是 `.tsx`，见 `test/helpers/web.ts` 的 `h()`）。 */
export const h = (type: any, props?: any, ...children: any[]): any =>
  react().createElement(type, props, ...children);

/**
 * 真正挂载一棵组件树（跑 effect、跑渲染期逻辑），返回可查询的 root。
 *
 * 调用方负责在自己的 `finally` 里 `unmount()`，并在那之后还原 DOM 桩 —— Radix Tooltip 卸载时还会摸 `window`。
 */
export function renderElement(element: any): RenderedTree {
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const tree = renderer.create(element);
  return {
    root: tree.root,
    json: () => JSON.stringify(tree.toJSON()),
    unmount: () => renderer.act(() => tree.unmount()),
  };
}

/** `react-remove-scroll` 只读这几个字段：给一份「没有滚动条」的静态值就够挂载。 */
const COMPUTED_STYLE: Record<string, string> = {
  paddingRight: '0px',
  paddingLeft: '0px',
  paddingTop: '0px',
  paddingBottom: '0px',
  overflow: 'visible',
  overflowX: 'visible',
  overflowY: 'visible',
};

function fakeElement(): any {
  return {
    style: {},
    attributes: {} as Record<string, string>,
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
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    blur() {},
    matches: () => false,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [] as any[],
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    offsetWidth: 0,
    clientWidth: 0,
  };
}

/**
 * 装上最小 `window` / `document` 桩，返回还原函数。
 *
 * 只够 Radix（Tooltip / Dialog / RemoveScroll / FocusScope）完成挂载与卸载：没有任何布局、没有事件派发，
 * 所以**不要**用这棵树去断言「点了会怎样」—— 需要交互时该改的是组件边界（把逻辑抽成纯函数）。
 */
export function installMinimalDom(): () => void {
  const globals = globalThis as unknown as Record<string, unknown>;
  const originalWindow = globals.window;
  const originalDocument = globals.document;

  globals.window = {
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    getComputedStyle: () => COMPUTED_STYLE,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn: (time: number) => void) => setTimeout(() => fn(0), 0),
    cancelAnimationFrame: (id: any) => clearTimeout(id),
    addEventListener() {},
    removeEventListener() {},
  };
  globals.document = {
    createElement: fakeElement,
    createTextNode: (text: string) => ({ nodeValue: text, textContent: text }),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    body: fakeElement(),
    documentElement: fakeElement(),
    head: fakeElement(),
  };
  // `TopicHistoryDialog` 用 `CSS.escape` 定位要高亮的条目。
  globals.CSS = { escape: (value: string) => value };

  return () => {
    if (originalWindow === undefined) delete globals.window;
    else globals.window = originalWindow;
    if (originalDocument === undefined) delete globals.document;
    else globals.document = originalDocument;
  };
}
