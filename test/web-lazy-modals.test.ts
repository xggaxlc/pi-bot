/**
 * `React.lazy` 接线（W-b，07-web-perf F3）：9 个重弹窗拆成异步 chunk 之后，**唯一**能在构建期之外出错的地方就是
 * 接线写错——`import('./components/X').then((m) => ({ default: m.Y }))` 里 `Y` 写错时，`tsc` 不会报
 * （模块命名空间是 any 的兄弟），`vite build` 也不会报，只有**用户第一次点开那个弹窗**时才会炸出
 * "Cannot read properties of undefined"，而那时 chunk 已经下完了、界面一片白。
 *
 * 所以这里做三件事（`web/src` 全局扫，不维护文件名单；实现见 `helpers/web-ast.ts`）：
 * 1. 把**每一条** `React.lazy` 接线抓出来，逐条 `importWeb` 那个模块，断言它**真的有那个具名导出**、
 *    而且导出的东西是组件（函数 / 带 render 的类）。
 * 2. 断言懒加载是**真的延后**的：没有一处静态 import 了那些模块；每条接线都能反查到挂载点；
 *    挂载点带条件（`{cond ? …}` / `cond && …` / `if (cond) return …`）且有真骨架 —— 否则一进页面就把
 *    三十来个 chunk 全拉下来，白拆。
 * 3. 白名单（`ALWAYS_MOUNTED` / `BARE_FALLBACK_BY_DESIGN`）每条都写理由，而且必须仍然命中挂载点。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi, repoRoot } from './helpers/web.js';
import {
  buildMountIndex,
  findLazyWirings,
  findStaticImports,
  listWebSources,
  type LazyWiring,
} from './helpers/web-ast.js';

/**
 * G-20：弹窗**本体**要能静态渲染。必须在 import 任何弹窗之前装上（下面所有弹窗都是 `importWeb` 动态 import）。
 * 见 `helpers/web.ts` 的 `installSsrDialogPortal` 与 `helpers/ssr-dialog-portal.mjs`：Radix 的 `Dialog.Portal`
 * 在服务端渲染 null（container 由 `useLayoutEffect` 置位，服务端不跑 effect），不换掉它整个弹窗都是空字符串。
 */
installSsrDialogPortal();

/**
 * 懒加载接线里**哪些是挂载点、条件是什么、兜底是哪个骨架**，全部由 `test/helpers/web-ast.ts` 从 AST 反推
 * （D226，D225 的 P1）。旧版是三条正则 + 两份手写名单（`SOURCES` 抓接线的文件、`sites` 列挂载点），
 * 实测有三个洞：`App.tsx` 的 `{createGroupOpen ? …}` 不在 `sites` 里；`Sidebar.tsx` 的条件是
 * `{onRenameGroup && groupToRename ? …}`（`LogicalExpression`，`cond ?` 写不出来）；`QueuedMessagesPanel` 的
 * `fallback={displayedQueue.map(...)}` 不是 `JSXElement`。最刺眼的是：把 App 的 `fallback={<ModalSkeleton/>}`
 * 改成 `fallback={null}`，旧版 8/8 全绿。
 *
 * 现在没有手写名单了 —— 接线从 `web/src` 里**扫出来**，挂载点从接线**反查**：
 * 新增一条 `lazy()` 却不挂载、或挂载时不带条件 / 不带骨架，对应的断言都会红。
 */
const allWiring: LazyWiring[] = listWebSources().flatMap((file) => findLazyWirings(file));
/** 标签名 → 全部挂载点。同样是扫出来的，扫不到就是空的。 */
const mountsByTag = buildMountIndex(allWiring.map((wiring) => wiring.tag));

/**
 * 挂载点**不在条件里**也安全的例外 —— 每一条都要说清「为什么它不会在首屏被拉下来」，不许当下不红的垃圾桶。
 * 判据是**父组件 / 所在分支本身**就不渲染，不是「这条先通融一下」。
 */
const ALWAYS_MOUNTED: Record<string, string> = {
  'features/chat/area/QueuedMessagesPanel.tsx#QueuedMessageRow':
    '排队行由 QueuedMessagesPanel 渲染，而它开头就 `if (!queue || queue.length === 0) return null`：没有排队消息时整个面板不挂载，chunk 不随首屏下。',
  'features/settings/modal/ContextTab.tsx#ModelCompactionTable':
    '同上：ContextTab 只在「上下文」页签激活时渲染，按模型覆盖那张表跟着页签一起到。',
};

/**
 * `fallback` 是 `null` 的例外。留空的兜底等于「chunk 没到时这块不出内容」——弹窗上就是白屏，
 * 所以只允许**内联**的小块，并且要写清为什么不会跳版。
 */
