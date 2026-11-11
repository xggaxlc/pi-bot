# G3b / G4b 实施方案（`app.work` 三 kind + `finalizeRun` 拆解）

> 基线 `origin/master` @ `fe51ba9`。任务单写的 `3c05c6f` 之后，master 又合入了 #188（G3，`app.work` v1 的 routine 路径）、#190 / #191（G4 / G4b 发布门口径）。`scheduler.ts` / `work.ts` / `assignment.ts` / `subagent.ts` 相对 `3c05c6f` 没有行为 diff；行号以 `fe51ba9` 为准。
> G4 的窄函数 `markStarted` **还不在 master**，在 `feat/work-g4`（本篇按那个签名写，合入后以 master 为准）。
> 上位方案：[c1g-h-i-plan.md](c1g-h-i-plan.md) §1.3 / §1.6 裁定框。决策：[D162](../archive/decisions-history.md)、[D163](../archive/decisions-history.md)。
> 只出文档。每条标【事实】或【建议】。不写未测的耗时 / 行数以外的数字；行号都是本基线读到的。

## 0. 结论

1. **G3b 把 `run` / `drain` 补进同一个 `app.work` v1，不升版本、不写 `migrate()`、不换任何 `createTask`。**【建议】`routine_run` 继续 `open → await → report`（没有 `drain`）。`assignment` / `subagent` 用 `open → run → drain → report`。续跑轮不是第三个 kind：工单撞 `turn_limit` 是**同一行**再起一轮，`initial()` 直接从 `run` 开始；分身续用仍是**新行** + `reusedConversationId`。
2. **`finalizeRun` 拆成 `settleRoutine` + 现有通知。** `settleRoutine` 只动调度账和运行行上 apply 不写的列，然后归档、`armTimer()`。它**不**调用 `applyWorkStatus`，**不**调用 `notifyOwningBot`，**不**写 journal。【建议】`delivery.routine` 是「静默判定 + 现有通知 + journal」的适配器，不是整份 `finalizeRun`。
3. **版本：G3b 与 settle 抽函数进 0.4.0；换 `createTask` 的 G4b-wire 进 0.5.0，并且与 H4 同一个 tag。** 0.4.0 的发版说明**不**宣称账本终态写口已接管工单 / 分身 / 定时。理由在 §3.3。这是 D163，收窄 c1g 方案 §4 里「G4b 拖住 0.4.0」那句，不改 D162 的时钟口径。
4. **热路径上已经没有第二张运行表。**【事实】`BotDb.upsertScheduledTaskRun` / `listScheduledTaskRuns` / `getScheduledTaskRun` 读写的是 `work_items` 且 `kind='routine_run'`（`db.ts:1408`、`db.ts:1522` 起，语句在 `work-items-mutate.ts:293` 的 `upsertRoutineRow`）。`notifiedAt` 读的是 `delivered_at`（`work-items-read.ts:312`）。裁定框里的「`scheduled_task_runs` 仍要写」按**这张投影**理解：历史、重叠、`notifiedAt` 继续靠这一行；**不要**把旧表 `INSERT` 捡回来。`status` 仍只走 `applyWorkStatus`（§2.2）。步骤 7 还没 DROP 旧表，旧表不是写口。

## 1. G3b：`assignment` / `subagent` 相位

### 1.1 和 routine 差在哪

【事实】今天四套定义、三套相位，不是一套：

| | routine（已在 `app.work`） | 工单 `app.assignment` v2 | 工单续跑 `app.assignment_resume` v1 | 分身 `app.subagent_run` v2 |
|---|---|---|---|---|
| 相位 | `open → await → report`（`work-task.ts:374` 起；文件头写明没有 `run` / `drain`） | `open → run → drain → report`（`assignment.ts:128`） | **没有 `open`**，`initial(input)` 直接 `run`（`assignment.ts:303-307`） | `open → run → drain → report`（`subagent.ts:135`，`migrate` 从 v1） |
| 谁建会话 | `open` 里 `createWorker` | `open` 里 `createTaskWorkerConversation`（`assignment.ts:155` 一带） | 不建，input 带 `taskConversationId` | `open` 建；`reusedConversationId` 非空则复用，不建（`subagent.ts` 的 `open`） |
| 提交 | 一次 `sched-exec:<runId>`，checkpoint `submitted` | `assign:<taskId>`（`assignRequestId`，`work-ids.ts:39`） | 再 `submit({ type:'continue', requestId: task-continue:<id>:<round> })`（`assignment.ts:329` 一带）。`continueTask` 在建任务**之前**已经用同一个 requestId 交过一次（`work.ts:543`） | `subagent-spec:<runId>`（`work-ids.ts:98`）。续用轮是**新的 runId**，所以是新的 requestId |
| 等待 | `sleepUntil` 切片 5 秒，时钟 `routineClock()` | `waitBounded`：**不读 `startedAt`，等满整窗**（`assignment.ts:680-688`） | 同左，墙钟从这一轮重新算 | `waitBounded` 用 `timeoutMs - (now - startedAt)`，下限 1ms（`subagent.ts:437-447`）。过点仍会先 `submit` |
| `drain` | 没有 | 会话仍忙就 `sleepUntil(now + 2000)`（`DRAIN_POLL_MS`，`assignment.ts:15`）。**带着 `failureReason`，不按「有没有助手文本」重算** | 同左 | 同形，2 秒（`subagent.ts:21`）。**没有 `failureReason`**：排空后按文本空不空定 completed / failed |
| 终态写口 | `apply` | `markTaskSettled`（无 CAS） | 同左 | `upsertSubagent`，`cancelled` 不覆盖 |
| 回执 | 注入的 `delivery.routine` | 父会话 `type:'input'`，`report:<id>` 或带 round（`reportRequestId`，`work-ids.ts:51`） | 同左，round > 0 才带轮次 | 父会话 `type:'input'`，`subagent-report:<runId>`（`work-ids.ts:100`），**不带轮次** |

【建议】G3b 是把上表右三列**搬进** `app.work`，不是把它们收成 routine 的 `await`。

- 版本保持 `1`，不写 `migrate()`。理由：本基线 `platform.ts:562` 的 `tasks` 数组**没有** `app.work`，没有任何在途 checkpoint。已有的 `open` / `await` / `report` 形状不变，routine 的在途（将来 G4 注册之后、G4b 换 `createTask` 之前仍是零条）不会因为多了两个相位函数而读不懂。
- `routine_run` 的 `open` / `await` / `report` **逐字留着**。`test/work-task.test.ts` 的断言不改。禁止把 `assignment.ts:688` 的满窗 `setTimer` 写进 `await`，也禁止把 `scheduler.ts:1424` 的赛跑写进 `run`。
- 工单 / 分身的墙钟不在本刀修（D162 第 2 条，C1-b）。`run` 通过**注入端口**调用现有 `waitBounded`，函数体不改、不搬进 `work-task.ts`。`work-task.ts` 里仍然不得出现 `setTimer`。

