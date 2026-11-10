# 07 · 前端 Web 重构方案（入口）

> 作者角色：总架构师。**只出方案，不改业务代码。**
> 前端基线：`origin/master @ b59d744` 的 `web/`（React 18.3 + Vite 6 + Tailwind 3 + Radix，TS 5）。方案文档基线：本分支 00–06。
> **设计前提（用户要求）**：以 00–06 的**目标设计**为准——工作账本 `work_items` + 通用 `app.work`、全部停止（显式遍历，不停定时运行）、进展 entry 与工作卡（工具名仍是 `report_to_user`，r1）、可续用分身（`continueId`：已结束就续，运行中就插话，r1）、定时结果卡片直投、记忆 profile + journal、`skill_save` / 共享技能、远程机器作为会话执行环境。现有前端只用来判断“哪些能复用、怎么迁移”，不受旧设计约束。
> 标注：【事实】读代码 / 实测；【推断】未运行验证；【待测】需实测（给测法，不编数字）。
> 优先级沿用 00：**体验 > 性能稳定 > 可维护**。
> 修订：**第 2 轮 review**（2026-11-10）——补工作量、重排顺序（第一张工作卡提前到第 4 人日）、W-f 降到 Phase 2、验收去掉工具名匹配、补测试网缺口与压缩细节。逐条处理见 [review-response-r2.md](review-response-r2.md)。

## 分册

| 文件 | 内容 |
|---|---|
| **本文件 07-web.md** | 结论、现状、前端架构（数据层 / 事件契约 / 组件拆分 / 复用表）、分阶段 PR、风险、验收、决策清单 C7 |
| [07-web-ux.md](07-web-ux.md) | 目标信息架构、每个后端新概念在 UI 上的呈现、线框、交互规范 |
| [07-web-interaction-draft.md](07-web-interaction-draft.md) | Phase 1 交互稿：工作卡、两档停止、决定卡、续用插话、定时结果卡。W-g…W-k / W-n 的页面行为以本稿为准；与 ux 字面冲突时先看稿里的推荐项 |
| [07-web-copy.md](07-web-copy.md) | 文案规范、术语表、状态 / 空状态 / 报错 / 确认弹窗 / 设置项模板、现有文案改写对照表 |
| [07-web-perf.md](07-web-perf.md) | 实测数字、性能问题清单、优化方案、性能预算与测法 |

---

## 0. 结论（先读这里）

### UI / UX

1. **把“一个 Bot 一条主聊天”做实，把“后台在干什么”收进卡片。** 现在一项工作在时间线上会拆成 3–4 种行：派单工具卡、`app.task-card`、`bot-message` 回执、`[任务 #…]` 报告折叠块，各有各的样式和入口（ChatMessageList.tsx:370-723）。目标：**一项工作 = 一张工作卡**，进展折叠在卡内，结果、需要你决定的事、阻塞在卡上就地呈现。**不用等 `work_items`**：Phase 0 先按已有的结构化字段 `entry.taskId` 聚合（W-h0），账本上线后换成 `work_items.id`，组件不变。
2. **右侧“检查器”改为按需打开的“工作”抽屉。** 现在 ≥1100px 默认展开 6 个分区（子 Agent / 协作 / 定时 / 底座监控 / 历史话题 / 记忆与能力，RightTaskPanel.tsx:100-160；ChatArea.tsx:223-231），而且 `/api/subagents` 每 4 秒轮询一次，**分区收起也照拉**（轮询的 effect 在 `SubagentsSection` 上，它由 `RightTaskPanel` 无条件挂载；只有整块检查器关掉才是 0，W-d 实测见 07-web-perf §1.5/§1.5b）。目标：默认收起，顶栏一个“工作中 N”入口，打开后看到**谁在为谁干活**的树（`work_items.parent_work_id`）。运行监控、轮次、上下文用量移进“开发者视图”。
3. **停止分两档，说清楚停了什么。** 输入框里的停止按钮 = 停这一轮（现状语义）；“全部停止”放在“工作中 N”菜单里，先列出会停掉的内容再确认，停完时间线写一条“已停止：2 个任务、1 个后台任务”。（C1-c，C7-1）
4. **需要用户的东西集中到一处。** 审批、决定卡（带选项）、失败的工作汇总到侧栏顶部的“需要你处理”，侧栏 Bot 行显示三种状态：工作中 / 需要你 / 出错。现在只有“其他 Bot 待审批”横幅，而且显示的是 botId（ChatArea.tsx:609-625）。
5. **定时任务从“每个 Bot 的检查器分区”升级成全局列表页**，可以按 Bot 分组、一键暂停 / 恢复、看下次运行和送达方式；结果用定时结果卡直投 DM，卡上带“让 Bot 跟进”按钮（S-b）。

### 文案

1. **对普通用户隐藏工具名、内部 id 和英文术语。** 现在的界面会出现 `spawn_subagent`（SubagentsSection.tsx:296）、`#t…` 任务号（ChatMessageList.tsx:499）、“后台子 Agent (Subagents)”“智能体协作 (Collaborations)”“底座运行监控”“⚡ 轮次”。目标：这些只在“开发者视图”里出现。
2. **一个概念一个词。** 同一个东西现在有 Bot / 智能体 / 智能助手，分身 / 子 Agent / Worker，文件夹 / 分组，协作任务 / 工单 / 传话这么多叫法。用 [07-web-copy.md §2 术语表](07-web-copy.md) 统一：**Bot、任务、后台任务、定时任务、分组、记忆、技能、机器**。
3. **状态写“现在怎样 + 下一步”，报错写“发生了什么 + 你能做什么”。** 现在有 10 处 `alert()`（App.tsx:560/651/664/692 等），大多直接拼 `err.message`；“模型调用失败”直接把原始错误用等宽字体贴出来（ChatMessageList.tsx:799-806）。目标：统一用 toast 或行内错误，原始错误收进“详情”。
4. **把已经错了的文案先修掉**：例如“新话题”确认框说“历史消息……可随时在左侧查看”，但话题列表其实在右侧检查器里（ChatArea.tsx:895，RightTaskPanel.tsx:146-153）；审批卡显示 botId 而不是名字（SafetyApprovalCard.tsx:41）。
5. **文案集中管理**：新建 `web/src/copy/`，前端文案集中到一处；设置项的 label / hint 仍由后端 `src/domain/settings.ts` 提供，按同一份规范改写（C7-13）。

### 性能（数字见 07-web-perf.md §1，均为本次实测）

