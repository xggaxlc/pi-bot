# Review 回应 r2：PR #91 第 2 轮 review 的逐条处理

> 作者角色：总架构师。review 原文是 PR #91 的第 2 条评论（覆盖 07 / 08 / 09 和对 r1 回应的确认），作为参考意见，逐条对照代码和 pi-durable 1.5.0 源码核实后独立判断。
> 代码基线：`origin/master @ 91ed0ad`（含 PR #92，D132）。行号指该提交；pi-durable 行号指 `node_modules/@earendil-works/pi-durable/dist`。
> 本轮新增决策：**D133**（分身可续用，推翻 D131.3）、**D134**（近期工作摘要搬出 DM 提示词，改 D131.2），已写入 `docs/DECISIONS.md`。D132 已被 PR #92（写请求闸门）占用，本方案的新决策从 D133 起编号。

## 0. 汇总

| 结论 | 条数 |
|---|---|
| 接受 | 33（其中 R2-07-6 按实测更正了数量，R2-c-2 按“未证实”处理） |
| 部分接受 | 2（R2-09-4 G-6：接受缺口描述，不接受“生产 unit 已有 `Restart=on-failure`”作为前提；R2-07-16 BotHandoffDialog 轮询：代码已经终态即停） |
| 不接受 | 1（R2-09-1 `GET /api/events` 跨站可读，不作为 P0，改记遗留风险 G-1a） |

review 自己撤回的两条（R2-1c “anchor 与全部停止互斥”、上一轮“AGENTS.md 只在 DM 交出去时注入”）不再列为待处理项；后者的正确事实写进了 08 §1.1。

## 1. 对 r1 回应的确认（review 第一节）

| # | review 意见 | 结论 | 理由 / 核实 | 改了哪里 |
|---|---|---|---|---|
| R2-r1-1 | 撤回 R2-1c：`abort({background:true})` 会跨后台遍历整棵树，anchor 只挡普通 Esc | 接受（review 撤回自己的意见） | 与 r1 的核实一致（scheduler.js:449-473、`#walkDown` 的 `crossBackground`） | 无需改动 |
| R2-r1-2 | R2-3b 只对一半：网页升级走路由，但 `pi-bot upgrade` 直接进 `runUpgrade`，空闲检查必须放进 `runUpgrade()` 本身 | **接受** | 核实：`server.ts:140-143` 的路由和 `cli/index.ts:213-230` 的两个分支都调 `runUpgrade()`（cli/update.ts:284）。只挂路由会被 CLI 绕过 | 00 Phase 0 P-h、G-3 行、升级影响汇总；01 §3 三道保险、C1-f2、§6 P-h 验收；09 G-3；review-response-r1 R2-3b 与 §4 加“第 2 轮更正” |
| R2-r1-3 | R3-2 部分成立：Actions 额度已恢复，但仍建议保留本地 `check:web`，因为根 typecheck 不覆盖 web | **接受** | 核实：`package.json:16` 的 `typecheck` 是 `tsc --noEmit`（根目录），web 的类型检查只在 `web/package.json:8` 的 `build`（`tsc && vite build`）里 | 00 Phase 0 P-a 写明保留理由 |
| R2-r1-4 | 维持“全部停止显式遍历”，理由换成三条：误停定时运行、不写看板终态、中止后新建的工作不被标记；流程 = 先停 DM 当前回合 → 逐项取消 → 再扫一遍 | **接受** | 三条与源码一致（scheduler.ts:658-663 定时运行 `background: true`；整树 abort 不走 `cancelTask` 收尾；types.d.ts:94-101） | 01 §3.6 引用块改为三条理由 + 固定流程；00 Phase 1 C1-c |

## 2. 08 提示词（review 第二节）

| # | review 意见 | 结论 | 理由 / 核实 | 改了哪里 |
|---|---|---|---|---|
| R2-08-1 | AGENTS.md 每次 prepare 都重渲染；文本不变时不会写新的 system entry，不会每轮击穿缓存 | **接受**，写进方案 | 核实 pi-durable 1.5.0：`generation.js:84` 每次 `renderSections`；`prompt.js:56` `planSystemEntries` → `planSections`（`:100-118`），无变化返回 `[]`，工具也无变化时不写 entry | 08 §1.1 正文与表格第 2 行 |
| R2-08-2 | 五层结构与 D47 不冲突 | 接受 | — | 无需改动 |
| R2-08-3 | T-j（`recentWorkDigest` 搬出 DM 提示词）改的是 D131.2，要单独记决策并说明行为差异 | **接受** | 核实：`db.ts:377` `recentWorkDigest`，`threads.ts:238` 拼进 instructions，就是 D131.2 的“DM 提示里附最近 5 条工单微摘要” | 新增 **D134**；08 §3.2 第 3 条、T-j 行；00 Phase 3 P-c 行 |
| R2-08-4 | T-g 不要早于 T-k，否则红线章节会被整份 AGENTS.md 压住 | **接受** | 原排期 T-g 在 Phase 1、T-k 在 Phase 3，顺序是反的。T-g 对体验价值高，不往后推，改为把 T-k（= P-g）提前到 Phase 1，先在现有 AGENTS.md 上加红线标记，不等 D-e 重写 | 08 §5 表（T-k 移到 Phase 1、T-g 依赖 T-k）、依赖顺序与理由段、C8-8；00 Phase 1 新增 P-g 行、Phase 3 删去 P-g 行；06 §3.3 |

