# Pi-Bot 架构路线（第二轮评审，2026-11-07）

> **来源**：`docs/archive/research/arch-review-raw.md`（架构师第二轮评审原文）。原文入库保留作证据、不改正文，本文是提炼 + **落地状态标注**。
> **与第一轮的关系**：`docs/archive/architecture_review.md` 是第一轮重构方案（去掉项目概念 / Actor + 收件箱 / 插件系统 / 记忆分层），其中三项已落地；结构与演进路线以本文为准，冲突时以本文为准。
> **行号**：评审原文引用的行号已随实现漂移，下文一律取 **2026-11-07 现状**（commit `8dbbea0`）。

---

## 0. 一句话

**三个结构问题**：① 执行和对话绑在同一个 DM 上，但所有权树和执行树不是同一棵；② 看板和 harness 双写且不对账，`platform.ts` 因此膨胀成唯一编排点；③ 「一段工作」没有聚合根，话题（D25）被拿去充当工作边界。

**最该做的三件事**：先立 **Work 聚合**、把派活策略从 DM 文档上拿开；把 `platform.ts` 拆成组合根；再按 D4 / PRD §14.4 把执行挪进 task 拥有的后台会话，DM 只留确认和结果。

---

## 1. 架构现状

### 1.1 组件与层次

```
浏览器 (web/)
  SSE / REST
    └─ server.ts          路由，几乎不持有规则
         └─ Platform       组合根 + 用例全集（~1600 行）
              ├─ ThreadService     一个 Bot 一个 DM、agent doc、maxTurns
              ├─ assignment 任务   open → run → report（durable）
              ├─ approvals         beforeTool 同步问人
              ├─ live-view         context/entries → ThreadEntry、chunks 索引
              └─ domain/*          bot/设置/技能/安全策略（无 I/O 到 harness）
                   └─ Harness（pi-durable）
                        conversation / entry / submission / task / ownership
                        ├─ runtime.db   会话、entry、harness 任务、submission
                        ├─ bot.db       看板、审批、审计（我们的表）
                        └─ memory.db    MEMORY 镜像 + chunks FTS（可重建）
```

### 1.2 五条数据流

| 流 | 路径 | 落在哪 |
|---|---|---|
| 用户消息 | `POST /messages` → `sendUserMessage` → DM `submit(input)` | 目标 Bot 的唯一 DM。忙则进 `pi.inbox` |
| 派活 | `POST /tasks` → 写看板 `running` → `app.assignment`（挂在**发起方**会话，`background: true`）→ 向**目标 DM** `submit(input, requestId=assign:…)` | 执行是目标 DM 上的普通 generation，**不归 assignment 所有** |
| 回执 | assignment `report` → 向发起方 DM `submit(input, requestId=report:…)`（`assignment.ts:260`） | 回执是一条用户输入，**会再开一轮**（见 D41） |
| 推送 | `subscribe` 看 conversation watch → SSE `snapshot` + 增量 | 主窗口读 `entries()`（D39），历史读 `entries()` 分页 |
| 记忆 | 写盘有字符上限；提示词读 `app.memory` 快照；`memory_search` 查 chunks | 快照与检索是两条路 |

### 1.3 边界划分

- **领域**：`domain/` 里的 bot、设置、技能、安全规则。不知道 conversation。
- **运行时编排**：谁的 DM、何时 submit、看板何时改状态。几乎全在 `Platform`。
- **底座语义**：一个会话同时只有一个非后台 run；`context()` 是 head 之后的模型可见段；`entries()` 是全量历史；`reset` 忙时只入队，下一边界才切开；`abort` 撤的是该会话普通所有权范围内的排队 input，不跨 `background`。`ownership: task` 的会话会跟着那个任务走，**我们还没用它来跑工作**。

职责错位：`threads.ts`、`assignment.ts`、`approvals.ts`、`live-view.ts` 已经拆出去了，但用例仍从 `Platform` 一个类上长出来（`assignTask` ~1040 行起，`transcript` / `topics` 572–820，`subscribe` 833）。`server.ts` 只是把它再暴露一遍。新增一种交互，只能继续往这个类里加。

