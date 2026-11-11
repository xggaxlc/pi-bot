# 撞轮次上限 · 实施规格

> 基线 `origin/master` @ `f8147a1`。只覆盖这一次：工单撞上 `maxTurns` 时要能被看见，并且能从同一工单会话接着跑。
> 不做：改默认上限、新任务状态、新工具、分身、C1-e 的 `subagent_runs`、改 [C1-e 规格](01-spec-subagent-continue.md)。不新编号。
> 今天的事故只说明现象：工单会话里 `pi.generation` 正好 200 条，压缩正常，看板却是「运行未产出结果」。判定不依赖这次查库。

## 0. 结论

**有现成字段，不要数 generation。** pi-durable 1.5.0 的 `RunFailureReason` 含 `"turn_limit"`（`dist/harness/live.d.ts`）。跑满的那一轮把 spec 提交结算为 `unanswered`，`reason` 就是这个字符串，`detail` 为 `"1 turn"` 或 `"N turns"`；同一提交写 `pi.live.runFailure`。工单 `run` 已经读到 `settled.reason`，然后丢掉；`markSettled` 没收到 `error` 就写成「运行未产出结果」。

**推荐：** 状态仍是 `failed`，加列 `failure_reason`。文案分三路。一键「继续」提交 harness 的 `type:'continue'`（新 run 的 `turns` 从 0 起），不新开工作项，不重派。`message_task` 只在这一列上放行，走同一个函数。默认 200 不动。本篇先于 C1-e，不并进同一个 PR。

## 1. 判定

只认这一次 spec 提交：`settled.status !== 'done' && settled.reason === 'turn_limit'`。分子是 `detail` 里的轮数，分母是当时的 `agent.maxTurns`（实现是 `turns >= maxTurns`，分子可以大于分母）。`detail` 解析失败就只写分母。

`pi.live.runFailure` 在下一轮 `startRun` 时删除（`keepFailure` 除外），不能当按钮的依据。`LiveStateView.failure` 能拼出 `turn_limit: N turns`，前端没读。按钮只读看板列。

**不用**「`pi.generation` 条数 == maxTurns」。条数不是 `pi.live.run.turns`（一轮工具才 +1）。相等会把别的停法误标成可继续；少一条又会漏掉真上限。误开「继续」比漏看更贵。

`drain` 现在靠「有没有助手文本」决定完成或失败，会把带了半句文本的 `turn_limit` 洗成完成。checkpoint 带上 `failureReason` 和两个数字，drain 不得覆盖。`app.assignment` 保持 version 2，不写 `migrate`：旧 checkpoint 没有这字段就当未知失败。

分身不在本篇。它的兜底是「分身没有产出文本」。

## 2. 文案

三句由 `markSettled` 写，调用方把原因传进来。前端不拼、不从正文猜。

| 结算 | `error`（徽标悬停） | `progress` |
|---|---|---|
| `turn_limit` | `已达工具轮次上限（2/2）。上下文还在，可以继续，不要重派。` | `已达轮次上限（2/2）` |
| `timeout` | `任务执行超时` | `执行超时` |
| 其它 `failed` | `运行未产出结果` | `执行中断或失败` |

超时两句是 `work.ts` 现在的兜底，一个字不改。这不是 [D136](../archive/decisions-history.md)。D136 只属于 `bash` / `remote_bash`：`超时 600s，已终止进程组（命令及其子进程一起被杀）。需要更长时间请显式传 timeout 参数。` 工单墙钟不要套这句，也不要另写第三种超时。

回执标题只改轮次这一支。完成仍是 `[任务 #<id> 完成]`，墙钟仍是 `[任务 #<id> 超时]`。轮次用 `[任务 #<id> 未完成：已达轮次上限] <title>`。有助手文本就保留，空一行再接 `error`；没有文本则第一行是 `（这一轮没有写成文本，停在工具结果上）`。

`failure_reason` 只在轮次这一支为 `turn_limit`，另外两支为空串。

## 3. 继续

**用 `type:'continue'`，不用 `type:'input'`，也不用 `spawn_subagent` 的 `continueId`。**

C1-e 不用 `type:'continue'`，是因为续用要送进新 spec，会话停在回答上会 `nothing_to_answer`。轮次上限相反：工具已经跑完，上下文停在工具结果上，类型定义写明 continue 从这些结果接着答。补一条用户消息，模型就会当新任务重读文件。那条假设对本路径不成立；C1-e 文件不改，以这篇为准。

[D133](../archive/decisions-history.md) 的「工单用 `message_task`」保留工具名。终态今天一律拒绝。放行只限 `failed` 且 `failure_reason==='turn_limit'`：忽略 mode 和正文，调用 `continueTask`。回复写明正文没有进会话；追加要求等回到 `running` 再发（现有 steer / followUp）。不要在终态上把正文提交成 `input`。

按钮不走 `POST /api/tasks/:id/message`（`text` 必填）。走 `POST /api/tasks/:id/continue`，body 可空，同一个 `continueTask`。

1. 同步 UPDATE：`running`、`resume_round+1`、`completed_at=NULL`、`progress='继续中（第 N 轮）'`、`runtime_task_id=NULL`。条件是 `failed` 且 `turn_limit`。0 行：已是 `running` 则 `{ ok:true, already:true }`，文案 `已经在继续这一轮。`；否则 `任务 #<id> 不是轮次上限停住的，不能这样继续。`
2. `submit({ type:'continue', requestId:'task-continue:<id>:<round>' })`。键只在 `work-ids.ts` 拼。同键第二次拿回第一次（D42）。不要加进 `isHandoffRequest`。
3. 成功后建 `app.assignment_resume` v1（`run` → `drain` → `report`），挂在委派方会话，`background: true`。不新建会话。墙钟从这一刻重新算 `runtime.taskTimeoutMin`。`runtime_task_id` 改成这个任务。
4. `ConversationBusy` 或会话不在：先按 requestId 查。有提交就当第 3 步成功；没有就把行改回 `failed`（reason 留着，round 不减）。再点会再 +1，用新键。