## 3. continueId（review 第三节）

| # | review 意见 | 结论 | 理由 / 核实 | 改了哪里 |
|---|---|---|---|---|
| R2-c-1 | 分身没有 drain 阶段，插话后回报可能早于插话落地 | **接受** | 核实：`SubagentState` 只有 `open` / `run` / `report`（subagent.ts:21-24）；工单有 `drain`（assignment.ts:230） | 01 §3.4 pi-durable 映射；D133 第 3 条 |
| R2-c-2 | 父 abort 能否打到“终态之后再开的一轮”未证实 | **接受**，列为未证实项 | review 引 `scheduler.js:1035-1049`，本方没有逐行核实这段的语义，只确认了它在 `#loadScopes` 附近；按“未证实”处理：落地前先写测试 | D133“未证实”段；01 §3.4 末尾、§5 第 3 条 ⑤、§6 分身续用验收；00 §7 |
| R2-c-3 | 补决策：推翻 D131.3 与 `bot-collaboration-v2.md:184`，写明四条（复用同一会话、运行中带 continueId 等于 steer、回执前必须 drain、全部停止按 `subagent_runs` 显式取消） | **接受** | — | 新增 **D133**；`docs/bot-collaboration-v2.md` 第 184 行下加更正注；01 §0 第 3 条、§3.4 四条规则、C1-e；00 §0、C1-e、C1-2 |

## 4. 09 缺口（review 第四节）

| # | review 意见 | 结论 | 理由 / 核实 | 改了哪里 |
|---|---|---|---|---|
| R2-09-1 | G-1 补充：`GET /api/events` 能读 transcript，SSE 也要保护 | **不接受为 P0**，改记为遗留风险 G-1a | 核实：`src/` 里 grep 不到 `cors` / `Access-Control`，`server.ts` 没有 CORS 中间件。跨站页面的 `fetch` / `EventSource` 能发出请求，但浏览器不让它读响应，普通跨站网页读不到对话。能绕过的只有 DNS rebinding，已记为 G-1a（P2），解法是 `Host` 白名单 | 09 G-1 小节与 §0 表；00 Phase 2 新增 G-1a 行 |
| R2-09-2 | G-2 成立，进 Phase 0 | 接受 | `store.ts:624` 仍是 `listWorkspaces()[0]` | 00 Phase 0 的 T-b 行标明含 G-2 |
| R2-09-3 | G-3 成立，但“依赖一变就坏”说满了；不回滚是真的 | **接受** | 措辞改为“不回滚是确定的，依赖变化会坏是可能的” | 09 §0 表、G-3 小节 |
| R2-09-4 | G-6 夸大：生产 unit 已有 `Restart=on-failure`，缺的是 `unhandledRejection` 处理与 `/health` 内容 | **部分接受** | “缺 `unhandledRejection` 和有内容的 `/health`”接受。“生产 unit 已有 `Restart=on-failure`”**不接受为前提**：仓库里没有 Linux 服务单元文件，grep 不到 `Restart=`（只有 macOS 旧脚本里的 launchd `KeepAlive`），`cli/daemon.ts` 只按服务名调 `systemctl --user`。自动重启改为部署文档建议项 | 09 §0 表、G-6 小节（标题、证据、建议第 2 条）；00 Phase 1 G-6 行、§7 |
| R2-09-5 | 路径穿越不存在：附件拒绝 `..`，`send_file` 走 realpath，存储名 `randomBytes(16)`；洞是无鉴权加上 G-2 借来的根 | **接受**，写进“查过、没问题” | 核实：attachments.ts:170-172 拒绝 `.`、`..` 和非 basename；outbound-files.ts 用 `realpath`（:19、:253 起）、拒符号链接，存储名 `randomBytes(16)` 在 outbound-files.ts:427（不是附件） | 09 §3 新增“路径穿越”行 |
| R2-09-6 | G-1 由外部 agent 直接处理，不走本方案 | 接受 | PR #92 已合并（D132，`91ed0ad`）：写请求 Origin 与 Host 一致校验 + 只收 `application/json`；维持监听所有网卡（C9-3 用户已确认）。遗留：DNS rebinding（G-1a）、局域网内 GET 可读（G-1b）、无 Origin 的非浏览器调用不鉴权（G-1c） | 09 G-1、§4 C9-3；00 §0 第 9 条、Phase 0 G-1 行、§6 C9 行 |

