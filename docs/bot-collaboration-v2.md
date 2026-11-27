# Bot 协作与子 Agent 架构演进方案（v2：三层正交隔离）

> **状态**：已落地（D131，2026-11-10；分支 `feat/bot-collaboration-v2-rfc` 经 PR #87 合入 master）。之后的变更以对应决策为准（如 D230 / D231 收紧了定时任务派活）。
> **提出日期**：2026-11-10
> **上线须知**（写入发布说明和操作步骤）：
> 1. 升级时还在跑的工单全部标失败，不续跑。日志是「启动对账：任务定义已升级，旧的挂起状态无法继续」（harness 可能先报 `Task app.assignment version 2 has no migration from 1`）。这是有意的：v1 的挂起无法迁移。不要当成平台故障，需要的工单重新派发。
> 2. 升级前备份 `bot.db` 和 `runtime.db`。迁移会丢掉旧列里的值。回滚后旧代码能把列建回来，值回不来。
> **实施收口**（相对下文原文，以 D131 为准）：
> - `transcriptForTask` 仍留在 `Platform`，读工单会话的当前话题，不搬进 `ThreadQuery`。
> - 第一轮 submission 落地后有一个有界的 `drain` 相，等 steer / followUp 排空再 `report`，不回到 `run`。
> - `app.assignment` 升到 version 2，不写 `migrate()`。在途的 v1 由对账标失败。
> - 定时任务的执行会话和 `scheduled_task_runs.worker_conversation_id` 不在本次范围。
> **关联文档**：
> - 协作的现行事实来源是本文 + [`docs/decisions/INDEX.md`](decisions/INDEX.md) D131（原文 [`docs/archive/decisions-history.md`](archive/decisions-history.md)）。本文取代 [`docs/prd-bot-messaging.md`](prd-bot-messaging.md) 的 §7 / §8 / §14.4 / §14.4.1。PRD 其余章节仍有效。
> - 架构演进背景：[`docs/archive/architecture-roadmap.md`](archive/architecture-roadmap.md)（P1「执行离开前台」的深化与收口）、[`docs/archive/architecture-v0.1-review.md`](archive/architecture-v0.1-review.md)
> - 历史决策脉络：[`docs/archive/decisions-history.md`](archive/decisions-history.md)（D53–D60、D66、D111–D114、D117–D121、D123、D125）

---

## 0. 一句话结论

当前平台让人感觉“乱”、且令 `src/runtime/work.ts`（2046 行）与 `src/runtime/platform.ts`（2570 行）不断膨胀的根本原因，是**把「跨 Bot 正式工单（Task）」、「Bot 内部算力分身（Subagent）」、「Bot 主聊天窗口（DM）」三件不同维度的事混在了同一张表、同一个共享会话里**。

**演进核心**：在不改变 `@earendil-works/pi-durable` 底座、不破坏「一个 Bot 一个主窗口（D1）」和「平级协作（D22）」的前提下，建立 **「传话（Message）· 协作工单（Task）· 私有分身（Subagent）三层正交隔离」** 模型：

1. **轻量传话（`send_message`）**：进对方 DM，保持**单向轻通知 + 双方对称留痕**，绝不做自动回执（防乒乓死循环；运行时另有 `runtime.maxBotMessageStreak` 断路器（默认 4 条 / 10 分钟静默窗，进程内存态，重启清零））；
2. **协作工单（`assign_task`）**：**100% 默认在归属该工单的专属会话（Task Session）中隔离执行**，接单方 DM 只写可展开的实时状态卡与交付摘要卡（主窗口 **0 阻塞**）；派单方 `message_task` 直达该 Task Session，`cancel_task` 级联秒停，**彻底废除 15 秒轮询 `awaiting` 相与手动 `finish_task`**；
3. **私有分身（`spawn_subagent`）**：从跨 Bot 看板行中彻底剥离，回归纯粹的**单 Bot 内部并行/后台脱身工具**（一对多子会话，跑完自动回投父会话，外部不可见不可控）。

