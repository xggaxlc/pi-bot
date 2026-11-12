# W-f 实施规格 · 前端 store、路由、测试路径

> 基线 `origin/master` @ `fc47e3a`（任务书写 `e27c1c5`；开写前 master 合入 #128 全部停止，体检在新 HEAD 上重数）。只覆盖 W-f：store、路由、`web/src` 重排与测试路径。不改代码、不搬文件、不新编号。
> 不做：W-c 的气泡拆分与 memo、W-h/W-i 的卡片改版、W-q 的 `sinceSeq`、`budget.json` 改数、`serveStatic` 改 fallback。
> 设计原文：[07-web §2 / §3 Phase 2](07-web.md)、[交互稿 §9–§10](07-web-interaction-draft.md)、[work_items 迁移](01-spec-workitems-migration.md)（前端只消费视图，不读表）。C7-4 / C7-5 沿用「自写、不引库」；路径形态与 C7-4 字面不一致，见文末待拍板。

## 0. 结论

**自写 store，不引 zustand / immer / react-router。** React 18.3.1 已有 `useSyncExternalStore`。这三样都会进首屏或强迫首屏多一个 chunk；首屏 gzip 预算 260 KiB，07-web 记载的现状是 **229.5 KiB**，余量约 **12%**（(260−229.5)/260）。W-f 的验收是首屏 **不得 ≥ 240 KiB**。本篇没有重跑 `budget.mjs`，开工以那次输出为准，上限仍是 240，不是「现状 +10.5」。

**要路由，用 hash，不改 `serveStatic`。** 今天没有路由：`web/src` 里除 AboutTab 的 `location.reload` 外没有 `location` / `history` / `hash`。刷新落到 `bots[0]`（`App.tsx:246-248`）。`src/server.ts:274` 的 `serveStatic({ root: './public', precompressed: true })` 后面没有把未知路径回写成 `index.html` 的中间件。history 路径（`/bots/:id`）会 **404**。hash 刷新不丢 Bot，分享可用，服务端零改动。

**先并存、后替换，不双写。** 已迁进 store 的字段从 `App` 的 `useState` 删掉，只留一份。没迁的留在组件里。壳层旧状态在 PR3 合并后删完。设置页内部的 `useState` 不进 store，也不删。

**`lib/workCard.ts` 继续做纯函数。** store 只存行和「开着哪一张」。聚合不进 reducer。

**四个 PR，按序合并。** PR1 只改测试入口；PR2 看板；PR3 会话 + hash；PR4 才 `git mv`。PR2 起可以删对应的旧 `useState`。目录重排不单独提前。

## 1. 现状体检

口径在 `fc47e3a` 的 `web/src` 上用脚本数的，不是 07-web 里过时的行号（那边 App 还是 1136 行）。`useState(` / `useEffect(` 只数调用，import 行不算。

| 指标 | 口径 | 数 |
|---|---|---|
| `web/src` 文件 | `find -type f` | **92**（tsx 63 / ts 28 / css 1），目录 7 个 |
| `App.tsx` | `wc -l` | **1189** |
| `useState(` | 调用次数 | **319**；其中 App **32** |
| `useEffect(` | 调用次数 | **51**；其中 App **9** |
| `fetch(` | 源码调用点 | **5**：`lib/api.ts` 的 `postMessage`、`api()`、`scanEnvironment`、`probeEnvironment`，加 `AboutTab` 的 `GET /health`。另有组件里 `api(` **61** 处、`EventSource` **1** 处（`App.tsx:365`），不重复计入这 5 |
| 弹窗状态 | `useState` 的值直接决定 Dialog / Modal / Lightbox 的 `open` | **31**。壳层 18：App 5（设置 / 编辑 Bot / 新建 / 分组 / 克隆）+ ChatArea 10（含 #128 的 `stopAllOpen`）+ Sidebar 3。其余 13 在设置页、记忆、附件确认里。`StopAllDialog` 内部 6 个 `useState` 是预览/结果，不另算弹窗。`mobileMenuOpen`、`rightPanelOpen` 是抽屉，不计入；右侧抽屉已写 `localStorage` |

