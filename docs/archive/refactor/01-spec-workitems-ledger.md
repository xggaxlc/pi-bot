# C1-g / C1-h / C1-i 规格 · 状态机、送达账本、拆文件

> 基线 `origin/master` @ `ad336f2`。`src/runtime/platform.ts` 2672 行（`src/plugins/platform.ts` 267 行，不是拆分对象）。
> 实施方案（基线 `d569834`，含 S-c 随 `routine_run` 的 `await` 搬迁）：[c1g-h-i-plan.md](c1g-h-i-plan.md)，决策 D162。本篇的行数和「S-c 还没落地」不要再当实现口径。
> 列定义以 [迁移规格 §1–§2](01-spec-workitems-migration.md) 为准，这里不重列。设计原文：[01 §3.4 / §6](01-bot-session-collab.md)、[00](00-overview.md)、[C1-d](01-spec-report-to-user.md)、[定时直投](03-spec-scheduler.md)、[03 §3.3](03-scheduler.md)、[协作不变量](../../architecture/collab.md)。
> 不做：改路由形状、改前端、把 `turn_limit` 做成新 status、双写旧三表、新增决策编号。

## 0. 结论

`work_items.status` **七个**：`queued` `running` `completed` `failed` `cancelled` `timeout` `skipped`。前六个与 `tasks.status` 同词，`skipped` 是第七个，
**只由定时运行产生**（`scheduled_task_runs.status='skipped'`，D151 的重叠 / 停机错过），工单与分身永远不会是它。`failed` 仍配 `failure_reason`
（空串或 `turn_limit` / `provider_error` / `unknown`，D146），不另外增加状态。

`delivered_at` 只表示父会话里的回执**已经不可撤回**。`submit()` 返回、或 input 仍在排队，都不写。可合并的终态回执：debounce **60s**、硬顶 **120s**。决定、阻塞、取消、轮次上限、定时直投**不进桶**。

`platform.ts` 拆三个文件，路由继续只认 `Platform`。顺序钉死：**C1-f2 → C1-g → C1-h → C1-i**。

## 1. 顺序与前置

| 项 | 前置（没有就不开工） | 回滚 |
|---|---|---|
| C1-g | C1-f2 步骤 6 已切到 `work_items`。步骤 7 可未做 | revert 代码。新列与 `work_item_events` 留下，旧代码不读。在途 `app.work` 先等结束；不等就随回滚带上该任务定义（只收尾、不接新） |
| C1-h | C1-g 的终态只从 `applyWorkStatus` 出去，回执还没在三个旧任务里各写一份合并 | revert 代码。`delivered_at` 停在当时的值，旧代码忽略。不回放历史 NULL |
| C1-i | C1-h 已合。再搬会把账本代码搬第二次 | 按刀 revert。每刀独立 PR |

01 把 C1-i 放在 C1-f2 之后、没钉死和 C1-h 谁先。00 写依赖 C1-g。这里收紧到 C1-h 之后，避免回执搬两次。C1-i 不插进 g/h 中间。

## 2. C1-g 状态机

harness 相位 `open → run → drain → report` 不是 status。`waiting` / `sleeping` 只属于在途检查，禁止写入此列。`app.work` v1 是唯一接新任务的定义；`kind` 差异仍用 01 §3.4 那张表。`app.assignment`、`app.assignment_resume`、`app.subagent_run`、`app.scheduled_run` 留着收尾在途，不再 `createTask`。下一版删定义。

### 2.1 和 `tasks.status` 的差异