## 5. 07 前端（review 第五节）

| # | review 意见 | 结论 | 理由 / 核实 | 改了哪里 |
|---|---|---|---|---|
| R2-07-1 | 性能数字经独立复核可信 | 接受 | — | 无需改动 |
| R2-07-2 | 轮询 16 次 / 62 秒的前提是“检查器展开”，收起时 0 次 | **接受** | 原文已写“检查器分区展开就一直轮询”，但数字没写前提 | 07-web-perf §1.5、P6、§5；07-web §0 第 2、4 条、W-d 验收 |
| R2-07-3 | 渲染成本低估 1.7–3.3 倍：291ms 是“代码块未高亮”，带真代码块 483ms / 966ms | **接受**（数字标为 review 实测） | 本方没有复测，按 review 数字写成区间 291–966ms，并标明来源 | 07-web-perf §1.6、P3；07-web §0 第 3 条 |
| R2-07-4 | 全文没有工作量；估 ≈30–35 人日；原顺序第一张工作卡在 10–13 人日，重排后 ≈4 人日 | **接受，自己重估** | 按“1 人日 = 熟悉仓库的开发者一天，含测试，不含后端依赖 PR 和 review 等待”逐项估：**合计约 41.5 人日**（区间 35–48；不做 W-u 为 39.5），比 review 高，差在新加的 W-c0、W-h0、W-w 和 W-u。原顺序第一张卡约第 15 人日（按本方估算），重排后 **第 4 人日末**（W-a 0.5 → W-c0 1 → W-h0 2.5） | 07-web §3（新增 §3.0 与每张表的“人日”列、各 Phase 小计、总量）；00 §0 第 7 条、各 Phase 前端行 |
| R2-07-5 | W-f（store 重写）放 Phase 1 当地基是错的，5–8 人日、零用户可见收益；“3 个 web 测试兜底”不成立，一次 React 渲染都没有 | **接受** | 核实：`test/` 里 grep 不到 `react-dom`、`renderToString`、`createRoot`、`@testing-library`；`web-render-stability.test.ts` 第 10 行用 `fs.readFileSync` 读源码字符串 | 07-web §3（W-f 移到 Phase 2，估 6 人日；新增 W-c0 渲染测试基座）、§1.1 前端测试行、§4 第 1 条；00 Phase 0 / 2 前端行 |
| R2-07-6 | 目录重排会让前端测试 ENOENT：两个文件硬编码 `../web/src/...` | **接受，数量更正** | 实测 `rg -l "\.\./web/src\|web/src/" test` 有 **20 个**文件，不是两个。W-f 必须在同一 PR 迁移；W-c0 先加 `test/helpers/web.ts` 统一路径 | 07-web §3.0 第 4 条、W-c0、W-f、§1.1、§4 第 1 条 |
| R2-07-7 | 可以直接提前做（0 后端依赖）：gzip、PrismLight + 懒加载、`/api/subagents` 守卫、`task` / `approval` 事件按 payload upsert、文案 P0 | 接受 | 这些本来就在 Phase 0；W-d 补上 `approval` | 07-web W-d |
| R2-07-8 | “一项工作一张卡”不用等 `work_items`，`entry.taskId` 已经结构化（live-view.ts:561-580） | **接受**，放进可提前做的清单 | 核实：`app.bot-message` 视图带 `taskId: data.taskId ?? base.taskId`，`app.task-card` 也带 `taskId`（live-view.ts:555-585） | 07-web 新增 W-h0（Phase 0，2.5 人日）、§0 UI 第 1 条、§3.0 第 2 条；W-h 改为“正式版” |
| R2-07-9 | gzip：`serveStatic({ precompressed: true })` 存在，但 `.gz/.br` 必须写进 `web/package.json` 的 build 脚本，否则静默回退 | **接受** | 核实：@hono/node-server 2.1.6 `dist/serve-static.mjs:100-113`，找不到预压缩文件就用原文件 | 07-web W-a、§7；07-web-perf F1、F12 |
| R2-07-10 | `compress()` 可以兜 `/api/*` 且不会压 SSE | **接受** | 核实：hono 4.13.16 `dist/utils/compress.js:9` 的正则对 `text/event-stream` 有负向前瞻 | 07-web W-a；07-web-perf F1 |
| R2-07-11 | `content-visibility` 会破坏“在底部”判断（`FOLLOW_THRESHOLD=60`），四处要测；`contain-intrinsic-size` 别拍 120px | **接受** | 核实：ChatArea.tsx:47 `FOLLOW_THRESHOLD = 60`，:348 用它判断 | 07-web §0 性能第 5 条、C7-6；07-web-perf F9 |
| R2-07-12 | 砍掉 F4（Markdown 懒加载） | **接受** | 首屏高度跳变和跟随滚动冲突；入口 233 kB 已够 | 07-web-perf F3、F4、F12、§5；07-web §0 性能第 2 条 |
| R2-07-13 | memo 只加 `useCallback` 收益为零；三刀：气泡移出列表 → `MessageRenderer` memo → 行 memo；`tasks` / `approvals` 按 id 订阅的小 store（约 150 行） | **接受** | — | 07-web W-c、§0 性能第 3 条；07-web-perf P3、F5 |
| R2-07-14 | 验收标准里“DOM 里匹配不到 `spawn_subagent\|assign_task`”会误伤正常对话 | **接受** | 改为结构化判断：工具卡 entry 不渲染、`data-ui="platform"` 元素不输出内部 id、正文不检查 | 07-web §5、W-e、W-t；07-web-copy §7 |
| R2-07-15 | `ChatArea` props 是 33 个不是 36 | **接受** | 核实：ChatArea.tsx:49-88 的 `ChatAreaProps` 逐个数是 33 | 07-web §1.1 |
| R2-07-16 | `BotHandoffDialog` 的 1.5s 轮询要加“终态即停” | **部分接受** | 核实后发现**已经有了**：轮询 effect 在 `status` 为终态时直接 return（BotHandoffDialog.tsx:335），`status` 取自 `current = liveTask ?? task`，轮询结果一到终态就停。不需要改代码，只在文档里写明 | 07-web §2.4；07-web-perf §1.5、P6 |
| R2-07-17 | 真缺陷：前端在解析给模型看的文本，三份规则（platform.ts:979-981 / live-view.ts:33 / ChatMessageList.tsx:104-131）；`^\[任务 #` 只对老数据有效；`dispatchCollapse.ts:4` 认工具名，D131 收窄工具箱后是活的回归面；解法是后端给结构化字段 | **接受**，列为独立缺陷 | 核实三处代码一致；`DISPATCH_TOOLS = ['assign_task', 'delegate_task']`，`delegate_task` 已不存在 | 07-web §1.2 最后一条、新增 W-w（Phase 0，依赖后端小 PR W-api-6a） |
| R2-07-18 | 术语该改：botId → Bot 名（SafetyApprovalCard.tsx:41、ChatArea.tsx:614）、两处事实错误、10 处 `alert()`、“干预→插话”“文件夹→分组”、底座 / 轮次收进开发者视图 | 接受 | 已在 07-web-copy；W-e 补上具体位置 | 07-web W-e |
| R2-07-19 | 术语不该改：“工单”（对用户说“任务”，对模型 / 开发者说“工单”）；“分身→后台任务”不能暗示不可继续；“轮次→步数”不准确 | **接受** | 核实 `web/src` 里“工单”共 6 处，5 处注释、1 处按钮提示（review 说 4 处注释，略有出入，不影响结论）。“步数”全部改回“轮次 / 轮数” | 07-web-copy §2 术语表三行、设置项两行、改写对照第 13 条、§7 禁用词；07-web C7-8 |

