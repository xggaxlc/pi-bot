/**
 * `React.lazy` 接线（W-b，07-web-perf F3）：9 个重弹窗拆成异步 chunk 之后，**唯一**能在构建期之外出错的地方就是
 * 接线写错——`import('./components/X').then((m) => ({ default: m.Y }))` 里 `Y` 写错时，`tsc` 不会报
 * （模块命名空间是 any 的兄弟），`vite build` 也不会报，只有**用户第一次点开那个弹窗**时才会炸出
 * "Cannot read properties of undefined"，而那时 chunk 已经下完了、界面一片白。
 *
 * 所以这里做两件事：
 * 1. 从 `App.tsx` / `ChatArea.tsx` / `inspector/CapabilitiesSection.tsx` 的源码里把每条 `React.lazy` 接线抓出来，
 *    逐条 `importWeb` 那个模块，断言它**真的有那个具名导出**、而且导出的东西是组件（函数 / 带 render 的类）。
 * 2. 断言懒加载是**真的延后**的：`lazy()` 的模块名不在入口的静态 import 里（源码层面），并且每个懒弹窗的挂载点
 *    都被 `open` 条件包住（`{open ? <Suspense>…` 形态），否则一进页面就把 9 个 chunk 全拉下来、白拆。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { importWeb, readWebSource, repoRoot } from './helpers/web.js';

/** 抓 `const X = lazy(() => import('./y/Z').then((m) => ({ default: m.Z })))` 这种接线（含多行写法）。 */
const LAZY_RE =
  /const\s+(\w+)\s*=\s*lazy\(\(\)\s*=>\s*\n?\s*import\('([^']+)'\)\.then\(\(m\)\s*=>\s*\(\{\s*default:\s*m\.(\w+)\s*\}\)\)\s*,?\s*\n?\s*\)/g;

interface Wiring {
  /** 源码里的 const 名（也是 JSX 标签名）。 */
  tag: string;
  /** 相对 `web/src` 的模块路径（去掉 `./` / `../`）。 */
  module: string;
  /** `.then` 里取的具名导出。 */
  exportName: string;
  source: string;
}

const SOURCES = ['App.tsx', 'components/ChatArea.tsx', 'components/inspector/CapabilitiesSection.tsx'];

