# 07 · 前端 · 性能：实测、问题与方案

> 入口与决策清单见 [07-web.md](07-web.md)。行号指 `b59d744`。
> 修订：第 2 轮 review——轮询数字补前提、渲染耗时口径修正、F1 压缩细节、F4 砍掉、F5 三刀、F9 风险（见 [review-response-r2.md](review-response-r2.md)）。
> **本文件所有数字都来自本次在开发机上的实测**（不是生产实例，数据目录为 `/tmp` 下的空目录）。测试脚本与环境见 §4；没测到的写【待测】并附测法。

## 1. 实测数字

### 1.1 构建产物（`npx vite build --outDir /tmp/pibot-web-build`）【事实】

| 产物 | 原始 | gzip（vite 报告） |
|---|---|---|
| `index-*.js`（**唯一的 JS chunk**） | 1,570.97 kB | 493.10 kB |
| `index-*.css` | 65.88 kB | 11.49 kB |
| 构建耗时 | 4.0 秒（3061 个模块） | — |

vite 提示 “Some chunks are larger than 500 kB after minification”。代码里没有任何 `import()` / `React.lazy` / `Suspense`（`rg` 结果为空）。

### 1.2 依赖构成（Rollup `renderedLength`，压缩前、tree-shake 后）【事实】

| 依赖组 | 体积（压缩前） | 说明 |
|---|---|---|
| 代码高亮（`refractor` + `prismjs` + `react-syntax-highlighter`） | **≈ 998 KiB**，其中 `refractor` 一个包 920 KiB | `import { Prism as SyntaxHighlighter }` 会注册全部语言（MessageRenderer.tsx:5） |
| 业务代码 `web/src` | ≈ 797 KiB | 最大的几个：MemoryManagerModal 51 KiB、EditProviderModal 49 KiB、ChatMessageList 37 KiB、BotHandoffDialog 35 KiB |
| Markdown（`react-markdown` + `remark-gfm` + micromark / mdast / hast 等） | ≈ 670 KiB | 首屏必需，但可以晚一点加载 |
| Radix + floating-ui 等 | ≈ 275 KiB | — |
| react + react-dom | ≈ 146 KiB | — |
| `tailwind-merge` | ≈ 100 KiB | 体积偏大，收益低，P8 |
| `lucide-react` | ≈ 50 KiB | 已 tree-shake，正常 |

### 1.3 拆包实验（在 `/tmp` 的副本上改代码后构建；仓库代码没动）【事实】

| 方案 | 入口 JS 原始 | 入口 JS gzip | 入口 JS brotli-11 | 其他 chunk |
|---|---|---|---|---|
| 基线 | 1,570.97 kB | 493.10 kB | 382 KiB | — |
| A：`PrismLight` + 注册 14 种语言（ts、tsx、js、jsx、json、bash、python、yaml、markdown、diff、sql、css、go、rust） | 1,016.03 kB | 292.26 kB | 230 KiB | — |
| B：A + `React.lazy` 加载 Settings / EditBot / CreateBot / CloneBot / 工作详情 / 话题历史 / 定时表单 / 运行记录 / 记忆弹窗 | 752.65 kB | 232.81 kB | 189 KiB | SettingsModal 154 kB（gzip 38 kB），其余 2–27 kB |
| C：B + `MessageRenderer`（Markdown + 高亮）懒加载 | **495.46 kB** | **148.72 kB** | **121 KiB** | MessageRenderer 256.62 kB（gzip 83.42 kB） |

**W-b 落地后的实测（`perf/web-code-split`，D145；口径换成 `web/scripts/budget.mjs` 的 gzip level 9 现算，另标 br）**：

