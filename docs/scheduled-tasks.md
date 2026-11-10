# Bot 定时任务（Scheduled Tasks）调研与实现文档

> 对应需求：`docs/TODO.md` #8、决策记录 `docs/archive/decisions-history.md` **D62**。
> 核心目标：
> 1. **每个 Bot 拥有独立隔离的定时任务**（支持自然语言让 Bot 自建/自管，也支持用户在界面直接创建与管理）；
> 2. **每次执行完毕（成功 / 失败 / 超时）必须可靠通知并唤醒所属 Bot 的主对话**；
> 3. **在 Bot Chat 侧边栏清晰、准确、实时地展示该 Bot 的所有定时任务状态、下次触发倒计时、上次结果与执行日志**。

---

## 1. 开源方案调研与取舍

在设计阶段，我们对标调研了当前主流开源智能体应用 **NousResearch/hermes-agent** 与 **OpenClaw（OpenBot 生态）** 的定时任务实现：

| 维度 | NousResearch / Hermes Agent | OpenClaw / OpenBot | pi-bot 落地方案 |
|---|---|---|---|
| **调度模型** | `cron` 表达式、`every Xm/Xh` 间隔、`once` 单次时间 | 联合类型 `cron`（带 IANA 时区）/ `every`（毫秒间隔）/ `at`（单次时间戳） | 零依赖实现三态模型：`cron`（5 段 POSIX + `@daily`/`@weekdays` 宏 + IANA 时区）+ `every`（`>= 60s`）+ `at`（单次触发，可选 `deleteAfterRun`） |
| **执行上下文** | 每次触发启动全新独立 Agent Session，不污染主聊天历史 | `sessionTarget: 'isolated'` 独立会话运行，避免撑爆主对话上下文窗口 | 复用 `pi-durable` 的后台任务基础设施（`app.scheduled_run`，`background: true`），每次触发创建归属该运行实例的独立 worker 会话（`sched:<scheduleId>`），跑完自动归档 |
| **完成通知（核心）** | 通过 `deliver` 适配器把最终输出发回源平台会话（Telegram/CLI 等），但仅作静态消息投递 | `delivery.mode = 'announce'`，把子会话产出回传给主会话并唤醒主 Agent 汇报 | **强制主对话唤醒投递（`notifyOwningBot`）**：无论 `completed` / `failed` / `timeout`，一律向所属 Bot 的 `ensureDmThread(botId)` 提交 `type: 'input'` + `whenBusy: 'followUp'` + 幂等 `requestId: sched-notify:<runId>`，写入结构化 `app.scheduled-report` 条目并唤醒当前 Bot |
| **防递归衍生** | 在定时子进程注入标记，禁止在定时执行期内再次调用 `cronjob` 创建新计划 | 隔离会话默认裁剪定时管理写权限 | `schedule_task` 工具内置会话级递归守卫：检测到 `thread.kind === 'task' && thread.taskId.startsWith('sched:')` 时仅放行只读 `list`/`runs`，拒绝一切新建/修改/触发/删除 |
| **防重入与休眠恢复** | 文件锁避免同一任务并发重入；重启重算未来时间 | `runningAtMs` 互斥锁 + 休眠唤醒后合并错过的周期（不补跑风暴） | `runningRunId` 互斥锁阻止并发重叠；`computeNextRunAt` 自动合并离线错过的周期；启动对账 `reconcileScheduledTasks()` 回收中断运行并补发失败通知，超过 15 分钟的陈旧周期自动跳到下一个未来时间点 |

---

## 2. 总体架构与执行流

```mermaid
sequenceDiagram
    participant U as 用户 / Bot 工具(schedule_task)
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
    S->>DB: 写入 runningRunId 互斥锁 + 推进下一轮 nextRunAt
    S->>H: tx.createTask(app.scheduled_run, { background: true, owner: DM })
    S-->>UI: SSE `schedule`（状态变为「执行中」）

    H->>W: [open 相] 创建独立 worker 会话并绑定 runtimeTaskId
    H->>W: [run 相] 提交任务 Prompt（受 runtime.taskTimeoutMin 墙钟保护）
    W-->>H: 模型独立执行工具链并产出结论（或报错/超时）

    H->>DB: [report 相] 更新 run 记录与任务统计 (lastStatus / runCount)
    H->>DM: notifyOwningBot: dm.submit(type:'input', whenBusy:'followUp', kind:'app.scheduled-report')
    H->>DB: 记录 notifiedAt 时间戳，归档 worker 会话
    S-->>UI: SSE `schedule` + `entries`（侧边栏更新上次结果，主对话展示报告卡片并唤醒 Bot）
```

