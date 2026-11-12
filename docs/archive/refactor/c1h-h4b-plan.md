# H4b 实施方案 · 工单 / 分身的回执合并桶

> **落地状态**：代码已写，PR #230（分支 `h4b-receipt`，行为 PR，未合）。断言 A–K 在 `test/delivery-batch-flush.test.ts`；
> 刷桶器在 `Platform.start()` 里起（30 秒首扫，其后 `min(60s, 最近 flushAt - now)`）。合并门按 §8：等 0.6.0 的 tag
> 从当时的 master 打出之后再合。

行号对 `5bc94f8` 上的 delivery / work-task / platform / scheduler（其后的 PR #217 没改这些文件；`package.json` 的 version 仍是 `0.5.0`）。决策 **D172**。开工时 master 最大号是 D169；写文档期间 PR #217 合入，D170 给了 G-59，本方案改用 D172，避免重号。H1–H3 与 H4 的落地注记在 [c1g-h-i-plan.md](c1g-h-i-plan.md) §2.8；字段规则在 [账本规格 §3](01-spec-workitems-ledger.md)。

给开发的读法：先读 §0 的五条选择，再按 §9 改。标【事实】的句子带 `文件:行`，行号对 `5bc94f8`。标【建议】的是本方案的取舍，不要再另选。标【待测】的没有在本单里跑过，旁边是测法。

## 0. 结论

【建议】按下面五条做，不要平行方案。

1. **桶的键是来源会话，不是 `workId`，也不是 `(workId, round)`。** 工单的回执进派单方会话，分身的回执进父会话；这两条在 `work_items` 上是同一列（工单写 `fromConversationId`，分身写 `parentConversationId`）。`report-batch:` 的后缀已经按这个列加 `openedAt` 定死（`work-ids.ts:74`）。
2. **先写 `receipt='required'`，再由新的刷桶器交第一条。** 与状态同一个 savepoint（现成的 `applyWithReceipt`）。`report` 相位不 `sleep`。父会话忙**不**推迟 `flushAt`。
3. **现成巡检不发第一条，也不许拿去重交定时卡片。** 没有 `receipt_id` 的行继续跳过。有了 `receipt_id` 之后，确认、排队观察、一次 `:re`、放弃，沿用 `ReceiptSweepPorts` 的「先抢后交」。`record` / `resubmit` 必须先认出工单 / 分身，**禁止**落到 `resubmitRoutineReceipt`。
4. **一条长度 ≥2 的桶只交一个 `report-batch:` input，不交各条自己的 `report:` / `subagent-report:`。** 长度 1 仍用原来的 id 和原来的 input 形状。
5. **进 0.7.0，不进 0.6.0 的停机 tag。** 无新表、无新列。行为 PR 与 0.7.0 绑定；纯模块若先进 master，不得在 `start()` 里调用。

「同一工单两轮各 3 条回执 → 父会话 2 条」落实成 §6 的断言 A：**同一个来源会话上两个互不重叠的窗口，每窗 3 个不同 `workId`**。一行 `work_items` 在可合并终态上最多一条回执，按 `(workId, round)` 分桶永远并不出 3 条。理由在 §2。

## 1. 范围与不做

【事实】H4 只给 `routine_run` 写 `receipt` 键。文件头写明工单 / 分身仍靠确定性 id（D42）只交一次，行上没有这个键，巡检不捞（`delivery-ledger.ts:22-24`）。`receiptForTransition` 对非 `routine_run` 直接 `return undefined`（`delivery-ledger.ts:238`）。CHANGELOG 在 v0.5.0 那一节写了 H4b 不在本版（`CHANGELOG.md:26`）。

【事实】合并窗口的纯函数已经在 master，且没有生产调用方：`isMergeable` / `bucketReceipts` / `batchFlushAt`（`delivery-batch.ts:82`、`:100`、`:121`）。可合并的 kind 只有 `assignment` 与 `subagent`（`:41`）。`flushAt = min(openedAt + 120_000, lastAt + 60_000)`（`:32`、`:38`）。注释写明本模块不 `submit`、不读库、不读时钟。

【事实】工单 / 分身的回执注入点是 `app.work` 的 `report` 相位：`receipt === 'owner-dm'` 走 `delivery.routine`，否则走 `delivery.terminal`（`work-task.ts:1338-1339`）。相位不拼 requestId。`delivery.terminal` 今天无条件调用旧形状再确认（`delivery-ledger.ts:387-389`）。旧形状把父会话 input 立刻交出去：工单 `reportRequestId(workId, resumeRound)`（`work-delivery.ts:122-130`），分身 `subagentReportRequestId`（`work-delivery.ts:210`）。

