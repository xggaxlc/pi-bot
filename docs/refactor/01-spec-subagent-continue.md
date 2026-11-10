# C1-e 实施规格 · 分身续用与插话

> 基线：分支从 `origin/master` @ `64a2143` 切出。指定的 `25998c4` 是它的第一父提交；中间只合并了 #108（提示词），`subagent.ts`、`assignment.ts`、`subagent_runs` 未改。
> 只覆盖这一次实现：`spawn_subagent` 的 `continueId`、`app.subagent_run` v2、`subagent_runs` 两列、`test/subagent-continue.test.ts`。
> 不做：新工具、常驻分身、`message_subagent`、工单续用、T-d 提示词搬家、前端 W-i、全部停止（C1-c 的代码本基线还没有）。不新编号。
> 设计原文：[01 §3.4 与 C1-e 行](01-bot-session-collab.md)、[00 的 C1-e 行](00-overview.md)、[D133](../archive/decisions-history.md)。D131 的传话语义不动。

## 0. 结论

`spawn_subagent` 加可选 `continueId`（分身 runId，`sa…`）。**不加新工具。** 两种动作，由尖端那一行的状态决定，调用方不选：

| 语义 | 尖端状态 | 提交到原分身会话 | 落库 |
|---|---|---|---|
| continue，开新一轮 | `completed` / `failed` / `timeout` / `cancelled` | `type:'input'`，`whenBusy:'followUp'` | 新行：`continue_of` = 尖端 id，`round` = 尖端 + 1；新的 `app.subagent_run` |
| steer，插话 | `queued` / `running` | `type:'input'`，`whenBusy:'steer'`；`ConversationBusy` 时改发 `followUp`，文案说明已排队 | 不新行、不建任务、不增加 `round` |

不用 `type:'continue'`。那条提交不带用户消息，新 spec 进不去；会话停在回答上时会 `unanswered` / `nothing_to_answer`。D133 说的「原会话开新一轮」就是表里第一行。

插话不撤回上一条（不搬 `message_task` 的 `foldChange`）。两条都按提交顺序留在会话里。

回滚见 §4。`bot.db` 只加列，回滚不 `DROP`。harness 任务版本是风险点：在途 v2 没结束就退回 v1，任务会被启动对账判成 `orphaned(task_too_old)`、分身行转 `failed`，**结果静默丢失、父会话收不到通知**（2026-11-11 真进程实测，见 §4.1）。

## 1. 工具与校验

`src/plugins/bot-comm.ts` 的 `spawn_subagent`。参数加 `continueId: opt(str())`。description 保留原文，末尾追加：

> continueId, when set, must be a runId this conversation already opened. A finished run starts another round in the same session and returns a new runId. A run that has not finished is steered instead (no new runId); if it is busy the platform queues the text and the reply says so. Stop after either call, the same way as a fresh spawn. Refused for a run opened elsewhere, a deleted session, or a work-order id — use message_task for a work order.

`title` / `done` 两种路径都按现有规则拼进正文（`done` 非空就附「完成标准」）。插话不写行，`title` 不落库。提示词文件不动。

校验顺序固定。先命中的一条返回，不建行：

1. `spec` 空白 → 现有文案。
2. 调用会话是 `sched:` 或 `sa…` → 现有文案。分身自己不能续用。
3. 没有 `continueId` → 现有开新分身路径。`continue_of = null`，`round = 1`。
4. `getSubagent(continueId)` 没有：
   - `getTask(id)` 命中，或 `task_conversation_id = id` 有行 → `没有分身 ${id}。这是工单，续用和插话请用 message_task，不要用 spawn_subagent。`
   - `subagentByConversation(id)` 命中 → `continueId 要填分身 runId（sa…），不是会话 id。这个会话对应 #${run.id}。`
   - 否则 → `没有分身 ${id}`