### 2.1 为什么完成通知必须走 `type: 'input'` + `app.scheduled-report`？

1. **必须真正唤醒所属 Bot（遵循 D41）**：在 `pi-durable` 中，`write` 只追加记录而不会触发模型推理；只有 `type: 'input'` 才会让所属 Bot 真正感知「我的定时任务刚跑完了」，进而向用户汇报结论或在异常时主动采取跟进措施。
2. **绝不打断正在进行的用户对话**：统一使用 `whenBusy: 'followUp'`。若用户此刻正在和该 Bot 聊天，定时任务的汇报会排在当前回合之后平滑接入（且在 `sendUserMessage` 的 `interrupt` 分支中作为非派发系统输入被自动保留重放，不会被误撤回）。
3. **崩溃重放幂等（遵循 D42）**：通知使用确定性 `requestId = sched-notify:<runId>`，即便进程在 `report` 相中途崩溃重启，底座也会按 `requestId` 去重，绝不会向 Bot 重复投递两次通知。
4. **前后端结构化对齐（遵循 [`architecture/data-model.md`](architecture/data-model.md) 的 entry kinds）**：通知条目使用专属 `kind: 'app.scheduled-report'`（前端映射为 `role: 'scheduled-report'`），携带 `{ scheduleId, runId, title, scheduleSummary, status, trigger, workerConversationId, text, error, at }`，前端直接按结构化字段渲染卡片并关联运行日志，零正则文本猜测。

---

### 2.2 在 cron 里派活（`assign_task`）：回执回到 DM，而不是这次 run 的 worker 会话

定时任务的执行会话是**每轮新建、跑完即归档**的 `task` 会话（`sched:<scheduleId>`，`listThreads` 只列 dm），所以它不能当“派单方”：回执发过去没有读者。D121 起，cron 里调用 `assign_task` 时，看板行与 report 目标登记的是**该 Bot 的 DM**（`WorkService.receiptConversation`）：

- 子任务完成 → `[任务 #id 完成]` 投进 DM → 真正唤醒 Bot 主线程 → Bot 能看到结果并决定下一步；用户在 DM 里也看得到「自己派出去的任务回来了」。
- run 自己的执行不被扰动：它的 prompt、模型请求、会话仍是它自己的 worker 会话。
- **看板任务的**工单会话不受影响：回执进的是派单方 DM，不进执行方的工单会话（D131）。
- 反查取舍：cron 派出的行不再能靠 `fromConversationId` 区分是哪次 run 的，要追溯得看时间窗。这是有意的——run 的会话结束后没有读者，把它当归属只会制造僵尸收件人。
- `spawn_subagent` 在 cron 执行会话里会被拒绝（「定时任务的执行会话里不能再开分身」）。请在本轮做完，或用 `assign_task` 派给别的 Bot（回执回到该 Bot 的 DM，D121）。定时 run 自己的 `workerConversationId` 不变。

---

### 2.3 静默语义：空正文或 `[SILENT]` 就不投递（D122）

以前定时任务**没有办法表达「没事」**：模型写不出真正的空回复，只能写一句「（无内容——按约定静默）」，平台把这句当结果原样投递；或者正文纯空白 + 有 thinking 时留下一个空气泡。

现在的约定（`shouldDeliverRunResult`）：

| run 结局 | 是否投递到 DM |
| --- | --- |
| `completed` + 正文 trim 后为空 | **不投递** |
| `completed` + 正文（整条）为 `[SILENT]`（大小写不敏感） | **不投递** |
| `completed` + 任何其它正文 | 原样投递 |
| `failed` / `timeout` / `cancelled` | 一律投递（异常必须被看见） |

- run 记录照常写（`status`、`result`、`completedAt` 都在），执行历史可查；`notifiedAt` 保持 `null`，因为确实没通知。
- 没有兜底文案：空就是空，不再用「（定时任务执行完成，未返回正文）」凑一句话。
- 注入给 Bot 的执行提示直接教这个约定：没异常就不要输出任何内容；要显式声明就整条只写 `[SILENT]`；有结论/异常才写摘要。
- 前端不加特殊过滤：不投递就没有 entry，空气泡问题自然消失（同一件事不留两份真相）。

---

## 3. 数据模型与核心模块

### 3.1 SQLite 表结构（`src/db.ts`）

