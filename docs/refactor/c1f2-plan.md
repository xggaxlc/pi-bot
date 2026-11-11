# C1-f2 实施方案 · 启动接线与读写切换

> 基线 `origin/master` @ `6cbe32c`。只出文档，不改运行时代码。规格：[01-spec-workitems-migration.md](01-spec-workitems-migration.md)。停机作业单：[c1f2-cutover-plan.md](c1f2-cutover-plan.md)。演练判据：[c1f-drill-runbook.md](c1f-drill-runbook.md)。决策：[D161](../archive/decisions-history.md)（INDEX 最大号当时是 D160）。
>
> 每条结论标【事实】或【建议】。时间与行数只引用已有出处，不外推。

## 0. 结论

1. **接线位置**【建议】。`bootWorkItems()` 放在 `Platform.start()` 里，`acquireRuntimeLock` 返回之后、`this.models.init()` 之前（`src/runtime/platform.ts:520` 与 `:521` 之间）。失败抛 `WorkItemsBootError`。`src/server.ts:76` 的 `await platform.start()` 接住它，打日志，`process.exit(退出码)`。**不要** `listen`（`src/server.ts:348`）。不要把迁移放在 `assertPrompts()`（`:343`）和 `serve()` 之间：那时 `reconcileBoardTasks`（`platform.ts:666`）和 `scheduler.start()`（`:672`）已经跑过，会先写旧表。
2. **触发**【建议】。不是每次启动都 `--apply`。没有 `phase` 且旧三表有行：步骤 1–5 做一次。没有 `phase` 且旧三表 0 行：只建空 `work_items` + `phase=backfilled`，不备份、不读 `runtime.db`。`phase=backfilled` 且源表不新于 `migrated_at`、行数与 meta 一致：跳过，不补插。源表更「新」或行数对不上：**exit 5，不补插，不 listen**。`phase=cleaned`：什么都不写。理由在 §2。
3. **读路径**【建议】。热路径全部在 `BotDb`（`src/db.ts`），不在 `work.ts`。`work-items-map.ts` 只有源表 → `work_items` 的纯函数，没有反向。切换是改这些方法的 SQL，调用方（`work.ts` / `assignment.ts` / `scheduler.ts` / `subagent.ts`）不动。分组见 §3、§7。
4. **写路径**【建议】。**读写同一版切，不双写。** 规格开头已写不做双写（`01-spec-workitems-migration.md:5`，沿用 C1-4 / D24）。先读后写会让 listen 之后的新工单仍进旧表，看板读 `work_items` 就像没派出去。先写后读则新行进了新表，看板仍读旧表，状态冻住。`work-items-write.ts` 的 `ON CONFLICT DO NOTHING` 只用于回填，**不能**拿来当 `upsertTask`。
5. **半态**【建议】。步骤 5 的 COMMIT 就是步骤 6 之前的唯一提交（对账在 COMMIT 前，D155 第 8 条）。进程死在 COMMIT 之前，SQLite 回滚，下次重跑。COMMIT 之后、listen 之前被杀：`phase=backfilled`，下次走跳过路径，不丢行。已经有切换后的新写入，就不能靠 DROP 新表回来。逐项在 §5。
6. **验收**【建议】。CLI 的 14 条演练判据不覆盖读写切换，保留、不重开。切换另外加 §6 的副本判据。停机窗口只留作业单里那几条人眼检查（日志、`/health`、看板不是 0、五张表还在）。
7. **切分**【建议】。四张工单同一天开工，文件不重叠：启动闸门、读映射、写语句、接线。接线改的是 `db.ts` / `platform.ts` / `server.ts` / `upgrade-guard.ts`。不要在派工单里写「等前序收口」。

【建议】规格 §1 的 `work_items` 缺五列，不补就不能切：`failure_reason`、`resume_round`（`tasks`，D146）、`scheduled_at`、`skip_reason`、`woken_at`（`scheduled_task_runs`，D151 / D157）。`depth` 仍不落列。这是 D161，不是待选方案。否决加列则本篇作废，因为 `claimTaskContinue` 的 `WHERE failure_reason` 和槽位唯一索引没有别的落点。

## 1. 启动接线

### 1.1 现在没人接

【事实】`src/` 里 `work_items` 只出现在 `work-items-*.ts`、`src/cli/work-items-migrate.ts`，以及 `src/runtime/work.ts:810` 的一行注释。`server.ts` 不调用迁移。`listen` 在 `src/server.ts:348-350`，且包在 `PI_BOT_NO_SERVE` 里。`import './server.ts'` 的测试会执行到 `assertPrompts()`（`:341-343`）和 `platform.start()`（`:75-76`），但不会 `listen`。

【事实】`runMigrate()`（`src/cli/work-items-migrate.ts:352`）**不能**当启动入口。`refuseKnownDataDir()`（`:89-100`）拒绝 `/home/duwei/.pi-bot`、`/home/ubuntu/pi-bot-dev-data`、basename `.pi-bot`、路径里含 `pi-bot-rehearse-data`。生产数据目录正是被拒的那一个。作业单已经写了：脚本不指生产目录，真库步骤 1–6 走启动路径（`c1f2-cutover-plan.md` §「与规格的差异」第 1 条）。

