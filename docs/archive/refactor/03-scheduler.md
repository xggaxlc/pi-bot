# 03 · 核心三：定时任务系统

> 代码基线 `b59d744`。【事实】=读代码验证；【推断】=未运行验证；【待测】=需实测。
> 修订 r1：全部停止与 routine 的关系见 §3.2（依据 [review-response-r1.md](review-response-r1.md) R3-3、R4-A）。

## 0. 结论

1. **执行模型已经正确，保留**：每次触发 = 一个 `app.scheduled_run` 持久任务（挂在 DM 下、`background: true`）+ 一个新建即归档的 worker 会话；`requestId` 幂等（`sched-exec:` / `sched-notify:`）；静默语义（空/`[SILENT]`，D122）；派活回执改投 DM（D121）。这些都是对的。
2. **最大的体验问题是“结果送达 = 再跑一轮模型”**：`notifyOwningBot` 用 `type:'input'` 叫醒 DM（scheduler.ts:850-878），等于每次非静默运行**花两次模型调用**，且 DM 忙时排在用户消息后面、可能被“全部停止”撤回。建议默认改为**展示型卡片直投 + 可选唤醒**（用户决策 C3-1）。
3. **最大的稳定问题是“定时器在进程里，超时不落盘”**：调度靠进程内 `setTimeout` 30 秒切片（scheduler.ts:38、229-259）+ 重启对账（707-801）；单次运行超时用 `runtime.setTimer`（约 1116 行），重启后从零计时【事实】。pi-durable 提供持久的 `sleepUntil`，应迁过去。
4. **能力缺口**：只有 cron/every/at（domain/cron.ts:11），没有“事件触发 / 条件满足才通知”（`let me know when`）；没有全局并发上限（只有“同一计划不重叠”）【事实】。
5. **可维护**：`scheduler.ts` 1246 行，调度、执行、对账、通知、格式化全在一个类里；运行状态在 `scheduled_tasks.running_run_id` 和 `scheduled_task_runs.status` 两处，靠对账修齐。

---

## 1. 现状

### 1.1 数据模型【事实】

- `scheduled_tasks`（db.ts:98-124）：`schedule_kind/cron_expr/every_ms/at_ms/timezone`、`enabled`、`delete_after_run`、`running_run_id`、`runtime_task_id`、`next_run_at`、`last_*`、`run_count`、`consecutive_failures`、`created_by`。索引 `(enabled, next_run_at)`。
- `scheduled_task_runs`（db.ts:126-143）：`status`、`worker_conversation_id`、`runtime_task_id`、`result/error`、`notified_at`。按 D43 保留策略裁剪（只在启动时，platform.ts:540）。

### 1.2 一次触发的全流程

```mermaid
sequenceDiagram
  participant L as 进程内定时器(30s 切片)
  participant S as Scheduler.tick
  participant H as Harness
  participant W as worker 会话(新建)
  participant D as Bot DM
  L->>S: armTimer 到点
  S->>S: launchRun：先推进 next_run_at、写 run 行、锁 running_run_id
  S->>H: createTask(app.scheduled_run, owner=DM, background)
  H->>W: open：createTaskWorkerConversation + subscribe
  H->>W: run：submit(input, requestId=sched-exec:runId)
  Note over H: runtime.setTimer(timeoutMin) 内存计时
  W-->>H: settled / 超时 abortConversation
  H->>S: finalizeRun：写 run 行、更新 schedule
  alt 非静默
    S->>D: submit(type input, followUp, requestId=sched-notify:runId) + app.scheduled-report 卡片
    Note over D: DM 再跑一轮模型“向用户汇报”
  end
  S->>W: archiveThread + unsubscribe
```

### 1.3 工具与界面【事实】

- `schedule_task` 工具（plugins/schedule.ts，319 行）：list/create/update/pause/resume/delete/run/history 一个工具多 action；在定时执行会话里禁止再建定时任务、禁止 `spawn_subagent`（scheduled-tasks.md:74）。
- Web：定时任务面板 + DM 里 `app.scheduled-report` 卡片。

---

## 2. 问题

### 2.1 体验