### 1.4 状态三处

- `runtime.db` 是执行真源（任务相位、submission、entry）。
- `bot.db.tasks` 是产品投影，却在 `createTask` 返回前就写成 `running`；`open` 抛错时把它收回的责任散在各处（D38 之后 open/run 都有 `failBoard`，但仍靠 phase 记得调用）。
- `memory.db` 的 chunks 是 entry 的派生索引，设计上可删可重建；没有保留上限，所以它会从「缓存」变成第二份历史。

### 1.5 话题 ≠ 工作边界

D25 的话题**不是** UI 临时方案：分段不落库，`pi.reset` 就是边界，`/topics` 只是降序扫描后的视图（`platform.ts` `topics()`）。这是对的。错的是后来用「当前话题」去回答「这段工作从哪到哪」——reset 切的是模型上下文，不是任务；任务区间在 `transcriptForTask` 里用另一套规则现算。

> 2026-11-07 更新：压缩已明确**不切话题**（D39），只有 reset 切；但「工作边界 ≠ 话题边界」这条仍然成立。

---

## 2. 结构性判断

### 2.1 对的、别动

| # | 现状 | 别动它的理由 | 改它的代价 |
|---|---|---|---|
| 1 | **一个用户可见会话**，历史靠 `entries()` 而不是多会话（D1） | 底座 `context()` 只给 head 之后，`entries()` 给全量，D1 用对了这个差别；再做一个会话列表会和「点开 Bot 就是他的现场」对着干 | 整个侧边栏 + `ThreadService` 重写；收益是负的（这不是缺口） |
| 2 | **Bot 间消息是 entry，不是文本**（D2） | `submit({ content, entry })` 本来就是「模型看 content、界面看 data」，让渲染和正则脱钩 | 退回从正文猜发送方，前端所有结构化渲染 + 历史数据都要修 |
| 3 | **记忆是有上限的冻结快照 + 检索**（D23） | `MEMORY_LIMITS` user 1500 / bot 2500（`memory/store.ts:63-68`），写超直接失败，逼模型自己合并；注入读 `app.memory` 而不是每回合读盘（`plugins/memory.ts:203`） | 引入第三级作用域、或每回合读盘：前缀缓存全丢、写入路径再次分裂 |
| 4 | **设置是一张 spec 表，压缩阈值按模型**（D7 / D14 / D19） | 「加一个设置」和「换模型」都不用改 Bot 文档结构；`configure` 没有幂等键，所以 D19 的「先比再写」是对底座的正确适配 | 包一层假幂等键 = 掩盖底座语义；重排设置分层会和 D22/D23 打架 |

### 2.2 错的、要改

