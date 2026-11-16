# Bot 定时任务（Scheduled Tasks）调研与实现文档

> 对应需求：`docs/archive/TODO.md` #8、决策记录 `docs/archive/decisions-history.md` **D62**（投递与并发见 **D151**）。
> 核心目标：
> 1. **每个 Bot 拥有独立隔离的定时任务**（支持自然语言让 Bot 自建/自管，也支持用户在界面直接创建与管理）；
> 2. **每次执行完毕（成功 / 失败 / 超时）结果必须可靠送达所属 Bot 的主对话**——D220 起新计划默认「有问题才通知」（`deliver: 'if_needed'`：需要投递时卡片 + 叫醒，没事主对话零消息）；也可选只出卡片（`card`）或每次卡片 + 叫醒（`wake`），已有计划不迁移；
> 3. **在 Bot Chat 侧边栏清晰、准确、实时地展示该 Bot 的所有定时任务状态、下次触发倒计时、上次结果与执行日志**；跳过与错过也要在执行记录里留下痕迹。

---

## 1. 开源方案调研与取舍

在设计阶段，我们对标调研了当前主流开源智能体应用 **NousResearch/hermes-agent** 与 **OpenClaw（OpenBot 生态）** 的定时任务实现：

| 维度 | NousResearch / Hermes Agent | OpenClaw / OpenBot | pi-bot 落地方案 |
|---|---|---|---|
| **调度模型** | `cron` 表达式、`every Xm/Xh` 间隔、`once` 单次时间 | 联合类型 `cron`（带 IANA 时区）/ `every`（毫秒间隔）/ `at`（单次时间戳） | 零依赖实现三态模型：`cron`（5 段 POSIX + `@daily`/`@weekdays` 宏 + IANA 时区）+ `every`（`>= 60s`）+ `at`（单次触发，可选 `deleteAfterRun`） |
| **执行上下文** | 每次触发启动全新独立 Agent Session，不污染主聊天历史 | `sessionTarget: 'isolated'` 独立会话运行，避免撑爆主对话上下文窗口 | 复用 `pi-durable` 的后台任务基础设施（`app.scheduled_run`，`background: true`），每次触发创建归属该运行实例的独立 worker 会话（`sched:<scheduleId>`），跑完自动归档 |
| **完成通知（核心）** | 通过 `deliver` 适配器把最终输出发回源平台会话（Telegram/CLI 等），但仅作静态消息投递 | `delivery.mode = 'announce'`，把子会话产出回传给主会话并唤醒主 Agent 汇报 | **强制主对话唤醒投递（`notifyOwningBot`）**：无论 `completed` / `failed` / `timeout`，一律向所属 Bot 的 `ensureDmThread(botId)` 提交 `type: 'input'` + `whenBusy: 'followUp'` + 幂等 `requestId: sched-notify:<runId>`，写入结构化 `app.scheduled-report` 条目并唤醒当前 Bot |
| **防递归衍生** | 在定时子进程注入标记，禁止在定时执行期内再次调用 `cronjob` 创建新计划 | 隔离会话默认裁剪定时管理写权限 | `routine_*` 工具内置会话级递归守卫：检测到 `thread.kind === 'task' && thread.taskId.startsWith('sched:')` 时仅放行只读的 `routine_list` / `routine_history`，拒绝一切新建/修改/触发/删除 |
| **防重入与休眠恢复** | 文件锁避免同一任务并发重入；重启重算未来时间 | `runningAtMs` 互斥锁 + 休眠唤醒后合并错过的周期（不补跑风暴） | `runningRunId` 互斥锁阻止并发重叠；`computeNextRunAt` 自动合并离线错过的周期；启动对账 `reconcileScheduledTasks()` 回收中断运行并补发失败通知，超过 15 分钟的陈旧周期自动跳到下一个未来时间点 |

---

## 2. 总体架构与执行流