【事实】`backfillWorkItems()`（`src/runtime/work-items-write.ts:485`）自己 `BEGIN IMMEDIATE`，要求调用方的连接不在事务里。`phase=cleaned` 当成功返回（`:489-507`）。表在但没有 meta 行则抛 `half-migrated`（`:510-514`）。`phase=backfilled` 时仍会 `INSERT … ON CONFLICT DO NOTHING`（`:544-552`），已有行不覆盖；只有 `refreshMeta && inserted > 0` 才改 meta（`:597-605`）。步骤 5 挂在 `options.verify`，在 meta 之后、COMMIT 之前（`:606-616`）。

【事实】`Platform` 构造函数里 `new BotDb()`（`platform.ts:373`）会跑 `migrate()`（`db.ts:237`）。`start()` 在拿到 runtime 锁（`platform.ts:513-520`）之后才 `openNodeSqliteStorage`、`harness.resume()`、对账、`scheduler.start()`（`:666-672`）。对账和定时都会写看板 / 运行行。

### 1.2 调用顺序

【建议】新函数 `bootWorkItems(db, deps)`，放 `src/runtime/work-items-boot.ts`。只抛错，不 `process.exit`（单测要能断言）。`deps` 注入 `checkInFlight`、`backup`、`now`、`log`，默认分别是 `checkInFlightWork`、`ensureBackup`、`Date.now`、平台 logger。

`server.ts` 把第 76 行换成：

```ts
try {
  await platform.start();
} catch (error) {
  if (error instanceof WorkItemsBootError) {
    log.error(error.message);
    process.exit(error.exitCode);
  }
  throw error;
}
```

`start()` 在锁返回后第一件事调用 `bootWorkItems(this.db.db, { dataDir: PATHS.data })`。抛了就不要继续 `models.init`。未捕获的其它错误仍走今天的顶层 await 失败（进程非 0，同样到不了 `listen`）。`WorkItemsBootError` 必须用下面的退出码，不要塌成 1：作业单和 D155 的矩阵认的是 3/4/5。

退出码沿用 `MIGRATE_EXIT`（`work-items-migrate.ts:55-62`）：

| 情况 | 码 | 日志（行内必须有这些字，方便 `journalctl` / `grep c1f2`） |
|---|---|---|
| 在途未清、`runtime.db` 缺失或读失败（仅「旧表有行且还没有 phase」这条路） | 3 | `[c1f2] 中止 exit=3` + 原因 |
| 步骤 5 对账不符（整次 ROLLBACK） | 4 | `[c1f2] 中止 exit=4 步骤 5 对账不符` |
| 半截（表在、无 phase）、备份失败、写层抛错、源表新于水线 | 5 | `[c1f2] 中止 exit=5` + 原因 |
| 本次做了步骤 3–5 并提交 | 0，然后才继续 start | `[c1f2] 步骤 6 已提交；未做步骤 7（旧三表仍在，不 DROP）` |
| 跳过 | 0 | `[c1f2] phase=backfilled；源表不新于 migrated_at；跳过补插；未做步骤 7` |
| 已 cleaned | 0 | `[c1f2] phase=cleaned；步骤 7 已完成；不补插` |
| 空库首启 | 0 | `[c1f2] 旧三表无行；已写空 work_items；未做步骤 7` |

【建议】不要调用 `dropLegacyTables()`。步骤 7 仍只由人跑 `--cleanup`（规格 §3、作业单 §5）。

【事实】D138 的自动回滚只在 `runUpgrade()` 的探活失败里（`src/cli/update.ts:830` 一带：`/health` 不到就退代码并恢复备份）。这次窗口按作业单用 `systemctl`，**不会**走到那条自动回滚。启动 exit 非 0 只保证没 `listen`；回滚仍是人执行作业单 §4。

### 1.3 为什么不能放在 listen 正前方

【事实】`start()` 在 `listen` 之前就会：

- `reconcileBoardTasks` / `reconcileSubagentRuns`（`platform.ts:666-667`）把对不上的看板行写成失败；
- `scheduler.reconcileScheduledTasks()` 然后 `scheduler.start()`（`:668`、`:672`）可以插入 `scheduled_task_runs`。

【建议】迁移必须在这两段之前完成，并且这两段必须已经在读写 `work_items`。所以「启动闸门」和「BotDb 改读写」进**同一个发布 tag**。闸门函数可以先合并（没人调用，行为不变），但 `server.ts` / `platform.ts` 的那两行调用只能和 `db.ts` 方法体一起进 tag。只开闸门、不改读写：每次首启把旧表抄进 `work_items`，随后对账仍写旧表，新表立刻过期；下次若按 D155 补插，`ON CONFLICT DO NOTHING` 不会把状态更新抄回来。

## 2. 什么时候跑

【事实】规格 §3 原文：`phase=backfilled` → 只重跑步骤 5，不 INSERT。D155 把 CLI `--apply` 收成「补插新 id + 重跑步骤 5」，已有行永不覆盖（`work-items-write.ts:13-14`、`:544`）。委派说明里的副本演练是：补插 360 行，dry 985ms / apply 1251ms。本篇没有重测，也不用这个数估计生产库。生产墙钟沿用作业单 §3 的测法：对**每次新解开**的副本，`--dry-run` 与 `--apply` 各三次，`/usr/bin/time -f '%e'`，中位数取 `sort -n` 后的第二行。不要在同一份已经 apply 的库上连跑三次 apply（后两次几乎不写，中位数会偏小）。**（2026-11-11 已实测：见作业单 §3 的表，dry 1.374 s / apply 1.723 s；jp-arm 无 `/usr/bin/time`，改 `process.hrtime` 包 spawn，含 `npx tsx` 启动开销。985/1251 保留为历史读数。）**