| # | 问题 | 证据 | 改动面 | 不做的代价 | 状态（2026-11-07） |
|---|---|---|---|---|---|
| 1 | **所有权树和执行树不是同一棵**：assignment 的主人是发起方会话且 `background: true`（`platform.ts:1192`），目标 DM 的 `abort` 碰不到它，真正的 generation 属于目标 DM | 取消 / 打断 / 删 Bot 之后还在烧 token，是同一个错位 | `assignment.ts` 的 submit/abort、`platform.ts` 的 `cancelTask` / `sendUserMessage(interrupt)` | 共享 DM 上任何会话级操作都会误伤或漏掉别人的工作 | **部分修**：`afffef0` 让 cancel 先撤排队派发；根因（执行不归工作所有）留到 P1 |
| 2 | **看板是第二份状态机，而且写得太早**：`Platform` 与 assignment 的三个 phase 各自 `upsertTask`，启动不对账 | `countRunning`（`db.ts:166`）会把幽灵行算进并发上限 | `db.ts` 的 tasks 表语义、`Platform.start`、assignment 失败路径 | Bot 被自己的脏数据封死（曾实测「墓碑 running 行占满并发」） | **已修**：`72dbf95` 启动对账 + 阶段异常回写（D38）；「投影而非状态机」的语义已由 D48 落地（行写入只剩 `work.ts` 一个出口） |
| 3 | **深度写在 DM 文档上**：`AppThread.depth` 只在创建 DM 时写 0，派活读它 +1 → 恒为 1 | `threads.ts:155-162`（写）、`platform.ts:983`（旧读法） | 只改派活时读的那个数，把 depth 放到看板行 | `runtime.maxDepth` 永远不生效（生产 163 条全 depth 1） | **已修**：`143cc1b` + `d78b412`（D36：沿任务链算 + 终态过滤 + `finally` 清理） |
| 4 | **`Platform` 是唯一用例对象**：领域规则（能不能派、深度、并发）和 harness I/O、读模型（topics、history）搅在一起 | `assignTask` / `transcript` / `topics` / `subscribe` 同在一个类 | 抽 `WorkService`（assign/message/cancel/对账）与只读的 `ThreadQuery`（transcript/topics/history），`Platform` 只做 `start` + 装配 | 下一次能力（worker 会话、对账、审计）还会堆进同一个类 | **部分已解**（D127）：只读一半（`transcript` / `transcriptWindow` / `historyPage` / `topics`）已拆到 `src/runtime/thread-query.ts`；`transcriptForTask` 仍陪 P1（它的数据源会被 P1 换掉，先搬等于搬两次） |
| 5 | **回执用 `input`，把「送达」和「再跑一轮」绑死** | `assignment.ts:260` 的 report 是 `type:'input'`（忙时 `followUp` 排队，**不插队**） | —— | P1 之前接受发起方多一轮（**≈3.5k–4k input tokens/次**，86% 是工具 schema，与回执正文无关）；这是目前唯一的唤醒机制 | **已撤回**（D41）：改 `write` 会断流，见 §3.1-2 |

### 2.3 缺的、要补

| # | 缺口 | 证据 / 现状 | 不做的代价 | 状态 |
|---|---|---|---|---|
| 1 | **Work 聚合根** | 一条工作今天由四段隐式协议组成：看板 id、`app.assignment`、`assign:<id>`、`report:<id>`；没有一个类型说清「谁在执行 / 提交是否还在队列 / worker 会话是哪个 / 深度多少」 | M3 要存的「工作子会话 id」（PRD §14.4）没有地方可放，只能继续给看板加列 | **已做**（D48 三步：抽 `WorkService` → 行写入收敛成转移方法 → requestId 纯函数化） |
| 2 | **执行与前台分离** | D4 / PRD §14.4 已规定形态（父 DM 短 ack + `background` worker 会话 + reporter），代码停在阶段 ① | 一个 Bot 的用户对话、审批等待（默认 600 秒）、别人的任务共用一个 run | **未做**（P1） |
| 3 | **启动对账，而不是再写一种迁移** | 一次性 `migrations.ts` 适合删 team；「执行状态 ≠ 看板」每重启都会发生 | 幽灵行长期占并发 | **已做**（`72dbf95`，D38） |
| 4 | **审计里区分「谁发起」** | audit 只有 bot / conversation / tool；分不清这条 bash 是用户、任务，还是回执下一轮打的 | 出事时无法归因到「谁让它跑的」 | **未做**（P2） |

---

## 3. 竞品对照

材料：OpenManus（`README.md`、`app/flow/planning.py`、`app/agent/base.py`）；Hermes（README + Persistent Memory 文档）；OpenBot（`README.md`、`docs/architecture.md`）。**没有把仓库留在本地。**

### 3.1 OpenManus

**他们的做法**：`PlanningFlow` 自己持有计划（`PlanningTool.plans`），按步选 executor，步的结果是字符串交回 flow，而不是往某个聊天里塞一条 user 消息（`planning.py` 的 `execute` / `get_executor`）；agent 的 `step()` 不管计划；浏览器走独立 Browser Use MCP（`uvx`）；README 标明 `run_flow.py` 是 unstable。

