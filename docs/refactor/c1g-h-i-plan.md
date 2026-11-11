# C1-g / C1-h / C1-i 实施方案

> 基线 `origin/master` @ `d569834`（#180，S-c 已合入）。只出文档，不改运行时代码。
> 设计原文：[01-spec-workitems-ledger.md](01-spec-workitems-ledger.md)（那篇基线 `ad336f2`，`platform.ts` 2672 行，且假定 `app.work` 已在、S-c 还没落地）、[01 §3.4 / §6](01-bot-session-collab.md)、[00 Phase 2](00-overview.md)、[03-spec-phase2-rest.md §1](03-spec-phase2-rest.md)、[03 §3.2–§3.3](03-scheduler.md)。
> 决策：[D162](../archive/decisions-history.md)。每条结论标【事实】或【建议】。不写未测的行数以外的数字；行数都是本基线 `wc -l` 或按方法边界加总。

## 0. 结论

1. **C1-g 一次写成 `app.work` v1，`routine_run` 的 `await` 相位里就带 S-c。**【建议】时钟只调用已导出的 `scheduledRunClock()`（`src/runtime/scheduler.ts:121`）。等待用 `sleepUntil` 切片（`ROUTINE_AWAIT_SLICE_MS = 5_000`），禁止把 `scheduler.ts:1424` 的 `setTimer` 赛跑抄进新任务。不先发一版 `setTimer` 再升 v2。四个旧定义版本号不动、不写 `migrate()`、继续注册，只是不再 `createTask`。删定义不在这一版。
2. **工单和分身的墙钟不在本项修。**【事实】`assignment.ts:688` 的 `waitBounded` 每次都等满 `timeoutMs`，不减 `startedAt`。`subagent.ts:447` 用 `startedAt` 减已用时间，但没有 `deadlineAt`、过点仍会先 `submit`。这是 C1-b 的范围，[phase2 规格 §1](03-spec-phase2-rest.md) 写了不改。合成一份时钟会让工单重启后变短、或把 #180 的「过点不补跑」冲掉。
3. **C1-h 只接 `app.work` 的新回执，不回改三个旧任务的 `report`。**【建议】在途旧任务维持今天的即时 `submit`。合并窗、巡检、`delivered_at` 都作用在新行上。`delivered_at` 列已经在账本 DDL 里（`work-items-write.ts:153`），本项不加列。
4. **C1-i 是纯搬移。** 验收是公开方法名 diff 为空，不是行数。规格的 ≤450 / ≤1100 按 2672 行估的，本基线 `platform.ts` 3252 行，协作方法体约 475 行，搬不进 450；留下的 Platform 也到不了 1100（记忆和定时转发是 M-g / S-h）。上界放宽，见 §3。
5. **合并顺序** C1-f2 的读写切换（D，本基线还没进）→ C1-g 接线 → C1-h 接线 → C1-i。十二张工单同一天可以开工，文件按 §4 的表切开。不要在派工单时写「等前序收口」。
6. **最可能拖住 0.4.0 的是 C1-g 的接线**，不是 C1-h，也不是拆文件。理由在 §4。

## 1. C1-g 通用 `app.work`

### 1.1 范围与不做

【事实】00 的一行是：「通用 `app.work`；旧任务定义 drain 一个版本后删」（`00-overview.md` Phase 2 表）。01 §3.4：三种工作项共用一个 durable 任务，差异在 `kind`。账本规格 §2：`app.work` v1 是唯一接新任务的定义；`app.assignment`、`app.assignment_resume`、`app.subagent_run`、`app.scheduled_run` 只收尾，下一版删。

【建议】本项做：新定义、唯一终态写口 `applyWorkStatus`、`work_item_events`、三个 `createTask` 改指新定义、`routine_run` 的 `await` 用 S-c 的时钟。不做：

- 不升四个旧定义的版本，不为它们写 `migrate()`，不把在途 v1 改写成 `await`。
- 不删旧定义（「drain 一个版本」= 本版留着收尾，**下一版**才删）。
- 不改工单 / 分身的 `waitBounded`（C1-b）。
- 不改 `defineRunTask` 的函数体，尤其是 `scheduler.ts:1424` 的 `setTimer`。在途 `app.scheduled_run` 还靠它。
- 不双写旧三表，不加 `settings.yaml` / `bot.yaml` 字段，不把 `turn_limit` 做成新 status，不把 `waiting` / `sleeping` 写进 `work_items.status`。
- 不在本项做合并回执（C1-h）、不搬 `platform.ts` 的方法（C1-i）、不做 S-d 的 `app.routine`。
- 五列（`failure_reason`、`resume_round`、`scheduled_at`、`skip_reason`、`woken_at`）已经在 `WORK_ITEMS_DDL`（`work-items-write.ts:158-162`，D161）。不要再当成本项的功能去 `ALTER`。账本规格 §2.1 那句「C1-g 用 PRAGMA 补上」已被 D161 做掉。

### 1.2 现状

【事实】本基线没有 `app.work`。`grep applyWorkStatus` / `work_item_events` 只出现在规格，不在 `src/`。热路径仍读旧三表：`src/db.ts:178` 是 `SELECT * FROM tasks`。`work_items` 只活在 `work-items-*.ts` 和 CLI。C1-f2 的 A/B/C 已在本基线，D（`bootWorkItems` 接上、`BotDb` 改读写）不在 `d569834`。

四个定义，谁创建：

| 定义 | 版本 | 位置 | 行数（定义函数到文件尾 / 下一导出） | `createTask` |
|---|---|---|---|---|
| `app.assignment` | 2 | `assignment.ts:127` | 127–296（约 170 行相位 + abort） | `work.ts:379` |
| `app.assignment_resume` | 1，无 `migrate` | `assignment.ts:303` | 303 起 | `work.ts:565` |
| `app.subagent_run` | 2，`migrate` 从 v1（`subagent.ts:70`） | `subagent.ts:133` | 文件 467 行 | `work.ts:1247` |
| `app.scheduled_run` | 1，无 `migrate` | `scheduler.ts:1253` `defineRunTask` | 文件 1538 行；`setTimer` 在 `:1424` | `scheduler.ts:818` |

注册在 `platform.ts:533-555`：`tasks` 数组是 assignment、assignment_resume、subagent、两个 distill、`scheduler.runTask`。少注册一个，在途任务重启后 harness 认为 kind 不认识。

终态今天不是一个写口：