【建议】本项只做「可合并的工单 / 分身终态，改成进桶再交父会话 input」。

不做：

- **不改 `routine_run`。** 不改 `receiptForTransition` 的定时分支，不改 `delivery.routine`，不改 `scheduler.ts` 的 `writeReportCard` / `submitWake` / `defineRunTask`。`test/routine-delivery.test.ts` 与 `test/delivery-ledger.test.ts` 第 5 条（`test/delivery-ledger.test.ts:152`，锁「只有 routine_run 有键」）断言一字不改。
- **不重写已有原语。** `applyWithReceipt`、`pendingReceipts` 的 SQL（`delivery-ledger.ts:96-101`）、`claimReceipt`、`setReceiptId`、`planReceiptStep`、`bucketReceipts` 的函数体不动。只加函数、加一个刷桶器、改 `platform.ts` 的接线。
- **不新建表、不加列、不加 `delivered_at` 索引。** 账本规格 §3.2 禁止预建这个索引。桶不放在别的文档里：成员就是「`receipt='required'` 且 `receipt_id` 仍空」的那些行，窗口用它们的 `completed_at` 重算。
- **不把不可合并的终态收进桶。** `turn_limit`、`cancelled`、`model_error`、全部 `routine_run`、C1-d 的 `decision` / `blocked`。它们今天怎么交还怎么交，并且不把别人的 `flushAt` 往后推（`delivery-batch.ts` 先滤掉再算窗口，测试 9–10 已锁）。
- **不补取消的 `report-cancel:`。** 今天的取消 note 没有 requestId（`work-delivery.ts:85-93` 那段 `submit` 只有 `type:'write'` + `app.note`）。`work-task.ts:1390` 的注释说「没送出去的取消回执由巡检补」，对工单并不成立：键没写，巡检不捞。本单不借机写这个键，否则取消行会走进 §3 那个定时重交口。另开。
- **不合并执行方 DM 的 `report-copy` 卡，不推迟 progress / 蒸馏 / 分身 journal。** 账本规格 §3：执行方 DM 的卡片不写 `delivered_at`。这些仍在 `report` 相位当场做。
- **不改在途旧定义。** `app.assignment` / `app.subagent_run` 仍按自己的 `report` 一条条交。只有新 `app.work` 进桶（[c1g-h-i-plan.md](c1g-h-i-plan.md) §2.5 已定，本单沿用）。
- **不改前端、路由、提示词快照、`prompts/budget.json`。** 批的外壳三行写在新模块里，不新增 `prompts/` 文件。
- **不碰生产，不碰金样本。**

## 2. 桶的键与生命周期

### 2.1 为什么不是 `(workId, round)`

【事实】可合并的是终态 `completed` / `timeout`，或 `failed` 且原因是 `''` / `unknown` / `provider_error`（`delivery-batch.ts:48`、`:82`）。`turn_limit` 不在里面。能从 `failed` 回到 `running` 的只有工单的 `turn_limit`（`work-status.ts:318`，`WHERE` 带 `kind='assignment' AND failure_reason='turn_limit'`）。所以一条可合并的行不会再开一轮去产生第二条回执。

【事实】工单回执 id 的轮次用的是 `resumeRound`，不是表上的 `round` 列（`work-delivery.ts:122`）。分身续跑是**新行**（`continue_of` / `round` 只在 INSERT 写，`work-items-mutate.ts:235-239`），回执 id 是 `subagent-report:<本行 id>`，不带 round（`work-ids.ts` 的 `subagentReportRequestId`）。

【事实】规格把桶的键定在来源会话列上，不在 `workId` 上（账本规格 §3.3，`01-spec-workitems-ledger.md:111`）。批 id 是 `report-batch:<originConversationId>:<openedAt>`（`:130`；实现 `work-ids.ts:74`）。工单迁移把 `from_conversation_id` 写入该列（`work-items-map.ts:395`），分身迁移把 `parent_conversation_id` 写入**同一列**（`work-items-map.ts:448`）。活路径一致：工单 `work-items-mutate.ts:122`，分身 `:265`（参数名是 `parentConversationId`，落点是那一列）。

【事实】这一列的名字是 `origin_conversation_id`（`work-items-write.ts:145` 的 DDL；`work-ids.ts:74` 的参数 `originConversationId` 就是它）。