```mermaid
sequenceDiagram
    participant U as 用户 / Bot 工具(routine_*)
    participant S as SchedulerService (动态定时器)
    participant DB as bot.db (scheduled_tasks / runs)
    participant H as pi-durable (app.scheduled_run)
    participant W as 独立 Worker 会话 (sched:id)
    participant DM as 所属 Bot 主对话 (DM)
    participant UI as Web 侧边栏 & 聊天流 (SSE)

    U->>S: 创建/更新定时任务 (cron / every / at)
    S->>DB: 持久化配置 + 计算 nextRunAt + 生成 scheduleSummary
    S-->>UI: 发布 SSE `schedule` 事件（侧边栏实时刷新）
    S->>S: armTimer() 按全局最近 nextRunAt 挂起（≤30s 分片防休眠漂移）

    Note over S,H: 到点自动触发 (tick) 或手动点「立即运行」
    S->>DB: BEGIN IMMEDIATE：认领 <schedule_id, scheduled_at> 槽位 + runningRunId 互斥锁 + 推进 nextRunAt
    S->>H: tx.createTask(app.scheduled_run, { background: true, owner: DM })
    S-->>UI: SSE `schedule`（状态变为「执行中」）

    H->>W: [open 相] 创建独立 worker 会话并绑定 runtimeTaskId
    H->>W: [run 相] 提交任务 Prompt（受 runtime.taskTimeoutMin 墙钟保护）
    W-->>H: 模型独立执行工具链并产出结论（或报错/超时）

    H->>DB: [report 相] 更新 run 记录与任务统计 (lastStatus / runCount)
    H->>DM: notifyOwningBot ①：type:'write' + kind:'app.scheduled-report'（display-only 卡片，马上落盘）
    opt deliver = 'wake'
    H->>DM: notifyOwningBot ②：type:'input' + whenBusy:'followUp' + data:{wake:true}（这条 entry 不投影）
    end
    H->>DB: 记 notifiedAt（/ wokenAt），归档 worker 会话
    S-->>UI: SSE `schedule` + `entries`（侧边栏更新上次结果，主对话展示报告卡片）
```

### 2.1 投递：先卡片，再看要不要叫醒（S-a / D151）

投递分两步，顺序固定，两步的 entry kind 都是 `app.scheduled-report`（**没有** `app.scheduled-wake` 这种 kind）：

1. **卡片（两步都有）**：`type: 'write'` + `requestId: sched-report:<runId>`，entry 只有 `kind` + `data`（没有 `model` / `head` / `edits`）——pi-durable 的 `isDisplayOnly` 会把它直接落进转录并结算为 `done`，所以 **DM 正在长回合时卡片也马上出现**，且它不进模型上下文。`data` 在原有 `{ scheduleId, runId, title, scheduleSummary, status, trigger, workerConversationId, text, error, at }` 之上加 `deliver`（`'card' | 'wake'`，这次实际怎么送的）与 `runAt`（计划触发 = 被认领的 `next_run_at`；手动触发 = `startedAt`）。`submit` settled 之后才写 `notified_at`；写失败就保持 `null`、只打日志、**不发叫醒**。重放撞上同一 `requestId` 不会插第二条，只把还是 `null` 的 `notified_at` 补上。
2. **叫醒（仅 `deliver: 'wake'`）**：`type: 'input'` + `whenBusy: 'followUp'` + `requestId: sched-notify:<runId>`，`content` 仍是原来那段「请基于上述结果向用户简要汇报」的内部提示词（一个字都没改，T-d 的搬家表里也没有它）。它的 entry **只有** `{ wake: true, scheduleId, runId, at }`：`toThreadEntry` 见到 `data.wake === true` 就返回 `undefined`，所以时间线上只有那一张卡，内部提示词永远不会被画成用户气泡。成功后写 `woken_at`；这一步失败只打日志、不回滚卡片。

为什么要分两步：`write` 不唤醒 Bot（D41），所以「让用户看见结果」和「让 Bot 读到结果」是两件事。默认只做第一件——用户要的是卡片，不是一个转述卡片的助手回合。

**`deliver` 的默认值**：列默认 `'wake'`；`RoutineService.create()` 不指定时写 `'if_needed'`（D220，之前是 `'card'`）。**升级不会改变任何已有计划的行为**。读到不认识的 `deliver` 一律当 `'wake'`。创建 / 编辑弹窗与 `routine_create` / `routine_update` 都能选三档（`POST` / `PATCH /api/schedules` 带 `deliver`）。

### 2.4 运行上下文：`context`（S-e / D181）

| 值 | 行为 |
|---|---|
| `fresh`（默认，也是这一列不存在时的行为） | 每次运行新建一个 routine 会话（`sched:<scheduleId>`），跑完归档。今天的行为不变。 |
| `continue` | 复用同一只计划**上一次那个** routine 会话，跨次累积。压缩只动那个会话（pi-durable 的自动压缩），摘要不进 DM，也不因此换一个新会话。 |

三条口径：

1. **只有创建能选。** `POST /api/schedules` 的 body 带 `context: 'continue'`；`update` / `resume`（= `update(id, {enabled:true})`）/ `PATCH /api/schedules/:id` **一律改不动它**——守卫是 `SchedulerService.update()` 里的一行 `const context = existing.context;`，正控注释在同一处。工具面（`routine_create(..., context?)`）由 S-g 补。
2. **会话 id 存在 routine 自己的线程文档里**（`app.thread`，`taskId = 'sched:<scheduleId>'`；P-b 之后读模型是 `thread_index` 的一行，`ThreadIndexQuery.taskId`），**不写进 DM**：这个 id 从来不以消息形式出现在主对话里。不拿运行表 `scheduled_task_runs` 当唯一来源——它每只计划只留最近 50 行，停用一年再开就把 `continue` 悄悄变成 `fresh`。
3. **找不到就重新开一个**（会话已不在 `runtime.db` 里时 `log.warn` 一句），不静默复用坏指针；复用上一轮归档掉的会话时先取消归档。