【建议】启动不要调用「每次都 apply」。四条路：

| 看到的状态 | 做 | 不做 | 理由 |
|---|---|---|---|
| 无 `work_items`，或有表且无 meta，且旧三表行数都是 0 | 建表 + 索引 + `phase=backfilled` 全 0。不备份，不读 `runtime.db` | 步骤 1 的在途检查 | 首装和单测经常还没有 `runtime.db`（它在 `start()` 后段才 `openNodeSqliteStorage`）。0 行没有什么可迁。在途检查按 CLI 的严格口径会 exit 3，测试和首装都起不来 |
| 无 phase，旧三表有行 | 步骤 1（在途失败 = exit 3）→ 步骤 2 备份 → `backfillWorkItems` + 步骤 5 → 日志写未做步骤 7 | 步骤 7 | 这就是切换日那一次。在途口径与 CLI 相同：缺文件、读失败、`blocked` 都是失败（D155 第 7 条）。`checkInFlightWork` 自己在缺文件时 `blocked=false` 且不带 `error`（`upgrade-guard.ts` 里 `capped(...)`），启动必须自己把「缺文件」当成失败，不能只看 `blocked` |
| `phase=backfilled`，源表水线 ≤ `migrated_at` 且三表行数等于 meta 的 `tasks_n` / `subagent_n` / `routine_n` | 打跳过日志，继续 start | 不 `BEGIN`，不备份，不补插，不重跑步骤 5 | 切换之后新代码不再写旧表，步骤 5 对旧表永远是同一张快照，每次重跑没有新信息。每次 apply 至少要读完全部源行并开写事务；委派说明里的副本 apply 是 1251ms，生产只许按作业单 §3 测，不许假设「跳过也差不多」。在途检查若每次都做，`sleeping` / `waiting` 的定时会让普通重启 exit 3，服务再也起不来 |
| `phase=backfilled`，但源表时间新于 `migrated_at`，或行数对不上 | exit 5，不 listen | **不补插** | 补插只插入新 id（`:544` 的 `DO NOTHING`）。旧代码在回滚期间 UPDATE 过的 status / `failure_reason` / `resume_round` 不会进 `work_items`。补完就 listen，看板是迁移当时的旧状态，而且 `inserted>0` 会刷新 `migrated_at`（`:597-605`），把 cleanup 的新行闸冲掉。要恢复就停进程，按作业单 §4 换回窗口前的 `bot.db`，或先停机做一次人工对过的修复。不要在启动路径里「尽量补上」 |
| `phase=cleaned` | 打日志，返回 | 不碰旧表名 | 表已经不在。`backfillWorkItems` 对 cleaned 本来就是空操作（`:489`） |

水线的比较对象与 CLI cleanup 同一套：`tasks.updated_at`、`subagent_runs.updated_at`、运行行的 `COALESCE(completed_at, started_at)`，对 `work_ledger_meta.migrated_at`。再加三个 `COUNT(*)` 对 meta 里的三个整数。只读，不写。

【事实】这比规格步骤 6「每次 listen 前再跑步骤 5」窄。窄的理由：步骤 5 比的是旧表；读写一旦切到 `work_items`，旧表是冻结快照，重复对账查不出新写入。查得出的只有「有人又跑了旧代码」，而那种情况补插修不好，所以改成拒绝启动。CLI `--apply` 的补插行为不改（演练和人工修复仍用它）。

【建议】`BotDb.migrate()` 在 `phase=cleaned` 时禁止再执行会碰这三张表的语句。`CREATE TABLE IF NOT EXISTS tasks` 在表已被 DROP 之后会把空表建回来；`migrateCollaborationV2`（`db.ts:630`）发现没有 `task_conversation_id` 就会 `ALTER TABLE tasks`（`:635`），表不存在时这条会抛，进程死在构造函数里，比 `bootWorkItems` 更早，exit 码还不是 5。`phase=backfilled` 时三张表还在，今天的 `CREATE IF NOT EXISTS` 是空操作，可以留着。

## 3. 读路径

### 3.1 先补的列（否则下面的 SQL 无列可读）

【事实】`tasks` 有 `failure_reason`、`resume_round`（`db.ts:272-273`，写入在 `:776-785`，`claimTaskContinue` 的条件在 `:828-836`）。`scheduled_task_runs` 有 `scheduled_at`、`skip_reason`、`woken_at`（`:366-370`），槽位唯一索引在 `:575-576`。`work_items` 的 DDL（规格 §1，`work-items-write.ts:133` 一带）和 `mapTaskToWorkItem` / `mapScheduledRunToWorkItem`（`work-items-map.ts:342`、`:449`）都没有这些字段。`grep` 两份 map/write/verify，没有 `failure_reason` / `resume_round`。

【建议】在 `work_items` 上加列，不塞 `meta`（`claim` 和槽位索引都要写在 SQL 里；规格把 `priority` / `schedule_id` 升成真实列是同一条理由）：

```sql
-- 已有表：PRAGMA table_info 缺了再 ALTER，默认值只用于「演练库已经按旧 DDL apply 过」
ALTER TABLE work_items ADD COLUMN failure_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE work_items ADD COLUMN resume_round INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_items ADD COLUMN scheduled_at INTEGER;
ALTER TABLE work_items ADD COLUMN skip_reason TEXT;
ALTER TABLE work_items ADD COLUMN woken_at INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS idx_work_items_routine_slot
  ON work_items(schedule_id, scheduled_at)
  WHERE kind = 'routine_run' AND scheduled_at IS NOT NULL;
```

