# S-c / S-d / M-g / S-h / P-b 实施规格 · Phase 2 剩余后端

> 任务书写基线 `origin/master` @ `d50d74a`。开写时 master 已快进到 `f7b1e04`（#132，C1-d），**行号以 `f7b1e04` 为准**。`platform.ts` 3045 行（[C1-i 规格](01-spec-workitems-ledger.md) 写的 2672 已过时）；`scheduler.ts` 仍 1246。
> 不做：S-e/S-f/S-g、M-b…M-e、M-f 里除「按需订阅」以外的部分、W-f 本身、改 `schedule_task` 参数、新决策编号。设计原文：[00 Phase 2](00-overview.md)、[03](03-scheduler.md)、[S-a/S-b](03-spec-scheduler.md)、[02 §3.6](02-memory.md)、[C1-g/i](01-spec-workitems-ledger.md)、[W-f](07-spec-web-store.md)。

## 0. 结论

| 项 | 推荐 | 升级窗口 |
|---|---|---|
| S-c | 只改 `app.work` 的 `routine_run` 等待。不升 `app.scheduled_run` | 否 |
| S-d | 每个启用计划一个 `app.routine`，删掉进程 `setTimeout` | **要**。没有在途工作才升 |
| M-g | `MemoryService` 纯搬移，在 C1-i 之后 | 否 |
| S-h | 纯搬移，**在 S-d 之后**。先拆再换引擎会把即将删掉的 `tick` 搬一遍 | 否 |
| P-b | `bot.db.thread_index` 做读模型。前端不改取数方式 | 否 |

S-c 与 S-d 都防「升级瞬间重复 / 漏触发」，但只有 S-d 换引擎，所以只有 S-d 进窗口。不留 `scheduler.engine=legacy`（03 的 C3-2：回答是否定的，不新编号）。回滚 S-d = 恢复 `runUpgrade()` 的两份备份 + 装回旧版本，禁止只 revert 代码。

## 1. S-c 超时落盘

> **落地注记（本 PR）**：写这份规格时假设 C1-g 的 `app.work` 已在 master。实际开单（`origin/master` @ `b0682d0`）时它**不在**——任何分支都没有 `app.work` 定义，非终态定时运行全部走 `app.scheduled_run` v1。所以按 [03-scheduler.md](03-scheduler.md):157 允许的「或先在 `app.scheduled_run` 内单独做」落地：改的是 v1 的 `run` 相位，**不升版本号（仍 v1）**、不加表结构；`startedAt` / `deadlineAt` 作为**可选**字段加进 checkpoint，旧 checkpoint 照读。下面「只改 `src/runtime/work.ts`」与「不改 `scheduler.ts` 的 `setTimer`」两句在 C1-g 落地后仍然成立：届时这套逻辑随 `routine_run` 的 `await` 相位搬过去（本 PR 的 `scheduledRunClock()` 是纯函数，可直接用）。**在途 v1 也因此不再续期**——旧 checkpoint 没有时间戳时，起点取 run 行的 `startedAt`（`launchRun` 当初写的），不是重启时刻。

今天 `app.scheduled_run` v1 的 `run`（`scheduler.ts:1116-1131`）用 `runtime.setTimer` 等满 `timeoutMin`。这个计时器不落盘：调用结束就拆，重启从 0 再数。`requestId: sched-exec:<runId>` 能挡住第二次 `submit`，挡不住墙钟被续期。分身已经把 `startedAt` 放进 checkpoint（`subagent.ts:103`），定时没有。工单的 `waitBounded`（`assignment.ts:675`）同样不看 `startedAt`，那是 C1-b，**本项不改**。

**不做成 `app.scheduled_run` v2。** [C1-g](01-spec-workitems-ledger.md) 规定旧定义只收尾、不再 `createTask`。03 §4 的 v2 方案作废。在途 v1 继续用内存计时器直到自己结束；它们若在等待中重启，仍会续期。接受，只此一个版本，不为它们写 `migrate()`。

改 `src/runtime/work.ts` 里 `kind=routine_run` 的等待，其它 kind 的等待保持 C1-g 合入时的样子：

1. `open` 提交成功时写 checkpoint：`startedAt`、`deadlineAt = startedAt + timeoutMin * 60_000`。harness commit 成功之后再写 `work_items.deadline_at`（同一绝对时间）。列已在[迁移规格](01-spec-workitems-migration.md)，本轮全 NULL，**不要 ADD COLUMN**。`status` 仍是 `running`。`waiting` / `sleeping` 只属于在途检查，禁止写进 `work_items.status`。
2. 删掉相位中间的 `setTimer`。`sleepUntil` 提交后相位必须返回，而且到 `until` 才醒，不能和「模型已经说完」赛跑。单独的 `await` 相位做切片：执行会话已结算 → `report`；`now >= deadlineAt` → abort 执行会话，`applyWorkStatus(running → timeout)`，`failure_reason=''`；否则 `sleepUntil(min(now + 5000, deadlineAt), 同一份 checkpoint)`。常量 `ROUTINE_AWAIT_SLICE_MS = 5_000`。通知最多晚 5 秒，换来重启不再续期。不要一次睡满整个 deadline。
3. `submit` 发生在第一次 `sleepUntil` 之前，checkpoint 带 `submitted: true`。重放看到标记就不再 `submit`。`requestId` 仍是 `sched-exec:<runId>`，两把锁都要。