---

## 1. 现状复盘：现在是怎么运作的，为什么会乱？

### 1.1 现行 4 条执行路径还原

目前平台所有协作能力均集中在 `src/plugins/bot-comm.ts`（共 13 个工具），实际运行中存在 **4 套逻辑迥异的流转路径**：

| 路径 | 触发工具 | 底层载体 | 运行位置 | 结束与回执方式 |
|---|---|---|---|---|
| **① 普通传话** | `send_message` | 单次 `submit(input)`，无看板行 | 接收方 **DM** | **无自动回执**；B 在自己 DM 答完即止，需主动调 `send_message` 才能回话给 A（运行时另有 `runtime.maxBotMessageStreak` 断路器（默认 4 条 / 10 分钟静默窗，进程内存态，重启清零）） |
| **② 跨 Bot 任务（前台直跑）** | `assign_task`（B 未调转后台） | `BoardTask` + `app.assignment` | 接收方 **共享 DM** | B 当前回合结束即由 `answerFrom()` 提取回答，自动 `report` 投回 A 的 DM |
| **③ 跨 Bot 任务（半途转后台）** | `assign_task` → B 调 `continue_in_background` | **同一行** `BoardTask` 写 `workerConversationId`；`app.assignment` 挂起轮询 | B 的 DM 接单 → 搬入独立 **Worker 会话** → 回到 B 的 DM 验收 | Worker 跑完一轮 → 15s 轮询发 `worker-done` 叫醒 B 的 DM → **B 必须手动调 `finish_task`** → 下一次 15s 轮询才发 `report` 给 A |
| **④ 用户直聊自建后台** | 用户在 DM 交办 → B 调同一个 `continue_in_background` | 伪造 `from=to=B` 的 `BoardTask` + `app.self_run` | 新建独立 **Worker 会话** | Worker 跑完一轮 → **自动结单**并投回 B 的 DM（**不需要**也不能调 `finish_task`） |

### 1.2 历史分叉点溯源（D53 → D54 的连锁反应）

翻阅 `docs/archive/decisions-history.md` 可清晰看到复杂度失控的起点：
- 在 **D53 第 3 步**（及 `docs/archive/architecture-roadmap.md` P1）中，原本已实现“所有 `assign_task` 在 `open` 阶段直接创建归属任务的独立会话执行”。
- 但在 **D54** 中，出于“万一任务只是简单问一句，建独立会话太重，且 B 的主窗口只剩一张卡看不到过程”的顾虑，回退成了**“任务先投进共享 DM 起跑，由模型自己判断是否调用 `continue_in_background` 半途搬家”**，紧接着又在 **D58** 规定跨 Bot 的 `message_task` 只能打进 B 的 DM、不准碰 Worker。

这一“半途搬家 + 一表混装”的设计引发了多米诺骨牌效应：

1. **用户体验割裂（UI 面板“左右横跳”与“假取消”）**：
   - **卡片乱跳**：`BoardTask` 同时充当跨 Bot 协作单与内部子 Agent 记录。B 接单之初，卡片在右侧检查器【智能体协作】（`CollaborationsSection.tsx`）；一旦 B 调了 `continue_in_background`，卡片立即从【智能体协作】消失，跳进【后台子 Agent】（`SubagentsSection.tsx`）。
   - **主窗口阻塞与假取消**：只要 B 没转后台，任务就占着 B 的共享 DM；此时若派单方点取消（`cancel_task`），因不敢 `abort` 共享 DM（会误杀用户对话），只能做“假取消”（看板标已取消，但模型仍在烧 Token 跑完当前轮）。
   - **改需求靠“传话筒”**：A 调 `message_task` 改口时，消息打进 B 的 DM，靠系统提示词求着 B 的模型“请读完再用 `message_worker` 转发给你的后台，别自己重做”——多烧一轮 Token 且极易漏传；而在前端弹窗里，人类打字又不得不加 `audience: 'worker'`（D125）绕过 DM 直插 Worker，形成双轨制。