| 产物 | 原始 | gzip | brotli |
|---|---|---|---|
| 入口 chunk `index-*.js` | 199.9 KiB | **54.2 KiB** | 44.1 KiB |
| 首屏 JS 合计（入口 + 静态 vendor：react 44.9 / markdown 56.7 / radix 34.1 / highlight 22.6 / misc 17.0） | 755.4 KiB | **229.5 KiB** | 197.8 KiB |
| CSS `index-*.css` | 64.8 KiB | 11.2 KiB | 9.0 KiB |
| 懒加载 chunk（9 个，点开才下） | 34.0–147.4 KiB | 1.0–36.2 KiB | — |

- 首屏 JS 请求数 1 → **6**（+1 CSS = 7）。HTTP/1.1 每 host 6 个连接，理论上有一个请求排队；实测把 `vendor-misc` 合回入口的版本弱网 FCP 1620 ms vs 1636 ms（噪声内），所以保留 5 个 vendor chunk（发版时 app 代码变化不会让 vendor 失效）。
- 上表的 gzip 与本文 §1.1 的 vite 报告口径略有差异（vite 的 gzip 列不是 level 9），前后对比一律用 `budget.mjs` 的数字。

### 1.4 页面加载（无头 Chrome + CDP，7 个 Bot、聊天记录为空，禁用缓存）【事实】

| 场景 | 传输的 JS | FCP | DOMContentLoaded | 主线程脚本耗时 |
|---|---|---|---|---|
| **生产服务器（Hono serveStatic）**，不限速 | 1,571,265 B（**未压缩**） | 336 ms | 203 ms | 252 ms |
| 生产服务器，弱网（RTT 150ms、下行 1.6Mbps、CPU 降速 4 倍） | 同上，下载耗时 8,349 ms | **9,404 ms** | 9,094 ms | 998 ms |
| 同一份产物用 vite preview（gzip）提供，弱网 | 493,399 B，下载耗时 2,679 ms | **3,752 ms** | 3,432 ms | 1,035 ms |

- 生产服务器的响应头里只有 `cache-control: public, max-age=31536000, immutable` 和 `content-length: 1570965`，**没有 `content-encoding`**（`curl -H 'Accept-Encoding: gzip, br'` 验证）。src/server.ts:249-262 只设置了缓存头，没有压缩。
- 资源带 hash，并且是 `immutable`，所以重复访问会命中缓存；但每次发版整个唯一的 chunk 都会失效，要重新下载 1.57MB。
- 首屏 DOM 节点 669 个，JS 堆 12.3MB。

### 1.5 空闲时的请求（同一环境，页面打开后静置 62 秒，**右侧检查器分区展开**——≥1100px 时默认展开）【事实】

| 接口 | 次数 | 来源 |
|---|---|---|
| `/api/subagents?botId=` | **16** | SubagentsSection.tsx:17、77（每 4 秒，**没有可见性判断**，检查器分区展开就一直轮询） |
| `/api/unread` | 4 | App.tsx:81、185-193（每 15 秒，有可见性判断） |

**前提**：16 次是分区展开时的数字；review 实测分区**收起**时 `/api/subagents` 为 **0 次**。所以这不是普遍问题，而是“默认展开”造成的，与“抽屉默认收起”（C7-2）的结论一致。

> **更正（W-d 实测，同一实例 / 同一构建，60 秒窗口）**：上面那句“收起时 0 次”只在**整块检查器关掉**时成立。`RightTaskPanel` 关闭时确实直接 `return null`，但**分区**收起只是不渲染 `InspectorSection` 的子树，而轮询的 `useEffect` 写在 `SubagentsSection` 身上、由 `RightTaskPanel` 无条件挂载——所以分区收起时**仍然 15 次/60 秒**（4 秒一次），标签页切到后台也是 15 次（**没有可见性判断**）。真正的形态是“默认展开 + 无条件轮询”叠加。W-d 之后的实测数字见 §1.5b。

另外，打开工作详情（BotHandoffDialog）时每 1.5 秒轮询一次（BotHandoffDialog.tsx:77、353）；任务到终态后 effect 直接返回、不再轮询（BotHandoffDialog.tsx:335，`current = liveTask ?? task`）【事实：读代码；本次没有可打开的任务，未计数】。