- 工单：`WorkService.markSettled`（`work.ts:976`）先看是不是终态再 `upsertTask`，**没有** `WHERE status=?` 的 CAS。取消是 `markCancelled`（`:1041`），open 失败是 `failBoard` → `markFailed`（`assignment.ts:23`）。
- 分身：`report` 里直接 `upsertSubagent`（`subagent.ts:313`），`row.status !== 'cancelled'` 才写。
- 定时：`finalizeRun`（`scheduler.ts:1161`）写 run 行。`skipped` 不进任务，在 `scheduler.ts:734` 和 `:945` 直接落行（D151 的重叠 / 停机错过）。
- 取消回执：`assignment.ts:276` 的 `app.note` **没有** `requestId`。重放会再交一条。

三套墙钟，不是一份：

| | 落盘 | 重启后续等 | 已过点 |
|---|---|---|---|
| 工单 `waitBounded`（`assignment.ts:680`，调用在 `:235`、resume `:331`） | checkpoint 有 `startedAt`（open 时写入），**等待不读它** | 再等满一整窗 | 仍先 `submit` 再赛跑 |
| 分身 `waitBounded`（`subagent.ts:437`，调用在 `:228`） | `startedAt` | `timeoutMs - (now - startedAt)`，下限 1ms | 同上，没有「不 submit」 |
| 定时 `scheduledRunClock`（`scheduler.ts:121-146`，调用在 `:1338`） | `startedAt` + `deadlineAt`，旧 checkpoint 用 run 行的 `startedAt` 兜底，`stamped` 只 commit 一次 | 剩余 = deadline − now，封顶一窗；时钟回拨不拉长 | `remainingMs === 0` 不补跑、不重新 `submit`（`:1359`） |

【事实】#180 的测试在 `test/routine-timeout-restart.test.ts`（重启只剩 5 分钟、再重启不续期、过点不 submit、版本仍是 v1）。phase2 规格 §1 里「在途 v1 重启仍会续期。接受」那句，已经被这段落地注记和这些测试推翻。C1-g 不要按那句把续期写回 `app.work`。

### 1.3 分步

相位不要强行四个同名。【建议】

- `assignment` / `subagent`：`open → run → drain → report`，与今天同名。`drain` 仍是 `sleepUntil(now + 2000)`（`assignment.ts:532`、`subagent.ts:295` 的 `DRAIN_POLL_MS`），墙钟仍走各自的 `waitBounded`。
- `routine_run`：`open → await → report`，**没有 `drain`**（今天 `defineRunTask` 也没有）。checkpoint 用 phase2 规格的形状：`{ phase:'await', workerConversationId, startedAt, deadlineAt, submitted: true }`。不要同时留一个 `run` 相位。

`await` 的步骤（时钟是 S-c，切片是 phase2 §1，两份都要，缺一就是返工）：

1. `remaining` / `startedAt` / `deadlineAt` / `stamped` 全部来自 `scheduledRunClock(checkpoint, runTimeoutMs(timeoutMin), now, runRow.startedAt)`。不要在 `work-task.ts` 里重写这四行算术。
2. `remainingMs <= 0`：abort 执行会话，`applyWorkStatus(running → timeout)`，`failure_reason=''`，进 `report`。不 `submit`。
3. 还没 `submitted`：`submit` 一次，`requestId` 仍是 `sched-exec:<runId>`。checkpoint 写上 `submitted: true` 以及时钟返回的 `startedAt` / `deadlineAt`。重放看到 `submitted` 不再 `submit`。
4. 执行会话已结算：进 `report`。会话已经没了：按 `failed` 进 `report`，不要再睡一片把 timeout 拖过。
5. 否则 `sleepUntil(min(now + 5_000, deadlineAt), 同一份 checkpoint)`，然后**相位返回**。禁止在 `await` 里 `setTimer`，也禁止 `setTimer` 再配一个 `sleepUntil`。
6. 切片 5 秒是实现常量。通知最多晚 5 秒。要改只改 `ROUTINE_AWAIT_SLICE_MS`，不要改回 `setTimer`。

`open` 提交成功后写 `work_items.deadline_at`，与 checkpoint 的 `deadlineAt` 同一绝对时间。列已在 DDL，不要 `ADD COLUMN`。`status` 仍是 `running`。

终态写口按账本规格 §2.2 的表，一个字不改。实现约束【建议】：

- 一个函数 `applyWorkStatus`。`UPDATE work_items SET … WHERE id=? AND status=?`。`changes()===0`：不插事件、不发回执、不改 `failure_reason`。
- CAS 与 `INSERT INTO work_item_events` 在**同一个** SQLite 事务里。规格「先 CAS 再插入」指这个顺序，不是两次提交。进程死在 COMMIT 前，两边都没有。
- 事件表就是规格 §2.2 的 DDL，`UNIQUE (work_id, event_key)`。冲突且行已经是目标状态：当成功返回。
- `queued → running` 不写事件（表里那一格就是「不写」）。同态只改 `progress` / `updated_at` 的，不进这个函数。
- `skipped` 不进这个函数。定时仍在 `scheduler.ts:734` / `:945` 直接落列。谁用 `applyWorkStatus` 写 `skipped`，函数拒绝、行不变。
- `failed → running` 仅 assignment 且 `failure_reason='turn_limit'`：`resume_round+1`，reason 保持到下一轮 `report` 覆盖。

`kind` 策略保持 01 §3.4 那张表（执行会话身份、回执目标、能否续用、能否再开分身）。续用是**新的一轮 `app.work`**，不再 `createTask(app.assignment_resume)`。已经创建的 resume 任务仍由旧定义收尾。

### 1.4 失败与半态

| 坏了什么 | 用户看到 | 回滚 |
|---|---|---|
| `await` 用了满窗 `setTimer` | 重启后续满 `timeoutMin`，#180 在新运行上复现。旧 v1 不受影响 | revert 接线。在途 `app.work` 先等结束；不等就随回滚留下定义，只收尾、不接新 |
| 从注册表拿掉 `scheduler.runTask` 或三个旧定义 | 升级时正在跑的定时 / 工单 / 分身重启后停在 blocked，看板一直「运行中」 | 定义加回注册表再重启。不要靠改库里的 kind 字符串 |
| 把在途 v1 `migrate` 进 `await` | 相位对不上，运行被判 blocked 或重跑一遍 | 不写这条 `migrate`。演练见 §1.5 |
| CAS 和事件分成两次提交，中间被杀 | 状态已是终态，事件没有；下次同一事件从旧状态 CAS，影响 0 行，事件永久缺 | 合成一个事务。缺的事件不补，看板以 `work_items.status` 为准 |
| 本版就删旧定义 | 在途旧任务 blocked | 删定义不进 0.4.0。下一版删之前，在测试数据目录看非终态 kind，四种旧 kind 都是 0 才删 |
| G4b 在 C1-f2 D 之前合进发布 tag | 终态写进 `work_items`，看板仍读 `tasks`，像没派出去或状态冻住 | 发布 tag 的合并门见 §1.6。代码 revert 即可，新表留下，旧代码不读 |