| # | 问题 | 证据 |
|---|---|---|
| E1 | **每次汇报多一次模型调用**，而且 Bot 的“转述”可能改写/截断原结果 | notifyOwningBot 的 prompt：“请基于上述结果向用户简要汇报”（scheduler.ts:842） |
| E2 | **送达会被打断**：DM 正在长回合时 followUp 排队；用户点“停止”会撤回排队输入（pi-durable `abort` 语义），汇报丢失但 `notified_at` 已写 | `notifiedAt` 在 submit 后立即写（scheduler.ts:880-884）【推断：被撤回时没有补投】 |
| E3 | **没有事件 / 条件触发**：“GitHub 有新 PR 时告诉我”“价格低于 X 时提醒”只能写成每 N 分钟轮询 + 让模型自己判断是否 `[SILENT]` | ScheduleKind 只有三种（cron.ts:11） |
| E4 | **执行会话无主对话上下文**：每次新会话，只拿到 `title + prompt + 当前时间`（scheduler.ts:1080-1094）；“继续昨天那份周报的格式”做不到，除非写进 prompt 或记忆 | 【事实】 |
| E5 | **时区默认取服务器**：未指定时用服务器进程的 `Intl…resolvedOptions().timeZone`，失败回退 UTC；与用户所在时区无关（用户所在时区可能与服务器不同；生产实例与开发/QA 实例所在机器的系统时区本次均未核实，机器见 `AGENTS.local.md`） | domain/cron.ts:79-87；server.ts:80【事实】。目标：Bot/用户设置里存“用户时区”，作为默认 |

### 2.2 性能与稳定

| # | 问题 | 证据 |
|---|---|---|
| S1 | **调度不持久**：下次触发时间在 SQL，但“叫醒”靠进程 `setTimeout`；重启后靠对账 + 15 分钟追补窗口（`RESTART_CATCHUP_GRACE_MS`，scheduler.ts:40），超过窗口的错过一律跳过 | 【事实】 |
| S2 | **单次运行超时不持久**：`runtime.setTimer` 是进程内计时；重启后重新计满 `timeoutMin` | 【事实】约 scheduler.ts:1116-1131 |
| S3 | **双状态源**：`running_run_id`（计划行）与 run 行 `status`、pi-durable 任务状态三处；`reconcile` 发现任务不活就标失败（707-801） | 【事实】 |
| S4 | **无全局并发上限**：同一时刻 N 个计划到点 → N 个后台任务 + N 个 worker 会话同时调模型 | tick 只保证同一计划不重叠（scheduler.ts:546-589）【事实】 |
| S5 | worker 会话每次新建并归档，`app.thread` 索引文档与 runtime.db 会话永不清理 | AppThreadIndex 不裁剪（见 01）；applyRetention 不碰会话（platform.ts:2402-2445）【事实】；增长速度【待测：`SELECT COUNT(*)` 按 kind=task 且 title 前缀 `[定时]` 统计】 |

### 2.3 可维护

| # | 问题 | 证据 |
|---|---|---|
| M1 | `scheduler.ts` 1246 行单类 | 【事实】 |
| M2 | `schedule_task` 一个工具 9 个 action，参数是所有 action 的并集，模型易填错 | plugins/schedule.ts:8-20 |
| M3 | 定时运行的状态机与工单、分身各写一套（见 01 §2.3） | 【事实】 |

---

## 3. 目标设计

### 3.1 概念：Routine（对标 Grok 的 routine）

| 字段 | 说明 |
|---|---|
| `trigger` | `cron` / `every` / `at`（现有）+ **`watch`**（新：每 N 分钟跑一个**便宜的检查**，只有检查返回“有变化”才跑主任务） |
| `deliver` | **`card`（默认，新）**：结果原文作为 `app.scheduled-report` 展示型 entry 直接写入 DM（`write`，不叫醒模型）；**`wake`**（现行为）：卡片 + 叫醒 Bot 跟进；**`silent-unless-failed`** |
| `context` | `fresh`（默认，现行为）/ `continue`：复用同一个“routine 会话”跨次累积（受压缩管理），适合周报类 |
| `timeoutMin`、`maxConcurrent`（全局） | 超时落盘；全局并发默认 3【建议值，待测后定】 |