### 1.5b 同上接口，W-d 之后【事实：headless Chrome + CDP 计数，同一实例，60 秒窗口】

| 场景 | 改前（master @ dc6c632） | 改后（`perf/web-polling`） |
|---|---|---|
| 分区展开 + 页面可见 + 空闲 60 秒 | 15 次（4 秒一次） | **1 次**（60 秒兜底档；不含展开瞬间那一次） |
| 分区收起 + 可见 + 60 秒 | 15 次 | **0 次**（收起后组件不挂载） |
| 页面在后台 62 秒 | 15 次 | **0 次**；切回前台立刻补 1 次 |

`/api/unread` 仍是 15 秒一次（4 次/60 秒），属于 W-n（`activity` 事件）的范围，W-d 不动它。

### 1.6 消息列表渲染（SSR 代理基准）【事实，但只是代理指标】

在 Node 里用 `react-dom/server.renderToString` 渲染 `ChatMessageList`，消息是合成的 Markdown（含表格；每 5 条带一个 TS 代码块），取 5 次中位数：

| 条数 | 单次完整渲染 |
|---|---|
| 50 | 39.1 ms |
| 200 | 115.8 ms |
| 500（= 后端 `TRANSCRIPT_LIMIT`，thread-query.ts:43） | **291.4 ms** |

**口径修正（第 2 轮 review）**：上表的合成数据“有表格、代码块未真正高亮”，是**下限**。review 用带真实高亮代码块的数据复测，500 条为 **483ms / 966ms**（两组数据，比上表高 1.7–3.3 倍）【review 实测，本方未复测】。结论不变且更强：必须做渲染隔离，长列表方案要认真测。

意义：这是“整条列表从头算一遍”的成本（Markdown 解析 + 代码高亮 + 生成 React 元素），不含 DOM 操作。**浏览器里每个 `live` 事件实际花多少时间，本次没有测【待测】**（测法见 §4.4）。但从代码看，现在每个 `live` 事件都会触发这样一次整表重算（P3）。

## 2. 问题清单

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| P1 | **生产服务器不压缩静态资源** | §1.4；src/server.ts:249-262 | 弱网首屏 9.4 秒，压缩后 3.75 秒 |
| P2 | **只有一个 chunk，全部 Prism 语言都打进来了** | §1.1–1.3 | 入口 gzip 493 kB；每次发版全部重新下载 |
| P3 | **流式输出时整条时间线重算**：所有状态都在 App 里，`live` 事件更新 `liveState` → App → ChatArea → ChatMessageList 全部重渲染；`ChatMessageList` 的 `React.memo` 被 ChatArea 传入的内联回调打破（ChatArea.tsx:655-666 的 `onSelectTask`、`onOpenRunsDialog`、`onOpenLightbox`、`onOpenBotMessage`、`onOpenCompaction`、`onDismissCompactionError`）；`MessageRenderer` 没有 memo；Sidebar 也跟着重渲染（Sidebar 没有 memo，App.tsx:992-1028） | 读代码【事实】；§1.6 | 500 条时每个 `live` 事件可能要几百毫秒（SSR 代理 291–966ms，§1.6）【推断，待测】。**只把回调改成 `useCallback` 收益为零**：流式气泡在列表内部渲染（ChatMessageList 内部），`liveState` 一变整表照旧重算；`tasks` / `approvals` 也是整表 props |
| P4 | **Markdown 里 @Bot 识别的成本是 O(文本节点数 × Bot 数)**：每个文本节点对每个 Bot `new RegExp(...)` 并 `test` | MessageRenderer.tsx `text()`（buildMarkdownComponents 内） | Bot 多时放大 P3【推断】 |
| P5 | **事件来了还要全量重拉**：`task` 事件已经带着完整的 BoardTask，前端却重拉 `/api/tasks`（服务端 `listTasks({limit:500})`，work.ts:906-907）和 `/api/approvals`；`entries` / `snapshot` 里只要出现一张 task-card 也会重拉一次（App.tsx:349-351、365-367、431-438） | 【事实】 | 每次协作状态变化都要传最多 500 行 |
| P6 | **轮询**：`/api/subagents` 4 秒（分区展开时）、工作详情 1.5 秒（到终态即停）、`/api/unread` 15 秒 | §1.5 | 空闲时也在产生负载；多开标签页时成倍增加 |
| P7 | **`/api/unread` 在服务端很重**：每次调用对每个 DM 最多读 2×100 条 entry 并逐条转换（platform.ts:822-853） | 【事实：读代码】；空数据时 10ms，真实规模【待测】 | 每个标签页每 15 秒一次，外加每个 `task` / `global` 事件触发一次 |
| P8 | `tailwind-merge` ≈100 KiB | §1.2 | 小；看 `cn()` 的用法决定能不能换成 `clsx` |
| P9 | **长列表不做虚拟化**：一次最多渲染 500 条（thread-query.ts:43），每条都带完整的 Markdown DOM | 代码里没有 virtual / IntersectionObserver / content-visibility（`rg` 为空） | 长话题滚动、切换 Bot 时卡顿【推断，待测】 |
| P10 | **断线重连重发整个快照**：服务端每次连接都先发 snapshot（≤500 条，server.ts:207-213），前端整体替换 `entries` | 【事实】 | 手机切后台再回来就要重传、重渲染整个窗口 |
| P11 | **`live` 事件发的是累积全文**：`partial: extractText(partialContent)`（live-view.ts:450），每次都带上从头到现在的整段文本，还有 queue / tools 输出 | 【推断：按代码读，单次回答的总字节数随长度平方增长】；频率与字节数【待测】 | 长回答时流量和 JSON 解析都会放大 |
| P12 | 切 Bot 时要关掉再新建 EventSource（App.tsx:329-339），另外每个 Bot 的变化只能靠轮询发现 | 【事实】 | 体验上未读延迟最多 15 秒 |

