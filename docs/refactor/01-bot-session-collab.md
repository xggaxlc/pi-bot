# 01 · 核心一：Bot / 会话 / Bot 间通信派活 / 子 agent

> 范围：一个 Bot 的主聊天（DM）、它派出的工单（`assign_task`）、它自己的私有分身（`spawn_subagent`）、Bot 之间的传话（`send_message`），以及“停止”、进展、结果送达这几条横切链路。
> 代码基线：`origin/master` = `b59d744`（v0.2.0，D131 已合入）。行号均指该提交。
> 标注约定：**【事实】** 读代码/文档验证过；**【推断】** 由代码推出但未运行验证；**【待测】** 需要实测，给出测法。

## 0. 结论（先看这里）

1. **D131 的三层模型（传话 / 工单会话 / 私有分身）方向是对的，保留，不推倒。** 现在缺的不是新概念，而是三条“横切链路”没有收口：**停止**、**进展**、**结果送达**。这三条正好是用户说的“像 Grok Bot 那样顺”的核心。
2. **“停”现在停不干净。** DM 的停止按钮只调用 `conversation.abort(ctx)`（不带 `background: true`），而工单、分身、定时运行全部是 `background: true` 的后台任务，所以“停”之后后台活照跑【事实】。pi-durable 已经提供 `abort(context, { background: true })` 跨后台边界整树中止的原语【事实，d.ts】，应直接复用，补一个“全部停止”。
3. **子 agent 是一次性的，不能续用。** `app.subagent_run` 跑完一轮就终态（`subagent.ts:136-196`），没有 `message_subagent`。同一条工作流的第二步只能再开一个新分身、重写一遍 spec【事实】。pi-durable 的 `22-subagent-background` 示例正是“持久分身 + anchor + reporter”的标准形态，应照它改造。
4. **进展会“越级”直达用户。** `report_to_user` 在任何会话里调用都会直接写进 Bot 的 DM（`platform.ts:1730-1739`），包括分身会话【事实】。这违反“子 agent 看不到用户、只回报父 Bot”的目标，也没有任何限频，容易刷屏。
5. **工单 / 分身 / 定时运行三套状态机大同小异却各写一份**（`assignment.ts`、`subagent.ts`、`scheduler.ts` 的 open→run→(drain)→report），且看板行写在 `bot.db`、任务状态在 `runtime.db`，靠启动对账兜底一致性【事实】。可维护性上应收敛成一个“Work 账本 + 一个通用执行状态机”。
6. **`platform.ts`（2490 行）仍是唯一编排点**：会话、输入队列、停止、附件、审批、记忆检索、技能、定时任务委托都在里面【事实】。拆分按“六大核心”的边界做，而不是按文件大小做。

---

## 1. 现状

### 1.1 模块与职责（代码地图）

| 模块 | 行数 | 职责 | 关键位置 |
|---|---|---|---|
| `src/runtime/platform.ts` | 2490 | 组合根 + 会话输入/停止/队列 + 传话 + 附件 + 审批委托 + 记忆检索 + 技能 + 定时任务委托 | `start()` 376-552；`sendUserMessage` 877-930；`abortThread` 1056-1064；`sendBotMessage` 1677-1728；`reportToUser` 1730-1739 |
| `src/runtime/work.ts` | 909 | 看板行（`tasks`）与分身行（`subagent_runs`）的写入、派活、改口、取消、对账 | `assignTask` 123-250；`cancelTask` 385-447；`cancelOwnedWork` 457-482；`spawnSubagent` 590-679 |
| `src/runtime/assignment.ts` | 556 | `app.assignment` v2 状态机：open→run→drain→report | 75-387 |
| `src/runtime/subagent.ts` | 286 | `app.subagent_run` v1 状态机：open→run→report | 38-215 |
| `src/runtime/threads.ts` | 590 | 线程身份、agent 配置、系统提示事实段、DM 单例、记忆重冻 | `instructionsFor` 201-273；`applyThread` 276-314；`ensureDmThread` 364-372 |
| `src/runtime/thread-query.ts` | 394 | 只读视图（当前话题、历史分页、话题列表，D127） | — |
| `src/runtime/live-view.ts` | 902 | entry → UI 结构转换、live 状态、L2 检索索引写入 | `toThreadEntry` 514；`indexEntry` 707 |
| `src/plugins/bot-comm.ts` | 275 | 11 个协作工具：`assign_task` `message_task` `cancel_task` `spawn_subagent` `cancel_subagent` `list_tasks` `get_task` `send_message` `send_file` `report_to_user` `list_bots` | 22-260 |