重叠仍然按计划算（「上一次还在跑时，下一次到点不并行再开一轮」）：`running_run_id` 非空 + 槽位去重那两条没变，`context` 不参与判定。回滚：revert 代码，**列留着不 DROP**；`continue` 用过的那个会话留在库里，只是不再被下一次打开。

**「让它跟进」**：`POST /api/schedules/:id/runs/:runId/follow` 把一条已经直投的运行补成一次叫醒（同 `sched-notify:<runId>`，所以重试不会叫醒两次）。计划不存在 / 运行不属于该计划 → 404；`notified_at` 为 `null`（静默运行，或卡片没写上）→ 409「这次没有送到聊天，不能跟进」；`woken_at` 已有 → 200 `{ followed: true }` 且不再提交；`submit` 抛错 → 500「没能让它跟进」，不写 `woken_at`。

### 2.4.1 `watch`：先跑检查，有内容才创建主运行（S-f / D182）

`kind: 'watch'` 是第四种调度：**时钟与 `every` 同形**（`every: '10m'` = 每 N 分钟一个检查点，N 存在这一行的 `every_ms` 上，**不进全局 `settings.yaml`**），但到点先跑一次**检查**，检查没内容就把这一档吞掉。

```
app.routine（每只启用计划一只，S-d）
  wait  → sleepUntil(next_run_at)
  到点  → 先认掉这一档（next_run_at 推到下一次）
        → check 相位：同一个模型、同一条 prompt、另开一个短会话（sched:check:<id>）
            ├─ notify:false / 空   → 回 wait，不创建主运行（只留一行检查记录，result = summary）
            ├─ 有内容 + 主运行空闲 → launchRun(..., { slot })，主运行是**独立会话**
            ├─ 有内容 + 主运行在跑 → 一行 skipped / overlap，不新开
            └─ 抛错 / 超时        → 现有失败投递（卡片），**不是静默**
```

五条口径：

1. **静默判定不新写一套**：`shouldDeliverRunResult`（D220）——检查调了 `routine_complete` 就只看 `notify`；没调就看正文是否为空。`[SILENT]` 不再是记号，写了也是普通正文、要开主运行。
2. **检查会话的两个前缀约束**：`taskId` 以 `sched:` 开头（`threads.ts` 按前缀选 `thread/routine` 提示词段并加上 `routine_complete` 工具；写成别的就没有收尾工具，等于每 N 分钟一次主运行），且**不等于** `sched:<scheduleId>`（否则 `continue` 会把短会话当成上一轮的长会话接下去）。它是 `kind: 'task'` 会话，`listThreads()` 只列 `dm`，所以永远不进侧栏。
3. **检查也占一个并发名额**：`scheduled_tasks.check_run_id` + `countRunningScheduledTasks()` 把两列一起数；满 3 个时第 4 只连检查都不启动（`next_run_at` 不动、30 秒后再看，与其它 kind 同一道闸门）。
4. **检查自己也有墙钟**：`timeoutMin` 与主运行同一个设置，过点按失败收尾。
5. **回滚不能只 revert**：旧代码不认识 `watch`，留着行会被当普通计划。先把这些行停用再回退版本：

```sql
UPDATE scheduled_tasks SET enabled = 0, next_run_at = NULL WHERE schedule_kind = 'watch';
```

（`check_run_id` 列留着不 DROP，旧代码不读它。`app.routine` 的 checkpoint 在回退时若是 `{phase:'check'}`，旧代码会报未知相位——所以先停用、等检查跑完再切版本。）

### 2.1.1 静默语义与卡片的边界（D220）

`shouldDeliverRunResult` 判「不投递」时（`notify:false`，或没调收尾工具且正文为空），**两步都不做**，`notified_at` 保持 `null`；失败 / 超时 / 取消一律出卡。三档 `deliver` 都受这条判定约束：`card` = 只出卡；`wake` = 出卡 + 叫醒；`if_needed`（新建默认）= 需要投递时出卡 + 叫醒，不需要时主对话零消息。

---

### 2.2 定时任务的执行会话不派活（D230，取代 D121 的放行；D231 补上 `message_task`）

定时任务的执行会话（`sched:<scheduleId>`，`watch` 的检查会话 `sched:check:<scheduleId>` 同样）**不开分身、不派任务、不给已有任务补话**，三条都由代码拒，拒绝前什么都不写：