回滚不恢复 `bot.db` 备份（没有停机迁移）。`work_item_events` 留下。不碰 `settings.yaml` / `bot.yaml`。

### 1.5 验收

账本规格 §6 的 C1-g 七条照做（时钟注入，不真等）。另外四条，用来挡住 S-c 返工。现有 `test/routine-timeout-restart.test.ts` **断言不改**，它继续锁 v1。

| # | 测法 | 期望 |
|---|---|---|
| R1 | 新 `await`：timeoutMin=1，提交后把时钟拨过 30 秒再「重启」（重建任务，checkpoint 带 `startedAt`） | 总时长 ≤ 60 秒 + 一个切片；`sched-exec:<id>` 只有一次 |
| R2 | 模型在切片中间结束 | 下一次醒来进 `report`，`completed`，不等到 deadline |
| R3 | 醒来时 `now >= deadlineAt` | `work_items.status=timeout`，`failure_reason=''`，执行会话已 abort，没有第二次 `submit` |
| R4 | 注册表里仍有 `app.scheduled_run` v1，一条停在 `run` 的旧任务加载 | 不被 `migrate` 进 `await`；`defineRunTask` 的 `setTimer` 仍在。`grep -n app.work src/runtime/scheduler.ts` 在 `defineRunTask` 里为空 |

【建议】R1–R4 留给写 `work-task` 的人在 PR 里绿。QA 另看一条人眼路径：建一个 timeoutMin=1 的定时任务，跑到一半重启进程，完成后的墙钟不是「重启时刻 + 1 分钟」。QA 不读 CAS。

`npm run typecheck` 与全量 `npm test` 绿。不改已有断言的期望字符串。

### 1.6 工单

五张同一天开工：前三张没有调用方，G4 本刀零行为，**这四张都能独立合并**。第五张（G4b）是行为开关，**必须与 G1–G3、G4 在同一个发布 tag，并且与 H4 要么都在同一个 tag、要么都不在**；master 上 `db.ts` 的 `getTask` 还要已经读 `work_items`（C1-f2 D）。D 没合之前 G4b 可以开着 PR，不要进会发布的 tag。

| 工单 | 文件 | 合并 |
|---|---|---|
| G1 `work-status` | 新建 `src/runtime/work-status.ts`、`test/work-status.test.ts`。临时 sqlite 自己建 `work_items`（DDL 从 `createWorkItemsSchema` 来），不碰 `BotDb` | 能独立合并 |
| G2 `work-kind` | 新建 `src/runtime/work-kind.ts`、`test/work-kind.test.ts`。纯函数：01 §3.4 的四行策略；`routineClock()` 只转调 `scheduledRunClock`。不改 `scheduler.ts` | 能独立合并 |
| G3 `work-task` | 新建 `src/runtime/work-task.ts`、`test/work-task.test.ts`。`defineTask` 名 `app.work`、`version: 1`、无 `migrate`。`await` 按 §1.3。终态走 G1，时钟走 G2。交付通过注入的 `deliverTerminal` / `deliverCancel` / `notifyRoutine`，默认测试用假实现。**不**在这里写 `report:` 字符串 | 能独立合并（不注册等于没人跑） |
| G4 `work-wire` | 启动**无条件**建 `work_item_events`（`IF NOT EXISTS`，`backfilled` / `cleaned` 两条分支都建）；`markStarted` **只写 `runtime_task_id` 一列**（不改 `status` / `started_at`、不写事件、`changes=0` 返回 `false`）；注册表**追加** `app.work`（`platform.ts:533-555`），四个旧定义继续 `createTask`、版本不动、无 `migrate`；`notifyOwningBot` 维持 `private` | **零行为**，可独立合并；不必等 H4，也不必等 C1-f2 D 进发布 tag。回滚 = revert 这一刀 |
| G4b `work-switch` | 换 `work.ts` 的 `:379` / `:565` / `:1247` 三处 `createTask` 与 `scheduler.ts:818`。**两道门**见下方裁定框：工单三处等 G3 的 `open→run→drain→report`；`scheduler.ts:818` 等 `report` 在 `apply` 之后有**独立 settle 口**（搬走 `finalizeRun` 的**调度账**，不含 `notifyOwningBot`），**不**把 `delivery.routine` 绑成整份 `finalizeRun` | 必须与 G1–G3 同 tag；**与 H4 要么都在同一个 tag，要么都不在**；C1-f2 D 未合不进发布 tag |

> **G4 范围裁定（2026-11-11，PM + 架构师同信；不改 D162 终态）：本刀不换任何 `createTask`。**
>
> 开工前发现两个阻断，都是代码事实：① `work-task.ts:381-383` 的 `app.work` v1 **只接 `routine_run`**，把 `work.ts` 三处换过去，派单 / 续跑 / 分身会**每一条都在 `open` 抛错**；② `scheduler.ts:818` 换过去会**绕开 `finalizeRun`**（它除了发卡片还写 run 行、推进 `next_run_at` / `runCount` / `consecutiveFailures`、清 `runningRunId`、写 journal、归档会话、`armTimer()`），而 G3 的 `report` 没有 delivery 实现 → **定时任务跑一次后 `next_run_at` 不推进，等于定时停摆**。
>
> **所以 G4 本刀只交三件**：① 启动**无条件**建 `work_item_events`（`IF NOT EXISTS`，`backfilled` 与 `cleaned` 都建——`backfilled` 分支会直接 return，只挂在建表路径会让**存量库永远没有事件表**）；② `markStarted`（**只写 `runtime_task_id` 一列**，不改 `status` / `started_at`、不写事件、`changes=0` 返回 `false`）；③ 注册表**追加** `app.work`（四个旧定义继续 `createTask`、版本不动、无 `migrate`）。**零行为变化，可独立合。**
>
> **换 `createTask` 改叫 `G4b`，两道门**：工单三处等 G3 补上 `open→run→drain→report`；`scheduler.ts:818` 等 `report` 在 `apply` 之后有**独立 settle 口**，把 `finalizeRun` 的**调度账**（不含 `notifyOwningBot`）搬过去。**不要把 `delivery.routine` 绑成整份 `finalizeRun`。**
>
> 两道门的开工规格（相位、checkpoint、字段对照、调度账清单、半态、工单切分）：[c1g-g4b-plan.md](c1g-g4b-plan.md)。**D163：G4b-wire 进 0.5.0，不进 0.4.0。** 相位与 settle 抽函数可以先进 0.4.0（都不换 `createTask`）。
>
> **一条口径（别把它当第二写口）**：§2.2 只约束 `work_items.status`；`scheduled_task_runs` 在步骤 7 之前**仍然要写**（`listRuns` / 重叠判定 / `notifiedAt` 都靠它）；**禁止 `finalizeRun` 再调 `apply`**。