版本：C1-g 若已把 `app.work` 发成 v1，本 PR 升 v2 并写 `migrate()`。有 `startedAt` 就用它算 `deadlineAt`；没有则 `deadlineAt = now + timeoutMin`，只写这一次，重启不再加。已经过点的直接 timeout，不补跑、不重新 submit。C1-g 还没发就直接写进 v1，不要先发一版 `setTimer` 再升。`skipped` 不是 timeout，但**要**插 `work_items`：它是第七值（[迁移规格 §1](01-spec-workitems-migration.md)，D151 的重叠 / 停机错过），只是不经过状态机。

和 C1-g 的写口：timeout 只走 `applyWorkStatus`。影响 0 行就丢弃，不发第二张卡片，不改 `failure_reason`。`failed` 仍按 D146 写原因；`timeout` / `completed` / `cancelled` 写空串。不新增第七态，也不把 harness 的 `sleeping` 投影成一列。

checkpoint 形状（只列新增字段，其余沿用 C1-g）：

```ts
{ phase: 'await'; workerConversationId: string; startedAt: number; deadlineAt: number; submitted: true }
```

本项只动 `src/runtime/work.ts` 和上面那个测试。不改 `scheduler.ts:1116` 的 `setTimer`（它只服务还在收尾的 v1）。不改 `upgrade-guard.ts`。`await` 重放时执行会话已经没了：按 failed 进 report，不要再睡一个切片把 timeout 拖过。abort 抛错只打日志，墙钟已到则投影仍是 timeout。切片 5 秒是实现常量，不单列拍板；要改就改这一处，不要改回 `setTimer`。

不做的事，避免和相邻项缠在一起：

- 不改工单和分身的 `waitBounded`（C1-b）。
- 不把 `deadline_at` 塞进 `meta`。
- 不在 `await` 里 `setTimer` 再配一个 `sleepUntil`。两套计时一定会有一个是错的。
- 不把超时写成 `failed`。C1-g 的六态里 timeout 是独立的。

验证 `test/routine-timeout-restart.test.ts`（时钟注入，不真等）：

| # | 场景 | 期望 |
|---|---|---|
| 1 | timeoutMin=1，提交后 30 秒杀进程再起 | 总时长 ≤ 1 分钟 + 一个切片；`sched-exec` 只有一次 |
| 2 | 模型在切片中间结束 | 下一次醒来进 `report`，`status=completed`，不等到 deadline |
| 3 | 醒来时已过 deadline | `work_items.status=timeout`，`failure_reason=''`，执行会话已 abort |
| 4 | 在途 `app.scheduled_run` v1 | 定义仍是 v1，不被 migrate 进 `await` |

回滚：revert 该 PR。在途 v2 先等结束；不等就随回滚留下 v2 定义，只收尾、不接新。不恢复备份。`deadline_at` 留着，旧代码不读。

## 2. S-d 用 sleepUntil 换掉进程定时器

> **落地注记（本 PR，`feat/sd-routine`）**：开单时 S-h 已合入（#225），`scheduler.ts` 1293 行，本节写的行号（`timer` :202 / `armTimer` :245 / `tick` :547）已过期——三样东西仍在 `scheduler.ts`，只是行号前移到 :227 / :291 / :608。S-b（`skipped` / `overlap` / `restart-miss` / `MAX_CONCURRENT_SCHEDULED_RUNS=3`）已落地，前置条件满足。
>
> 实际落地与本文的差异只有三处，都是“规格当天不知道”的：
> 1. **`app.routine` 的任务定义留在 `scheduler.ts`**（`defineRoutineTask`），没有先建 `routine-task.ts`：§4 的 S-h 剩余两步（`routine-task.ts` / `routine-service.ts`）以 S-d 合入后的形状为基线，这一刀先拆文件会把 `ensure` / CRUD 分成两半再合起来。
> 2. **到点判定加了进程内串行**（`serializeDueDecision`）。规格没写这一条，但“四只闹钟同时醒、各自数到 0 就认领”会让全局上限失效；旧 `tick` 的串行是天然的，换引擎时要显式补。
> 3. **`test/scheduler-concurrency.test.ts` 的 `harnessTaskCount` 排除 `app.routine`**：它的 `input` 也带 `scheduleId`，但它不是一次运行。断言一条未改。
>
> 升级闸门的收窄（§8 第 1 问）按推荐落地：`checkInFlightWork` 读 `record` 的 `json_extract(record,'$.state.checkpoint.phase')`，只忽略 `app.routine` + `wait`。

今天的叫醒是进程内的：`SchedulerService.timer`（`scheduler.ts:202`）、`armTimer`（:245-258，最长 `MAX_TIMER_SLICE_MS` = 30 秒，:38）、`tick`（:547）。到点时刻在 `scheduled_tasks.next_run_at`，重启靠 `reconcileScheduledTasks`（:707）和 15 分钟追补。S-d 删掉 `timer` / `armTimer` / `tick`。`start()` 不再调用后两者。

错过规则直接用 [S-b](03-spec-scheduler.md) 已写死的那套，不另起队列表：同一计划还在跑 → 一行 `skipped` / `overlap`，推进 next，不投卡片；全局在跑 ≥ 3 → 留下次，**不**写 `skipped`、不改 next；cron/every 过期 ≤ 15 分钟补跑一次，`scheduled_at` 用那个过期的 `next_run_at`；超过则一行 `restart-miss` 并把 next 拨到未来；`at` 多晚都补跑一次。**S-b 没合就不开工。** `f7b1e04` 的 `scheduler.ts` 里还没有 `skipped` 和 `MAX_CONCURRENT_SCHEDULED_RUNS`。