新库直接写进 `CREATE TABLE`，不要只靠 ALTER。回填必须从源行**抄**这五列，不能靠默认值：生产第一次启动就要带上历史的 `resume_round` / `failure_reason` / 槽位。`skip_reason` 只允许 `overlap` / `restart-miss` / NULL，与 `toScheduledTaskRun`（`db.ts:1965` 一带）一致。

【建议】`depth` 不加列（规格 §2：对完即弃）。读出 `BoardTask` 时顺着 `parent_work_id` 数边，上限 100（与步骤 5 的环上限相同）。超过或成环：日志写明 id，`depth` 用已经数到的步数，读路径不要抛（抛了看板打不开）。历史 depth 对不上仍只进步骤 5 的报告，不挡启动。

【建议】谁是执行会话：`COALESCE(session_conversation_id, executor_dm_id)`，且 `kind='assignment'`。这等于今天的 `COALESCE(NULLIF(task_conversation_id, ''), conversation_id)`（`db.ts:73`），除了规格 §7 第 10 条已经接受的「非 DM 重复会话被收成 NULL」。那种子集生产副本演练时不存在；读路径不再把它们还原成原来的会话 id。

【建议】加 `idx_work_items_executor_dm_id` ON `work_items(executor_dm_id) WHERE kind='assignment'`。`whoIs` 的 `taskByConversation`（`db.ts:215`）会按 DM 查，现有索引没有这一列。这是热路径，不是预建。

### 3.2 必须改的读点

反向映射是新代码（`work-items-read.ts`）。`work-items-map.ts` 不改方向，只加五列的正向抄写。`BoardTask` / `SubagentRun` / `ScheduledTaskRun` 的字段名保持不变，所以调用方不用改。

列对应（assignment ← `work_items`）：

| 现在的字段 | 改读 |
|---|---|
| `id` / `title` / `spec` / `status` / `progress` / `result` / `error` / `turns` / `cost` / `priority` | 同名 |
| `fromBotId` | `owner_bot_id` |
| `toBotId` | `executor_bot_id` |
| `fromConversationId` | `origin_conversation_id` |
| `conversationId` | `executor_dm_id` |
| `taskConversationId` | `session_conversation_id`（NULL 就 NULL，不要填回 DM） |
| `runtimeTaskId` | `runtime_task_id` |
| `pendingChange` 那一列 | `pending_change_id` |
| `createdAt` / `updatedAt` / `completedAt` | 同名 |
| `failureReason` / `resumeRound` | 新列 |
| `depth` | 数 `parent_work_id`，不读列 |

分身：`bot_id` ← `owner_bot_id`（与 `executor_bot_id` 相同），`parent_conversation_id` ← `origin_conversation_id`，`subagent_conversation_id` ← `session_conversation_id`，`continue_of` / `round` 同名。

定时运行：`schedule_id`、`bot_id` ← `owner_bot_id`，`trigger` ← `json_extract(meta,'$.trigger')`，`worker_conversation_id` ← `session_conversation_id`，`started_at` / `completed_at` / `notified_at` ← `started_at` / `completed_at` / `delivered_at`，外加三列新字段。`title` 仍 JOIN `scheduled_tasks`（计划表不搬，规格 §2）。