**G4 与 G4b 都禁止**改 `defineRunTask`、`notifyOwningBot` 的函数体、`writeReportCard`、`submitWake`。那些是 H4 的。

### 1.7 落地注记（2026-11-11）

- **G1 `work-status` + G2 `work-kind` 已进 master**（PR #186）：`applyWorkStatus()` 是终态唯一写口（CAS + 事件同一个 `SAVEPOINT`），`routineClock()` 只转调 `scheduledRunClock()`。两条都不改运行时行为。
- **G3 `work-task` 落了 `app.work` v1 的 `routine_run` 那一条路径**：相位 `open → await → report` + `abort`，`version: 1`、无 `migrate`、**不注册**。工单 / 分身的 `run` / `drain` **还没搬**，所以 `open` 对非 `self-scheduled` 的 kind 直接抛错——**G4 在搬完那两相之前，不要把 `work.ts:379` / `:1247` 的 `createTask` 切过来**（切了等于让工单/分身一启动就 failed）。
- G3 的接线口（G4 一行一句）：`apply`（`applyWorkStatus.bind(null, db)`）、`markStarted`（定时行建出来就是 `running`，这四列不是迁移）、`createWorker` / `abortWorker` / `transcript` / `runStartedAt` / `liveFailure`（Platform 现有方法）、`delivery.terminal` / `cancel` / `routine`（H4）。
- `await` 的一条实现选择，评审时别当漏做：**超时的 `running→timeout` 在 `await` 里写**（§1.3 第 2 条），`report` 再写一次必然 CAS 0 行；回执的取舍规则是「本轮 CAS 写进去了 **或** 行已经是目标终态（重放 / 上面那一次）→ 交付；行是**别的**终态（例如先取消）→ 不交付」。重复交付靠 H4 的确定性 `requestId` 挡（D42），关在 `work_items.status` 上的那次 CAS 挡。

## 2. C1-h 送达账本 + 合并回执

### 2.1 范围与不做

【事实】00：「送达账本 + 合并回执」，依赖 C1-d，验收指向 01 §6。账本规格 §3 是字段级规则。01 §6 的验收句是「父会话回执轮次减少」。

【建议】本项做：确认函数、`meta.receipt*`、巡检、合并窗、接到 `app.work` 的新回执和定时卡片 / 叫醒。不做：

- 不改 C1-d 的 `app.work-progress` / 决定卡 / 60 秒进展限频（`platform.ts:205` 的 `PROGRESS_WINDOW_MS`）。决定、阻塞不进桶。
- 不把执行方 DM 上的 `report-copy` 卡片写成 `delivered_at`（账本规格 §3）。
- 不回放历史 NULL，不给旧行补 `receipt=required`。
- 不改 `followScheduledRun` 的判定列。今天看 `notifiedAt === null` 就 409（`scheduler.ts:1139`）。步骤 7 还没做，`notified_at` 还在。按钮改看 `delivered_at` 是步骤 7 之后的事，放在本项会让只回滚账本代码时按钮全灭。
- 不新建 `scheduled_tasks` 行来做巡检。不加 `delivered_at` 索引（账本规格 §3.2，表小）。
- 不改路由形状、不改前端。

### 2.2 现状

【事实】`work_items.delivered_at` 已在 DDL（`work-items-write.ts:153`）。迁移映射：工单和分身写 NULL（`work-items-map.ts:416`、`:467`）；定时把 `notified_at` 抄进 `delivered_at`（`:540`），`meta` 只有 `{ trigger }`（`:545`）。热路径还不读这列。

今天的「送到」各写各的：

- 工单回执：`reportWorkOrder`（`assignment.ts:562`）`parent.submit(type:'input', requestId: report:<id> 或带 round)`，**不等**结算。执行方 DM 是 `type:'write'` + `report-copy:`（`:638`）。
- 分身回执：`subagent.ts:362`，`requestId: subagent-report:<runId>`，父工单已终态则整段丢掉（`:341`）。没有 requestId 的重试后缀。
- 定时卡片：`writeReportCard`（`scheduler.ts:1043`）`type:'write'` + `sched-report:<runId>`，`submission.wait` 且 `status==='done'` 之后才写 `notified_at`（`:1083`）。静默成功不写卡片（`shouldDeliverRunResult`，`:209`）。
- 定时叫醒：`submitWake`（`:1094`）`submit` 一返回就写 `woken_at`（`:1115`），不等排队结束。`deliver=wake` 会在卡片之后再走这一步（`notifyOwningBot`，`:989`）。

前缀只许加在 `src/runtime/work-ids.ts`（文件头：别处不得拼 `assign:` / `report:` / `report-copy:`）。今天没有 `report-batch:`、`report-cancel:`、`report-exhausted:`、`:re`。

### 2.3 字段

【建议】不新增列。`delivered_at INTEGER NULL` 已在。NULL = 父会话里还没有不可撤回的那条 entry。非 NULL = 有对应 entry，且不是 `withdrawn`。

`meta` 是 JSON。本项只增加这些键，`trigger` 保持不动：

| 键 | 值 | 谁写 | 何时 |
|---|---|---|---|
| `receipt` | `required` / `silent` / `waived` / `exhausted` | 进终态的那次写，与状态同一事务 | 必有其一。历史行没有这个键，**不当** `required` |
| `receipt_id` | 下面的 requestId | 真正 `submit` 的那一次 | 有了就不再 `submit`，只等它离开排队 |
| `receipt_attempts` | `0` 或 `1` | 只在真正 `submit` 时从 0 改 1 | `json_extract` 为 0 或缺失才抢得赢；输的那个不提交 |
| `next_check_at` | epoch ms | 巡检 | 退避 60s、120s、240s，封顶 15 分钟 |