### 1.2 三条主数据流

**A. 用户 → Bot（DM）**【事实】
`POST /api/threads/...` → `Platform.sendUserMessage`（877）→ `prepareUserInput` 给正文加前缀 `[来自系统真实用户本人]`（979-981）→ `conversation.submit({ type:'input', whenBusy: mode ?? 'followUp', entry:{kind:'app.chat'} })`（920-928）。“打断”模式先 `abortWithQueueRecovery`（1010-1027）再把被撤回的排队项重投（D118）。

**B. Bot A 派工单给 Bot B**【事实】
`assign_task` → `WorkService.assignTask`（work.ts:123）：
1. 校验目标、深度（`dispatchDepth` 92-103，扫描看板）、并发（`countRunning`）；
2. 先写 `bot.db.tasks` 一行 `queued`（191）；
3. `harness.commit(tx.createTask(app.assignment, …, { ownership:{kind:'conversation'}, conversationId: A 的会话, background:true }))`（205-213）；
4. 再写一次行 `running`（214）；在 A 的会话写 `app.task-card` outbound 卡（225-243）。
`app.assignment.open` 建 B 的工单会话（`createTaskWorkerConversation`，platform.ts:760-799，`ownership:{kind:'task'}`），在 B 的 DM 写 inbound 卡；`run` 提交 spec 并等待；`drain` 每 2 秒轮询直到会话空闲（`DRAIN_POLL_MS`，assignment.ts:12）；`report` 以 `type:'input'` + `requestId: report:<id>` 投回 A（298-319），在 B 的 DM 写交付卡，并调度记忆蒸馏。

**C. Bot 开私有分身**【事实】
`spawn_subagent` → `WorkService.spawnSubagent`（590-679）：拒绝在 `sa*` 分身会话与 `sched:` 定时会话里调用；写 `subagent_runs`；建 `app.subagent_run`（owner = 父会话，`background:true`）。`run` 阶段一次性提交 spec，回合结束即 `report`，以 `type:'input'` + `notice:'subagent-done'` 投回父会话（subagent.ts:169-190）。**没有续用入口。**

### 1.3 所有权树（pi-durable 视角）【事实】

```mermaid
flowchart TD
  ADM["A 的 DM 会话"] -->|"owns (background)"| AT["app.assignment 任务"]
  AT -->|"owns"| TS["B 的工单会话 (kind=task)"]
  TS -->|"owns (background)"| SA["app.subagent_run"]
  SA -->|"owns"| SAC["分身会话 (taskId=sa…)"]
  ADM -->|"owns (background)"| SR["app.scheduled_run"]
  SR -->|"owns"| SW["定时执行会话 (taskId=sched:…)"]
  BDM["B 的 DM 会话"] -.->|"只收 display-only 卡片"| TS
```

- `background:true` 是边界：**普通 `abort()` 不跨越**，所以 DM 停止不影响以上任何后台节点（AGENTS §6.4 也这么写）。
- pi-durable 1.5.0 `ConversationAbortOptions.background`：“Cross background boundaries: mark every live task reached ignoring the background flag … withdraw the queued inputs of every conversation reached”（`dist/harness/types.d.ts:94-101`）【事实】。

### 1.4 状态的三个落点【事实】

| 状态 | 存在哪 | 谁写 |
|---|---|---|
| 会话、entry、inbox、live、任务 checkpoint | `runtime.db`（pi-durable） | harness |
| 看板行 `tasks`、分身行 `subagent_runs`、定时 `scheduled_task_runs` | `bot.db` | `WorkService` / 状态机各 phase / `SchedulerService`，**不在 harness commit 内** |
| 线程索引 `app.thread-index`（session 级单文档） | `runtime.db` 文档 | `ThreadService.applyThread`（threads.ts:303-313） |