function collectWiring(sourceFile: string): Wiring[] {
  const source = readWebSource(sourceFile);
  const base = sourceFile.includes('/') ? sourceFile.slice(0, sourceFile.lastIndexOf('/')) : '';
  const wiring: Wiring[] = [];
  for (const match of source.matchAll(LAZY_RE)) {
    const [, tag, rawModule, exportName] = match;
    // 相对路径按源码文件所在目录归一化（`../MemoryManagerModal` 在 components/inspector/ 下）。
    const normalized = path.posix.normalize(base ? path.posix.join(base, rawModule) : rawModule.replace(/^\.\//, ''));
    wiring.push({ tag, module: normalized, exportName, source: sourceFile });
  }
  return wiring;
}

const allWiring = SOURCES.flatMap(collectWiring);

test('懒加载接线：源码里能抓到的每一条 React.lazy 都指向真实存在的具名导出', async () => {
  assert.ok(allWiring.length >= 9, `应当至少有 9 条 lazy 接线，实际 ${allWiring.length} 条：${JSON.stringify(allWiring.map((w) => w.tag))}`);
  for (const wiring of allWiring) {
    const imported = await importWeb<Record<string, unknown>>(wiring.module);
    const exported = imported[wiring.exportName];
    assert.equal(
      typeof exported,
      'function',
      `${wiring.source} 的 ${wiring.tag} 取的是 ${wiring.module} 的 ${wiring.exportName}，但那个导出是 ${typeof exported}`,
    );
  }
});

test('懒加载接线：9 个要求的重弹窗一个都不少（设置 / Bot 编辑 / 记忆 / 定时表单 / 工作详情 …）', () => {
  const modules = new Set(allWiring.map((wiring) => wiring.module));
  for (const required of [
    'components/SettingsModal',
    'components/EditBotModal',
    'components/CreateBotModal',
    'components/CloneBotModal',
    'components/MemoryManagerModal',
    'components/ScheduleTaskModal',
    'components/ScheduleRunsDialog',
    'components/BotHandoffDialog',
    'components/TopicHistoryDialog',
  ]) {
    assert.ok(modules.has(required), `${required} 应当走 React.lazy（否则它整个进了首屏）`);
  }
});

test('懒加载是真的延后：这些模块没有任何一处被静态 import（否则 chunk 会随入口一起下）', () => {
  const lazyModules = [...new Set(allWiring.map((wiring) => wiring.module.split('/').pop()))];
  const files = [
    'App.tsx',
    'components/ChatArea.tsx',
    'components/inspector/CapabilitiesSection.tsx',
    'components/ChatMessageList.tsx',
    'components/Sidebar.tsx',
    'components/RightTaskPanel.tsx',
  ];
  for (const file of files) {
    const source = readWebSource(file);
    for (const name of lazyModules) {
      const staticImport = new RegExp(`import\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*'\\.`);
      assert.doesNotMatch(source, staticImport, `${file} 里不该再静态 import ${name}`);
    }
  }
});

test('懒弹窗只在 open 时挂载（否则 React.lazy 的 chunk 一进页面就被拉下来）', () => {
  const app = readWebSource('App.tsx');
  const chatArea = readWebSource('components/ChatArea.tsx');
  const capabilities = readWebSource('components/inspector/CapabilitiesSection.tsx');

  // 每个挂载点都必须写成 `{cond ? (<Suspense …>…) : null}`，并且包了 Suspense + 骨架。
  const sites: Array<[string, string]> = [
    [app, 'settingsOpen'],
    [app, 'editingBot'],
    [app, 'createBotOpen'],
    [app, 'cloningBot'],
    [chatArea, 'handoffOpen'],
    [chatArea, 'openTopic'],
    [chatArea, 'scheduleModalOpen'],
    [chatArea, 'runsDialogSchedule'],
    [capabilities, 'memoryModalOpen'],
  ];
  for (const [source, condition] of sites) {
    const pattern = new RegExp(`\\{${condition}\\s*\\?\\s*\\(\\s*\\n?\\s*<Suspense`);
    assert.match(source, pattern, `${condition} 的弹窗应当是 \`{${condition} ? <Suspense …>\` 条件挂载`);
  }
  // 骨架不能省：白屏是“不能白屏”那条验收的直接对照。
  assert.match(app, /fallback=\{<ModalSkeleton/, 'App 的懒弹窗都要有 ModalSkeleton 兜底');
  assert.match(chatArea, /fallback=\{<ModalSkeleton/);
  assert.match(capabilities, /fallback=\{<ModalSkeleton/);
});

test('Suspense 骨架组件本身可渲染（纯静态、不依赖 Radix）', () => {
  // 只断言文件在、导出了组件：真正渲染它需要 react-dom/server，那一层由 web-render* 的基座覆盖。
  const source = readWebSource('ui/ModalSkeleton.tsx');
  assert.match(source, /export const ModalSkeleton/);
  assert.doesNotMatch(source, /@radix-ui/, '骨架不要引入 Radix：chunk 还没到时它必须能立刻渲染');
});

test('构建配置里 manualChunks 与 manifest 都在位（预算脚本靠 manifest 认入口）', () => {
  const viteConfig = fs.readFileSync(`${repoRoot}/web/vite.config.ts`, 'utf8');
  assert.match(viteConfig, /manualChunks/);
  assert.match(viteConfig, /manifest:\s*true/);
  // react 三个包必须同组（拆成两个 chunk 会各带一份 React，hooks 直接崩）。
  assert.match(viteConfig, /name: 'vendor-react', packages: \['react', 'react-dom', 'scheduler'\]/);
});