【建议】刷桶器按这一列分组。`WorkDelivery` 上工单叫 `originConversationId`、分身叫 `parentConversationId`（`work-task.ts` 的 `WorkDelivery`），**不要用这两个字段名做两套桶**。读行上的那一列。列为空：不进桶，把该行 `receipt` 从 `required` 改成 `waived`（父会话不在，规格 §2.3 / 账本 §3 的 `waived`）。

同一来源会话、同一窗口里的工单和分身**进同一个桶**。这是「父会话少一轮」的目的，不是意外。

### 2.2 什么时候写键、什么时候交

【事实】规格要求：`report` 相位不得 `sleep`；行先落成终态 + `receipt=required`，定时器来刷；重启按 `completed_at` 重放同一条规则，不把窗口从「现在」再算 60 秒（`01-spec-workitems-ledger.md:111`）。`applyWithReceipt` 已经把状态和 `receipt` 键放在同一个 `SAVEPOINT` 里，并且只在键还是 NULL 时写（`delivery-ledger.ts:254`）。分成两次写，进程死在中间就是「行已终态、巡检永远不捞」。

【建议】`platform.ts:570` 的 `receiptOf` 改成组合，**不改** `receiptForTransition`：

1. 先调用现成的 `receiptForTransition`。它返回了值（只有 `routine_run` 会）就用它。
2. 否则若 `isMergeable({ kind, status: change.to, failureReason: change.failureReason })`，返回 `'required'`。
3. 否则 `undefined`（`turn_limit`、`cancelled`、`model_error`、未知 kind）。

`terminalWriteOf` 会把空的 `failureReason` 写成 `unknown`（`work-task.ts:598`，常量在 `turn-limit.ts`）。`unknown` 可合并，`model_error` 不可。不要「修好」这个差别。

【建议】`delivery.terminal` 在调用旧形状之前看这条行：

- 行上 `receipt==='required'` 且 `isMergeable`：**不要**调用会 `parent.submit` 的那段。只做旧形状里父会话 input **以外**的部分：工单的 `report-copy`、`setProgress`、完成时的 `scheduleTaskMemoryDistill`；分身的 journal 与 `setProgress`。然后返回。不调用 `confirmAfterDelivery`（还没有 `receipt_id`，确认没有对象）。
- 其它（含 `turn_limit`）：保持今天的 `shape.terminal` + `confirmAfterDelivery`。

`report` 相位失败会再进一次交付（`work-task.ts:1335-1336`）。重入时仍然走上面的 hold 分支，不得改去交单条 `report:`。DM 卡的 requestId、journal 的 `onceKey`、蒸馏开头的 `memoryDb.state` 短路（`platform.ts:1146`）已经挡住重复，本单不加第二道闸。

### 2.3 什么时候 flush

【建议】新文件 `src/runtime/delivery-batch-flush.ts`。只认注入端口：读候选行、提交、确认、改 `meta`、时钟、timer、日志。不 import `platform.ts` / `scheduler.ts`。分桶只调用 `bucketReceipts`，不复制窗口公式。

候选行：`kind IN ('assignment','subagent')` 且 `delivered_at IS NULL` 且 `completed_at` 有限 且 `receipt='required'` 且 `receipt_id` 为空，再过一遍 `isMergeable`（防键被写脏）。按来源会话列分组，组内交给 `bucketReceipts`。

一条桶 `now >= flushAt` 才交。`now < flushAt` 的不交。扫完若还有未来的 `flushAt`，下一个 timer 取 `min(60_000, 最近的 flushAt - now)`，不要只靠 60 秒节拍（节拍最多让一条桶晚到 60 秒，窗口规则本身会漂）。首次扫描用现成的 `SWEEP_FIRST_DELAY_MS`（30 秒，`delivery-sweep.ts:30`），让启动对账先跑完。`platform.ts:992` 的 `receiptSweep.start()` 旁边起，`stop()`（`:1013`）旁边停。两个 timer 各管各的：刷桶失败不得停掉定时巡检，反过来也一样。

父会话忙**不**参与这个判断。`BATCH_MAX_MS` 的注释写了原因：没有硬顶，一条一直有活干的父会话永远等不到汇总（`delivery-batch.ts:35-38`）。`conversationBusy`（`platform.ts:2276`）不在刷桶器里调用。

交出去的形状以账本规格 §3.3 为准，这里只锁会写错的几点：

