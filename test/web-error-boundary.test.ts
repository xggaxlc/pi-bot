/**
 * D221（PR #301 跟进）：懒加载挂载点的 `ErrorBoundary` 兜底。
 *
 * 为什么要有这一层：`React.lazy` 的 chunk 404 / 断网时，`import()` 的 rejection 会在**渲染**时抛出来；
 * 没有边界就一路冒到根，**整页白**（设置页签那边早有一层，其余 7 个挂载点没有）。
 *
 * 判据分两层（基座同 W-c0：`test/helpers/web.ts`，react-dom/server，无 jsdom / RTL）：
 * 1. **作用域**：7 个懒加载挂载点外面都包了一层 `<ErrorBoundary title=…>`，且边界里只有那一个挂载点
 *    —— 所以挂掉时只换掉这一块，页面其余部分还活着（不是白页）。
 * 2. **兜底真的能渲染**：把边界推到错误状态（React 捕获后走的就是 `getDerivedStateFromError` 这条路）
 *    → 标题 + 那句错误 + 「重试加载」都画得出来，且不抛错。
 *
 * **SSR 测不到「React 真的捕获」**：React 18 的 Fizz（`renderToPipeableStream` / `renderToStaticMarkup`）
 * 不跑 error boundary —— 子组件 throw 时直接 `onShellError`，边界不生效（本单实测过）。捕获契约由 React
 * 保证，这里钉的是「有没有包边界」和「包了之后兜底长什么样」；真浏览器的整页白回归得靠冒烟脚本。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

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

/** 7 处：App 里 5 个懒弹窗 + 工作台面板 + 「全部停止」（与派单 D221 的清单逐条对应）。 */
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
    source: 'features/chat/area/ChatAreaModals.tsx',
    condition: 'stopAllDialogOpen',
    tag: 'StopAllDialog',
    skeleton: 'ModalSkeleton',
    title: '停止确认弹窗加载异常',
  },
];

/** 把 `{cond ? (…) : null}` 这一块原样切出来（含条件与收尾），后面按「块内有什么」断言。 */
function mountBlock(source: string, condition: string): string {
  const opener = `{${condition} ? (`;
  const start = source.indexOf(opener);
  assert.ok(start >= 0, `源码里找不到挂载条件 \`${opener}\``);
  const end = source.indexOf(') : null}', start);
  assert.ok(end > start, `挂载条件 \`${opener}\` 后面没有找到 \`) : null}\` 收尾`);
  return source.slice(start, end + ') : null}'.length);
}

test('D221 作用域：7 个懒加载挂载点都包了 ErrorBoundary，且边界里只有这一个挂载点', () => {
  const cache = new Map<string, string>();

  for (const site of SITES) {
    let source = cache.get(site.source);
    if (source === undefined) {
      source = readWebSource(site.source);
      cache.set(site.source, source);
    }

    // 边界组件必须是静态 import：懒加载一个边界等于「chunk 挂了没人接」。
    assert.match(
      source,
      /import \{ ErrorBoundary \} from '(?:\.\.\/)+components\/ErrorBoundary';/,
      `${site.source} 要静态 import ErrorBoundary（否则它自己也成了懒加载）`,
    );

    const block = mountBlock(source, site.condition);
    const compact = block.replace(/\s+/g, ' ');

    // 结构：`{cond ? ( <ErrorBoundary title="…"> <Suspense fallback=…> <Tag …/> </Suspense> </ErrorBoundary> ) : null}`
    assert.match(
      compact,
      new RegExp(`^\\{${site.condition} \\? \\( <ErrorBoundary title="${site.title}"> <Suspense `),
      `${site.condition} 的挂载点外面没有 \`<ErrorBoundary title="${site.title}">\`：${compact.slice(0, 160)}`,
    );
    assert.match(
      compact,
      /<\/Suspense> <\/ErrorBoundary> \) : null}$/,
      `${site.condition} 的 \`</ErrorBoundary>\` 没有把 Suspense 一起关在里面（边界得在外面）：${compact.slice(-160)}`,
    );
    assert.ok(compact.includes(`<${site.tag} `), `${site.condition} 的边界里没包住 ${site.tag}`);

    // 作用域最小化：块里只许出现边界 / Suspense / 骨架 / 那一个懒加载组件。
    // 一旦有人把边界挪到页面层（顺手包住侧栏、对话区……），这里的集合就会多出别的组件。
    const tags = [...compact.matchAll(/<([A-Z][A-Za-z0-9]*)[\s/>]/g)].map((match) => match[1]);
    assert.deepEqual(
      [...new Set(tags)].sort(),
      ['ErrorBoundary', 'Suspense', site.skeleton, site.tag].sort(),
      `${site.condition} 的边界作用域不对（挂掉时会换掉不该换的东西）：${[...new Set(tags)].join(', ')}`,
    );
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