- `spawn_subagent` → `spawnSubagentRun` 拒；`assign_task` → `WorkService.assignTask` 拒（D230）。两处文案同一口径：执行类在这一轮做完能做的；做不完的、要修的、需要别的 Bot 接手的，写进 `routine_complete` 的 summary（`notify: true`）交给主对话（D227）。
- 理由：定时任务会按时再次触发，一轮里派出去的子任务活得比这一轮长，就会和下一次叠在一起跑（D227 的防叠）。巡检类、执行类都一样。
- 能力清单（`ROUTINE_SESSION_CAPABILITY_VIEW`）不列 `assign_task`；工具描述写明「定时任务里不能用」。工具本身仍在请求里（工具集不按会话类型裁），调了就是上面的拒绝。
- **被叫醒的主对话照常可以派**：`if_needed` / `wake` 把结果送进 Bot 的 DM，DM 不是 `sched:` 会话，`assign_task` / `spawn_subagent` 都放行，回执按普通 DM 派单回到 DM。D220 的「上一次修复还在进行」就是看这一轮主对话派出去的活。
- **旧数据兼容**：D121 时期定时任务派出去、还没收尾的任务，看板行的 `fromConversationId` 在派发时就已经写成 DM，回执、停止全部工作、看板都按普通 DM 派单处理，不需要额外路由。`receiptConversation()`（只在派发时改写派单方）随之删除。
- **`message_task` 也拒（D231，部分取代 D230.5）**：它对「因工具轮数上限停下」的任务会再开一轮、对进行中的任务会改计划，活同样跑出这次运行。`WorkService.messageTask` 用同一判据在查任务之前拒，不写任何东西；文案同一口径（这一轮做完能做的，要追加要求或要它接着跑的写进 `routine_complete` 的 summary 交主对话）。被叫醒的主对话、界面上的补话不受影响。能力清单 `omit` 里有它（它是 `deferred`，本来就不列）。
- 不拦：`send_message`（单向传话，不建任务）。

---

### 2.3 结构化收尾：`routine_complete`（D220，取代 D122 的 `[SILENT]`）

D122 让模型整条只写 `[SILENT]` 表达没事，实际模型常写成「无待处理反馈」这类句子，平台照样投递。D220 删掉这个记号（不留别名），改成执行会话里的工具 `routine_complete({ notify, summary })`：平台只读工具结果的 `details`，不解析句子。

| run 结局 | 收尾工具 | 是否投递到 DM |
| --- | --- | --- |
| `completed` | `notify: false` | **不投递**（`summary` 照样写进 `result`） |
| `completed` | `notify: true` | 投递 |
| `completed` | 没调，正文 trim 后为空 | **不投递** |
| `completed` | 没调，任何其它正文（含 `[SILENT]`） | 原样投递（fail open） |
| `failed` / `timeout` / `cancelled` | — | 一律投递（异常必须被看见）。**注**：面板「中止」（`cancelCurrentRun`）写 `cancelled` 但**不投递卡片**——中止是用户主动动作，不需要再告诉你一次 |
| `skipped` | — | 不投递——这一档根本没开始跑 |

- 工具只在 `sched:` 执行会话（主运行与 watch 检查）里提供，别处调用报错；`notify` 记在运行行 `meta.notify`。
- run 记录照常写；`notifiedAt` 保持 `null`，因为确实没通知。没有兜底文案。
- **两类定时任务**（D227）：worker 按任务内容自己判断——
  - **巡检类**（检查 / 监控 / 看有没有问题）：只做简短检查和汇报，不在 worker 里做耗时修复（长活会跨过下一个触发点、和下一轮叠在一起）。有问题就 `notify: true` 交给主对话。
  - **执行类**（产出或完成一件事：写日报、整理、同步）：在这一轮做完。做完没什么要说的就 `notify: false`；结果需要用户看到、或者活太大只做了一部分，就 `notify: true` 把结果 / 剩余部分写进 summary，由主对话接手。
  - 两类都不开分身、不派任务、不给已有任务补话、不改定时计划。分类只在提示词层，计划表**没有**类型字段。
  - 叫醒提示词不再假设每条都是巡检：「巡检类只检查没修、执行类做完了能做的」，在主对话里接手，耗时的开后台任务或分身，不要把长活放回定时任务。
  - 执行会话的能力清单不列会被拒的工具（`spawn_subagent`、`stop_all_work`、改计划的 `routine_*`），`routine_list` 的说明换成只读口径（`ROUTINE_SESSION_CAPABILITY_VIEW`）。
- **上一次跟进还在进行时不重复叫醒**（只对计划自动触发）：同计划最近一次叫醒的 input 还排队 / 在跑，或那一轮 `assign_task` / `spawn_subagent` 派出的活还没终态 → 新巡检照跑、写历史，但不发卡片、不叫醒，运行行记 `followup_suppressed_by`，回执改 `waived`。主对话在和用户聊别的不算在进行；读不到状态按「不在进行」处理。
- 叫醒之后主对话只想了一下、没写正文时，时间线不留空气泡（只有空白的正文按空处理；流式占位气泡不受影响）。

---

### 2.4 并发与错过（S-b / D151）