App 的 9 个 effect：两个 ref 同步、未读 15s 轮询、切 Bot 清红点、bootstrap、拉会话、SSE、拉话题。SSE 事件：`snapshot` / `entries` / `live` / `task` / `approval` / `approval_resolved` / `schedule` / `global` / `connected`。分身不在 App 里，`SubagentsSection` 自己轮询 `/api/subagents`。

`task` 已有单调保护（`lib/boardUpsert.ts`：`updatedAt` 更旧的丢掉）。`schedule` 事件没有：`App.tsx:474` 按 id 直接覆盖，尽管 `ScheduledTask.updatedAt` 存在。`approval` 的终态不能被 `pending` 复活。`entries` 按 id 合并再按 `seq` 排（`mergeEntries`），不按到达顺序覆盖整表。

W-c 的「约 150 行小 store」**不在这个基线上**（没有 `web/src/store/`）。W-f 不等它。它若先合并，PR2 扩展那一个文件，不另起第二份 tasks。

## 2. store

### 2.1 分片与来源

一个 store，六片。更新时换掉该片的引用，其它片保持原引用。

| 片 | 字段（从 App / 检查器搬） | 来源 |
|---|---|---|
| `session` | bots、groups、models、statuses、templates、version、compaction、globalSettings、`activeBotId` | 首屏 `GET /api/bootstrap`。`global` 仍 250ms 去抖重拉。路由只改 `activeBotId` |
| `threads` | `conversationId`、entries、truncated、live、transcript 状态、topics | 切 Bot：现有 `loadTranscript`（REST）。SSE：`snapshot` 整表替换，`entries` 走 `mergeEntries`（含 `temp-`），`live` 只作用于当前连接。topics 仍按需 |
| `board` | tasks、schedules、`defaultTimezone` | 首屏 `/api/tasks` + bootstrap 里的 schedules。SSE `task` 继续 `upsertTask`。`schedule` **补上**与 task 相同的 `updatedAt` 比较。这是本篇唯一允许的行为差异：更旧的定时事件不再覆盖 |
| `approvals` | 行 | 首屏 `/api/approvals`。SSE 继续 `upsertApproval` / `patchApprovalStatus` |
| `subagents` | `byBotId` | **不进首屏**。检查器展开时才拉，间隔仍用 `lib/pollSchedule.ts`。没有 subagent SSE。W-api-1 之后改为按 id upsert，轮询再删 |
| `ui` | 壳层里值得记住的开合：设置页签、`workId`、移动侧栏。其余 13 个设置页弹窗留在组件 | 纯本地。与 hash 双向同步的只有 bot、settings tab、workId |

`work_items`：前端不读表，也不关心迁移步骤 1–7。行在 W-api-1 之前保持 `BoardTask`。换 `WorkItemView` 是 W-h 的签名改动，不在 W-f 改 `workCard.ts`。

乐观发送：`temp-` 去重原样搬进 `threads` reducer。不新做 07-web 说的 `pending` 表，避免改发送语义。

断线：EventSource 自己重连，**不补差量**（那是 W-q）。今天第二次 `connected` 会重拉 bootstrap + tasks + approvals，**不重拉当前会话**。PR3 把「重拉当前 thread」补上，仍不做 `sinceSeq`。第一次 `connected` 继续跳过（刚 bootstrap 过）。

乱序：同 id 且 `updatedAt` 更旧 → 丢。没有 `updatedAt` 的 `live` 不发明序号，只接受当前这条连接。`snapshot` / `entries` 的 `conversationId` 对不上当前会话 → 丢（snapshot / entries 已如此）。

### 2.2 订阅

```ts
type Listener = () => void;
interface StoreApi {
  get(): State;
  set(recipe: (state: State) => State): void;
  subscribe(listener: Listener): () => void;
}
function useSlice<T>(select: (s: State) => T, eq?: (a: T, b: T) => boolean): T;
```

`useSlice` = `useSyncExternalStore(subscribe, () => select(get()), () => select(get()))`。`eq` 默认 `Object.is`。selector 必须返回片上已有引用或标量。禁止 `s => s.board.tasks.filter(...)` 这种每次新建数组。过滤放进组件的 `useMemo`，依赖的是 selector 返回的原数组。