两库之间没有事务，一致性靠 `reconcileBoardTasks` / `reconcileSubagentRuns` / `reconcileScheduledTasks` 启动对账（platform.ts:535-537）。

---

## 2. 问题

### 2.1 体验

| # | 问题 | 证据 | 对标期望 |
|---|---|---|---|
| E1 | **“停”停不全**：DM 停止只停当前回合；该 Bot 派出的工单、自己的分身、正在跑的定时任务都继续 | `abortThread` → `abortWithQueueRecovery` → `conversation.abort(ctx)`（platform.ts:1021，无 `background`）；三类后台任务均 `background:true`（work.ts:210、work.ts:658、scheduler.ts:662） | “停”立刻停掉该 Bot 及其所有子任务、下游派出的活 |
| E2 | **分身不能续用**：同一工作流的后续步骤只能新开分身、重写 spec，分身看不到上一步上下文 | `app.subagent_run` 只有 open/run/report，report 后 `terminal`（subagent.ts:192-195）；工具里没有 `message_subagent` | 可续用同一个子 agent 处理同一条工作流 |
| E3 | **进展越级、无限频**：`report_to_user` 在分身会话 / 工单会话里调用，也直接写进 Bot 的 DM（以及当前会话），用户能直接看到分身的话 | platform.ts:1730-1739：总是写 `dm`，再写当前会话；bot-comm.ts:228-243 无频率限制 | 子 agent 看不到用户，只回报父 Bot；只在里程碑发简短进展 |
| E4 | **“立刻一句话回应 + 长活后台”完全靠提示词** | threads.ts:237：“多步…用 spawn_subagent 转到后台，对用户说一句…然后停止”；spawn 工具返回值再强调一次（work.ts:677） | 平台层保证：首句 ack 与后台化是稳定行为 |
| E5 | **结果送达只有“input 唤醒”一条路**：每个工单/分身完成都开一轮父会话模型推理再转述；N 个同时完成就是 N 轮 | assignment.ts:298-319、subagent.ts:169-190 均 `type:'input'`；TODO“合并回执”估算每轮约 3.5k–4k input token，86% 是工具 schema（TODO.md:171-178，**团队旧测量，未复测**） | 结果做完必须主动送达，且不让父会话被回执淹没 |
| E6 | **“谁在为谁干活”看不全**：看板行只记 `fromBotId/toBotId/depth`，分身与定时运行在另外两张表；没有统一的“工作树”视图 | `tasks` / `subagent_runs` / `scheduled_task_runs` 三表（db.ts:43、173、126） | 用户能看到谁在为谁干活 |
| E7 | **`send_message` 只能单向**，要拿回复必须改用 `assign_task`（工单会话），轻量问答也要开会话 | platform.ts:1684-1685 guidance 文案；D131 裁决 3 | 平级队友可互发消息——取舍见 §5，保留单向是为防乒乓，方向对 |

### 2.2 性能与稳定