- `items.length >= 2`：一个 `type:'input'`，`whenBusy:'followUp'`，`requestId = reportBatchRequestId(来源会话, openedAt)`。`entry.kind` 仍是 `app.bot-message`，`data.notice='work-batch'`，`data.batch = { openedAt, closedAt: flushAt, items }`，`items` 顺序就是 `bucketReceipts` 的顺序。**不写 `taskId`。** `data.at` 用 `flushAt`，不是 `Date.now()`。`from` / `to` 都是这条来源会话的主人 Bot（要它汇总的那个），不是执行方。同桶里 `owner_bot_id` 不一致也**不**再拆桶——拆了父会话会收到两条。主人解析失败：本轮不抢 `receipt_id`，打日志，下一扫再试；不要标 `waived`（那是永久放弃）。
- `items.length === 1`：原来的单条 input 与原来的 requestId。工单用 `reportRequestId(workId, resumeRound)`（`work-delivery.ts:122` 的同一个函数），分身用 `subagentReportRequestId(workId)`。不得套批外壳。
- 每条 `text` 用这条单独回执会用的正文，截断 500（账本规格 `:153`；DM 卡摘要已经是 `slice(0, 500)`，`work-delivery.ts` 的 summary）。标题句调用现成的 `events/task-header-*` / `events/subagent-header-*`，不新写一套。
- 分身在交之前再查一次父工单是否已终态（今天 `deliverSubagent` 会整段丢掉，`work-delivery.ts:191` 附近）。已终态：这一行 `waived`，从桶里拿掉，**重新**算这条桶的长度和 id。不要把叫醒送进一个已经终态的父工单。
- 来源会话这个对象拿不到（`parentOf` 今天拿不到就直接 return，`work-delivery.ts:123-124`）：整桶 `waived`，不提交。

【建议】抢第一条 id 用**新**函数，不要用 `claimReceipt`。`claimReceipt` 会把 `receipt_attempts` 写成 1（`ReceiptSweepPorts.claim`，`delivery-sweep.ts:157-162`）。attempts 是重交计数，第一交不算（`setReceiptId` 的注释，`delivery-ledger.ts:160`）。新函数在一个 `BEGIN IMMEDIATE` 里：

1. 重读这几行。任一 `receipt_id` 已经不是 NULL，或集合和开事务前不一样：回滚，本轮不交（并发的另一次扫描会重算）。
2. 把这几行的 `receipt_id` 设成**同一个** requestId。`WHERE receipt_id IS NULL AND receipt='required'`。改动行数必须等于桶长，否则回滚。
3. 提交之后才 `submit` 一次。提交抛错：id 已经写下，交给巡检按原 id 再交（§3），不要在 catch 里改 id、不要改回 NULL。

## 3. 与巡检的关系（顺序只此一条）

【事实】巡检谓词是 `delivered_at IS NULL AND completed_at IS NOT NULL AND receipt='required'`（`delivery-ledger.ts:98-100`），**不看 kind**。`planReceiptStep` 在没有 `receipt_id` 时直接 `skip`（`delivery-sweep.ts:123`）。文件头写明第一条由终态那一刻发，巡检不发第一条（`delivery-sweep.ts:18`）。确认函数：没有记录 → 用原 id 再交；`queued` → 只观察；有 entry → 盖章；死了且还没 `:re` → 换一次 key；已经是 `:re` → `exhausted`（`delivery-confirm.ts` 的 `ReceiptVerdict`）。

【事实】巡检的重交实现是 `resubmitRoutineReceipt`：按 `workId` 读定时运行，再 `deliverRunResult`（`platform.ts:577`、`:695-699`）。按 id 找会话只认 `sched-report:` 前缀（`platform.ts:669`）。工单 id 走这条会先被看成「没有记录」，再被送进定时重交；运行行不在就抛 `回执巡检：运行行 … 不在`（`:697`）。

【建议】顺序：

| 步骤 | 谁 | 行上的样子 | 父会话里有什么 |
| --- | --- | --- | --- |
| 1. 终态 | `applyWithReceipt` | 终态 + `receipt=required`，无 `receipt_id`，`delivered_at` NULL | 还没有这条回执 |
| 2. 等到 `flushAt` | 刷桶器 | 同一个 `receipt_id` 写上（批 id 或单条 id），attempts 仍是 0 | 一次 `submit` |
| 3. 确认 | 刷桶器当场 + 之后的巡检 | 进了转录才写 `delivered_at`；排队只写 `next_check_at` | 见下面两种收口 |
| 4. 重交 / 放弃 | **现成** `createReceiptSweep` | `claimReceipt` 才把 attempts 从 0 改成 1，并在死过一次时换成 `:re` | 同一个 id 或它的唯一一次 `:re` |

巡检的 `pending()` SQL 不动。工单行在步骤 1 会被捞起来，然后在 `delivery-sweep.ts:123` 被跳过。这是故意的：第一条只由刷桶器发，两个扫描器不会各发一次。