5. `row.botId !== 调用 Bot` → `分身 #${id} 不属于当前 Bot，不能续用。`
6. `row.parentConversationId !== 调用会话` → `只有开出分身 #${id} 的那个会话能续用或插话。` 同 Bot 的另一个会话也拒绝。`cancel_subagent` 仍只认 Bot，本 PR 不收紧。
7. `parentWorkOrderIsTerminal(调用会话)` 为真 → `这个工单已经结束，不能再续用或插话分身。` 把 `subagent.ts` 里这个函数抽到 `src/runtime/parent-terminal.ts`，判定一字不改（历史行把执行会话记在 DM 上的，不算已终态工单；DM 父会话放行）。
8. 存在 `continue_of = id` 的行 → `分身 #${id} 不是最新一轮（最新是 #${tip}）。请改用 #${tip}。` `tip` 取这些行里 `created_at` 最大的。不自动改插到尖端。一条 `SELECT`，不加索引。
9. 尖端是 `queued` / `running` 且 `subagentConversationId` 为空 → `分身 #${id} 的会话还没建好，稍后再试。`
10. `subagentConversationId` 为空，或 `conversation()` 取不到 → `分身 #${id} 的会话已经不在了，不能续用。` 终态但从来没建出会话的行也走这条。**禁止**新建会话顶上。

通过之后：运行中走插话；终态走 §2 的新一轮，这时才查 `runtime.concurrency`（插话不占名额，满员文案沿用现有的）。校验失败在满员时仍返回校验错误。

插话成功：`ok: true`，`details.runId` 仍是被插的那个 id。`message`：`已插话到分身 #${id}（${used}）。${when}`。`used` 是实际提交的 `steer` 或 `followUp`。`when` 与 `message_task` 相同：steer → `它会在当前工具轮结束后看到。`；followUp → `它会在这一轮结束后被处理。` 发生过退回时再加一句 `分身正忙，已改为排队，不会插进当前工具轮。` 然后接与新开分身相同的收尾句（说一句已转到后台，停止，不再调用工具）。

`requestId` 用新的 `subagentSteerRequestId(runId, randomUUID())`，前缀 `subagent-steer:`，定义在 `work-ids.ts`。不要复用 `subagent:<runId>`（幂等键，第二次会拿回旧提交，D42）。不要把这个前缀加进 `isHandoffRequest`。

新一轮成功：`details.runId` 是新 id。`message`：`已在分身 #${prev} 的会话里开第 ${round} 轮 #${runId}（「${title}」）。` 后面接现有的「后台跑、回到这个会话、收尾」三句。

entry 与现有 spec 提交相同：`app.bot-message`，`direction:'request'`，`from` / `to` 都是本 Bot，`taskId` 是被插的 runId（新一轮则是新 runId）。

## 2. 状态机与落库

```
spawn(continueId)
        │
        ├─ 尖端 queued/running ─ submit steer/followUp ─（不建任务）
        │                                      │
        └─ 尖端终态 ─ 新行 + app.subagent_run v2
                      open：复用 subagentConversationId，不 createTaskWorkerConversation
                        │
                       run：submit type:input ，等待
                        ├─ 超时 → report(timeout)     不进 drain
                        ├─ sessionBusy → drain ─ 空闲 → report
                        └─ 空闲 → report
                                      │
                                   terminal
                         父会话一条 type:input 回报（与今天相同）
```

`SubagentInput` 增加可选 `reusedConversationId`。只有续用轮填写。`open` 看见它就复用：`conversation()` 没有则把该行写成 `failed`（`error` = `会话已经不在了`，`progress` = `启动失败`，写上 `completedAt`）再抛。先写 `failed` 再抛，abort 处理器看到 `failed` 不会改成 `cancelled`。第一轮 `open` 失败时行可能停在 `running`，那个形态不改。

续用轮的 harness 任务仍挂在**父会话**上，`ownership.kind = 'conversation'`，`background: true`，与第一轮并列。子会话的 owner 仍是第一轮那个已终态任务。没有改 owner 的 API，不要新建会话来绕过。`cancelSubagent` 里现有的 `conversation.abort` 不能删：只 `abortTask` 停不住续用轮的会话（新任务并不拥有它）。在那次 `abort` 上加一行注释说明这一点。

`run` 在 spec 提交 settle 之后、写 `report` checkpoint 之前，调用与 `assignment.ts` 相同含义的忙检查。忙则 `sleepUntil(now + 2000, { phase:'drain', subagentConversationId, startedAt })`。`DRAIN_POLL_MS = 2000` 抄在 `subagent.ts`，不要从 `assignment.ts` import，本 PR 也不要抽 `wait.ts`。`sessionBusy` 同样抄：读 `services.conversationBusy`，没有或抛错当作不忙。

超时从**本轮** `open` 写下的 `startedAt` 起算，时长是调用时读到的 `runtime.taskTimeoutMin`，不继承上一轮剩余时间。插话不重置时钟，也不保证赶在超时前执行。