| # | 问题 | 证据 |
|---|---|---|
| S1 | **热路径全表扫描**：`listTasks` 先 `SELECT * FROM tasks ORDER BY created_at DESC` 再在 JS 过滤、截断（db.ts:353-364）；`listSubagents` 同（438-450）。被 `dispatchDepth`（每次派活）、`queuedHandoffs`（每次停止）、`parentWorkOrderIsTerminal`（每次分身回报，limit 2000）、`whoIs` 兜底、`ThreadService` 的“存活任务会话集合”（platform.ts:471-484，`limit: 100_000`）调用 | 【事实】；规模影响【待测】：造 1 万行 tasks，测 `assign_task` 与停止按钮耗时 |
| S2 | **`bot.db` 与 `runtime.db` 双写无事务**：`assignTask` 先写行、再 commit 任务、再写行（work.ts:191/205/214），中间崩溃留下需对账的行；对账只在启动跑一次 | 【事实】work.ts:792-905 |
| S3 | **超时在重启后重新计时**：`app.assignment.run` 调 `waitBounded(submission, runtime, ctx, timeoutMs)` 不带 `startedAt`（assignment.ts:182），定时运行同样（scheduler.ts:1116-1131）；而分身版本带了 `startedAt`（subagent.ts:103）。三处不一致 | 【事实】；影响：进程反复重启时 180 分钟墙钟可被无限续期【推断】 |
| S4 | **`drain` 2 秒轮询** 代替事件 | assignment.ts:12、205、254 【事实】；pi-durable 有 `waitForIdle()` 但它只覆盖非后台任务，能否直接替代需验证【待测】 |
| S5 | **`app.thread-index` 是 session 级单文档、`checkpointWhen: () => true`**，每个工单会话、分身会话、定时会话都往里加一条且从不删除（docs.ts:80-86；threads.ts:303-313）。每次 `thread(id)` / `threads()` 都读整份并重建 `botIds` 缓存（threads.ts:438-448） | 【事实】；每次写入是否整份落盘取决于 `checkpointWhen` 语义（README：“true stores this change as a complete base”）→ 写放大随线程数线性增长【推断】；【待测】：造 5000 个线程，测 `applyThread` 单次 commit 耗时与 `documents` 表增长 |
| S6 | **启动时订阅全部线程**（含归档的定时会话）：`reindexThreads` 对 `threads()` 每一条 `subscribe`，每条读 200 条 entry 并挂一个 watch（platform.ts:1534-1540、1459-1464）；`seen` Set 永不收缩 | 【事实】；启动耗时、常驻内存【待测】：线程数 ×（200 entry 读取 + watch）|
| S7 | **单槽进程内 `taskDriver` Map**（work.ts:76）决定协作深度，重启后丢失，回退到扫描看板 | 【事实】|

### 2.3 可维护

| # | 问题 | 证据 |
|---|---|---|
| M1 | 三个执行状态机重复：open 建会话 → run 提交并 `waitBounded` → report 投递；`waitBounded` 在 assignment.ts:394 与 subagent.ts:256 各一份 | 【事实】|
| M2 | `PluginServices` 是一个 60+ 方法的大接口（platform.ts:609-673），每个插件拿到全部能力；`buildServices()` 在 `start()` 里被调用两次（388-389） | 【事实】|
| M3 | `whoIs` 有四级兜底（thread doc → index → 扫 tasks → 扫 subagents → 扫定时运行，platform.ts:707-740），说明“会话属于谁”没有唯一来源 | 【事实】|
| M4 | 系统提示里的会话规则散落在 `threads.ts:219-271`、工具 description、工具返回文案三处，修改一个行为要改三处 | 【事实】|
| M5 | 文档里协作规则在 `bot-collaboration-v2.md`、`prd-bot-messaging.md`、AGENTS §6.4、DECISIONS D53–D60/D111–D131 多处重复 | 见 06 |

---

## 3. 目标设计

### 3.1 用户可见的契约（体验规格）