### 1.2 每个相位做什么、checkpoint 存什么、崩溃从哪恢复

【建议】checkpoint 在现有联合类型上**加**相位，不替换 `await`：

```ts
| { phase: 'open' }
| { phase: 'await'; workerConversationId: string; startedAt?: number; deadlineAt?: number; submitted?: boolean } // 仅 routine，已有
| { phase: 'run'; sessionConversationId: string; dmConversationId?: string; startedAt: number
    failureReason?: string; turns?: number; maxTurns?: number; errorText?: string }
| { phase: 'drain'; /* 与 run 同一组字段 */ }
| { phase: 'report'; workerConversationId: string; dmConversationId?: string
    status: WorkTerminalStatus; result: string; error: string
    failureReason?: string; turns?: number; maxTurns?: number; errorText?: string }
```

`result` 就是今天工单的 `answer`、分身的 `answer`、routine 的 `result`。不要三套字段名。

`initial`：【建议】`input.resume === true` 时返回 `phase:'run'`（会话 id、`startedAt` 用调用方传入的「现在」，`failureReason:''`），与 `assignment.ts:307` 一样。其它返回 `{ phase:'open' }`。续跑轮**不进 `open`**，否则会再 `createWorker` 出一个新会话。

| 相位 | 做什么 | checkpoint 在返回前必须已经有 | 崩溃重放 |
|---|---|---|---|
| `open`（routine） | 现状：建会话、`stampOpenColumns`、进 `await` 且 `submitted:false` | `workerConversationId` + 时钟的两个绝对时刻 | 相位重入。会话创建今天就不是幂等的（没有 requestId）。重放可能多一个会话——**与今天 `defineRunTask` 的 `open` 同一风险**，本刀不新发明幂等键 |
| `open`（工单，非 resume） | 建工单会话；`apply(queued→running)`，带 `runtimeTaskId`、`sessionConversationId`、`startedAt`。**不写 `deadlineAt`**（这套钟不读它，写了就是假的截止时间）。DM 上的 inbound 卡仍是 `type:'write'` + `task-card:<id>:open` | `phase:'run'` + 两个会话 id + `startedAt` + `failureReason:''` | 已是 `run` 则不会重入 `open`。死在 `apply` 之前：行还是 `queued`，重放再 `apply` 一次（`queued→running` 不写事件，`work-status.ts` 的 `eventKeyOf`）。死在 `apply` 之后、commit 之前：重放时 `apply` CAS 0 行且行已是 `running`，当成成功，再 commit `run`。禁止再插一行 |
| `open`（分身，无 reused） | 建会话；行若仍是 `queued` 则 `apply(queued→running)` | 同上，`dmConversationId` 不填 | 同工单 |
| `open`（分身，有 `reusedConversationId`） | **不建会话**。会话没了：`apply` 到 `failed`（行是 `queued` 就 `queued→failed`，已是 `running` 就 `running→failed`），`error` 用今天的「会话已经不在了」，然后抛错让 harness 停在 faulted。禁止为了补会话再 `createWorker` | 不进 `run` | 重放走同一条失败，CAS 0 行就停 |
| `run` | 按 kind 提交上表那个 requestId；`waitBounded`；工单在 `submit` 前 `markTaskDriver`、`finally` 里 `clearTaskDriver`（`assignment.ts:209` / `:248`，续跑轮 `:321` / `:344`）。分身**不**注册 driver。忙 → commit `drain` 再 `sleepUntil(2000)`。不忙 → 读答案，commit `report` | 见上 | requestId 已存在则 pi-durable 交回同一次提交（D42），不会再开一轮。`drain` / `report` 已 commit 则不会重入 `run` |
| `drain` | 见 §1.3。超时进 `report` 且 `status:'timeout'`、`failureReason:''`（工单今天就是把超时的 reason 清掉，`assignment.ts` 的 timeout 分支）。分身超时同形 | `phase:'report'` 或再次 `sleepUntil` 同一份 `drain` checkpoint | 重放继续轮询。不要在 `drain` 里重新 `submit` spec / `continue` |
| `report` | 先 `apply(running→目标)`。工单 / 分身然后 `delivery.terminal`；routine 然后 `settleRoutine` 再 `delivery.routine`（顺序见 §2.3）。最后 harness terminal | 本相位不再改 checkpoint | `apply` 0 行且行已是**目标**终态 → 仍交付（G3 落地注记，`c1g-h-i-plan.md` §1.7）。行是**别的**终态 → 不交付、不 settle。交付抛错不吞，harness 重入；挡住第二次卡片的是 requestId，不是 CAS |
| `abort` | 有会话 id 就 `abortWorker`（**不带** `{ background: true }`）。`apply(running→cancelled)`，失败再试 `queued→cancelled`（G3 已有这支）。routine 再 `settleRoutine({ countRun: false })`。然后 `delivery.cancel`。工单 / 分身**不**动 `scheduled_tasks` | — | `apply` 没赢（行已是别的终态）则不再发取消 note |

工单 `open` 失败、`run` / `drain` 抛错：【建议】用 `apply` 把非终态行写成 `failed`，`failureReason:'unknown'`，`error` 是异常文本。不要再调 `failBoard` → `markTaskFailed`（那是旧三表时代的 upsert，`assignment.ts:23`）。行已经是终态则不动。

`queued→running` 允许的字段只有 `progress` / `sessionConversationId` / `runtimeTaskId` / `startedAt` / `deadlineAt`（`work-status.ts` 的 `WorkStatusField`）。多传一个 `result` 会被 `unused-field` 拒绝，整次不写。

### 1.3 `drain`、`continueId` 的两种语义、`abort({ background: true })`

【事实】`drain` 不是「再跑一轮模型」。它只等**已经落进同一会话**的 steer / followUp 排空，然后把**这一轮**的结论送去 `report`。工单的插话不建新任务（`work.ts` 的 `messageTask`）。分身运行中的 `continueId` 也不建新任务（下面）。

【建议】`drain` 的判定保持今天的两份，不要合成一个「有文本就算完成」：

