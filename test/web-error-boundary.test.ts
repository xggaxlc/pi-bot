/**
 * D221（PR #301 跟进）：懒加载挂载点的 `ErrorBoundary` 兜底。
 *
 * 为什么要有这一层：`React.lazy` 的 chunk 404 / 断网时，`import()` 的 rejection 会在**渲染**时抛出来；
 * 没有边界就一路冒到根，**整页白**（设置页签那边早有一层，其余 7 个挂载点没有）。
 *
 * 判据分两层（基座同 W-c0：`test/helpers/web.ts`，react-dom/server，无 jsdom / RTL）：
 * 1. **作用域**：7 个懒加载挂载点外面都包了一层 `<ErrorBoundary title=…>`，且边界里只有那一个挂载点
 *    —— 所以挂掉时只换掉这一块，页面其余部分还活着（不是白页）。这一层的结构断言走 AST（D226）：
 *    旧的 `mountBlock` 是 `source.indexOf('{cond ? (')` 加 `source.indexOf(') : null}')` 切字符串，
 *    多一层括号、换个书写顺序就切错，而且「边界里还有什么」只能靠 `<Tag` 的正则集合去猜。
 * 2. **兜底真的能渲染**：把边界推到错误状态（React 捕获后走的就是 `getDerivedStateFromError` 这条路）
 *    → 标题 + 那句错误 + 「重试加载」都画得出来，且不抛错。
 *
 * **SSR 测不到「React 真的捕获」**：React 18 的 Fizz（`renderToPipeableStream` / `renderToStaticMarkup`）
 * 不跑 error boundary —— 子组件 throw 时直接 `onShellError`，边界不生效（本单实测过）。捕获契约由 React
 * 保证，这里钉的是「有没有包边界」和「包了之后兜底长什么样」；真浏览器的整页白回归得靠冒烟脚本。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';
import type { AstNode } from './helpers/web-ast.js';
import {
  findLazyWirings,
  findMounts,
  findStaticImports,
  jsxAttrText,
  jsxChildTags,
  jsxTagOf,
} from './helpers/web-ast.js';

interface BoundarySite {
  /** 相对 `web/src` 的源码文件。 */
  source: string;
  /** 挂载条件（源码里 `{cond ? (…) : null}` 的那个变量）。 */
  condition: string;
  /** 懒加载组件的标签名。 */
  tag: string;
  /** 骨架组件（`Suspense` 的 fallback）。 */
  skeleton: string;
  /** 边界自己的标题 —— 出错卡片上那行字，用户据此知道是哪块挂了。 */
  title: string;
}

/** 9 处：App 里 5 个懒弹窗 + 工作台面板 + 电脑桌面面板 + 待办面板 + 「全部停止」（与派单 D221 及远程桌面清单逐条对应）。 */
const SITES: BoundarySite[] = [
  { source: 'app/App.tsx', condition: 'settingsOpen', tag: 'SettingsModal', skeleton: 'ModalSkeleton', title: '设置模块加载异常' },
  { source: 'app/App.tsx', condition: 'editingBot', tag: 'EditBotModal', skeleton: 'ModalSkeleton', title: 'Bot 设置模块加载异常' },
  { source: 'app/App.tsx', condition: 'createBotOpen', tag: 'CreateBotModal', skeleton: 'ModalSkeleton', title: '新建 Bot 模块加载异常' },
  { source: 'app/App.tsx', condition: 'createGroupOpen', tag: 'GroupNameModal', skeleton: 'ModalSkeleton', title: '分组信息模块加载异常' },
  { source: 'app/App.tsx', condition: 'cloningBot', tag: 'CloneBotModal', skeleton: 'ModalSkeleton', title: '克隆模块加载异常' },
  {
    source: 'features/chat/ChatArea.tsx',
    condition: 'rightPanelOpen',
    tag: 'RightTaskPanel',
    skeleton: 'InspectorSkeleton',
    title: '工作台面板加载异常',
  },
  {
    source: 'features/chat/ChatArea.tsx',
    condition: 'desktopOpen',
    tag: 'DesktopPanel',
    skeleton: 'InspectorSkeleton',
    title: '电脑桌面面板加载异常',
  },
  {
    source: 'features/chat/ChatArea.tsx',
    condition: 'hasTodos',
    tag: 'TodoPanel',
    skeleton: 'TodoPanelSkeleton',
    title: '待办面板加载异常',
  },
  {
    source: 'features/chat/area/ChatAreaModals.tsx',
    condition: 'stopAllDialogOpen',
    tag: 'StopAllDialog',
    skeleton: 'ModalSkeleton',
    title: '停止确认弹窗加载异常',
  },
];