| 场景 | 目标行为 | 实现手段（复用 pi-durable） |
|---|---|---|
| 用户发话 | Bot 先回一句（模型首轮，短），需要长活就交给分身，DM 立刻空闲 | 保留“提示词 + `spawn_subagent`”路径；平台补：分身启动时自动在 DM 写一张**工作卡**（display-only write），即使模型忘了说话，用户也看得到“已在后台做 X” |
| 进展 | 只在里程碑（结果 / 决策 / 阻塞 / 计划变化）出现；同一项工作的进展折叠在同一张工作卡下 | 新 `progress` 工具（取代 `report_to_user`），参数 `kind: result\|decision\|blocked\|plan_change`；写到**父会话**的 display-only `app.work-progress` entry；平台限频（同一 work 60 秒内最多 1 条，`blocked` 例外） |
| 结果送达 | 工作完成必达；父 Bot 转述 | 保留 `type:'input'` + 确定性 `requestId`（幂等）；新增“送达账本”字段 `deliveredAt`，启动与定时巡检补投未送达；同一父会话窗口期内的多条回执合并为一个 input（TODO 合并回执方案） |
| 插话 | 用户随时发消息：默认排队到当前回合结束（followUp），可选 steer | 现状已有（`whenBusy`），不变 |
| 停 | 两档：**停这一轮**（现状）与 **全部停止**（新）——停掉 DM 当前回合 + 该 Bot 从 DM 派出的所有工单（含下游） + 该 Bot 自己的分身；排队中的用户消息不丢 | `dm.abort(ctx, { background: true })` + 中止前快照 inbox、中止后按 D118 重投用户消息；看板/分身行由各任务的 `abort` 处理器收尾（已有）。定时运行是否一起停 → **需拍板（决策 C1-1）** |
| 子 agent 续用 | 同一工作流可以接着用同一个分身；分身只对父 Bot 说话 | 分身改为“持久分身”：pi-durable `22-subagent-background` 形态——一个后台 anchor 任务拥有分身会话，每条消息由一个 reporter 任务投递并把答案回投父会话（requestId 防重） |
| 谁在为谁干活 | 一个面板列出这棵树：用户 → Bot A →（工单）Bot B →（分身）… | 统一 Work 账本（§3.3）+ 服务端组装树；实时性复用 `watchTaskGraph` 或 work 事件 |
| 平级互发 | `send_message` 保持单向（防乒乓）；需要回答用 `ask`（见下） | 新增可选 `ask_bot(to, question)`：等价于轻量 `assign_task`，但复用对方的“问答会话”而不是每次新开工单会话 → **需拍板（决策 C1-3）** |

### 3.2 模块边界

```mermaid
flowchart LR
  subgraph conv["ConversationService（会话）"]
    INPUT["输入 / 插话 / 队列"]
    STOP["停止（回合级 / 全部）"]
    IDX["线程目录（ThreadCatalog）"]
  end
  subgraph collab["CollabService（协作）"]
    LEDGER["Work 账本（work_items）"]
    EXEC["通用执行状态机 app.work"]
    DELIV["送达与合并回执"]
    PROG["进展（限频、折叠）"]
  end
  subgraph tools["插件层（只做参数解析）"]
    BC["bot-comm 工具"]
  end
  BC --> collab
  BC --> conv
  collab --> conv
  STOP --> LEDGER
```

- **ConversationService**：只管“某个会话怎么收输入、怎么停、属于谁”。吸收 `platform.ts` 的 `sendUserMessage / abortThread / 队列编辑 / steer / interrupt / resetThread`（877-1320），以及 `ThreadService` 的线程目录部分。
- **CollabService**：只管“工作项”。吸收 `work.ts`、`assignment.ts`、`subagent.ts`、`sendBotMessage`、`reportToUser`。
- **插件层**：`bot-comm.ts` 每个工具只拿它需要的窄接口（`Pick<CollabService, 'assign' | ...>`），不再拿 60 方法的 `PluginServices`。

### 3.3 数据模型：统一 Work 账本

把 `tasks`、`subagent_runs`、`scheduled_task_runs` 三张表收敛为一张 `work_items`（`bot.db`），旧表一次性迁移后删除（遵守 AGENTS §9“不留兼容层”，迁移前备份）。

| 字段 | 说明 |
|---|---|
| `id` | `t…`（工单）/ `sa…`（分身）/ `sr…`（定时运行），前缀沿用，避免 UI 与日志认知断层 |
| `kind` | `assignment` \| `subagent` \| `routine_run` |
| `owner_bot_id` | 发起方 Bot（派单方 / 分身所属 Bot / 定时任务所属 Bot） |
| `executor_bot_id` | 执行方 Bot（分身与定时运行 = owner） |
| `parent_work_id` | 上游工作项（工单里开的分身、分身里派的工单……）；**深度、级联停止、工作树都从这里算**，取代 `taskDriver` Map 与 `dispatchDepth` 扫描 |
| `origin_conversation_id` | 回执投递目标（原 `fromConversationId` / `parentConversationId`） |
| `executor_dm_id` | 执行方 DM（只用于跳转与写卡片，原 `conversationId`） |
| `session_conversation_id` | 执行会话（原 `taskConversationId` / `subagentConversationId` / `workerConversationId`） |
| `runtime_task_id` | harness 任务 id |
| `status` | `queued` `running` `idle`（新，持久分身等待下一条消息） `completed` `failed` `cancelled` `timeout` |
| `title` `spec` `progress` `result` `error` `turns` `cost` | 同现状 |
| `started_at` `deadline_at` | **持久化截止时间**，修 S3 |
| `delivered_at` | 送达账本，修 E5 |
| 时间戳 | `created_at` `updated_at` `completed_at` |