步骤 3 起这些行**有** `receipt_id`，巡检不会再跳过。所以 `platform.ts` 的 `record` / `resubmit` / `exhaust` 必须按 id 分支，这是本单最容易写错的地方（§7）：

- `sched-report:` / `sched-notify:`：走今天的函数，一行不改。
- 其它：剥一次末尾的 `:re`（只当它是 `receiptRetryRequestId` 的那种后缀），用 `receipt_id` 找到行，用来源会话列当 conversation，再 `submissionByRequest`。`resubmit` 对这个 id `submit` 一次，**禁止**调用 `resubmitRoutineReceipt`。`exhaust` 的 note 投到这个来源会话，不投 owner DM。

### 3.1 父会话忙

【建议】忙只影响步骤 2 的那一次 `submit` 落在哪，不影响步骤 1、不影响 `flushAt`。

`whenBusy:'followUp'` 时，底座把 input 放进 inbox，状态是 `queued`。`confirmReceipt` 对 `queued` 返回 `observe`：不写 `delivered_at`（停止还会撤），写 `next_check_at`。日志见 §5。这就是「落 queued 并留痕」。

不要在 `flushAt` 之前调用 `conversationBusy` 把桶继续攒着。硬顶会失效，和 `delivery-batch.ts:35-38` 对着干。

### 3.2 攒着的时候进程被杀

两种「攒着」，收口不同。

**还没 flush（步骤 1 之后、步骤 2 之前）。** 行是终态，`receipt=required`，`receipt_id` 空，`delivered_at` 空。杀进程不会撤掉这些行（它们在 sqlite，不在 inbox）。重启后新刷桶器用同一批 `completed_at` 调用同一个 `bucketReceipts`，`flushAt` 已过则当次扫描就交。requestId 由 `openedAt`（最早的 `completed_at`）决定，和被杀前会用的是同一个（`work-ids.ts:66-70` 的注释就是为这个写的）。巡检仍跳过（没有 `receipt_id`），不会抢交。

**已经 submit、还在 queued，或者 submit 之后、盖章之前被杀。** `receipt_id` 已在。inbox 里的提交跟着会话走，不跟着本进程走。重启后巡检按 id 读记录：

- 记录还是 `queued`：只观察，不再 `submit`。
- 记录有 entry：盖章，同一扫里这几行用同一个 `now`，`delivered_at` 相同。
- 没有记录（死在 `submit` 之前，或排队被撤掉且从未进转录）：用**原 id** 再交一次。底座对已知 id 交回第一条，含已死的（D42，`work-ids.ts` 文件头）。所以「没有记录」才再交；原 id 还活着不许 `:re`。
- 原 id 已死：`claimReceipt` 赢的行才把 id 换成一次 `:re` 并提交。同桶其它行的 `expectedReceiptId` 仍是旧 id，各自 CAS；输的不提交。赢的几次 `submit` 用的是同一个 `:re`，底座仍然只有一条。断言锁的是底座记录条数，不是 `ports.submit` 的调用次数（§6）。

【建议】共享一个 `receipt_id` 的行一起放弃。某一行到了 `completed_at + 15 分钟`（`RECEIPT_GIVE_UP_MS`，`delivery-sweep.ts:42`）且那条记录仍无 entry：同 id 且仍是 `required` 的行在这一扫里全部标 `exhausted`，display-only note **只写一条**。批的 note id 用 `report-exhausted:` 加批 requestId（剥掉 `:re` 再加，避免出现 `:re:re`）。长度 1 的桶仍用 `reportExhaustedRequestId(workId)`。理由：批在父会话里是一个 input，按行各写一条「没送到」会把一轮模型叫醒拆回去。这是相对账本 §3.2「每行一条 `report-exhausted:<workId>`」的收窄，写在 D172 里。`exhausted` 不改回 `required`（现成 `markReceiptExhausted` 已是这个语义，函数体不改；批的「一次改多行」用新函数）。

## 4. 幂等

【事实】D42：同一个 requestId 再 `submit`，底座交回第一条，**包括已经死了的那条**。所以重试必须换 key，而且只能换一次（`receiptRetryRequestId`，禁止 `:re2`）。今天工单 / 分身每次终态都用自己的 id 立刻交，重放安全是因为 id 不变，不是因为有账本（`work-task.ts:1335-1336`）。

【建议】和 D42 的差别只有一条：长度 ≥2 的桶**不再使用**各条自己的 `report:` / `subagent-report:`，改用 `report-batch:<来源会话>:<openedAt>`。长度 1 与 D42 的现状没有差别。`:re` 的规则没有差别。

