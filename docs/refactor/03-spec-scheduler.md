# S-a / S-b 实施规格 · 定时结果直投与并发

> 基线 `origin/master` @ `cdefa10`。行号都是这份。只覆盖一次实现：结果直投（S-a）和并发 / 错过（S-b）。
> 不做：S-c 超时落盘、S-d `sleepUntil`、S-e 续用上下文、S-f `watch`、S-g 拆工具、S-h 拆文件、worker 会话保留（P-e）、全局定时任务页、`/api/routines`、第三档「只在失败时通知」。不改 `schedule_task` 的参数和描述（快照里有这份 schema）。不新编号。
> 设计原文：[03 §3.3 / §4](03-scheduler.md)、[00 的 S-a/S-b 行与 C3-1](00-overview.md)、[07 交互稿 §5](07-web-interaction-draft.md)。卡片用词以 [07-web-copy](07-web-copy.md) 为准。
> **字母**：本篇 S-a = 结果直投，S-b = 并发与错过。03 §4、00、07 把这两件事对调着叫（他们的 S-b 才是直投）。W-j「依赖 S-b」在那些文档里指直投；读本篇以行为名为准，交叉表在 §7。

## 0. 结论

沿用 kind `app.scheduled-report`，**不新增 kind**。看得见的那条改成 display-only `type: 'write'`（entry 只有 `kind` 和 `data`，没有 `model` / `head` / `edits`）。DM 正忙时这条也会马上落上（pi-durable `isDisplayOnly`），停止不会把它撤掉。

新建计划 `deliver='card'`：只写卡片，不叫醒。已经存在的计划保持 `deliver='wake'`（C3-1 的建议项）：先写同一张卡片，再按今天的句子发 `type: 'input'`。叫醒那条仍然用 `app.scheduled-report`，但 `data.wake: true`，`toThreadEntry` 返回 `undefined`。回滚后的旧代码不认识 `wake`，只会多画一张空卡片，不会把内部提示词画成用户气泡。

同一计划上一次还在跑：这一档写一行 `skipped`，不投卡片，把 `next_run_at` 推到下一档。全局同时最多 3 个在跑；满了就留在到期队列，下个切片再试，不写 `skipped`。停机错过仍用现有 15 分钟：以内补跑一次，以外不补跑并记一行 `skipped`。

回滚：revert 实现 PR。列留着，旧代码不读。没有 `settings.yaml` / `bot.yaml` 要改，不需要停机，也不进升级窗口。

## 1. 现状对账

用户觉得「像聊天而不像卡片」，不是因为没有卡片组件。`ChatMessageList.tsx:554` 已经按 `role === 'scheduled-report'` 画了一张卡，而且默认收起（`expandedReports[id] ?? false`），正文要点开才看得到。真正占住阅读的是后面那条 assistant。

`notifyOwningBot`（`scheduler.ts:810`）用 `type: 'input'` + `whenBusy: 'followUp'` + `requestId: sched-notify:<runId>`（:856-859）。`content` 是 :842 的 `promptForBot`，末句是「请基于上述结果向用户简要汇报」。这轮模型的回复才是用户读到的正文。卡片被收起，所以结果看起来像一条聊天。忙时这条 input 排在队列里；停止会撤掉还没执行的 input，但 `notified_at` 在 `submit` 之后立刻写上（:881），撤掉了也不会补投。

`toThreadEntry`（`live-view.ts:603`）先看 kind，不把这条画成用户气泡。kind 不用改。改 kind 要同时动这里和 `web/src/types`，旧 entry 还要留一条兼容分支。

| 现在 entry `data`（scheduler.ts:861） | 本篇 |
|---|---|
| `scheduleId` `runId` `title` `scheduleSummary` `status` `trigger` `workerConversationId` `text` `error` `at` | 可见卡片原样保留 |
| 无 `deliver` | `'card'` \| `'wake'`，这次实际怎么送的 |
| 无 `runAt` | 计划触发 = 被认领的 `next_run_at`；手动 = `startedAt` |
| 无 `wake` | 只有叫醒那条提交带 `wake: true`。可见卡片不带 |
| `text` | 仍是 :838 的 `bodyText`。成功用 `result`；失败用 `error`，有部分输出就接「部分输出：」。不要改这句 |