索引：`(executor_bot_id, status)`、`(owner_bot_id, status)`、`(origin_conversation_id)`、`(session_conversation_id)`、`(parent_work_id)`。所有查询下推 SQL，禁止“全表读再 JS 过滤”。

**为什么不把账本搬进 pi-durable 文档？** 可选方案是每个工作项一个 `task` 作用域文档或在 harness 里用 `scanConversations({ ownerTaskId })` 反查。优点是与任务同事务；缺点是看板、侧栏、统计需要跨会话聚合查询，pi-durable 不提供二级索引【事实：README 只提供按 owner 扫会话、inspect、task graph】。**取舍：账本留在 `bot.db` 作投影，但写入点收敛到一个模块，并在每个 phase 提交 harness checkpoint 之后再写投影（“harness 先、投影后”），投影可由 harness 状态重建。** 这是对 D40“Work 是聚合根”的落地。

### 3.4 通用执行状态机 `app.work`

三种工作项共用一个 durable 任务定义（版本 1），差异放在 `kind` 策略对象里：

```text
open ──建/复用执行会话──▶ run ──提交消息，等待 submission──▶ settle ──▶ report ──▶ (idle | terminal)
  │                          │  超时：deadline_at 持久化，重启后按剩余时间等待        │
  │                          └─ 有排队的 steer/followUp：等会话空闲（事件优先，轮询兜底）
  └─ 失败 → failed（投影 + 回执）                                                   └─ 持久分身：进入 idle，等下一条 message
abort（任意 phase）→ 中止执行会话 → 投影 cancelled → 回执“已取消”（display-only）
```

- **pi-durable 映射**：
  - 执行会话：`tx.createConversation({ ownership:{ kind:'task', taskId } })`，重放时用 `scanConversations({ ownerTaskId })` 找回（现有 `createTaskWorkerConversation` 已这样做，保留）。
  - 等待时间：`runtime.sleepUntil(deadline, checkpoint)`，不在 phase 中间用 `setTimer` 做“内存等待”（README“There is no sleep in the middle of a phase”）。
  - 持久分身的 idle：任务以 `waiting` 状态挂起，不占调用；新消息到达时由 `message_subagent` 在同一 commit 里提交 input 并唤醒（参照 example 22 的 reporter 模式）。
  - 回执：`parent.submit({ type:'input', requestId: report:<workId>:<round> })` 幂等。
- **`kind` 策略差异**：

| | assignment | subagent | routine_run |
|---|---|---|---|
| 执行会话身份 | 执行方 Bot，工单会话 | 同 Bot，分身会话 | 同 Bot，定时会话 |
| 回执目标 | 派单方会话（cron 派活回 DM，D121） | 父会话 | Bot DM（静默规则 D122） |
| 是否可续用 | 可选（决策 C1-2） | 是（持久分身） | 否 |
| 能否再开分身 | 能 | 否 | 否（现状） |

### 3.5 工具形态（收敛后）

| 工具 | 变化 |
|---|---|
| `assign_task(to, title, spec, priority?, continueId?)` | 新增 `continueId`：把后续要求投给同一张已完成工单的会话（决策 C1-2） |
| `message_task(taskId, text, mode?)` | 不变 |
| `cancel_task(taskId, reason?)` | 改为按 `parent_work_id` 递归，取消下游；删除 `cancelOwnedWork` 的会话匹配逻辑 |
| `spawn_subagent(spec, title?, done?)` | 返回 `runId`；分身跑完进入 `idle` 而非终态（默认保留 N 小时后自动结束，N 待定） |
| `message_subagent(runId, text, mode?)` | **新增**：续用分身 |
| `cancel_subagent(runId)` | 不变（终结持久分身） |
| `progress(kind, text)` | **新增，取代 `report_to_user`**：写父会话的进展卡；DM 会话里调用才直达用户 |
| `stop_all_work(reason?)` | **新增（可选）**：Bot 在用户说“停”时调用 → 与 UI“全部停止”同一实现（决策 C1-1b） |
| `send_message` / `list_bots` / `list_tasks` / `get_task` / `send_file` | 不变；`list_tasks` 读 `work_items` |