第一次写 id 的 CAS 是 §2.3 的新函数（多行、不碰 attempts）。重交的 CAS 沿用 `ReceiptSweepPorts.claim` / `claimReceipt`（一行、attempts 0→1、期望的 `receipt_id` 还在）。两个刷桶器或两次重启重叠时，输的那个看不到「全部行仍是 NULL」，回滚，不 `submit`。

禁止的双交：

- 桶长度 ≥2 时再发各条自己的 input。
- 原 id 的记录还在（含 `queued`）时再发 `:re`。
- hold 分支重入时补发单条 `report:`。

## 5. 可观测

【建议】日志用 `createLogger('delivery-batch-flush')`，一行一件事，人眼能对上「哪条回执进了哪个批、批里几条」。不要打正文。

| 时机 | 字段 |
| --- | --- |
| hold（`report` 相位不交父会话） | `hold work=<id> origin=<来源会话> completedAt=<n>` |
| 本轮不交（还没到 `flushAt`） | 不按行打。只在扫完打一条 `pending origins=<n> nextFlushAt=<n>`；没有在等的桶就不要这条 |
| flush | `flush origin=<…> openedAt=<n> flushAt=<n> n=<N> ids=<id1,id2,…> requestId=<…> result=submitted` |
| 父会话忙 / 仍排队 | 同一条 flush 的 result 写成 `queued`，并带 `nextCheckAt` |
| 盖章 | `stamp requestId=<…> n=<N> deliveredAt=<n>` |
| waived | `waive work=<id> reason=no-origin` 或 `reason=parent-terminal` |
| 重交 / 放弃 | 沿用巡检现成的 `log`，消息里带 `requestId` 和 `n`。放弃写 `exhaust requestId=<…> n=<N>` |

`ids` 的顺序与 `batch.items` 相同。

## 6. 验收判据

时钟注入，不真等。假底座要能按 requestId 记住提交记录（没有 / `queued` / 有 entry / 已死）。下面每条都是断言，不是「工作正常」。

| # | 安排 | 断言 |
| --- | --- | --- |
| A | 同一个来源会话。`completed_at` = 0、1、2 与 200_000、200_001、200_002，六个不同 `workId`，都可合并。0 的桶 `flushAt` 是 60_000（`min(0+120_000, 2+60_000)`），200_000 ≥ 60_000，所以是下一桶 | 父会话 `type:'input'` **恰好 2** 次。两次 requestId 都是 `report-batch:<该会话>:<openedAt>`，openedAt 分别是 0 和 200_000。两条 `batch.items` 各 3，合计 6 个 `workId`，每条 `text` 非空且长度 ≤ 500。没有任何 `report:` 或 `subagent-report:` 的 input。两条批的 `delivered_at` 各自相同（批内三行一个时间戳） |
| B | 步骤做到「键已写、刷桶器还没跑」就换成一个新的刷桶器实例（同一个 sqlite） | 新实例第一次扫描交 **1** 次，requestId 与「没被杀时会用的」相同。再换一个实例、记录已有 entry：提交次数不增加，六行都有 `delivered_at`，没有第 7 条 input |
| C | flush 时假记录停在 `queued` | 六行（或该桶的三行）`delivered_at` 仍为 NULL，`next_check_at` 是有限数，`receipt_id` 是批 id，attempts 仍是 0。日志有 `result=queued`、`requestId`、`n=3`。再扫一次：`submit` 不再增加底座记录 |
| D | 两个来源会话，每个会话同一窗口 3 条 | input 是 2 条批，不是 1 条。每条的 id 带自己的会话 |
| E | 同一窗口 1 条工单 | requestId 是 `report:<id>`（`resumeRound>0` 时带 `:<round>`），**不是** `report-batch:`。input 形状与今天的单条相同（有 `taskId`）。这是规格「长度 1 不用批形状」 |
| F | 窗口里夹一条 `failure_reason='turn_limit'` 的工单，旁边两条可合并 | `turn_limit` 在终态当时就有自己的 `report:` input，不等 `flushAt`。它不在 `batch.items` 里。旁边两条的 `flushAt` 与「没有这条 turn_limit」时相同 |
| G | `routine_run` 走现成 `test/routine-delivery.test.ts` 与账本测试第 5 条 | 断言不改也绿。另加一条：刷桶器的候选查询结果里没有 `kind='routine_run'`；一次工单 flush 的假 `resubmitRoutineReceipt` 计数是 0 |
| H | 两个刷桶器同时抢同一桶 | 底座只有 1 条该 requestId 的记录。`receipt_attempts` 在第一交之后仍是 0 |
| I | 批 id 的记录已死，两个巡检同时补 | 只有一个 `:re`（底座记录 1 条，id 以 `:re` 结尾且不以 `:re:re` 结尾）。这是现成巡检测试第 6 条的工单版 |
| J | 来源会话为 NULL，或分身的父工单已终态 | `receipt='waived'`，`delivered_at` NULL，父会话没有 input，巡检下一扫不提交 |
| K | 批的共享 id 到了 15 分钟仍无 entry | 同 id 的行全部 `exhausted`，display-only note 1 条，之后再扫不 `submit`、不改回 `required` |