| 方法 | 现在 | 改成 |
|---|---|---|
| `taskQuerySql` / `listTasks` | `db.ts:145-178`，`FROM tasks` | `FROM work_items WHERE kind='assignment'`。`botId` → `executor_bot_id = ? OR owner_bot_id = ?`；`fromBotId` → `owner_bot_id`；`fromConversationId` → `origin_conversation_id`；`executionConversationId` → `COALESCE(session_conversation_id, executor_dm_id) = ?`；`taskConversationId` → `session_conversation_id = ?`；`status` / `created_at` 区间不变。排序仍是 `created_at DESC` |
| `TASK_BY_CONVERSATION_SQL` | `db.ts:215` | `kind='assignment' AND (executor_dm_id = ? OR session_conversation_id = ?) ORDER BY created_at DESC LIMIT 1` |
| `getTask` | `db.ts:862` | `id = ? AND kind='assignment'` |
| `tasksByRuntimeId` | `db.ts:869` | `kind='assignment' AND runtime_task_id = ?` |
| `countRunning` | `db.ts:899` | `kind='assignment' AND executor_bot_id = ? AND status IN ('queued','running')`。索引 `idx_work_items_executor_bot_id_status` 已经有 |
| `recentWorkDigest` | `db.ts:911` | 同上的 bot + `status NOT IN ('queued','running')`，`ORDER BY COALESCE(completed_at, updated_at) DESC`。不新加索引（今天的 `tasks` 查询也没有按完成时间的索引） |
| `pendingChange` | `db.ts:850` | `pending_change_id`，`kind='assignment'` |
| `subagentQuerySql` / `listSubagents` | `db.ts:183-207` | `kind='subagent'`。`botId` → `executor_bot_id`；`parentConversationId` → `origin_conversation_id`；`subagentConversationId` → `session_conversation_id` |
| `SUBAGENT_BY_CONVERSATION_SQL` | `db.ts:219` | `kind='subagent' AND session_conversation_id = ?` |
| `getSubagent` | `db.ts:971` | `id=? AND kind='subagent'` |
| `subagentContinuedBy` | `db.ts:999` | `kind='subagent' AND continue_of = ? ORDER BY created_at DESC LIMIT 1` |
| `countRunningSubagents` | `db.ts:1006` | `kind='subagent' AND executor_bot_id = ? AND status IN ('queued','running')` |
| `referencedConversationIds` | `db.ts:1025-1040` | assignment 取 `executor_dm_id` 与 `session_conversation_id`；subagent 取 `session_conversation_id`；routine 取 `session_conversation_id`，`ORDER BY started_at DESC, id DESC LIMIT ?`（今天的上限参数留着） |
| `countInFlightWork` | `db.ts:496-501` | 前两个 COUNT 改到 `work_items` 的 assignment / subagent，状态仍是 `queued`/`running`。**第三个不要改**：它数的是 `scheduled_tasks.running_run_id IS NOT NULL`，不是运行表 |
| `SCHEDULED_RUN_BY_WORKER_SQL` | `db.ts:223` | `kind='routine_run' AND session_conversation_id = ? ORDER BY started_at DESC, id DESC LIMIT 1` |
| `getScheduledTaskRun` | `db.ts:1538` | `id=? AND kind='routine_run'` |
| `scheduledRunBySlot` | `db.ts:1464` | `kind='routine_run' AND schedule_id=? AND scheduled_at=?` |
| `listScheduledTaskRuns` | `db.ts:1557-1580` | `FROM work_items` 加 `kind='routine_run'`。D157 的真实行 / `skipped` 分池、`COALESCE(scheduled_at, started_at)` 排序原样保留，只换表 |
| `readLedger`（升级在途的名字） | `src/cli/upgrade-guard.ts:343-357` | 三句改读 `work_items`，`title` 对 routine 仍 `LEFT JOIN scheduled_tasks`。读失败今天已经降级成「只有 harness id、没有名字」（`:368-371`），不是闸门；仍要改，否则步骤 7 之后这三句一直打在不存在的表上 |

`taskConversationId` 过滤不再命中「会话被收成 NULL」的历史行。按 DM 找要用 `executionConversationId`。`parent-terminal.ts` 用的是工单会话 id，走 `session_conversation_id`，不受这条影响。

### 3.3 留着不动

【事实】这些不读旧三表，本轮不改：

- `scheduled_tasks` 的计划 CRUD（`db.ts` 里 `upsertScheduledTask` / `listDueScheduledTasks` / `running_run_id` 等）。删计划时连带删运行行的那两句 **要改**（`:1367`、`:1373`），计划行本身不改。
- `approvals`、`audit`、`work_decisions`、`work_progress_rate`、`skill_events`。
- `runtime.db`、会话、记忆库。
- `migrateCollaborationV2` 里对**旧表**的一次性 `INSERT/DELETE/UPDATE`（`db.ts:687-711`）。它必须留在 `bootWorkItems` **之前**（构造函数里），这样回填看到的是 v2 之后的行。`phase=cleaned` 时整段跳过，见 §2。

【建议】`src/runtime/work.ts` 不改 SQL。`:810` 那行注释可以在接线 PR 里删掉或改成「已切」，不是行为。

### 3.4 可以独立合并的读映射 PR

【建议】`work-items-read.ts` 只做纯函数和 SQL 字符串，加上 round-trip 测试。不改 `BotDb`。它单独进 master 没有行为变化。见工单 B。

## 4. 写路径

【建议】**读写同进。** 同一发布 tag 里，`BotDb` 的写方法改指向 `work_items`，读方法同时改。不双写。旧三表在步骤 7 之前留着，但新进程不再 `INSERT` / `UPDATE` 它们。

不要分两个 tag 的理由：

- 只切读：新派的工单在旧表，看板读新表，用户看到「派了但列表没有」。数据还在旧表，补插能把**新 id** 找回来，更新仍不行。
- 只切写：新行只在 `work_items`，看板仍读旧表，新工单不可见，旧工单状态不再变。数据在新表，这时恢复窗口前备份会丢掉这些新行。
- 双写：规格 `:5` 明确不做。两表一旦分歧，没有第三份真相。

【事实】回填插入是 `ON CONFLICT(id) DO NOTHING`（`work-items-write.ts:544-546`）。`upsertTask` 今天是 `ON CONFLICT DO UPDATE`（`db.ts:782-785`）。混用会让「继续 / 改进度 / 收口」静默不生效。

【建议】新模块 `work-items-mutate.ts`，由 `BotDb` 调用。语义对齐今天的方法，不是对齐回填：