**同一计划不重叠。** 上一次运行还在跑（`running_run_id` 非空）时，它的下一个档位到点了：**落一行 `status: 'skipped'` / `skip_reason: 'overlap'`**，然后把 `next_run_at` 推到下一档。不建 worker、不投卡片、不加 `run_count`、不动 `consecutive_failures` / `last_status` / `running_run_id`。只记当前这一个 `next_run_at` —— 中间没单独存下来的档不逐条补记（库里每个计划只有一个 `next_run_at`，凭空补行就是编造）。

**全局同时最多 3 个在跑**（`MAX_CONCURRENT_SCHEDULED_RUNS`，计数是 `scheduled_tasks.running_run_id IS NOT NULL` 的全局行数）。到期列表按 `next_run_at ASC, id ASC` 排；满了时剩下的到期计划**不启动、不写行、不改 `next_run_at`**，下一个 ≤30 秒的切片再看。手动「立即运行」不排队：满员直接返回「当前已有 3 个定时任务在跑，这次没有启动。」；本计划自己还在跑时仍是原来那句「正在执行中，请等待当前运行完成或先停止」。

**停机错过**沿用 15 分钟（`RESTART_CATCHUP_GRACE_MS`），但现在**留下历史**：`cron` / `every` 过期超过 15 分钟 → 不补跑，一行 `status: 'skipped'` / `skip_reason: 'restart-miss'`（`scheduled_at` = 那个过期的 `next_run_at`），然后 `next_run_at` 拨到未来；以内 → 补跑一次，`scheduled_at` 是那个过期的 `next_run_at`（不是 `Date.now()`）。`at` 不吃这 15 分钟，多晚都补跑一次。`reconcileScheduledTasks()` 先收口「跑了一半被重启打断」（标 `failed` 并按 `deliver` 投递），再处理过期，所以同一行不会既算重叠又算错过；跑两遍是幂等的。

**幂等键是 `(schedule_id, scheduled_at)`**，不是 `requestId`。部分唯一索引 `idx_scheduled_task_runs_slot ON (schedule_id, scheduled_at) WHERE scheduled_at IS NOT NULL`：计划触发认领自己的 `next_run_at`，手动触发写 `NULL`（不进索引，每次新行）。认领在一个 `BEGIN IMMEDIATE` 里完成（插 `running` 行 + 推进 `next_run_at` + 拿 `running_run_id`）；撞上同一槽位时**不再 `createTask`**，若 `next_run_at` 仍指着这个槽就只推进它，沿用已有的那一行。`requestId` 只挂在提交上：`sched-exec:<runId>`（执行会话的 input）、`sched-report:<runId>`（主 DM 的 write）、`sched-notify:<runId>`（叫醒 input）。

---

## 3. 数据模型与核心模块

### 3.1 SQLite 表结构（`src/db.ts`）

存储在 `bot.db` 中，包含两张表与三个索引：

- **`scheduled_tasks`**：每个 Bot 的定时计划主表
  - 归属与定义：`id`（`st_xxxxxxxx`）、`bot_id`、`title`、`prompt`、`created_by`（`'user' | 'bot'`）
  - 调度规格：`kind`（`'cron' | 'every' | 'at'`）、`cron_expr`、`every_ms`、`at_ms`、`timezone`（IANA 时区）
  - 投递：`deliver`（`'card' | 'wake'`，`TEXT NOT NULL DEFAULT 'wake'`；`create()` 写 `card`，旧行因此保持 wake）
  - 上下文：`context`（`'fresh' | 'continue'`，`TEXT NOT NULL DEFAULT 'fresh'`，S-e / D181）。列新增之前的每一行都是 `fresh`——那正是它们一直以来的行为（每次一个新 routine 会话）
  - 运行态与统计：`enabled`、`delete_after_run`、`running_run_id`、`runtime_task_id`、`next_run_at`、`last_run_at`、`last_status`、`last_result`、`last_error`、`run_count`、`consecutive_failures`
  - 读出时由 `BotDb` 统一附带服务端计算好的中文人类可读摘要 `scheduleSummary`（如 `工作日 09:30`、`每 30 分钟`、`单次 · 2026-11-08 09:00`）。
- **`scheduled_task_runs`**：每次触发的执行历史与通知审计表
  - `id`（`sr_xxxxxxxx`）、`schedule_id`、`bot_id`、`trigger`（`'scheduled' | 'manual'`）、`status`（`'running' | 'completed' | 'failed' | 'cancelled' | 'timeout' | 'skipped'`）
  - `worker_conversation_id`（独立执行会话 ID，供侧边栏弹窗回看完整工具调用与思考轨迹）
  - `started_at`、`completed_at`、`turns`、`cost`、`result`、`error`
  - **`scheduled_at`**：这次认领的槽位（被认领的 `next_run_at`）；手动触发为 `NULL`。与 `schedule_id` 组成幂等键（部分唯一索引 `idx_scheduled_task_runs_slot`）
  - `skip_reason`：只有 `skipped` 才有值，`'overlap' | 'restart-miss'`
  - **`notified_at`**：卡片成功落进所属 Bot 主对话的确切时间戳（未通知为 `null`，启动对账据此补发漏掉的崩溃通知）。
  - `woken_at`：叫醒 input 被接收的时间；只有 `wake` 投递或手动「让它跟进」才会写。
  - 保留策略：`Platform.applyRetention()` 启动时自动调用 `pruneScheduledTaskRuns(50, 2000)`，每个定时任务保留最近 50 条终态记录、全库上限 2000 条。