`set` 不用 immer：手写「只换这一片」。store 模块禁止 import 任何组件，否则懒加载弹窗会被打回入口。

谁订阅什么：时间线只订 `threads.entries`（不定 `live`，不定 `board`）。流式气泡若仍画在列表内部，那是 W-c 要拆的，W-f 不顺手拆。工作卡订 `board` 里自己那一行要用的数组引用，聚合仍调用 `buildWorkCardLayout`。App 禁止 `useSlice(s => s)`。

### 2.3 并存多久

| 阶段 | 真相在哪 | 旧 `useState` |
|---|---|---|
| PR2 前 | 全在组件 | 不动 |
| PR2 合并后 | 看板 / 审批 / 分身缓存在 store；会话仍在 App | **删掉** App 里 tasks、approvals、schedules 三组。禁止 store 与 `useState` 同时写 |
| PR3 合并后 | 会话与壳层 ui 也在 store | **删掉** App 里会话字段和被 hash 取代的开合。到这里壳层旧状态清完 |
| 永远不迁 | 设置表单、记忆编辑、行内草稿 | 留在组件。它们不是服务端投影 |

删除条件：该字段的每个读取点都改成 `useSlice` 或只在命令里 `get()`，`npm test` 与现有 `renderUi` 测试全绿。不靠功能开关长期双写。

## 3. 路由

### 3.1 现在没有，要有

不引入的代价：刷新总是第一个 Bot；设置页签、工作详情、话题层全丢；无法把链接指到某个 Bot。交互稿 §10.3 写 Phase 1 用全屏层代替 `/routines`、`/inbox`、工作详情路由，那是为了不等 W-f，不是永久不要 URL。

### 3.2 用 hash

| hash | 含义 |
|---|---|
| `#/b/:botId` | 当前会话 |
| `#/b/:botId/settings/:tab` | 设置打开且停在该页签 |
| `#/b/:botId/work/:workId` | 工作详情开着（仍是今天的全屏层，不改布局） |

空 hash：与今天一样选 `bots[0]`，然后 `replace` 成 `#/b/<id>`，避免刷新又丢。未知 botId：不发会话请求，退回第一个并 `replace`。解析与序列化是纯函数，放 `web/src/store/route.ts`，**≤ 100 行**，node 单测。监听 `hashchange`。不使用 History API，因此不需要服务端 fallback。

### 3.3 为什么不是 history

`serveStatic` 找不到文件就结束，没有下一跳。给 `/bots/x` 加「回 index.html」必须新写中间件，而且要同时满足：`/api`、`/health`、`/assets` 的 404 仍是 404；带扩展名的缺失文件不能变成 `index.html` 的 200（否则懒加载 chunk 失败会白屏，预算脚本看不出来）。本篇不写这段中间件。若待拍板否决 hash，fallback 单独一个 PR，路由 PR 不得先于它合并。

## 4. 目录与 17 个测试

### 4.1 目标树（落位，不是一次搬完）

```text
web/src/
  store/          PR2 新建：createStore、六片、route.ts。不搬旧文件
  app/            PR3：hash 接线，≤ 100 行
  lib/            纯函数留下（workCard、boardUpsert、entryOrder、pollSchedule…）
  components/     PR4 才按 feature 搬；每提交 ≤ 20 个文件
  features/       只收 PR4 搬进去的壳，以及以后 W-h/W-i 的新文件
  ui/  copy/  types/   不动
```

`lib/api.ts` 本期不改名为 `data/api.ts`。搬它会让 61 处调用一起动，和 store 无关。

`git mv` 顺序：先 `lib/` 里**没有**组件依赖的纯函数（一批），再 `components/inspector/`，再设置页，最后 `ChatArea` / `Sidebar` / `App`。每批同提交改掉测试里的路径字符串。不要一个 PR 里搬全部 92 个文件。

### 4.2 测试