- 前六个字符串一一对应（第七个 `skipped` 见下一条）。工单、分身今天就是这六个。定时运行没有 `queued`（`ScheduledRunStatus`），新 `routine_run` 从 `running` 起，不要补插 `queued`。
- 迁移规格没列 `failure_reason` / `resume_round`（D146 在那篇基线之后，只在 `tasks` 上）。C1-g 用与 `migrateTurnLimitColumns` 相同的 `PRAGMA` + `ADD COLUMN` 补上：`failure_reason TEXT NOT NULL DEFAULT ''`，`resume_round INTEGER NOT NULL DEFAULT 0`。真列，不塞 `meta`。步骤 7 未做时，同一事务从 `tasks` 回填，其它 kind 保持默认。步骤 7 已做则不回填历史。
- 只有 `failed` 写非空 `failure_reason`。`completed` / `timeout` / `cancelled` 写 `''`。分身与定时没有这列的历史，保持 `''`。
- `skipped` 是第七值（D151 的重叠 / 停机错过），**不是**另一个状态机分支：定时运行的 `status` 原样抄进 `work_items`，`skip_reason`（`overlap` / `restart-miss`）与 `scheduled_at`（被跳过的那个槽位）一起抄。只有 `routine_run` 会是它；C1-g 的 `applyWorkStatus` 不为它开转换（跳过行不经过状态机）。详见[迁移规格 §1](01-spec-workitems-migration.md)。

### 2.2 合法迁移

唯一写口 `applyWorkStatus`。`UPDATE … WHERE id=? AND status=?`，影响 0 行就丢弃：不写事件、不发回执、不改 `failure_reason`。

| 从 | 到 | 触发 | 副作用 | 事件 |
|---|---|---|---|---|
| queued | running | `open` 提交成功 | 写 `session_conversation_id`、`runtime_task_id` | 不写 |
| queued | failed | `open` 抛错（目标 Bot 不在等） | `error`、`completed_at` | `open-failed` |
| queued | cancelled | 未启动就取消 | `completed_at` | `cancel` |
| running | completed | `report`，按今天的结算条件 | `result`、`completed_at`、`failure_reason=''` | `terminal:completed` |
| running | failed | `report` 未完成，或 `failBoard` | `error`、D146 的 reason、`completed_at` | `terminal:failed` |
| running | timeout | `waitBounded` 到点 | 超时文案、`completed_at`、reason `''` | `terminal:timeout` |
| running | cancelled | `cancel` / 全部停止 / `abort` | 已是终态则这条走不进 | `cancel` |
| failed | running | **仅** assignment、`failure_reason='turn_limit'` 的 continue claim | `resume_round+1`；reason **保持**到新一轮 `report` 覆盖 | `continue:<round>` |

禁止：终态互改；`running→queued`；`completed` / `cancelled` / `timeout` → `running`；reason 不是 `turn_limit` 时 `failed→running`；六个以外的字符串。同态进展只改 `progress` / `updated_at`，不是迁移。

事件表（不进现有 `audit`，那张表是工具放行）：

```sql
CREATE TABLE IF NOT EXISTS work_item_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  at INTEGER NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  UNIQUE (work_id, event_key)
);
```

先 CAS 成功再插入。UNIQUE 冲突 = 重放，状态已是目标就当成功返回。

### 2.3 乱序与重放

秩：`queued=0`，`running=1`，四个终态都是 `2`。到来事件的秩低于当前行：丢弃。两条不同终态：先提交的赢，后到的（含「超时覆盖取消」）丢弃。SSE 不回写投影。payload 带 `status` 与 `updated_at`；客户端只采用 `updated_at` 更大的一条。重连以 `GET` 投影为准，不靠重放重建终态。

## 3. C1-h 送达账本

列就是迁移规格里的 `work_items.delivered_at`。NULL = 还没送到。非 NULL = 父会话里有对应 entry，且**不是** `withdrawn`。执行方 DM 上的 `report-copy` 卡片不写这列。

`meta.receipt`：`required`（要巡检）/ `silent`（定时成功但空或 `[SILENT]`，D122）/ `waived`（父会话不在，或分身的父工单已终态——今天 subagent 会丢掉这条 follow-up）/ `exhausted`（放弃）。进终态时必须写上其中一个。巡检只看 `receipt='required'`。历史行的 `meta` 是 `{}`，**不补** `required`，避免把旧的静默运行重新叫醒。