`scheduled_task_runs` 今天没有槽位、没有跳过原因（db.ts:296）。`listDueScheduledTasks`（db.ts:916）带 `running_run_id IS NULL`，所以上一次还在跑时到期查询根本看不见这一行，不写历史。`tick`（scheduler.ts:564）再挡一次，仍然不落行。全局没有上限。`reconcileScheduledTasks`（:778）：`cron` / `every` 过期超过 `RESTART_CATCHUP_GRACE_MS`（15 分钟，:40）就把 `next_run_at` 拨到未来，不补跑、不记行；`at` 不进这个分支，回来仍会跑一次。

## 2. S-a 卡片

投递仍走 `shouldDeliverRunResult`（scheduler.ts:137，D122）。成功且正文空或整段是 `[SILENT]`：不写 entry，`notified_at` 保持 null。失败、超时、取消一律写卡片。`deliver` 不改变这条。

顺序固定：

1. `type: 'write'`，`requestId: sched-report:<runId>`，entry 是可见卡片。`submit` 返回之后才写 `notified_at`。写失败：保持 null，打日志，不发叫醒。重放撞上同一个 `requestId`：不再插第二条（`submissions.js` 对 write 同样按 requestId 去重），把还是 null 的 `notified_at` 补上。
2. 仅当 `deliver === 'wake'`：再 `type: 'input'`，`content` 仍是今天的 `promptForBot`（一个字都不改），`whenBusy: 'followUp'`，`requestId: sched-notify:<runId>`。entry 的 kind 仍是 `app.scheduled-report`，`data` 只有 `wake: true`、`scheduleId`、`runId`、`at`，**不要**把提示词放进 `data.text`。成功后写 `woken_at`。这一步失败只打日志，不回滚卡片，`woken_at` 保持 null。

`toThreadEntry` 在 `app.scheduled-report` 分支开头：`data.wake === true` 就 `return undefined`（赶在 `live-view.ts:644` 的 `if (!message)` 之前）。`indexEntry` 先调 `toThreadEntry`，返回空就不会进记忆。未读仍只计可见卡片（`countsAsUnread`，:142），不因归并改口径。

`ThreadEntry` 加可选 `deliver?: 'card' | 'wake'`、`runAt?: number`。缺 `deliver` 的旧 entry 照常投影。`web/src/types` 同步这两个字段。

### 2.1 渲染

实现 PR 改 `ChatMessageList` 里这一张卡，不改全局页。

| 态 | 规则 |
|---|---|
| 标题 | `{title} · {M月D日 HH:mm}`。时间用 `runAt`，没有则用 `ts`。按计划时区；非法时区用 ISO。不写「定时任务：」，不写「今天 / 明天」（服务器时区不可靠，03 E5） |
| 状态词 | `completed` 已完成；`failed` 没完成；`timeout` 超时；`cancelled` 已停止。失败和超时红边 |
| 正文 | 默认前 8 行（按 `\n` 切，空行算一行），纯文本。超过才有「展开剩余」，展开后整篇走现有 `MessageRenderer` |
| 送达 | `card` →「直接送到聊天」；`wake` →「送到聊天并让 Bot 跟进」。旧 entry 没有 `deliver`：不渲染这一行，也不渲染跟进按钮 |
| 跟进 | 仅 `deliver === 'card'` 且 `completed` 且正文 trim 后非空。点下去调 §2.2。成功变成「已让 Bot 跟进」，不可再点。失败「没能让它跟进 · 重试」，按钮留着 |
| 归并 | 只在渲染层。见下。不改 entry，不改未读 |

归并：时间线上同一 `scheduleId` 的可见 `scheduled-report`，中间只隔着 `tool` 或 `divider`，收成一叠。头是最后一条（最大 `seq`），用它的状态和正文。展开后较早的每条一行：`{时间} · {状态词} · {首行最多 40 字}`，标题用「此前 N 次」。失败的旧条留在这叠里，不另占一行。夹了 `user` / `assistant` / `bot-message` / `note` / `task-card` 就断开。`wake` 计划后面通常有 assistant，自然不会叠上。纯函数 `stackScheduledReports`，放 `web/src/lib/scheduled-report-stack.ts`。

运行记录对话框（`ScheduleRunsDialog.tsx`）给 `skipped` 单独的词，不要落到今天的 default「执行失败」。词来自 `skipReasonLabel`：`overlap` → `上一次还在跑，这次跳过`；`restart-miss` → `停机超过 ${RESTART_CATCHUP_GRACE_MS / 60_000} 分钟，这次不补跑`。未知原因 → `这次跳过`。`schedule_task` 的 `runs` 文本（plugins/schedule.ts 的 `formatRunLine`）同样把 `skipped` 写成「跳过」，其它行不动。

### 2.2 跟进

`POST /api/schedules/:id/runs/:runId/follow`，挂在现有 `src/routes/schedules.ts`。不建 `/api/routines`。