存储在 `bot.db` 中，包含两张表与三个索引：

- **`scheduled_tasks`**：每个 Bot 的定时计划主表
  - 归属与定义：`id`（`st_xxxxxxxx`）、`bot_id`、`title`、`prompt`、`created_by`（`'user' | 'bot'`）
  - 调度规格：`kind`（`'cron' | 'every' | 'at'`）、`cron_expr`、`every_ms`、`at_ms`、`timezone`（IANA 时区）
  - 运行态与统计：`enabled`、`delete_after_run`、`running_run_id`、`runtime_task_id`、`next_run_at`、`last_run_at`、`last_status`、`last_result`、`last_error`、`run_count`、`consecutive_failures`
  - 读出时由 `BotDb` 统一附带服务端计算好的中文人类可读摘要 `scheduleSummary`（如 `工作日 09:30`、`每 30 分钟`、`单次 · 2026-11-08 09:00`）。
- **`scheduled_task_runs`**：每次触发的执行历史与通知审计表
  - `id`（`sr_xxxxxxxx`）、`schedule_id`、`bot_id`、`trigger`（`'scheduled' | 'manual'`）、`status`（`'running' | 'completed' | 'failed' | 'cancelled' | 'timeout'`）
  - `worker_conversation_id`（独立执行会话 ID，供侧边栏弹窗回看完整工具调用与思考轨迹）
  - `started_at`、`completed_at`、`turns`、`cost`、`result`、`error`
  - **`notified_at`**：成功投递到所属 Bot 主对话的确切时间戳（未通知为 `null`，启动对账据此补发漏掉的崩溃通知）。
  - 保留策略：`Platform.applyRetention()` 启动时自动调用 `pruneScheduledTaskRuns(50, 2000)`，每个定时任务保留最近 50 条终态记录、全库上限 2000 条。

### 3.2 零依赖 Cron 与时区引擎（`src/domain/cron.ts`）

- 支持完整 5 段 POSIX Cron（`分 时 日 月 周`）：通配 `*`、步长 `*/n` 与 `a-b/n`、区间 `a-b`、列表 `a,b,c`、月份缩写 `JAN-DEC`、星期缩写 `SUN-SAT`（兼容 `0` 与 `7` 均表示周日，以及 `1-7`），以及 `@yearly` / `@monthly` / `@weekly` / `@daily` / `@hourly` / `@weekdays` 宏。
- 日历合法性校验：在创建阶段直接拒绝永远不存在的日期（如 `0 0 31 2 *` = 2 月 31 日、`0 0 31 4 *` = 4 月 31 日），同时保留闰年 `0 0 29 2 *`（5 年窗口内自动定位下一个闰年 2 月 29 日）。
- POSIX 日/周并集语义：当 `dayOfMonth` 与 `dayOfWeek` 同时非 `*` 时，严格按 Vixie Cron 标准取 `OR` 匹配。
- DST 安全的 IANA 时区推算：基于原生 `Intl.DateTimeFormat` 缓存实例逐级跳跃搜索（不依赖任何第三方 npm 包，兼容 Safari / Node 全环境），在夏令时 23 小时切换日保守步进，绝不跳过目标分钟。

### 3.3 Bot 自管理工具（`src/plugins/schedule.ts`）

内置 `alwaysOn: true` 插件 `schedule`，为每个 Bot 提供专属工具 `schedule_task`：

- **严格按 Bot 隔离**：通过 `services.whoIs(conversationId)` 自动绑定当前会话所属 `bot.id`，工具参数中**不提供 `botId` 字段**——任何 Bot 在结构上都不可能查看、暂停、触发或删除其他 Bot 的定时任务。
- **支持动作**：
  - `create`：创建 `cron` / `every` / `at` 定时任务
  - `list`：列出当前 Bot 的所有定时任务、下次触发时间与上次状态
  - `update`：修改名称、Prompt、计划表达式或时区
  - `pause` / `resume`：暂停与恢复自动调度
  - `run`：立即在后台独立会话执行一次
  - `cancel_run`：中止当前正在运行的实例
  - `delete`：删除定时任务
  - `runs`：查询某个定时任务最近 10 次运行结果与主对话通知状态
- **免审批直通**：`schedule_task` 仅操作当前 Bot 自己的计划表（与 `todo_write` 同级），不产生外部副作用审批弹窗；而定时任务真正执行时在 worker 会话里调用的 `shell` / `fs` / `web` 工具，仍完整遵循当前的安全策略。