`app.routine` v1：`input = { scheduleId }`，owner = 该 Bot 的 DM，`background: true`。只有一个相位 `wait`，checkpoint `{ phase:'wait', dueAt }`。`dueAt` 是当时的 `next_run_at`，不是 `Date.now()`。醒来后在同一次调用里判定完再睡回去。不设 `launch` / `settle`：那两个相位在「建了子任务、还没睡下」时崩溃，重启会再走一遍。

- 计划已删或 `enabled=0`：本任务终态，不另建。
- 已有未终态的 `routine_run`：按 S-b 写 `overlap`，`sleepUntil(推进后的 next)`。
- 全局在跑 ≥ 3：`sleepUntil(now + 30_000)`，`dueAt` 不动。
- 过期超过 15 分钟（cron/every）：`restart-miss`，睡到新的 next。
- 否则 `createTask(app.work, kind=routine_run)`，槽位是 `dueAt`。S-b 的 `(schedule_id, scheduled_at)` 唯一索引挡住第二次。子任务 id 写入 run 行的 `runtime_task_id`（此列继续表示「这一次运行」，不要改成闹钟 id）。然后 `sleepUntil(新的 next)`。
- 子任务先结束也不会提前叫醒：`sleepUntil` 到点才醒。重叠由下次醒来的第一支兜住，这和今天「最多晚一个 30 秒切片」同一量级。
- 手动「立即运行」直接建 `routine_run`，不 abort 正在睡的闹钟。已满 3 个仍用 S-b 的拒绝文案。

窗口怎么走，按这个顺序，缺一步就不算做完：

1. `runUpgrade()` 列出非终态任务。有 `running` / `waiting` / `sleeping` / `pending` / `completing` 就拒绝，点名是哪几项。此时还没有 `app.routine`，所以 sleeping 的工单 drain 也会挡住。
2. 没有在途才备份。`runUpgrade()` 在检查通过之后已经调用 `backupDatabases`（`src/cli/update.ts:544`），本项不另写一份拷贝。
3. 换上新代码并重启。第一次 `start()` 只 ensure，不 tick。
4. 步骤 3 换上的代码里已经包含在途检查的收窄：忽略 `app.routine` 且 `phase=wait`。这不是升级之后再补的提交。不带这条，下一版的步骤 1 会永远失败。

认领哪一只闹钟：`start()` 对每个 `enabled=1` 且 `next_run_at` 非空的计划 `inspect()`，找活着的 `app.routine`（按 `input.scheduleId`）。没有才 `createTask`。`scheduled_tasks` 加 `routine_task_id TEXT`（`PRAGMA table_info`，缺才 `ALTER`）。这是缓存。同一计划两只活任务：留 id 较小的，另一只在进入下一次 `wait` 之前 abort。崩溃在「任务已建、列没写上」时，下次 inspect 能认领，不会双触发。「还在跑」看计划行的 `running_run_id`，不扫全部任务。

部分启动：run 行已插入、子任务还没建成就崩溃。唯一索引让同一 `scheduled_at` 不能再插一行；闹钟已经睡到下一档，不回头补这一档。这是漏一次，不是重复。不要为此加重试队列。

两列不要混：

| 列 | 指什么 |
|---|---|
| `routine_task_id` | 这只计划的 `app.routine`。空表示还没闹钟 |
| `runtime_task_id` | 这一次 `routine_run`。跑完清掉，和今天一样 |

`pause` / `delete` = abort 该任务并清列。`resume` / `create` = 再 ensure。`全部停止` 继续跳过正在跑的定时运行（[01-spec-stop-all](01-spec-stop-all.md)），**并且跳过 `app.routine`**。停掉闹钟不会有第二次迁移把它建回来。

窗口与 C1-f2 相同：`runUpgrade()` 看 `upgrade-guard.ts` 的 `IN_FLIGHT_STATUSES`（含 `waiting` / `sleeping`）。这一刻还没有 `app.routine`；在跑的 `app.scheduled_run`、工单 drain、分身都会挡住。先备份 `bot.db` 和 `runtime.db` 再升级。第一次启动只 ensure，不把窗口里未到期的计划补跑一遍。

落地之后每只计划长期 `sleeping`。检查若不改，下一次升级会被自己的闹钟永久拒绝。同一 PR 让 `runUpgrade()` 忽略 `kind=app.routine` 且 `phase=wait`。正在建 `routine_run`、工单的 `sleeping` 仍拒绝。见 §8。

验证 `test/routine-durable.test.ts`：到点前杀进程，到点后 1 分钟内起来，恰好 1 次；同一计划重启两次仍是一只任务；满 3 个时第 4 个的 next 不动且没有 `skipped`；过期 2 小时是 `restart-miss` 不是补跑；`grep -n armTimer src/runtime/scheduler.ts` 为空。

回滚：恢复两份备份 + 旧版本。只 revert 时，旧 `tick` 按 `next_run_at` 跑，库里的 `app.routine` 醒来再跑，同一档两次。

## 3. M-g MemoryService 纯搬移