### 3.1 何时写 `delivered_at`

确认函数读 requestId 对应的提交，不看 `submit()` 的返回：

| 看到的 | 动作 |
|---|---|
| 没有记录 | 保持 NULL |
| `withdrawn` | 保持 NULL |
| input 仍排队 | 保持 NULL（停止还会撤） |
| 已结算，或 `type:'write'` 已进时间线 | 写当前时间 |

撤回排队 input 的那一处若撤的是回执，不要把已经是 NULL 的列写成「已送达」。写点在确认之后，撤回就碰不到已写上的值。

前缀只加在 `src/runtime/work-ids.ts`（该文件规定别处不得拼）。底座对**已知** requestId 会交回第一条，**含已死的**。所以：

- 记录不存在：用原 id 再交一次。
- 记录已死：用一次 `:re` 后缀。禁止 `:re2`。
- 原 id：`report:<id>`（round>0 则 `report:<id>:<round>`）、分身现有回执 id、取消用新的 `report-cancel:<id>`（今天的 `app.note` 没有 requestId，重放会叠两条）。
- 取消仍是 `type:'write'` + `app.note`，不改 kind，不叫醒模型。

### 3.2 巡检

`listen` 之后 30s 首扫，其后每 60s。进程内一个 timer，不建 `scheduled_tasks`。重叠用旗标丢掉。不加 `delivered_at` 索引（表小，迁移规格禁止预建索引）。

退避写在 `meta.next_check_at`：60s、120s、240s，封顶 15min。排队中的 input 只观察、不提交。`meta.receipt_attempts` 只在真正 `submit` 时从 0 改 1，用 `json_extract` 为 0 或缺失当条件抢，输的那个不提交。提交同时写 `meta.receipt_id`。已有 `receipt_id` 的行不再 `submit`，只等它离开排队后写 `delivered_at`。`:re` 也撤回或 15min 仍无 entry → `exhausted`，再写一条 display-only（`report-exhausted:<id>`，失败也不再试）。

### 3.3 合并

桶的键是 `origin_conversation_id`。`report` 相位**不得** `sleep` 等窗口；行先落成终态 + `receipt=required`，定时器来刷。重启按 `completed_at` 重放同一条规则，不把窗口重新算 60s。

**可合并**：`kind` 为 assignment 或 subagent，`status` 为 `completed` / `timeout`，或 `failed` 且 reason 是 `''` / `unknown` / `provider_error`。

**绝不合并**（立即按自己的 id 交，且不推动 debounce）：`decision` 与 `blocked`（C1-d 的进展，不是终态回执）；`failure_reason='turn_limit'`；`cancelled`；全部 `routine_run`。

刷桶：`flushAt = min(openedAt+120_000, lastAt+60_000)`，`openedAt` / `lastAt` 取桶内 `completed_at`。下一条 `completed_at >= flushAt` 就另开桶。

- **59s**（0 与 59）：59 < 60，并进同一桶，flush 在 119s。一条。
- **61s**（只有 0 与 61）：0 的 flush 在 60s 已发生，61 另开。两条。
- **121s**（0、50、100、121）：50、100 在硬顶前并入，flush 在 120s；121 另开。100 在、121 不在。

桶里只有 1 条：用原来的单条 input 与原 requestId，不用批形状。≥2 条才合并，并且**不再**发各条自己的 input。

合并后的提交：

```text
type: 'input'
whenBusy: 'followUp'
requestId: report-batch:<originConversationId>:<openedAt>
content: 见下
entry.kind: 'app.bot-message'
entry.data: {
  direction: 'reply', notice: 'work-batch',
  from: <父 Bot>, to: <父 Bot>, at: <flushAt>,
  text: <与 content 相同>,
  batch: { openedAt, closedAt,
    items: [{ workId, kind, status, title, failureReason, text }] }
}
```

