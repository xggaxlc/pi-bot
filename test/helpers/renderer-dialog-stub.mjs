/**
 * `@radix-ui/react-dialog` 的**直通**替身，只给 `react-test-renderer` 用的弹窗测试（本仓库没有 jsdom）。
 *
 * 为什么需要它：`installSsrDialogPortal()` 那份替身仍然用真 Radix 组件，只把 `Portal` 拉平 —— 那是给
 * `renderToStaticMarkup` 的（服务端不跑 effect，FocusScope / RemoveScroll 不会启动）。
 * 换成 `react-test-renderer` 会**真跑 effect**，真 Radix 的 Content 一挂载就去摸 `window.getComputedStyle` /
 * `document.body.getAttribute` / `createTextNode`，没有 DOM 直接抛，整个弹窗渲染不出来，
 * 于是「弹窗里到底画了哪几条」只能靠读源码 —— 那不是测行为。
 *
 * 替身保留结构与 `asChild`（`Close` 就是这么用的），**不实现**聚焦与 Esc：本文件要证明的是
 * 「数据拉回来之后画了哪几条」，不是键盘可访问性（那条在 web-motion / lazy-modals 里有自己的断言）。
 *
 * 纯 ESM（`.mjs`）而不是 `.ts`：文件是被 resolve 钩子 shortCircuit 指过来的，交给 tsx 的 CJS 转换没有意义。
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** `<repo>/web`：本文件在 `<repo>/test/helpers/`，往上两级是仓库根。 */
const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');
const React = createRequire(path.join(webRoot, 'package.json'))('react');
const e = React.createElement;

/** 落成一个普通元素；`tag === null` 时只渲染 children（`Root` / `Portal` 这类纯结构组件）。 */
function passthrough(tag) {
  const Component = React.forwardRef((props, ref) => {
    const {
      children,
      asChild,
      // 真 Radix 的这些 prop 是「挂载时做的事」，替身没有可做的事，必须吃掉，否则会漏到 DOM props 上。
      forceMount,
      onOpenAutoFocus,
      onCloseAutoFocus,
      onEscapeKeyDown,
      onPointerDownOutside,
      onInteractOutside,
      ...rest
    } = props ?? {};
    if (asChild) return React.Children.count(children) === 1 ? children : e(React.Fragment, null, children);
    if (!tag) return e(React.Fragment, null, children);
    return e(tag, ref != null ? { ...rest, ref } : rest, children);
  });
  Component.displayName = `PassthroughDialog(${tag ?? 'Fragment'})`;
  return Component;
}

export const Root = passthrough(null);
export const Portal = passthrough(null);
export const Overlay = passthrough('div');
export const Content = passthrough('div');
export const Title = passthrough('h2');
export const Description = passthrough('p');
export const Trigger = passthrough('button');
export const Close = React.forwardRef((props, ref) => {
  const { children, asChild, ...rest } = props ?? {};
  if (asChild) return React.Children.count(children) === 1 ? children : e(React.Fragment, null, children);
  return e('button', ref != null ? { ...rest, ref } : rest, children);
});
Close.displayName = 'PassthroughDialogClose';
export const WarningProvider = ({ children }) => children;
export const Dialog = { Root, Trigger, Portal, Overlay, Content, Title, Description, Close };