**可借鉴**
1. **计划是数据，执行循环不拥有计划。** 我们的差距：任务正文在 DM 的 entry、状态在 `bot.db`、相位在 harness 任务，三处都算「计划」。方案：Work 上只留 `spec` / `status` / `workerConversationId` / `depth`，DM 里的 `app.bot-message` 只是投影；先改 `assignTask` 的写入顺序（先建 Work，再 submit），不要先改 UI。成本 1–2 天。
2. **步的结果回到编排者。** 曾提议改成 `write` + `narrate`（D41），**已撤回**：`write` 不唤醒，编排者会断流。现在的结论是**父 DM 的完成通知保持 `input`**（忙时 `followUp` 排队，不插队），P1 只保证 **worker 的过程不进父上下文**（父 DM 只留 ack 与结果）。真正省钱的是**合并回执**（N 轮 → 1 轮，见 TODO）。
3. **工具进程和对话循环可分开。** 差距：bash 就在这个 Node 进程、这个 DM 的 run 里（`plugins/shell.ts`）。P1 不引入 MCP 宿主，只把「跑命令的会话」换成 worker conversation，工具仍用现有 extension；换进程是 P2。

**别抄**：按 agent 名字选 executor（`get_executor` 用 `step_type` 当 agent key，DataAnalysis 这种固定角色）。我们是平级 Bot（D22），角色在 SOUL 里；把 executor 做成枚举，会把团队结构写回代码。

**对我们意味着什么**：P0-1 的字段清单、D41 的默认值取向，都从这一家来；「工具换进程」明确推到 P2，别现在做。

### 3.2 Hermes

**他们的做法**：记忆是两份有上限的文件（MEMORY 2200 / USER 1375），会话开始时冻进提示词；写超报错让模型自己腾地方；冻结是为了前缀缓存，会话不结束学习循环就不转；跨会话靠 session search，不把旧转录塞进提示词；子代理与终端后端（local / Docker / SSH / Modal / Daytona）是另一条线。

**可借鉴**
1. **会话边界是记忆生效点，不是每条消息。** 差距：注释写「整个会话冻结」（`plugins/memory.ts:203`），`sendUserMessage` 却每条用户消息都 `refreshMemory`（`platform.ts:410`）。方案：用户消息不重冻；`reset` / compaction / `PUT /memory` 才重冻；本回合刚写的记忆由工具返回值告诉模型。成本小时级。与 D19 不冲突（D19 管 agent doc，不是记忆快照）。
2. **旧会话用搜索，不进提示词。** 差距：chunks 无上限，`forgetConversation`（`memory/db.ts:363`）没有调用方。方案：索引只保留每个 DM 最近 N 条 entry（按 id 不按 `ts`，老 entry 的 `ts` 是 0）。成本 1 天。
3. **子代理有独立预算。** worker 还没有，也就没有自己的 `maxTurns` / 墙钟；P1 的 worker 会话创建时写入自己的预算，数字仍用 D5 的默认，但**记在 Work 上**便于按任务收紧。

**别抄**：一个 Hermes home 只能有一个写记忆的进程。我们的 user 记忆是所有 Bot 共享的（D23），照搬会让各 Bot 的 USER.md 裂开；共享写必须留在现在的单写路径上。

**对我们意味着什么**：P0 有一件「小时级」的顺手修正（记忆刷新点），P2 的 chunks 保留上限有现成参照。

### 3.3 OpenBot

**他们的做法**：一回合从 app 到 server 再到 AG-UI Bot；工具调用回到 gateway：解析目标、对策略做决定、写审计、然后才进那台 Bot 自己的 computer；隔离 Bot 是独立容器（自己的 Chromium、登录态、目录），数据库和 computer 不在同一 Docker 网络；审计同时记 `actor` 和 `initiator`；策略默认可松，但引擎本身失败即关闭。