不写 `taskId`。写了会按 [协作](../../architecture/collab.md) 的时间线规则折进一张工作卡，把同窗其它项盖住。`items` 按 `completed_at`、再按 `id`。正文：

```text
[本窗口 N 项回执]

[任务 #id 完成] 标题
正文

请据此向用户汇总，或决定下一步。
```

标题句沿用今天的单条标题（完成 / 超时 / 未完成）。`text` 是这条单独回执会用的正文，截断 500。批的 `delivered_at` 在这条 entry 确认可见后，一次性写上桶内每一行。

## 4. 与 C1-d、定时直投的交界

C1-d 的 `app.work-progress`、`work_decisions`、`decision:<progressId>` 不写 `delivered_at`，不进桶，不共用 60s 限频的那个时钟。决定卡的回答 input 禁止收进 `report-batch`。

定时直投（实现规格里的 S-a；03 设计稿字母是反的）仍由那篇交卡片。本篇只规定账本：`type:'write'` 的卡片在 entry 可见后写 `delivered_at`；静默成功写 `receipt=silent`，列保持 NULL；`deliver=wake` 的叫醒 input 走 §3.1，不进合并桶。步骤 7 之后没有 `notified_at`，跟进按钮改看 `delivered_at IS NOT NULL`。在此之前若直投已合入，两列写同一个时间，避免只回滚账本时按钮全灭。

## 5. C1-i 拆文件

现状 2672 行。三刀，都是纯搬移。`Platform` 的公开方法名、参数、返回值不变，方法体改成一行转发。`src/routes/**` 继续 `import type { Platform }`，不 import 新文件。

| 新文件 | 拿走 | 行数目标 |
|---|---|---|
| `conversation-service.ts` | 会话归属、建会话、发消息、队列四操作、`abortThread`、transcript / 订阅 | ≤ 900 |
| `collab-service.ts` | 派单、插话、续跑、取消、分身、`sendBotMessage`、`reportToUser`、对账 | ≤ 450 |
| `uploads-service.ts` | `sendFile`、删附件、上传 GC | ≤ 350 |

`Platform` 留下构造、`start` / `stop`、设置、审批、记忆 / 技能 / 定时的转发，目标 ≤ 1100。`previewStopAll` / `stopAllWork` **留在 Platform**：它编排会话中止和协作取消，搬进任一侧都会成环。

依赖只允许：`routes → Platform → 三个服务 → db / harness`。三个服务禁止 import `platform.ts`。`ConversationService` 禁止 import `CollabService`。协作要建会话时，用 Platform 注入的函数字段，不回指类。

顺序：上传 → 会话 → 协作。每刀一个 PR，每刀都跑 `npm run typecheck` 与全量 `npm test`。公开方法名集合 diff 为空（D129）。现有测试的断言不改；只允许改 import 路径。路由的路径、状态码、body 字段无 diff。

> **落地注记（C1-i 第一刀 · 上传，PR #234）**：开单时 master 到 `8981ef2`（C1-h 的 H4b 已合，前置满足），`platform.ts` 已 **4032 行**——本节开头的 2672 是 `ad336f2` 的事，本刀按 4032 重新量。**未开新决策号**，沿用 S-h 的口径（纯搬移写在落地注记里）。
> 本刀只搬上传：`sendFile`、`deleteAttachment`（连带 `scanAttachmentReferences` / `auditSendFile` / `currentRoundUsage`）、`uploadsUsage`、`startUploadsGc`、`runUploadsGcNow` 与私有字段 `uploadsGc` → `src/runtime/uploads-service.ts`（424 行）。`Platform` 上这五个方法只留一行转发，**公开方法名集合 113 → 113、diff 为空**（D129 证明法）；私有成员少四个、多一个 `private readonly uploads`。
> 函数体逐字搬移（搬走的 328 行代码加文档按替换表处理后与新文件逐行相等）。机械替换只有六类共 20 处：`this.store` / `this.harness` / `this.threads` / `this.live` / `this.db` → `this.deps.*`、`this.uploadsGc` → `this.gc`；另外 logger scope 从 `platform` 改成 `uploads`（与 `work.ts` / `maintenance.ts` 一致），是本刀唯一对外可观察的差异。
> `entryOf` **没搬**：它同时被 `answerWorkDecision`（决定卡）用，删附件只是第二个调用方，所以仍留在 `Platform`，以函数字段注入——`deleteAttachment` 里就变成 `this.deps.entryOf(...)`，函数体一字未改，也没有第二份实现。
> `platform.ts` 4032 → **3720** 行（−312）。本节表格的「≤ 350 行」是 2672 行基线时的估计：424 里超出的是 import（30）、常量（12）、`DeleteAttachmentResult`（19）、依赖接口（14）、类壳与 `stop()`（13）——纯代码与文档 328 行仍在 350 以内，再压只能删注释，那就不叫纯搬移了。`Platform.stop()` 走 `this.uploads.stop()`，停机顺序不变（GC 仍在 `scheduler` / `receiptSweep` / `batchFlush` 之后）。