### 3.2 零依赖 Cron 与时区引擎（`src/domain/cron.ts`）

- 支持完整 5 段 POSIX Cron（`分 时 日 月 周`）：通配 `*`、步长 `*/n` 与 `a-b/n`、区间 `a-b`、列表 `a,b,c`、月份缩写 `JAN-DEC`、星期缩写 `SUN-SAT`（兼容 `0` 与 `7` 均表示周日，以及 `1-7`），以及 `@yearly` / `@monthly` / `@weekly` / `@daily` / `@hourly` / `@weekdays` 宏。
- 日历合法性校验：在创建阶段直接拒绝永远不存在的日期（如 `0 0 31 2 *` = 2 月 31 日、`0 0 31 4 *` = 4 月 31 日），同时保留闰年 `0 0 29 2 *`（5 年窗口内自动定位下一个闰年 2 月 29 日）。
- POSIX 日/周并集语义：当 `dayOfMonth` 与 `dayOfWeek` 同时非 `*` 时，严格按 Vixie Cron 标准取 `OR` 匹配。
- DST 安全的 IANA 时区推算：基于原生 `Intl.DateTimeFormat` 缓存实例逐级跳跃搜索（不依赖任何第三方 npm 包，兼容 Safari / Node 全环境），在夏令时 23 小时切换日保守步进，绝不跳过目标分钟。

### 3.3 Bot 自管理工具（`src/plugins/schedule.ts`）

内置 `alwaysOn: true` 插件 `schedule`，为每个 Bot 提供 9 个专属工具 `routine_*`（S-g / D183）。改名之前是一个单入口工具
`schedule_task`（`action` 参数分派），两者一一对应、能力不丢：

| 旧 `schedule_task` action | 现在 | 说明 |
|---|---|---|
| `list` | `routine_list`（**常驻**） | 列出当前 Bot 的所有定时任务、下次触发时间与上次状态 |
| `create` | `routine_create`（延迟） | 创建 `cron` / `every` / `at` / `watch` 计划（带 `context`：`fresh` / `continue`） |
| `update` | `routine_update`（延迟） | 修改名称、Prompt、计划表达式、时区或启用状态 |
| `pause` / `resume` | `routine_pause` / `routine_resume`（延迟） | 暂停与恢复自动调度 |
| `run` | `routine_run_now`（延迟） | 立即在后台独立会话执行一次 |
| `runs` | `routine_history`（延迟） | 查询某个计划最近 10 次运行结果与主对话通知状态 |
| `cancel_run` | `routine_cancel_run`（延迟） | 中止当前正在运行的实例 |
| `delete` | `routine_delete`（延迟） | 删除定时任务 |

- **除 `routine_list` 外全部 `deferred: true`**（P-d / D174）：它们不进当轮请求体，模型先 `tool_search`（如「暂停定时」→
  `routine_pause`）载入，下一轮才可见。`routine_list` 常驻，是因为内核提示词的「定时任务」能力行点了它的名——
  点过名的工具不许延迟（`test/prompt-resident-tools.test.ts`）。
- **严格按 Bot 隔离**：通过 `services.whoIs(conversationId)` 自动绑定当前会话所属 `bot.id`，工具参数中**不提供 `botId` 字段**——任何 Bot 在结构上都不可能查看、暂停、触发或删除其他 Bot 的定时任务。
- **免审批直通**：`routine_*` 仅操作当前 Bot 自己的计划表（与 `todo_write` 同级），不产生外部副作用审批弹窗；而定时任务真正执行时在 worker 会话里调用的 `shell` / `fs` / `web` 工具，仍完整遵循当前的安全策略。

---

## 4. Bot Chat 侧边栏与前端可视化设计

围绕「在 Bot Chat 侧边栏清晰准确地看到定时任务」的要求，前端在四处协同呈现（前三处由 `/api/events` 的 `schedule` SSE 事件实时驱动、零轮询；第四处是设置里的全局总表，打开时的一快照 + 手动刷新）：