1. **生产服务器发 JS 时没有压缩。** Hono 的 `serveStatic` 没加压缩（src/server.ts:249-262），1.57MB 的 JS 按原样传输。模拟弱网（150ms RTT、1.6Mbps、CPU 降速 4 倍）时首屏 FCP 为 **9.4 秒**，同一份产物用 gzip 传是 **3.75 秒**。这是最便宜也最大的一项。
2. **只有一个 1.57MB（gzip 后 493KB）的 chunk，其中代码高亮把全部 Prism 语言都打了进来。** 实验结果（07-web-perf §1.3）：只改用 `PrismLight` 注册 14 种语言，体积就降到 **1016KB / gzip 292KB**；再把弹窗和设置改为懒加载，入口 chunk 降到 **753KB / 233KB**。（再把 Markdown 渲染也懒加载可以到 495KB / 149KB，但会造成首屏高度跳变，**不做**，见 07-web-perf F4。）
3. **流式输出时整条时间线都在重渲染。** `ChatMessageList` 虽然包了 `React.memo`，但 ChatArea 每次都传新的内联回调（ChatArea.tsx:655-666），`MessageRenderer` 也没有 memo。所以每来一个 `live` 事件，全部消息的 Markdown 都要重新解析一遍。用 SSR 渲染做代理基准，500 条（后端 `TRANSCRIPT_LIMIT`）单次完整渲染约 **290ms**；这是“有表格、代码块未高亮”的下限，review 用带高亮代码块的数据复测为 **483ms / 966ms**（本方未复测，07-web-perf §1.6）。只加 `useCallback` 收益为零：流式气泡就在列表内部渲染，要按“气泡移出列表 → `MessageRenderer` memo → 行 memo”三刀切（W-c）。
4. **空闲时仍在轮询，事件来了还要全量重拉。** 空闲 62 秒内（**检查器分区展开时**，≥1100px 默认展开），`/api/subagents` 被请求 16 次，`/api/unread` 被请求 4 次；分区收起时 `/api/subagents` 是 0 次。SSE 的 `task` 事件本身带着完整的行，前端却丢掉不用，转而重拉 `/api/tasks`（最多 500 行）和 `/api/approvals`（App.tsx:431-438）。`task` 事件按 payload upsert 今天就能做（W-d），不必等 `work_items` 的增量事件。
5. **长列表没有虚拟化，断线重连会重发整个快照**（最多 500 条）。CSS `content-visibility` 不是零风险：占位高度会进 `scrollHeight`，而 ChatArea 用 `FOLLOW_THRESHOLD = 60` 判断“是否在底部”，回到底部、未读计数、深链定位、scroll anchoring 四处都要专门测；`contain-intrinsic-size` 先量真实话题的行高再定。后端再配合加 `sinceSeq` 断点续传。

---

## 1. 现状（代码地图）【事实】

### 1.1 技术栈与规模

| 项 | 现状 | 位置 |
|---|---|---|
| 框架 | React 18.3、Vite 6.1、TS 5.7、Tailwind 3.4、Radix（7 个包）、lucide-react | web/package.json |
| 体量 | `web/src` 共 22,191 行；最大的文件依次是 App.tsx 1136 行、EditProviderModal 1064 行、MemoryManagerModal 1034 行、ChatMessageList 950 行、ChatArea 915 行、BotHandoffDialog 841 行 | `wc -l` |
| 路由 | **无**：选中哪个 Bot、开着哪个弹窗都只在内存里，URL 不变，刷新后回到第一个 Bot | App.tsx:219-222；全仓库没有 `history.` / `location.`（只有 AboutTab 的 reload） |
| 状态管理 | **全部放在 App 的 32 个 `useState` 里**，通过 props 逐层传下去（ChatArea 的 props 接口有 33 个字段） | App.tsx:86-124；ChatArea.tsx:49-88 |
| 数据获取 | `lib/api.ts` 封装 fetch；每个 Bot 开一条 SSE `/api/events?conversationId=` | App.tsx:329-499 |
| 文案 / i18n | 无 i18n，文案散在各组件 JSX 里；设置项文案在后端 `src/domain/settings.ts:66-81` | — |
| 样式 | Tailwind 原子类，组件里大量手写同类色板（状态徽标在 ChatMessageList / CollaborationsSection / SubagentsSection 各写了一份） | ChatMessageList.tsx:221-237；CollaborationsSection.tsx:55-90；SubagentsSection.tsx:100-135 |
| 前端测试 | 根目录 `test/web-*.test.ts` 3 个文件、771 行（渲染稳定性、健壮性、搜索解析），另有 18 个测试 import 前端纯函数；**没有一个做 React 渲染**；共 20 个文件用硬编码的 `../web/src/...` 路径引用前端模块（§3.0 第 3、4 条） | test/ |
| 构建 | `outDir: '../public'`，`emptyOutDir: true`；产物不入库（仓库里没有 `public/`） | web/vite.config.ts:20-23 |

### 1.2 数据流

```mermaid
flowchart LR
  subgraph App["App.tsx（32 个 useState）"]
    BOOT["/api/bootstrap<br/>bots·groups·models·schedules·settings"]
    TA["/api/tasks + /api/approvals<br/>（task/approval 事件后全量重拉）"]
    UN["/api/unread<br/>15s 轮询 + 事件去抖"]
    TR["/api/threads/:cid<br/>切 Bot 时加载 ≤500 条"]
    SSE["EventSource /api/events?conversationId<br/>snapshot·entries·live·task·approval·schedule·global·connected"]
  end
  SUB["SubagentsSection<br/>/api/subagents 4s 轮询"]
  HO["BotHandoffDialog<br/>打开时 1.5s 轮询"]
  App --> Sidebar & ChatArea
  ChatArea --> ChatMessageList & RightTaskPanel
  RightTaskPanel --> SUB
  ChatArea --> HO
```

- **只订阅当前 DM**：其他 Bot 的新消息只能靠 `/api/unread` 轮询发现（App.tsx:420-429 的注释说明了这一点）。
- **服务端 `/api/unread`** 每次对每个 DM 最多读 2×100 条 entry 并逐条转换（platform.ts:822-853），调用来源是每个标签页每 15 秒一次，外加每个 `task` / `global` 事件。
- **`task` 事件带着完整的 BoardTask**（events.ts:13；work.ts 里 13 处 publish），前端忽略 payload，直接全量重拉（App.tsx:431-434）。
- **前端在解析给模型看的文本**：剥掉 `[来自系统真实用户本人]` 前缀和“这些文件已经在磁盘上。”引导语（ChatMessageList.tsx:104-131），用正则 `^\[任务 #…\]` 识别任务报告（264、366 行），按工具名 `assign_task` / `delegate_task` 识别派单（lib/dispatchCollapse.ts:4）。服务端措辞一改，界面就会坏。**这是一个独立缺陷，单独修（W-w），不等前端重写**：同一套剥前缀规则写了三份（服务端写入 platform.ts:979-981、服务端展示 live-view.ts:33、前端 ChatMessageList.tsx:104-131）；`^\[任务 #` 两处只对老数据有效（新数据都带 `taskId`）；按工具名认派单是活的回归面（D131 收窄工具箱后 `delegate_task` 已不存在）。解法是后端提供结构化字段。

### 1.3 现有界面与后端新概念的差距

