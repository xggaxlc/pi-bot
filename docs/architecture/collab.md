# 协作

传话、工单、分身、回执、停止的**不变量**。从改写前的 AGENTS（任务行、工作卡聚合、任务颗粒度）迁出。状态机、字段演进和「为什么这样改」的长文仍以 [`../bot-collaboration-v2.md`](../bot-collaboration-v2.md)（D131）为准。本文和那份不一致时，改代码或改其中一份，不要留两套。

## 两个会话字段

一行工单有两个会话字段，含义不同：

- `conversationId: string | null` —— 执行方的 **DM**。UI 用它开主窗口（D1）。**永远不要**把它指向别处。
- `taskConversationId?: string` —— 这个工单自己的执行会话。`assign_task` 在 `open` 里建好。

**凡是要「拿执行会话」的地方一律走 `executionConversationId(task)`（`src/domain/types.ts`）。** 它做 `taskConversationId || conversationId || null`，空串也会回退。

## 传话与停止

- **`message_task` 打工单会话**（`task.taskConversationId`），不打执行方 DM。会话还没建好就拒绝，文案含「工单会话还没建好」，不要改去打 DM。调用方必须是主对话：工单会话和分身会话里不能调（D260），定时会话按 D231 拒绝。
- **`cancel_task`** 先撤回该会话里排队的 `assign:`，再 `abortTask`。停的是这张工单，不是别人的私有分身。
- **工单会话和分身会话里不能协作转出**（D260）：运行时拒绝 `assign_task`、`spawn_subagent`、`send_message`、`message_task`，能力清单不列这些工具。主对话仍可派单、开分身、发消息；定时会话仍按 D230 / D231。
  八条拒绝文案（工单 / 分身 × 四个工具）末尾都指 `report_to_user` 这条出路：子会话写进上一级工作卡、`kind: 'decision'` 还能发决定卡要人拍板。这是这两种会话唯一的对外出口，改文案时不许漏（`test/collab-session-ban.test.ts` 逐条断言）。
  会话种类只认一处判据：`src/runtime/session-kind.ts` 的 `isRoutineWorkerSession` / `isSubagentSession` / `isAssignmentSession`，`src/` 别处不再自带 `sched:` / `sa` 前缀判断（`test/session-kind.test.ts` 扫源码守这条）。

## 私有分身

分身不是看板行。`spawn_subagent` 写入 `subagent_runs`，id 以 `sa` 开头。父会话只能是主对话，不能是工单会话、分身会话或 `sched:` 定时执行会话（D260；分身不能再分身仍是 D131）。跑完以 `app.bot-message` + `notice: 'subagent-done'` 回投父会话。外部 Bot 没有入口。看板并发（`countRunning`）和分身并发（`countRunningSubagents`）分开计数，共用同一个数字上限。

**续用与插话（D149）**：`spawn_subagent` 的可选 `continueId` 不新增工具，语义由**尖端那一行的状态**决定，调用方不选：

- 尖端已终态（`completed` / `failed` / `timeout` / `cancelled`）→ 在**原会话**里开新一轮：新行（`continue_of` = 上一行、`round` = 上一行 + 1）、新的 harness 任务（仍挂在父会话、`background: true`），复用同一个 `subagentConversationId`。**不新建会话、不调 `createTaskWorkerConversation`**，占一个分身名额。
- 尖端 `queued` / `running` → **插话**：`type:'input'` + `whenBusy:'steer'`（平台报 `ConversationBusy` 时退回 `followUp` 并在文案里说明），不建行、不建任务、不占名额、不增加 `round`。插话**不**撤回上一条（不搬 `message_task` 的 `foldChange`）。
- 只有**开出它的那个会话**能续用/插话（同 Bot 的另一个会话也不行）；父会话是已终态工单时拒绝（D131.3 不动）。
- 一轮结束前先**排空**运行中的插话（`drain` 相位）：spec 提交 settle 后会话还忙就每 2 秒复查，空闲才回投——所以父会话拿到的是插话之后的助手文本，不是被打断的半截。
- 停这一轮仍是 `cancel_subagent`。**按 `subagent_runs` 显式取消是唯一的产品保证**；不依赖 `abort(ctx, { background: true })` 整树 abort。

## 停止不穿后台

**DM 上的停止不杀掉工单会话和分身。** 两者的 harness 任务都是 `ownership: { kind: 'conversation', conversationId: 父会话, background: true }`。

### 两档停止（C1-c）