## 3. 方案

| # | 方案 | 对应问题 | PR | 预期收益 |
|---|---|---|---|---|
| F1 | **`.br` / `.gz` 写进 `web/package.json` 的 `build` 脚本**（Node 自带 zlib，不加依赖），脚本末尾校验每个 `assets/*.js` / `assets/*.css` 都有对应文件、缺了就失败；`serveStatic({ root: './public', precompressed: true })`——源码确认找不到预压缩文件时**静默回退到未压缩、不报错**（@hono/node-server 2.1.6 `dist/serve-static.mjs:100-113`，带 `Vary`），所以生成步骤不能放在可选的 vite 插件或手工命令里。`/api/*` 用 Hono 的 `compress()` 兜底：默认过滤正则对 `text/event-stream` 有负向前瞻（hono 4.13.16 `dist/utils/compress.js:9`），**SSE 不会被压缩、不会被缓冲** | P1 | W-a | 弱网 FCP 9.4 秒 → 约 3.7 秒（§1.4 的 gzip 对照组）；brotli 再小 20%（382 vs 480 KiB） |
| F2 | `PrismLight` + 固定语言集；未注册的语言按纯文本显示 | P2 | W-b | gzip −201 kB（§1.3 A） |
| F3 | `React.lazy` 加载所有弹窗和设置页；`manualChunks` 拆出 `vendor-react`、`vendor-radix`、`markdown`，发版时 vendor 不失效；空闲时用 `requestIdleCallback` 预取 | P2 | W-b | 入口 gzip 233 kB（§1.3 B）；§1.3 C 只作对照，不做（F4 已砍） |
| ~~F4~~ | **砍掉（第 2 轮 review）**：Markdown 懒加载会让首屏先显示纯文本再替换，消息高度跳变，和“跟随到底部”的滚动逻辑打架；F2 + F3 已经把入口降到 233 kB，不值得冒这个险 | — | — | — |
| F5 | 渲染隔离，**三刀按顺序**：① 流式气泡移出 `ChatMessageList`，单独订阅 `live`；② `MessageRenderer` 用 `React.memo`（按 `content` / `thinking` / `showThinking` 比较）；③ 消息行组件按 `entry.id` + `entry.seq` memo。另加一个按 id 订阅的小 store（约 150 行，`useSyncExternalStore`）承载 `tasks` / `approvals`，它们现在是列表 props，一变整表重算。回调稳定化（`useCallback`）只是第 ③ 刀的前提，单独做没有收益 | P3 | W-c（不依赖 W-f；W-f 在 Phase 2 把小 store 并进统一 store） | 一个 `live` 事件只提交流式气泡（验收标准，§4.4） |
| F6 | @Bot 识别：按 Bot 名单预编译**一个**正则（名字转义后用 `\|` 连接），按 bots 签名 memo | P4 | W-c | O(文本节点数) |
| F7 | 事件驱动：`task` / `work` 事件按 payload upsert；`approval` / `approval_resolved` 同样处理；只在 `connected`（重连）时整体重拉一次 | P5 | W-d（现有 `task` 事件就能做）→ W-api-1 | 去掉每次事件后的全量重拉 |
| F8 | 去掉轮询：工作抽屉收起时不拉数据；后台任务状态走 SSE；工作详情订阅执行会话（`/api/events?conversationId=<执行会话>`，或者在同一条连接上加 `watch=` 参数）；未读走 `activity` 事件（W-api-3） | P6、P7、P12 | W-d、W-n | 空闲 60 秒请求数降到 0（只剩 20 秒一次的 SSE ping） |
| F9 | 长列表：消息行加 `content-visibility: auto; contain-intrinsic-size: auto <实测值>`（零依赖）。**风险**：未渲染行的占位高度会计入 `scrollHeight`，ChatArea 用 `FOLLOW_THRESHOLD = 60`（ChatArea.tsx:47）判断“是否在底部”，所以**回到底部、未读计数、深链定位、scroll anchoring** 四处都要专门测；`contain-intrinsic-size` 不要拍 120px，先在真实话题上量行高分布再定。实测不够再考虑虚拟列表（C7-6） | P9 | W-c → W-u | 【待测】：500 / 2000 条时的首帧和滚动帧率 |
| F10 | 断点续传：重连时带 `sinceSeq`，服务端只补差量（W-api-4） | P10 | W-q | 重连流量从“≤500 条”降到“错过的那几条” |
| F11 | `live` 发增量（W-api-5），先测再定 | P11 | 视 §4.5 的结果 | 【待测】 |
| F12 | 性能预算脚本（本地 pre-push 脚本，CI 跑同一脚本，见 P-a）：`vite build --outDir /tmp/...` 后检查入口 chunk gzip ≤ 240 kB（W-b 完成后按实测值收紧，F4 已砍，不再以 160 kB 为目标）；CSS gzip ≤ 15 kB；同时检查 `.gz` / `.br` 齐全（F1） | 守护 | W-b | 防止体积回涨 |