`subagent_runs` 加列，放在 `migrateCollaborationV2` 的 `CREATE TABLE` 里，并用 `PRAGMA table_info(subagent_runs)` 补旧库（与 `task_conversation_id` 的写法相同，启动两次是空操作）：

```sql
ALTER TABLE subagent_runs ADD COLUMN continue_of TEXT;
ALTER TABLE subagent_runs ADD COLUMN round INTEGER NOT NULL DEFAULT 1;
```

旧行：`continue_of` 为 NULL，`round` 为 1。不加索引（按会话找最新一行已有 `idx_subagent_runs_subagent_conversation`）。

`SubagentRun` 增加 `continueOf: string | null` 与 `round: number`。`toSubagent`：`continue_of` 空则 `null`；`round` 缺失或 NULL 则 1。`upsertSubagent` 的 `INSERT` 带上这两列；`ON CONFLICT DO UPDATE` **不改**它们。所有状态更新从 `getSubagent` 的整行展开，禁止手写缺列对象。

线程文档上的 `taskId` 仍是第一轮 runId。`whoIs` 的分身兜底按 `created_at` 取最新一行，续用后会指到新行。两处本 PR 不统一。取消和续用都按传入的 runId 查表。

回报仍走现有 `report`：`sessionAnswer`（会话里最后一条助手文本，所以插话的回答能进回报）、`requestId = subagent-report:<本轮 runId>`、`type:'input'`、`whenBusy:'followUp'`、`notice:'subagent-done'`。父工单已终态则丢掉这条 follow-up，逻辑不动。header 仍是 `[分身 #<runId> 完成]`，不改格式。

`busy` 检查为假、commit `report` 之前插进来的那一条，赶不上本轮回报。与工单 drain 同一窗口（D131.5），不加锁。

## 3. drain

现在没有这个相位。`run` 一等到 spec 提交结束就 `report`。运行中的插话若走了 `followUp`，会排在 spec 之后才执行，而回报已经把 spec 那一轮的文本送走了。所以插话必须先排空。

进入：本轮 spec 提交已 settle、不是超时、`conversationBusy` 为真（`live.run` 或收件箱里还有非 `write` 项，与 `platform.ts` 的实现一致）。

退出：会话不忙 → 读 `sessionAnswer` → `report`；自 `startedAt` 起超过 `timeoutMin` → abort 子会话 → `report(timeout)`；仍忙 → 再睡 2 秒，checkpoint 不变。

`drain` 中的任务是 `sleeping`，算在途（D131.10），会挡住 `runUpgrade()`。这是预期。

## 4. v2 迁移与回滚演练

`createSubagentTask` 的 `version` 改为 2，**必须**带 `migrate`。漏了的话，在途 v1 在下次 reservation 变成 `task_too_old`，分身停在 running，并发名额不释放。

签名是 pi-durable 的纯函数：`(input, checkpoint, fromVersion) => { input, checkpoint }`。不读库、不看时钟。抛错 = 该任务迁移失败，不会用空 checkpoint 继续跑。

v1 input 只保留 `runId` / `title` / `spec` / `botId` / `parentConversationId` / `timeoutMin`。缺任一，或 `timeoutMin` 不是有限数，抛错。多余键丢掉，不抛。不补 `reusedConversationId`。

| fromVersion | checkpoint.phase | 产出 |
|---|---|---|
| 不是 1 | 任意 | 抛错 |
| 1 | `open` | `{ phase:'open' }` |
| 1 | `run` | `{ phase:'run', subagentConversationId, startedAt }`。两者缺一或类型不对就抛。**留在 run，不改写成 drain** |
| 1 | `report` | `{ phase:'report', subagentConversationId, answer, status }`。`answer` 不是字符串则用 `''`。`status` 不是 `TaskStatus` 就抛 |
| 1 | 其它，包括 `drain` | 抛错 |

没有别的规则。v1 的 `run` 恢复后会做 §2 的忙检查；当时没有插话，检查为假，直接 `report`，行为与 v1 相同。

演练用临时数据目录。不要碰生产，不要跑 `pi-bot upgrade` / `runUpgrade()`（停在 drain 时 P-h 会拒绝，演练不到 migrate）。