- 工单：`sessionBusy` 为真 → 再睡 2 秒，checkpoint 原样（含 `failureReason` / `turns` / `maxTurns` / `errorText`）。为假 → `failureCopy(...)` 有值则 `failed`，哪怕助手文本非空；否则文本非空 `completed`，空则 `failed`。这是 D146：撞轮次但吐了半句，仍是 `failed` + `turn_limit`，不是 `completed`。
- 分身：同样先看忙和墙钟；排空后**只看文本**（`subagent.ts` 的 `drain`）。不要给分身发明 `failureReason`。
- 父工单已终态：分身 `report` 丢掉 follow-up（`parentWorkOrderIsTerminal`，今天在 `subagent.ts` 的 `report`）。搬进 `delivery.terminal` 的分身适配器，**不要**搬进 `drain`（`drain` 仍然要把自己的行写成终态）。

【事实】`continueId` 两种语义在 `WorkService.spawnSubagent`，由尖端行的状态决定，调用方不选（`work.ts:1071-1089` 的注释，D149）：

1. **已结束**：新的 `work_items` 行、新的 runId、`continue_of` / `round`，新的 harness 任务，占一个并发槽。`open` 复用 `subagentConversationId`，不建会话。
2. **还在跑**：`steerSubagent`。不建行、不 `createTask`、不占槽。忙则退成 `followUp`（`work.ts` 的 `steerSubagent`）。

【建议】G3b / G4b **不把这个分支搬进 durable 任务**。`app.work` 只承接第 1 种（input 带 `reusedConversationId`）。第 2 种继续停在 `spawnSubagent` 里，G4b-wire 改 `createTask` 时这条分支一个字不动。工单**没有** `continueId` 入口：撞轮次是 `message_task` → `continueTask`（`work.ts` 里 `failureReason === turn_limit` 那支），不是 `assign_task(continueId)`。01 的目标句和 `work-kind.ts` 注释里的 `continueId` **不要在本刀实现成第二个入口**。

【事实】`abort(ctx, { background: true })` 的实测口径（要继承，不重新解释）：

- 普通 `abort()` 不跨 `background` 边界。DM 停止不杀挂在 DM 上的工单、分身、定时（D131.4；`platform.ts` 的停这一轮不带 `background`）。
- `abort(ctx, { background: true })` 会 `#walkDown` 跨过 background，**连挂在同一条 DM 上的定时运行一起停**，并且不写看板行（`00-overview.md` 的「全部停止」、`01-bot-session-collab.md` §1.3 / §3.6、`01-spec-stop-all.md`）。
- 续用轮的任务挂在**父会话**上，`background: true`，与第一轮并列。子会话的 owner 仍是**已经终态的第一轮任务**。只 `abortTask` 停不住会话里正在跑的那一轮（`01-spec-subagent-continue.md`；工单续跑同形，`01-spec-turn-limit.md`）。
- 父会话 `abort(ctx)` 不带 background：第二轮仍 `running`。带 `{ background: true }`：测试只记录 `reached`，**不作为实现依据**（`01-spec-subagent-continue.md` 测试 1）。产品保证是按行显式 `cancelTask` / `cancelSubagent`。

【建议】G3b 的 `abort` 对 worker 调 `abortWorker`（会话级 abort，不带 `background: true`）。`cancelTask` / `cancelSubagent` 继续：先 `abortTask`，续用轮再补一次会话 abort。禁止为了「停干净」对 DM 调 `abort(ctx, { background: true })`。全部停止仍显式遍历，默认不停 routine。

### 1.4 续跑轮：`turn_limit`、`markStarted`、`claimAssignmentContinue`、`resume_round`

【事实】三条写口今天都能动 `resume_round`，但只有一条该动：

| 写口 | 做什么 | 事件 |
|---|---|---|
| `claimAssignmentContinue`（`work-items-mutate.ts:191`） | `failed` + `kind='assignment'` + `failure_reason='turn_limit'` → `running`，`resume_round+1`，清 `completed_at` / `runtime_task_id`。0 行 = 没抢到 | **不写** |
| `applyWorkStatus(failed→running)`（`work-status.ts` 字段表） | 同一条 `WHERE`，同样 `resume_round+1`、清 `completed_at`；`runtimeTaskId` 不传就清空。reason **保持** `turn_limit`，留给下一轮 `report` 覆盖 | `continue:<新 round>` |
| `markStarted(db, workId, runtimeTaskId, now)`（`feat/work-g4` 的 `work-status.ts`，master 还没有） | 只在 `status='running'` 且 `runtime_task_id` 为空时填这一列。`changes=0` 返回 `false`。不改 status、不写事件 | 无 |

【事实】G3 注入口也叫 `markStarted`，但是四列落列（`WorkStarted`：`sessionConversationId` / `runtimeTaskId` / `startedAt` / `deadlineAt`，`work-task.ts` 的 `WorkTaskDeps`）。`feat/work-g4` 的注释写明**这不是同一个函数**。

【建议】

1. G3b 把注入口**改名为 `stampOpenColumns`**。只给「行生下来就是 `running`」的 routine `open` 用（claim 插行时没有 `queued`，`apply(queued→running)` 走不到）。只填还是 NULL 的列，不改 `status`，不写事件。
2. 导出名 `markStarted` 留给 G4 的窄函数。**禁止** `deps.stampOpenColumns = markStarted`。
3. `continueTask` 的抢占**只调** `apply(failed→running)`。禁止再调 `claimAssignmentContinue`：两个都调，`resume_round` 加两次，`task-continue:<id>:<round>` 和 `continue:<round>` 对不上。`claimAssignmentContinue` 本刀不删（回滚时旧 `continueTask` 还要它），热路径不再引用。
4. 顺序固定，和今天 `work.ts:505-565` 一致，只是把第 1 步换成 `apply`：
   1. `apply(failed→running)`。0 行：行已是 `running` → 答「已经在继续」；否则答「不是轮次上限」。
   2. `submit({ type:'continue', requestId: taskContinueRequestId(id, round) })`。没交上就回滚这一轮：`apply(running→failed, { failureReason:'turn_limit', error: 今天的「继续没开起来」文案 })`。`resume_round` **不减**（今天 `revertContinue` 就不减，`work.ts:611` 一带）。下一次点击用下一个 round、新的 requestId。
   3. `createTask(app.work, { resume:true, round, sessionConversationId, dmConversationId, ... })`，ownership 与今天相同（父会话、`background: true`）。
   4. `createTask` 返回后 `markStarted(workId, runtimeTaskId, now)`。失败（返回 `false`）只打日志：id 已经在列上就不要覆盖。