**不做的事**：不换框架（Preact 之类）；不做 SSR；不加 Service Worker（局域网自用，收益不抵复杂度）；不为了体积去换掉 Radix。

## 4. 测法（脚本都写在 `/tmp`，不进仓库；需要进 CI 的在对应 PR 里补）

### 4.1 构建体积

```bash
cd web && npx vite build --outDir /tmp/pibot-web-build      # 必须加 --outDir，否则会清空仓库的 public/
# 依赖构成：用一个放在 /tmp 的 vite 配置（软链 web/node_modules），加一个 generateBundle 插件，
# 按 node_modules 包名汇总 chunk.modules[*].renderedLength
```

### 4.2 加载（无头 Chrome + CDP）

- 后端：`PI_BOT_DATA=/tmp/<空目录> PI_BOT_PORT=<非 3210 端口> tsx src/server.ts`，工作目录下软链 `public -> /tmp/pibot-web-build`（这样走的就是生产的静态资源路径）。
- Chrome 参数：`--headless=new --remote-debugging-port=…`；CDP 开启 `Network.setCacheDisabled`。弱网档：`Network.emulateNetworkConditions{ latency:150, downloadThroughput:1.6e6/8, uploadThroughput:750e3/8 }` + `Emulation.setCPUThrottlingRate{ rate:4 }`。
- 指标：`performance.getEntriesByName('first-contentful-paint')`、navigation timing、resource 的 `transferSize`，以及 `Performance.getMetrics`。
- 空闲请求：导航完成后清空事件缓冲，静置 60 秒，统计 `Network.requestWillBeSent` 按路径计数。