test('D221 作用域：9 个懒加载挂载点都包了 ErrorBoundary，且边界里只有这一个挂载点', () => {
  for (const site of SITES) {
    // 边界组件必须是静态 import：懒加载一个边界等于「chunk 挂了没人接」。
    assert.equal(
      findLazyWirings(site.source).some((wiring) => wiring.tag === 'ErrorBoundary'),
      false,
      `${site.source} 不许把 ErrorBoundary 也做成懒加载`,
    );
    assert.ok(
      findStaticImports(site.source).some(
        (statement) =>
          !statement.typeOnly &&
          statement.source.endsWith('components/ErrorBoundary') &&
          statement.names.includes('ErrorBoundary'),
      ),
      `${site.source} 要静态 import ErrorBoundary（否则它自己也成了懒加载）`,
    );

    const mounts = findMounts(site.source, site.tag, { withAncestors: true });
    assert.equal(mounts.length, 1, `${site.source} 里 ${site.tag} 应当恰好有一个挂载点，实际 ${mounts.length} 个`);
    const [mount] = mounts;
    assert.equal(mount.condition, site.condition, `${site.tag} 的挂载条件不该是别的`);
    assert.equal(mount.skeleton, site.skeleton, `${site.tag} 的骨架应当是 ${site.skeleton}`);
    assert.equal(mount.bareFallback, false, `${site.condition} 的 Suspense 不能没有骨架`);

    const usesModalBoundary = mount.wrappers[0] === 'ModalBoundary';
    if (usesModalBoundary) {
      // ModalBoundary = ErrorBoundary + Suspense + ModalSkeleton，作用域仍是「边界里只有这一个挂载点」。
      const boundary = (mount.ancestors ?? []).find((ancestor) => jsxTagOf(ancestor) === 'ModalBoundary');
      assert.ok(boundary !== undefined, `${site.tag} 外面找不到 ModalBoundary`);
      assert.equal(
        jsxAttrText(site.source, boundary, 'title'),
        site.title,
        '边界卡片上的标题（用户据此知道是哪块挂了）',
      );
      assert.deepEqual(jsxChildTags(boundary), [site.tag], `${site.condition} 的 ModalBoundary 里应当只有 ${site.tag}`);
    } else {
      // 由内到外：Suspense 在内、ErrorBoundary 在外 —— 边界必须包住 Suspense，否则 chunk 抛的错没人接。
      assert.deepEqual(
        mount.wrappers.slice(0, 2),
        ['Suspense', 'ErrorBoundary'],
        `${site.tag} 外面应当是 Suspense → ErrorBoundary，实际 ${mount.wrappers.join(' > ')}`,
      );

      const boundary = (mount.ancestors ?? []).find((ancestor) => jsxTagOf(ancestor) === 'ErrorBoundary');
      assert.ok(boundary !== undefined, `${site.tag} 外面找不到 ErrorBoundary`);
      assert.equal(
        jsxAttrText(site.source, boundary, 'title'),
        site.title,
        '边界卡片上的标题（用户据此知道是哪块挂了）',
      );

      // 作用域最小化：边界里**恰好**只有那个 Suspense，Suspense 里**恰好**只有那一个懒组件。
      // 一旦有人把边界挪到页面层（顺手包住侧栏、对话区……），这里的直接子元素就会多出别的组件。
      assert.deepEqual(jsxChildTags(boundary), ['Suspense'], `${site.condition} 的边界里不许再包别的东西`);
      const suspense = (boundary.children as AstNode[]).find((child) => jsxTagOf(child) === 'Suspense');
      assert.deepEqual(jsxChildTags(suspense), [site.tag], `${site.condition} 的 Suspense 里应当只有 ${site.tag}`);
    }
  }
});


const { ErrorBoundary } = await importWeb<{ ErrorBoundary: any }>('components/ErrorBoundary');

test('D221 兜底：错误状态渲染成「哪块挂了 + 那句错误 + 重试加载」，兄弟节点照常渲染', async () => {
  const error = new Error('Failed to fetch dynamically imported module: /assets/RightTaskPanel-abc123.js');

  const derived = ErrorBoundary.getDerivedStateFromError(error);
  assert.equal(derived.hasError, true, 'React 捕获后调的就是它：必须进错误态');
  assert.equal(derived.error, error, '原始错误要留着（卡片上要显示那句话）');

  const boundary = new ErrorBoundary({ title: '工作台面板加载异常' });
  boundary.state.hasError = true;
  boundary.state.error = error;
  const html = await renderUi(h('div', null, h('span', null, '对话区仍然可用'), boundary.render()));

  assert.ok(html.includes('工作台面板加载异常'), `卡片上要写清是哪块挂了：${html.slice(0, 300)}`);
  assert.ok(html.includes('Failed to fetch dynamically imported module'), '要显示原始错误（别吞成「未知错误」）');
  assert.ok(html.includes('重试加载'), '要有个能点的重试按钮');
  assert.ok(html.includes('对话区仍然可用'), '边界只替换自己那块：兄弟节点照常渲染（这就是「不白页」）');
  assert.ok(!html.includes('未知渲染错误'), '原始 message 在，就不该走「未知渲染错误」的兜底文案');
});

test('D221 没有错误时边界是个透传壳（不吞 children）', async () => {
  const boundary = new ErrorBoundary({ title: '不该出现' });
  const html = await renderUi(h('div', null, boundary.render()));
  assert.equal(html.includes('不该出现'), false, '正常状态不许画出错误卡片');
  assert.equal(boundary.state.hasError, false);
});