const BARE_FALLBACK_BY_DESIGN: Record<string, string> = {};

/** 名单键：`<相对路径>#<标签>`。同一个标签可能在两个文件里各有一条接线（`GroupNameModal`），所以键里带路径。 */
const keyOf = (entry: { relPath: string; tag: string }): string => `${entry.relPath}#${entry.tag}`;

/** 别处已经有「本体静态渲染」用例的懒加载模块 —— 值是那个测试文件，改坏了知道去哪找。 */
const SSR_COVERED_ELSEWHERE: Record<string, string> = {
  'features/chat/ChatArea.tsx#TodoPanel': 'test/web-render-todo-panel.test.ts',
  'features/settings/modal/SettingsTabContent.tsx#UsageTab': 'test/web-render-usage.test.ts',
  'features/settings/modal/SettingsTabContent.tsx#ScheduleTab': 'test/web-render-schedule-tab.test.ts',
  'features/settings/modal/SettingsTabContent.tsx#McpTab': 'test/web-render-mcp-tab.test.ts',
  'features/settings/modal/SettingsTabContent.tsx#AcpTab': 'test/web-render-acp-tab.test.ts',
  'features/settings/modal/SettingsTabContent.tsx#ExtensionsTab': 'test/v1-extensions-removal.test.ts',
};

/**
 * **存量缺口**：能 import、能查到挂载点，但没有「本体渲染出来长什么样」的用例。
 *
 * 列在这里是为了让欠账可见，不是认可它安全。D226 把扫描范围从 6 个文件放大到整个 `web/src` 才看见这 8 个
 * —— 旧口径从来没红过。补一条静态渲染用例就从这里删一行（「四张名单不许腐烂」会逼着删）。
 */
const NO_RENDER_CASE_YET: Record<string, string> = {
  'features/settings/modal/SettingsTabContent.tsx#ProvidersTab': '模型厂商页：表单 + 列表，纯展示',
  'features/settings/modal/SettingsTabContent.tsx#EnvironmentsTab': '远程机器页：表单 + 列表',
  'features/settings/modal/SettingsTabContent.tsx#SecurityTab': '安全设置页：表单',
  'features/settings/modal/SettingsTabContent.tsx#SkillsTab': '技能页：列表',
  'features/settings/modal/SettingsTabContent.tsx#TemplatesPanel': '模板页：列表',
  'features/settings/modal/SettingsTabContent.tsx#AboutTab': '关于页：纯文案',
  'features/settings/modal/SettingsTabContent.tsx#BrowserTab': '浏览器设置页：安装扩展 + 本机/远程连接列表',
  'features/settings/modal/ContextTab.tsx#ModelCompactionTable': '按模型覆盖表：纯展示 + 草稿态',
};

/**
 * 能不能当元素类型用：函数 / 类组件，或被 `React.memo` / `forwardRef` 包过的对象。
 *
 * `typeof === 'function'` 不够用了：首屏还债第二轮把 `QueuedMessageRow`（`React.memo(...)`，导出的是带
 * `$$typeof` 的对象）也搬进了懒加载，它照样是合法元素类型。只认函数会让这条接线断言误红。
 */
const isComponentType = (value: unknown): boolean =>
  typeof value === 'function' ||
  (typeof value === 'object' && value !== null && typeof (value as { $$typeof?: unknown }).$$typeof === 'symbol');

test('懒加载接线：源码里能抓到的每一条 React.lazy 都指向真实存在的具名导出', async () => {
  assert.ok(
    allWiring.length >= 9,
    `应当至少有 9 条 lazy 接线，实际 ${allWiring.length} 条：${JSON.stringify(allWiring.map((wiring) => wiring.tag))}`,
  );
  for (const wiring of allWiring) {
    const imported = await importWeb<Record<string, unknown>>(wiring.module);
    const exported = imported[wiring.exportName];
    assert.ok(
      isComponentType(exported),
      `${wiring.relPath}:${wiring.line} 的 ${wiring.tag} 取的是 ${wiring.module} 的 ${wiring.exportName}，但那个导出是 ${typeof exported}`,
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
    'features/desktop/DesktopPanel',
    'features/chat/StopAllDialog',
  ]) {
    assert.ok(modules.has(required), `${required} 应当走 React.lazy（否则它整个进了首屏）`);
  }
});