### 4.3 SSR 代理基准

用 `react-dom/server.renderToString` 渲染 `ChatMessageList`，喂 50 / 200 / 500 条合成消息，warm-up 两次后取 5 次中位数。只用来做前后对比，不代表浏览器里的绝对耗时。

### 4.4 浏览器重渲染【待测】

- 构建时把 `react-dom` 换成 `react-dom/profiling`（只在测量用的构建里），用 `<Profiler>` 包住 `Timeline` 和 `StreamingBubble`。
- 数据：用测试里的 faux provider（test/ 下已有）造一个 500 条的 DM，再让它流式输出约 2000 token。
- 记录：每个 `live` 事件对应的 commit 次数和 `actualDuration`。**验收**：一个 `live` 事件只有 `StreamingBubble` 提交，`Timeline` 的 `actualDuration` 为 0。

### 4.5 SSE 流量【待测】

CDP `Network.eventSourceMessageReceived` 统计一次回答期间 `live` 事件的条数、总字节数、最大单条字节数，用来决定 F11 值不值得做。

### 4.6 服务端接口【待测，真实规模】

由运维者在生产实例上执行（智能体不连生产）：

```bash
curl -s -o /dev/null -w '%{time_total} %{size_download}\n' http://127.0.0.1:<端口>/api/unread
curl -s -o /dev/null -w '%{time_total} %{size_download}\n' http://127.0.0.1:<端口>/api/tasks
```

本次在空数据上：`/api/bootstrap` 7,641 B / 12 ms，`/api/unread` 88 B / 10 ms，`/api/tasks`、`/api/approvals`、`/api/subagents` 都是 2 B / < 1 ms【事实】。

## 5. 性能预算（验收）

| 指标 | 现在 | 目标 | 阶段 |
|---|---|---|---|
| 静态资源压缩 | **br / gzip（W-a 已达成）** | br / gzip | Phase 0（W-a） |
| 入口 JS gzip | 493 kB → **54.2 kB**（W-b 已达成；另：首屏 JS 合计 229.5 kB） | ≤ 240 kB（W-b；F4 已砍） | Phase 0（W-b，已达成） |
| 弱网 FCP（§4.2 弱网档） | 9.4 秒 → 3.9 秒（W-a）→ **1.64 秒**（W-b，6 次中位数） | ≤ 3 秒 | Phase 0（W-a + W-b，已达成） |
| 一个 `live` 事件引起的提交 | 整条列表【推断】 | 只有流式气泡 | Phase 0（W-c） |
| 空闲 60 秒的轮询请求 | 分区展开时 20 次、收起时 4 次（§1.5） | 0 次 | Phase 0（W-d，部分）/ Phase 1（W-n）。**W-d 已完成部分**：`/api/subagents` 展开可见 1 次、收起 0、后台 0（§1.5b）；`/api/unread` 的 4 次留给 W-n |
| 协作状态变化后的重拉 | `/api/tasks` + `/api/approvals` 全量 | 0（按事件 upsert） | Phase 0（W-d）/ Phase 2（W-api-1）。**W-d 已完成**：`task` / `approval` / `approval_resolved` 按 payload 合并，全量只剩首屏 / 断线重连 / 清空 Bot |
| 重连流量 | ≤500 条快照 | 差量 | Phase 2（W-q） |
| 500 条时滚动 | 【待测】 | ≥ 50 fps | Phase 0（F9）/ 视实测 |