| 方法 | 现在 | 改成 |
|---|---|---|
| `upsertTask` | `db.ts:771` | `INSERT INTO work_items … ON CONFLICT(id) DO UPDATE` 可变列。`kind` 固定 `assignment`。`parent_work_id` 在写入时用与 `resolveWorkItemParents` 相同的规则填（来源会话 = 另一行的 `session_conversation_id`），不要等下次启动重算。`continue_of` 工单没有这列来源，写 NULL。`failure_reason` / `resume_round` 参加 UPDATE |
| `claimTaskContinue` | `db.ts:825` | 同一条 `UPDATE … WHERE id=? AND kind='assignment' AND status='failed' AND failure_reason='turn_limit' RETURNING resume_round`。仍是「改 0 行 = 没抢到」 |
| `setPendingChange` | `db.ts:857` | `UPDATE work_items SET pending_change_id=? WHERE id=? AND kind='assignment'` |
| `upsertSubagent` | `db.ts:929` | `kind='subagent'`。`continue_of` / `round` 仍只在 INSERT 写，UPDATE 不改（`db.ts:930` 的注释，D149） |
| `upsertScheduledTaskRun` | `db.ts:1378` | `kind='routine_run'`，`meta` 只放 `trigger`，`delivered_at` = `notified_at`，`created_at` 首插用 `started_at`，UPDATE 不要把 `created_at` 改掉。`scheduled_at` / `skip_reason` / `woken_at` 参加 UPDATE |
| `insertScheduledTaskRunIfSlotFree` | `db.ts:1430` | `INSERT … ON CONFLICT DO NOTHING`，冲突目标是部分唯一索引 `idx_work_items_routine_slot`，不是主键。主键冲突仍要失败（那是 id 撞了，不是槽位） |
| `claimScheduledRunSlot` | `db.ts:1478` | 事务结构不动：先按槽位读，再插运行行，再 `UPDATE scheduled_tasks`。删的是 `work_items` 里那条运行，不是 `scheduled_task_runs`。`scheduled_tasks` 的 UPDATE 留在原表 |
| `pruneScheduledTaskRuns` | `db.ts:1742` | 两个 `DELETE` 改到 `work_items` 且 `kind='routine_run'`，分池条件与排序不改（D157） |
| `deleteScheduledTask` / `ByBot` 里删运行 | `db.ts:1367`、`:1373` | `DELETE FROM work_items WHERE kind='routine_run' AND schedule_id=?` / `executor_bot_id=?` |

【建议】`work.ts`、`scheduler.ts`、`assignment.ts`、`subagent.ts` 继续调用 `db.upsertTask` 这些名字。接线 PR 只改 `BotDb` 方法体。这样写路径和读路径天然在同一个 PR，不会出现「写 PR 先合并、读 PR 还没来」。

回填模块要同时学会抄五列（工单 A）。否则切换日那一次启动会把历史 `resume_round` 写成 0，撞轮次继续的次数从 0 再计。

## 5. 失败与半态

下面「新写入」指切换之后通过 `BotDb` 写下的工单 / 分身 / 定时运行。窗口当天作业单禁止派新单（规格风险第 7 条）。

| 半态 | 用户看到什么 | 怎么回滚 | 丢不丢 |
|---|---|---|---|
| 步骤 1 或 2 失败（exit 3 / 备份失败 exit 5） | 进程没起来，`/health` 不通。库还是启动前那样 | 不用动库。查在途或磁盘后重新启动。窗口里则按作业单中止，不要 `start` | 不丢。还没写 `work_items` |
| `backfill` 事务中被杀、或步骤 5 抛错 | 没 `listen`。日志有 `exit=4` 或进程直接没了 | 连接断开则 SQLite 回滚未提交事务（写层 `catch` 里也 `ROLLBACK`，`work-items-write.ts:626-628`）。确认没有 `work_ledger_meta` 再启动；有半截表无 phase 则 exit 5，按日志 DROP 新表或换备份，**不要**让启动自己补插 | 不丢旧三表。新表要么不在，要么被 ROLLBACK |
| COMMIT 成功，listen 之前被杀 | 服务没起来。库里 `phase=backfilled`，旧三表还在，没有新写入 | 再启动走跳过路径，然后 `listen`。若要放弃这次切换：停住，DROP `work_items` 与 `work_ledger_meta`，或按作业单 §4 换 `$KEEP` 的 `bot.db`，再起旧代码 | 不丢。两份是同一批历史行 |
| 迁移提交了，读路径有 bug（父链、DM 收成 NULL 的行、depth、五列没抄） | 看板打得开但内容错：父错、继续按钮不见、定时槽位重跑、depth 不对。`/health` 可以仍是 200 | **窗口内还没有新写入**：停进程，作业单 §4 换回 `$KEEP`（或 DROP 两张新表后起旧代码）。**已经有新写入**：不要 DROP 新表，也不要换备份（新行只在 `work_items`）。停写，向前修读路径 | 行还在。换备份会丢掉切换之后的新写入。读 bug 本身不删行 |
| 读切了、写没切 | 看板停在迁移快照。新派的工单不出现，旧工单状态不变。旧三表仍在涨 | 不要 DROP 新表，不要换备份（除非接受丢掉「只存在于旧表」的那几条——它们还在旧表，换备份才会丢）。把写路径补上同一版，然后**停机**用 CLI `--apply` 补插新 id。补插修不了已经 UPDATE 过的旧行；那些行以旧表为准手工对，或直接换 `$KEEP` 并接受丢失窗口之后的派单 | 行在旧表。不换备份就不丢。带病继续跑会让两表更分 |
| 写切了、读没切 | 看板不显示新工单，旧行状态冻在切换前。新数据在 `work_items` | 不要换 `$KEEP`（新行会没）。把读路径补上。旧表可以忽略 | 不丢，只是看不见，直到读路径修好 |
| 双写（本方案不做） | 两表迟早不一致，无法知道哪边是对的 | 没有自动合并 | 看起来没丢，实际上无法判断该留哪边 |
| 源表水线变新之后仍启动 | 若错误地补插再 listen：新 id 出现，被旧代码改过状态的旧 id 仍是迁移时的样子；`migrated_at` 被刷新，以后的 cleanup 闸失效 | 本方案是 exit 5 不 listen。人按作业单 §4 换 `$KEEP`，或停机后单独做修复再启动 | 拒绝启动则不丢。错误地补插也不删行，但状态是错的，闸被冲掉 |
| 步骤 7 之后才发现要退回旧版 | 旧代码 `CREATE TABLE IF NOT EXISTS` 建出空三表，看板像没有工单（规格 §4） | **不能**在库内撤销。只能用 cleanup 之前的备份换 `bot.db`，并确认旁边没有 `-wal`/`-shm`。本篇不把步骤 7 放进启动 | 切换之后、备份之后的新行，换备份就没了。这是规格写明的唯一不可回滚点 |

