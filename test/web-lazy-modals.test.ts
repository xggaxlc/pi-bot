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
 *    都被 `open` 条件包住（`{open ? <Suspense>…` 形态，外面还可以有一层 `ErrorBoundary`，见 D221），否则一进
 *    页面就把 9 个 chunk 全拉下来、白拆。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi, repoRoot } from './helpers/web.js';

/**
 * G-20：弹窗**本体**要能静态渲染。必须在 import 任何弹窗之前装上（下面所有弹窗都是 `importWeb` 动态 import）。
 * 见 `helpers/web.ts` 的 `installSsrDialogPortal` 与 `helpers/ssr-dialog-portal.mjs`：Radix 的 `Dialog.Portal`
 * 在服务端渲染 null（container 由 `useLayoutEffect` 置位，服务端不跑 effect），不换掉它整个弹窗都是空字符串。
 */
installSsrDialogPortal();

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

/**
 * 能不能当元素类型用：函数 / 类组件，或被 `React.memo` / `forwardRef` 包过的对象。
 *
 * `typeof === 'function'` 不够用了：首屏还债第二轮把 `QueuedMessageRow`（`React.memo(...)`，导出的是带
 * `$$typeof` 的对象）也搬进了懒加载，它照样是合法元素类型。只认函数会让这条接线断言误红。
 */
const isComponentType = (value: unknown): boolean =>
  typeof value === 'function' ||
  (typeof value === 'object' && value !== null && typeof (value as { $$typeof?: unknown }).$$typeof === 'symbol');

const SOURCES = [
  'app/App.tsx',
  'features/chat/ChatArea.tsx',
  'features/chat/area/ChatAreaModals.tsx',
  'features/chat/area/QueuedMessagesPanel.tsx',
  'features/sidebar/Sidebar.tsx',
  'features/inspector/CapabilitiesSection.tsx',
];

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
    assert.ok(
      isComponentType(exported),
      `${wiring.source} 的 ${wiring.tag} 取的是 ${wiring.module} 的 ${wiring.exportName}，但那个导出是 ${typeof exported}`,
    );
  }
});

test('懒加载接线：重弹窗与工作台面板一个都不少（设置 / Bot 编辑 / 记忆 / 定时表单 / 工作台 / 全部停止 …）', () => {
  const modules = new Set(allWiring.map((wiring) => wiring.module));
  for (const required of [
    'features/settings/SettingsModal',
    'components/EditBotModal',
    'components/CreateBotModal',
    'components/CloneBotModal',
    'features/dialogs/MemoryManagerModal',
    'features/board/ScheduleTaskModal',
    'features/board/ScheduleRunsDialog',
    'features/chat/BotHandoffDialog',
    'features/sidebar/TopicHistoryDialog',
    'features/board/RightTaskPanel',
    'features/chat/StopAllDialog',
  ]) {
    assert.ok(modules.has(required), `${required} 应当走 React.lazy（否则它整个进了首屏）`);
  }
});

