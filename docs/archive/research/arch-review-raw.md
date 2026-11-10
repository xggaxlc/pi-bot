> **归档说明**：2026-11-07 架构师产出的「第二轮架构评审」原文，2026-11-07 原样入库到 `docs/research/`，
> 供 `docs/archive/decisions-history.md` D40 与 `docs/archive/architecture-roadmap.md` 引用；**正文未做任何修改**。

这个项目架构上最大的三个问题是：执行和对话绑在同一个 DM 上，但所有权树和执行树不是同一棵；看板和 harness 双写且不对账，`platform.ts` 因此膨胀成唯一编排点；「一段工作」没有聚合根，话题（D25）被拿去充当工作边界。最该做的三件事：先立 Work 聚合并把派活策略从 DM 文档上拿开；把 `platform.ts` 拆成组合根；再按 D4 / PRD §14.4 把执行挪进 task 拥有的后台会话，DM 只留确认和结果。

## 一、架构现状

```
浏览器 (web/)
  SSE / REST
    └─ server.ts          路由，几乎不持有规则
         └─ Platform       组合根 + 用例全集（1480 行）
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

三条数据流：

| 流 | 路径 | 落在哪 |
|---|---|---|
| 用户消息 | `POST /messages` → `sendUserMessage` → DM `submit(input)` | 目标 Bot 的唯一 DM。忙则进 `pi.inbox` |
| 派活 | `POST /tasks` → 写看板 `running` → `app.assignment`（挂在**发起方**会话，`background: true`）→ 向**目标 DM** `submit(input, requestId=assign:…)` | 执行是目标 DM 上的普通 generation，不归 assignment 所有 |
| 回执 | assignment `report` → 向发起方 DM `submit(input, requestId=report:…)` | 回执是一条用户输入，会再开一轮 |
| 推送 | `subscribe` 看 conversation watch → SSE `snapshot` + 增量 | 主窗口用 `context()`，历史用 `entries()` |
| 记忆 | 写盘有字符上限；提示词读 `app.memory` 快照；`memory_search` 查 chunks | 快照与检索是两条路 |

边界现在是这样划的：

- **领域**：`domain/` 里的 bot、设置、技能、安全规则。不知道 conversation。
- **运行时编排**：谁的 DM、何时 submit、看板何时改状态。几乎全在 `Platform`。
- **底座语义**：一个会话同时只有一个非后台 run；`context()` 是 head 之后的模型可见段；`entries()` 是全量历史；`reset` 忙时只入队，下一边界才切开；`abort` 撤的是该会话普通所有权范围内的排队 input，不跨 `background`。`ownership: task` 的会话会跟着那个任务走，我们还没用它来跑工作。

职责错位：`threads.ts`、`assignment.ts`、`approvals.ts`、`live-view.ts` 已经拆出去了，但用例仍从 `Platform` 一个类上长出来（`assignTask` 955 行起，`transcript` / `topics` 572–820，`subscribe` 833）。`server.ts` 只是把它再暴露一遍。新增一种交互，只能继续往这个类里加。

状态三处：

- `runtime.db` 是执行真源（任务相位、submission、entry）。
- `bot.db.tasks` 是产品投影，却在 `createTask` 返回前就写成 `running`（`platform.ts:1046`），`open` 抛错没有人把它收回。
- `memory.db` 的 chunks 是 entry 的派生索引，设计上可删可重建；没有保留上限，所以它会从「缓存」变成第二份历史。

D25 的话题**不是**用 UI 临时方案代替架构：分段不落库，`pi.reset` 就是边界，`/topics` 只是降序扫描后的视图（`platform.ts:723`）。这是对的。错的是后来用「当前话题」去回答「这段工作从哪到哪」。reset 切的是模型上下文，不是任务。任务区间在 `transcriptForTask`（589 行）里用另一套规则现算。

## 二、结构性判断

### 对的、别动

1. **一个用户可见会话，历史靠 `entries()` 而不是多会话。** 底座 `context()` 只给 head 之后，`entries()` 给全量。D1 用对了这个差别。再做一个会话列表，会和「点开 Bot 就是他的现场」对着干。改动面是整个侧边栏和 `ThreadService`。不做的代价：没有，这不是缺口。
2. **Bot 间消息是 entry，不是文本。** `submit({ content, entry })` 本来就是「模型看 content、界面看 data」。D2 让渲染和正则脱钩。别退回从正文猜发送方。
3. **记忆是有上限的冻结快照，另加检索。** `MEMORY_LIMITS` user 1500 / bot 2500（`memory/store.ts:63-68`），写超了直接失败，逼模型自己合并。注入默认读 `app.memory` 而不是每回合读盘（`plugins/memory.ts:197-214`）。这和 Hermes 的做法同构，而且已经按我们的两级作用域（D23）落地。不要再引入第三级记忆。
4. **设置是一张 spec 表，压缩阈值按模型。** D7 / D14 让「加一个设置」和「换模型」都不用改 Bot 文档结构。`configure` 没有幂等键，所以 D19 用「先比再写」是对底座的正确适配，不要包一层假的幂等键。

### 错的、要改

1. **所有权树和执行树不是同一棵。** assignment 的主人是发起方会话，并且 `background: true`（`platform.ts:1040-1044`），因此目标 DM 的 `abort` 碰不到它。真正的 generation 属于目标 DM。取消、打断、删 Bot 之后还在烧 token，都是这个错位的结果，不是三个独立 bug。改动面：`assignment.ts` 的 submit/abort，`platform.ts` 的 `cancelTask` / `sendUserMessage(interrupt)`。不做的代价：共享 DM 上任何会话级操作都会误伤或漏掉别人的工作。
2. **看板是第二份状态机，而且写得太早。** 产品状态应该是 harness 任务的投影。现在 `Platform` 和 assignment 的三个 phase 各自 `upsertTask`。启动时不对账。改动面：`db.ts` 的 tasks 表语义、`Platform.start`、assignment 的失败路径。不做的代价：`countRunning`（`db.ts:176`）会把幽灵行算进并发上限，Bot 会被自己的脏数据封死。
3. **深度写在 DM 文档上。** `AppThread.depth` 只在创建 DM 时写 0（`threads.ts:155-162`）。派活用 `(thread.depth ?? 0) + 1`（`platform.ts:984`）。DM 是共享现场，不是一条委托链。护栏状态放错了聚合。改动面：只改派活时读的那个数，把 depth 放到看板行上（列已经有，163 行全是 1）。不做的代价：D22 承诺的 `maxDepth` 永远不生效。
4. **`Platform` 是唯一用例对象。** 领域规则（能不能派、深度、并发）和 harness I/O、读模型（topics、history）搅在一起。改动面：抽出 `WorkService` 和只读的 `ThreadQuery`，`Platform` 只做 `start` 和装配。行为不变。不做的代价：下一次能力（worker 会话、对账、审计）还会堆进同一个类。
5. **回执用 `input`，把「送达」和「再跑一轮」绑死。** `assignment.ts:212` 的 report 是 `type:'input'`。取消备注已经是 `type:'write'`（256 行），底座区分这两件事。改动面：report 的 submission 类型，加上「父会话是否要接话」的显式选择。不做的代价：每个完成的任务都强制占用发起方 DM 一轮，发起方自己的用户对话被回执插队。这和 PRD §7 的字面冲突，见第五节。

### 缺的、要补

1. **Work 聚合根。** 今天一条工作是四段隐式协议：看板 id、`app.assignment`、`assign:<id>`、`report:<id>`。没有一个类型说清：谁在执行、提交是否还在队列、worker 会话是哪一个、深度是多少。M3 要存的「工作子会话 id」（PRD §14.4）没有地方可放，除非继续给看板加列。先有这个对象，再挪执行位置。
2. **执行与前台分离。** D4 和 §14.4 已规定形态：父 DM 上一个短 ack，`background` 的 worker 会话干活，reporter 把结果投回。代码停在阶段 ①。不做的代价：一个 Bot 的用户对话、审批等待（默认 600 秒）、别人的任务，共用一个 run。
3. **启动对账，而不是再写一种迁移。** 一次性的 `migrations.ts` 适合删 team。执行状态和看板不一致是每重启都会发生的，应该是 `start` 里的对账，不是 SQL 迁移。
4. **审计里区分「谁发起」。** 现在 audit 只有 bot / conversation / tool（`db.ts` 的 audit 插入）。分不清这条 bash 是用户打的、任务打的，还是回执触发的下一轮打的。OpenBot 把 `actor` 和 `initiator` 拆开，就是为了这个。

## 三、竞品对照

材料：OpenManus `README.md`、`app/flow/planning.py`、`app/agent/base.py`；Hermes README 与 [Persistent Memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory)；OpenBot `README.md`、`docs/architecture.md`。没有把仓库留在本地。

### OpenManus

他们的 `PlanningFlow` 自己持有计划（`PlanningTool.plans`），按步选 executor，步的结果是字符串交回 flow，而不是往某个聊天里塞一条 user 消息（`planning.py` 的 `execute` / `get_executor`）。agent 的 `step()` 不管计划。浏览器走独立的 Browser Use MCP（`uvx`），和进程内循环分开。README 写明 `run_flow.py` 是 unstable。

可借鉴：

1. **计划是数据，执行循环不拥有计划。** 我们的差距：任务正文在 DM 的 entry 里，状态在 `bot.db`，相位在 harness 任务，三处都算「计划」。方案：Work 上只留 `spec`、`status`、`workerConversationId`、`depth`；DM 里的 `app.bot-message` 只是投影。先改 `assignTask` 的写入顺序（先建 Work，再 submit），不要先改 UI。成本：1–2 天。
2. **步的结果回到编排者，不自动打开下一轮模型。** 差距：`assignment.ts:200-214` 用 `input` 唤醒发起方。方案：report 改为 `type:'write'` 的 `app.bot-message`；仅当父会话 idle 且该 Work 标记了 `narrate: true` 时，再补一条短 `input`。默认 `narrate: false`。成本：小时级，但要改 PRD §7 那一句（第五节）。
3. **工具进程和对话循环可分开。** 差距：bash 就在这个 Node 进程、这个 DM 的 run 里（`plugins/shell.ts`）。方案：P1 不引入他们的 MCP 宿主；只把「跑命令的会话」换成 worker conversation，工具仍用现有 extension。换进程是 P2。成本：P1 数天，P2 另计。

别抄：按 agent 名字选 executor（`get_executor` 用 `step_type` 当 agent key，DataAnalysis 这种固定角色）。我们是平级 Bot（D22），角色在 SOUL 里。把 executor 做成枚举，会把团队结构写回代码。

### Hermes

记忆是两份有上限的文件（MEMORY 2200、USER 1375），会话开始时冻进提示词；写超了报错，让模型自己腾地方。他们写明：冻结是为了前缀缓存；会话不结束，学习循环就不转。跨会话靠 session search，不把旧转录塞进提示词。子代理和终端后端（local / Docker / SSH / Modal / Daytona）是另一条线，用来并行和隔离，不用来代替这套记忆。

可借鉴：

1. **会话边界是记忆生效点，不是每条消息。** 差距：注释写「整个会话冻结」（`plugins/memory.ts:197-199`），`sendUserMessage` 却每条用户消息都 `refreshMemory`（`platform.ts:409`）。前缀缓存和「刚写的记忆下一句就能看见」被混成一件事。方案：定一条规则——用户消息不重冻；`reset`、compaction、`PUT /memory` 才重冻。本回合刚写的记忆仍由工具返回值告诉模型（他们也是这样）。成本：小时。和 D19「设置在 run 前重配」不冲突，那条管的是 agent doc，不是记忆快照。
2. **旧会话用搜索，不进提示词。** 差距：chunks 无上限，`forgetConversation` 没有调用方（`memory/db.ts:363`）。方案：索引只保留每个 DM 最近 N 条 entry（按 id，不按 `ts`，因为老 entry 的 `ts` 是 0）。提示词继续只放快照。成本：1 天。
3. **子代理有独立预算。** 差距：worker 还没有，所以也没有单独的 `maxTurns` / 墙钟。方案：P1 的 worker 会话创建时写入自己的 `maxTurns` 和 deadline，不继承「把父 DM 的 200 轮全部占满」。数字仍用 D5 的全局默认，但记在 Work 上，便于以后按任务收紧。成本：随 P1。

别抄：一个 Hermes home 只能有一个写记忆的进程，第二个人要另开 profile。我们的 user 记忆是所有 Bot 共享的（D23）。若照搬「一个进程一份记忆」，Bot 之间的 USER.md 会裂开。共享写必须留在现在的单写路径上。

### OpenBot

一回合从 app 到 server，再到 AG-UI Bot。工具调用回到 gateway：解析目标、对策略做决定、写审计、然后才进那台 Bot 自己的 computer。隔离 Bot 是单独容器（自己的 Chromium、登录态、目录）；数据库和 computer 不在同一个 Docker 网络。审计同时记 `actor` 和 `initiator`（人 / 例行 / 交接）。策略默认可以很松，但引擎本身失败即关闭。

可借鉴：

1. **决定在工具外面，执行在决定之后。** 我们已有 `beforeTool`（`plugins/security.ts`），这个方向是对的。差距：决定函数不知道这一轮是用户、任务还是回执。方案：`evaluateCall` 增加 `initiator: 'user' | 'work' | 'report'`，从「当前 submission 的 entry.kind / requestId 前缀」推导，写入 audit 一列。不改允许/询问/拒绝的默认值。成本：1 天。
2. **执行环境的身份是发出来的，不是进程共享的。** 差距：所有 Bot 共用一个 Node 进程和宿主机用户，只有 `cwd` 不同（`store.ts:412-416`）。方案：P2 才做。P2 的最小步不是上 Docker，而是 worker 的 `cwd` 锁定在该 Bot 的 home，且 shell 的环境变量白名单化（他们对齐的是 PATH 和代理，不继承整个 `process.env`）。成本：2–3 天，不含容器。
3. **computer 的生命周期是 ensure / stop / reset，不是聊天会话的生命周期。** 方案：若 P2 做隔离，句柄挂在 Work 上（`workerEnvId`），随 Work 终态 stop，不随 DM `reset` 销毁。否则用户一点「新话题」就会拆掉还在跑的环境。成本：随 P2。

别抄：每个 Bot 一个浏览器容器加一套 AG-UI 运行时。我们是单机、少 Bot、要看同一个对话现场。现在上这套，会把 D1 的「一个 Bot 一个现场」拆成「一个 Bot 一台看不见的电脑 + 一个聊天」，运维和故障面都超过产品收益。gateway 的决定/审计形状可以抄，容器拓扑不要抄。

## 四、演进路线

### P0 — 把边界画对，不改变用户可见的执行位置

目标：DM 仍是执行现场（D3 阶段 ① 不变），但工作的状态、深度、取消，只认 Work。

包含：

1. Work 聚合：看板行是投影。字段就用现表，补上语义：`depth` 来自父 Work（没有父则 0）+1；`runtimeTaskId` 在 `createTask` 成功时写入；`conversationId` 仍是执行 DM。
2. 启动对账：harness 里 `app.assignment` 已终态或缺失，而看板还是 `queued|running` → 收成 `failed`，原因写明。
3. 取消：abort assignment；若 `assign:<id>` 仍是 `queued`，再 `abortSubmission`。不 `conversation.abort`。
4. 用户打断：DM `abort` 前，若 inbox 里有带 `taskId` 的 `app.bot-message`，重放必须带原 `requestId`。产品文案另说，不在这阶段改交互。
5. 拆 `Platform`：`WorkService`（assign / message / cancel / 对账）、`ThreadQuery`（transcript / topics / history）。`server.ts` 的路由签名不变。

依赖：1 在 2、3、4 之前。5 可以和 1 同时做，不要和 3 并行改同一函数。

改动面：`platform.ts`、`assignment.ts`、`db.ts`、`threads.ts` 不改 DM 模型。

成本：2–4 天。

验收：A→B→C 的看板 depth 为 1、2、3，第 4 跳被拒绝；取消一条仍在 inbox 的派发后，`submissions` 里该 `requestId` 不再是 `queued`；杀掉进程再启动，不存在「harness 已终态、看板仍 running」；现有 `test/*.test.ts` 仍过。

不做：不把执行挪走，不上容器，不改话题存储，不加会话切换。

### P1 — 执行离开前台（把 D4 的阶段 ② 做成结构）

目标：父 DM 在数秒内回到 idle；干活在 task 拥有的会话里。

包含：PRD §14.4 的三角色。worker 用 `createConversation({ ownership: { kind: 'task', taskId: assignmentId } })`，`background: true` 放在**会话的主人任务**上，而不是只放在 assignment 自己身上却让 generation 留在 DM。`message_task` 的 steer 打到 `workerConversationId`。结果默认 `write`；`narrate` 可选。侧边栏不列出 worker。任务详情读 worker 的 `entries()`，不再扫整个 DM。

依赖：P0 的 Work 字段必须先在，否则 `workerConversationId` 没处写。话题视图（D25）不改。

改动面：`assignment.ts` 的 open/run/report，`messageTask`，任务详情 API。主聊天渲染只多一个「查看执行过程」入口（D17 已有这个跳转，改成打开 worker 而不是对方整个 DM）。

成本：1–2 周。

验收：同一 Bot 上 3 个长任务，父 DM 出现 ack 的时间中位数 < 10 秒（PRD M3，N=3）；三个 worker 并行；父 DM 的 `context()` 里没有这些任务的工具输出；`report:<id>` 重放不产生第二条回执。

不做：不做模型自行决定要不要派子代理（D4 的阶段 ③）。启发式和关键词表容易误派，等 ② 的视图稳定后再说。不做「从旧话题继续聊」（D25 已否）。

### P2 — 隔离和成本，仍然一个现场

目标：一个 Bot 的 shell 碰不到另一个 Bot 的凭据和目录；能回答「这轮谁发起的、花了多少」。

包含：audit 的 `initiator`；shell 环境白名单；worker `cwd` 锁定；`pi.usage` 按 Work 汇总到看板已有的 `turns` / `cost` 列。容器或 gVisor 只在白名单仍不够时再开，不作为本阶段门槛。

依赖：P1，否则隔离的是整段 DM，用户自己的命令和任务命令分不开。

成本：1 周（不含容器）；容器另立项目。

验收：任务进程的环境里没有模型 API key；audit 能滤出 `initiator=work`；一个 Work 完成后看板 `cost` 非空。

不做：不把每个 Bot 做成 OpenBot 那种独立浏览器电脑。不引入 team / lead。不把技能做成数据库（D34：技能是目录）。

## 五、和现有决策的关系

| 方案 | 决策 | 关系 |
|---|---|---|
| 用户仍只有一个 DM；worker 不可切换 | D1 | **补充**。D1 否的是用户侧多会话，不是底座里不许有 task 拥有的子会话。PRD 非目标已写「不把 task 会话暴露成窗口」。 |
| 阶段 ① 先留在 DM，P1 再挪走 | D3、D4 | **执行 D4，不推翻 D3**。D3 是当前阶段的产品形状：用户仍在这个 Bot 的对话里看到接单和结果。推翻 D3 才会变成「点开 Bot 又是空的」。 |
| 回执默认 `write`，叙述可选 | PRD §7「reply 是 input，会唤醒 A」 | **局部修订，要新记一条决策**。证据：底座把 write 和 input 分开；现在每条回执都占发起方一轮，和「不阻塞」的目标 2 直接冲突。不改 D2 的 entry 形状。 |
| depth 放在 Work 上 | D22 的护栏 | **补充**。护栏还是「不能派给自己 + maxDepth」，只是深度不再读 DM 文档。 |
| 话题仍是 reset 的视图 | D25–D29 | **不推翻**。worker 转录是任务详情，不是新的话题种类。不要把 `/topics` 扩成工作列表。 |
| 记忆仍是 user/bot，有上限 | D23 | **不推翻**。P0 只修正「冻结」的刷新点。 |
| 不恢复 team、不固定 executor 角色 | D13、D21、D22 | **明确不抄 OpenManus 的 agent key**。 |
| 技能仍是两个目录 | D33、D34 | 这条路线不碰技能。 |
| D35 | — | 纯前端 Hint 结构，与这条无关。 |

没有一条方案要求推翻 D1、D2、D22、D25。唯一要改书面合同的，是 PRD §7 里「回执必定唤醒发起方」那一句。在那条新决策落地之前，P0 不要改 report 的 `type`。