> **落地注记（C1-i 第二刀 · 会话，PR #235）**：开单时 master 到 `d8aaff6`（第一刀已合），`platform.ts` 已 **3720 行**，本刀按这个数重新量。**未开新决策号**（同第一刀口径）。
> 本刀只搬会话：会话归属（`whoIs`）、建会话（`initThread` / `ensureDmThread` / `createTaskWorkerConversation` / `listThreads` / `thread` / `dmActivities` / `archiveThread` / `resetThread`）、发消息（`sendUserMessage` 与它的队列快照 / 撤回 / 回放 / 占位输入）、`abortThread`、队列四操作（`steerQueueItem` / `interruptQueueItem` / `editQueueItem` / `cancelQueueItem`）、transcript / 历史分页 / 主题、live 状态与订阅 → `src/runtime/conversation-service.ts`。`Platform` 上 24 个公开方法只留一行转发，**公开方法 105 → 105、公开面（含 8 个公开字段）113 → 113、diff 为空**（D129 证明法）；私有方法少 10 个、私有字段多一个 `private readonly conversations`。
> 函数体逐字搬移：34 个成员块 **826 行**（代码 + 文档）按替换表处理后与新文件逐行相等（重生成 diff 为空）。机械替换 57 处 + 5 处去 `private`：`this.harness` → `this.deps.harness()`（17）、`this.threads`（10）、`this.subscriptions`（8）、`this.db`（6）、`this.threadQuery`（4）、`this.store`（3）、`this.toThreadEntry(` → `this.deps.live.toThreadEntry(`（2）、`this.live.`（2）、`this.models` / `this.enqueueDmDistill` / `this.releaseApprovals` / `this.queuedHandoffs` / `this.markInterruptedHandoffs` 各 1。去 `private` 的五个（`abortWithQueueRecovery` / `requeueWithdrawn` / `noteInterruptedHandoffs` / `writeSystemNote` / `queuedUserMessageCount`）是 `Platform` 一侧（`previewStopAll` / `stopAllWork`）要调的。
> **留在 `Platform` 但被会话侧调用的**（都以函数字段或同一实例注入，没有第二份实现）：审批 `releaseApprovals`、记忆蒸馏 `enqueueDmDistill`、协作的 `queuedHandoffs` / `markInterruptedHandoffs`（第三刀）、以及**订阅表本身**——`Platform.stop()` 按原顺序扫一遍关掉、`test/subscribe.test.ts` 也直接摸它，所以那个 `Map` 留在 `Platform`，服务只往里写。`toThreadEntry` 的包装同样留下（`renderEntryWindow` / `lastUserMessage` 还在用），服务里按 `thread-query.ts` 的成例直接走 `this.deps.live.toThreadEntry(...)`。
> `previewStopAll` / `stopAllWork` **没搬**（本节表格的口径：它俩编排会话中止和协作取消）。它们调会话侧的 `liveState` / `abortWithQueueRecovery` / `requeueWithdrawn` / `noteInterruptedHandoffs` / `writeSystemNote` / `queuedUserMessageCount`，改走 `this.conversations.*`，**行为一字不变**（G-60 的 `fromOwnRun` 分支没动，`test/stop-all*.test.ts` 原样绿）。
> `platform.ts` 3720 → **2982** 行（−738：−837 搬走，+120 转发与接线，−21 空行归一化）。收口前 rebase 到 `7b44ffd`（H4b 收尾单 #233 在同一文件 +42 行，与旁的 1466–2502 区零重叠）：同步后 **3762 → 3024**，净 −738 不变。`conversation-service.ts` **959 行**里，搬来的代码 + 文档 826 行，其余 133 是 import（37）、`log`/`ctx`（2）、扫描常量（3）、`QueuedInput`（11）、依赖接口（27）、类壳（3）、两个模块级小函数（11）、空行。本节表格的「≤ 900」是 2672 行基线时的估计：**搬走的 826 行在 900 以内**，959 超出的是这些壳。
> 唯一对外可观察的差异：logger scope `platform` → `conversation`，四条 `log.warn` 换了前缀（`dmActivities` 一条、`subscribe` 三条）。