`grep -rl "'../web/src" test` 在本基线是 **17** 个文件（不含 `test/helpers/web.ts` 注释里的例子）。`importWeb` / `readWebSource` 已在用的是另外 9 个：`tool-entry`、`update-badge`、`web-budget`、`web-code-highlight`、`web-lazy-modals`、`web-polling`、`web-render-stability`、`web-render-workcard`、`web-render`。这 9 个的路径字符串在 PR4 仍要改，不能只盯着 17。

17 个文件与迁法（PR1，**不搬产品文件**）：值 import 全部改 `importWeb('相对 web/src 的路径')`。下面三处 `process.cwd()` 读源码改 `readWebSource`，否则只改 import 仍会 ENOENT：

| 文件 | 现在指向 | 迁法 |
|---|---|---|
| `compaction-hint.test.ts` | `lib/compactionHint`；另 `readSource('web/src/components/ChatMessageList.tsx')` | `importWeb` + `readWebSource` |
| `composer-interaction.test.ts` | `components/Composer` | `importWeb` |
| `dispatch-card.test.ts` | `lib/dispatchCollapse` | `importWeb` |
| `document-attachments.test.ts` | `lib/attachments` | `importWeb` |
| `drafts.test.ts` | `lib/drafts` | `importWeb` |
| `entry-merge.test.ts` | `lib/entryOrder` | `importWeb` |
| `message-copy.test.ts` | `lib/messageText`、`ChatMessageList`、`lib/attachments` | `importWeb` |
| `model-thinking.test.ts` | `lib/modelThinking` | `importWeb` |
| `model-vision-input.test.ts` | `ChatMessageList` | `importWeb` |
| `pending-attachments.test.ts` | `lib/pendingAttachments` | `importWeb` |
| `receipt-wording.test.ts` | `import type` 自 `types`；另 `botMessageKind`、`ChatMessageList`、`ChatArea` | 值走 `importWeb`。类型 import 收进 `test/helpers/web-types.ts` 再导出，全仓库只留这一处静态路径 |
| `sidebar-group-unread.test.ts` | `Sidebar`、`lib/unread` | `importWeb` |
| `spec-collapse.test.ts` | `lib/specCollapse`；另 `readFileSync(...BotHandoffDialog.tsx)` | `importWeb` + `readWebSource` |
| `transcript-switch-loading.test.ts` | `lib/transcriptLoad`；另读 `App.tsx` 与 `ChatArea.tsx` | `importWeb` + `readWebSource` |
| `unread-indicators.test.ts` | `lib/unread` | `importWeb` |
| `web-components-robustness.test.ts` | `modelThinking`、`BotHandoffDialog`、`EditMcpModal`、`api`、`ChatMessageList`、`ChatArea`、`MessageRenderer` | `importWeb` |
| `worker-spec-view.test.ts` | `lib/taskExecutionView` | `importWeb` |

PR1 验收：`grep -rl "'../web/src" test` 只剩 `web-types.ts`（若类型文件仍用该字符串）和 helper 注释；`npm test` 绿。

> **PR1 已落地**（分支 `perf/web-headroom`，17 个文件全部迁完，没动 `web/src` 的任何产品文件）：
> `grep -rl "'../web/src" test` **零命中** —— 类型再导出集中在新文件 `test/helpers/web-types.ts`，那里写的是
> `'../../web/src/…'`，不匹配上面那个模式。三处读源码的改成 `readWebSource()`，值一律 `importWeb()`。
> `npm test` 1125 条全绿（与基线同数）。PR2 开始可以直接扩 `store/`，不必再碰这 17 个文件。

## 5. 与 W-h / W-i 的边界

| 进 store（W-f） | 留在纯函数 / 留给 W-h、W-i |
|---|---|
| 工作行（今天 `BoardTask`）、审批行、分身列表缓存 | `buildWorkCardLayout`、`workStageKind`、`splitHeader`（`lib/workCard.ts`，314 行）。测试继续直接 import，不起 store |
| `ui.workId`：详情开着谁 | 详情里的「继续交代」、1.5s 轮询、L0/L1/L2 渲染。W-f 不改 `BotHandoffDialog` 的交互，只把任务行从 props 改成 `useSlice` |
| hash 记下 workId，刷新还能打开同一层 | 交互稿的全屏层布局。不在 W-f 改成独立页面 |