---

## 4. Bot Chat 侧边栏与前端可视化设计

围绕「在 Bot Chat 侧边栏清晰准确地看到定时任务」的要求，前端在三处协同呈现，并由 `/api/events` 的 `schedule` SSE 事件实时驱动（零轮询）：

1. **右侧检查器侧边栏（`RightTaskPanel` → `ScheduledTasksSection`）**
   - 宽屏桌面端默认展开（折叠状态持久化在 `localStorage`），严格过滤当前选中的 `activeBot`。
   - 区块头部实时展示状态徽章（如 `1 执行中` 蓝色脉冲徽章，或 `2/3 启用` 计数徽章）以及当前 Bot 最近一次即将触发的相对倒计时（每 30 秒自动刷新，如 `最近触发：12 分钟后（11-07 19:30）`）。
   - 每张定时任务卡片清晰展示：
     - 任务标题、`Bot 自建` 标识、实时运行态徽章（`执行中` / `启用中` / `已暂停` / `单次已执行`）；
     - 服务端结构化摘要 `scheduleSummary` + 原始 Cron 表达式 + IANA 时区；
     - **下次触发精确时间与倒计时**、**上次执行时间与结果状态**（完成 / 失败 / 超时 / 已中止）及累计执行次数；
     - 一键操作栏：`运行` / `停止`、`暂停` / `启用`、`历史运行记录`（打开 `ScheduleRunsDialog` 查看每次运行的通知时间戳与独立 worker 会话完整日志）、`编辑`（打开 `ScheduleTaskModal`）、`删除`（带 `ConfirmDialog` 二次确认）。
2. **聊天区顶栏快捷入口（`ChatArea`）**
   - 顶栏常驻 `定时` 胶囊按钮（带启用数 / 执行中脉冲指示），无论右侧栏是否折叠，一眼可见当前 Bot 的定时任务数量，点击即展开右侧检查器并自动定位到「定时任务」区块。
3. **左侧智能体列表侧边栏（`Sidebar`）**
   - 顶部当前焦点 Bot 卡片下方显示 `定时任务 · X 启用 / 执行中` 状态胶囊；
   - 列表中拥有启用或执行中定时任务的 Bot 行显示紧凑 `CalendarClock` 计数徽章，悬停 Tooltip 预览任务清单，点击直接切换到该 Bot 并展开右侧定时任务面板。
4. **主对话流结构化汇报卡片（`entry.role === 'scheduled-report'`）**
   - 当定时任务完成、失败或超时通知到达主对话时，渲染专属「定时任务汇报卡片」（展示计划名称、状态徽章、计划周期摘要、可展开 Markdown 结果正文，以及一键打开本次 `ScheduleRunsDialog` 执行轨迹的「执行记录」按钮），紧接着所属 Bot 被唤醒并给出跟进回复。

---

## 5. REST API 与测试覆盖

### 5.1 REST 路由（`src/server.ts`）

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

### 5.2 自动化测试（`test/`）

- `test/cron.test.ts`（7 条单测）：覆盖 5 段 Cron 语法、宏、`0/7` 周日、非法语法与 2 月 31 日拦截、跨时区与夏令时 `nextCronTimestamp` 推算、POSIX 日/周并集规则、中英文时长与相对时间解析、休眠恢复周期合并。
- `test/scheduler.test.ts`（6 条端到端集成测试，本地 Fake OpenAI HTTP 探针）：
  1. 多 Bot 创建、`/api/bootstrap` 返回、`schedule_task` 严格跨 Bot 隔离（Alpha 无法读/停/删 Beta 的任务）与启停恢复；
  2. 到点自动调度 → 独立 worker 会话执行 → `notifiedAt` 落盘 → 所属 Bot 主对话收到 `scheduled-report` 条目并**真正唤醒模型生成汇报回复** + worker 会话记录可查；
  3. 模型执行失败场景 → 状态记为 `failed`、`consecutiveFailures` 累加，且**主对话同样收到失败通知**（绝不静默失败）；
  4. 防重叠运行守卫（运行中二次触发返回 400）与 `POST /api/schedules/:id/cancel` 实时中止；
  5. `sched:` worker 会话内部调用 `schedule_task` 的防递归守卫（允许 `list`，拦截 `create`）；
  6. 启动对账 `reconcileScheduledTasks()` 回收崩溃残留运行并补发主对话通知、跳过陈旧过期周期，以及删除 Bot 时级联清理全部定时任务。
