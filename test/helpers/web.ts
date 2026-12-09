/**
 * `web/src` 模块的测试入口 —— 前端模块路径的**单点解析**（W-c0，07-web §3.0 第 4 条）。
 *
 * 为什么需要它：W-f 要按 §2.1 把 `web/src` 重排成 `features/`，而 `test/` 里有 20 个文件把 `../web/src/...`
 * 写死在 import 里（还有的用 `fs.readFileSync(path.join(process.cwd(), 'web/src', …))` 读源码字符串）。
 * 目录一搬家，这些测试会一起 ENOENT 全红。所有前端 import / 源码读取现在都从这里走，重排时只改这一个文件。
 *
 * 两条纪律：
 * 1. 路径从**本文件位置**（`import.meta.url`）算，不用 `process.cwd()` —— 测试可能在任意目录下被拉起。
 * 2. 这里不 `import 'react'` / `'react-dom'`：根 `package.json` 没有这两个包，前端的副本装在
 *    `web/node_modules`（`web/package.json` 的依赖）。所以 React / react-dom 一律通过
 *    `createRequire('web/package.json')` 取 —— 拿到的是**同一个 CJS 实例**，与 `web/src/**` 里 `import` 到的
 *    完全一致（两个 React 副本会让 hooks 直接报错）。
 */

import fs from 'node:fs';
import module from 'node:module';
import { createRequire } from 'node:module';
import type { NodeRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 仓库根（本文件是 `<repo>/test/helpers/web.ts`，往上两级）。 */
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
/** `web/` 工作区根：前端自己的 `package.json` 与 `node_modules` 在这里。 */
export const webRoot = path.join(repoRoot, 'web');
/** `web/src` 根：所有前端模块都在这下面（W-f 重排后仍然只有这一个根）。 */
export const webSrcRoot = path.join(webRoot, 'src');

const CANDIDATE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx'] as const;

const isFile = (candidate: string): boolean => {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
};

/** 精确命中优先；否则按 `.ts` / `.tsx` / `.js` / `.jsx` 补全，源码里写 `.js` 的也能找到 `.ts` / `.tsx`。 */
function resolveWithExtensions(absolute: string): string | undefined {
  if (isFile(absolute)) return absolute;
  const extension = path.extname(absolute);
  const stem = extension ? absolute.slice(0, -extension.length) : absolute;
  for (const candidate of CANDIDATE_EXTENSIONS) {
    if (isFile(stem + candidate)) return stem + candidate;
  }
  if (!extension) {
    for (const candidate of CANDIDATE_EXTENSIONS) {
      const index = path.join(absolute, `index${candidate}`);
      if (isFile(index)) return index;
    }
  }
  return undefined;
}

/**
 * `web/src` 下某个模块的绝对路径。扩展名可省，也可以照源码里的写法带 `.js`（会换成真实文件）。
 *
 * ```ts
 * webModule('lib/modelIdentity')                // → …/web/src/lib/modelIdentity.ts
 * webModule('components/MessageRenderer.js')    // → …/web/src/components/MessageRenderer.tsx
 * ```
 */
export function webModule(relative: string): string {
  const absolute = path.resolve(webSrcRoot, relative);
  if (!absolute.startsWith(webSrcRoot + path.sep)) {
    throw new Error(`只允许引用 web/src/** 下的文件：${relative}`);
  }
  const resolved = resolveWithExtensions(absolute);
  if (resolved === undefined) {
    throw new Error(
      `找不到 web/src 模块：${relative}（在 ${webSrcRoot} 下按 ${CANDIDATE_EXTENSIONS.join(' / ')} 找过）`,
    );
  }
  return resolved;
}

/**
 * 动态 import 一个 `web/src` 模块，路径统一走 {@link webModule}。
 *
 * ```ts
 * const { isDispatchFailure } = await importWeb<typeof import('../../../web/src/lib/dispatchCollapse')>(
 *   'lib/dispatchCollapse',
 * );
 * ```
 */
let defaultTestLocaleInitialized = false;

/**
 * 测试默认界面语言固定为 zh-Hans，避免依赖跑测机器的浏览器语言。
 *
 * 只影响测试进程：产品代码的默认值仍是 `auto`（跟随浏览器），`test/web-i18n.test.ts`
 * 直接 import `lib/i18n` 时不走这里，专门锁浏览器解析与显式选择的优先级。
 * 需要断言中文（例如「今天 HH:mm」）的用例仍应在文件里显式 `setLocalePreference('zh-Hans')`。
 */
async function ensureDefaultTestLocale(): Promise<void> {
  if (defaultTestLocaleInitialized) return;
  defaultTestLocaleInitialized = true;
  const i18n = await import(pathToFileURL(webModule('lib/i18n')).href);
  if (i18n.getStoredLocalePreference?.() === 'auto') {
    i18n.setLocalePreference?.('zh-Hans');
  }
}

export async function importWeb<T = any>(relative: string): Promise<T> {
  if (relative !== 'lib/i18n' && !relative.startsWith('lib/i18n/')) {
    await ensureDefaultTestLocale();
  }
  return (await import(pathToFileURL(webModule(relative)).href)) as T;
}

/**
 * 读 `web/src` 下的源码字符串 —— 替代
 * `fs.readFileSync(path.join(process.cwd(), 'web/src', …), 'utf8')`。
 */
export function readWebSource(relative: string): string {
  return fs.readFileSync(webModule(relative), 'utf8');
}

let webRequire: NodeRequire | undefined;
let reactModule: any;
let reactDomServerModule: any;

/** 前端工作区自己的 `require`（根 package 没有 react / react-dom）。 */
function requireFromWeb(): NodeRequire {
  webRequire ??= createRequire(path.join(webRoot, 'package.json'));
  return webRequire;
}

/** 组件用的那份 React（与 `web/src/**` 里 `import` 到的是同一个实例）。 */
export function react(): any {
  reactModule ??= requireFromWeb()('react');
  return reactModule;
}

/**
 * `React.createElement`。
 *
 * 本仓库的测试是 `.ts` 而不是 `.tsx`：`npm test` 的 glob 是 `test/*.test.ts`，而根 node_modules 里没有
 * `react/jsx-runtime`（JSX 的自动运行时 import 会从测试文件所在目录解析，找不到）。用 `h()` 写元素，
 * 一个依赖都不用加。
 */
export function h(type: any, props?: any, ...children: any[]): any {
  return react().createElement(type, props, ...children);
}

/** 等 markdown / 高亮的按需模块加载完（与浏览器里 `main.tsx` 的启动预取对应）。 */
export async function preloadMarkdownRuntime(): Promise<void> {
  const { loadMarkdownRuntime } = await importWeb<{ loadMarkdownRuntime: () => Promise<unknown> }>('lib/markdownRuntime');
  await loadMarkdownRuntime();
}

let ssrDialogPortalInstalled = false;

/**
 * 把 Radix `Dialog.Portal` 换成直通组件，让**弹窗本体**能进 `renderToStaticMarkup`（G-20）。
 *
 * 为什么必须动这一步：9 个重弹窗都是 `<Dialog.Root><Dialog.Portal><Dialog.Content>…`。
 * `@radix-ui/react-portal` 的 container = `containerProp || mounted && globalThis?.document?.body`，`mounted` 由
 * `useLayoutEffect` 置位 —— 服务端不跑 effect，container 恒为 undefined，Portal 渲染 null。实测 9 个弹窗在 SSR 下
 * 全是 `len=0`：**接线写对了也一样白**，缺 prop / hook 顺序 / 内部抛错一个都测不出来。
 * `renderToStaticMarkup` 也不支持 portal（抛 "Portals are not currently supported by the server renderer"），
 * 所以唯一的路子是把 Portal 换成直通组件 —— 见 `test/helpers/ssr-dialog-portal.mjs`（真模块 + 直通 Portal）。
 *
 * 生效范围：`module.registerHooks` 是**进程内**的，而 `node:test` 每个测试文件一个子进程，所以只影响调用它的那个文件。
 * 必须在 import 任何弹窗**之前**调用（弹窗都是 `importWeb` 动态 import，天然满足）。
 */
export function installSsrDialogPortal(): void {
  if (ssrDialogPortalInstalled) return;
  ssrDialogPortalInstalled = true;
  const shimUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'ssr-dialog-portal.mjs')).href;
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@radix-ui/react-dialog') return { url: shimUrl, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
}