> **落地注记（本 PR，`mg-memory`）**：开单时 `origin/master` 已到 `232b842`（C1-i 三刀全合），`platform.ts` **2676** 行、本节引用的行号全部作废，方法按名字找。收口前 rebase 到 `1ab6f13`（S-e #238 在同一个文件又加了 40 行）。**`platform.ts` 2712 → 2574 行（净 −138，`git diff --stat` 是 +28 / −166），`memory/service.ts` 274 行**：其中搬来的方法正文 **180 行**（`saveUserProfile` 17 / `scheduleTaskMemoryDistill` 24 / `memoryView` 4 / `searchMemory` 62 / `searchMemoryDocs` 20 / `searchChunks` 9 / `sessionRead` 35 / `renderEntryWindow` 9），其余 94 行是 import（17）、`log`/`ctx`（3）、依赖接口与说明（30）、类壳与转发前的方法文档（44）。
>
> **与本文的差异只有三处，都是「写规格那天不知道」的**：
>
> 1. **`transcript` 这个形状已经不需要了**：`sessionRead` 在 M-b 之后就是**按 entry 范围读**（`conversation.entries({minEntryId})`），不再调 `transcript()`，所以注入里没有它；换成 `thread`（`ThreadService.thread` 的主键点查，判「这个会话是不是你的」用）。另外 `whoIs` / `listThreads` 之外还有三样必须注入：`memory`（`MemoryStore` 本身，`memoryView` 的 `read`——`store` 是 `DomainStore`，两者不是一个东西）、`toThreadEntry`（`renderEntryWindow` 与 UI 同一份口径）、`memoryDistillTask`（`app.memory.distill` 的定义在 `start()` 里才建，所以是取值函数）。合计 11 个依赖字段。
> 2. **`renderEntryWindow` 跟着 `sessionRead` 搬**（它是 private，且只有 `sessionRead` 两个调用点）。`lastUserMessage` / `toThreadEntry` 留在 `Platform`：前者是会话侧读取，后者是 `live-view.ts` 的转发壳，三刀都没搬。
> 3. **日志分类 `platform` → `memory`**（与 C1-i 三刀同一种做法；`thread-query.ts` 那种「保留 `platform`」的口径没沿用）。两条 `log.warn` 的句子一字未改，只换分类。
>
> 机械替换只有四类，逐条可核：`this.store.|memory.|memoryDb.|db.X` → `this.deps.X`（含跨行调用 `return this.memoryDb\n .searchChunks(...)`）、`this.harness.` → `this.deps.harness().`、`this.memoryDistillTask` → `this.deps.memoryDistillTask()`、`this.whoIs|listThreads|refreshMemory|toThreadEntry(` → `this.deps.*(`，`this.threads.thread(` → `this.deps.thread(`。八个方法体（含两个 private）对上机械替换后**逐字节相同**，句子没改：`【记忆文件】` / `【历史会话】` / `· [${scope}] file` / `· [journal ${day}]` / `· [会话 c… #e…]`、`这个会话不属于你，无法读取。`、`if (this.deps.memoryDb.state(distillStateKey(taskId))) return;`。
>
> 验收按本节那两段脚本跑，但**要多剔一层语句行**：规格给的 `grep` 会把两格缩进的 `if (` / `for (` / `const x = (` 一起抽出来（`platform.ts` 111 行 / 名字 107 个）。`Platform` 与 `MemoryStore` 按「类体两格缩进 + 非 `private` + 剔关键字」抽是 **107 → 107**、**17 → 17**，`MemoryService` 恰好 `saveUserProfile` / `scheduleTaskMemoryDistill` / `memoryView` / `searchMemory` / `sessionRead` 五个（`searchMemoryDocs` / `searchChunks` 仍 private）。这份对账做成了 `test/mg-memory-service.test.ts`（4 条：三份名单逐名 + 「`memory/service.ts` 不回指 `platform.ts` / 不 import 会话·协作·上传服务」），**没有业务断言**。
>
> 门禁（rebase 后最终树）：`typecheck` 干净；`check:web` 全部通过（首屏 JS 226.7 KiB / 260）；`npm test` **1397 例全绿**（rebase 后基线 1393 + 本单 4 例）；`test:empty-home` **1397 例全绿**。回滚：revert 该 PR（无列、无 `settings.yaml` / `bot.yaml`、无任务版本）。不开新决策号。

新文件 `src/memory/service.ts`。`MemoryStore`（`src/memory/store.ts`，`read` / `apply` / `snapshot` / `replaceAll` / `history` / `undo` / topic 读写 / `reindex`）一字不改，行为也不改：不加 journal、不改检索句子、不改 `bodyLength`。那些是 M-b 之后的项。

从 `platform.ts` 搬方法体，原处留一行转发。签名不变。

| 搬走 | 现在 | 搬走之后仍做的事 |
|---|---|---|
| `saveUserProfile` | :467 | `writeUserProfile`，再对每个 Bot 的 DM `refreshMemory`；单个失败只 warn |
| `scheduleTaskMemoryDistill` | :793 | 已有 distill 状态或工单未完成则 return；否则在执行方 DM 上 `createTask` |
| `memoryView` | :2739 | 原样 |
| `searchMemory` | :2744 | 原样，含审计行 |
| `searchMemoryDocs` / `searchChunks` | :2807 / :2817 | 随 `searchMemory` 一起，仍不公开 |
| `sessionRead` | :2827-2844 | 仍读 400 条再在内存里找锚点。按 entry 范围读是 M-b，本项不改 |

`refreshMemory`（:967）已经转到 `threads`，留在 Platform。`distill.ts` 不拆。`subscribe` / `reindexThreads`（:1816）是 P-b，本项不碰。

构造注入：store、memoryDb、db、harness、`listThreads`、`refreshMemory`、`whoIs`、`transcript`。`MemoryService` 禁止 import `platform.ts`。`src/routes/**` 仍只 import `Platform`。插件里现有的 `platform.searchMemory` 那组闭包（`platform.ts:747`）继续指 Platform 的转发，不改插件文件的调用形状。

搬移前后这些句子不得改：`searchMemory` 的命中格式、`sessionRead` 的「不属于你」、蒸馏跳过已有状态的那个 return。改字等于改行为，本项不合格。

方法名用这段抽，两边各跑一次再 `diff`。抽出来的是名字，不是正文；正文用 `git diff -w` 看，除了 import 和类壳子应当只剩「删掉的方法」和「新增的一行转发」。