### 3.6 “全部停止”的精确语义（建议默认，待拍板）

1. 快照 DM inbox（现有 `snapshotQueuedInputs`）。
2. `dm.abort(ctx, { background: true })`：中止 DM 当前回合，以及 DM 拥有的全部后台任务——该 Bot 从 DM 派出的工单（连同对方的工单会话及其分身）、该 Bot 在 DM 里开的分身、**以及挂在 DM 上的定时运行**（scheduler.ts:658-663 的 owner 就是 DM）。
3. 按 D118 重投被撤回的**用户消息**；被撤回的派发按 D42 关闭（现有 `markInterruptedHandoffs`）。
4. 别人派给本 Bot 的工单（owner 在对方会话）**不停**，在 UI 上列出并提供“逐个取消”。
5. 写一条 `app.note`：“已停止：N 个工单、M 个分身、K 个定时运行”。

> 第 2 步“连带停止定时运行”可能不是用户想要的（例如停掉闲聊不想停晨报）。若选择“不停定时运行”，需把定时运行的 owner 从 DM 改到一个专用的 Bot 级锚点会话（见 03）。

---

## 4. 迁移步骤（PR 粒度）

| PR | 内容 | 数据迁移 | 回滚 | 生产影响 |
|---|---|---|---|---|
| C1-a | **热路径查询下推 SQL**：`listTasks/listSubagents` 支持 `WHERE` + `LIMIT` + 新索引；`dispatchDepth`、`queuedHandoffs`、`parentWorkOrderIsTerminal`、`whoIs` 兜底、存活会话集合改用定向查询 | 只加索引（`CREATE INDEX IF NOT EXISTS`） | 回退代码即可，索引无害 | 无可见变化 |
| C1-b | **持久化截止时间**：assignment / scheduled_run 的 checkpoint 加 `startedAt`，`waitBounded` 统一一份放 `runtime/wait.ts` | `app.assignment` 升 v3 且写 `migrate()`（v2 → v3 补 `startedAt = now`），**不再像 D131 那样让在途工单失败** | 回退需保留 v3 定义，否则在途 v3 任务被阻塞 → 回滚前先等在途任务结束 | 无可见变化 |
| C1-c | **全部停止**：`POST /api/bots/:id/stop-all` + 前端按钮（停止按钮长按/菜单）+ 可选 `stop_all_work` 工具 | 无 | 回退代码 | 新按钮，旧按钮语义不变 |
| C1-d | **`progress` 工具取代 `report_to_user`**：写父会话 display-only `app.work-progress`；限频；前端按 workId 折叠到工作卡 | 无（新 entry kind；旧 `app.note` 照旧渲染） | 回退代码；回退后新 entry kind 不渲染（`toThreadEntry` 对无 model 消息的未知 kind 返回 `undefined`，live-view.ts:644）【事实】 | 进展从“直达 DM”变成“父会话卡片” |
| C1-e | **持久分身**：`app.subagent_run` v2（idle 态 + `message_subagent`）；分身空闲超时自动终结 | `subagent_runs` 加 `deadline_at`/`idle` 状态；v1 在途分身写 `migrate()` 转 v2 | 回滚：v2 分身需先全部 `cancel` | 新工具；提示词更新 |
| C1-f | **Work 账本**：建 `work_items`，三表数据一次性迁移；`WorkService` 写入点收敛；`parent_work_id` 驱动深度与级联取消；工作树 API `GET /api/work/tree?botId=` | **是**（迁移前自动备份 `bot.db` 到 `bot.db.bak-<ts>`，参照 `migrations.ts` 风格） | 回滚：恢复备份；**迁移不可逆** | 升级时需空闲窗口（建议：升级脚本检查无 running 工作项再迁移；需拍板 C1-4） |
| C1-g | **通用状态机 `app.work`**：三种 kind 共用；旧三种任务定义保留一个版本只用于收尾在途任务（不再接新任务），下个版本删除 | 新任务定义；旧定义 drain 后删除 | 同上 | 无可见变化 |
| C1-h | **送达账本 + 合并回执**：`delivered_at`；巡检补投；同一父会话 60–120 秒窗口合并 | 账本字段 | 回退代码 | 父会话回执轮次减少 |
| C1-i | **拆 `platform.ts`**：`ConversationService`、`CollabService` 从 Platform 搬出（纯搬移，D48/D127/D129 的“方法清单 diff 为空”证明法） | 无 | 回退代码 | 无 |