- **停这一轮**：输入框的停止按钮 → `POST /api/threads/:cid/abort` → `abortThread` → `abortWithQueueRecovery`（普通 `abort(ctx)`，**不带** `background`）。只停当前回合；排队中的用户消息按 D118 重投，排队中的派发按 D42 收成 `failed`。语义不变。
- **全部停止**：`GET /api/bots/:id/stop-all/preview` + `POST /api/bots/:id/stop-all`，与工具 `stop_all_work` **同一实现**（`Platform.stopAllWork`，列举在 `WorkService.listInitiated`）。停的是：这一轮回答 + 这个 Bot 发起的全部工单（**含下游**）+ 它自己的分身。**不停**：定时运行（C1-1 = B）、别人派给它的工单（列在 `kept.inbound`，可以单停）。**不可撤销**：停完只能重新派发，界面文案必须写明这一点。

全部停止**不走** `abort(ctx, { background: true })`：整树 abort 会连带停掉以 `background: true` 挂在同一条 DM 上的定时运行，也不收尾看板行与分身行。它按工作树**显式逐项**调 `cancelTask` / `cancelSubagent`（共用同一个 `seen`，所以下游不会重复取消），最后再扫一遍补上停止过程中新派出的工作。入口只接受该 Bot 的 DM：跨 Bot 的请求 400，工具从工单/分身/`sched:` 会话调用一律拒绝。细节见 [`../archive/refactor/01-spec-stop-all.md`](../archive/refactor/01-spec-stop-all.md) 与 D147。

### 导出（R-17 段 1，D196）

`GET /api/bots/:id/export` 是只读导出：SOUL / 记忆 / 技能 / 会话 Markdown 打成一个 zip（`application/zip` +
`Content-Disposition: attachment; filename="bot-export-<id>-<YYYY-MM-DD>.zip"`，文件名只用 `[A-Za-z0-9._-]`）。
三条口径：

- **会话集合** = `bot.db.thread_index.bot_id` ∪ `work_items.session_conversation_id`（`executor_bot_id` 是它）。
  `runtime.db` 的 `conversations` 表没有 `bot_id` 列，工单会话的 `owner_conversation_id` / `owner_task_id` 指向**派单方**，
  按 Bot 查会直接撞 `no such column`（拆单 §10.1 / §10.2 的实测）。
- **正文**走 harness 的 `conversation.entries()`（不自己开 `runtime.db`）：一个会话一个 Markdown，每条 entry 一个
  `## n.` 块，块数 = 条目数，README 里逐会话对账。
- **`bot.yaml` 白名单重写**：`plugins` / `overrides` / `security` 整段不导出，任何 `apiKey` / `token` / `password`
  也不出现（`src/runtime/bot-export.ts` 的 `exportedBotYaml`）。不导出整库、附件（`uploads/`）与共享技能。

**前端入口**（R-17 段 3 / D209）：侧栏 Bot 菜单 →「导出智能体」→ 懒加载的导出弹窗
（`web/src/features/dialogs/BotDataDialogs.tsx`）→ 点「导出（下载 zip）」打这条路由，浏览器直接下载。
**文件名只用响应头里那个**（`web/src/lib/botData.ts` 的 `exportFileName` 解析 `Content-Disposition`），
前端**不另拼** —— 两处拼必然不一致（日期取哪个时区、id 怎么清洗）。失败（500 / 404 / 断网）在弹窗里留一行
服务端原话，不静默关窗。

### 批量导出 / 导入（跨实例迁移，D270）

设置 → 迁移（`web/src/features/transfer/**`）走另一条链路：`POST /api/bots/export`（多选，JSON）→
`POST /api/bots/transfer/preview`（multipart，返回 token + 逐只预览）→ `POST /api/bots/transfer/commit`
（`{token, confirm:true}`）。与单只导出不同：只导 DM 主对话、entry 带包内引用键 `ref`（源 entry id）与
`head` / `edits`（导入时重映射成目标实例的新 id，映射不到才丢并写 warning）、附件不打包只计数，权限字段不写；
提交前先 `VACUUM INTO` 备份，单只失败只清这一只。
包格式、上限与安全口径见 [bot-transfer.md](../bot-transfer.md)。

### 删除级联（R-17 段 2，D204）

`DELETE /api/bots/:id` 默认只把 Bot 移进回收站（行为与 D196 之前逐字一致，响应 `{"ok":true}`）。带
`?purgeConversations=1` 才连对话一起清（真值 `1/true/yes/on`、假值 `0/false/no/off`，别的字符串 **400** 且不删 Bot）。
口径与导出那节**同一套会话集合**（`thread_index` ∪ `work_items` + `owner_conversation_id` 闭包），分两侧处理：