```bash
grep -E '^  (async )?[A-Za-z].*\(' src/runtime/platform.ts | grep -v '^  private '
```

两格缩进才是类方法。方法内部的函数缩进更深，不会被抽进来。不要用「从 class 到第一个 `}`」：那个括号在第一个方法里就结束了。

对账是验收，不是约定。实现 PR 加一个不改业务断言的测试：用正则抽出「类体两格缩进、非 `private`」的方法名。

- `Platform` 与搬移前 diff 为空（含 `saveUserProfile` 这些名字，因为转发还在）。
- `MemoryStore` 与搬移前 diff 为空。
- `MemoryService` 的公开方法恰好是 `saveUserProfile`、`scheduleTaskMemoryDistill`、`memoryView`、`searchMemory`、`sessionRead`。
- `npm run typecheck` 与全量 `npm test` 绿。不允许为了搬移改期望字符串。

和 C1-i 的先后：C1-i 搬走会话 / 协作 / 上传，记忆留在 Platform（[账本规格 §5](01-spec-workitems-ledger.md)）。两刀都改 `platform.ts`。**先 C1-i，再 M-g**；倒过来 C1-i 的「方法名 diff 为空」要对着一个已经搬空的类，评审对不上。M-g 不碰 `scheduler.ts`，C1-i 合入后可以和 S-h 并行。

回滚：revert 该 PR。无列、无 `settings.yaml` / `bot.yaml`、无任务版本。

## 4. S-h scheduler.ts 纯搬移

**先 S-d，后 S-h。** 反过来会把 `armTimer`（:245）、`tick`（:547）和过期对账搬进新文件，S-d 再删，S-h 的方法清单马上作废。03 §4 把 S-h 放最后，这里维持。