A 就是任务书里的「两轮各 3 条 → 父会话 2 条，内容含 6 条摘要」。这里的「轮」是窗口，不是 `resume_round`。

【建议】源码闸门一条：`delivery-batch-flush.ts` 的 import 图里没有 `platform.ts`、没有 `scheduler.ts`、没有 `Date.now`。

## 7. 风险与回滚

最可能写错的一处：**`platform.ts:577` 把一切重交都送进 `resubmitRoutineReceipt`，`platform.ts:669` 只认 `sched-report:`。** 工单行一旦有了 `receipt_id`，现成巡检就会把它当成定时运行。症状是日志每 60 秒一条「运行行不在」，父会话的批既不盖章也不补投；若运行 id 碰巧撞上，会多交一张定时卡片。§6 的 G 专门锁这个计数。

其次：hold 分支漏做，开发图省事直接不调用 `shape.terminal`。症状是窗口内 DM 卡、progress、蒸馏、journal 都要等 flush，最长 120 秒，重放时还有一份迟到的单条 input。父会话 input 必须拿掉，其它几步必须留下（§2.2）。

| 坏了什么 | 用户看到 | 回滚 |
| --- | --- | --- |
| 批和单条都发 | 同一窗两段模型回合 | revert。长度 ≥2 的路径上禁止再发单条（§4） |
| 工单行走进定时重交 | 回执不补，日志里是定时运行的错 | §3 的分支。revert 后见下面的在途 |
| 在 `report` 里 `sleep` 到 `flushAt` | harness 任务占着等，重启把窗口重算 | 窗口只由刷桶器的 timer 刷 |
| `claimReceipt` 被拿去写第一交 | attempts 已是 1，真死了的时候抢不到 `:re` | 第一交用新函数，不碰 attempts |

【建议】回滚 = revert 行为 PR。没有列、没有表、没有 `settings.yaml` / `bot.yaml` 新键。旧代码不读它不认识的 `meta` 键——**但是**旧巡检的谓词只认 `receipt='required'`（`delivery-ledger.ts:100`），不认 kind。所以：

- 还没写出 `receipt_id` 的工单 / 分身行：旧 `planReceiptStep` 跳过（`:123`），不再交。用户少看到窗口里还没 flush 的那几条，直到重新部署。行数就是当时 `flushAt` 未到的那些，上限是「每个来源会话、每个未刷窗口」。不写具体条数。
- 已经写出 `receipt_id` 的行：旧 `resubmitRoutineReceipt` 会按 §3 的事实抛错或走错。`claimReceipt` 把 attempts 改成 1 之后，后面的扫描抢不到，不再 `submit`，但每 60 秒仍会进来打一次日志。

不要在 revert 脚本里自动跑 SQL。首选是重新部署这一版（刷桶器 / 巡检认得这些 id，会补完，不重不漏）。只有确定留在旧代码上、并且日志已经在报「运行行不在」时，才手工把**这些在途工单 / 分身**的 `receipt` 改成 `waived`（`delivered_at` 仍是 NULL 的那些）。这一步承认「这几条回执不再补」。改之前数一下行数，写进操作记录。历史行本来就没有这个键，不要全表更新。

在途旧定义（不是 `app.work`）本来就不进桶，revert 对他们没有差别。

不需要停机窗口：不碰 `bootWorkItems`，不制造 D164 的迁移差额（[11-plan-060.md](11-plan-060.md) 第 5 行的那条原则）。

## 8. 进哪个版本

【建议】**0.7.0。不与 0.6.0 绑定。**