依赖顺序：`C1-a → C1-b → C1-c`（可与 C1-d 并行）→ `C1-e` → `C1-f → C1-g → C1-h`；`C1-i` 在 C1-f 之后做（先定边界再搬家，避免搬两次）。

---

## 5. 风险与取舍

1. **`abort({ background: true })` 的“到达范围”**：d.ts 说“mark every live task reached ignoring the background flag”。工单任务由 A 的 DM 拥有，工单会话由工单任务拥有，分身由工单会话拥有——按所有权图应全部到达【推断】。**必须先写一个集成测试证明三层都被中止**，否则 C1-c 退回到“显式遍历 `parent_work_id` 逐个 `abortTask`”。
2. **“全部停止”会撤回 DM 收件箱**：README 明确会 withdraw queued inputs of every conversation reached——包括工单会话里排队的 `message_task`。用户消息按 D118 重投；工单会话里的排队项随工单一起作废，这是预期。
3. **持久分身占资源**：idle 分身不占模型调用但占并发额度吗？建议 idle 不计入 `countRunningSubagents`，只计 running；idle 超时（默认 2 小时，待定）自动终结。
4. **`progress` 改变了“用户直接看到分身原话”的现状**：好处是符合目标体验、减少刷屏；代价是父 Bot 不转述时用户只看到卡片。缓解：工作卡可点开看分身会话全文（现有 `BotHandoffDialog`）。
5. **统一账本迁移是本方案中风险最高的一步**：三表字段不完全对齐（定时运行有 `notifiedAt`、`trigger`）。缓解：`work_items` 留 `meta JSON` 列装 kind 专属字段；迁移脚本写成幂等 + 自带 dry-run 计数比对。
6. **不做的事**：不做多 worker 并行同一工单（D112 已废）；不恢复 `continue_in_background`；不让 `send_message` 自动回执（防乒乓，D131 裁决 3 保留）。

---

## 6. 验收标准

| 项 | 标准 | 测试 |
|---|---|---|
| 全部停止 | DM 有 1 个运行中工单（对方会话里再开了 1 个分身）+ 1 个自己的分身 + 1 条排队用户消息：点“全部停止”后 3 个任务全部终态、看板 `cancelled`、用户消息被重投且顺序不变 | 新增 `test/stop-all.test.ts`（faux provider，参照 `stop-order.test.ts`） |
| 分身续用 | `spawn_subagent` → 完成（idle）→ `message_subagent` → 同一 `subagentConversationId` 收到第二条输入，第二次回执 requestId 不同、不重复 | `test/subagent-reuse.test.ts`；重启中途（关 harness 再开）不重复投递 |
| 进展 | 分身调用 `progress` 不出现在 DM；60 秒内第二条非 blocked 进展被合并 | `test/progress-tool.test.ts` |
| 截止时间 | 工单运行 100 分钟时重启，剩余等待 = 80 分钟（假时钟） | 扩展 `test/collaboration-v2.test.ts` |
| 查询下推 | 1 万行 `work_items` 下 `assign_task` 前置检查 < 待测基线的 1/10（先测基线） | 新增基准脚本 `scripts/bench-board.ts`（不进 CI，只出数字） |
| 账本迁移 | 迁移前后各 kind 行数一致；dry-run 与实际一致；二次运行无变化 | `test/work-ledger-migration.test.ts` |
| 回归 | 现有 `npm test`（当前 96 个测试文件，约 624 个用例【事实：grep 统计】）全绿 + 两条 typecheck | CI |