> **落地注记（S-h 第一刀，PR #225）**：开单时 S-d **尚未合入**（`grep -rn 'app\.routine' src/` 为空；`scheduler.ts` 里 `timer` / `armTimer` / `tick` / `launchRun` / 过期对账都还在），所以只做了与 S-d 正交的**第 1 步**：把投递半边整块搬到 `src/runtime/routine-delivery.ts`——`ScheduledRunDelivery` 类型、`SILENT_MARKER`、`shouldDeliverRunResult`、`statusLabel`、`notifyOwningBot`、`bodyTextOf`、`wakePromptFor`、`dmFor`、`writeReportCard`、`submitWake`、`stampWoken`、`wakeRecord`、`toRecord`、`finalizeRun`、`deliverRunResult`（含注释 316 行），`SchedulerService` 对 `deliverRunResult` 只留一行转发。`scheduler.ts` **1607 → 1293 行**。
>
> 函数体逐字未改，机械替换只有三类：`SchedulerService.` → `RoutineDelivery.`（5 处自引用）、`this.now()` → `this.deps.now()`（4 处；时钟仍只有网关注入的那一个，本文件不另起一个 `now()`）、`notifyOwningBot` / `finalizeRun` / `submitWake` 去掉 `private`（网关要调）。`SILENT_MARKER` / `shouldDeliverRunResult` / `ScheduledRunDelivery` 从 `scheduler.ts` 原样再导出，`platform.ts` 与既有测试的 import 不变。`routine-delivery.ts` 不 import `scheduler.ts` / `routine-service.ts` / `platform.ts`；`finalizeRun` 要的调度账收尾走 `RoutineDeliveryDeps.settleWorkRun` 注入。日志分类仍是 `scheduler`：搬移不改日志口径。
>
> **没做的两步**：`routine-service.ts`（CRUD / ensure / `routine_task_id` / reconcile 里「run 已不活」那一支）与 `routine-task.ts`（`app.routine` 的 `defineTask` 与 `wait`）都以 S-d 合入后的形状为基线。现在搬 `tick` / `armTimer` / 过期对账正好撞上 S-d 的删除，本节开头那句「方法清单马上作废」就是这个。S-d 落地后照下面的 2 / 3 步接着搬，第 1 步不用重做。
>
> 不在本项新开决策号：本文件 §0 的「不做」已列了「新决策编号」，纯搬移不改约定。
>
> **落地注记（S-h 第二、三刀，本 PR）**：第 1 步已随 PR #225 合并，本 PR 做剩下的两步。
>
> 开单时 `scheduler.ts` 已经是 **2052 行**：S-d 的 `app.routine`、S-e 的 `context`、S-f 的 `check` 相位与 `check_run_id`、S-d 收尾的 `armRoutine` / `auditAlarms` 全在里面。本节上面那张「15 个公开方法」的表与「`launchRun` 已删」的说法**都已过时**（`launchRun` 被 S-f 的检查相位与手动触发重新用到，还在）。所以基线方法清单是重新导出的，不是照抄；实际公开面仍是 18 个（多出 `ensureRoutines` / `pokeRoutines` / `auditAlarms` / `alarmHealth` / `isRunning` / `followScheduledRun` / `settleWorkRun` / `deliverRunResult` 中的若干，`tick` / `armTimer` 不在其中）。
>
> 落地形状：
>
> - `src/runtime/routine-service.ts`（972 行）：`list` / `get` / `listRuns` / `getRun` / `create` / `update` / `pause` / `resume` / `cancelCurrentRun` / `delete` / `deleteForBot` / `triggerNow` / `reconcileScheduledTasks` / `ensureRoutines` / `pokeRoutines` / `auditAlarms` / `alarmHealth` 的实现，连同 `ensure` 家族（`armRoutine` / `doEnsureRoutines` / `liveRoutineTasks` / `createRoutineTask` / `abortRoutineTask`）、`launchRun`、`writeRestartMiss`、`recordOverlapSkip`、`specOf`、`routine_task_id` 的写口。`create` 的空标题 / 空 prompt 校验与文案**原样留在 service**（没有搬到别处）。
> - `src/runtime/routine-task.ts`（623 行）：`app.routine` 的 `wait` 与 **`check`** 两个相位（本文件写 §4 时只有 `wait`；S-f 加了 `check`，两个都搬了），连同 `serializeDueDecision`、`inFlightOthersOf`、`releaseCheckSlot`、`disableMissingBot`、`readCheckAnswer`、`settleWatchCheck`，以及常量（`ROUTINE_TASK_NAME` / `ROUTINE_GATE_RETRY_MS` / `RESTART_CATCHUP_GRACE_MS` / `MAX_CONCURRENT_SCHEDULED_RUNS` / `WATCH_CHECK_SLICE_MS`）、`RoutineInput` / `RoutineCheckpoint` / `RoutineTask` / `RoutineDecision`、`pickRoutine`、检查会话的 `sched:check:` key。**`app.scheduled_run` 的 `defineRunTask` 没跟过去**：它仍在调度器里给在途任务收尾（`test/work-registry.test.ts` 的守卫还锁着它）。
> - `src/runtime/scheduler.ts`（2052 → 782 行）：只剩构造、`now` / `timeoutMinFor` / `publish`（三个文件共用同一个时钟与事件口）、18 个公开方法的一行转发、投递那三个薄口与 `defineRunTask`。
>
> 机械替换只有四类（清单由 `gen.py` 打印，逐字对账由 `verify.py` 打印）：① 时钟 / 事件 / 超时改注入（`this.now()` / `this.publish(` / `this.timeoutMinFor(`）；② 依赖方向改注入（`this.launchRun` / `writeRestartMiss` / `recordOverlapSkip` / `specOf` / `renderRoutineExecutionPrompt` / `shortId` / `shouldDeliverRunResult` / `deliverRunResult` / `this.routineTask`）；③ 网关要调的四个方法去掉 `private`（`launchRun` / `writeRestartMiss` / `recordOverlapSkip` / `specOf`）；④ `shortId` 导出。函数体逐字未改：866（service）+ 517（task）= **1383 行**按块对账，**0 失败、外观 0 残留**。
>
> 一处**必须记住**的注入方式：外观给 service / task 的依赖是**晚绑定**（getter / 箭头），不是构造时快照。`test/scheduler-alarm-health.test.ts` 的 `withBrokenHarness` 会在构造之后换掉 `deps.harness`；快照会绕过那次替换，A / D 两条用例当场变红（实测过）。
>
> 为什么两步合成一个 commit：第 2 步（service）要 `import { pickRoutine, ROUTINE_TASK_NAME, MAX_CONCURRENT_SCHEDULED_RUNS, RESTART_CATCHUP_GRACE_MS } from './routine-task.js'`，而 service 不能被 task 反向 import —— 这些常量 / 类型必须在 service 落地之前先离开 `scheduler.ts`。真要拆成「只有 service 搬走」的中间态，还得留四条临时 shim（相位暂留在外观里时要调 service 的 `launchRun` 等），下一刀再整块删掉。评审按文件看即可：`routine-service.ts` = 第 2 步，`routine-task.ts` = 第 3 步。
>
> 公开面 diff 为空（对照搬之前的 18 个公开方法；`platform.ts` / `services.ts` / `routes/` 的 import 一行没动）；`SILENT_MARKER` / `shouldDeliverRunResult` / `ScheduledRunDelivery` / 五个常量 / `AlarmAuditItem|Report` / `Create|UpdateScheduledTaskInput` 都从 `scheduler.js` 原样再导出。
>
> 体积：2052 → 782 + 971 + 622 = **2375（+323）**＝新壳子 367 行（三份 import 与文件头 148、两个依赖接口 58、构造与字段 75、18 条转发 86）− 原地被替换掉的 import 段与类声明 44 行。差值全在壳子上，函数体逐字、行数不变。
>
> 日志分类不变（仍是 `scheduler`）：搬移不改日志口径。随文件走的那条源码守卫只有一条：`test/work-registry.test.ts` 的 G4b-wire（`tx.createTask(this.deps.workTask(),` 现在在 `routine-service.ts` 的 `launchRun` 里），只换了 `source()` 读哪个文件，断言一字未改。回滚：revert 本 PR；不动 `routine_task_id` / `check_run_id` 两列。

S-d 合入后的公开方法才是基线：`start` `stop` `list` `get` `listRuns` `getRun` `create` `update` `pause` `resume` `cancelCurrentRun` `delete` `deleteForBot` `triggerNow` `reconcileScheduledTasks`。`tick` 和 `armTimer` 不在清单里。今天测试直接调 `platform.scheduler.tick()`（`test/scheduler.test.ts:222`），在 S-d 改成「把 `next_run_at` 拨到过去并等 `app.routine` 醒来」，不留到 S-h。

| 新文件 | 拿走 | 不拿 |
|---|---|---|
| `src/runtime/routine-task.ts` | `app.routine` 的 `defineTask` 与 `wait` 相位 | `routine_run`（留在 `work.ts`） |
| `src/runtime/routine-service.ts` | CRUD、ensure、`routine_task_id`、`reconcileScheduledTasks` 里「run 已不活」那一支 | 相位本身 |
| `src/runtime/routine-delivery.ts` | `notifyOwningBot`、`finalizeRun`、S-a 的 write / 叫醒 | 是否静默的判定句子（原样搬走，不改字） |