| 后端目标概念（00–06） | 现有前端 | 差距 |
|---|---|---|
| 工作账本 `work_items` / 工作树 | 任务（`/api/tasks`）、分身（`/api/subagents`）、定时运行各一套组件和状态色 | 需要统一的 `WorkItemView` + 一套状态枚举 |
| 进展 entry `app.work-progress`（kind：result / decision / blocked / plan_change；由 `report_to_user` 写入，r1 不改工具名） | 无；`report_to_user` 当普通消息显示 | 需要“工作卡内折叠进展”和“决定卡” |
| 全部停止 | 只有“停止生成”（Composer.tsx:357-381） | 需要两档停止 + 停止回执 |
| 可续用分身（`spawn_subagent` 的 `continueId`；运行中等于插话） | 分身详情只能看不能续（BotHandoffDialog 对工单有“追加指示”） | 工作详情里要有“继续交代” |
| 定时结果卡直投 + “让 Bot 跟进” | `app.scheduled-report` 折叠卡（ChatMessageList.tsx:513-596） | 加送达方式、跟进按钮；需要全局定时任务列表 |
| 记忆 profile + journal、条目日期 / 来源 | MemoryManagerModal（1034 行），有变更记录与撤销 | 加 journal 页签、条目元数据 |
| `skill_save` / 共享 / 提升 | 技能只读列表（SkillsTab、SkillRow） | 来源、更新时间、文件清单、提升审批 |
| 会话执行环境 / 主机指纹确认 | 设置 → 远程机器，“测试连接”时自动信任（**已改**：R-b / D139 默认不信任，卡片里出指纹确认块；W-r1 仅剩美化） | 会话头部显示环境徽标并可切换、指纹确认步骤、在线状态 |
| `AGENTS.local.md` 分离 | — | 前端不涉及（无 UI） |

---

## 2. 前端目标架构

### 2.1 分层

```
web/src/
  app/            路由（≤100 行的 history 封装，C7-4）、布局壳、全局快捷键
  store/          单一 store（useSyncExternalStore，C7-5）+ 按领域分片 + SSE reducer
    bots.ts  conversations.ts  work.ts  routines.ts  inbox.ts(审批+决定)  unread.ts  ui.ts
  data/           api client（类型化）、SSE 连接管理（重连、sinceSeq、可见性）
  features/
    chat/         时间线、各 entry 渲染器、Composer、排队条、停止菜单
    work/         工作卡、工作抽屉（进行中 / 最近 / 工作树）、工作详情
    routines/     定时任务列表页、表单、运行记录
    memory/       记忆页（关于你 / Bot 记住的 / 日志 / 变更记录）
    skills/       技能页
    machines/     机器列表、指纹确认、环境徽标与切换
    settings/     设置壳与各分区
  ui/             设计系统原语：Button、StatusBadge、Card、Toast、ConfirmDialog、EmptyState、Tooltip
  copy/           文案与术语（zh.ts），状态 → 文案映射
```

规则：
- `features/*` 只通过 `store` 的 selector 读数据、通过 `data/api` 写数据，**不在组件里 fetch 或轮询**。
- 时间线渲染**只认结构化字段**（`kind` / `role` / `workId` / `status`），不解析文本；需要的展示字段由服务端视图模型提供（§2.3 W-api-6）。
- 所有状态色和文案都来自 `ui/StatusBadge` + `copy/status.ts`，只保留一份。

### 2.2 Store 与事件 reducer

```mermaid
flowchart LR
  SSE["SSE（每标签页一条）"] --> R["reducer(event)"]
  API["REST 响应"] --> R
  R --> S[("store 分片")]
  S -->|"selector（细粒度订阅）"| C["组件"]
  C -->|"命令：send / stop / stopAll / decide / routinePause …"| API
```

- **细粒度订阅**：流式气泡只订阅 `conversations[cid].live.partial`，消息列表只订阅 `entries`。一个 `live` 事件只让流式气泡重渲染，不连带整条列表（解决 07-web-perf P3）。
- **乐观更新**统一走 `pending` 表（temp id + 服务端回执认领 + TTL），取代 App.tsx:50-68、369-388、398-414 里的三处手写去重。
- **断线恢复**：重连时带上 `sinceSeq` / `Last-Event-ID`（W-api-4）。后端没做之前，保持现在的“重连收到 snapshot 就整体替换”。

### 2.3 与后端的契约（需要后端配合的接口，W-api-x）

> 这些是前端方案对 00–06 的**补充需求**，编号 W-api-x，挂到对应的后端 PR 上实现。它们不改变 00–06 的设计，只是把“UI 需要什么数据”写清楚。

| 编号 | 接口 / 事件 | 内容 | 挂靠后端 PR |
|---|---|---|---|
| W-api-1 | SSE `work` 事件（取代 `task`）+ `GET /api/work?botId=&status=&limit=` | payload = `WorkItemView`（见下）；前端按 `id` upsert，**不再全量重拉** | C1-f2（迁移之前，C1-d 先用现有 `task` / subagent 行拼出同构视图；迁移后切到 `work_items`，前端无感） |
| W-api-2 | 决定卡：`app.work-progress` 的 `kind:'decision'` 带 `options[]`；`POST /api/work/:id/decisions/:progressId { optionId \| text }` | 回答后以结构化 input 投回提问的会话（`requestId: decision:<progressId>`，保证幂等），时间线写一条“你选择了 X” | C1-d |
| W-api-3 | SSE `activity` 事件 `{ botId, latestSeq, needsYou, working }` | 取代 `/api/unread` 的 15 秒轮询；服务端在写入可计未读的 entry 时顺手更新投影 | C1-a（查询下推）/ P-b |
| W-api-4 | `GET /api/events?conversationId=&sinceSeq=`；事件带 `id:` | 重连时只补差量；超出窗口再回退到 snapshot | P-b |
| W-api-5 | `live` 事件改发增量 `partialDelta` + 每 N 次附带一次全量校验 | 减少流式输出时的字节量与 JSON 解析【推断：现在每次发累积全文，live-view.ts:450】 | P-b（可选，先测再定） |
| W-api-6 | entry 视图模型加 `display` 字段（`displayText`、`attachmentsNote`、`workId`、`card`） | 去掉前端的文本剥离和正则识别（§1.2 最后一条） | C1-d / C1-f |
| W-api-7 | `POST /api/bots/:id/stop-all` 返回 `{ stopped: { tasks, subagents, routines }, kept: [...] }`，另有 `GET .../stop-all/preview` | 确认弹窗先列出会停掉什么，停完写回执 | C1-c |
| W-api-8 | `GET /api/routines`（全局）+ SSE `routine` 事件；字段含 `deliver`、`trigger`、`nextRunAt`、`lastResult` | 定时任务全局列表页 | S-b / S-d |
| W-api-9 | 机器：`status(envId)`、探测时返回 `host_key_unknown` + 指纹（**已落地**：`POST /api/environments/:id/probe` 409 + `hostKey.fingerprints/lines`，D139）；`PATCH /api/threads/:cid { env }` | 指纹确认、在线状态、会话环境切换 | R-b / R-d / R-f |