2. **模型认知过载（同名工具两种命运）**：
   - 同一个 `continue_in_background`，在路径 ④（DM 自跑）下自动结单，在路径 ③（同伴派活）下却必须配对 `finish_task`；一旦模型验收后只在嘴上回复“没问题了”而忘调 `finish_task`，任务就会卡在 `running` 整整 180 分钟直至超时。
   - 控制工具膨胀到 8 个（`assign_task` / `message_task` / `cancel_task` + `continue_in_background` / `message_worker` / `cancel_worker` / `finish_task` + `send_message`），语义高度对称却互不通用。

3. **工程维护成本飙升（补丁叠补丁）**：
   - **身份串号（D117）**：多个任务共用 B 的 DM，单槽 `taskDriver` Map 互相覆盖，不得不写 `resolveContinueDriver` 爬三层图（owner 链 → 会话 owner → 扫描 `LiveDoc.run` 条目）才能确认当前工具调用属于哪个任务。
   - **单列指针丢回执（D112 / D114 / D120）**：同一轮两次 `continue_in_background` 会开两个 Worker，但 `BoardTask.workerConversationId` 只能存最后一个，不得不写原子领号 + `unannouncedWorkerRounds` 穷举 `1..5` 轮幂等键补发丢失回执。
   - **停止按钮误吞回执（D118）**：因任务消息与普通聊天混在同一个 DM 收件箱，用户点“停止生成”会清空整个队列，不得不写 `abortWithQueueRecovery` 拆队列重投。
   - **15 秒轮询延迟**：`assignment.ts` 的 `awaiting` 相靠每 15 秒 `sleepUntil` 轮询 SQLite 字段，既不实时又增加状态机分支。

---

## 2. 核心设计裁决（专业建议）

针对上述症结，v2 方案做出以下 **4 项明确架构裁决**：

### 裁决 1：`assign_task` 100% 默认在工单专属会话（Task Session）中隔离执行

- **决定**：彻底取消“任务在共享 DM 前台起跑、半途手动转后台”的模式。凡调用 `assign_task`，在 `open` 阶段直接创建归属该 `app.assignment` 的独立会话（`ownership: { kind: 'task', taskId: runtime.taskId }`），任务全生命周期在该会话内完成。
- **理由**：
  1. 在 `pi-durable` 中新建 `Conversation` 仅是数行 SQLite 元数据写入（毫秒级），而现行“半途转后台 + 唤醒验收”每次额外消耗 2 轮完整主会话推理（约 8k–15k Tokens）与最多 30 秒轮询延迟，得不偿失；
  2. “随口问一句”本应走 `send_message`，正式工作委托走 `assign_task`，工具边界从此泾渭分明；
  3. “点开 B 窗口能看到 B 在干活”通过 **DM 内的实时状态卡片（只显示 `write`，可点击内联展开或弹窗查看实时流）** 完美实现，无需牺牲会话隔离性；
  4. 任务会话里模型推理自然结束即代表交付完成，`submission.wait()` 零延迟直接进入 `report`，彻底根除“忘调 `finish_task` 挂死 3 小时”的顽疾。

### 裁决 2：明确区分「工单专属执行间（Task Session）」与「私有分身（Subagent）」，`message_task` 直达工单执行间

- **决定**：
  - **Task Session（工单执行间）**：代表接单 Bot B **本人**为处理这张特定工单而开启的工作上下文（挂载 B 的 `SOUL.md`、B 的记忆、B 的目录与权限）。派单方调 `message_task` 改需求、以及人类在任务弹窗发指示，**统一直接 `steer` 进该 Task Session**；`cancel_task` 直接 `abortTask` 级联秒停。
  - **Subagent Session（私有分身）**：代表某个 Bot 在**主对话**内，为了**前台脱身**或**并行拆解（Fan-out）**而自主派生的内部辅助线程（D260：工单会话与分身会话不能再开分身）。它对其他 Bot 完全不可见、不可寻址，严格归父会话私有。