`SchedulerService` 留在 `scheduler.ts`，变成外观：上表公开方法各一行转发，外加构造和 `publish`。今天的私有方法怎么分：`now` / `timeoutMinFor` / `publish` 留在外观（三个文件都要用时钟和事件，集中放才不会各写一份）；`notifyOwningBot` 与 `finalizeRun` 进 delivery；`defineRunTask` 进 task，但 S-d 之后这里只剩 `app.routine`，`app.scheduled_run` 的定义随着「不再 createTask」留到它自己的文件里收尾，不要拆进 routine-task 又拆出去。S-d 删掉的 `launchRun` 不要在本项里找回来。Platform 的定时转发（`platform.ts:2876` 起的 `listScheduledTasks` 那一组）签名不变。路由不 import 三个新文件。

文件体积：三个新文件加上留下的外观，行数合计与 S-d 合入后的 `scheduler.ts` 相差不超过 import 和转发壳子。差得多，就是搬的时候改了行为，打回重拆。

成环的切法：`routine-task` 在 `wait` 里要写 run 行、要投递。它禁止 import `routine-service` 和 `routine-delivery` 的模块图回头再 import task。投递和「插入 run 行」用构造函数注入的函数，和 C1-i 禁止服务回指 `platform.ts` 同一条规则。`routine-delivery` 可以 import db 类型，不可以 import service。

成环再写死一条：`routine-task.ts` 的 import 白名单只有 pi-durable 类型、db 行类型、以及构造注入的函数类型。出现 `from './routine-service.js'` 或 `from './platform.js'` 即失败。service 可以 import task 的定义（要 `createTask`），这是单向的。

搬移按这个顺序，每步测试绿了再下一步。一个 PR、三个 commit 即可。不必像 C1-i 那样拆成三个 PR：C1-i 每刀都在改同一张 3000 行的类，这里 S-d 之后相位已经分开。

1. 剪 `notifyOwningBot` / `finalizeRun` 到 delivery。外观改为调用。跑 `test/scheduler.test.ts`。
2. 剪 CRUD 与 ensure 到 service。`create` 的空标题、空 prompt 校验留在 service，文案不动。
3. 剪 `app.routine` 的 `defineTask` 到 routine-task。`app.scheduled_run` 若还在文件里收尾，留在原处，不跟过去。

行为零变化，看旧测试，不新写期望：

- 空标题创建失败的那句中文还在。
- `pause` 之后 `enabled=0`，闹钟被 abort。
- 静默成功不写卡片；`[SILENT]` 大小写规则不动。
- 自己还在跑时手动运行，仍是「正在执行中」，不是满员那句。

这些字符串出现在 diff 里，就不是纯搬移。

对账：公开方法名 diff 为空，对照的是 **S-d 合入后** 的清单，不是今天含 `tick` 的类。把 M-g 的 grep 换成 `scheduler.ts` 再跑。`npm run typecheck` + 全量测试；不改已有断言（S-d 改过的除外，本 PR 的 diff 里不该再出现 `expect` 变化）。

回滚：

1. revert 这个 PR。
2. 不动 `routine_task_id`。那是 S-d 的列，旧代码不读。
3. 不靠重启生产来证明「只是搬了」。类型检查和现有定时测试就是验收。

## 5. P-b 线程索引改 SQL，订阅改按需

> **落地注记（本 PR，`pb-thread-index`，D178）**：本节只做了 **SQL 那一半**，订阅那一半按本节末尾的约定并进 M-f，没有单独开 PR。开单时 master 已到 `b1520d2`，`platform.ts` 又被三单动过（G-60 / S-d / H4b），但本节引用的行号都还能按语义找到：`threads()` 在 `threads.ts:455`（原文 441）、`listThreads` 在 `platform.ts:1325`（原文 912）、`reindexThreads` 在 `platform.ts:2262`（原文 1816）。规格列的 5 条读路径之外，另外 4 处「快照整份索引只为查一条」（`openDmThread` / `ensureAgentChange` / `refreshMemory` / `whoIs`）也改成了 SQL 点查，否则文档仍是每条消息、每轮 run 的热路径。`GET /api/threads/:id` 的 `thread` 字段仍只对 dm 有值（先 `listThreads()` 再 find 本来就是 dm-only），task 会话依旧 `undefined`——主键点查后面跟着的那个 `kind === 'dm'` 就是原来那条过滤。实测数字、回滚口径见 D178。

现状是一份 session 文档，不是按 Bot 分片。`AppThreadIndex`（`docs.ts:79-89`）`checkpointWhen: () => true`，加一条线程就重写整份 base。生产 `runtime.db` 只读（文件约 2026-11-11 00:50；**没有重启，启动耗时和 RSS 未测**）：`documents.id=10` 这一份，修订 1 条 base，**63,930 字符 / 71,741 UTF-8 字节**，**330 条**（dm 20、task 310、archived 79、live 251、20 个 Bot）。`app.thread` 另有 336。`threads()`（`threads.ts:441`）每次快照整份并清空重建 `botIds`。`listThreads`（`platform.ts:912`）拿全量再在 JS 里滤 dm 和 bot。`reindexThreads`（:1816）对每一条 `subscribe`：最近 200 条 entry + `watch`。70 KiB 不是瓶颈；330 路 UI 订阅才是。

推荐 SQL，不按 Bot 切文档。切文档之后，未读、重复 DM、`chunks.bot_id` 回填仍要跨 Bot，变成 N 次快照；写放大只是从全局挪到最忙的 Bot。

`bot.db` 新表，启动时 `PRAGMA` 缺表才建：