5. `run` 相位对 `resume === true` **再** `submit` 一次同一个 `type:'continue'` requestId，然后 `waitBounded`。这是今天 resume 任务的 `run`（`assignment.ts:329`）。第一次是为了「建任务失败时提交还在」；第二次是重放等待。D42 保证不会跑两轮。
6. `turns` 不在 `apply` 的字段表里（多传即 `unused-field`）。【建议】`report` 在 `apply` 成功或已是目标终态之后，若 checkpoint 有 `turns`，再做一条**只写 `turns` 列**的 UPDATE（`WHERE id=? AND status=?`，status 用刚刚的目标态）。0 行就跳过。不写事件、不改 `failure_reason`。`maxTurns` 没有列，只活在 checkpoint 里，用来拼 `error` 文本（`failureCopy`），不落库。

### 1.5 三处 `createTask` 的字段对照

【事实】调用点：`work.ts:379`（`assignmentTask`）、`work.ts:565`（`assignmentResumeTask`）、`work.ts:1247`（`subagentTask`）。第四处是 G4b 的另一道门：`scheduler.ts:818`（`this.runTask`），input 是 `ScheduledRunInput`（同函数上方的对象字面量）。三处 ownership 都是 `{ kind:'conversation', background:true }`，会话分别是派单方、派单方、父会话。定时挂在该 Bot 的 DM 上。

【建议】`WorkTaskInput` 保持**一份** JSON（pi-durable 的 input 不是三条 class）。`kind` 判别；某 kind 不用的字段缺席，不填空串凑数。`open` 缺了本 kind 的必填字段就抛错，与今天「非 self-scheduled 直接抛」同一位置。

工单首轮（换 `work.ts:379`）：

| 今天 `AssignmentInput` | 从哪来 | `app.work` 字段 |
|---|---|---|
| `taskId` | `work.ts` 生成的 `t…` | `workId` |
| — | 字面量 | `kind:'assignment'` |
| `title` / `spec` | 工具参数 | 同名 |
| `fromBotId` | `whoIs` | `fromBotId` |
| `fromConversationId` | `receiptConversation(...)` | `originConversationId` |
| `timeoutMin` | 目标 Bot 的 `runtime.taskTimeoutMin`，否则默认 | `timeoutMin` |
| （不在 input 里，`open` 再 `getTask`） | `input.toBotId` | `executorBotId`。带着，避免 `open` 再读到一行已经被取消的目标 |
| `depth` / `priority` | 行上已有（`upsert` 在 `createTask` 之前） | **不进 input**。`createWorker` 继续从行上读 depth |

`resume` 不设。`createTask` 之后**不要**再 `upsert` 把 `status` 写成 `running`（那是第二条 status 写口）。进度文案「已派发，正在开工单会话」若要保留，只更新 `progress`，不改 `status`。`queued→running` 由 `open` 里的 `apply` 做。`createTask` 抛错：行还是 `queued`，`apply(queued→failed)`。

工单续跑（换 `work.ts:565`）：

| 今天 `AssignmentResumeInput` | `app.work` |
|---|---|
| `taskId` | `workId`（**同一行**，不新建） |
| — | `kind:'assignment'`、`resume:true` |
| `round` | `round`（`apply` 返回的 `resume_round`，不是自己 +1） |
| `title` / `fromBotId` / `fromConversationId` | 同名；来源会话字段叫 `originConversationId` |
| `dmConversationId` | `dmConversationId` |
| `taskConversationId` | `sessionConversationId` |
| `timeoutMin` | 同名，这一轮重新取设置 |
| （没有 `spec`） | 不带 `spec`。`run` 不得再提交 `events/task-spec` |

分身（换 `work.ts:1247`，含续用轮的 `startSubagent`）：

| 今天 `SubagentInput` | `app.work` |
|---|---|
| `runId` | `workId` |
| — | `kind:'subagent'` |
| `title` / `spec` / `botId` / `parentConversationId` / `timeoutMin` | 同名。`botId` 同时是 owner 与 executor |
| `reusedConversationId?` | 同名。仅续用轮有 |
| 行上的 `continue_of` / `round` | **不进 input**。回执 requestId 今天就不带 round（§1.1），不要为了对齐 01 的句子改成带 round |

定时（换 `scheduler.ts:818`，等 §2 的 settle 口，不在 G3b 做）：

| 今天 `ScheduledRunInput` | `app.work` |
|---|---|
| `runId` | `workId` **并且** `runId`（行 id 就是 `sr…`，`launchRun` 里 `shortId('sr')`） |
| — | `kind:'routine_run'` |
| `scheduleId` / `botId` / `title` / `prompt` / `scheduleSummary` / `timezone` / `trigger` / `timeoutMin` | 同名，必填。缺一则 `open` 抛错 |
| ownership | 不变：DM、`background: true` |

`launchRun` 的 `catch`（`createTask` 没建成，`scheduler.ts:850` 一带今天直接 `upsert` 把运行行写成 `failed` 并 `runCount+1`）：【建议】改成 `apply(running→failed)` 再 `settleRoutine`。这里没有 harness 的 `report`。禁止只清 `running_run_id` 而把 `work_items.status` 留在 `running`。

### 1.6 G3b 明确不做

- 不换三处 `createTask`，不改 `scheduler.ts:818`，不注册（注册仍是 G4）。
- 不升 `app.work` / 四个旧定义的版本，不为 `app.work` 写 `migrate()`。
- 不改 `defineRunTask`、`notifyOwningBot`、`writeReportCard`、`submitWake` 的函数体。
- 不把工单 / 分身的 `waitBounded` 改成切片或 `routineClock`。
- 不实现 `assign_task(continueId)`。
- 不把 `turn_limit` 做成新的 `work_items.status`。`waiting` / `sleeping` 也不写进 status。
- 不改 `settings.yaml` / `bot.yaml`。

### 1.7 落地注记（2026-11-11）