> **落地注记（C1-i 第三刀 · 协作，PR #237）**：开单时 master 到 `9074be9`（第二刀已合），`platform.ts` 已 **3024 行**，本刀按这个数重新量。**未开新决策号**（同前两刀口径）。**三刀到这里做完**，本节表格里那三个文件齐了。
> 本刀只搬协作：派单 / 插话 / 续跑 / 取消 / 分身（`assignTask` / `messageTask` / `continueTask` / `cancelTask` / `cancelSubagent` / `spawnSubagent` 门面 / `settleTasksOfDeletedBot` / `updateTaskProgress` / `markTaskDriver` / `clearTaskDriver` / `dispatchDepth` / `conversationBusy`）、`sendBotMessage`、`reportToUser`（连同模块级契约 `ReportToUserCode` / `ReportToUserInput` / `ReportToUserResult` / `checkReport` / `PROGRESS_WINDOW_MS` / 五条文案常量 / `codePoints` / `truncated`）、对账（`reconcileBoardTasks` / `reconcileSubagentRuns` / `staleRunningWork` / `tasks`）与三个私有钩子（`queuedHandoffs` / `markInterruptedHandoffs` / `refreshBeforeDispatch`）→ `src/runtime/collab-service.ts`（547 行）。
> `Platform` 上 17 个公开方法只留一行转发，**公开方法 108 → 108、公开字段 8 → 8、公开面 116 → 116、名字集合与顺序 diff 为空**（D129 证明法；改前改后各导一份名单，同一个脚本跑两边）；私有方法少 3（`queuedHandoffs` / `markInterruptedHandoffs` / `refreshBeforeDispatch` 进服务后去 `private`——`ConversationService` / `WorkService` / `SchedulerService` 的依赖闭包要调它们，`Platform` 侧接线改成 `this.collab.*`）、私有字段多一个 `private readonly collab`（25 → 26）。
> 函数体逐字搬移：三段共 **486 行**（代码 + 文档：契约 107 + tasks/report 345 + 对账 34）按替换表处理后与新文件对应段逐行相等，三段 `diff` 都是 0 行。机械替换 42 处：`this.work.`（15）、`this.db.`（8）、`this.harness.` → `this.deps.harness().`（6）、`this.threads.`（4）、`this.store.`（2）、`this.whoIs(` / `this.listThreads(` / `this.approvals.releaseApprovals(` 各 1，另 3 处去 `private`、1 处 `codePoints` 加 `export`（留在 `Platform` 的 `answerWorkDecision` 从新文件 import 它，没有第二份实现）。
> **依赖方向**：`collab-service.ts` 不 import `platform.ts`，也不 import `conversation-service.ts`（规格 §5）。协作里有三处用得到会话侧：`whoIs` / `listThreads` 以**函数字段**注入；建会话走 `threads.ensureDmThread`——`ThreadService` 是三个服务共用的索引 / 文档服务（`UploadsService` / `ConversationService` 也直接拿它），不是会话服务本身。
> `previewStopAll` / `stopAllWork` 留在 `Platform`，**这两个方法本刀一行没改**：它们编排的是 `this.work.listInitiated` / `stopInitiated` 与 `this.conversations.*`，从来不直接调搬走的那些方法，所以没有成环，也没有「改走 `this.collab.*`」这一步。G-60 的 `fromOwnRun` + `control.terminate`（`bot-comm.ts` + `stopAllWork`）没动。决定卡的读取与回答（`workStatusOf` / `decisionClosedReason` / `decisionOf` / `answerWorkDecision`）也留在 `Platform`：本刀清单里的 `reportToUser` 只负责**写**那张卡。
> `report_to_user` 的契约搬走了但**导出面留在 `Platform`**（`export { PROGRESS_WINDOW_MS }` + `export type { ReportToUserCode, ReportToUserInput, ReportToUserResult } from './collab-service.js'`），所以 `test/work-progress.test.ts` 的 import 与 `services.ts` 的 `ReportToUserResult` 都不用改，**`test/` 本刀零 diff**。
> `platform.ts` 3024 → **2654** 行（净 −370；`git diff --stat` 是 +52 / −422——转发方法的签名行与被搬走的签名行相同，git 把它们配成「保留」，只把函数体算成改动）。收口前 rebase 到 `a86e248`（P-e 后半 #236 在同一文件净 +22 行，冲突只在 import 段）：同步后 **3046 → 2676**，净 −370 不变，`collab-service.ts` rebase 前后逐字节相同（公开面 rebase 后是 108 → 108，`applyUploadsRetention` 是 #236 加进来的）。`collab-service.ts` **547 行**里，搬来的代码 + 文档 486 行，其余 61 是 import（20）、`log`/`ctx`（2）、依赖接口与说明（22）、类壳与 `spawnSubagent` 门面（17）。本节表格的「≤ 450」是 2672 行基线时的估计：**搬走的 486 行已超 450**，超出的是 `report_to_user` 的校验器与契约（107 行，跟着实现走）；再压只能删注释，那就不叫纯搬移了。
> 唯一对外可观察的差异：logger scope `platform` → `collab`，五条 `log.warn` 换了前缀（`markInterruptedHandoffs` 一条、`refreshBeforeDispatch` 一条、`sendBotMessage` 一条、`reportToUser` 两条）。
> **三刀总账**：`platform.ts` 4032 → **3720**（上传 #234）→ **3024**（会话 #235）→ **2654**（协作 #237），净 **−1378（−34%）**。三个新文件合计 1930 行：`uploads-service.ts` 424、`conversation-service.ts` 959、`collab-service.ts` 547。`Platform` 的公开面三刀都是 diff 为空（每刀开单时各导一份「改前 / 改后」对比；本刀 108 个公开方法 + 8 个公开字段 = 116 → 116，集合与顺序都不变）。私有成员按三刀各自的注记累计：私有方法 −4 / −10 / −3，私有字段 −1+1 / +1 / +1。