round ≥ 1 的回执不能再用 `report:<id>` / `report-copy:<id>`，否则被去重，委派方看不到第二份。用 `report:<id>:<round>` 与 `report-copy:<id>:<round>`。第一轮的键不动。

取消这一轮：`abortTask` 不够。会话 owner 仍是已终态的 `app.assignment`，还要 `conversation.abort`（不带 `background`），与 C1-e 对续用轮的要求相同。不要整树 `abort({ background:true })`。

对账：`running`、harness 任务已 `terminal`、且 `failure_reason='turn_limit'` 的行，改回 `failed`，reason 保留，error 用第 2 节的轮次句，不 abort 工单会话。`staleAssignment` 不要把 `app.assignment_resume` 当成旧版 assignment。

按钮在 [W-h0](07-web.md) 的 `WorkCard` 上。委派方、执行方两张都放，折叠态就在「打开详情」旁边，文案 `继续`。只在 `failed && failure_reason==='turn_limit'` 时渲染。超时、其它失败、完成、取消、进行中、分身卡都不渲染。不叫「重试」（[D140](../archive/decisions-history.md)），也不叫「继续交代」（W-i 的分身输入框）。DM 不另做横幅。连点靠上面的 UPDATE，不靠前端。

`nothing_to_answer` 按未知失败结算，清空 `failure_reason`，不要自动再 continue。

## 4. 状态与账本

不加状态。`failed` 已经表示这轮没交付；可继续是原因列的事。新状态会碰到终态表、取消、对账、徽标和将来 `work_items` 的 status 枚举（现七值，多一个 `skipped`，见 G-47）。

```sql
ALTER TABLE tasks ADD COLUMN failure_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN resume_round INTEGER NOT NULL DEFAULT 0;
```

用 `PRAGMA table_info` 补旧库，写法与 `task_conversation_id` 相同。空串 = 不能这样继续。`BoardTask` 增加 `failureReason`、`resumeRound`。

Phase 2 **不要**给 `work_items` 加 `turn_exhausted`。`failure_reason` 进已有的 meta JSON（`failureReason`）。续跑不新开行，同一 id 从 `failed` 回到 `running`。这和 C1-e「新插一行、`continue_of` 指向上一行」不是一条链；那两列仍只服务新行。不要为了对齐去改 C1-e。

## 5. 默认上限

**同意不改 200。** 它是死循环断路器，不是工作量预算（设置项原文就是这句）。某个执行 Bot 不够，调它自己的 `overrides.runtime.maxTurns`（已可覆盖，上限 2000）。抬高默认只会让死循环在断开前多烧几倍工具调用，「看不见、不能续」还在。

## 6. 测试

新文件 `test/turn-limit.test.ts`（真 harness，小 `maxTurns`）。按钮加在现有 `test/web-render-workcard.test.ts`。不改 `src/plugins/tool-timeout.ts`。

| # | 场景 | 期望 |
|---|---|---|
| 1 | 工单跑到上限 | `failed`，`failure_reason=turn_limit`，`error` / `progress` 与第 2 节逐字相同。回执标题含「已达轮次上限」。不是「运行未产出结果」 |
| 2 | 渲染该列；连点两次 continue | 折叠态有「继续」。只有一次 `type:'continue'`，requestId 相同，`resume_round=1`，第二次 `already:true` |
| 3 | 无 reason 的失败；超时 | 都没有「继续」。无 reason 的 `error` 仍是「运行未产出结果」 |
| 4 | 墙钟超时且不传 `error` | `error`=`任务执行超时`，`progress`=`执行超时`，标题仍是 `[任务 #<id> 超时]` |
| 5 | 上限 2，继续后第二次用文本结束 | 新 run 的 `turns` 从 0 起，最终 `completed`，`failure_reason` 空。第二份回执的 requestId 含 `:1`。再继续被拒绝 |
| 6 | drain 时已有半句助手文本，结算仍是 `turn_limit` | 不得变成 `completed` |
| 7 | 该终态上 `message_task` 带正文；其它 `failed` 再调 | 前者 `ok:true`，会话里没有这条 `input`。后者仍是「如需继续请新建任务」 |

## 7. 顺序

**本篇先于 C1-e。** C1-e 改分身表和 `spawn_subagent`，并写明不做工单续用，落地也不会改掉这句兜底。本篇改 `markSettled`、assignment 结算和 `WorkCard` 一个按钮。两边都碰卡片时，本篇只认 `failureReason`，不认分身的 `canContinue`。可以并行开发，不要互相等待，不要并 PR。

## 8. 回滚

revert 实现 PR。两列留在 `tasks` 里，旧代码不读，不要 `DROP COLUMN`。在途 `app.assignment_resume` 回滚后没有定义，对账会写成失败；回滚前等这些续跑结束，否则它们停在失败且旧前端没有按钮。不删工单会话，不改 `settings.yaml`。

## 9. 待拍板

1. 按钮写「继续」还是「继续交代」。**推荐「继续」**：这个动作不收集新指令；「继续交代」是 W-i 分身输入框的词。未推翻就按「继续」实现。