1. v1 进程开一个分身，卡在 `run`（提交未 settle）时杀进程。确认 `runtime.db` 里该任务 `version = 1`、`phase = run`。
2. 换上 v2 代码，同一目录再起。任务不得 blocked。从 `run` 接着跑。父会话恰好一条 `subagent-report:<原 runId>`。
3. 不改代码再起一次。库存 version 已是 2，`migrate` 不会被调用。同一 `requestId` 没有第二条回报。
4. 单测直接喂 `migrate`：`open` / `run` / `report` 三条，加上缺 `startedAt`、`fromVersion = 2` 两条。后两条必须抛。
5. 回滚：v2 任务停在 `drain` 时换成无 v2 的代码再起。**不是「blocked」** —— 实测旧代码不认识 v2 的 `run`/`drain`，启动对账（`reconcileSubagentRuns`）把分身判成 `failed`、任务 `orphaned(task_too_old)`，父会话**收不到任何通知**。所以回滚前必须先等在途 `app.subagent_run`（含 `sleeping`）结束；**可执行闸门**是 `runtime.db` 里 `SELECT id,kind,status FROM tasks WHERE status <> 'terminal'` 为空（等价于复用 `checkInFlightWork()`，但回滚路径目前没有这道闸，见 G-30）。

### 4.1 真进程演练结果（2026-11-11，QA；v1=`f7b1e04` / v2=`4f03c7c`，同一数据目录，`kill -9` 真崩）

**升级方向安全。** ① v1 卡在 `run` → `kill -9` → v2 起：迁移在 300ms 内完成（`added subagent_runs.continue_of` / `round`）、`/health` 200、任务 `version 1→2` 并跑完、父会话**恰好一条** `subagent-done`；② 再起一次 v2：行 `updated_at` 未变、version 仍 2、`migrate` 未再调、无第二条回报；③ 崩溃在 `report`：同 `requestId` 去重，不重复投递。

**回滚方向要分级看（结论：必须等在途任务结束，G-30 要求给回滚也加闸）：**

| 场景 | 实测 |
|---|---|
| 无在途任务 | v1 能起、能读 v2 的 terminal 记录、忽略新列，**不坏** |
| 在途 `run` | 行 `failed`（启动对账）、任务 `orphaned(task_too_old)`、**父会话 notices 仍 1、无新通知** → 静默丢失 |
| 在途 `drain`/`sleeping` | 同上，`failed` + `orphaned` |
| 回滚恰落在 drain 睡眠窗口（≤2s） | **行永久 `running`、任务永久 `sleeping`、零日志**，白占 `runtime.concurrency` 名额（G-31） |

**升级说明要写一句**：v2 首启会把 v1 的 `run` 迁移成 v2 的 `run`，那次**在飞的模型请求会重放一次**（同 requestId，spec 不会重复注入，但模型侧多一次请求与计费）（G-33）。

`bot.db` 的两列留着。旧代码的 `INSERT` 不写这两列，`DEFAULT` 接得住；旧 `toSubagent` 不读它们。不要在回滚脚本里 `DROP COLUMN`。

## 5. 父会话 abort（先写测试，不押产品）

review 的结论：父会话 abort 只有在链已加载时才穿过终态节点。本设计不把新一轮挂在已终态的第一轮任务下面，而是挂在父会话上的又一个 `background` 任务。即便如此，`abort(ctx, { background: true })` 打不打得到它，仍以测试观测为准，**不作为实现依据**。

产品保证只有一条：按 `subagent_runs` 显式 `cancelSubagent`（D133 第 4 条）。不调用整树 `abort({ background: true })`。停这一轮仍是不带 `background` 的 abort（D131.4），不得误伤新一轮。

`test/subagent-continue.test.ts` 的第一条就是这个观测，先于其它用例写好。断言 `reached` 是布尔，**不断言真假**，把 `parent background abort reached=${reached}` 写进断言信息。然后若该行还不是 `cancelled`，再 `cancelSubagent`。最终 `status === 'cancelled'` 且子会话不再跑。不要为了让 `reached` 变成 true 去改取消路径。本基线没有 `stopAllWork`；C1-c 落地后也只是多调一次现有的 `cancelSubagent`，列举条件不用改（新一轮就是父会话上又一行非终态的 `subagent_runs`）。

## 6. 测试

新文件 `test/subagent-continue.test.ts`。夹具照 `test/collaboration-v2.test.ts`（`PI_BOT_NO_SERVE=1`，`provider: 'nope'`，真 harness）。插话先后不要 `sleep`：卡住分身那次 generation，在 spec 提交未 settle 时调用 `continueId`，再放行。生产代码不加测试钩子。`conversationBusy` 必须是平台上的实现；测具拿掉它，先后这条会假绿。