## 6. 测试

时钟注入，不真等。

**C1-g**

| # | 场景 | 期望 |
|---|---|---|
| 1 | queued → running → completed | 仅 `terminal:completed` 一行事件；无 `queued→running` 事件 |
| 2 | completed 之后再来 running | status 仍 completed，`updated_at` 不变，无新事件 |
| 3 | 同一 `terminal:failed` 交两次 | 一行事件，回执 requestId 只提交一次 |
| 4 | 取消与超时同时 | 先写入的终态留下，另一个影响行数 0 |
| 5 | `turn_limit` 的 failed 被 continue | `running`，`resume_round+1`，reason 仍是 `turn_limit` |
| 6 | 同一行没有 claim，只重放 running | 停在 failed |
| 7 | 走 `applyWorkStatus` 写 `skipped` | 写口拒绝（合法迁移表里没有这条），行不变；`skipped` 只能由定时运行直接落列（D151） |

**C1-h**

| # | 场景 | 期望 |
|---|---|---|
| 1 | `submit` 抛错 | `delivered_at` 仍 NULL |
| 2 | input 还在排队 | 仍 NULL；巡检不提交第二次 |
| 3 | 排队被撤回 | 原 id 不再用；恰好一次 `:re`；第三次扫描不 `submit` |
| 4 | 两条完成，间隔 59s | 一条 `report-batch`，两行 `delivered_at` 相同，无各自的 `report:` |
| 5 | 间隔 61s，中间无其它项 | 两条单条回执，requestId 都不是 `report-batch` |
| 6 | 0 / 50 / 100 / 121 | 前三条在同一批，121 单独 |
| 7 | 窗口内插入 decision、blocked、`turn_limit`、取消 | 四条各自立即送达，不在 `batch.items` 里，也不把 flush 往后推 |
| 8 | 静默定时成功 | `receipt=silent`，`delivered_at` NULL，巡检不提交 |
| 9 | 两个巡检重叠，且原提交已死 | 只有一个 `:re` |