【事实】仓库最新 tag 是 `v0.5.0`。`docs/refactor/11-plan-060.md:5` 把 0.6.0 定成 v0.2.0 的唯一停机窗口：进 tag 的改动必须能单独 revert，并且不能在迁移提交之后制造窗口纸没列出的差额；做不到的推到 0.7.0。`:24` 的 H4 / G4b-wire 指的是已经随 v0.5.0 落地的那一截（CHANGELOG 写明 H4b 不在该版）。D167 的「0.6.0 等 G4b-wire 与 H4」不包含本项。

理由：

- 本项改的是用户看得到的东西：父会话从「一条终态一段回复」变成「一个窗口一段汇总」。0.6.0 当天已经要核对「工单是不是在迁移里丢了」。回执晚 60–120 秒或合成一段，和「迁移弄丢了」长得一样。11-plan 把 P-d 推出 0.6.0 用的是同一类理由。
- 本项**不需要**那次停机。没有 DDL。revert 即回退（在途行的处理在 §7，不恢复备份）。
- 所以它不该为了「下一个 tag」挤进停机窗口，而该跟下一个**不停机**的 tag 走。那就是 0.7.0。

合并门：行为 PR（`start()` 里真的起刷桶器、`receiptOf` 真的给工单写键）在 0.6.0 的 tag 从当时的 master 打出**之后**再合，除非 PM 另书面说 0.6.0 不从这条 master 切。纯模块 PR（新文件 + 单测，`platform.ts` 的 `start()` 无调用点）可以先合，PR 正文写明零行为；它单独在 0.6.0 里也没有用户可见变化。不要把接线拆一半进 0.6.0。

发版时 CHANGELOG 的「用户可见」写一句：同一会话里短时间完成的多个工单 / 分身，会合成一条汇总再叫醒，而不是每条各叫醒一次。定时任务的卡片和叫醒不变。「升级须知」写：不需要停机；升级瞬间还在跑的**旧定义**工单仍是一条条回执。

## 9. 开发落点

【建议】一个行为 PR 即可。文件：

| 文件 | 改什么 |
| --- | --- |
| `src/runtime/delivery-batch-flush.ts` | **新建**。§2.3、§5。纯端口 + timer |
| `src/runtime/delivery-ledger.ts` | **只加**函数：`receiptForMerge`（§2.2 的第 2、3 步）、第一交的多行 CAS、`required→waived`、按 `receipt_id` 把同批行一次标 `exhausted`。已有导出函数的函数体不改 |
| `src/runtime/work-delivery.ts` | 把「父会话 input」和「其余副作用」拆开，供 hold 分支只调后者。`turn_limit` / 取消 / 定时的路径保持今天的调用 |
| `src/runtime/platform.ts` | `receiptOf` 组合；`terminal` 的 hold 分支；`record` / `resubmit` / `exhaust` 的 id 分支；`start` / `stop` 各加一行。`buildWorkTask` 里 `routine` 那条回调不动 |
| `test/delivery-batch-flush.test.ts` | **新建**。§6 的 A–F、H、J、K |
| `test/delivery-ledger.test.ts` | 只**加**用例（merge 的键、第一交不碰 attempts、waive）。第 5 条不改 |
| `test/routine-delivery.test.ts` | 不改。G 的「定时重交计数为 0」放在新测试里 |

不动：`scheduler.ts`、`work-task.ts` 的相位、`delivery-batch.ts`、`delivery-sweep.ts`、`delivery-confirm.ts`、`work-ids.ts`（前缀已经够用）。

`work-task.ts` 不用改：注入点已经是 `delivery.terminal`（`:1339`）。取消相位（`:1378`）不进桶，也不要改成进桶。

## 10. 待测

本单只读代码，下面没有跑出数字。

| 项 | 测法 |
| --- | --- |
| 停机会不会把还在 `queued` 的 followUp 撤掉 | 测法：假底座在「进程停」时把 `queued` 的 input 收成无 entry 的终态，再跑 §6 B 的后半。若会撤，走「没有记录 → 原 id 再交一次」，不得直接 `:re`。不在本方案里猜 `platform.stop()` 撤不撤 inbox |
| 来源会话的主人 Bot 从哪个现成读口拿 | 测法：用今天 `parentOf` 拿到的会话对象，看测试里哪个字段是 Bot id。取不到就按 §2.3 本轮不抢 id。不要新加列 |
| 批外壳三行会不会被提示词预算测试扫进去 | 测法：新模块落地后跑现有 prompt / budget 测试。文案不在 `prompts/`、不在 tool description 里就不应进预算。若红了，把外壳挪出会被扫的目录，不要上调 `budget.json` |

---

D172 的原文在 `docs/archive/decisions-history.md`。本文件与它对同一件事；实现时以本文件的断言为准，不要回到「按 workId 一个桶」。