`WorkItemView`（与 01 §3.3 的 `work_items` 一一对应，只多了展示用字段）：

```ts
type WorkStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout'; // r1 去掉 idle：不做常驻分身
interface WorkItemView {
  id: string;                     // 只在开发者视图显示
  kind: 'assignment' | 'subagent' | 'routine_run';
  title: string;
  status: WorkStatus;
  ownerBotId: string;  executorBotId: string;
  parentWorkId?: string;          // 工作树
  originConversationId: string;   // 卡片挂在哪条时间线
  sessionConversationId?: string; // “查看完整记录”
  latestProgress?: { kind: 'result' | 'decision' | 'blocked' | 'plan_change'; text: string; at: number };
  progressCount: number;
  resultSummary?: string;  error?: string;
  canContinue: boolean;           // 可用 continueId 续用：已结束且会话还在的分身/工单；运行中的分身 = 插话
  canStop: boolean;
  startedAt?: number; deadlineAt?: number; completedAt?: number; deliveredAt?: number;
  env?: { id: string; name: string } // 在哪台机器上跑
}
```

### 2.4 组件拆分与复用表

| 现有 | 去留 | 说明 |
|---|---|---|
| `Composer` / `ChatInputBar` / `QueuedMessageRow` / `AttachmentList` / `ImageLightbox` / `lib/imageShrink`、`pendingAttachments`、`drafts` | **复用** | 插话、排队、编辑、附件都已完善；停止按钮改为两档（§07-web-ux 3.4） |
| `MessageRenderer` | **复用 + 改造** | 加 `React.memo`；高亮改为 `PrismLight` 并懒加载；@Bot 识别改为预编译一个正则（现在每个文本节点都要对每个 Bot `new RegExp`，MessageRenderer.tsx 的 `text()`） |
| `ChatMessageList`（950 行） | **拆分重写** | 改为 `Timeline` + 按 entry 类型的渲染器表：`UserMessage`、`BotReply`、`WorkCard`、`RoutineResultCard`、`DecisionCard`、`ApprovalCard`、`SystemNote`、`CompactionDivider`；去掉文本解析 |
| `BotHandoffBanner`、`task-card`、`bot-message`、`[任务 #]` 报告块 | **合并** | 全部合进 `WorkCard` |
| `BotHandoffDialog`（841 行，1.5 秒轮询；到终态已经停轮询，BotHandoffDialog.tsx:335，不用另改） | **重写为 `WorkDetail`** | 可深链（`/bots/:id/work/:workId`）；数据来自 store + 订阅执行会话 |
| `RightTaskPanel` + 6 个 inspector 分区 | **重写为 `WorkDrawer`** | Subagents / Collaborations 合并成“进行中 / 最近 / 工作树”；定时分区复用 `ScheduledTasksSection` 的行组件；Runtime 移到开发者视图；Topics 移到顶栏“话题”菜单 |
| `ScheduledTasksSection` / `ScheduleTaskModal` / `ScheduleRunsDialog` | **复用 + 扩展** | 表单加送达方式、`watch` 触发；列表上提到全局页 `RoutinesPage` |
| `MemoryManagerModal`（1034 行） | **重写为 `MemoryPage`** | 页签：关于你（USER）/ Bot 记住的（profile）/ 日志（journal，只读）/ 变更记录（复用现有 history 与撤销逻辑） |
| `SkillsTab` / `SkillRow` | **扩展** | 来源、更新时间、文件清单、“提升为共享”（走审批） |
| `EnvironmentsTab` / `EditEnvironmentModal` | **复用 + 改流程** | 加指纹确认步骤与在线状态；Bot 设置里加“默认机器” |
| `SettingsModal`（696 行，11 个页签） | **重组** | 见 07-web-ux §2.8 |
| `Sidebar`（729 行） | **复用分组 / 置顶 / 隐藏逻辑，重画 Bot 行** | 加状态（工作中 / 需要你 / 出错）、“需要你处理”入口、“定时任务”入口 |
| `App.tsx`（1136 行） | **拆掉** | 状态进 store，SSE 进 `data/sse.ts`，处理函数变成 store 里的命令 |
| `lib/entryOrder`、`transcriptLoad`、`unread`、`compactionHint`、`updateBadge` | **复用** | 都是纯函数，已有测试 |
| `lib/dispatchCollapse`、`specCollapse`、`botMessageKind`、`taskExecutionView` | **删除**（W-api-6 / C1-f 后） | 都是为“从文本或工具名推断卡片类型”服务的 |

---

## 3. 分阶段 PR（与 00 §5 路线图对齐）

> 编号 W-x。“依赖”一列写的是后端 PR（见 01–05）或 W-api-x。前端 PR 都遵守 AGENTS 的“两条 typecheck 都过”，构建一律 `vite build --outDir /tmp/...`（P-a 会把它做成本地 `npm run check:web`，CI 跑同一脚本）。
>
> **工作量口径（第 2 轮 review 后补）**：1 人日 = 一个熟悉本仓库的开发者（人或开发 Bot）一个工作日，**含**实现、测试、自测和 PR 描述；**不含**所依赖的后端 PR（算在 01–05 里）、review 等待和返工。数字是区间中值【推断】，用来排顺序，不作承诺。

### 3.0 顺序原则（第 2 轮 review 后重排）

1. **用户先看到变化，再做地基。** 原顺序把 W-f（store + 路由，零用户可见收益）放在 Phase 0 当地基，用户第一张可见的工作卡要等 W-f 和后端 C1-d 之后，约第 15 人日【推断】。重排后 W-f 降到 Phase 2；Phase 0 先做 W-a（压缩）→ W-c0（渲染测试基座）→ **W-h0（一项工作一张卡，过渡版）**，**第一张工作卡在第 4 人日末出现**（0.5 + 1 + 2.5）。
2. **“一项工作一张卡”不等 `work_items`。** `entry.taskId` 已经是结构化字段：`app.bot-message`、`app.task-card` 的视图模型都带 `taskId`（live-view.ts:555-585），新数据不需要再用正则认 `[任务 #…]`（ChatMessageList.tsx:264、366 那两处只对老数据有用）。W-h0 按 `taskId` 把派单工具卡、`task-card`、回执、报告块聚合成一张卡；Phase 1 的 W-h 再接上进展 entry 和 `WorkItemView`，前端组件不重写。
3. **没有渲染测试就不动渲染。** 本项目原先的 web 测试**一次 React 渲染都没有**：`test/web-render-stability.test.ts` 只 import 纯函数，再用 `fs.readFileSync(path.join(cwd, 'web/src', …))` 读源码字符串做断言（第 10 行）；当时 `test/` 里 grep 不到 `react-dom`、`renderToString`、`createRoot`、`@testing-library`。所以 W-c（memo）和 W-h0（新卡片）之前先补 W-c0 —— **已完成**：`test/web-render.test.ts` 用 `react-dom/server` 真的渲染工具卡 / 回执 / 报告块，`test/helpers/web.ts` 统一前端模块路径（详见下表 W-c0 行）。
4. **目录重排会让现有测试 ENOENT。** 根目录 `test/` 里有 **20 个**测试文件用硬编码相对路径 `../web/src/...` 动态 import 前端模块（`rg -l "\.\./web/src|web/src/" test` 实测；review 说“两个文件”，实际更多），`web-render-stability` 还按路径读源码。§2.1 的 `features/` 重排（W-f）必须**在同一个 PR 里**把这些路径一起迁移（或先加一个 `test/helpers/web.ts` 统一解析路径，W-f 只改这一处）—— `test/helpers/web.ts` 已就位（W-c0），示范迁了 3 个文件，剩 17 个随 W-f 一次性迁（计数口径：`grep -rl "'\.\./web/src" test`；上面那条宽松的 `rg` 现在还会命中 `test/helpers/web.ts` 自己的注释，数字会显示 19）。，否则全红。