- **G3b-phases 已进 master（PR #200）**：`app.work` v1 多了 `run` / `drain` 与工单 / 分身的 `open` / `report` 分支，`version` 仍是 1、没有 `migrate()`、**不注册**、四个 `createTask` 一个没换——行为为零。验收用例 A1–A6 在 `test/work-task-assignment.test.ts`（26 例，真 sqlite 账本）。
- 注入端口比 G3 多了四个，G4b-wire 接线时逐个填：`ensureDm`（工单 `open` 的执行方 dm，`ensureDmThread` + `conversationKey`）、`session`（`conversationBusy` / `conversationById`，直接把 `services` 传进来）、`maxTurnsOf`（`liveState(id).maxTurns`）、`driver`（`markTaskDriver` / `clearTaskDriver`，分身不注册）。注入口按 §1.4 改名为 `stampOpenColumns`；`apply` 的 `failureReason` 现在跟着 checkpoint 走（工单的 D146 三值，没有则 `unknown`），`timeout` 仍由写口清空。
- **两处落地选择（评审别当漏做）**：① 分身续用轮（`reusedConversationId`）的**成功**分支也补一次 `apply(queued→running)`——§1.2 那一行只写了失败分支，但 `startSubagent` 的写行顺序是「插 `queued` → `createTask` → 翻 `running`」，`open` 可能读到 `queued`；不补则 `report` 的 `apply(running→…)` 永远命中不了、回执永远不发（命中 0 行按重放）。② `progress` 文案（'执行中' / 超时句 / `failureCopy.progress`）**没有搬**：写口没有同态迁移，另开写口就是第四处；字段已随 `WorkDelivery` 交出去，随 G4b-wire 的适配器补。
- `continueId` 的第二种语义（对在跑的会话插话）仍在 `WorkService.spawnSubagent`：`work-task.ts` 里没有 `.continueId`、没有 `subagent-steer:`（源码断言在 `test/work-task-assignment.test.ts`）。

## 2. `finalizeRun` 拆解

### 2.1 调度账：哪一列、哪张表、谁读

【事实】`finalizeRun`（`scheduler.ts:1161-1250`）一次做完下面全部。`launchRun` 在**认领槽位时**已经把计划触发的 `next_run_at` 推到下一次，并写上 `running_run_id`（`db.ts` 的 `claimScheduledRunSlot`，`1495` 行的 `UPDATE scheduled_tasks`）。所以 `finalizeRun` 里对 `next_run_at` 的重算是兜底，不是每次完成都再推一格。

**计划表 `scheduled_tasks`（这才是调度账）**

| 列 | `finalizeRun` 怎么写 | 谁读 |
|---|---|---|
| `next_run_at` | 仅当 `enabled` 且（空 **或** `<= completedAt`）才 `computeNextRunAt`。`at` + 计划触发：写成 NULL。已经在未来则**不动** | `armTimer`（`scheduler.ts:327` 一带，`earliestNextRunAt`）、到期查询 `db.ts:1337`（`running_run_id IS NULL`）、重叠查询 `db.ts:1355`（`running_run_id IS NOT NULL`） |
| `enabled` | `at` + 计划触发 → false；算出的 next 为空 → false | 同上，`enabled = 1` |
| `running_run_id` | 仅当仍等于本 run 才清。不是则留着（已经被下一轮占了） | `countRunningScheduledTasks`（`db.ts:1389`）、上面两条到期 / 重叠查询、`recordOverlapSkip` |
| `runtime_task_id` | 与 `running_run_id` 同一条件清掉 | `reconcileScheduledTasks` 用它看 harness 里还有没有这个任务 |
| `last_run_at` / `last_status` / `last_result` / `last_error` | 写成这一次的完成时刻和结果 | 侧栏「上次」（`web` 的 `ScheduledTasksSection.tsx` 读 `runCount` / 状态；这四列是计划行自己的摘要） |
| `run_count` | **无条件 +1**（`stillThisRun` 挡不住它） | 同上，「共 N 次」 |
| `consecutive_failures` | `completed` → 0，否则 +1。同样无条件 | 计划行。本刀不新增读者 |
| `updated_at` | `completedAt` | — |
| 整行删除 | `deleteAfterRun && completed && kind==='at'` 时 `deleteScheduledTask` | 列表里消失。**【事实】** `deleteScheduledTask` 会先 `deleteRoutineRowsOfSchedule`，**这一次的运行行也一起删**（`db.ts` 该函数）。这是现状，本刀不改成「留历史」 |

**不在调度账里、但 `finalizeRun` 今天一起做的**

| 动作 | 落点 | 归谁 |
|---|---|---|
| 运行行的 `status` / `result` / `error` / `completed_at` / `session_conversation_id` | `upsertScheduledTaskRun` → `upsertRoutineRow`，**直接 `SET status`**（`work-items-mutate.ts:293` 的 `ON CONFLICT DO UPDATE`） | 走了 `app.work` 的运行：**改由 `apply` 写**。settle 不再 `SET status` |
| `turns` / `cost` | 同上，`apply` 不接受这两列 | settle 的窄 UPDATE。没有就不写 |
| `delivered_at`（API 名 `notifiedAt`） | `writeReportCard` 在卡片 `done` 之后（`scheduler.ts:1083`） | **通知，不是 settle**。H4 之前两列语义仍是这一列 |
| `woken_at` | `submitWake`（`scheduler.ts:1115` 一带） | 通知 |
| journal | `shouldDeliverRunResult` 为真才 `appendJournalLine`（`scheduler.ts:1225-1228`，在 `notifyOwningBot` **之后**） | 通知适配器。静默运行今天就不记 |
| `archiveThread` + `unsubscribe` | `scheduler.ts:1239` 起，失败只打日志 | **放进 settle**。新路径若只调 `delivery.routine` 会漏掉，定时会话就一直留在前台列表 |
| `armTimer()` | `scheduler.ts:1250` | **放进 settle**。漏了，下一次要等进程里别的写入去重新武装 |
| `notifyOwningBot` | `scheduler.ts:989` | **留在通知**。不进 settle |

【事实】`skipped` 不进 `finalizeRun`，也不进 `apply`。重叠在 `recordOverlapSkip`（`scheduler.ts:713` 一带），停机错过在 `reconcileScheduledTasks`（`scheduler.ts:945` 一带），都是 `insertScheduledTaskRunIfSlotFree`。本刀不碰。

【事实】`finalizeRun` 的 `runCount + 1` **没有**「已经加过」的闸。`report` 重入就会再加。`next_run_at` 因为「已在未来则不动」通常不会连推两次；但第二次调用用的是**新的** `this.now()`，若重入时下一次槽位已经 `<= now`，会再算一次 next，中间不落 `skipped`。

### 2.2 搬走之后 `finalizeRun` 还剩什么

【建议】`finalizeRun` 留着，给**在途 `app.scheduled_run`** 用，变成薄包装，函数体不再自己写计划表：

1. `settleRoutine(info)`
2. `shouldDeliverRunResult` 为真 → `notifyOwningBot`（函数体不动）→ `appendJournalLine`（与今天同一句）
3. 返回