`receipt` 怎么选：

- `required`：要送到父会话的终态回执（含 `deliver=wake` 的叫醒 input、合并批、取消 note）。
- `silent`：定时成功且空或 `[SILENT]`（D122）。`delivered_at` 保持 NULL。巡检不看它。
- `waived`：父会话不在，或分身的父工单已终态（今天 `subagent.ts` 会丢掉 follow-up）。不补投。
- `exhausted`：`:re` 也被撤回，或 15 分钟仍无 entry。再写一条 display-only（`report-exhausted:<id>`），失败也不再试。不改回 `required`。

确认函数不看 `submit()` 的返回值，读这个 requestId 的提交记录：

| 看到的 | `delivered_at` |
|---|---|
| 没有记录 | 保持 NULL |
| `withdrawn` | 保持 NULL |
| input 仍是 `queued` | 保持 NULL（停止还会撤） |
| 已结算，或 `type:'write'` 已进时间线 | 写当前时间 |

记录不存在：用原 id 再交一次。记录已死：用一次 `:re` 后缀。禁止 `:re2`。原 id 还活着时禁止 `:re`。

requestId（都进 `work-ids.ts`）：

| 用途 | id |
|---|---|
| 工单单条 | 今天的 `report:<id>`，round>0 则 `report:<id>:<round>`（`work-ids.ts` 已有 `reportRequestId`） |
| 分身单条 | 今天的 `subagent-report:<runId>` |
| 取消 | 新的 `report-cancel:<id>`。仍是 `type:'write'` + `app.note`，不改 kind，不叫醒模型 |
| 合并批 | `report-batch:<originConversationId>:<openedAt>` |
| 放弃 | `report-exhausted:<id>` |
| 死过一次 | 上面任一 id 加后缀 `:re`，只一次 |

定时直投的卡片继续用 `sched-report:<runId>`，叫醒继续用 `sched-notify:<runId>`。这两条不进合并桶。卡片在 `wait` 到 `done` 的当时写 `delivered_at`，**并且**写同一个时间到 `notified_at`（步骤 7 之前两列一起写）。静默：`receipt=silent`，两列都保持 NULL。叫醒 input 走确认函数，不在 `submit()` 返回时写 `delivered_at`；`woken_at` 也改到确认之后再写，避免「列上已叫醒、队列里已被停止撤掉」。

### 2.4 合并

【建议】桶的键是 `origin_conversation_id`。`report` 相位**不得** `sleep` 等窗口。行先落成终态 + `receipt=required`，进程内定时器来刷。重启按 `completed_at` 重放同一条规则，不把窗口重新算成 60 秒。

可合并：`kind` 为 `assignment` 或 `subagent`，`status` 为 `completed` / `timeout`，或 `failed` 且 `failure_reason` 是 `''` / `unknown` / `provider_error`。

绝不合并，立即按自己的 id 交，且不把 debounce 往后推：`decision` 与 `blocked`（那是 C1-d 的进展，不是终态回执）；`failure_reason='turn_limit'`；`cancelled`；全部 `routine_run`。

`flushAt = min(openedAt + 120_000, lastAt + 60_000)`，`openedAt` / `lastAt` 取桶内 `completed_at`。下一条 `completed_at >= flushAt` 就另开桶。

- 0 与 59：并进同一桶，flush 在 119 秒。一条。
- 只有 0 与 61：0 的 flush 在 60 秒已发生，61 另开。两条。
- 0、50、100、121：50 和 100 在硬顶前并入，flush 在 120 秒；121 另开。

桶里 1 条：原来的单条 input 和原 requestId，不用批形状。≥2 条才合并，并且**不再**发各条自己的 input。

合并后的提交形状以账本规格 §3.3 为准，这里只锁审查时会看错的三点：

- `type:'input'`，`whenBusy:'followUp'`，`requestId` 用上表的批 id。批 id 带 `openedAt`，不是随机数。崩溃后重交同一个 id，底座交回第一条，不会第二条（D42）。
- `entry.kind` 仍是 `app.bot-message`，`data.notice='work-batch'`，`data.batch.items` 按 `completed_at` 再按 `id`。**不写 `taskId`**。写了会按协作时间线折进一张工作卡，把同窗其它项盖住。
- 正文标题沿用今天的单条标题（完成 / 超时 / 未完成）。每条 `text` 截断 500。批的 `delivered_at` 在这条 entry 确认可见后，一次性写上桶内每一行，值相同。

巡检：`listen` 之后 30 秒首扫，其后每 60 秒。进程内一个 timer。重叠用旗标丢掉。谓词是 `delivered_at IS NULL AND json_extract(meta,'$.receipt')='required'`。排队中的 input 只观察、不提交。

### 2.5 失败与半态

| 坏了什么 | 用户看到 | 回滚 |
|---|---|---|
| `submit()` 一返回就写 `delivered_at` | 点停止后回执从父会话消失，账本却说已送达，巡检不再补 | revert。已写上的时间戳留着，旧代码不读。不把 NULL 批量改回去 |
| 批和单条都发 | 父会话同一件事两段模型回合 | ≥2 条时禁止再发单条。原 id 未死禁止 `:re` |
| 巡检不抢 `receipt_attempts` | 父 Bot 被同一条回执反复叫醒 | `attempts` 到 1 就停。`exhausted` 不改回 `required` |
| 在 `report` 相位里 `sleep` 60 秒 | harness 任务占着等窗口，重启把窗口重算 | 窗口只由进程内定时器刷 |
| 只回滚本项、按钮已改看 `delivered_at` | 「让它跟进」全灭 | 本项不改 `scheduler.ts:1139`。卡片两列写同一时间 |

在途的旧定义不进桶：升级瞬间已经在跑的工单，回执仍是一条一条的。只有新 `app.work` 进合并。这是「旧定义只收尾」的结果，不是漏做。

### 2.6 验收

账本规格 §6 的 C1-h 九条照做（假时钟）。1–3 锁确认函数，4–6 锁 59 / 61 / 121，7 锁四条不进桶，8 锁静默，9 锁重叠巡检只有一个 `:re`。

【建议】QA 另看两条人眼路径，不看 SQL：