### Phase 0 · 稳（不依赖后端新概念，可立即做）

| PR | 内容 | 依赖 | 人日 | 风险 | 验收 |
|---|---|---|---|---|---|
| ~~W-a~~ | **已完成（PR #104，分支 `perf/web-precompressed`）**。静态资源压缩：`web/package.json` 的 `build` 脚本在 `vite build` 之后生成 `.br` / `.gz`（Node 自带 zlib，不加依赖；对 `--outDir /tmp/...` 同样生效），并在脚本里**校验每个 `assets/*.js` / `assets/*.css` 都有对应 `.gz`，缺了就让构建失败**——`serveStatic({ precompressed: true })` 找不到预压缩文件时会**静默回退到未压缩**，不报错（@hono/node-server 2.1.6 `dist/serve-static.mjs:100-113`，带 `Vary: Accept-Encoding`）。`/api/*` 另挂 Hono 的 `compress()`：它的默认过滤正则对 `text/event-stream` 做了负向前瞻（hono 4.13.16 `dist/utils/compress.js:9`），**不会压 SSE**。`index.html` 保持 `no-cache`。实现：`web/scripts/precompress.mjs <outDir> [--verify]`（outDir 只从参数取：`build` 传 `../public`、`check:web` 传 `mkdtemp` 出来的唯一临时目录（`/tmp/pi-bot-web-check-XXXXXX`，W-b 前是固定的 `/tmp/pi-bot-web-check`，并发会互删）；`--verify` 只校验不补文件），`test/web-precompressed.test.ts` 覆盖生成/校验/br 协商/SSE 不压/`index.html` no-cache | — | 0.5 | 很低 | `curl -H 'Accept-Encoding: br'` 响应带 `content-encoding`；删掉一个 `.gz` 后构建失败；`/api/events` 响应没有 `content-encoding`；弱网 FCP 回归（07-web-perf §4） |
| W-c0 | **渲染测试基座**：加一个最小 React 渲染测试（`react-dom/server` 渲染 `ChatMessageList` / `MessageRenderer`，必要时 jsdom），覆盖“工具卡 / 回执 / 报告块”三种现有 entry；加 `test/helpers/web.ts` 统一前端模块路径（为 W-f 的目录重排做准备） | — | 1 | 低 | 新测试在当前代码上通过；故意破坏一种 entry 渲染时测试变红。**已完成**（`test/web-render-base` / PR #103）：`test/web-render.test.ts` 7 个用例（派单横幅 / 通用工具卡 / `app.task-card` 派发+交付 / `[任务 #]` 报告块 / `report_to_user` 的 `app.note` / MessageRenderer markdown+高亮）；`react-dom/server` 的 `renderToStaticMarkup`，**没加任何依赖**（react / react-dom 用 `web/` 的那份，不需要 jsdom）；`test/helpers/web.ts` 提供 `importWeb` / `readWebSource` / `renderUi`，示范迁了 3 个测试文件，剩 **17 个**留给 W-f |
| W-h0 | **一项工作一张卡（过渡版）**：按 `entry.taskId` 聚合派单工具卡、`app.task-card`、`bot-message` 回执、报告块，同一 `taskId` 只出一张卡，状态取最新一条；分身（`sa` 开头）同样处理；没有 `taskId` 的老数据走只读旧渲染器（C7-14） | W-c0 | 2.5 | 老数据没有 `taskId` → 保持现状渲染 | 一个工单从派出到交付：时间线只有 1 张卡，状态随事件变化（W-c0 的渲染测试断言）。**已完成**（`feat/work-card-v0` / PR #110）：聚合是纯函数 `web/src/lib/workCard.ts`（`buildWorkCardLayout`），卡片 `components/WorkCard.tsx`，状态文案收口到 `copy/status.ts` + `ui/StatusBadge.tsx`；展开态是**受控 prop**（`expanded` + `onToggle`），静态渲染测试能直接断言两种形态；`test/web-render-workcard.test.ts` 12 例 + `test/web-render.test.ts` 改成钉**老数据**的旧渲染器。边界（实测/有意）：`role:'user'` **永不折**（`message_task` 的追加要求也是 `role:user`+`taskId`）；`app.note` 只能挂到已有的卡上、不能自己建卡；DM 里 `report_to_user` 写的那条 `app.note` 没有 `byTaskId`（写它的是不带任务作用域的 write），所以正文仍不可见，要等 C1-d 改成结构化进展 entry。 |
| W-d | **已完成（PR #119，分支 `perf/web-polling`）**。轮询收敛：`/api/subagents` 轮询加可见性守卫、只在分区展开时轮询；`task` / `approval` 事件按 payload upsert，不再全量重拉。实现：规则纯函数 `web/src/lib/pollSchedule.ts`（15s 忙 / 60s 空 / 不可见或收起 = 0）+ 合并逻辑 `web/src/lib/boardUpsert.ts`（乱序保护、新行插最前），组件只接定时器；轮询器下沉到 `InspectorSection` 的展开分支（`SubagentRunsPoller`），“收起 = 0”才是真的；`connected`（重连）保留一次全量对齐 | — | 1 | 低 | 分区**展开**时空闲 60 秒 `/api/subagents` 从 16 次降到 0（改走事件 + 可见性）；收起时本来就是 0（review 实测）。**实测（headless Chrome + CDP，60 秒窗口）**：展开可见 15 → **1** 次，收起 15 → **0** 次（原文断言“收起本来就是 0”不成立：4 秒一次照拉），后台 15 → **0** 次、回前台立即补 1；派任务后 `task` 事件把行从排队→执行中→已取消全程更新、`/api/tasks` 全量请求 **0** 次；断线（杀服务）期间绕开服务端改库、重连后一次全量对齐拉回（`/api/tasks` + `/api/approvals` 各 1 次） |
| ~~W-b~~ | **已完成（分支 `perf/web-code-split`，D143）**。体积三刀 + 预算 + 并发修：① 高亮改 `PrismLight` + **12 门固定语言**（`web/src/lib/codeLanguages.ts`，含别名表；未注册语言走显式纯文本分支，不靠 refractor 抛异常兜底），入口 import 走深路径 `…/dist/esm/prism-light`（桶文件会拖进 `lowlight` + `highlight.js`）；② **9 个重弹窗 `React.lazy`**（设置 / 编辑 Bot / 新建 Bot / 克隆 Bot / 记忆 / 定时表单 / 运行记录 / 工作详情 / 话题历史），**只在 `open` 时挂载**（否则一进页面就全下载），每次挂载包 `<Suspense>` + `ModalSkeleton`；③ `manualChunks` 拆 `vendor-react` / `vendor-markdown` / `vendor-highlight` / `vendor-radix` / `vendor-misc`（按包名归组、react 必须同组、**不允许循环 chunk**）；④ `web/scripts/budget.mjs` + `web/budget.json` 卡四项 gzip（入口 / **首屏合计** / CSS / 最大懒加载 chunk），超了让 `build:web` 与 `check:web` 都非零退出；⑤ `check:web` 抽成 `web/scripts/check-web.mjs`，outDir 改 `mkdtemp` 唯一目录（成功即删、失败保留），修掉 QA 实测的“并发跑互删产物”。数字（同机同口径，budget 脚本 gzip level 9）：入口 483.6→**54.2 KiB**、首屏 JS 合计 483.6→**229.5 KiB**（−53%）、弱网 FCP **3570→1636 ms**（−54%）、首屏 JS 请求 1→6 | — | 1.5 | 懒加载首开延迟（骨架兜底）；首屏 7 个请求（实测把 `vendor-misc` 合回入口 FCP 只差噪声级，保留拆分为发版缓存） | 入口 chunk gzip ≤ 240 KB **已达成（54.2）**，首屏合计 ≤ 260 KB（229.5）；预算改小后 `check:web` 非零退出（实测改 `entryJsGzipKb=10` → 退出码 1；`test/web-budget.test.ts` 9 例钉住）；两个 worktree 并发跑 `check:web` 都通过、各自一个 `mkdtemp` 临时目录、无残留（实测）；`PrismLight` 未注册语言（mermaid）不报错且正文可见（`test/web-code-highlight.test.ts`）；5 个懒加载重弹窗在真 bundle 里逐个点开（设置 / 新建 Bot / 记忆 / 定时表单 / 工单工作详情）均为**首次点击才下载 chunk** + dialog 正常渲染，首屏加载不请求任何懒弹窗 chunk（`test/web-lazy-modals.test.ts` 6 例钉接线） |
| W-c | 渲染隔离，三刀（07-web-perf F5）：① 流式气泡移出 `ChatMessageList`（现在在列表**内部**渲染，`liveState` 一变整表重算）；② `MessageRenderer` memo；③ 消息行按 `entry.id + seq` memo。另加一个按 id 订阅的小 store 承载 `tasks` / `approvals`（约 150 行，`useSyncExternalStore`），它们现在是列表 props，一变整表重算。@Bot 识别预编译一个正则（F6）。**只加 `useCallback` 收益为零**，不单独做 | W-c0 | 2 | 低 | React Profiler：一个 `live` 事件只提交流式气泡；W-c0 渲染测试不变 |
| W-e | 文案 P0：建 `copy/` 与术语表；去掉工具名 / 英文括注 / id；10 处 `alert()` 换 toast；botId → Bot 名（SafetyApprovalCard.tsx:41、ChatArea.tsx:614）；修正 07-web-copy 表中的“事实错误”行（ChatArea.tsx:895 等） | — | 1.5 | 低 | 07-web-copy §7 的禁用词脚本只扫 `web/src` 里 `copy/` 之外的 JSX 文本和 `settings.ts` 的 label / hint，命中为 0；`rg "alert\(" web/src` 为空 |
| W-w | **不再解析给模型看的文本**（独立缺陷，与前端重写解耦，见 §1.2 最后一条）：同一套规则现在写了三份——服务端写入时加前缀（platform.ts:979-981）、服务端展示时剥（live-view.ts:33 `cleanUserMessageText`）、前端再剥一次（ChatMessageList.tsx:104-131 `cleanDisplayMessage`）。另外 `lib/dispatchCollapse.ts:4` 按**工具名** `assign_task` / `delegate_task` 认派单卡，D131 收窄工具箱后 `delegate_task` 已不存在，**这是活的回归面**：工具一改名，卡片就悄悄不折叠。解法是后端给结构化字段（W-api-6 的最小子集：`displayText`、`isDispatch`），前端删掉三份规则里的两份和工具名表 | W-api-6a（后端小 PR，0.5 人日，不算在本列） | 1 | 低 | 后端改前缀措辞后前端渲染不变（测试）；`dispatchCollapse` 不再出现工具名字面量 |
| W-r1 | 机器：指纹确认步骤 UI | R-b | 0.5 | 新加机器多一步 | 未确认前 known_hosts 不变（与 R-b 共用测试）。**最小可用版已完成：随 R-b 同 PR 交付（`fix/hostkey-manual-trust`，D139）** |