test('懒加载是真的延后：web/src 里没有任何一处静态 import 了懒加载模块', () => {
  // 旧版只查 8 个文件，等于「换个文件静态 import 就漏」；现在整棵 web/src 都查。
  const lazyExportNames = new Set(allWiring.map((wiring) => wiring.exportName));
  const offenders: string[] = [];
  for (const file of listWebSources()) {
    for (const statement of findStaticImports(file)) {
      if (statement.typeOnly || !statement.source.startsWith('.')) continue;
      for (const name of statement.names) {
        if (lazyExportNames.has(name)) {
          offenders.push(`${file}:${statement.line} 静态 import 了 ${name}（来自 ${statement.source}）`);
        }
      }
    }
  }
  assert.deepEqual(offenders, [], '这些静态 import 会把懒加载模块拖回入口 chunk（chunk 会随入口一起下）');
});

test('每条 lazy 接线都至少有一个挂载点（新加 lazy 却忘了挂 → 这里红）', () => {
  const orphans = allWiring
    .filter((wiring) => (mountsByTag.get(wiring.tag) ?? []).length === 0)
    .map((wiring) => `${wiring.relPath}:${wiring.line} ${wiring.tag} → ${wiring.module}`);
  assert.deepEqual(orphans, [], '这些懒加载接线在 web/src 里找不到任何挂载点：多出来一个 chunk，或者挂载点忘了写');
});