- 同一父会话 1 分钟内两个工单完成：父会话只有一段汇总，不是两段模型回复。工作卡没有把第二项盖掉（因为批 entry 没有 `taskId`）。
- 定时成功且回复 `[SILENT]`：DM 没有卡片，跟进按钮不出现。失败的定时仍有卡片。

### 2.7 工单

| 工单 | 文件 | 合并 |
|---|---|---|
| H1 `delivery-ids` | 只改 `src/runtime/work-ids.ts`（加前缀函数）。新建 `src/runtime/delivery-confirm.ts`、`test/delivery-confirm.test.ts`。确认函数是纯函数，吃「提交记录长什么样」，不连 harness | 能独立合并 |
| H2 `delivery-batch` | 新建 `src/runtime/delivery-batch.ts`、`test/delivery-batch.test.ts`。只算桶和 `flushAt`，不 `submit` | 能独立合并 |
| H3 `delivery-sweep` | 新建 `src/runtime/delivery-sweep.ts`、`test/delivery-sweep.test.ts`。timer、旗标、退避、`attempts` 抢占。不 import `platform.ts` | 能独立合并 |
| H4 `delivery-wire` | 新建 `src/runtime/delivery-ledger.ts`（把 H1–H3 接成 `deliverTerminal` / `deliverCancel`）。改 `scheduler.ts` 的 `writeReportCard`（`:1043`）和 `submitWake`（`:1094`）：卡片两列同时间，叫醒改走确认函数。`platform.ts` 的 `start()` 加一行启动巡检。`work-task.ts` 只通过 G3 留下的注入点调用，不改相位结构 | 必须与 G4b 同发布 tag。禁止改 `followScheduledRun` 的 409 条件，禁止改 `defineRunTask` |

G4b 若先发布、H4 还没进同一个 tag：新 `app.work` 的取消 note 仍没有 `requestId`，重放叠两条。所以 **0.4.0 的 tag 里 G4b 和 H4 要么都在，要么都不在。** G4 本刀零行为，可以先单独进 master。H1 的 `reportCancelRequestId` 可以更早单独进 master，G3 不手写前缀字符串。

### 2.8 落地注记（H1–H4，2026-11）

- **H1 `delivery-ids` + H2 `delivery-batch` + H3 `delivery-sweep` 已进 master**：`work-ids.ts` 的 `report-cancel:` / `report-batch:` / `report-exhausted:` / `:re`，`delivery-confirm.ts`（确认函数）、`delivery-batch.ts`（只算桶与 `flushAt`）、`delivery-sweep.ts`（退避 / 抢占 / timer 注入）。三份都**零行为**（没人 import），各自能单独合并。
- **H4 `delivery-wire` 接了三条**：① `delivery-ledger.ts` 是账本的库原语与交付后确认（`applyWithReceipt` = 终态写与 `receipt` 键同一个 savepoint、`pendingReceipts` 是巡检谓词、`claimReceipt` 是先抢后交的 CAS）；② `scheduler.ts` 的 `writeReportCard` 让 `notified_at` 与 `delivered_at` 同值（`work_items` 上是同一列），`submitWake` 的 `woken_at` 只在 `confirmReceipt` 判「进转录」之后写、排队只观察、原 id 死过一次才换一次 `:re`；③ `Platform.start()` 起巡检（30 秒首扫、其后 60 秒），`stop()` 停。`work-task.ts` **一行没改**：全部走 G3/G4b 留下的注入点（`platform.buildWorkTask()` 里把 `apply` 与 `delivery` 换成账本那两个）。
- **H4 的边界（写清楚，别当成漏做）**：`receipt` 键本单只给 `routine_run` 的行。工单 / 分身的回执账本要先接 `delivery-batch.ts` 的合并桶（进程内 timer + 批 entry 形状 + 父会话回执），那是 C1-h 的另一半，不在 H4 的验收表里；它们今天仍靠确定 id（D42）只交一次，行上不写这个键 = 巡检不捞，与历史行同状态。`delivery-ledger.ts` 的 `terminal` / `cancel` 已经会「交付后确认 + 盖章」（带键的行才写账本），接桶时只换提交那一步。
- **验收口径核对**：① 两个巡检抢同一行只有一个 `claim` 成功、`attempts` 只 0→1 一次（`test/delivery-ledger.test.ts` 第 6 条）；② `record()` 对不存在的 id 返回 `undefined` 不抛（第 7 条）；③ 走终态那次写之后 `receipt` 键在、`pendingReceipts` 捞得到，而裸 `applyWorkStatus` 的对照捞不到（第 1、2 条）；④ 重放 / 重启再扫不产生第二次提交（第 8 条）与卡片 / 叫醒都只有一条（`test/routine-delivery.test.ts` 第 2 条）。
- **发布口径不变**：H4 与 G4b-wire 同 tag（D163，0.5.0）。
- **H4b 方案（D172，代码已写，等 0.7.0 的 tag）**：见 [c1h-h4b-plan.md](c1h-h4b-plan.md)。桶键是来源会话那一列，不按 `workId` / `round`；先写 `receipt=required`，刷桶器交第一条，巡检只补已有 `receipt_id` 的行。不进 0.6.0。
- **H4b 落地（D172，PR #230）**：`src/runtime/delivery-batch-flush.ts` 起刷桶器（`Platform.start()` 30 秒首扫，其后按最近 `flushAt` 与 60 秒里的小者排下一拍）；`delivery-ledger.ts` 只加了 `receiptForMerge` / `batchFlushCandidates` / `claimFirstDelivery`（多行 CAS，**不碰** `receipt_attempts`）/ `waiveReceipts` / `exhaustReceiptsByRequestId` / `flushRowsByReceiptId`，已有函数体一个没改；`work-delivery.ts` 把「父会话 input」与其余副作用拆开（`hold` 只做 DM 卡 / `progress` / 蒸馏 / journal）；`platform.ts` 的 `record` / `resubmit` / `exhaust` 按 id 分支（`sched-*` 走原函数，工单 / 分身**禁止**落到 `resubmitRoutineReceipt`）。断言在 `test/delivery-batch-flush.test.ts`（A–K），`test/routine-delivery.test.ts` 与 `test/delivery-ledger.test.ts` 第 5 条一字未改。e2e 用例用 `platform.flushReceiptBatches({now})` 把窗口拨过去，不真等 60 秒。

## 3. C1-i 拆 `platform.ts`

### 3.1 范围与不做

