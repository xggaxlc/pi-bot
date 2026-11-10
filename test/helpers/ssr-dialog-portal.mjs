/**
 * `@radix-ui/react-dialog` 的 SSR 替身：真模块 + 一个**直通** `Portal`（G-20）。
 *
 * 只在 `installSsrDialogPortal()`（`test/helpers/web.ts`）注册的 `module.registerHooks` 生效期间被加载，
 * 也就是 `test/web-lazy-modals.test.ts` 自己的子进程里。除 `Portal` / `DialogPortal` 之外全部是 Radix 真组件：
 * `Root` / `Content` / `Overlay` / `Title` / `Close` 的上下文、hook 顺序、必需 prop 都按真实路径走。
 *
 * 为什么要换掉 Portal：`@radix-ui/react-portal` 里 container = `containerProp || mounted && globalThis?.document?.body`，
 * 而 `mounted` 由 `useLayoutEffect` 置位 —— 服务端不跑 effect，container 恒为 undefined，Portal 渲染 null，
 * 于是 `renderToStaticMarkup` 拿到的整个弹窗是空字符串（实测 9 个重弹窗都是 len=0）。
 * `renderToStaticMarkup` 本身也不支持 portal（直接抛 "Portals are not currently supported by the server renderer"），
 * 所以"把 Portal 换成直通组件"是让弹窗**本体**进 SSR 的唯一办法。
 *
 * 纯 ESM（`.mjs`）而不是 `.ts`：本文件是被 resolve 钩子 shortCircuit 指过来的，交给 tsx 的 CJS 转换没有意义。
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');
const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));

// 绝对路径而不是 bare specifier：`@radix-ui/react-dialog` 已经被 resolve 钩子指向本文件，用 bare 会自己 require 自己。
const real = requireFromWeb(
  path.join(webRoot, 'node_modules', '@radix-ui', 'react-dialog', 'dist', 'index.js'),
);

/** 服务端没有 DOM，Portal 没有落点：直接把 children 渲染在原位。 */
const InlinePortal = (props) => props.children;

export const Portal = InlinePortal;
export const DialogPortal = InlinePortal;

export const Root = real.Root;
export const Trigger = real.Trigger;
export const Content = real.Content;
export const Overlay = real.Overlay;
export const Title = real.Title;
export const Description = real.Description;
export const Close = real.Close;
export const Dialog = real.Dialog;
export const WarningProvider = real.WarningProvider;
export const createDialogScope = real.createDialogScope;