test('懒挂载点是条件挂载：{cond ? …} / cond && … / if (cond) return … 三种都认', () => {
  const offenders: string[] = [];
  for (const [tag, mounts] of mountsByTag) {
    for (const mount of mounts) {
      if (!mount.unconditional) continue;
      const key = `${mount.relPath}#${tag}`;
      if (ALWAYS_MOUNTED[key] !== undefined) continue;
      offenders.push(`${key}:${mount.line}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    '这些挂载点没有条件，一进页面就会把 chunk 拉下来；真要常挂请写进 ALWAYS_MOUNTED 并说明理由',
  );
});

test('懒挂载点必须有真正的骨架：Suspense 的 fallback 不许缺、不许是 null', () => {
  // D225 实测的假绿就在这一句上：把 App 的 `fallback={<ModalSkeleton/>}` 改成 `fallback={null}`，旧正则版全绿。
  const offenders: string[] = [];
  for (const [tag, mounts] of mountsByTag) {
    for (const mount of mounts) {
      if (!mount.bareFallback) continue;
      const key = `${mount.relPath}#${tag}`;
      if (BARE_FALLBACK_BY_DESIGN[key] !== undefined) continue;
      offenders.push(`${key}:${mount.line}（fallback=${mount.fallback ?? '缺失'}）`);
    }
  }
  assert.deepEqual(offenders, [], 'chunk 没到时会白屏一下：这些懒挂载点缺 Suspense 兜底（或兜底就是 null）');
});

test('四张名单不许腐烂：每条都必须仍然命中真实的挂载点 / 接线', () => {
  // 挂载点被删、条件被补上、骨架被加回来、模块被删之后，名单里那行就没人回来删 —— 这条负责逼着删。
  const knownMounts = new Set<string>();
  for (const [tag, mounts] of mountsByTag) for (const mount of mounts) knownMounts.add(keyOf({ ...mount, tag }));
  const knownWirings = new Set(allWiring.map((wiring) => keyOf(wiring)));
  const stale = [
    ...Object.keys(ALWAYS_MOUNTED).filter((key) => !knownMounts.has(key)),
    ...Object.keys(BARE_FALLBACK_BY_DESIGN).filter((key) => !knownMounts.has(key)),
    ...Object.keys(SSR_COVERED_ELSEWHERE).filter((key) => !knownWirings.has(key)),
    ...Object.keys(NO_RENDER_CASE_YET).filter((key) => !knownWirings.has(key)),
  ];
  assert.deepEqual(stale, [], '这些名单条目已经不对应任何挂载点 / 接线了（源码改过了），请删掉或改名');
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
    landmarks: ['编辑 Bot', '人设（SOUL）'],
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
    landmarks: ['记忆管理', '核心记忆', 'ALPHA'],
  },
  {
    module: 'features/board/ScheduleTaskModal',
    exportName: 'ScheduleTaskModal',
    props: { open: true, onOpenChange: noop, bot: BOT, onSave: asyncNoop },
    landmarks: ['新建定时任务', '执行指令（Prompt）', 'ALPHA'],
  },
  {
    module: 'features/board/ScheduleDetailModal',
    exportName: 'ScheduleDetailModal',
    props: { open: true, onOpenChange: noop, schedule: SCHEDULE, bot: BOT },
    landmarks: ['每天巡检', '任务内容（执行指令）', '通知方式'],
  },
  {
    module: 'features/board/ScheduleRunsDialog',
    exportName: 'ScheduleRunsDialog',
    props: { open: true, onOpenChange: noop, schedule: SCHEDULE, allBots: [BOT] },
    landmarks: ['每天巡检', '暂无执行记录'],
  },
  {
    module: 'features/dialogs/BotSkillsModal',
    exportName: 'BotSkillsModal',
    props: {
      open: true,
      onOpenChange: noop,
      activeBot: BOT,
      initialCatalog: {
        botId: BOT.id,
        private: [],
        shared: [
          {
            name: 'agent-browser',
            description: '浏览器自动化技能',
            source: 'agents',
            hidden: false,
            dir: '/tmp/skills/agent-browser',
          },
        ],
        counts: { private: 0, shared: 1, indexVisible: 1 },
        roots: {
          private: '/tmp/bot-skills',
          shared: '/tmp/shared-skills',
          agents: '/tmp/agents-skills',
          builtin: '/tmp/builtin-skills',
        },
      },
    },
    landmarks: ['可用技能', 'ALPHA', 'agent-browser'],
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
    landmarks: ['工作台', '运行状态'],
  },
  {
    // Phase 2 首屏瘦身：「全部停止」确认弹窗按需懒加载。
    module: 'features/chat/StopAllDialog',
    exportName: 'StopAllDialog',
    props: { open: true, onOpenChange: noop, botId: BOT.id, botName: BOT.name, conversationId: 'conv-1', preview: null },
    landmarks: ['全部工作？', '停掉这个 Bot 发起的全部工作'],
  },
  {
    // 队列消息撤回主输入框编辑期间 Bot 空闲、点「取消编辑」的去留确认弹窗。
    module: 'features/dialogs/QueueEditIdleDialog',
    exportName: 'QueueEditIdleDialog',
    props: {
      open: true,
      onOpenChange: noop,
      previewText: '等待编辑的原消息',
      attachmentCount: 1,
      hasSavedDraft: true,
      onKeepInComposer: noop,
      onDiscard: noop,
    },
    landmarks: ['智能体已空闲', '继续编辑', '放弃并恢复原草稿', '保留在输入框'],
  },
  {
    // 内置远程电脑桌面面板按需懒加载。
    module: 'features/desktop/DesktopPanel',
    exportName: 'DesktopPanel',
    dialog: false,
    props: { open: true, onClose: noop },
    landmarks: ['电脑桌面', '省流'],
  },
  {
    // 后台命令日志弹窗：ChatArea 顶部任务条与右侧工作台都按需懒加载，SSR 只渲染运行中任务的地标。
    module: 'features/chat/area/BackgroundJobLogModal',
    exportName: 'BackgroundJobLogModal',
    props: {
      open: true,
      onOpenChange: noop,
      conversationId: '101',
      job: {
        id: 'bg_1111aaaa',
        botId: BOT.id,
        conversationId: '101',
        kind: 'shell',
        acpAgent: '',
        acpSessionId: '',
        label: '全量回归测试',
        command: 'npm test',
        envId: 'local',
        daemon: false,
        status: 'running',
        exitCode: null,
        outputBytes: 4096,
        tailPreview: 'PASS test/foo.test.ts',
        error: '',
        createdAt: 1,
        startedAt: 1,
        finishedAt: null,
      },
      onStopJob: asyncNoop,
    },
    landmarks: ['全量回归测试', '终止'],
  },
  {
    // Bot 批量导出 / 导入的「迁移」页签（`web/src/features/transfer/TransferTab.tsx`）：只在页签激活时挂载，
    // 两块面板各自的状态都在组件里，SSR 首帧不发请求。
    module: 'features/transfer/TransferTab',
    exportName: 'TransferTab',
    dialog: false,
    props: { bots: [BOT] },
    landmarks: ['导出 Bot', '导入 Bot'],
  },
];

test('G-20 每个懒加载弹窗的本体都能静态渲染：不抛错，并真的渲染出 role="dialog" 与关键地标', async () => {
  // 覆盖完整性：每一条 lazy 接线都要有「这个模块渲染出来长什么样」的用例，或者显式记一笔欠账。
  const covered = new Set(MODAL_CASES.map((modalCase) => `${modalCase.module}#${modalCase.exportName}`));
  const missing: string[] = [];
  for (const wiring of allWiring) {
    if (covered.has(`${wiring.module}#${wiring.exportName}`)) continue;
    const key = keyOf(wiring);
    if (SSR_COVERED_ELSEWHERE[key] !== undefined || NO_RENDER_CASE_YET[key] !== undefined) continue;
    missing.push(`${key}（${wiring.module}#${wiring.exportName}，第 ${wiring.line} 行）`);
  }
  assert.deepEqual(
    missing,
    [],
    '这些懒加载模块没有静态渲染用例：补进 MODAL_CASES，或写进 SSR_COVERED_ELSEWHERE / NO_RENDER_CASE_YET 并说清为什么',
  );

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