## 6. 编号与一致性

- D132 已被 PR #92 占用。本方案原先在 06 §3.2 写“新决策号从 D132 起”，已改为“接着当前最大号顺延（写这一版时已用到 D134）”，模板里的示例号改为 `D1xx`。
- 全部文档里对新决策的引用已统一为 D133（续用分身）、D134（近期工作摘要），对写请求闸门的引用为 D132。

## 7. 核对后发现不准确或核实不了的 review 说法

| 说法 | 情况 |
|---|---|
| `GET /api/events` 能被跨站读 transcript | 不准确：没有 CORS，浏览器跨站读不到响应；只有 DNS rebinding 能绕过（G-1a） |
| 生产 unit 已有 `Restart=on-failure` | 核实不了：仓库里没有服务单元文件 |
| 前端测试“两个文件”硬编码 `../web/src/...` | 低估：实测 20 个 |
| `BotHandoffDialog` 要加“终态即停” | 已经有了（BotHandoffDialog.tsx:335） |
| “工单”在 UI 里 6 处、4 处是注释 | 实测 6 处、5 处是注释 |
| `randomBytes(16)` 是附件存储名 | 它是 `send_file` 对外文件的存储名（outbound-files.ts:427）；附件名是清洗过的 basename（attachments.ts:250 起），结论不变 |
| 带真代码块的渲染 483ms / 966ms | 本方未复测，按 review 数字标注来源 |
| `scheduler.js:1035-1049` 只在链已加载时穿过终态节点 | 本方未逐行核实，按“未证实”处理，落地前写测试 |
