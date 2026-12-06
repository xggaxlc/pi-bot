# 工单状态：谁写、谁推、谁读（D187）

> 现场：工单卡片的徽标长时间显示「排队中」，实际执行方会话已经跑了 55 分钟。
> 本文把「工单状态」的**唯一真相源**、所有写它的路径、以及 UI 读到它的路径列成表，并标出 D187 修掉的那一处漏写。

## 1. 一句话

`work_items.status` 是唯一真相源；它**只在 `applyWorkStatus` 里变**。UI 看到的每一个状态都来自两个入口之一：
`GET /api/tasks`（整份快照）或 SSE `type:'task'`（一行增量）。**行变了但没人推 = 已经连着的窗口永远停在旧值**，
直到整页刷新。D187 的现场就是 `queued→running` 这一格：库翻了，事件没有。

## 2. 唯一真相源

| 层 | 位置 | 作用 |
|---|---|---|
| 表 | `work_items`（`src/runtime/work-items-write.ts` 的 DDL） | 一行一次派发 / 一次定时运行 / 一个分身 |
| 状态列 | `work_items.status`：`queued / running / completed / failed / cancelled / timeout / skipped` | `skipped` 只由定时运行直接落列（D151），写口拒绝 |
| 唯一状态写口 | `applyWorkStatus`（`src/runtime/work-status.ts:349`） | CAS（`WHERE id=? AND status=?`）+ 事件同一 SAVEPOINT；每条迁移都写 `updated_at` |
| 时间 | 调用方给 `now` | 写口不读墙钟；`started_at` / `completed_at` 只在指定迁移里写 |

## 3. 写 `status` 的所有路径

| # | 触发 | 代码 | 迁移 | 推给 UI？ | 备注 |
|---|---|---|---|---|---|
| 1 | 派发（`assign_task` / 手动派单） | `src/runtime/work/assign.ts:147`（`this.deps.db.upsertTask` 插行） | 插入即 `queued` | ✅ `assign.ts:147` | 行生下来就是 `queued`，`progress='排队中'` |
| 2 | 派发后补 `runtime_task_id` | `markStarted`（`src/runtime/work-status.ts:576`） | 无（只写该列 + `updated_at`） | ✅ `work/status.ts:33` 的 `noteProgress` | 故意不 upsert `status`：`queued→running` 是 `open` 的活 |
| 3 | **`open` 开工（建执行会话）** | `src/runtime/work-task-phases/open.ts:70`（`openAssignment` 的 `deps.apply`） | **`queued→running`** | **❌ → D187 补上**：`open.ts:90` 调 `deps.boardStarted`，接线在 `work-runtime.ts:357` 的 `buildWorkTask()` → SSE `type:'task'` | 不写 `work_item_events`（账本 §2.2） |
| 4 | 分身 open | `src/runtime/work-task-phases/open.ts:130-193`（`commitSubagentRunning`） | `queued→running` | ✅ SSE `type:'subagent'`（`src/runtime/platform.ts:727` `handleWorkStatusChange` 发布） | 经 `Platform.handleWorkStatusChange` 广播分身状态流转（见 §4） |
| 5 | 开工失败 | `src/runtime/work-task-phases/shared.ts:195`（`failOpen`）+ `src/runtime/work/status.ts:43-55`（派发没建起来） | `queued→failed` / `running→failed` | ✅ `work/status.ts` 的终态分支 | 写 `open-failed` 事件 |
| 6 | 进展（一句人话） | `setWorkItemProgress`（`src/db/work-items-mutate.ts`）→ `work/message.ts` / `work-runtime.ts` 的 `noteWorkProgress` | 无（只写 `progress` + `updated_at`） | ✅ | 派发那句「已派发，正在开任务会话」走这里 |
| 7 | 终态 | `src/runtime/delivery-ledger.ts:119` 的 `applyWithReceipt`（经 `deps.apply`） | `running→completed/failed/timeout/cancelled` | ✅ `work/status.ts` 的 `applyWorkStatus` 分支 | 回执记账与状态同一个事务 |
| 8 | 取消 / 继续 / 续跑撤销 | `work/message.ts:230`（`failed→running`）、`work/status.ts`（排队期取消 / 没开起来） | 见左 | ✅ | 唯一的两条「回到 `running`」路径 |
| 9 | 对账（执行方 Bot 已删 / 续跑任务没了） | `work-reconcile.ts:153` 等处的 `deps.db.upsertTask` | 直接写 `failed`（**不走 `applyWorkStatus`**） | ✅ | 故意的例外：对账要整行纠正，且只写终态 |