1. **右侧检查器侧边栏（`RightTaskPanel` → `ScheduledTasksSection`）**
   - 宽屏桌面端默认展开（折叠状态持久化在 `localStorage`），严格过滤当前选中的 `activeBot`。
   - 区块头部实时展示状态徽章（如 `1 执行中` 蓝色脉冲徽章，或 `2/3 启用` 计数徽章）以及当前 Bot 最近一次即将触发的相对倒计时（每 30 秒自动刷新，如 `最近触发：12 分钟后（11-07 19:30）`）。
   - 每张定时任务卡片清晰展示：
     - 任务标题、`Bot 自建` 标识、实时运行态徽章（`执行中` / `启用中` / `已暂停` / `单次已执行`）；
     - 服务端结构化摘要 `scheduleSummary` + 原始 Cron 表达式 + IANA 时区；
     - **下次触发精确时间与倒计时**、**上次执行时间与结果状态**（完成 / 失败 / 超时 / 已中止）及累计执行次数；
     - 一键操作栏：`运行` / `停止`、`暂停` / `恢复`、`历史运行记录`（打开 `ScheduleRunsDialog` 查看每次运行的通知时间戳与独立 worker 会话完整日志）、`编辑`（打开 `ScheduleTaskModal`）、`删除`（带 `ConfirmDialog` 二次确认）。
     - `ScheduleRunsDialog` 里 `skipped` 单独一个灰色的「跳过」徽标（**不要**落到「执行失败」），并带原因：`overlap` →「上一次还在跑，这次跳过」、`restart-miss` →「停机超过 15 分钟，这次不补跑」、未知 →「这次跳过」；时间列优先显示 `scheduledAt`（那才是「这次该跑的时间」）。
2. **聊天区顶栏快捷入口（`ChatArea`）**
   - 顶栏常驻 `定时` 胶囊按钮（带启用数 / 执行中脉冲指示），无论右侧栏是否折叠，一眼可见当前 Bot 的定时任务数量，点击即展开右侧检查器并自动定位到「定时任务」区块。
3. **左侧智能体列表侧边栏（`Sidebar`）**
   - 顶部当前焦点 Bot 卡片下方显示 `定时任务 · X 启用 / 执行中` 状态胶囊；
   - 列表中拥有启用或执行中定时任务的 Bot 行显示紧凑 `CalendarClock` 计数徽章，悬停 Tooltip 预览任务清单，点击直接切换到该 Bot 并展开右侧定时任务面板。
4. **主对话流结构化汇报卡片（`entry.role === 'scheduled-report'`）**
   - **标题**：`{计划名} · {M月D日 HH:mm}`，时间用 `runAt`（没有则用 `ts`），按计划时区格式化；不写「定时任务：」前缀，不写「今天 / 明天」（服务器时区不可靠）。
   - **状态词**：`completed` 已完成 / `failed` 没完成 / `timeout` 超时 / `cancelled` 已停止；失败与超时红边。
   - **正文**：默认前 8 行（按 `\n` 切，空行算一行）纯文本；超过才有「展开剩余」，展开后整篇走 `MessageRenderer`。
   - **送达**：`deliver: 'card'` →「直接送到聊天」；`'wake'` →「送到聊天并让 Bot 跟进」；**旧 entry 没有 `deliver`**：这一行与跟进按钮都不渲染。
   - **跟进按钮**：仅 `deliver === 'card'` 且 `completed` 且正文非空；点下去调 `POST /api/schedules/:id/runs/:runId/follow`，成功变「已让 Bot 跟进」不可再点，失败变「没能让它跟进 · 重试」。
   - **归并**（只在渲染层，不改 entry、不改未读）：时间线上同一 `scheduleId` 的可见卡片，中间只隔着 `tool` / `divider` 时收成一叠；头是最后一条（最大 `seq`），用它的状态与正文；展开后较早的每条一行（`{时间} · {状态词} · {首行最多 40 字}`），标题「此前 N 次」；夹了 `user` / `assistant` / `bot-message` / `note` / `task-card` 就断开。纯函数在 `web/src/lib/scheduled-report-stack.ts`。
   - 「执行记录」按钮保留，一键打开本次 `ScheduleRunsDialog` 执行轨迹。
5. **设置 · 「定时任务」页签（全局总表，R-09 / D199）**
   - 跨 Bot 的一张表：`GET /api/schedules`（不带 `botId` = 全部），Bot 名由设置弹窗已有的 `/api/bots` 带下来。
   - 每条：标题 / Bot / `scheduleSummary`（cron 再露表达式）/ 状态 / 下次触发 / 上次执行 / 累计次数 / 送达方式（只读）。
   - 三条动作各只发一次请求：暂停 / 恢复 = `PATCH /api/schedules/:id`（`enabled: false / true`），立即运行 = `POST …/run`；返回的行就地并回列表，不重拉。**已暂停的那张按钮写「恢复」**。
   - 送达方式**不给控件**：`PATCH` 的 patch 类型（`ScheduleDraft`）里没有 `deliver`，创建时固定 `'card'`。
   - 运行记录（`GET …/runs?limit=30`）**只在展开时拉**：进页面 0 条、收起不拉、已拉过的不重拉。策略在 `web/src/lib/scheduleTab.ts` 的 `createScheduleTabStore`（可单测；**不要**放进 `lib/scheduleRun.ts` —— 那个文件在入口 chunk 里），页面是独立的懒加载 chunk（`web/src/features/settings/ScheduleTab.tsx`，3.3 KiB gz）。