```sql
CREATE TABLE thread_index (
  conversation_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  task_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  depth INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_thread_index_bot
  ON thread_index (bot_id, kind, archived, created_at);
```

表空则用当前 `AppThreadIndex` 灌一次；再跑撞主键则跳过。之后这些读路径改 SQL，禁止再 `snapshot(AppThreadIndex)` 后 JS 过滤：`listThreads`、`thread`（`threads.ts:449`）、`archiveDuplicateDmThreads`、`hideLegacyTaskThreads`、启动时补 `chunks.bot_id` 用的那张 map（`platform.ts` 里快照索引的那一段）。`GET /api/threads` 的 JSON 字段不变。不带 `botId` 时仍只返回 DM（侧栏），SQL 写 `WHERE kind='dm'`，不要把 310 条 task 推进响应。`GET /api/threads/:id` 今天为了找一条会 `listThreads()` 全量（`src/routes/threads.ts` 无 taskId 的那支），改成按主键点查。

写路径见 §8：推荐 harness commit 里继续更新文档，commit 成功后 upsert SQL。两步之间崩溃，下次启动用 `app.thread` 文档补缺行（336 行，不扫 entries）。

订阅并进 M-f，不单独开 PR。Harness 没有会话级的 `observeCommits`（只在 Session 上），对外只有 `observeConversation`。`reindexThreads` 不再对全部 `subscribe`。

| 会话 | 启动时 |
|---|---|
| 未归档 DM | `observeConversation`，一直挂到进程退出 |
| 被引用的任务会话 | 同上。引用消失（工单终态且已归档）就摘掉 |
| 其余归档 task | 不挂。高水位落后才补，最多 200 条 |
| 本进程新建的会话 | `applyThread` 之后挂上，不等下次启动 |

UI 打开某个线程时，今天的 `subscribe`（`platform.ts:1704`，含 live 与 200 条种子）仍只挂这一个。补漏不改成全量回放。没人打开 UI，新 entry 仍进 `chunks`。

和 W-f 的交界：store 的 `threads` 片是**当前会话**的 entries / live，不是这份索引。加载已经是 `GET /api/threads?botId=`（[W-f §2.1](07-spec-web-store.md)）。本项不新增「按 Bot 拉索引」的接口，不加响应字段，不要求前端分片。W-f 可以先合。W-q / W-api-4 才等本项：服务端不再在启动时 watch 全部会话，断线补拉不能假设 watch 还在。

验证 `test/thread-index.test.ts`：A 的 `listThreads` 不含 B 的 dm；重复 DM 清理仍扫得到全部 Bot；不调用 `subscribe` 时写入的 entry 出现在 `chunks`。PR 说明记录 `reindexThreads` 前后的 `performance.now()` 和 `process.memoryUsage().rss`。只撤订阅那一刀时 SQL 可以留。

回滚：§8 若维持双写，revert 代码即可。否决双写则恢复两份备份，不能只 revert。

## 6. 顺序

```text
C1-f2 → C1-g → S-c → S-d → S-h
              ↘ C1-h → C1-i → M-g
                           ↘ P-b
S-b 先于 S-d。W-f 不靠这五项。W-q 靠 P-b。
```

S-c 与 C1-h 可以并行（C1-g 之后；一个改 `work.ts` 的等待，一个改送达）。M-g 与 S-h 可以并行（C1-i、S-d 都已合入）。P-b 与 S-h 可以并行。M-g 与 P-b 都改 `platform.ts`，串行，M-g 先。S-c 不和 C1-g 并行。S-h 不和 S-d 并行。C1-f2 不阻塞 M-g / P-b / S-h，只通过 C1-g 阻塞 S-c / S-d。

## 7. 风险

1. **重复触发。** ensure 只信 `routine_task_id`、崩溃后不 inspect，会建出第二只 `app.routine`。或者 S-d 删漏 `armTimer`，旧 tick 与新任务各跑一次。
2. **漏触发。** 满 3 个时误写 `skipped` 把这一档吃掉。`全部停止` abort 了 `app.routine`，没有第二次迁移。S-c 若一次睡到 deadline，模型结束后要空等到点才通知。
3. **拆文件成环。** `routine-task` import service，或 `MemoryService` import Platform，或把 `stopAllWork` 带进某一侧。外观留在原类，对方只拿注入函数。
4. **跨 Bot 被切掉。** 读路径若强制 `bot_id = 当前 Bot`，侧栏未读、B3 重复 DM、chunks 回填会漏。SQL 保留不带 bot 的查询；HTTP 仍不返回别人的 task 线程。
5. **启动变慢或检索变瞎。** 330 路 `observeConversation` 若不比今天的 `subscribe` 轻，RSS 不降。补漏改成全量回放会更慢。按需订阅漏了观察者，没打开的会话就不再进 `chunks`。数字退了只 revert 订阅那一刀。
6. **窗口判错。** 只看 `running` 会切掉 `waiting` / `sleeping` 的工单（D131.10）。S-d 之后若仍把 `phase=wait` 算在途，升级永远被拒。只排除这一种。
7. **只 revert S-d 的代码。** 旧 tick 加上没恢复的 `app.routine` 就是双触发。两份备份缺一不可。

## 8. 待拍板

1. S-d 同一 PR 是否让 `runUpgrade()` 忽略 `kind=app.routine` 且 `phase=wait`。推荐：忽略。其它非终态仍拒绝。不忽略则每个启用的计划都会挡住以后所有升级。
2. P-b 是否双写一个版本（读走 SQL，`AppThreadIndex` 仍在同一 commit 里更新，下一版删文档）。推荐：双写。否决的话回滚改成恢复两份备份，不能只 revert。