**可借鉴**
1. **决定在工具外面，执行在决定之后。** 我们已有 `beforeTool`（`plugins/security.ts`），方向对；差距是决定函数不知道这一轮是用户、任务还是回执。方案：`evaluateCall` 增加 `initiator: 'user' | 'work' | 'report'`，从「当前 submission 的 entry.kind / requestId 前缀」推导，写入 audit 一列；不改允许/询问/拒绝的默认值。成本 1 天（P2）。
2. **执行环境的身份是发出来的，不是进程共享的。** 差距：所有 Bot 共用一个 Node 进程和宿主机用户，只有 `cwd` 不同（`store.ts:412-416`）。P2 最小步不是上 Docker，而是 worker `cwd` 锁定在该 Bot 的 home、shell 环境变量白名单化（对齐 PATH 和代理，不继承整个 `process.env`）。成本 2–3 天，不含容器。
3. **computer 的生命周期是 ensure / stop / reset，不是聊天会话的生命周期。** 若 P2 做隔离，句柄挂在 Work 上（`workerEnvId`），随 Work 终态 stop，不随 DM `reset` 销毁——否则用户一点「新话题」就拆掉还在跑的环境。

**别抄**：每个 Bot 一个浏览器容器 + 一套 AG-UI 运行时。我们是单机、少 Bot、要看同一个对话现场；现在上这套会把「一个 Bot 一个现场」拆成「一台看不见的电脑 + 一个聊天」，运维和故障面超过收益。**gateway 的决定/审计形状可以抄，容器拓扑不要抄。**

**对我们意味着什么**：P2 的 audit `initiator` 与环境白名单是「低成本、高归因价值」的部分；容器留到白名单证明不够时再谈。

---

## 4. 演进路线

### P0 — 把边界画对，不改变用户可见的执行位置

- **目标**：DM 仍是执行现场（D3 阶段 ① 不变），但工作的状态、深度、取消**只认 Work**。
- **包含项**：
  1. **Work 聚合**：看板行是投影。字段先用现表补语义：`depth` = 父 Work（没有父则 0）+1；`runtimeTaskId` 在 `createTask` 成功时写入；`conversationId` 仍是执行 DM。
  2. **启动对账**：harness 里 `app.assignment` 已终态或缺失、而看板仍是 `queued|running` → 收成 `failed` 并写明原因。
  3. **取消**：abort assignment；若 `assign:<id>` 仍是 `queued`，再 `abortSubmission`；**不** `conversation.abort`。
  4. **用户打断**：abort 会撤掉排队输入；`requestId` 以 `assign:` 开头的是派发（关行、不重放），其余（任务回执 / `message_task` / `send_message` / 用户文本）照旧重新入队。原 `requestId` 重放不可行（底座按 requestId 去重会返回死记录），见 D42。
  5. **拆 `Platform`**：`WorkService`（assign / message / cancel / 对账）+ `ThreadQuery`（transcript / topics / history）；`server.ts` 路由签名不变。
- **依赖**：1 在 2/3/4 之前；5 可与 1 同时做，但**不要和 3 并行改同一函数**。
- **改动面**：`platform.ts`、`assignment.ts`、`db.ts`；`threads.ts` 不改 DM 模型。
- **成本**：2–4 天。
- **验收**：A→B→C 的看板 depth 为 1、2、3，第 4 跳被拒；取消一条仍在 inbox 的派发后 `submissions` 里该 `requestId` 不再是 `queued`；杀掉进程再启动不存在「harness 已终态、看板仍 running」；现有 `test/*.test.ts` 仍过。
- **明确不做**：不把执行挪走、不上容器、不改话题存储、不加会话切换。
- **当前进度（2026-11-10）**：**2 / 3 / 4 已有实现**（见 §6；④ 是 B 形态 —— 关行 + 通知，不是原 `requestId` 重放，理由见 D42）；**1（Work 聚合）已做（D48 三步）**；**5（拆 Platform）只读一半已拆**（`WorkService` 已抽走；`ThreadQuery` 的 `transcript` / `transcriptWindow` / `historyPage` / `topics` 已搬到 `thread-query.ts`，D127；`transcriptForTask` 仍等 P1 定了「任务详情读哪里」再动，否则搬两次）。

### P1 — 执行离开前台（把 D4 的阶段 ② 做成结构）