- **理由**：真正践行 D58 的自治精神，同时砍掉“DM 大模型当传声筒二传手”与 `audience: 'bot' | 'worker'` 的双轨补丁。

### 裁决 3：`send_message` 保持「单向轻通知 + 双方对称留痕」，严禁自动回执

- **决定**：`send_message` **不**自动将接收方的本轮输出回传给发送方；若需确保拿到交付结果，提示词引导模型使用 `assign_task`（新架构下极度轻量）。同时补齐发送方 DM 的对称只显示卡片（`write`），并在接收方输入中附带明确回复指引。
- **理由**：若 `send_message` 自动将回复作为 `input` 投回发送方，一旦遇到礼貌性回复（如 A 说“已合入”，B 回“收到谢谢”，A 回“不客气”），两个 Bot 会陷入**无限乒乓唤醒死循环（Ping-Pong Loop）**耗尽配额。`send_message`（无状态单跳通知）与 `assign_task`（有始有终的一问一答契约）形成完美互补。运行时另有 `runtime.maxBotMessageStreak` 断路器（默认 4 条 / 10 分钟静默窗，进程内存态，重启清零）。

### 裁决 4：「过程隔离，摘要留痕」—— 解决主窗口与工单会话的记忆连贯性

- **决定**：Task Session 内数十轮工具调用细节不进入接单方 B 的 DM 模型上下文；但在任务结算时，除在 B 的 DM 写入 UI 可见的完成卡片外，在 B 的 DM 动态提示词中注入**最近 N 条（默认 5 条）本 Bot 刚经手工单的微型摘要**（`#taskId | 标题 | 状态 | 100字内结论摘要`，总计 < 400 Tokens），并提示模型可通过 `get_task(taskId)` 或 `session_read` 按需调阅完整执行细节。
- **理由**：兼顾**“主窗口上下文极度干净、不频繁触发压缩”**与**“用户在主窗口追问 B 刚才干的活时，B 秒懂且对答如流”**。

---

## 3. 目标架构规格（三层正交模型）

### 3.1 全景交互拓扑

```mermaid
flowchart LR
    subgraph L1["第一层：即时传话 (Message)"]
        A1["Bot A 主窗口 (DM)"] -->|"send_message (单向唤醒)"| B1["Bot B 主窗口 (DM)"]
    end

    subgraph L2["第二层：跨 Bot 协作工单 (Task)"]
        A2["Bot A 主窗口 (DM)"] -->|"assign_task / message_task / cancel_task"| TS["工单专属会话 (Task Session · Bot B 身份)"]
        TS -.->|"只显示 write：接单卡 / 交付摘要卡"| B2["Bot B 主窗口 (DM · 0 阻塞)"]
        TS -->|"回合结束立即自动 report (input)"| A2
    end

    subgraph L3["第三层：私有算力分身 (Subagent)"]
        P["主对话 (DM)"] -->|"spawn_subagent (一对多并行/脱身)"| SUB["私有子会话 (Subagent Session)"]
        SUB -->|"回合结束自动回投父会话"| P
    end
```

### 3.2 三种典型场景标准时序

#### 场景 A：跨 Bot 派发任务、中途改需求、自动结单交付