Phase 0 合计约 **11.5 人日**。顺序：`W-a → W-c0 → W-h0`（第一张卡，第 4 人日末）→ `W-d / W-b / W-c / W-e / W-w / W-r1` 可并行。

### Phase 1 · 顺（随后端体验主线）

页面行为以 [交互稿](07-web-interaction-draft.md) 为准（工作卡、两档停止、决定卡、续用插话、定时结果卡）。与本文或 ux 字面不一致时，先按交互稿的推荐项做，待拍板的两条写在稿的 §10。

| PR | 内容 | 依赖 | 人日 | 风险 | 验收 |
|---|---|---|---|---|---|
| W-g | 停止两档 + 预览确认 + 停止回执 | C1-c、W-api-7 | 1.5 | 误停 → 确认弹窗列清单 | 07-web-ux §3.4 的场景全部通过 |
| W-h | 工作卡正式版：在 W-h0 上接进展 entry（折叠）、结果就地展示；数据源切到 `WorkItemView`（迁移前由 C1-d 用现有行拼出同构视图） | C1-d、W-api-1（过渡视图）、W-api-6 | 2 | 历史数据兼容（旧 entry 仍走旧渲染器，见 §4 第 2 条） | 一个分身发 5 条进展：时间线只多 1 张卡，未读 +0 |
| W-i | 工作详情 `WorkDetail` + “继续交代”（后端是 `continueId`，D133；运行中显示为“插话”，已结束显示为“继续”；前端只认 `canContinue` / `status` 和一个“继续”接口，不绑定具体工具） | C1-e（Phase 1，C1-2 已确认） | 2.5 | 用户以为在跟 Bot 主聊天说话 → 输入框里写明对象 | 续用后同一张卡状态变回“进行中” |
| W-k | 决定卡（选项按钮 + “其他…”自由输入） | C1-d、W-api-2 | 1.5 | 模型给的选项太长 → 选项上限 6 个、每个 ≤ 40 字 | 点选后时间线显示“你选择了 X”，提问方收到结构化回答 |
| W-j | 定时结果卡（直投）+ “让 Bot 跟进”；全局定时任务页（暂停 / 恢复 / 立即运行 / 送达方式） | S-b、W-api-8 | 2.5 | — | DM 正在长回合时，结果卡也能立即出现 |
| W-n | 侧栏 Bot 状态 + 需要你处理 + `activity` 事件替代未读轮询；标题栏未读数 | W-api-3 | 1.5 | — | 空闲 60 秒 `/api/unread` 0 次请求 |
| W-l | 记忆页：profile / journal / 条目日期与来源 | M-c、M-d | 2 | — | 日志页能按日期浏览；条目显示“11月8日 · 来自和你的对话” |
| W-m | 技能页：来源、文件清单、`skill_save` 产物标记、提升审批 | K-b、K-d、K-e | 1.5 | — | 提升需要审批卡确认 |