test('懒加载是真的延后：这些模块没有任何一处被静态 import（否则 chunk 会随入口一起下）', () => {
  const lazyModules = [...new Set(allWiring.map((wiring) => wiring.module.split('/').pop()))];
  const files = [
    'app/App.tsx',
    'features/chat/ChatArea.tsx',
    'features/chat/area/ChatAreaModals.tsx',
    'features/chat/area/QueuedMessagesPanel.tsx',
    'features/inspector/CapabilitiesSection.tsx',
    'features/chat/ChatMessageList.tsx',
    'features/sidebar/Sidebar.tsx',
    'features/board/RightTaskPanel.tsx',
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
  const app = readWebSource('app/App.tsx');
  const chatArea = readWebSource('features/chat/ChatArea.tsx');
  const chatAreaModals = readWebSource('features/chat/area/ChatAreaModals.tsx');
  const capabilities = readWebSource('features/inspector/CapabilitiesSection.tsx');

  // 每个挂载点都必须写成 `{cond ? (<Suspense …>…) : null}`，并且包了 Suspense + 骨架。
  const sites: Array<[string, string]> = [
    [app, 'settingsOpen'],
    [app, 'editingBot'],
    [app, 'createBotOpen'],
    [app, 'cloningBot'],
    [chatArea, 'rightPanelOpen'],
    [chatAreaModals, 'handoffOpen'],
    [chatAreaModals, 'openTopic'],
    [chatAreaModals, 'scheduleModalOpen'],
    [chatAreaModals, 'runsDialogSchedule'],
    [chatAreaModals, 'stopAllDialogOpen'],
    [capabilities, 'memoryModalOpen'],
  ];
  for (const [source, condition] of sites) {
    // D221：挂载点外面多了一层 `<ErrorBoundary>`（chunk 404 不许整页白），Suspense 仍必须在里面。
    const pattern = new RegExp(`\\{${condition}\\s*\\?\\s*\\(\\s*\\n?\\s*(?:<ErrorBoundary\\b[^>]*>\\s*\\n?\\s*)?<Suspense`);
    assert.match(source, pattern, `${condition} 的弹窗应当是 \`{${condition} ? <Suspense …>\` 条件挂载`);
  }
  // 骨架不能省：白屏是“不能白屏”那条验收的直接对照。
  assert.match(app, /fallback=\{<ModalSkeleton/, 'App 的懒弹窗都要有 ModalSkeleton 兜底');
  assert.match(chatArea, /fallback=\{<InspectorSkeleton/, 'ChatArea 的工作台面板要有 InspectorSkeleton 兜底');
  assert.match(chatAreaModals, /fallback=\{<ModalSkeleton/, 'ChatAreaModals 的懒弹窗都要有 ModalSkeleton 兜底');
  assert.match(capabilities, /fallback=\{<ModalSkeleton/);
});

test('Suspense 骨架组件本身可渲染（纯静态、不依赖 Radix）', async () => {
  const modalSkeleton = readWebSource('ui/ModalSkeleton.tsx');
  assert.match(modalSkeleton, /export const ModalSkeleton/);
  assert.doesNotMatch(modalSkeleton, /@radix-ui/, '骨架不要引入 Radix：chunk 还没到时它必须能立刻渲染');

  const inspectorSkeleton = readWebSource('ui/InspectorSkeleton.tsx');
  assert.match(inspectorSkeleton, /export const InspectorSkeleton/);
  assert.doesNotMatch(inspectorSkeleton, /@radix-ui/, '工作台骨架不要引入 Radix');

  const { ModalSkeleton } = await importWeb<Record<string, unknown>>('ui/ModalSkeleton');
  const { InspectorSkeleton } = await importWeb<Record<string, unknown>>('ui/InspectorSkeleton');
  const modalHtml = await renderUi(h(ModalSkeleton as any, { label: '加载中…' }));
  assert.ok(modalHtml.includes('role="status"') && modalHtml.includes('加载中…'));
  const inspectorHtml = await renderUi(h(InspectorSkeleton as any));
  assert.ok(inspectorHtml.includes('role="status"') && inspectorHtml.includes('正在加载工作台…'));
});

test('构建配置里 manualChunks 与 manifest 都在位（预算脚本靠 manifest 认入口）', () => {
  const viteConfig = fs.readFileSync(`${repoRoot}/web/vite.config.ts`, 'utf8');
  assert.match(viteConfig, /manualChunks/);
  assert.match(viteConfig, /manifest:\s*true/);
  // react 三个包必须同组（拆成两个 chunk 会各带一份 React，hooks 直接崩）。
  assert.match(viteConfig, /name: 'vendor-react', packages: \['react', 'react-dom', 'scheduler'\]/);
});

// ------------------------------------------------------- G-20：弹窗**本体**（不只是接线）
//
// 上面几条只证明「接线对、具名导出是函数」。接线正确之后剩下的唯一失败面就是**弹窗本体**：缺一个必需 prop、
// hook 顺序写错、内部抛错、依赖了只有 App 才提供的 Provider —— 这些全被 `React.lazy` 掩盖，用户点开就是白屏。
// 所以这里给每一条懒加载弹窗做一次最小 props 的静态渲染（`renderUi`，react-dom/server，无 jsdom / RTL）。

/** 假数据只要够首屏：SSR 不跑 effect，所以这些弹窗一条网络请求都不会发出去。 */
const BOT = {
  id: 'bot-a',
  name: 'ALPHA',
  icon: 'robot',
  color: 'emerald',
  group: 'default',
  soul: '',
  model: { provider: 'fake', modelId: 'fake-1' },
};
const PEER = { ...BOT, id: 'bot-b', name: 'BETA' };
const TASK = {
  id: 't-1',
  title: '一张工单',
  spec: '做点事',
  priority: 'normal',
  status: 'running',
  fromBotId: BOT.id,
  toBotId: PEER.id,
  progress: '',
  result: '',
  error: '',
  createdAt: 1,
  updatedAt: 1,
};
const SCHEDULE = {
  id: 'st-1',
  botId: BOT.id,
  title: '每天巡检',
  prompt: '巡检',
  kind: 'every',
  cronExpr: '',
  everyMs: 3_600_000,
  atMs: null,
  timezone: 'UTC',
  enabled: true,
  deleteAfterRun: false,
  runningRunId: null,
  runtimeTaskId: null,
  nextRunAt: 2,
  lastRunAt: null,
  lastStatus: 'idle',
  lastResult: '',
  lastError: '',
  runCount: 0,
  consecutiveFailures: 0,
  createdBy: 'user',
  createdAt: 1,
  updatedAt: 1,
};

const noop = () => {};
const asyncNoop = async () => {};

interface ModalCase {
  /** 相对 `web/src` 的模块路径，和 `React.lazy` 接线里的那个一致。 */
  module: string;
  exportName: string;
  props: Record<string, unknown>;
  /**
   * 必须出现在 HTML 里的文案。取两条：一条是弹窗自己的静态地标（证明本体真的渲染了），
   * 一条最好来自 props（证明 props 真的进了本体）。避免跨插值边界 —— React 会在相邻文本节点间插 `<!-- -->`。
   */
  landmarks: string[];
  /** `false` = 不是 Radix Dialog（内联组件，比如排队行）；默认按弹窗断言 `role="dialog"`。 */
  dialog?: boolean;
}

const MODAL_CASES: ModalCase[] = [
  {
    module: 'features/settings/SettingsModal',
    exportName: 'SettingsModal',
    props: { open: true, onOpenChange: noop, allBots: [BOT], activeBot: BOT, availableModels: [] },
    landmarks: ['平台设置', '模型厂商'],
  },
  {
    module: 'components/EditBotModal',
    exportName: 'EditBotModal',
    props: { open: true, onOpenChange: noop, bot: BOT, onSaved: asyncNoop },
    landmarks: ['编辑智能体', '人设（SOUL）'],
  },
  {
    module: 'components/CreateBotModal',
    exportName: 'CreateBotModal',
    props: { open: true, onOpenChange: noop, groups: [], onCreate: asyncNoop },
    landmarks: ['新建智能体 (Bot)', '立即创建'],
  },
  {
    module: 'components/CloneBotModal',
    exportName: 'CloneBotModal',
    props: { open: true, onOpenChange: noop, bot: BOT, onClone: asyncNoop },
    landmarks: ['新智能体名称', 'ALPHA'],
  },
  {
    module: 'features/dialogs/MemoryManagerModal',
    exportName: 'MemoryManagerModal',
    props: { open: true, onOpenChange: noop, activeBot: BOT, conversationId: '1' },
    landmarks: ['长期记忆管理', 'L1 事实条目', 'ALPHA'],
  },
  {
    module: 'features/board/ScheduleTaskModal',
    exportName: 'ScheduleTaskModal',
    props: { open: true, onOpenChange: noop, bot: BOT, onSave: asyncNoop },
    landmarks: ['新建定时任务', '执行指令（Prompt）', 'ALPHA'],
  },
  {
    module: 'features/board/ScheduleRunsDialog',
    exportName: 'ScheduleRunsDialog',
    props: { open: true, onOpenChange: noop, schedule: SCHEDULE, allBots: [BOT] },
    landmarks: ['每天巡检', '暂无执行记录'],
  },
  {
    module: 'features/chat/BotHandoffDialog',
    exportName: 'BotHandoffDialog',
    props: { open: true, onOpenChange: noop, task: TASK, fromBot: BOT, toBot: PEER, allBots: [BOT, PEER] },
    landmarks: ['执行目标 (Spec)', '立即中止', '一张工单'],
  },
  {
    module: 'features/sidebar/TopicHistoryDialog',
    exportName: 'TopicHistoryDialog',
    props: { open: true, onOpenChange: noop, conversationId: '1', topic: null, allBots: [BOT] },
    landmarks: ['只读', '加载更多'],
  },
  {
    // 首屏还债第二轮（perf/web-headroom）：分组命名弹窗从首屏闭包搬到这里。
    module: 'components/GroupNameModal',
    exportName: 'GroupNameModal',
    props: { open: true, onOpenChange: noop, mode: 'create', onSubmit: asyncNoop },
    landmarks: ['新建文件夹 / 分组', '文件夹名称'],
  },
  {
    // 首屏还债第二轮：队列消息的全文预览弹窗。
    module: 'features/dialogs/TextPreviewDialog',
    exportName: 'TextPreviewDialog',
    props: { open: true, onOpenChange: noop, title: '排队中消息', content: '第一行\n第二行全文' },
    landmarks: ['排队中消息', '第二行全文'],
  },
  {
    // 首屏还债第二轮：Bot 间结构化消息 / 压缩摘要的全文弹窗（正文走 MessageRenderer）。
    module: 'features/dialogs/MessageDialog',
    exportName: 'MessageDialog',
    props: { open: true, onOpenChange: noop, title: '收到 PM 的消息', content: '正文里的一行', allBots: [BOT] },
    landmarks: ['收到 PM 的消息', '正文里的一行'],
  },
  {
    // 首屏还债第二轮：图片大图查看（遮罩整屏，radix Dialog 负责 Esc 与焦点陷阱）。
    module: 'features/dialogs/ImageLightbox',
    exportName: 'ImageLightbox',
    props: {
      images: [{ url: '/shot-a.png', name: '截图一' }, { url: '/shot-b.png', name: '截图二' }],
      index: 0,
      onIndexChange: noop,
    },
    landmarks: ['截图一', '原图'],
  },
  {
    // 首屏还债第二轮：排队消息行（内联，不是弹窗；导出是 `React.memo` 的对象）。
    module: 'features/chat/QueuedMessageRow',
    exportName: 'QueuedMessageRow',
    dialog: false,
    props: {
      item: { id: 'temp-queue-1', text: '排队中的一条消息', mode: 'followUp', origin: 'user' },
      allBots: [BOT],
      onCancelQueue: noop,
    },
    landmarks: ['排队中的一条消息'],
  },
  {
    // R-17 段 3（D209）：删除弹窗加了「连对话一起删」的勾选（默认不勾），从侧栏搬进懒加载 chunk。
    module: 'features/dialogs/BotDataDialogs',
    exportName: 'DeleteBotDialog',
    props: { open: true, onOpenChange: noop, bot: BOT, onDelete: asyncNoop },
    landmarks: ['删除智能体「ALPHA」', '同时删除这个 Bot 的对话记录（不可恢复）'],
  },
  {
    // R-17 段 3（D209）：导出入口 —— 只读 zip，文件名只认服务端响应头。
    module: 'features/dialogs/BotDataDialogs',
    exportName: 'ExportBotDialog',
    props: { open: true, onOpenChange: noop, bot: BOT },
    landmarks: ['导出智能体「ALPHA」', '不含密钥'],
  },
  {
    // Phase 2 首屏瘦身：右侧工作台面板按需懒加载。
    module: 'features/board/RightTaskPanel',
    exportName: 'RightTaskPanel',
    dialog: false,
    props: { open: true, onClose: noop, tasks: [], allBots: [BOT], activeBot: BOT, onSelectTask: noop },
    landmarks: ['工作台', '后台任务 · 协作 · 定时 · 运行状态'],
  },
  {
    // Phase 2 首屏瘦身：「全部停止」确认弹窗按需懒加载。
    module: 'features/chat/StopAllDialog',
    exportName: 'StopAllDialog',
    props: { open: true, onOpenChange: noop, botId: BOT.id, botName: BOT.name, conversationId: 'conv-1', preview: null },
    landmarks: ['全部工作？', '停掉这个 Bot 发起的全部工作'],
  },
];

test('G-20 每个懒加载弹窗的本体都能静态渲染：不抛错，并真的渲染出 role="dialog" 与关键地标', async () => {
  // 覆盖完整性：源码里抓到的每一条 lazy 接线都必须有渲染用例，否则新加一个弹窗会静默漏掉。
  const covered = new Set(MODAL_CASES.map((modalCase) => `${modalCase.module}#${modalCase.exportName}`));
  for (const wiring of allWiring) {
    assert.ok(
      covered.has(`${wiring.module}#${wiring.exportName}`),
      `${wiring.source} 的 ${wiring.tag} 没有静态渲染用例（MODAL_CASES 里缺 ${wiring.module}#${wiring.exportName}）`,
    );
  }

  for (const modalCase of MODAL_CASES) {
    const name = `${modalCase.module}#${modalCase.exportName}`;
    const imported = await importWeb<Record<string, unknown>>(modalCase.module);
    const component = imported[modalCase.exportName];
    assert.ok(isComponentType(component), `${name} 不是组件`);

    let html = '';
    await assert.doesNotReject(
      async () => {
        html = await renderUi(h(component, modalCase.props));
      },
      undefined,
      `${name} 的弹窗本体静态渲染抛错了（用户点开就是白屏）`,
    );

    // Radix Content 的地标：本体真的挂上了，而不是渲染成空字符串。内联组件（`dialog: false`）没有这一层。
    if (modalCase.dialog !== false) {
      assert.ok(html.includes('role="dialog"'), `${name} 没有渲染出 role="dialog"，HTML 长度 ${html.length}`);
    }
    for (const landmark of modalCase.landmarks) {
      assert.ok(
        html.includes(landmark),
        `${name} 的 HTML 里找不到地标「${landmark}」：${html.replace(/\s+/g, ' ').slice(0, 300)}`,
      );
    }
  }
});

test('G-20 反证：删掉一个必需 prop，这条渲染用例必须抛错（不是空壳断言）', async () => {
  // 负控：`MemoryManagerModal` 的 `activeBot` 是必需的（标题与 MEMORY.md 归属都读它）。删掉之后
  // renderToStaticMarkup 必须抛 —— 如果哪天这条变绿，说明上面的用例也测不出"缺 prop"了。
  const imported = await importWeb<Record<string, unknown>>('features/dialogs/MemoryManagerModal');
  await assert.rejects(
    async () => {
      await renderUi(h(imported.MemoryManagerModal, { open: true, onOpenChange: noop, conversationId: '1' }));
    },
    /Cannot read properties of undefined/,
    '缺 activeBot 时必须抛错',
  );
});