归档和 `armTimer` 在第 1 步里面，所以包装不再做。`defineRunTask` 的 `report` 仍只调 `finalizeRun`（`scheduler.ts:1482` 一带）。禁止 `finalizeRun` 调用 `applyWorkStatus`（裁定框）。旧任务的运行行 `status` 仍由 settle **之外**的现有 `upsert` 写——见下一节的分流，不要让旧路径突然改走 CAS（旧 `report` 没有「别的终态抢先则不通知」的分支，硬切会改变取消竞态）。

`defineRunTask` 的 `abort`（`scheduler.ts:1504` 一带）今天清 `running_run_id`、把运行行写成 `cancelled`、**不加** `run_count`、不通知、调用 `armTimer`。【建议】改为 `settleRoutine({ status:'cancelled', countRun:false })`，运行行的 status 仍走它现在的 `upsert`（旧任务）。新 `app.work` 的 abort 则是 `apply` 再 settle。

### 2.3 `settleRoutine` 的签名、调用时机、幂等

【建议】新文件 `src/runtime/routine-settle.ts`。`scheduler.ts` 只留一个包装，避免 `work-task.ts` import 整份 scheduler（G2 已经为了这个不让 `app.work` 去碰 `setTimer` 那段）。

```ts
interface RoutineSettleInput {
  scheduleId: string;
  runId: string;
  status: 'completed' | 'failed' | 'timeout' | 'cancelled';
  trigger: 'scheduled' | 'manual';
  result: string;
  error: string;
  turns?: number;
  cost?: number;
  workerConversationId?: string;
  /** 默认 true。abort / 取消传 false：清 running_run_id，但不 +1 run_count、不改 consecutive_failures。 */
  countRun?: boolean;
}

interface RoutineSettleResult {
  already: boolean;   // 没动计数器
  deliver: 'card' | 'wake' | null; // 删除之前从计划行读到的；行已没了就是 null
  deleted: boolean;
}
```

**时机：`apply` 之后、`delivery.routine` 之前。** 理由：

- 先通知再 settle：通知成功、进程死在计划表更新前 → 用户已经看到卡片，但 `running_run_id` 还在，之后每一次到期都走重叠 `skipped`，计划看起来「再也不跑」。重放还要再结算。
- 先 settle 再 `apply`：计划已经放行下一轮，看板这行仍是 `running`。重叠闸看的是 `running_run_id` 不是 `work_items.status`，下一轮能启动；看板却挂着一条永远的「执行中」。
- `apply` 成功（或已是目标终态）再 settle，再通知：死在哪一步都能重放，且 `next_run_at` 只由「这一次还握着 `running_run_id`」推动。见 §2.5。

`await` 里的超时 `apply`（G3 已做）**不要** settle。settle 只在 `report` 和 routine 的 `abort`。

**幂等（本刀要修掉 §2.1 的无条件 +1，旧路径一起受益）：** 一次 `BEGIN IMMEDIATE`。

1. 读计划行、读运行行（`work_items` 那一行）。
2. 计划行不在：`already: true`，`deliver: null`。不抛。
3. `running_run_id` 不是本 run：
   - 是 NULL，且运行行已是终态 → `already: true`（上次 settle 已经做完）。
   - 是别的 id → 不动（下一轮已占坑）。`already: true`。
4. `running_run_id` 是本 run，但运行行 `status` 仍是 `running` → **不要清坑、不要 +1**。返回失败，让调用方重试。这挡住「忘了 apply 就 settle」。
5. 否则按 §2.1 的列更新。`completedAt` 用运行行上**已有**的 `completed_at`，没有才用调用方的 now。禁止每次重入都 `Date.now()` 再拿去和 `next_run_at` 比。
6. `countRun === false`：清 `running_run_id` / `runtime_task_id`，写 `last_*`，**不** +1，**不**改 `consecutive_failures`，**不**重算 next（取消不是「这一格跑完了」；next 已在 claim 时推过）。
7. `turns` / `cost` 有值才 UPDATE 这两列，`WHERE id AND status = 目标态`，**不** `SET status`。
8. COMMIT 之后：`archiveThread` + `unsubscribe`（失败只日志），然后 `armTimer()`。这两步在事务外，重入再做一次是安全的（归档是幂等标记，`armTimer` 先拆掉旧 timer）。

`deleteAfterRun` 的删除放在这个事务里，**先读 `deliver` 再删**。返回值带上 `deliver`。通知侧今天在删除之后再 `getScheduledTask`，读不到就默认 `wake`（`scheduler.ts:989` 一带 `schedule?.deliver ?? 'wake'`）——**【事实】这是现行为，连同运行行被一起删掉。** 本刀不改顺序、不改默认值。要修「一次性 + `deliver=card` 却被叫醒」另开刀，不要塞进 G4b。

新路径（`app.work`）的运行行 `status` / `result` / `error` / `completed_at` **只**来自 `apply`。settle 看到的终态就是 apply 留下的。旧路径（`defineRunTask`）在调用 settle **之前**仍用现有 `upsertScheduledTaskRun` 把这些列写上——那次 upsert 会 `SET status`，这是旧任务的收尾，不是第二套新写口。G4b-wire 之后新运行不再走 `defineRunTask`，这条 upsert 只服务在途旧任务和 `skipped`。

### 2.4 `delivery.routine` 不是 `finalizeRun`

【事实】G3 的 `report` 对 `receipt === 'owner-dm'` **无条件**调用 `delivery.routine`（`work-task.ts` 的 `report`）。静默判定 `shouldDeliverRunResult`（`scheduler.ts:209` 一带，D122）在 `finalizeRun` 里，不在 `notifyOwningBot` 里。

【建议】

- 禁止把 `deps.delivery.routine` 绑成 `finalizeRun` 或 `settleRoutine`。绑成 `finalizeRun` 会在 `apply` 之外再写一遍 status，并在每次交付重试时再 +1 `run_count`。
- 禁止改 `notifyOwningBot` / `writeReportCard` / `submitWake` 的函数体（H4 的文件）。
- wire 的适配器（新函数，放 `routine-settle.ts` 或 wire 文件，不放进 `notifyOwningBot`）做三步：`shouldDeliverRunResult` 为假就 return；否则 `notifyOwningBot`；然后 `appendJournalLine`，文案与 `finalizeRun` 里那句相同。
- G3 的 `report` **不**改成「静默就不调用端口」。静默在适配器里被吃掉。`work-task.test.ts` 仍可以断言端口被调用。
- `scheduled_task_runs` 这个**名字**：步骤 7 之前不要往旧表插入。`listRuns`（`scheduler.ts:356`）、重叠唯一索引（`idx_work_items_routine_slot`）、`notifiedAt`（`delivered_at`）已经在 `work_items` 上。跟进按钮仍看 `notifiedAt === null` 即 409（`scheduler.ts:1139`）。H4 之前不要改成只看别的列。