Phase 1 合计约 **15 人日**。Phase 1 的 PR **不再依赖 W-f**：它们在现有 App 状态上增量做，W-c 的小 store 已经把 `tasks` / `approvals` 从整表 props 里拿出来了。

### Phase 2 · 整

| PR | 内容 | 依赖 | 人日 | 风险 | 验收 |
|---|---|---|---|---|---|
| W-f | 数据层：store + 路由（`/bots/:id`、`/settings/:tab`），App 状态迁入 store，按 §2.1 重排目录（**只搬家，不改行为**）。**同一 PR 迁移 `test/` 里 20 个按路径引用 `../web/src/...` 的测试**（W-c0 的 `test/helpers/web.ts` 让这一步只改一处） | W-c0；建议在 W-o / W-p 之前 | 6（区间 5–8） | 中（改动面大，零用户可见收益） | W-c0 渲染测试 + 全部 web 测试全绿；刷新后停在同一个 Bot |
| W-o | 工作抽屉：进行中 / 最近 / 工作树（谁在为谁干活） | C1-f2、`GET /api/work/tree` | 1.5 | 树太深 → 默认展开 2 层 | 3 层派活链在树上完整显示 |
| W-p | 统一 work 状态枚举，删除 task / subagent 双路径组件和 `lib/*Collapse` | C1-g | 1 | 低 | 代码里不再出现 `BoardTask` 与 `SubagentRun` 两套状态色 |
| W-q | SSE 断点续传 | W-api-4（P-b） | 1 | 低 | 断网 30 秒后恢复，只补差量（抓包验证） |

Phase 2 合计约 **9.5 人日**。

### Phase 3 · 快 / 远程

| PR | 内容 | 依赖 | 人日 | 风险 | 验收 |
|---|---|---|---|---|---|
| W-r2 | 会话头部的执行环境徽标与切换、机器在线状态、Bot 默认机器 | R-d、R-f、W-api-9 | 1.5 | 用户不清楚命令在哪台机器上跑 → 徽标常驻 | 切换后下一轮在新机器上执行，时间线有系统提示 |
| W-s | `watch` 触发的定时任务表单（“有变化再告诉我”） | S-f | 1 | — | 表单可创建 watch 定时任务 |
| W-t | 开发者视图收口（工具卡、轮次、上下文、id、原始错误） | — | 1 | — | 见 §5“隐藏内部术语”的结构化判断 |
| W-u | 长列表虚拟化（content-visibility 不够时再做） | 视实测 | 2（可能不做） | 依赖与滚动锚定问题 | 2000 条时滚动 ≥ 50fps【待测】 |

Phase 3 合计约 **5.5 人日**（不做 W-u 时 3.5）。

**总量：约 41.5 人日**（区间约 35–48；不做 W-u 为 39.5）。比 review 估的 30–35 高，差在本轮新增的 W-c0（1）、W-h0（2.5，过渡卡，W-h 会复用大部分）、W-w（1），以及 W-u 是否要做。

依赖链：`W-a → W-c0 → W-h0`，`W-d / W-b / W-c / W-e / W-w` 并行 → Phase 1 各项随后端 PR 推进（`W-h → W-i / W-k`，`W-g` 与 `W-h` 可并行）→ Phase 2 `W-f → W-o → W-p`。

---

## 4. 风险与取舍

1. **W-f（store + 路由）改动面最大、用户看不到收益，所以降到 Phase 2**：只搬家、不改行为。原文说“用现有 3 个 web 测试兜底”不成立——它们一次 React 渲染都没有，而且目录一重排就因为硬编码路径 ENOENT。兜底改为：W-c0 的渲染测试 + 同 PR 迁移 20 个测试的路径 + 手工清单（切 Bot、排队、编辑排队、打断、重置、审批、定时任务增删改）。不和体验 PR 混在一起提交。
2. **历史数据兼容**：旧 transcript 里的 `task-card`、`bot-message`、`[任务 #]` 报告不会被迁移成 `work-progress`。渲染器表保留一组“旧版”渲染器（只读，样式向新卡片靠拢），等 C1-f 迁移之后再评估能不能删。这不算兼容层：它渲染的是已经存进库的历史数据，没有代码分支去写旧格式。
3. **工作卡把分身原话藏起来了**：符合目标体验（01 §5 第 4 条），但用户偶尔想看。“查看完整记录”始终保留，开发者视图里还能直接展开。
4. **全部停止被误触**：只放在二级菜单里，带预览和确认；默认不停定时任务（与 C1-1 的建议一致）。
5. **懒加载的代价**：弹窗第一次打开要多一次请求（几十 KB）。对局域网自用影响很小；空闲时用 `requestIdleCallback` 预取。
6. **文案集中后，后端设置项文案仍在后端**：不搬，按同一规范改写，否则会出现两份事实来源。
7. **前端契约不绑定工具名和实现路径**：工作卡只认 entry 的结构化字段（`workId`、进展的 `kind`）和 `WorkItemView`，不认工具名；“继续交代”只认 `canContinue`；“全部停止”只认 W-api-7 的预览和回执。r1 的 review 结论（保留 `report_to_user` 名字、改用 `continueId`、全部停止显式遍历）正好验证了这一点：07 的 UI 没有改，只改了本文件里几处对后端的描述。
8. **不做的事**：不引入 UI 框架（MUI / AntD）；不做 i18n 框架（只集中文案）；不做 PWA / 离线；不重做视觉风格（沿用现有 zinc 色系与圆角）。

---

## 5. 验收标准（总表）

