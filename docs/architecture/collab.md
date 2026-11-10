# 协作

传话、工单、分身、回执、停止的**不变量**。从改写前的 AGENTS（任务行、工作卡聚合、任务颗粒度）迁出。状态机、字段演进和「为什么这样改」的长文仍以 [`../bot-collaboration-v2.md`](../bot-collaboration-v2.md)（D131）为准。本文和那份不一致时，改代码或改其中一份，不要留两套。

## 两个会话字段

一行工单有两个会话字段，含义不同：

- `conversationId: string | null` —— 执行方的 **DM**。UI 用它开主窗口（D1）。**永远不要**把它指向别处。
- `taskConversationId?: string` —— 这个工单自己的执行会话。`assign_task` 在 `open` 里建好。

**凡是要「拿执行会话」的地方一律走 `executionConversationId(task)`（`src/domain/types.ts`）。** 它做 `taskConversationId || conversationId || null`，空串也会回退。

## 传话与停止

- **`message_task` 打工单会话**（`task.taskConversationId`），不打执行方 DM。会话还没建好就拒绝，文案含「工单会话还没建好」，不要改去打 DM。
- **`cancel_task`** 先撤回该会话里排队的 `assign:`，再 `abortTask`。停的是这张工单，不是别人的私有分身。

## 私有分身

分身不是看板行。`spawn_subagent` 写入 `subagent_runs`，id 以 `sa` 开头。父会话可以是 DM 或工单会话，不能是分身会话，也不能是 `sched:` 定时执行会话。跑完以 `app.bot-message` + `notice: 'subagent-done'` 回投父会话。外部 Bot 没有入口。看板并发（`countRunning`）和分身并发（`countRunningSubagents`）分开计数，共用同一个数字上限。

## 停止不穿后台

**DM 上的停止不杀掉工单会话和分身。** 两者的 harness 任务都是 `ownership: { kind: 'conversation', conversationId: 父会话, background: true }`。

## 空值

`conversationId` 是 `string | null`，`taskConversationId` 是 `?: string`（SQL 的 `NULL` 读成 `undefined`）。`strictNullChecks` 关着，`row.taskConversationId === null` 编译器不报错，但永远为假。判断「有没有工单会话」写 `if (!x)` 或 `=== undefined`。

## 不要混回去的字段

**定时任务的 `workerConversationId` 还在**（`ScheduledTaskRun` 与 `app.scheduled-report`）。不要把它当成工单字段，也不要在 `BoardTask` 上加回来。

不要恢复 `claimWorkerRound`、`awaiting`、`worker-done`、`finish_task`。一个工单只有 `taskConversationId`；私有并行用 `spawn_subagent`。旧模型里并行两次 `continue_in_background` 会丢回执（D112），2026-11-10 由 D131 废除。

## 弹窗与深度

**前端任务弹窗读工单会话**（D111 的展示口径，字段按 D131）：优先 `taskConversationId`；为空时读 `conversationId`。不读 `task.spec`。分身 id（`sa` 开头）不显示追加输入，取消走 `POST /api/subagents/:id/cancel`。

协作深度（D36）走 `WorkService.dispatchDepth`：已登记且未终态的 driver，否则最新一条 `executionConversationId` 等于当前会话的 queued/running 工单，否则 1。不要再加 `driverTask()`。

## 时间线上的工作卡

**时间线按 `entry.taskId` 聚合成一张工作卡**（W-h0）：`web/src/lib/workCard.ts` 的 `buildWorkCardLayout` 把派单工具结果、`app.task-card`、`app.bot-message` 回执折成一张卡（`components/WorkCard.tsx`），卡画在组内**第一条** entry 的位置，状态取最新一条带状态的事件（有看板行时以它为准）。

两条防误合并的硬规则：

- **`role: 'user'` 永远不折**（`message_task` 的「追加要求」也是 `role:user`+`taskId`，折进去等于吞了用户说的话）。
- **`app.note` 只能挂到已有的卡上**，不能自己建卡（DM 里跑一轮会留下 `byTaskId` = 运行时任务 id 的 entry，让它建卡会凭空多出一张空卡）。

没有 `taskId` 的老数据继续走旧渲染器（C7-14）。状态词/色板的唯一来源是 `web/src/copy/status.ts` + `web/src/ui/StatusBadge.tsx`。

**禁止**在前端用正则从文本推断「发给谁/是什么消息」——一律用结构化字段。`findTaskForEntry` 里的 `#<id>` 正则为历史 `[任务 #x]` 消息保留，不要删。

## 任务颗粒度

- **Dev**：一个任务只做一个可验证的点（单文件改动 + typecheck）。不要在一个任务里塞「调研 + 实现 + 构建 + 端到端验证」。
- **Tester**：禁止 mock 整个应用、禁止起整站 E2E。用「静态 HTML 复刻真实 class + headless 量值」或纯代码审查；实机验证只读访问 live 实例。
- 预算：`maxTurns` 默认 200、任务墙钟 180 分钟。撞 `turn_limit` 时**优先 `continue` 续跑**（计数重置），不要重派（会重读所有文件）。

步骤（worktree、门禁、谁合并）在 [`../ops/dev-workflow.md`](../ops/dev-workflow.md)。发布节奏里容易丢的几句：

- 分支用 `feat/<name>` 或 `fix/<name>`。默认一个任务一个 worktree，各自 `npm ci`、独立数据目录和端口。不要在 `master` 上改，也不要在常驻开发工作区里切分支或 `npm ci`。
- 交付前 `npm run check` 全绿再提 PR。谁写谁不合并自己的 PR。
- 生产升级只由运维者按 `AGENTS.local.md` 执行。Agent 不得在生产机上执行升级或重启。`scripts/release.sh` 是 macOS/launchd 时代的遗留脚本，未在 `AGENTS.local.md` 写明适用时不要跑。
- 日常修复不频繁打 tag；完整模块或里程碑才打 Tag 并写 Release Notes。