- **目标**：父 DM 在数秒内回到 idle；干活在 task 拥有的会话里。
- **包含项**：PRD §14.4 的三角色。worker 用 `createConversation({ ownership: { kind: 'task', taskId: assignmentId } })`，`background: true` 放在**会话的主人任务**上，而不是只放在 assignment 自己身上却让 generation 留在 DM；`message_task` 的 steer 打到 `workerConversationId`；**父 DM 的完成通知保持 `input`**（D41 已撤回，`write` 会断流），P1 只保证 worker 的过程不进父上下文；侧边栏不列出 worker；任务详情读 worker 的 `entries()`，不再扫整个 DM。
- **依赖**：P0 的 Work 字段必须先在（否则 `workerConversationId` 没处写）；话题视图（D25）不改。
- **改动面**：`assignment.ts` 的 open/run/report、`messageTask`、任务详情 API；主聊天只多一个「查看执行过程」入口（D17 已有跳转，改成打开 worker 而不是对方整个 DM）。
- **成本**：1–2 周。
- **验收**：同一 Bot 上 3 个长任务，父 DM 出现 ack 的时间**中位数 < 10 秒**（PRD M3，N=3）；三个 worker 并行；父 DM 的 `context()` 里没有这些任务的工具输出；`report:<id>` 重放不产生第二条回执。
- **明确不做**：不做「模型自行决定要不要派子代理」（D4 阶段 ③）；不做「从旧话题继续聊」（D25 已否）。

### P2 — 隔离和成本，仍然一个现场

- **目标**：一个 Bot 的 shell 碰不到另一个 Bot 的凭据和目录；能回答「这轮谁发起的、花了多少」。
- **包含项**：audit 的 `initiator`；shell 环境白名单；worker `cwd` 锁定在该 Bot 的 home；`pi.usage` 按 Work 汇总到看板已有的 `turns` / `cost` 列。容器或 gVisor 只在白名单仍不够时再开，不作为本阶段门槛。
- **依赖**：P1（否则隔离的是整段 DM，用户自己的命令和任务命令分不开）。
- **成本**：1 周（不含容器）；容器另立项目。
- **验收**：任务进程的环境里没有模型 API key；audit 能滤出 `initiator=work`；一个 Work 完成后看板 `cost` 非空。
- **明确不做**：不把每个 Bot 做成 OpenBot 那种独立浏览器电脑；不引入 team / lead；不把技能做成数据库（D34：技能是目录）。
- **明确不做（保留策略）**：**不对 `runtime.db` 做保留策略**。它是底座独占的真源（会话/条目/任务/提交/文档），没有 GC 契约，删一条就是破坏会话语义；可裁的只有派生索引与历史（`memory.db` 的 `chunks`、`bot.db` 的 `audit` 与终态 `approvals`），见 **D43**。

---

## 5. 和现有决策的关系

| 方案 | 决策 | 关系 |
|---|---|---|
| 用户仍只有一个 DM；worker 不可切换 | D1 | **补充**。D1 否的是用户侧多会话，不是底座里不许有 task 拥有的子会话；PRD 非目标已写「不把 task 会话暴露成窗口」 |
| 阶段 ① 先留在 DM，P1 再挪走 | D3、D4 | **执行 D4，不推翻 D3**。D3 是当前阶段的产品形状：用户仍在这个 Bot 的对话里看到接单和结果 |
| 回执默认 `write`，叙述可选 | PRD §7「reply 是 input，会唤醒 A」 | **已撤回**（D41）：前提「回执插队」被实测推翻，且 `write` 不唤醒会让编排者断流。PRD §7 结论不变，只订正措辞 |
| depth 放在 Work 上 | D22 的护栏 | **补充**（已由 D36 落地）。护栏仍是「不能派给自己 + maxDepth」，只是深度不再读 DM 文档 |
| 话题仍是 reset 的视图 | D25–D29 | **不推翻**。worker 转录是任务详情，不是新的话题种类；不要把 `/topics` 扩成工作列表 |
| 记忆仍是 user/bot、有上限 | D23 | **不推翻**。P0 只修正「冻结」的刷新点 |
| 不恢复 team、不固定 executor 角色 | D13、D21、D22 | **明确不抄** OpenManus 的 agent key |
| 技能仍是两个目录 | D33、D34 | 这条路线不碰技能 |
| Radix `asChild` / `Hint` 外层 | D35 | 纯前端结构，与这条路线无关 |