- **`bot.db` 的账本侧 = 标记位，不删行**：`thread_index.purged_at` / `work_items.purged_at`（epoch ms，`0` = 没清过）。
  账本要留（D195 第 3 条），正文不在这里。`thread_index` 的**所有**读路径都带 `purged_at = 0`，所以同 id 重建时
  `ensureDmThread` 找不到活行、**新建**一条会话 —— 「重建接回旧对话」就是这么没的。`purged_at` 不在 UPSERT 的
  赋值列表里，文档重写与启动补齐都抹不掉它。
- **`runtime.db` 的正文侧 = 物理删**：`conversations` / `entries` / `submissions` / `tasks` / `documents` /
  `document_revisions`，一次 `BEGIN IMMEDIATE` 提交（`src/runtime/delete-cascade.ts`）。依赖库没有
  `deleteConversation`，也没有任何「可见性」列 —— 标记位在那侧表达不了「已删」，`GET /api/threads/<id>` 照旧
  把正文交出去；要正文消失只能真删。非终态 task 的会话进 `deferred`（正文留着），下一轮清理再来。
- **回收站过期清理**（`MaintenanceService.sweepTrash()`）：**先库行、后目录**，`createdBefore = entry.deletedAt`
  收窄到「删除时刻之前建的会话」（同 id 重建的新行必须留下）。库行抛错或条目 `blocked` → 这一轮一个目录都不删，
  目录当重试令牌。
- **残余**：pi-durable 的 `CachedStorage` 缓存 conversation 记录且没有失效入口，所以行删掉之后**当前进程**还可能
  拿到旧记录，直到重启；四条读路径把 `StorageRequestError: Unknown conversation` 当「没有正文」，别的错误照旧抛。

锁定状态保存在 `bot.yaml` 的 `locked` 字段中。HTTP 删除（包括清理对话）与平台工具删除都在产生副作用前拒绝删除锁定的 Bot，HTTP 返回 **409**。取消锁定后可以删除，克隆出来的新 Bot 不继承锁定。

**前端入口**（R-17 段 3 / D209）：侧栏 Bot 菜单 →「删除智能体」→ 懒加载的删除弹窗，里面一个勾选框
「**同时删除这个 Bot 的对话记录（不可恢复）**」，**默认不勾**（默认值只住在 `DeleteBotDialog` 里，调用方没有口子
改；关掉弹窗复位）。不勾时的请求与 D204 之前**逐字相同**（`DELETE /api/bots/<id>`，同一个 `api()` 通道，URL 里
一个字都不提 `purgeConversations`）；勾了才拼 `?purgeConversations=1`，按钮换成「删除并清空对话」并多一句
「找不回来」的说明（不勾时这段 DOM 里没有，不是 `hidden`）。URL 与文案的唯一来源是 `web/src/lib/botData.ts`。
删除失败（后端 500 / 4xx）留在弹窗里显示服务端原话 —— `App.handleDeleteBot` 现在把异常往上传，不再只
`console.error`。

## 空值

`conversationId` 是 `string | null`，`taskConversationId` 是 `?: string`（SQL 的 `NULL` 读成 `undefined`）。`strictNullChecks` 关着，`row.taskConversationId === null` 编译器不报错，但永远为假。判断「有没有工单会话」写 `if (!x)` 或 `=== undefined`。

## 不要混回去的字段

**定时任务的 `workerConversationId` 还在**（`ScheduledTaskRun` 与 `app.scheduled-report`）。不要把它当成工单字段，也不要在 `BoardTask` 上加回来。

不要恢复 `claimWorkerRound`、`awaiting`、`worker-done`、`finish_task`。一个工单只有 `taskConversationId`；私有并行用 `spawn_subagent`。旧模型里并行两次 `continue_in_background` 会丢回执（D112），2026-11-10 由 D131 废除。

## 弹窗与深度

**前端任务弹窗读工单会话**（D111 的展示口径，字段按 D131）：优先 `taskConversationId`；为空时读 `conversationId`。不读 `task.spec`。分身 id（`sa` 开头）仅运行中可通过 `POST /api/subagents/:id/message` 追加指示（排队中或已结束则禁用输入），取消走 `POST /api/subagents/:id/cancel`。

协作深度（D36）走 `WorkService.dispatchDepth`：已登记且未终态的 driver，否则最新一条 `executionConversationId` 等于当前会话的 queued/running 工单，否则 1。不要再加 `driverTask()`。

## 时间线上的工作卡

**时间线按 `entry.taskId` 聚合成一张工作卡**（W-h0）：`web/src/lib/workCard.ts` 的 `buildWorkCardLayout` 把派单工具结果、`app.task-card`、`app.bot-message` 回执折成一张卡（`components/WorkCard.tsx` → `web/src/features/board/WorkCard.tsx`），卡画在组内**第一条** entry 的位置，状态取最新一条带状态的事件（有看板行时以它为准）。**只有服务端标了 `handoff` 的 `app.bot-message` 才算一项工作**：普通 `send_message` 也带 `direction: 'request'`（它确实是一条“发给某个 Bot 的消息”），但它不建卡（D189）。