W-h 新组件放 `features/work/`，读 store 的行，再调用 `buildWorkCardLayout`。不要把聚合抄进 reducer，否则纯函数测试失效。

## 6. 四个 PR

| PR | 改什么 | 验收 | 回滚 | 删旧代码 |
|---|---|---|---|---|
| 1 测试入口 | 只动 §4.2 的 17 个测试 + `web-types.ts`。不搬 `web/src` | `npm test` 绿；硬编码 `'../web/src` 收口 | revert。无数据 | 否 |
| 2 看板 store | 新建 `store/`。SSE 的 task / approval / schedule 写入 store。补 schedule 的 `updatedAt`。分身缓存从检查器 state 抬上来，轮询规则不变 | 扩展 `test/web-polling.test.ts`：旧事件丢弃、终态不复活、schedule 同样。`renderUi` 现有卡片测试不变。首屏 gzip < 240 | revert。无迁移 | **是**：App 的 tasks / approvals / schedules `useState` |
| 3 会话 + hash | `session` / `threads` / `ui`。第二次 `connected` 重拉当前 thread。hash 规则 §3.2 | node 测解析与乱序 snapshot。**一条**浏览器级：刷新后仍是 hash 里的 Bot，而不是 `bots[0]`。切 Bot、排队、审批、定时增删改走现有手工清单 | revert。无服务端改动 | **是**：App 会话字段 + 被 hash 取代的设置 / 工作详情开合。壳层旧状态到此删完 |
| 4 搬家 | §4.1 的顺序，每提交 ≤ 20 文件。同提交改 `importWeb` 字符串（含已迁的 9 个测试与 `web-lazy-modals` 的 `SOURCES`） | 同上全绿；`grep "'../web/src" test` 仍只有允许的那一处 | 按提交 revert。只回头文件，不改行为 | 否。旧路径不留 re-export，避免两套入口 |

PR2 与 PR3 之间允许并存的只有「会话仍在 App、看板已在 store」。不允许两份看板。

构建：`vite build --outDir` 指向 `mkdtemp`，禁止写 `public/`。体积用 `web/scripts/budget.mjs` 的 gzip level 9，与 W-b 同口径。

## 7. 测试策略

| 层 | 测什么 | 不测什么 |
|---|---|---|
| node（零 jsdom） | reducer、`updatedAt`、approval 终态、hash 解析、`mergeEntries` 与 snapshot 的 conversationId 门 | 渲染、点击 |
| `renderUi`（已有 `react-dom/server`） | 迁订阅之后卡片 HTML 与现有 `web-render*.test.ts` 一致 | effect、hashchange |
| 浏览器，**只加 1 条** | 打开 `#/b/<非第一个 bot>`，刷新，选中的仍是它 | 不把 reducer、乱序、弹窗表单做成浏览器测试。仓库 `test/` 里没有 playwright / puppeteer，这条走现有的手工或 W-d 那种一次性 CDP，不新引入依赖 |

`live` 不重渲染整表是 W-c 的验收，不在这里加浏览器性能用例。

## 8. 风险