---

## 6. 截至 2026-11-07 已落地

| 评审项 | 落地 commit / 决策 | 说明 |
|---|---|---|
| P0-2 启动对账 + 阶段异常回写 | `72dbf95`（D38） | `reconcileBoardTasks()` 幂等，`runtimeTaskId` 为空的行**跳过不判死**；open/run 抛错 → `failBoard` |
| P0-3 取消先撤排队派发 | `afffef0`（D38） | `cancelTask` 先 `abortSubmission('assign:<id>')` 再 `abortTask`；`progress` 文案归 `cancelTask` 所有，abort 阶段不再覆盖 |
| P0-1(depth) 深度沿任务链 | `143cc1b` + `d78b412`（D36） | 看板 `depth` 是唯一真源；登记表 → 最近非终态任务 → 1；终态登记不算、`finally` 清理 |
| 压缩不切话题 | D39（`627329f`） | `transcript()` 读 `entries()`，从最后一次 `pi.reset` 起；前端顶部提示「更早的消息未加载」 |
| `transcriptWindow` 反向扫描 | `8dbbea0`（D39 补充） | 最新一页往回翻，命中 reset 即停；5000 条话题 6.4ms → 1.2ms |

**P0 五项状态**：

- ① **Work 聚合** —— **已实现**（D48 三步：`WorkService` 抽出 → `assignment.ts` 的行写入收敛成 `markRunning` / `markSettled` / `markCancelled` / `markFailed` / `markInterrupted` → requestId 收进 `work-ids.ts`。`workerConversationId` 仍要等 P1 才能落进行里）
- ② **启动对账** —— **已实现**（`72dbf95`，D38）
- ③ **取消** —— **已实现**（`afffef0`：`abortSubmission('assign:<id>')` → `abortTask`，D38）
- ④ **用户打断** —— **已实现（B 形态）**：`sendUserMessage(interrupt)` / `abortThread` 在 abort 之后把被撤回的派发看板行关成 `failed`（`reason === 'aborted'` 才处理）、写 `app.note`、返回 `interruptedTasks`；派发项按 **`requestId` 前缀 `assign:`** 判定，其余排队输入（回执 / 指令 / `send_message` / 用户文本）重新入队（D42）。两条入口自 D118 起共用 `Platform.abortWithQueueRecovery` + `requeueWithdrawn`（原先停止按钮那条漏了重投，会吞掉排队消息），`interruptQueueItem` 也收敛到同一套。**原 `requestId` 重放做不到**（底座按 requestId 去重会直接返回死记录），换新 id 重投等于「后台跑完无人收货」，所以选「显式失败 + 让人重派」；Work 聚合（①）已落地（D48），「Work 级重派」仍未做
- ⑤ **拆 `Platform`** —— **只读一半已拆**（D127）：`WorkService` 已抽（D48 第 1 步），`ThreadQuery` 的 `transcript` / `transcriptWindow` / `historyPage` / `topics` 已搬到 `src/runtime/thread-query.ts`；`transcriptForTask` 会与 P1 的 `messageTask` 撞车，留在 `Platform`

即：**2/3/4 与 1（Work 聚合）已有实现；5（拆 Platform）只读一半已拆（D127）。**

### 评审里「小时级」的顺手项（尚未排期）

1. 记忆刷新点：用户消息不重冻，只在 `reset` / compaction / `PUT /memory` 重冻（§3.2-1）。
2. chunks 保留上限 + 接上 `forgetConversation`（§3.2-2）。
3. ~~report 改 `write` + `narrate`~~ —— **D41 已撤回**；替代项是**合并回执**（N→1，见 `docs/TODO.md`）。