> `watch` 的检查器：第一期只做“同一 prompt 的低成本模型（或指定 skill 脚本）返回 `[SILENT]` 即止”，等价现状但把“检查”和“汇报”拆开计费；第二期再接外部事件（webhook / MCP 通知）。事件源目录不在本期范围。

### 3.2 执行：全部交给 pi-durable

```
app.routine（每个 routine 一个长生命周期任务，owner = Bot DM，background）
  phase wait:   sleepUntil(next_run_at)            ← 持久，重启无需对账
  phase launch: createTask(app.work kind=routine_run, deadline_at 落盘)  ← 并发闸门在这里
  phase settle: 等子任务 → 计算下次 → 回到 wait
```

- **调度器进程定时器整体删除**：`armTimer/tick/reconcile/RESTART_CATCHUP` 由 `sleepUntil` 天然替代；错过策略（追补一次 / 跳过）作为 `app.routine` 的确定性逻辑，在 wait 醒来时按 `now - due` 判断，保持现有 15 分钟语义。
- 单次运行 = 01 提出的通用 `app.work`（kind=`routine_run`），超时用 `deadline_at` 持久化，`sleepUntil(deadline)` 与“等子会话结束”竞争。
- `pause` = 取消 `app.routine` 任务并置 `enabled=0`；`resume` = 重新创建。删除同理。手动“立即运行”= 直接创建一个 `routine_run` 子任务。
- **owner 与“全部停止”（C1-1，r1 修订）**：`app.routine` 的 owner **保持 Bot DM**。“全部停止”按工作树显式逐项取消，并跳过 routine_run（01 §3.6），所以不需要专用锚点会话，r1 以前写的 `routine-anchor` 方案作废。注意：DM 的整树 `abort({background:true})` 确实会到达 routine（scheduler.ts:658-663 同样是 `background:true`），因此任何代码路径都**不应**对 DM 调整树 abort，除非 C1-1 改选“连带停”。
- SQL `scheduled_tasks` 保留为**配置 + 投影**（列表、UI），运行状态以 work_items/任务为准（“harness 先，投影后”）。

### 3.3 送达

```mermaid
flowchart LR
  R["routine_run 结束"] --> Q{"结果"}
  Q -->|"空 / [SILENT] 且成功"| N["只记历史"]
  Q -->|"失败"| C1["DM 写入卡片（write）+ 标红"]
  Q -->|"有内容 & deliver=card"| C2["DM 写入卡片（write）"]
  Q -->|"有内容 & deliver=wake"| C3["卡片 + input 叫醒 Bot（现行为）"]
  C1 & C2 & C3 --> L["delivery ledger 记一行（见 01 C1-h）"]
```

- `write` 型卡片不被 `abort` 撤回，送达确定；`notified_at` 只在 entry 已提交后写。
- 卡片上提供“让 Bot 跟进”按钮（= 手动转 wake），把“要不要花第二次模型调用”交给用户。

### 3.4 工具形态

拆为窄工具（配合 05/04 的 deferred tools，只有 `routine_list` 常驻）：

| 工具 | 说明 |
|---|---|
| `routine_create(title, prompt, schedule, deliver?, context?)` | `schedule` 接受 `"每天 9:00"` 之外的结构化字段（沿用 `ScheduleDraft`） |
| `routine_update(id, patch)` / `routine_pause(id)` / `routine_resume(id)` / `routine_delete(id)` | |
| `routine_run_now(id)` / `routine_history(id, limit)` | |
| `routine_list()` | 常驻 |

旧 `schedule_task` 保留一个版本作为别名后删除（同一 PR 内完成迁移的话不留，见 §4）。

---

## 4. 迁移步骤