| 维度 | 标准 | 测法 |
|---|---|---|
| 一句话回应 + 后台 | 用户发出长任务后 ≤ 1 秒在时间线出现工作卡（平台自动写卡，01 §3.1） | faux provider 集成测试 + 前端渲染断言 |
| 不刷屏 | 一项工作发 N 条进展，时间线只有 1 张卡，未读 +0；只有结果 / 决定 / 阻塞计入未读 | `test/web-work-card.test.ts`（新增） |
| 停止 | 07-web-ux §3.4 的 5 个场景 | 端到端：faux provider + 无头浏览器 |
| 谁在为谁干活 | 3 层派活链（A→B→C + C 的分身）在工作树里完整显示，状态实时变化 | W-o 测试 |
| 隐藏内部术语 | **结构化判断，不在 DOM 里匹配工具名**（用户消息和 Bot 正文可以合法地写出 `assign_task` 这类词）：开发者视图关闭时，① `role: 'tool'` 的 entry 不渲染成工具卡；② 平台渲染的元素（卡片标题、状态、按钮、徽标）不输出 `workId` / `runId` / `taskId` 字段值——给这些元素加 `data-ui="platform"`，测试只检查带这个属性的节点；③ 用户和模型写的正文原样显示，不检查 | 组件渲染测试（W-c0 基座）+ 07-web-copy §7 的源码禁用词脚本 |
| 性能 | 入口 chunk gzip ≤ 240KB；弱网 FCP ≤ 3 秒（同一测法基线 9.4 秒）；一个 `live` 事件只提交流式气泡；空闲 60 秒轮询请求 0 次 | 07-web-perf §4 |
| 回归 | 两条 typecheck + `npm test` 全绿 | CI |

---

## 6. 需要你拍板的决策（C7）

| # | 问题 | 选项 | 建议 |
|---|---|---|---|
| C7-1 | 停止按钮怎么分档？ | A 输入框按钮 = 停这一轮，“全部停止”放在“工作中 N”菜单里 / B 输入框按钮直接全部停止 / C 输入框按钮弹出两个选项 | **A**：最常见的“停”是停这一句回答；全部停止要先看清楚会停掉什么 |
| C7-2 | 右侧检查器去留 | 改成按需打开的“工作”抽屉（默认收起）/ 保留现状 / 删掉，改成独立页面 | **抽屉，默认收起**；监控类信息进开发者视图 |
| C7-3 | 技术细节怎么开关？ | 一个“开发者视图”总开关（工具卡、轮次、上下文、id、原始错误）+ 思考过程单独一个开关 / 维持现在的分项开关 | **总开关 + 思考单独开关**（`ui.showTools` 并入开发者视图） |
| C7-4 | 是否引入 URL 路由？用库还是自己写？ | 自写 ≤100 行的 history 封装 / react-router | **自写**：路由只有 5–6 条 |
| C7-5 | 状态管理用什么？ | 自写 store（`useSyncExternalStore`）/ zustand | **自写**：不加依赖，量级够用；以后真不够了再换 zustand，API 形状相同 |
| C7-6 | 长列表怎么处理？ | 先用 CSS `content-visibility`，不够再上虚拟列表 / 直接上 react-virtuoso | **先 CSS**（零依赖），但要先测“回到底部 / 未读计数 / 深链 / scroll anchoring”四处（§0 性能第 5 条），`contain-intrinsic-size` 先量再定；2000 条实测不达标再上虚拟列表 |
| C7-7 | 代码高亮怎么做？ | PrismLight + 固定语言集 + 懒加载 / 换 shiki 按需加载 / 不高亮 | **PrismLight + 懒加载**：实测 gzip 少 201KB，改动最小 |
| C7-8 | 用户可见术语（见 07-web-copy §2） | 采用术语表 / 另定 | **采用**：Bot、任务（派给别的 Bot）、后台任务（自己的分身）、定时任务、分组、记忆、技能、机器；“分身”“工单”“Worker”只在开发者视图出现。**对用户说“任务”，对模型和开发者（提示词、D131、代码注释）继续说“工单”**；“后台任务”不能暗示一次性——卡片上始终有“继续交代”（D133）；“轮次”不改叫“步数”（一轮 = 一次模型调用 + 它发起的若干工具调用，“步数”不准确），只收进开发者视图 |
| C7-9 | 未读和通知 | 标题栏显示未读数 + 可选的系统通知（需要授权）/ 只做标题栏 / 都不做 | **标题栏先做，系统通知默认关、可以手动开**（只通知结果 / 决定 / 失败） |
| C7-10 | 决定卡的回答方式 | 结构化回传（时间线写“你选择了 X”）/ 当作一条普通用户消息发出 | **结构化回传**：可幂等，不会被模型当成新话题 |
| C7-11 | 定时任务入口 | 全局页 + Bot 内快捷入口 / 只在 Bot 内 | **全局页 + Bot 内快捷入口** |
| C7-12 | 移动端 | 和桌面同等支持（工作抽屉在手机上全屏显示）/ 只保证能用 | **同等支持**：现有布局已有移动断点（ChatArea.tsx:494-512） |
| C7-13 | 文案管理 | 集中到 `web/src/copy/`，不引入 i18n 框架 / 引入 i18n 框架 | **集中，不引框架** |
| C7-14 | 历史数据里的旧卡片 | 保留只读旧版渲染器 / 写迁移把旧 entry 转成新格式 | **保留只读渲染器**（风险最低，见 §4 第 2 条） |

## 7. 未核实项

| 项 | 为什么重要 | 测法 |
|---|---|---|
| 浏览器里一个 `live` 事件实际引起的重渲染耗时 | P3 的收益大小（本次只有 SSR 代理基准） | 生产构建 + React Profiler（`react-dom/profiling`），faux provider 流式输出 2000 token、500 条历史，记录每次 commit 耗时 |
| 一次回答期间 `live` 事件的频率和总字节数 | W-api-5 值不值得做 | 无头浏览器抓 SSE（`Network.eventSourceMessageReceived`），统计条数和字节数 |
| `/api/unread` 在真实数据规模下的耗时 | W-n 的优先级 | 运维者在生产实例上执行 `curl -w '%{time_total}'`（智能体不连生产） |
| `serveStatic({ precompressed: true })` 的实际行为 | W-a 的实现方式 | **源码已核实**（@hono/node-server 2.1.6 `dist/serve-static.mjs:100-113`：按 `Accept-Encoding` 找 `.br` / `.gz`，找不到就静默回退原文件，带 `Vary`）；所以 `.gz/.br` 必须由 build 脚本生成并校验。W-a 里仍用 `curl` 实测一次 |
| 长列表 2000 条时的滚动帧率 | W-u 要不要做 | 无头浏览器 + Performance 面板记录滚动 |
| 真实用户的屏幕宽度分布 | 抽屉默认收起的阈值 | 无数据，按 1280px 设计 |