| 情况 | 结果 |
|---|---|
| 计划不存在 | 404 `定时任务不存在` |
| 运行不存在，或 `scheduleId` 对不上 | 404 `运行记录不存在` |
| `notified_at` 为 null（静默，或卡片没写上） | 409 `这次没有送到聊天，不能跟进` |
| `woken_at` 已有 | 200 `{ followed: true }`，不再 `submit` |
| 其余 | 发 §2 的叫醒 input（同一个 `sched-notify:<runId>`）。成功写 `woken_at`，200 `{ followed: true }`。`submit` 抛错：500 `{ error: '没能让它跟进' }`，不写 `woken_at`。重试会撞上已有 requestId，不会叫醒两次 |

> **「`submit` 抛错 → 500」这一行约定不做黑盒用例**（2026-11-11 定）。理由：黑盒路径不可达——要 `dm.submit` 抛错才进，而 Bot 被删时计划跟着删 → 走 404。要测只能造「提交必炸的替身会话」，成本 > 价值；失败方向是保守的（宁可重试也不认成功、不写 `woken_at`），不是数据损坏。**标记为「约定不测」，不算漏测**（G-26 那次的经验：不要把未测写成已验证）。

`skipped` 没有卡片，走 409。失败卡按 §2.1 不显示按钮；接口仍允许对「已经写上卡片」的失败运行跟进，避免按钮规则一变就 404。

## 3. S-b 并发与错过

常量 `MAX_CONCURRENT_SCHEDULED_RUNS = 3`（03 的建议值），从 `scheduler.ts` 导出。计数是 `scheduled_tasks.running_run_id IS NOT NULL` 的全局行数，新方法 `countRunningScheduledTasks()`。现有的按 Bot 计数留着。

`tick` 在启动到期任务之前先处理重叠，整个 `tick` 仍由现有的 `ticking` 旗标串行。

**上一次还在跑。** 新查询：`enabled = 1 AND running_run_id IS NOT NULL AND next_run_at IS NOT NULL AND next_run_at <= ?`。每个计划一次 tick 只处理当前这一个 `next_run_at`：

- 这个 `scheduled_at` 已经是正在跑的那一行（`run.id === running_run_id`）：上次崩在「插入了 run、还没推进 next」。不另写 `skipped`，只把 next 推进。
- 否则插入一行 `skipped`（撞上唯一索引就当已经记过）。`skip_reason = 'overlap'`。不建 worker，不 `notify`，不加 `run_count`，不动 `consecutive_failures`，不改 `last_status` / `last_error` / `running_run_id`。
- 然后 `next_run_at = computeNextRunAt(spec, now, { lastRunAt: now })`，和 `launchRun` 在计划触发时的算法一样（`every` 就是从现在起一个间隔，`cron` 是下一次未来的点）。中间没单独存下来的档不逐条补记。`at` 一旦启动 next 已是 null，不会进这个查询。

**停机错过。** 不改 15 分钟的判定，只补上那一行历史。

| 类型 | `now - next_run_at` | 做什么 |
|---|---|---|
| `cron` / `every` | ≤ 15 分钟 | 补跑一次。`scheduled_at` = 那个过期的 `next_run_at`，不是 `Date.now()`。跑起来之后 next 按今天的 `launchRun` 推进 |
| `cron` / `every` | > 15 分钟 | 不补跑。一行 `skipped`，`skip_reason = 'restart-miss'`，`scheduled_at` = 旧的 `next_run_at`。然后 next 拨到未来（现有 `computeNextRunAt`）。不加 `run_count` |
| `at` | 多晚都一样 | 不吃这 15 分钟。进程回来补跑一次。`scheduled_at` = `next_run_at` |

库里每个计划只有一个 `next_run_at`，所以 grace 内外都只针对这一档，不为中间的空档各写一行。`reconcile` 跑两次：第二遍插入撞唯一索引，不得抛；next 已经在未来就什么都不做。先收口「跑了一半被重启打断」的旧逻辑（标 `failed` 并按 `deliver` 投递），再处理过期，避免同一行又算重叠又算错过。

**全局上限。** 到期列表保持 `next_run_at ASC`，补上 `id ASC` 做平局。已达 3 个在跑：剩下的到期计划不启动、不写行、不改 `next_run_at`，下一个 ≤30 秒的切片再看。不打 warn。最早到期的排在前面，不会被后来的插队饿死。手动「立即运行」不排队：已达上限就 `{ ok: false, message: '当前已有 3 个定时任务在跑，这次没有启动。' }`，3 用常量拼。本计划自己还在跑时，仍用今天的「正在执行中，请等待当前运行完成或先停止」，不要换成这句。