/**
 * 把一棵组件树渲染成 HTML 字符串（`react-dom/server.renderToStaticMarkup`）。
 *
 * 不需要 DOM、不启动服务、不联网 —— 这是 W-c0 选 server render 而不是 jsdom 的原因：零新依赖。
 * 外层统一包 `TooltipProvider`：`Hint` 用的是 Radix Tooltip，Provider 平时由 `App` 提供，单独渲染组件时
 * 必须自己包一层，否则 Radix 直接抛错。
 *
 * 只做静态渲染：不跑 effect、不处理点击。要断言展开态（折叠卡片点开后的内容）得让组件自己拿状态，
 * 或者给组件加 prop —— 那是 W-c / W-h0 的事，本基座不做。
 */
export async function renderUi(element: any): Promise<string> {
  // markdown / 高亮是按需加载的（`web/src/lib/markdownRuntime.ts`）：`MessageRenderer` 拿不到库会按 `React.lazy`
  // 语义挂起，而 `renderToStaticMarkup` 不等 Suspense。浏览器里由启动预取 + `ChatArea` 的加载闸门保证先到，
  // 这里对应地先把库加载完再渲染。
  await preloadMarkdownRuntime();
  reactDomServerModule ??= requireFromWeb()('react-dom/server');
  const { renderToStaticMarkup } = reactDomServerModule;
  const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');
  return renderToStaticMarkup(h(TooltipProvider, null, element));
}