**进展与决定卡（C1-d / D148）**：聚合键是 `entry.workId ?? entry.taskId`（`workId` 优先）。`report_to_user` 写的 `app.work-progress` 折进已有的卡（展开态里是一行阶段，折叠态是「最新一行」）；`kind: 'decision'` 不是阶段，而是挂在工作卡**下面**的决定卡（`components/DecisionCard.tsx` → `web/src/features/board/DecisionCard.tsx`），不进折叠 —— 未回答的必须一直看得见，回答之后自己变成一行留痕，不在时间线插气泡。`workId` 为 `dm:<会话 id>` 的决定卡是主会话里的提问，没有工作卡，自己一行。没折进卡的进展用 `data-work-progress` 那一行展示，不丢数据。

**卡片什么时候不能再答（D239 之后）**：两种关闭原因**落库**（`work_decisions.closed_reason`）—— `superseded`（同一项工作又挂了一张新卡）与 `answered_by_text`（用户在**卡片所在会话**里直接发了一条消息：文字回复也是回答，界面不该再举着「待你选择」）；其余按工作行状态**现算**（`stopped` / `completed` / `failed` / `timeout`）。用户消息这个触发点**只有** `POST /api/bots/:id/messages` 一条：系统注入、审批恢复（`app.approval-resume`）、定时任务发的输入都不走那条路由，所以不会误关。关掉不等于伪造答案：`answered_at` 仍为空，点卡会 409 `closedReason: 'answered_by_text'`。

三条防误合并的硬规则：

- **`role: 'user'` 永远不折**（`message_task` 的「追加要求」也是 `role:user`+`taskId`，折进去等于吞了用户说的话）。
- **`app.note` 只能挂到已有的卡上**，不能自己建卡（DM 里跑一轮会留下 `byTaskId` = 运行时任务 id 的 entry，让它建卡会凭空多出一张空卡）。`app.work-progress` 同样不建卡：有工作卡就折进去，没有就自己一行（D148）。
- **状态与标题只写真话（D189）**：没有看板行、也没有回执 / round 终态时，卡片的 `status` 是 `undefined`，卡上**不画徽标**（不拿 `running` 兜底）；没有任何标题时用「消息」，不编「未命名任务」。历史数据（工作项行早被清理 / 裁剪，只剩时间线）仍然要显示卡片——判据是有没有活过的痕迹，不是看板里现在还有没有那一行。

没有 `taskId` 的老数据继续走旧渲染器（C7-14）。状态词/色板的唯一来源是 `web/src/copy/status.ts` + `web/src/ui/StatusBadge.tsx`。

**禁止**在前端用正则从文本推断「发给谁/是什么消息」——一律用结构化字段。`findTaskForEntry` 里的 `#<id>` 正则为历史 `[任务 #x]` 消息保留，不要删。

## 任务颗粒度

- **Dev**：一个任务只做一个可验证的点（单文件改动 + typecheck）。不要在一个任务里塞「调研 + 实现 + 构建 + 端到端验证」。
- **Tester**：禁止 mock 整个应用、禁止起整站 E2E。用「静态 HTML 复刻真实 class + headless 量值」或纯代码审查；实机验证只读访问 live 实例。
- 预算：`maxTurns` 默认 200、任务墙钟 180 分钟。撞 `turn_limit` 时**优先 `continue` 续跑**（计数重置），不要重派（会重读所有文件）。供应商配额 / 限流 / 鉴权报错（`provider_error`）恢复后点卡片上的「重试」——同一条路由、同一个任务会话；**不要因为额度还没恢复就重派**（D263），重派只会丢掉上一轮的上下文。

步骤（worktree、门禁、谁合并）在 [`../ops/dev-workflow.md`](../ops/dev-workflow.md)。发布节奏里容易丢的几句：

- 分支用 `feat/<name>` 或 `fix/<name>`。默认一个任务一个 worktree，各自 `npm ci`、独立数据目录和端口。不要在 `master` 上改，也不要在常驻开发工作区里切分支或 `npm ci`。
- 交付前 `npm run check` 全绿再提 PR。谁写谁不合并自己的 PR。
- 生产升级只由运维者按 `AGENTS.local.md` 执行。Agent 不得在生产机上执行升级或重启。`scripts/release.sh` 是 macOS/launchd 时代的遗留脚本，未在 `AGENTS.local.md` 写明适用时不要跑。
- 日常修复不频繁打 tag；完整模块或里程碑才打 Tag 并写 Release Notes。