### 3.1 幂等键

槽位键是表上的 `(schedule_id, scheduled_at)`，不是 requestId。`scheduled_at` 是被认领的那个 `next_run_at`。手动触发写 NULL，每次新的 `sr_…`，不进索引。部分唯一索引 `idx_scheduled_task_runs_slot ON (schedule_id, scheduled_at) WHERE scheduled_at IS NOT NULL`。

认领放在一个 `BEGIN IMMEDIATE` 里：插入 `running` 行（带 `scheduled_at`）并推进 `next_run_at`、写上 `running_run_id`。唯一冲突：不再 `createTask`。若 next 仍等于这个槽，只推进 next，沿用已有的那一行。

requestId 只挂在提交上，前缀风格与 C1-d 的 `decision:<progressId>` 相同（前缀不进主键）：

| 键 | 用在 |
|---|---|
| `sched-exec:<runId>` | 执行会话的 input（已有） |
| `sched-report:<runId>` | 主 DM 的 display-only write |
| `sched-notify:<runId>` | 叫醒 input。和 write 不是同一个 id，类型不同，pi-durable 会拒「同一 requestId 不同类型」 |

不用 `slot:<scheduleId>:<scheduledAt>` 当 requestId。跳过的槽没有会话提交，手动触发没有 `scheduled_at`。槽位靠索引，提交靠 requestId。

## 4. 迁移

不需要停机。启动时 `migrateScheduledDelivery()`，照 `migrateCollaborationV2` 用 `PRAGMA table_info`，缺列才 `ALTER`。新库把同样的列写进 `CREATE TABLE`。两处定义必须一致。

| 列 | 表 | 定义 |
|---|---|---|
| `deliver` | `scheduled_tasks` | `TEXT NOT NULL DEFAULT 'wake'`。旧行因此保持 wake。`create()` 显式写 `'card'`。`upsert` 没带 deliver 时写 `'wake'`，避免测试夹具和旧调用被改成直投 |
| `scheduled_at` | `scheduled_task_runs` | `INTEGER`，可空。旧行 NULL，不进唯一索引 |
| `skip_reason` | 同上 | `TEXT`，可空。只有 `skipped` 才有值 |
| `woken_at` | 同上 | `INTEGER`，可空 |

`ScheduledRunStatus` 加上 `'skipped'`。读到不认识的 `deliver` 当 `'wake'`。不回填旧 entry。

回滚后的行为：列被忽略；通知回到「input 上挂着卡片」的老路径，所有计划都等于 wake。已经直投的卡片 kind 没变，旧前端仍能画，只是回到全折叠、标题仍是「定时任务：」。`skipped` 在旧运行记录里会落到 default「执行失败」，计划行的 `last_status` 没被跳过改掉。`wake: true` 的那条会多一张空卡片。接受，不写清行脚本。

`GET /api/schedules` 会多一个 `deliver`。旧前端忽略未知字段。本篇不改 `schedule_task` 的参数，所以 `prompt:snapshot` 不得要求 `--update`。改送达方式的界面留给 W-j；在那之前测试要 wake 就 `upsert` 写 `deliver: 'wake'`。

## 5. 测试

新文件，夹具照 `test/scheduler.test.ts`。时钟能注入的不要 `sleep`。

`test/scheduler-report.test.ts`

| # | 场景 | 期望 |
|---|---|---|
| 1 | `create()` 后跑完，有正文 | DM 一条 `app.scheduled-report`，提交类型是 write，entry 无 `model`。无 `app.scheduled-wake` 这个 kind。无新的 assistant。`deliver: 'card'`，`notified_at` 非空，`woken_at` 为 null |
| 2 | 同一计划 `deliver: 'wake'` | 先有可见卡片，再有 `sched-notify:<runId>` 的 input。时间线上只有一张卡（`wake: true` 那条 `toThreadEntry` 是 `undefined`）。`woken_at` 非空。`promptForBot` 与今天的句子逐字相同 |
| 3 | 成功但空正文；整段 `[SILENT]` | 无卡片，`notified_at` 为 null。现有 D122 断言保持 |
| 4 | 超时；失败 | 各有一张卡，`status` 分别是 `timeout` / `failed`。`deliver: 'card'` 时无 assistant |
| 5 | DM 正在长回合时投递 | 卡片已经在转录里，不等那轮结束。随后 abort 这轮，卡片还在 |
| 6 | 同一 `runId` 再调一次通知 | 卡片仍是一条。`notified_at` 非空 |
| 7 | 跟进两次；对静默运行跟进 | 第一次 200 且出现叫醒 input；第二次 200 且 input 仍是一条。静默 409，DM 不变 |
| 8 | 投影 | 旧 entry 没有 `deliver` / `runAt`：`toThreadEntry` 仍是 `scheduled-report`，`text` 还在 |