```mermaid
sequenceDiagram
    participant A as 派发方 Bot A · DM
    participant M as 状态机 app.assignment
    participant TS as 工单专属会话 · Task Session (Bot B)
    participant B as 接单方 Bot B · DM

    A->>M: 1. assign_task(to="B", title, spec)
    Note over A: 写入派发卡片 app.task-card，A 立即返回
    M->>TS: 2. open 阶段：创建归属 M 的 Task Session
    M-->>B: 3. 写入只显示接单卡片 write（B 的 DM 保持空闲，不阻塞用户聊天）
    M->>TS: 4. run 阶段：提交 spec 并等待 submission.wait()
    Note over TS: Bot B 在独立工单会话内读代码、跑测试...
    opt 派单方或人类操作者中途改口
        A->>TS: message_task(taskId, "改为 OAuth") 直接 steer 注入工具轮边界
    end
    TS-->>M: 5. 任务回合自然结束，提取最终结论
    M->>A: 6. report 阶段：向 A 的 DM 投递完成回执 input（唤醒 A 汇报）
    M-->>B: 7. 向 B 的 DM 写入完成摘要卡 write（提示词不再附录近期工单摘要，问起时用 list_tasks）
```

#### 场景 B：用户在主窗口交办重活，或任务内部并行双审（私有 Subagent）

```mermaid
sequenceDiagram
    participant U as 用户
    participant DM as Bot B 主窗口 · DM
    participant S1 as 私有分身 1 · Subagent
    participant S2 as 私有分身 2 · Subagent

    U->>DM: 帮我同时审查鉴权模块安全性和数据库慢查询，期间我们先聊别的
    DM->>S1: spawn_subagent("审查鉴权安全性", spec1)
    DM->>S2: spawn_subagent("审查数据库慢查询", spec2)
    DM-->>U: 已启动两个后台分身并行排查，完成后自动向你汇总，我们继续聊
    Note over DM: DM 立即回到 idle，用户点停止或继续聊天均不影响后台分身
    S1-->>DM: 分身 1 完成回执 (followUp input)
    S2-->>DM: 分身 2 完成回执 (followUp input)
    DM-->>U: 汇总两份报告向用户输出结论
```

---

### 3.3 工具箱收敛对比（认知减负）

将原 `bot-comm` 中 8 个纠缠的流程控制工具精简为 **职责正交的 5 个核心动作**（辅以原有的只读查询与文件投递）：

| 类别 | 工具名 | 参数 | 语义与变化说明 |
|---|---|---|---|
| **传话** | `send_message` | `(to, text, mode?)` | 往对方 DM 发即时消息；双方 DM 均写结构化 `app.bot-message`；不自动回传 |
| **工单协作** | `assign_task` | `(to, title, spec, priority?)` | 跨 Bot 派发正式工单；**直接在独立 Task Session 启动**，结果自动回投当前会话（**只能从主对话调用**。工单会话与分身会话代码级禁止调用，见 D260；**定时执行会话 `scheduled:<botId>:<scheduleId>` 等 `sched:` 前缀会话同样禁止**：D230 已取代 D121 的放行，需跨 Bot 协作或后续处理应写入 `routine_complete` 的 summary 并在 `notify: true` 时交由主对话，或由各自专门的定时任务独立运行） |
| **工单协作** | `message_task` | `(taskId, text, mode?)` | 向运行中的工单追加/修改要求；**直接打入该工单的 Task Session**（支持 `foldChange` 折叠排队旧指令；调用方必须是主对话：工单会话与分身会话禁止调用，见 D260；`sched:` 定时执行会话同样禁止调用，见 D231） |
| **工单协作** | `cancel_task` | `(taskId, reason?)` | 中止工单；因 Task Session 归属 `app.assignment`，调用 `abortTask` **真正毫秒级中断执行** |
> **停止的两档（R-12 / D203）**：工作卡上的「停止这一条」走 `POST /api/tasks/:id/cancel`，**只影响目标行**（以及它自己工单会话里派出去的下游，D131）——同一个会话里别的 `running` 工单一行都不碰，**不级联**；要一次停掉这个 Bot 发起的全部工作（含下游与分身）是「全部停止」（`stop_all_work`，D147）。