【建议】窗口内探活失败：人执行作业单 §4，不要等 D138。D138 只有 `runUpgrade()` 会自动换备份。

## 6. 验收

### 6.1 已有的 14 条

【事实】演练 14 条在规格 §5 和 runbook，针对 CLI `--dry-run` / `--apply`，不启动读写切换后的进程。委派说明写副本演练 14/14 通过。本篇不重跑，也不改判据。五列补上之后，CLI 的「行数相等 / id `EXCEPT` 为空 / status 分组一致」仍然适用（多出来的列不改变行数）。要在补列的 PR 上把「五列与源表一致」加进 `work-items-verify.ts` 的报告；不一致则步骤 5 失败（exit 4），不要只写进报告。`depth` 对不上仍只报告、不失败（规格步骤 5 第 5 条）。

### 6.2 副本上要新增的判据

用临时目录或**新解开**的副本。不要写 `/home/ubuntu/pi-bot-rehearse-data/`（金样本只读，CLI 也会拒）。不要用 3210 / 3211 / 3212。端口从 3213 起取第一个空闲。

| # | 怎么做 | 通过 |
|---|---|---|
| N1 | 空 `bot.db`（只有 `migrate()` 建的空表）调用 `bootWorkItems` | `phase=backfilled`，三行计数 0，无 `backups/` 新文件，不读 `runtime.db` |
| N2 | 有旧行、无 `runtime.db` | exit 3，无 `work_ledger_meta` |
| N3 | 有旧行、harness 有非终态 | exit 3，库无新表 |
| N4 | 有旧行、在途为空 | exit 路径成功；日志含 `未做步骤 7`；`failure_reason` / `resume_round` / `scheduled_at` / `skip_reason` / `woken_at` 与源行一致（抽 `turn_limit` 与一个有 `scheduled_at` 的 skipped） |
| N5 | N4 之后再调用一次 | meta 的 `migrated_at` 不变，`work_items` 行数不变，不新做一套备份 |
| N6 | N4 的库上把某条 `tasks.updated_at` 改到比 `migrated_at` 大（测试里改，不改生产） | 第二次 boot exit 5，`work_items` 该行 status 不变 |
| N7 | 表在、删掉 meta 行 | exit 5，不插入 |
| N8 | `upsertTask` / `upsertSubagent` / `upsertScheduledTaskRun` 各一次 | 旧三表行数不变；`work_items` 对应 kind +1；再 upsert 同一 id 是 UPDATE（`updated_at` 变），不是 DO NOTHING |
| N9 | 同一 `(schedule_id, scheduled_at)` 插两次 | 第二次插不进；`claimScheduledRunSlot` 返回没抢到 |
| N10 | `claimTaskContinue` 对 `failure_reason='turn_limit'` 的行 | `resume_round` +1 且只有一行被改；第二次 changes=0 |
| N11 | `phase=cleaned`（副本上 `--cleanup` 之后）再构造 `BotDb` | `sqlite_master` 里没有空的 `tasks` / `subagent_runs` / `scheduled_task_runs`；进程不在 `ALTER TABLE tasks` 抛 |
| N12 | 副本上 `PI_BOT_DATA` 指向副本、`PI_BOT_PORT` 为空闲端口，起进程 | `GET /health` 200 且 `status=ok`；日志有 `未做步骤 7`；再停掉。这是窗口前的彩排，不是窗口本身 |

N12 的秒数只记录，不设门槛（规格 §5）。墙钟测法用作业单 §3，不把 1251ms 写进断言。

### 6.3 必须留到停机窗口

【建议】下面几条依赖生产进程、journald 和 Dave 眼前的看板，副本代替不了。判据原文在作业单 §2 末尾，这里不另写一套：

- `systemctl --user start` 之后的那一次日志里有 `未做步骤 7`（`grep c1f2`）。
- `GET /health` 的 `status=ok`（窗口里的那一次，不是 N12 的副本）。
- 五张表都在：旧三表 + `work_items` + `work_ledger_meta`，`phase=backfilled`。
- 打开一个**窗口前就有**的工单，看板不是 0。是 0 走作业单 §4。
- 窗口内不派新单。所以「旧表冻结」用 N8 在副本上证明，不要在生产上派一单来证明。

探活失败不会自动回滚（§1.2）。窗口内失败一律人走作业单 §4。

## 7. 工单

四张同一天派。文件不重叠，谁先合都行。接线工单当天就能改 `db.ts`，不要写「等 A/B/C 收口」。它本地按下面的签名调用；推上去之前 rebase 到已含三份模块的 master，CI 才要求全绿。rebase 是推 PR 前的动作，不是开工条件。

签名（接线按这个 import，名字不要各写各的）：