> **运行态展示口径**：`progress` 仍由后端保留（日志与其他消费方可用）；前端 `meaningfulProgress` 会把「整句只由派发、建会话、等待接单等流程词组成」的文案当作占位吞掉，running 卡片只显示真正具体的进展（「第 3 轮」「正在读取文件」）。所以第 6 行那条「已派发，正在开任务会话」不会在顶部「进行中」徽标下重复出现。

> **R-07（D198）之后**：`deps.apply` 的 CAS 命中（上表 3 / 7 两条主路径，以及任何走 `applyWithReceipt` 的迁移）还会推一条
> SSE `activity`（`{ bots, total, reason: 'task' }`，受影响的两行 = 执行方 + 派单方）。它只服务「侧栏那一行可能要变」，
> 不改本表任何一条状态口径，也不写 `work_item_events`；对账那几条（第 9 行，直接 `upsertTask`）不经过 `apply`，
> 所以不推。事件清单见 [`backend-structure.md`](backend-structure.md#sse-事件清单get-apieventsd45--r-07)。

## 4. UI 读 `status` 的所有路径

| # | 入口 | 代码 | 形状 |
|---|---|---|---|
| 1 | 首屏快照 | `GET /api/tasks`（`src/routes/tasks.ts:71`）→ `platform.tasks()` → `collab.tasks()` | 整份数组，`web/src/app/useAppBootstrap.ts:150` 的 `loadTasksAndApprovals` 只在挂载时拉一次 |
| 2 | 增量 | SSE `type:'task'`（`src/runtime/*` 的 `events.publish`）→ `web/src/app/useAppEvents.ts` 的监听 → `upsertTask`（`web/src/lib/boardUpsert.ts`） | 一行，按 id 合并（`updatedAt` 更旧的丢掉） |
| 3 | 卡片徽标（工作卡） | `web/src/lib/workCard.ts:285-287` 的 `status`：**有看板行就以行为准**，否则看时间线 | `web/src/features/board/WorkCard.tsx:203` 的 `StatusBadge` |
| 4 | 卡片徽标（旧 task-card 行） | `web/src/features/chat/entry/StructuredEntryRows.tsx:189`：`task?.status ?? asTaskStatus(entry.status)` | 没有 `taskId` 的历史数据走这条 |
| 5 | 工作台「智能体协作」 | `CollaborationsSection` → `GET /api/tasks?botId=…&crossBot=1&paged=1&limit=50` + SSE `type:'task'` | 按 Bot 分桶，首屏返回全部 `active` + 最新 50 条归档 + 真实 `counts`，支持 `cursor` 翻页加载与实时计数更新 |
| 6 | 分身增量与分页 | SSE `type:'subagent'`（经 `useAppEvents` → `upsertSubagent`）与 `GET /api/subagents?botId=…&paged=1&limit=50` | 按 `run.botId` 分桶，首屏返回全部 `active` + 最新 50 条归档 + 真实 `counts`，支持 `cursor` 翻页加载与折叠态徽标实时更新 |

**分身状态同步（PR #379 / D248）**：前端按 `run.botId` 分桶、经 `useAppEvents` → `upsertSubagent` 落库，折叠态工作台徽标不再依赖周期轮询，分身状态变更通过 `subagent` SSE 实时驱动刷新。

**关键点**：3 和 4 的兜底都是「entry 里的 `status`」——那是**写卡那一刻的快照**，不是现状。派发时
`work/assign.ts` 写进卡里的是 `getTask(taskId)?.status ?? 'queued'`，之后没有任何东西再改这张卡。

## 5. 这次漏写的那一处

`openAssignment` 里 `apply(queued→running)` 落库之后**没有任何 `events.publish`**（`work-task.ts` 的注释只交代
「不写 `work_item_events`」，账本口径只管审计事件，不管 UI）。于是：

1. 窗口在派发时收到 `type:'task'`（`status='queued'`）→ 卡片显示「排队中」；
2. 200 ms 后 `open` 把行翻成 `running`：**库变了，事件没有**；
3. 之后 55 分钟没有任何东西会再推这行（`running` 期间只有 `progress` 窄写，而它由 `work-runtime.ts` 的 `noteWorkProgress` /
   `work/message.ts` 推——那两个入口只在派发、收尾、插话时触发）；
4. `GET /api/tasks` 只在挂载时拉一次 → 徽标一直停在「排队中」。

D187 的修法：`open` 落库之后喊一声（`WorkTaskDeps.boardStarted`，接线在 `work-runtime.ts` 的 `buildWorkTask()`），把新鲜的整行推给
SSE；同时前端兜底——**缺行时不再拿快照的 `queued` 冒充现状**（`web/src/lib/workCard.ts:280-287`：组里有成功的派发阶段就不显示
`queued`）。两层各自独立有效：后端治「行变了没人说」，前端治「拿旧快照当现状」。

## 6. 三套「排队」，不要混

| 概念 | 位置 | 会不会画在卡片徽标上 |
|---|---|---|
| 工单还没开工（`work_items.status='queued'`） | `work_items.status` | ✅ 就是徽标那个「排队中」。正常只存在 ~200 ms（派发 → `open`） |
| durable 输入还没被消费（`submission.status='queued'`） | `src/runtime/collab-service/service.ts:168` 的 `queuedHandoffs()` | ❌ 只在「停止」这条路上用：撤掉还没落进转录的派发，把对应的工单行关掉（`src/runtime/conversation-queue/recovery.ts`），从不渲染 |
| 会话输入排队（`QueuedSubmission`） | `src/runtime/live-view/projection.ts:245-256` | ❌ 输入框上方那一条「排队中」的待发消息，与工单无关 |

三者都是「还没轮到你」，但**读者不同、写者不同、寿命不同**。徽标只认第一行；D187 之后它必须与
「执行会话是否真的在跑」一致（行由 `open` 写，`open` 就是建执行会话那一步）。

## 7. 重启 / 刷新之后靠什么恢复

- **刷新**：`GET /api/tasks` 直接读 `work_items`，永远是现状——这也是当时「PM 查到 running、用户看到排队中」的原因。
- **重启**：行在库里，状态不丢。启动对账（`work.ts` 的 `reconcile*`）只处理「执行方 Bot 已删 / 续跑任务没了」，
  正常在跑的工单不动。
- **`updated_at` 不会随运行推进而变**：这是设计（`src/runtime/stale-work.ts:18`）——`running` 行只在开始与收尾
  各写一次，判活跃看执行会话的 entries，不看 `updated_at`。所以「`updated_at` 停在开工那一刻」不是 bug，
  「徽标停在排队中」是（缺推送 + 拿快照当现状）。

## 8. 回归

- `test/work-task-assignment.test.ts`：工单 `open` 落库后 `boardStarted` 恰好喊一次（重放也喊，幂等）。
- `test/web-render-workcard.test.ts`：真库形状（行 `running` + 执行会话有 entries）徽标不是「排队中」；
  缺行时也不许拿快照的 `queued` 冒充现状。