【事实】00：「拆 `platform.ts`（纯搬移）」，依赖 C1-g，验收「方法清单 diff 为空」。账本规格 §5：三刀，路由继续只认 `Platform`。`src/plugins/platform.ts` 267 行，不是拆分对象。

【建议】只搬方法体，原处留一行转发。公开方法的名字、参数、返回值不变。不做：不改句子、不改 SQL、不改任务相位、不顺手做 M-g（记忆）或 S-h（scheduler）或 P-b（`reindexThreads`）。`previewStopAll` / `stopAllWork` 留在 Platform（账本规格 §5：搬进任一侧都会成环）。

### 3.2 现状

【事实】`src/runtime/platform.ts` 3252 行，类从 `:286` 起，方法 133 个（按行首两格缩进的方法声明数）。规格写 2672，是 `ad336f2` 的数。

按本基线的方法边界加总（下一方法的起始行 − 1，含签名）：

| 归宿 | 方法体行数 | 包含 |
|---|---|---|
| 上传 | 319 | `sendFile` :2395 到 `auditSendFile` :2668，加 `currentRoundUsage` :2697（唯一调用方在 `sendFile` :2415） |
| 会话 | 约 866 | `whoIs` :897 到 `isBotDm` :1259，加 `abortThread` :1426 到 `indexEntry` :1892，加 `conversationBusy` :1956 |
| 协作 | 约 475 | `markTaskDriver` :1914 到 `answerWorkDecision` :2299（去掉 `conversationBusy` 的 27 行），加 `reconcileBoardTasks` :3213、`reconcileSubagentRuns` :3218、`staleRunningWork` :3226、`tasks` :3230。另有 `ReportToUser*` 类型约 `:178-285`（108 行），随 `reportToUser` 走，但 `platform.ts` 要再 export 出去 |
| 留下 | 其余 | 构造、`start` / `stop`、`buildServices`、环境、审批、压缩、记忆、技能、定时转发、`applyRetention`、`ensureHome`、全部停止 |

全部停止留下的私有帮手：`queuedUserMessageCount`（`:1413`，唯一调用在 `previewStopAll` :1277）、`writeSystemNote`（`:1419`，唯一调用在 `stopAllWork` :1392）。

启动迁移留下：`migrateLegacyConfig`、`migrateLegacyTeamsDir`、`reindexThreads`（`:1896-1913`）。phase2 规格把 `reindexThreads` 划给 P-b。搬进会话服务会让 `start()` 的一次性升级变成会话服务的副作用。

`services.ts:3` 从 `platform.ts` 类型导入 `ReportToUserResult`。搬走之后 `platform.ts` 再 export 这个类型，`services.ts` 的 import 路径不动。

路由侧：`src/routes/*.ts` 全部是 `import type { Platform }`，外加 `threads.ts:9` 的值导入 `HISTORY_PAGE_DEFAULT` / `HISTORY_PAGE_MAX`。没有路由 import 一个具体方法的模块。

### 3.3 搬走的方法清单

【建议】就这些名字。多一个少一个都在 PR 里点名。公开的留在 `Platform` 上当一行转发；`private` 的随公开方法进新文件，不再出现在 `Platform` 上。

`src/runtime/uploads-service.ts`

`sendFile`、`deleteAttachment`、`entryOf`、`scanAttachmentReferences`、`uploadsUsage`、`startUploadsGc`、`runUploadsGcNow`、`auditSendFile`、`currentRoundUsage`

`src/runtime/conversation-service.ts`

`whoIs`、`initThread`、`ensureDmThread`、`createTaskWorkerConversation`、`listThreads`、`dmActivities`、`archiveThread`、`refreshMemory`、`resetThread`、`sendUserMessage`、`snapshotQueuedInputs`、`withdrawnQueuedItems`、`prepareUserInput`、`abortWithQueueRecovery`、`requeueWithdrawn`、`isBotDm`、`abortThread`、`noteInterruptedHandoffs`、`steerQueueItem`、`interruptQueueItem`、`editQueueItem`、`cancelQueueItem`、`transcript`、`transcriptWindow`、`transcriptForTask`、`historyPage`、`topics`、`liveState`、`unsubscribe`、`subscribe`、`liveFrom`、`toThreadEntry`、`indexEntry`、`conversationBusy`

`src/runtime/collab-service.ts`

`markTaskDriver`、`clearTaskDriver`、`dispatchDepth`、`assignTask`、`messageTask`、`continueTask`、`queuedHandoffs`、`markInterruptedHandoffs`、`refreshBeforeDispatch`、`cancelTask`、`cancelSubagent`、`settleTasksOfDeletedBot`、`updateTaskProgress`、`sendBotMessage`、`reportToUser`、`workStatusOf`、`decisionClosedReason`、`decisionOf`、`answerWorkDecision`、`reconcileBoardTasks`、`reconcileSubagentRuns`、`staleRunningWork`、`tasks`

依赖：`routes → Platform → 三个服务 → db / harness`。三个服务禁止 `import './platform.js'`。`conversation-service.ts` 禁止 `import './collab-service.js'`。协作要建会话时用 Platform 注入的函数，不回指类。`buildServices`（`platform.ts:741`）里的闭包继续指 Platform 的转发，插件文件不改。

行数上界【建议】，超过就在 PR 里点名多出来的函数，**不是**自动打回：

| 文件 | 上界 | 依据 |
|---|---|---|
| `uploads-service.ts` | ≤ 400 | 方法体 319，加上类型 |
| `conversation-service.ts` | ≤ 1100 | 方法体约 866 |
| `collab-service.ts` | ≤ 750 | 方法体约 475，加上 ReportToUser 类型约 108。规格的 ≤450 装不下 |
| `platform.ts` | ≤ 1800 | 3252 减去约 1600 行方法体，再加转发壳。规格的 ≤1100 要把记忆和定时一起搬走，那是 M-g / S-h |

### 3.4 怎么证明只是搬

【事实】phase2 规格 §3 已经写了抽法，C1-i 用同一条，不要另发明：

```bash
grep -E '^  (async )?[A-Za-z].*\(' src/runtime/platform.ts | grep -v '^  private '
```

两格缩进才是类方法。方法内部的函数缩进更深，不会被抽进来。不要用「从 class 到第一个 `}`」。

【建议】I0 把这行收成 `scripts/platform-method-diff.mjs`：拆前 `git show <base>:src/runtime/platform.ts`，拆后当前文件，两边的公开方法名排序后 `diff`。空 diff 才是过。实现 PR 加一个测试调用它，不改业务断言。