**C1-i**

| # | 场景 | 期望 |
|---|---|---|
| 1 | 拆前拆后的 `Platform` 公开方法名 | diff 为空 |
| 2 | `src/routes` | 无新服务的 import |
| 3 | `npm run typecheck` 与全量测试 | 绿；不改已有断言 |
| 4 | 现有「派单 → 回执」用例 | 不改断言也过 |
| 5 | `conversation-service.ts` 的 import 图 | 没有 `platform.ts`，也没有 `collab-service.ts` |

## 7. 风险

1. **状态倒退**：重放或 SSE 若绕过 CAS，终态会被 `running` 盖掉。只留一个写口。
2. **回执丢**：`submit()` 一返回就写 `delivered_at`，随后停止撤掉排队 input。必须等不可撤回。
3. **重复回执**：桶与单条各发一次，或 `:re` 和原 id 同时活着。桶 ≥2 时禁止再发单条；原 id 未死时禁止 `:re`。
4. **补投风暴**：巡检不抢 `attempts`，或 `exhausted` 之后清回 NULL。`attempts` 到 1 就停，放弃后不改回 `required`。
5. **拆分循环依赖**：`stopAllWork` 若搬进会话服务，会话会去调协作，协作又要建会话。编排留在 Platform。
6. **和路由层耦合**：新服务若出现在路由参数里，公开面就不再是 `Platform`。路由 import 作为验收，不是约定。
7. **相位里睡觉**：在 `report` 里等 60s 会占着 harness 任务。窗口只由进程内定时器刷。
8. **历史 reason 丢失**：步骤 7 已 DROP `tasks` 之后无法回填 `failure_reason`。C1-g 尽量在步骤 7 之前补列。

## 8. 差异

1. 顺序比 01 / 00 更严：C1-i 等 C1-h，不跟 C1-g 并行。
2. 补 `failure_reason` / `resume_round` 两列。不改迁移规格那张 CHECK。
3. `skipped` **在** status 里（迁移规格 §1 的第七值，只由定时运行产生），但不经过 C1-g 的状态机：不新开转换、不写事件、不发回执。
4. 取消回执补 `report-cancel:<id>`，kind 仍是 `app.note`（主列表不画这种正文；改可见卡片属于工作卡，不在本篇）。
5. 00 写 platform.ts 2490 行，现为 2672。
6. 上传单独成文件。01 只点名会话与协作两个服务；留在 Platform 里会让拆完仍超过 1400 行。

## 9. 待拍板

无。§8 的六条按本篇实现，不必再选。