### 2.5 半态：用户看见什么、能不能重放、`next_run_at` 会不会走两次

前提：计划触发在 `launchRun` 里已经把 `next_run_at` 推到下一次。下面的「再推」指 settle 里那次兜底重算，不是 claim。

| 半态 | 用户看见 | 重放 | `next_run_at` |
|---|---|---|---|
| `apply` 成功，死在 settle 前 | 看板已是终态。没有卡片（`delivered_at` 仍 NULL）。计划行 `running_run_id` 还在，侧栏仍像「在跑」。到期 tick 走重叠，落 `skipped`，**不**再开一轮 | `report` 重入：`apply` 已是目标态，仍 settle、仍交付 | 第一次 settle 才动。claim 时推过的那一格还在，兜底重算看到它在未来则不动。**不会连推两格** |
| settle 成功，通知失败（适配器抛错或卡片没 `done`） | 运行记录已是终态（`listRuns` 读得到）。`running_run_id` 已空，下一次到点**会**开新运行。没有卡片，`notifiedAt` 仍 NULL，「让它跟进」409。journal 没写（它在通知成功之后） | `report` 重入：settle 走 §2.3 第 3 步 `already`，**不**再 +1 `run_count`、**不**再算 next。适配器再通知。卡片 requestId `sched-report:<runId>` 重放不插第二条（`scheduler.ts:1083` 的注释） | **不**再推进 |
| 通知成功，死在 settle 前 | 卡片在。`notifiedAt` 已写。计划仍占着 `running_run_id`，之后到点只记重叠 `skipped`，像定时停了。看板若 apply 已成功则是终态，否则还是 `running` | 同上，补 settle。通知重放被 requestId 吃掉。`woken_at` 只在原值空时写（`submitWake`） | 补上的那一次 settle 按 §2.3：只在仍握着本 run 的坑时算一次。**不**因为「通知已经成功」再算一次 |
| settle 与通知都成功，死在 harness `terminal` commit 前 | 与完全成功相同 | 重入命中 `already` + requestId。用户不看到第二条，计数不加 | 不动 |
| 取消：`apply(cancelled)` 成功，settle 还没清坑 | 看板已取消。计划仍「在跑」，新的到点被重叠吃掉 | abort 重入再 settle，`countRun:false` | 不加、不重算 |
| `deleteAfterRun` 删了计划行，通知还没发生 | 计划从列表消失，运行行也没了（§2.1）。卡片尚未出现 | settle：计划行不在 → `already`。通知仍用调用方内存里的 `info` 写卡片；`delivered_at` 回写找不到行就跳过（现状） | 行已删，不存在「再推」 |

【建议】开发测试用临时 sqlite + 假时钟，把上表每一行做成断言（`run_count`、`next_run_at`、`running_run_id`、`work_items.status`、事件条数）。不要用 `sleep` 等真定时。

## 3. 验收、切分、版本

### 3.1 开发侧判据（PR 里必须绿）

| # | 测法 | 期望 |
|---|---|---|
| A1 | 假 harness：工单 `open` 一次，崩溃在 commit `run` 之后再加载 | 只有一个 worker；`apply(queued→running)` 的事件数为 0（这条迁移不写事件）；`status=running` |
| A2 | `run` 的 submission 已是 `done` 且 `reason=turn_limit`，转录里有半句助手文本，会话不忙 | `report` 的 status 是 `failed`，`failureReason=turn_limit`，不是 `completed` |
| A3 | 同一工单 `drain` 重入两次，会话第二次才闲 | `sleepUntil` 的 checkpoint 带同一个 `failureReason`；没有第二次 spec `submit` |
| A4 | 分身 `reusedConversationId` 指向不存在的会话 | 不调用 `createWorker`；行变 `failed`；再重放不把 `failed` 改成 `cancelled` |
| A5 | `continue`：对 `failed+turn_limit` 调两次 `apply(failed→running)` | 只有第一次 `applied`；`resume_round` 只 +1；事件只有 `continue:<n>` 一条 |
| A6 | `continue` 的 `run` 用与 `continueTask` 相同的 requestId 再 `submit` | 假 ledger 里 `type:'continue'` 只有一条 |
| A7 | `settleRoutine` 连续两次，第一次之后 `running_run_id` 已 NULL、运行行已终态 | 第二次 `already: true`；`run_count` 与 `next_run_at` 与第一次返回后相同 |
| A8 | 计划触发：claim 已把 `next_run_at` 推到未来，再 settle 一次 `completed` | `next_run_at` 仍是 claim 写下的那个值；`run_count` 只 +1；`running_run_id` NULL |
| A9 | settle 时运行行仍是 `running` | 计划行不变（坑还在，计数不增） |
| A10 | `countRun:false` 的取消 settle | `running_run_id` 清空；`run_count` 不变；`consecutive_failures` 不变 |
| A11 | 现有 `test/work-task.test.ts`、`test/routine-timeout-restart.test.ts` | 断言字符串不改，全绿 |
| A12 | `defineRunTask` 源码 | `grep setTimer src/runtime/work-task.ts` 为空；`grep app.work src/runtime/scheduler.ts` 在 `defineRunTask` 函数体内为空 |

A1–A10 用注入的假 `apply` / 假 `waitBounded` / 临时 sqlite。不连真模型，不真等墙钟。

### 3.2 必须留给 QA（副本，不碰生产）

开发测试替代不了「真 harness + 重启」。QA 在验收副本上做（端口按 `docs/dev-workflow.md` 的 QA 口，不要 3210 / 3211）。每条只记通过 / 不通过，不改断言来迁就。