另外四条，都是命令，不靠眼看：

```bash
# 路由没有新依赖
git grep -n "uploads-service\|conversation-service\|collab-service" src/routes src/server.ts

# 三个服务不回指 Platform，会话不指协作
git grep -n "from './platform.js'" src/runtime/uploads-service.ts src/runtime/conversation-service.ts src/runtime/collab-service.ts
git grep -n "collab-service" src/runtime/conversation-service.ts

# 公开签名：名字之外，参数和返回类型用 git diff -U0 看 Platform 的方法签名行。只允许方法体换成一行转发
# 句子：git diff -w 里出现中文字符串的改动，就不是纯搬移
```

`git diff -w --stat` 不够。行数上界也不够。

### 3.5 失败与半态

没有表、没有任务版本、没有 `settings.yaml`。搬错的表现是编译失败，或者某个路由 500（转发漏了 `this` / 漏注入）。回滚 = revert 该刀。三刀各自 revert，不要一次 revert 混进 G4/H4 的 `start()` 改动。

半态只发生在「转发已经指向新文件，方法体搬了一半」。每刀一个 PR，PR 内可以多个 commit，但不合入一个类型检查是红的中间 commit。`Platform` 的公开方法在每一刀之后仍然齐全（只是变瘦），所以先合上传不会让派单编译失败。

### 3.6 验收

账本规格 §6 的 C1-i 五条照做。第 1 条用 §3.4 的脚本，不是眼看。全量 `npm test` 绿，已有断言不改，只允许改 import 路径。

【建议】QA 不拆方法名。抽三条现有路径点一次即可：派一个工单并看到回执、上传一个文件再删、DM 里停止当前回合。这三条覆盖协作、上传、会话。脚本没绿不要送给 QA。

### 3.7 工单

| 工单 | 文件 | 合并 |
|---|---|---|
| I0 `platform-method-diff` | 新建 `scripts/platform-method-diff.mjs` 和调用它的测试。不改 `platform.ts` | 能独立合并，先合最好 |
| I1 `uploads-service` | 新文件 + `platform.ts` 里 §3.3 上传那九个方法改成转发 | 能独立合并 |
| I2 `conversation-service` | 同上，会话那一组 | 与 I1 都改 `platform.ts`，**不能同时合**。开工不需要等 I1。合的时候 rebase 到 I1 之上 |
| I3 `collab-service` | 同上，协作那一组 | rebase 到 I2 之上再合 |

顺序固定为上传 → 会话 → 协作（账本规格 §5）。倒过来也能搬，但后一刀的「留下哪些」是按这个顺序算的，倒序会在评审时对不上清单。

三刀都不要改 `start()` 里 G4/H4 的那几行（任务注册、巡检那一行）。方法体本身 G/H 不改（`reportToUser`、`sendFile`、`sendUserMessage` 都不在 G/H 的文件清单里）。rebase 冲突预期只在 `start()` / `buildServices` 的闭包，不是在搬走的方法正文里。

## 4. 依赖、发布、谁拖 0.4.0

【事实】写这段时的基线 `getTask` 读 `tasks`（当时 `db.ts:178`），C1-f2 D 未合入。`fe51ba9` 上 D 已合：`getTask` 读 `work_items`（`db.ts:892`）。不要再用「D 未合」挡 G4b。版本边界以 [c1g-g4b-plan.md](c1g-g4b-plan.md) §3.3 / D163 为准。

【建议】发布 tag 的顺序，不是开工的顺序：

1. C1-f2 D 进 master（读写在 `work_items` 上）。
2. G1、G2、G3、H1、H2、H3、I0 可以已经在 master 上，它们没有行为。
3. 发布 tag 里 G4 / G4b / H4 的口径：
   - **G4 零行为**，可单独进 master，也可单独进中间 tag。不接管终态。
   - **G4b 与 H4 要么都在同一个 tag，要么都不在。** 只有 G4b：取消 note 没有 `requestId`，重放叠两条。只有 H4：没有新 `createTask` 可接。
   - **0.4.0 若要宣称账本终态写口已接管**，tag 里必须同时有 G4、G4b、H4。只有 G4、没有 G4b 时：四个 `createTask` 仍走旧定义，`work_items` 的终态写口对工单、分身、定时都还没生效。发版说明照这句写，不要写成已全量接管。
   - **D163：0.4.0 不宣称接管，G4b-wire 与 H4 放进 0.5.0。** 上一条仍是门；本版选择不跨过这道门。
4. I1 → I2 → I3 在这个 tag 之后 rebase 再合。拆文件不进 0.4.0 也不挡 G/H 的行为。要放进同一个版本也可以，但**不要插在 G4 的注册表追加和 H4 的巡检那一行之间（两者都改 `start()`）**——G3 不改 `start()`，不是这层边界；G4 零行为也不等于可以往 `start()` 中间插刀。

00 写「C1-g 必须带 `migrate()`」。【建议】收窄：没有旧的 `app.work` 可迁，v1 不写 `migrate()`；四个旧定义版本不动。演练仍做，验的是旧定义不被误迁、新 `createTask` 才走 `app.work`（升级 → 重启 → 再升级，测试数据目录，不碰生产，不碰 `pi-bot-rehearse-data/`）。

**0.4.0 不等 G4b-wire（D163）。** G4 只把没人 `createTask` 的定义追加进注册表，不产生在途 `app.work`，可以进 0.4.0。工单 / 分身相位（G3b-phases）和 `settleRoutine` 抽函数（G4b-settle）也不换 `createTask`，同样可以进 0.4.0。真正改行为的是 G4b-wire：它进 **0.5.0**，与 H4 同一个 tag，不进 0.4.0。写错时在途 `app.work` 不能靠从注册表拿掉定义回滚；定时的 `next_run_at` / `run_count` 要先在副本上跑过。0.4.0 的发版说明不宣称终态写口已接管工单 / 分身 / 定时。C1-h 的合并窗测试全部能离线判定。C1-i 可以晚于 0.4.0。

没有必须另拍的产品选择。D162 把上面的收窄锁上。要推翻的只有两处，推翻就改 D162，不要在实现 PR 里静默换：

- `await` 不用切片、改回把 `setTimer` 赛跑搬进 `app.work`。
- 顺手把工单的满窗重启改成按 `startedAt` 减（那是 C1-b）。