---

## 5. REST API 与测试覆盖

### 5.1 REST 路由（`src/routes/schedules.ts`）

| 方法与路径 | 说明 |
|---|---|
| `GET /api/bootstrap` | 附带返回 `schedules: ScheduledTask[]` 与服务端 `defaultTimezone` |
| `GET /api/schedules?botId=<id>` | 查询全部或指定 Bot 的定时任务列表 |
| `GET /api/schedules/:id` | 获取单个定时任务详情 |
| `POST /api/schedules` | 为指定 Bot 创建定时任务（校验 Cron/间隔/时区/未来时间） |
| `PATCH /api/schedules/:id` | 修改标题、指令、调度参数或启停状态，自动重算 `nextRunAt` |
| `POST /api/schedules/:id/run` | 手动立即触发一次后台独立执行（含防重入校验） |
| `POST /api/schedules/:id/cancel` | 中止当前正在运行的执行实例 |
| `DELETE /api/schedules/:id` | 删除定时任务（若在跑先中止后台 runtime task） |
| `GET /api/schedules/:id/runs` | 获取该定时任务最近执行历史（含 `notifiedAt` 审计） |
| `GET /api/schedules/:id/runs/:runId/entries` | 读取该次运行对应的独立 worker 会话完整聊天与工具记录 |
| `POST /api/schedules/:id/runs/:runId/follow` | 「让它跟进」：把一条已经直投的运行补成一次叫醒（`sched-notify:<runId>` 幂等；静默运行 409） |

### 5.2 自动化测试（`test/`）

- `test/cron.test.ts`（7 条单测）：覆盖 5 段 Cron 语法、宏、`0/7` 周日、非法语法与 2 月 31 日拦截、跨时区与夏令时 `nextCronTimestamp` 推算、POSIX 日/周并集规则、中英文时长与相对时间解析、休眠恢复周期合并。
- `test/scheduler-cards.test.ts`（6 条，S-a）：卡片是 display-only（原始 entry 没有 `model`）、`deliver: 'card'` 不产生 assistant 回合、失败照样出卡、「让它跟进」两次只叫醒一轮且静默运行 409、回调 404 两种、**DM 正在长回合时卡片已经进转录且 abort 这一轮之后仍在一**、`deliver`/`runAt` 之前的老 entry 仍然投影成同一张卡。
- `test/scheduler-concurrency.test.ts`（6 条，S-b）：上一次还在跑 → 一行 `skipped`/`overlap`（不建 worker、不动 `run_count`/`last_status`/`running_run_id`、`next_run_at` 推走、不重复记）；错过超过 15 分钟 → `restart-miss` 且不补跑（两次 reconcile 一行）；grace 以内 → 补跑一次且 `scheduled_at` 是过期的那个 `next_run_at`；`at` 不吃 grace；同一槽位认领两次只有一行 run / 一个 harness 任务；4 个同时到期时同时 `running` ≤ 3，第 4 个不写行不改 `next_run_at`、有空位后再跑，满员手动触发 400 且不新增 run。
- `test/scheduler.test.ts`（端到端集成测试，本地 Fake OpenAI HTTP 探针）：
  1. 多 Bot 创建、`/api/bootstrap` 返回、`routine_*` 严格跨 Bot 隔离（Alpha 无法读/停/删 Beta 的任务）与启停恢复；
  2. 到点自动调度 → 独立 worker 会话执行 → `notifiedAt` 落盘 → 所属 Bot 主对话收到 `scheduled-report` 条目（该用例显式 `deliver: 'card'`，**不**叫醒；新计划默认 `if_needed` 见 `test/routine-notify.test.ts`）；另一条显式 `deliver: 'wake'` 的用例才断言模型被叫醒、且时间线上仍只有一张卡；worker 会话记录可查；
  3. 模型执行失败场景 → 状态记为 `failed`、`consecutiveFailures` 累加，且**主对话同样收到失败通知**（绝不静默失败）；
  4. 防重叠运行守卫（运行中二次触发返回 400）与 `POST /api/schedules/:id/cancel` 实时中止；
  5. `sched:` worker 会话内部调用 `routine_create` 的防递归守卫（允许 `routine_list`，拦截 `routine_create`）；
  6. 启动对账 `reconcileScheduledTasks()` 回收崩溃残留运行并补发主对话通知、跳过陈旧过期周期，以及删除 Bot 时级联清理全部定时任务。