1. **全量重渲染。** App 若 `useSlice(s => s)`，或 selector 每次返回新数组，store 等于白做。PR2 的审查点：时间线的 selector 输入不含 `live` 和整个 `board`。
2. **事件丢失。** 重连不补 `sinceSeq`。第二次 `connected` 若没拉当前 thread，断线期间的 entries 不会回来。PR3 必须补上这一拉；拉之前先对上 `conversationId`，过期响应丢掉（沿用 `transcriptSeqRef`）。
3. **刷新丢状态。** hash 只保 bot / settings tab / workId。右侧抽屉的 `localStorage` 不要改键。表单草稿仍走现有 `lib/drafts.ts`，不塞进 hash。
4. **`serveStatic` fallback 导致假 200。** 本篇不改 `server.ts`。若有人加了过宽的 index.html 回退，缺失的 `/assets/*.js` 会变成 HTML，懒加载弹窗白屏，预算仍可能是绿的。fallback PR（仅当否决 hash）必须有一条：不存在的 `/assets/no-such.js` 仍是 404。
5. **测试漏迁。** 17 个文件之外还有 cwd 读源码 3 处、已用 `importWeb` 的 9 个文件、`web-lazy-modals` 的路径数组。PR4 用 `grep web/src test` 对一遍，不靠「改了 helper 就安全」。
6. **体积反弹。** 首屏 229.5 / 预算 260，余量约 12%。react-router 进首屏会吃掉这截余量里的大半。验收：首屏 gzip < 240，入口维持远低于预算 240（W-b 记载入口 54.2）。store 禁止被懒加载模块倒灌进入口。#128 的 `StopAllDialog` 是 ChatArea 的静态 import，不在原来 9 个 `React.lazy` 里；搬家时不要再把它和 store 互相 import。不改 `web/budget.json`（改预算是另一张卡）。
7. **双写把旧行写回来。** 并存期若 SSE 写 store、在途的 `/api/tasks` 又 `setTasks`，单调保护失效。PR2 删除旧 `useState` 是同一提交，不拆开。

## 9. 待拍板

1. **C7-4 的路径用 hash 落地，还是另做 history + `serveStatic` fallback。** 本规格推荐 hash：不改 `src/server.ts:274`，刷新仍停在同一个 Bot，自写解析仍 ≤ 100 行。否决的话先合并 fallback（§3.3 的 404 约束），再改 §3.2 的路径表。

回滚：本篇是文档。撤回 PR 即可。没有数据、没有配置、没有服务端改动。

## 10. 落地注记（PR2–PR4，2026-11-11）

- **落地形态**：`web/src/store/` = `createStore.ts`（42 行）+ `state.ts`（六片 + 单例 + 只换该片的 `actions`）+ `reducers.ts`（纯函数：entries 合并、conversationId 门、schedule 合并）+ `useStore.ts`（`useSlice` = `useSyncExternalStore`）+ `route.ts`（85 行 hash 解析）；接线在 `web/src/app/useHashRoute.ts`（72 行）。
- **与 §2.2 的两处差**：① `useSlice` 多一个 `shallowEqual` 导出（订阅多个标量时不想每次重渲染）；② `ui.work` 存的是**整行**而不是只存 `workId` —— 分身行 / 入口卡合成的行不在 `board.tasks` 里，只靠 id 反查会把详情弹窗关掉；刷新后 hash 只带回 id，那时才从看板行反查。
- **与 §3.2 的一处差**：除了 `hashchange`，store → hash 的 effect 在同一次解析后**补一次回写** —— 未知 botId 被换成 `bots[0]` 时 `activeBotId` 可能没变，那个 effect 的依赖不动就不会再写，地址栏会一直挂着坏链接（真浏览器 CDP 验证抓到的）。
- **§4.1 的最终树**：`app/`（App + hash 接线）、`features/{inspector,settings,chat,board,sidebar,dialogs}/`、`store/`、`lib/` / `ui/` / `copy/` / `types/` 不动；`components/` 只剩跨 feature 的通用件 12 个。搬移是 5 个提交（7 / 17 / 14 / 7 / 9 个文件），全部 `git mv` + 同提交改引用。
- **§6 的实测数字**：首屏 224.7 → **226.7 KiB**（预算 260 未改）、入口 58.0 → 60.0 KiB、最大懒加载 37.8 → 37.9 KiB、CSS 11.3 不变；`npm test` 1300 → **1321**（新增 `test/web-store.test.ts` 18 条 + `web-polling` 的 schedule 3 条）；`test:empty-home` 1321 绿。
- **§7 的浏览器那一条**：用一次性 CDP（Chrome headless + 仓库已有的 `ws`，不进 `test/`）验的，11/11 通过；其中「刷新后仍是 hash 里的 Bot」是真浏览器结论，不是源码推断。
- **决策号**：本篇落地记为 **D173**（开工时 `origin/master` 最大是 D168；干活期间 D169（R-d/R-f）、D170（G-59）、D171（T-l skills 索引）、D172（H4b 回执合并桶）先后被并行 PR #216 / #217 / #219 / #218 占掉，所以本条顺延到 D173）。