`test/scheduler-concurrency.test.ts`

| # | 场景 | 期望 |
|---|---|---|
| 1 | 上一次 `running`，`next_run_at` 已到期 | 一行 `skipped` / `overlap`，文案是「上一次还在跑，这次跳过」。无卡片。`running_run_id` 仍是原来的。`run_count` 不变。`next_run_at` 推到未来 |
| 2 | 再 tick 一次 | 不第二行 `skipped`（同一 `scheduled_at`） |
| 3 | `every` 过期 2 小时后 `reconcile` | 不补跑。一行 `restart-miss`。`next_run_at > now`。`run_count` 不变。再 `reconcile` 一次仍是这一行 |
| 4 | `every` 过期 5 分钟 | 补跑一次，不是一行 `skipped`。`scheduled_at` 等于过期的那个 `next_run_at` |
| 5 | `at` 过期 2 小时 | 补跑一次，不写 `restart-miss` |
| 6 | 同一 `scheduled_at` 连续认领两次 | 一个 run 行，一个 harness 任务 |
| 7 | 4 个计划同一时刻到期，上限 3 | 同时 `running` ≤ 3。没轮到的没有新行、`next_run_at` 不变。有空位之后的 tick 把第 4 个跑起来 |
| 8 | 已有 3 个在跑时手动运行 | `ok: false`，文案含「当前已有 3 个定时任务在跑」。不新增 run |

顺手改，不另开文件：`test/scheduler.test.ts` 里「notifies the owning Bot DM to wake it」（约 :210）和失败那条，现在走 `POST /api/schedules`，实现后默认是 card。把「必须出现 assistant」从默认用例拿掉，改到显式 `deliver: 'wake'` 的用例上。`test/dialog-batch3-cron.test.ts` 里只断言卡片存在和 `notified_at` 的保持不动；若某条断言主 DM 的 assistant，同样只留给 wake。先跑这两个文件再改断言，不要动静默用例。

`test/web-render.test.ts` 加一条：同一 `scheduleId` 连续三条 `scheduled-report` 只出一张卡，展开文本含「此前 2 次」；中间夹一条 assistant 就是两张卡。8 行以上出现「展开剩余」，8 行及以下不出现。

## 6. 与 T-d / T-k / T-g

执行提示是 `scheduler.ts:1080-1096`，T-d 第 31 条要原样搬到 `prompts/events/routine.md`（见 [08-spec-prompt-move](08-spec-prompt-move.md)）。汇报提示是 :842-851，**不在**那张搬家表里。本篇两段都不改、不搬。

S-a / S-b 和 T-d 没有数据依赖，谁先合都行。冲突只可能在 `scheduler.ts` 的这两个数组上：实现时不要改字符。T-e 会去重静默规则；`shouldDeliverRunResult` 的判定本篇不动。T-k、T-g 不阻塞本篇，它们改的是 system 注入和 L0，不改这次投递。`prompt:snapshot` 必须仍是空 diff。

## 7. 差异

1. 字母与 [03 §4](03-scheduler.md)、[00](00-overview.md)、[07](07-web.md) 对调。那些文档的 S-a 是并发闸门（还含 worker 保留，那是 P-e），S-b 是直投。本篇按工单：S-a 直投，S-b 并发与错过。W-j 写「依赖 S-b」时指的是直投。
2. 03 §4 写 `ADD deliver DEFAULT 'card'` 再把旧行改成 wake。SQLite 的默认值会填满旧行，两步之间新建的行会被那次 UPDATE 误改。本篇列默认 `'wake'`，只有 `create()` 写 `'card'`。
3. 交互稿的标题带「今天 09:00」。本篇不写「今天 / 明天」。跟进路径用现有的 `/api/schedules/.../follow`，不提前做 `/api/routines`。
4. 交互稿默认展开前 8 行。今天的代码是整卡折叠。本篇按交互稿改可见卡片；归并是交互稿没有的，只叠在渲染层。
5. 满员时计划触发是留下次再试，不是 03 表里那种另开队列表。手动触发不进这支队列。

## 8. 待拍板

无。C3-1 仍是「新建 card、已有计划 wake」。若这条约被否决，本篇作废，实现不要开工。