| PR | 内容 | 数据迁移 | 回滚 | 生产升级影响 |
|---|---|---|---|---|
| S-a | 全局并发闸门（launchRun 前检查 `countRunning` 全局值，超限推迟到下个切片）+ worker 会话纳入保留策略 | 无 | 回退 | 高峰时运行可能延后 |
| S-b | `deliver` 字段（默认 `card`）+ 卡片直投 + `notified_at` 提交后写 + “让 Bot 跟进”按钮 | `ALTER TABLE scheduled_tasks ADD deliver TEXT DEFAULT 'card'` ；**现有计划设为 `wake` 保持原行为**，新建默认 `card` | 回退代码后列被忽略 | 用户可见：新 routine 汇报不再经 Bot 转述 |
| S-c | 运行超时持久化（`deadline_at` 写进 checkpoint，`sleepUntil` 竞争） | `app.scheduled_run` v2 + `migrate`（v1 无 deadline → 以 `started_at + timeoutMin` 补） | 回退需保留 v2 定义（旧代码多半不认识 v2 任务）→ **回滚 = 再发一个兼容 v2 的修复**，不能简单 revert【推断：work.ts 注释称迁移失败的任务会被判 `blocked`；旧代码遇到新版本任务的行为待测】 | 无 |
| S-d | `app.routine` 长任务替代进程定时器；启动迁移：为每个 `enabled=1` 计划创建 `app.routine` | 一次性：按 SQL 行建任务，幂等键 `routine:<id>` | 关开关 `scheduler.engine=legacy` 回到旧定时器（与 AGENTS.md 红线「不留兼容层」冲突，是否允许这一个过渡开关、下一版本即删 → **需拍板 C3-2**；不允许则回滚 = 恢复备份 + 回退代码） | 升级瞬间正在运行的 run 照旧完成；不重复触发（`requestId` 幂等） |
| S-e | `context=continue` routine 会话 | 无 | 回退 | 新能力 |
| S-f | `watch` 触发器（第一期：便宜检查 + 主任务） | 无 | 回退 | 新能力 |
| S-g | 工具拆分 `routine_*` + 删除 `schedule_task` | 无 | 回退 | 工具描述变化（提示词） |
| S-h | `scheduler.ts` 拆分：`routine-task.ts`（pi-durable 任务）/ `routine-service.ts`（CRUD + 投影）/ `routine-delivery.ts` | 无 | 回退 | 无 |

依赖：S-a、S-b 先做（Phase 1，纯体验收益）；S-c 依赖 01 的 `app.work`（或先在 `app.scheduled_run` 内单独做）；S-d 依赖 S-c；S-h 最后。

---

## 5. 风险与取舍

1. **卡片直投 vs 唤醒**：直投省一次模型调用、送达确定，但失去“Bot 结合上下文点评”。用默认 `card` + 一键跟进折中；**现有计划保持 `wake`**，不改变用户已习惯的行为（需用户拍板 C3-1）。
2. **每个 routine 一个长任务**：任务数 = 启用的计划数（通常几十个），pi-durable `sleepUntil` 不占进程资源【推断：依据 pi-durable 定时器在存储层持久化；待测 100 个 sleeping 任务的启动耗时】。
3. **任务版本不可回退**：S-c/S-d 上线前必须在测试数据目录上跑一次“升级 → 重启 → 再升级”。
4. **`continue` 上下文**会让 routine 会话变长、成本上升；靠 pi-durable 自动压缩，默认不开。
5. **不做**：分布式调度、多进程抢锁（单进程 + runtime-lock 已保证）。

---

## 6. 验收标准

| 项 | 标准 | 测试 |
|---|---|---|
| 持久调度 | 计划到点前杀进程，到点后 1 分钟内重启：触发 1 次且仅 1 次 | `test/routine-durable.test.ts`（fake clock + 重建 Harness） |
| 超时持久 | timeoutMin=1，运行 30 秒时重启：总时长 ≤ 1 分钟 + 一个切片后判超时 | `test/routine-timeout-restart.test.ts` |
| 送达 | deliver=card：DM 多 1 条 `app.scheduled-report`，DM 无新 model run；DM 正在长回合时同样立刻可见 | 扩展 `test/scheduler*.test.ts` |
| 停止不丢汇报 | DM 执行 abort 后，已完成 run 的卡片仍在 | 同上 |
| 并发闸门 | 10 个计划同一分钟到点，同时运行数 ≤ maxConcurrent，最终全部执行 | `test/routine-concurrency.test.ts` |
| 兼容 | 升级前已存在的计划 deliver=wake，行为与现在一致（快照测试 notify prompt） | 迁移测试 |
| 静默 | 空 / `[SILENT]` / `[silent]` 均不投递（保留现有 C3/D122 测试） | 现有测试 |