| # | 做法 | 通过标准 |
|---|---|---|
| Q1 | 派一张工单，等它完成 | 派单方一条回执；执行方 DM 一张卡；刷新不再多一条 |
| Q2 | 把工单打到轮次上限（或用测试模型的既有 turn_limit 夹具，若副本没有就**不要手改生产库**，这条标阻塞并退回开发用 A2/A5 的夹具补一条集成） | 点一次「继续」只有一轮；连点两次不出现两个 round；看板不是 `completed` |
| Q3 | 分身跑完再 `continueId`；另一次在跑的时候 `continueId` | 前者同一会话、新 runId、`continue_of` 指向前一行。后者没有新行，消息里有「已插话」 |
| Q4 | 工单在跑时，对派单方 DM 只点「停这一轮」（不带 background 的 abort） | 工单仍在跑。再点取消工单：工单 `cancelled`，会话不再跑 |
| Q5 | 一个每分钟的定时，跑完一次；把进程杀在「卡片已出现、或还没出现」之后立刻拉起 | 只多一次运行；`run_count` 加 1 不是加 2；下一次火候仍是下一分钟而不是跳两格。重叠时运行记录里是一行 `skipped`，不是第二个 `running` |
| Q6 | 定时提示要求无内容（静默） | DM 没有卡片；运行记录里这一次是完成且正文空；跟进按钮不可用 |
| Q7 | 发版说明 / 进程里的注册表 | **0.4.0 的包**里 `createTask` 仍指向四个旧定义。看见 `app.work` 被 `createTask` 就是把 0.5.0 的 wire 打进来了，不予通过 |

### 3.3 工单切分与版本

三张**同一天开工**。文件不重叠，所以不写「等前序收口才能动手」。合并顺序和发布 tag 是另一件事。

| 工单 | 改哪些文件 | 合并 | 版本 |
|---|---|---|---|
| **G3b-phases** | `src/runtime/work-task.ts`、新 `test/work-task-assignment.test.ts`。从 `assignment.ts` / `subagent.ts` **只导出**已有的 `waitBounded`（及工单的 `sessionBusy` / `readSessionAnswer`、分身的同名函数），函数体不改。注入口 `markStarted` → `stampOpenColumns` | 能独立合。不注册、不 `createTask`，行为为零 | **0.4.0** |
| **G4b-settle** | 新 `src/runtime/routine-settle.ts`、`test/routine-settle.test.ts`。`scheduler.ts` 的 `finalizeRun` 改成 §2.2 的薄包装；`defineRunTask` 仍只调 `finalizeRun` | 能独立合。现有 scheduler 测试的**单次**完成断言不改。新增的是 A7–A10 | **0.4.0** |
| **G4b-wire** | `work.ts` 的 `:379` / `:565` / `:1247` 与 `continueTask` 的抢占；`scheduler.ts:818` 与 `launchRun` 的 catch；`platform.ts` 把 `defineWorkTask` 的 `settleRoutine`、`delivery.routine` 适配器接上。`notifyOwningBot` 若仍是 `private`，只改修饰符、不改函数体 | **不能**单独进发布 tag | **0.5.0** |

**进度**：G4b-wire **已落地**（分支 `feat/work-wire`，`app.work` 承接五处 `createTask`；`routine` 是转调 `settleWorkRun` / `deliverRunResult` 的纯透传适配器；四个旧定义仍留在注册表给在途任务）。按上表，它只能与 H4 同 tag 进 0.5.0。

依赖（合并门，不是开工门）：

1. G3b-phases、G4b-settle 彼此无依赖，谁先合谁。
2. G4b-wire 的 PR 可以平行写（按本篇的函数签名），**合并**时 master 上必须已经有这两张，并且有 G4（注册表里有 `app.work`，`markStarted` 已导出）。
3. **同一个发布 tag：** G4b-wire 与 H4 要么都在，要么都不在（取消 note 没有 `requestId` 会叠两条；只有 H4 则没有新 `createTask` 可接）。该 tag 就是 0.5.0。G4 零行为，可以更早单独进 0.4.0。
4. 四个旧定义留在注册表里，版本不动。删定义不在 0.5.0。删之前在测试数据目录看非终态的 `app.assignment` / `app.assignment_resume` / `app.subagent_run` / `app.scheduled_run`，四种都是 0 才允许下一版删。

**为什么 G4b-wire 不进 0.4.0：**

- 它是 0.3.0 之后第一刀同时换掉派单、续跑、分身、定时的执行定义。写错时在途 `app.work` 不能靠从注册表拿掉定义来回滚（harness 会把在途任务标成不认识的 kind）。D162 / c1g 方案 §1.4 已经写了这条。
- settle 的重试与 `run_count` 幂等是新的失败模式，Q5 要在副本上跑过。0.4.0 若把「账本终态写口已接管」写进发版说明，就等于没跑过 Q5 就让所有 Bot 的定时和工单走新状态机。
- H4 与 wire 同 tag。H4 的合并窗 / 巡检不在本篇，不应为了赶 0.4.0 用一个「先绑整份 `finalizeRun`」的适配器顶上——那正是裁定框禁止的。

0.4.0 可以包含：G1–G3、G3b-phases、G4、G4b-settle、H1–H3。发版说明写：「终态写口和通用任务定义已在库里，**还没有**接到派单 / 分身 / 定时；行为与上一版相同。」c1g 方案 §4 第 3 条的「若要宣称接管则 tag 里必须有 G4b+H4」仍然有效；D163 的决定是 **0.4.0 不宣称**。

### 3.4 回滚

| 撤回什么 | 怎么撤 | 数据 |
|---|---|---|
| G3b-phases / G4b-settle | revert 对应提交。没有在途 `app.work`（wire 还没进） | 无迁移。`scheduled_tasks` 的列没改形状 |
| 0.5.0 的 wire+H4 | revert 这两个提交，**保留** `app.work` 定义在注册表里直到在途任务走完；不等就带着定义发一个「只收尾、不 `createTask`」的补丁。禁止直接删定义 | 不恢复 `bot.db`。多出来的 `work_item_events` 留下。不改 `settings.yaml` / `bot.yaml` |
| settle 的幂等闸写反，`run_count` 偏了 | 修函数再发一版。不要手改生产 `scheduled_tasks` | 计数是展示用的；偏了的计划下一次 claim 仍按 `next_run_at` 走，不会因为 `run_count` 停摆 |

## 4. 和已有文档的关系

- [c1g-h-i-plan.md](c1g-h-i-plan.md) §1.6 的裁定框继续有效。本篇是两道门的开工规格。§4「最可能拖住 0.4.0 的是 G4b」由 D163 改成：0.4.0 不等它，0.5.0 等它。
- §1.2 / §4 里「本基线 `getTask` 仍读 `tasks`、C1-f2 D 未合」是 `d569834` 的话。【事实】`fe51ba9` 上 `getTask` 读 `work_items`（`db.ts:892`）。G4b 不再被「D 未合」挡住。
- `platform.ts` 注册表在 **562** 行，不在方案里写的 533–555（那是更早的行号）。G4 追加 `app.work` 时以 562 行这一个数组为准，四个旧定义留在数组里。