| **私有分身** | `spawn_subagent` | `(title, spec, done?)` | *(替代原 `continue_in_background`)* 在当前 Bot 名下开启独立后台子会话执行耗时或并行子工作，跑完自动回投父会话；只能从主对话派生（工单会话、分身会话禁止调用，见 D260；`sched:` 定时执行会话禁止调用，见 [`scheduled-tasks.md`](scheduled-tasks.md) §2.2 / D227 / D230）。（可选保留 `cancel_subagent(id)` 供主动叫停分身） |

> **直接下线的冗余工具**：
> - `finish_task`（Task Session 回合结束即自动交付，彻底消灭漏调挂死）
> - `message_worker`（工单改口已直达 Task Session；分身是一次性自包含子任务）
>   - **更正（D133，2026-11-10）**：分身将改为可续用——`spawn_subagent(continueId)` 复用同一会话，运行中等于插话，仍不恢复 `message_worker`。随重构计划 C1-e 落地，落地前代码仍按本节运行。
> - `cancel_worker`（由 `cancel_task` 或可选的 `cancel_subagent` 替代）

---

### 3.4 数据模型与存储契约

#### 1) 跨 Bot 协作表 `tasks`（`BoardTask` 纯化）
一张工单永远对应唯一一条执行会话，彻底告别“一仆二主”：
- `id`: 工单 ID（`t...`）
- `fromBotId` / `fromConversationId`: 派发方 Bot 与接收回执的会话 ID
- `toBotId`: 执行方 Bot ID
- `executorDmId` *(原 `conversationId`)*: 执行方的 **DM 会话 ID**（仅用于 UI 跳转主窗口及写入只显示回执卡）
- `taskConversationId` *(原 `workerConversationId`，现为创建后必有)*: **该工单专属的执行会话 ID**
- `runtimeTaskId`: `app.assignment` 的 Harness Task ID
- `status` / `depth` / `priority` / `progress` / `result` / `error` / `turns` / `cost` / 时间戳
- **可移除的历史列/逻辑**：`announced_answer`、`announced_status`、`worker_rounds`、`worker_round_submission`、`worker_message_id`（全部是“半途转后台 + 手动宣布”时代的产物）。

#### 2) 私有分身表 `subagent_runs`（与跨 Bot 工单彻底分表）
不再往 `tasks` 表里塞 `fromBotId === toBotId` 的假工单，独立建轻量表（天然支持同一会话并行开 N 个分身）：
- `id`: 分身运行 ID（`sa_...`）
- `botId`: 所属 Bot ID
- `parentConversationId`: 唤起它的父会话 ID（D260 之后新开的分身只能是主对话；历史行可能仍指向工单会话）
- `subagentConversationId`: 该分身自己的执行会话 ID（`ownership: { kind: 'task', taskId: runtimeTaskId }`）
- `runtimeTaskId`: `app.subagent_run`（原 `app.self_run` 泛化）的 Harness Task ID
- `title` / `spec` / `status` / `progress` / `result` / `error` / `turns` / `cost` / 时间戳

---

### 3.5 前端 UI 与用户体验（UX）改进点

1. **接单方主窗口（DM）：清爽且不失现场感**
   - 接单时写入只显示 `app.task-card`（方向：`inbound`），渲染为紧凑的动态工作条：`📥 正在处理来自 [PM] 的任务：《修登录 Bug》 · 执行中 [查看实时过程 →]`。
   - 交付时写入只显示完成回执卡，支持一键点开查看完整思考与工具调用轨迹。
   - 用户在 B 的主窗口随时打字提问、点“停止生成”，都只作用于主窗口当前聊天，**绝不会误伤正在后台跑的工单或分身**。

2. **右侧检查器（Inspector）：各归其位，永不乱跳**
   - **【智能体协作 (Collaborations)】**（`CollaborationsSection.tsx`）：严格绑定 `tasks` 表（展示当前 Bot 派出的 + 当前 Bot 承接的所有跨 Bot 工单），状态从 `queued → running → completed` 全程稳居此处，不再半途消失。
   - **【后台子 Agent (Subagents)】**（`SubagentsSection.tsx`）：严格绑定 `subagent_runs` 表（只展示当前 Bot 自己派生的私有后台分身）。