```ts
export class WorkItemsBootError extends Error {
  readonly exitCode: 3 | 4 | 5;
}
export function bootWorkItems(db: DatabaseSync, opts: { dataDir: string; log?: (line: string) => void }): void;

export function readAssignment(row: WorkItemRow): BoardTask;
export function readSubagent(row: WorkItemRow): SubagentRun;
export function readRoutineRun(row: WorkItemRow, title: string): ScheduledTaskRun;
export function assignmentListSql(filter: TaskQuery): SqlQuery;
export function subagentListSql(filter: SubagentQuery): SqlQuery;

export function upsertAssignment(db: DatabaseSync, task: BoardTask): void;
export function claimAssignmentContinue(db: DatabaseSync, taskId: string, now: number): { claimed: boolean; round: number };
export function upsertSubagentRow(db: DatabaseSync, run: SubagentRun): void;
export function upsertRoutineRow(db: DatabaseSync, run: ScheduledTaskRun): boolean;
export function pruneRoutineRows(db: DatabaseSync, keepPerSchedule: number): number;
```

`WorkItemRow` 就是规格 §1 的列加 §3.1 的五列。放在 `work-items-read.ts` 里导出，写模块从那里 import 类型（只 import 类型，不产生运行依赖）。

### A. 启动闸门 + 回填五列

- 改：`src/runtime/work-items-boot.ts`（新）、`src/runtime/work-items-write.ts` 的 DDL / ALTER、`src/runtime/work-items-map.ts` 的正向抄写、`src/runtime/work-items-verify.ts` 加五列一致性（失败则对账失败）、`test/work-items-boot.test.ts`（新）。
- 不改：`server.ts`、`platform.ts`、`db.ts` 的方法体、`BotDb.migrate()`。
- 行为：master 上没人调用 `bootWorkItems`，生产不变。
- 门禁：N1–N7；已有 `test/workitems-*.test.ts` 仍绿；`npm run typecheck && npm test`。不跑 `check:web` 也可以，但 PR 门禁以仓库 CI 为准。
- 数据：临时库。拒绝把测试指向 `~/.pi-bot`、`/home/duwei/.pi-bot`、`pi-bot-dev-data`、`pi-bot-rehearse-data`。

### B. 读映射

- 改：`src/runtime/work-items-read.ts`（新）、`test/work-items-read.test.ts`（新）。
- 不改：`db.ts`、map 的写方向（五列若 A 还没合，测试里自己 `CREATE TABLE` 用 §3.1 的 DDL，不要阻塞）。
- 门禁：`mapTaskToWorkItem` → `readAssignment` 在「会话等于 DM」时 `taskConversationId === null`、`conversationId` 仍是 DM、`depth` 由父链得到；`failure_reason` / `resume_round` 往返；`execution` SQL 对 DM 与专属会话各命中一次；分身 `continue_of`；routine 的 `trigger` / `scheduled_at` / `notified_at`。不打开生产库。

### C. 写语句

- 改：`src/runtime/work-items-mutate.ts`（新）、`test/work-items-mutate.test.ts`（新）。
- 不改：`BotDb` 方法体。
- 门禁：N8、N9、N10 的库级断言（直接调 mutate，不经 `BotDb`）；`upsert` 同一 id 第二次是 UPDATE；分身 UPDATE 不改 `continue_of`；槽位冲突不插第二行；prune 仍是两池各留 50（用小数字注入 `keep`，断言分池，不要抄生产行数）。

### D. 接线

- 改：`src/db.ts`（方法体 + `migrate()` 在 `phase=cleaned` 时跳过三表）、`src/runtime/platform.ts`（`start()` 锁之后调用）、`src/server.ts`（接住 `WorkItemsBootError`）、`src/cli/upgrade-guard.ts` 的 `readLedger`、被旧 SQL 绑死的测试。
- 不改：`work.ts` / `scheduler.ts` / `assignment.ts` / `subagent.ts` 的调用方式；不调用 `dropLegacyTables`；不给 `runMigrate` 加「允许生产目录」开关。
- 门禁：N8 经 `BotDb` 再做一遍（旧表行数不变）；N11；N12 写在 PR 说明里由人在副本上跑一次，CI 不负责起 HTTP。`grep -n "FROM tasks\\|INTO tasks\\|FROM subagent_runs\\|FROM scheduled_task_runs" src test` 的剩余命中只允许：`migrate()` 的建表与 v2 一次性搬迁、`work-items-*` 回填、CLI、以及 `phase=cleaned` 时不会走到的分支。出现在 `upsert*` / `list*` / `get*` 里就是没切完。
- 发布：只有 D 进了的 tag 才能拿去停机窗口。A/B/C 单独在 master 上时，生产行为与今天相同。

## 8. 已经定的，和要你开口才会改的

【建议】已经按 D161 定死，不是二选一：

- 启动不调用 `runMigrate`，因为目录拒绝会挡生产库。
- 平常重启不补插；水线变脏就 exit 5，不 listen。
- 读写同一 tag，不双写。
- 五列加进 `work_items`，`depth` 不加。
- 步骤 7 不进启动。

若要改成「水线变脏也补插后 listen」：先改本篇和 D161，再开工单 D。补插修不了已有行的 UPDATE，这个事实不会因为拍板而消失。

## 9. 本篇自己的回滚

本文档和 D161 没有迁移、没有配置。回滚是 `git revert` 对应 PR。不要在 revert 文档时去动任何 `bot.db`。