| # | 场景 | 期望 |
|---|---|---|
| 1 | 第一轮完成后父会话 `abort(ctx)`（不带 background）；另起一条用 `{ background: true }` | 不带 background：第二轮仍 `running`。带 background：只记录 `reached`。两条最后都经 `cancelSubagent` 变成 `cancelled`，子会话不再跑 |
| 2 | 跑完再 `spawn(continueId)` | 同一 `subagentConversationId`；新 runId；`continue_of` 是第一轮；`round = 2`；子会话有第二条 `type:input`；父会话两条回报的 `requestId` 不同。不新建会话 |
| 3 | 运行中 `spawn(continueId)` | 没有新行。`ok: true`，`details.runId` 是原 id，message 含「已插话」。子会话出现插话 entry |
| 4 | spec 未 settle 时插话（走 followUp），再放行 | 父会话只收到一条回报，正文是插话之后的助手文本，提交时间晚于插话那次 submission settle |
| 5 | 从工单会话开分身，工单先落到终态，再从该会话续用 | `ok: false`，文案含「工单已经结束」。没有新行，子会话没有新 input |
| 6 | 把 `subagentConversationId` 指到一个 `conversation()` 取不到的 id，再续用 | `ok: false`，文案含「会话已经不在了」。没有新行，没有新会话 |
| 7 | 连续续用三次（含一次 `cancelled`、一次 `failed`） | `round` 为 1、2、3、4；每一行的 `continue_of` 是紧邻的上一行，不是第一轮。取消不删会话，取消之后的续用仍用同一会话 |
| 8 | 同 Bot 的另一个会话拿第一轮 id 来续用；别的 Bot 来续用；`continueId` 传工单 id | 三条都 `ok: false`，分别命中 §1 的第 6、5、4 条文案。看板行与分身行的 status 不变 |
| 9 | 第二轮还在跑时用第一轮 id 调用；并发已满时插话；并发已满时开新一轮 | 第一轮 id：文案含「不是最新一轮」，不插话。插话：成功且 `countRunningSubagents` 不增加。新一轮：返回现有满员文案，不插入 |
| 10 | 续用轮 `cancelSubagent` | 该行 `cancelled`，历史行保持原终态。子会话上在跑的 submission 被 abort。只 `abortTask`、不去 `conversation.abort` 的替身停不掉会话（用来锁住注释里那条） |
| 11 | v1 任务在 `run` 被杀掉，v2 再起，再重启一次 | 一条回报，`requestId` 不重复。`migrate` 单测覆盖 §4 的五条夹具 |
| 12 | 续用成功后读子会话线程 | `taskId` 仍是第一轮 runId |

列默认值另加到 `test/db-migration.test.ts` 一条：旧库打开后 `round = 1`、`continue_of` 为 NULL，再打开一次不报错。行为不要写进那个文件。

## 7. 与已落地实现对账

| 已有 | 本 PR |
|---|---|
| `spawnSubagent`（`work.ts`，无 `continueId`） | 加分支。无 `continueId` 时的拒绝文案、并发、runId 形状、`background: true` 不动 |
| `cancelSubagent` | 复用。同一 Bot 即可取消，不改成「必须父会话」。保留会话 `abort` |
| `app.subagent_run` v1：`open` → `run` → `report` | 升 v2，加 `drain`，`open` 认识 `reusedConversationId`，加 `migrate` |
| `report` 的父会话 `type:'input'`、`subagent-report:<runId>`、`notice:'subagent-done'`、终态工单丢弃 follow-up | 不改。这是 D131 的传话，不是续用 |
| `subagent_runs` 列与 `upsertSubagent` | 加 `continue_of` / `round`。不改状态枚举，不加索引 |
| `createTaskWorkerConversation` | 只有第一轮调用。续用轮禁止调用，包括 `fresh: true` |
| `message_task` 的 steer / `ConversationBusy` 退回 | 只抄这两步。不抄 `foldChange`、不抄 `interrupt`、不调 `ensureAgentChange` |
| `whoIs` / `subagentByConversation` | 不改 SQL |
| C1-c `stopAllWork` | 本基线没有。落地后不用改列举 |
| `continue_in_background`、`message_worker` | 不恢复 |

新建：`parent-terminal.ts`（原函数搬家）、`subagentSteerRequestId`、`test/subagent-continue.test.ts`。

## 8. 待拍板

无。