3. **任务执行弹窗（`BotHandoffDialog.tsx`）：读写彻底统一**
   - 弹窗直接读取 `task.taskConversationId` 的完整 `entries()`（无需再用 `transcriptForTask` 在混乱的共享 DM 里按起止标记截取片段！）。
   - 人类操作者在弹窗底部输入框发送补充指示时，直接投递到 `taskConversationId`，不再需要前端判断和传递 `audience: 'bot' | 'worker'`。

---

## 4. 可维护性收益评估（代码瘦身清单）

落地本方案后，可在保持全部核心能力与持久化恢复保证的前提下，**净删约 800–1000 行高复杂度防御代码**：

- **`src/runtime/assignment.ts`**：
  - 删除整个 `awaiting` 轮询相（约 135 行）及 `ANNOUNCE_POLL_MS`；
  - 删除共享 DM 区间截取兜底 `endsInterval`（因 Task Session 天然只包含该工单自己的条目，`answerFrom` 简化为直接读该会话最后一条 assistant 文本）；
  - 状态机回归最纯粹的 `open → run → report` 三步直线流。
- **`src/runtime/work.ts`**：
  - 删除 `resolveContinueDriver`、`ownerChain`、`matchHarnessTask`（D117 为解决共享 DM 串号写的 ~170 行图遍历）；
  - 删除 `unannouncedWorkerRounds`、`workerRoundConversation`、`postWorkerDone`（D57/D112/D120 为修补轮次通知写的 ~220 行扫描逻辑）；
  - 删除 `pickWorker`、`workerSessions`、`messageWorker`、`cancelWorker`、`finishTask`、`announceTask`（约 350 行）；
  - 删除 `taskAudience` 双通道 token 槽逻辑（D125）。
- **`src/runtime/platform.ts`**：
  - `transcriptForTask` 直接简化为按 `taskConversationId` 读取会话条目（顺手完成 D127 留下的最后一块 `ThreadQuery` 收口！）。

---

## 5. 分阶段平滑实施路线（不推倒重来）

遵循 [`architecture/pitfalls.md`](architecture/pitfalls.md) 的任务颗粒度，以及 `AGENTS.md` 红线「不留兼容层」（旧数据一次性迁移、先备份），拆分为 **3 个独立阶段（PR 批次）**：

### Phase 1：跨 Bot 工单默认隔离化（完成路线图 P1 闭环）
1. **迁移与表字段准备**：备份 `bot.db` 后，明确 `taskConversationId` 字段语义（老数据 `worker_conversation_id || conversation_id` 一次性迁移映射）。
2. **改造 `app.assignment`**：
   - `open` 阶段直接创建归属 `runtime.taskId` 的 Task Session，并在接单方 DM 写入只显示接单提示卡；
   - `run` 阶段向 Task Session 提交 `spec` 并直接 `submission.wait()`，移除 `awaiting` 轮询相；
   - `report` 阶段向派单方投递 `input` 回执（若存在多条并发回执可做轻量防抖合并），向接单方 DM 写入只显示交付卡；接单方近期工作**不进提示词**，问起时用 `list_tasks` / `get_task` 按需拉（D134 / D168）。
3. **直达通信与真取消**：`message_task` 直接指向 `taskConversationId`；`cancel_task` 直接 `abortTask` 中断执行子树；`transcriptForTask` 直接读 `taskConversationId` 并迁入 `ThreadQuery`。

### Phase 2：私有分身（`Subagent`）独立成表与工具箱瘦身
1. **新增 `subagent_runs` 表与 `app.subagent_run` 任务**：将原 `createSelfRunTask` 升级为通用私有分身机制（D260 之后只允许从主对话调用；支持同一会话并行开多个分身）。
2. **工具收敛**：上线 `spawn_subagent`（及可选 `cancel_subagent`），移除 `continue_in_background`、`message_worker`、`cancel_worker`、`finish_task`；同步更新 `capabilities.ts` 与 `threads.ts` 系统提示词。
3. **补齐 `send_message` 对称记录与回复提示**。

### Phase 3：前端检查器归位与主窗口实时卡片优化
1. **检查器解耦**：`CollaborationsSection` 绑定 `/api/tasks`，`SubagentsSection` 绑定 `/api/subagents`，彻底消除卡片跳变。
2. **主窗口任务卡增强**：接单方 DM 内的任务卡展示实时状态徽标与进度摘要，点击直接打开 `BotHandoffDialog` 查看 Task Session 实时流；移除弹窗中的 `audience` 分支。
3. **文档收口**：同步更新 `docs/prd-bot-messaging.md`、`docs/archive/decisions-history.md`（并重跑 `node scripts/decisions-index.mjs`）与 `AGENTS.md` §6。

---

## 6. Bot 协作与子 Agent 对记忆沉淀（Memory）的影响与设计

针对“Bot A 派给 Bot B 任务，Bot B 能否沉淀记忆？Bot B 若开子 Agent 又会怎样？”的机制说明与架构设计：

### 6.1 现行机制梳理（代码事实）

1. **主动工具记忆（Proactive Memory）**：
   - 无论是前台还是 Worker 会话，执行方 Bot B 都能随时调用 `memory(action='add'|'replace', scope='bot'|'user')`。
   - `scope='bot'` 严格归属执行方 `bots/<botB>/memory/MEMORY.md`；`scope='user'` 写入全局共享的 `~/.pi-bot/memory/USER.md`，不会污染派单方 Bot A 的记忆。
2. **任务完成后的自动提炼（Hermes 学习循环 - D61）**：
   - 当任务生命周期进入 `report` 阶段（`assignment.ts#L483`），平台自动调度后台提炼任务 `scheduleTaskMemoryDistill`。
   - **归属原则**：提炼严格归属于**执行方 Bot B**（`boardTask.toBotId`）。派单方 Bot A **不会**自动沉淀（避免主管 Bot 视野被执行细节污染）。
   - **子 Agent 穿透**：提炼器通过 `executionConversationId(boardTask)` 解析会话（`distill.ts#L104`）。当任务包含 `workerConversationId` 时，提炼器**直接穿透并抓取 Worker 线程全量执行日志与工具调用**。因此，Worker 在后台踩坑、排查、改代码的实战经验，在结单后 **100% 自动总结并沉淀至 Bot B 自己的 `MEMORY.md`**。
3. **记忆刷新时机（D37）**：
   - 派活前，系统通过 `refreshBeforeDispatch`（`work.ts#L510`）强制为目标 Bot 刷新记忆快照，确保 Bot B 接单时立即感知上一单沉淀的最新经验。

### 6.2 v2 架构下的演进增强

在 v2 架构三层正交隔离下，记忆机制将进一步理顺：

1. **工单会话（Task Session）的自然结单提炼**：
   由于 Task Session 天生是工单专属会话（无共享 DM 噪音），提炼器在 `report` 阶段直接从该会话抽取高信噪比经验，无需再穿透多层指针，沉淀更稳定。
2. **私有分身（Subagent）的经验回流**：
   当 Bot 在处理复杂任务时派生了并行 Subagent，Subagent 产出的阶段性成果与排查经验在回投父会话时汇总，父会话结单时一并作为上下文进行综合提炼，避免各分身经验碎片化。
3. **跨 Bot 通用经验提级（规划）**：
   未来在 distill 判定提示词中支持识别通用环境规则（如包依赖、环境端口冲突等），可由系统推荐提级至全局用户记忆 `USER.md`，使所有 Bot 受益。

