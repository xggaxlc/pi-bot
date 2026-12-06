# 数据模型

`PI_BOT_DATA` 下的三库、entry kinds、任务与分身表。从改写前的 AGENTS（项目速览、entry kinds、sqlite / uploads / workspace）迁出。行为不变量在 [`collab.md`](collab.md)，打开 sqlite 的红线在仓库根 `AGENTS.md`。

## 三库分工

数据目录默认 `~/.pi-bot`，测试和开发实例必须换目录（`PI_BOT_TEST=1` 指到生产目录会直接退出）。路径定义在 `src/config.ts` 的 `PATHS`。

| 文件 | 谁打开 | 放什么 | 能不能当缓存删 |
|---|---|---|---|
| `runtime.db` | **只有 pi-durable**。业务代码不要 `openDb()`，也不要 `new DatabaseSync` | 会话、entry、harness 任务、inbox。进程内一份 | 不能。它是对话日志 |
| `bot.db` | `src/util/db.ts` 的 `openDb()` | 看板、审批、审计、定时任务、分身跑次。见下表 | 不能。删表等于丢工单 |
| `memory.db` | 同样走 `openDb()` | 记忆镜像、变更日志、L2 召回索引。可重建 | 重建可以，当唯一副本不行。现状见 [`../memory-system.md`](../memory-system.md) |

同目录还有不是库的状态：`settings.yaml`、`groups.yaml`、`environments.yaml`、`bots/<id>/bot.yaml`、`USER.md`。旧版本留下的 `workspaces/` 目录不再被读取（D268），留作回滚参考、不自动删。`groups.yaml` 只是侧栏分组，**没有 team 层**。

三个由后台任务维护的目录（D152，详见 [`../backups.md`](../backups.md)）：

| 目录 | 放什么 | 保留 |
|---|---|---|
| `backups/` | 升级前备份（`pi-bot update`） | 5 份 |
| `backups/daily/` | 每日备份：`bot` / `memory` / `runtime` 三个 `.db` + `bots-<stamp>.tar` | **7 份且 7 天**，整份删 |
| `backups/daily-state.json` | 每日备份最近一轮结果（`ok` / `note` / `includesUploads`），写在 `daily/` 外 | 单文件覆盖；`pruneBackups` 按 stamp 匹配，不会误删它 |
| `backups/retention/` | 物理删 `work_items_trash` 之前的 `bot.db`（D176） | 2 份，按份数留 |
| `trash/` | 删掉的 Bot，目录名 `<id>--<stamp>` | 7 天，按名字里的 stamp 计 |

三个 `backups` 目录**不能合并**：`pruneBackups()` 按 stamp 扫它拿到的整个目录，写在一起三套保留策略会互相删。`trash/` 里的 Bot 就不是 Bot 了：`listBots()` 不读它，搬回来（`POST /api/trash/<dirname>/restore`）才重新出现；未完成工单和定时任务行在删除时已经结算 / 删掉，搬不回来。

**打开方式（M-a / D135）。** `openDb()` 统一设 `journal_mode=WAL`、`busy_timeout=5000`（`BUSY_TIMEOUT_MS`）、`foreign_keys=ON`，以及三个热路径设置（T1）：`synchronous=NORMAL`（SQLite 默认是 `FULL`，WAL 下每次提交都 fsync —— 具体丢什么见 `src/util/db.ts` 的 `SYNCHRONOUS_NORMAL`）、`temp_store=MEMORY`、`cache_size=-16000`（16 MiB，默认只有 2 MiB）。三者都是**每连接**属性，只读连接同样设置，只有 `journal_mode` 留给写连接。只读调用传 `readOnly: true` 或 `file:...?mode=ro`，那种连接不碰 `journal_mode`、不建目录。测试要缩短忙等就传 `openDb(file, { busyTimeoutMs: 300 })`。**备份不能 `copyFileSync`**（WAL 下还要 `-wal`/`-shm`，拷一半是一个看起来合法的坏文件），用 `VACUUM INTO` 或 sqlite 的 backup；`VACUUM INTO` + `integrity_check` 在**子进程**里跑（G-36 / D156，否则 164MB 的库会把主线程停 899ms）。`runtime.db` 例外：pi-durable 自己打开，升级备份同样不能按普通文件拷。

**语句缓存（T2）。** `node:sqlite` 没有连接级 statement cache：每次 `db.prepare(sql)` 都重新解析和规划。热表上的同几条 SQL 因此每次调用都重编译一遍——实测 10 000 次 `prepare`+`run` 是「只 prepare 一次」的近两倍。`src/util/db.ts` 的 `cachedPrepare(db, sql)` 按「连接 → SQL 文本」缓存**编译结果**，不缓存结果、不缓存绑定值：参数还是每次 bind，`.run()`/`.get()`/`.all()` 语义不变。

作用域的硬边界：key 是 `DatabaseSync` 对象本身，`close()` 会 finalize 所有语句（缓存里留着的那条再用就抛 `statement has been finalized`），`WeakMap` 让缓存跟着连接一起消失，也不会拖住数据库。**只切了逐次调用的热路径**（`work_items` / `receipts` / `thread_index` / `memory_docs` / `chunks`）；每次拼出不同 SQL 的查询（`SELECT ... ${where.join(' AND ')}`）不要套——文本每次都变，只是往 map 里塞垃圾。DDL 不需要失效：schema cookie 变了 SQLite 下一步会自己重编译（`VACUUM`、`DROP` 后再建同名表都实测过）。

**`/health` 的探针不借应用连接**（G-34 / D156）：`BotDb.probeHealth()` 自己开一条短连接，`busy_timeout = 250ms`、整次预算 300ms，超了归 `busy`。借应用连接就是 5000ms 的忙等，`node:sqlite` 又是同步的 —— 实测写锁被占时 `/health` 要 5028ms，事件循环一起冻住。

## `bot.db` 表

列以 `src/db/schema.ts` 的 `CREATE TABLE` 为准（`src/db.ts` 为外观与重导出）。这里只记分工，不抄每一列。

| 表 | 一行是什么 | 不要做的事 |
|---|---|---|
| `tasks` | 一张跨 Bot 工单。`conversation_id` 是执行方 DM；`task_conversation_id` 是工单自己的会话 | 不要把 `conversation_id` 指到工单会话或分身会话。不要加回 `worker_conversation_id` |
| `subagent_runs` | 一次私有分身。`id` 以 `sa` 开头。`parent_conversation_id` 是父会话，`subagent_conversation_id` 是分身会话；`continue_of` / `round` 是续用链（D149） | 不要把它投影成看板行 |
| `scheduled_tasks` / `scheduled_task_runs` | 定时计划，以及一次运行。运行行上的 `worker_conversation_id` 是 `sched:` 会话；`scheduled_at` 是这次认领的槽位（幂等键） | 不要把这个字段抄回 `tasks`；不要用 `requestId` 当槽位幂等键 |
| `approvals` | 一次工具审批 | — |
| `audit` | 追加的审计行 | 不要为了「改决定」去更新旧行 |
| `skill_events` | 一次 `skill_save`（K-d / D159）：`op`（目前只有 `save`）、`overwrite`、`conversation_id`、`summary`（≤200 字，**不含正文**） | 不要往 `summary` 或新列里存技能正文 / helper 文件；技能文件本身在 `bots/<id>/skills/`，这里只是日志 |

热路径索引（C1-a / D137）在 `createHotPathIndexes()`，一条查询一个索引，名字 `idx_<table>_<columns>`。旧名字（`tasks_status` 等）留着，不为改名重建生产索引。

协作 v2 迁移（D131）：旧库里的自跑（`from = to`）一次性抄进 `subagent_runs` 再丢掉 worker 列。新库直接就有 `task_conversation_id` 和 `subagent_runs`。

决定卡与进展限频（D148）两张表：`work_decisions`（主键是 `app.work-progress` 的 entry id，带 `work_id` / `parent_conversation_id` / `asker_conversation_id` / `closed_reason` / 答案三列，索引 `work_id`）、`work_progress_rate`（`bucket` 主键 = `<目标会话 id>:<工作键>`，`last_at`）。entry 自己不能改，所以答案存在行上、读时投影。`closed_reason` 只有两种值会落库：`superseded`（同一项工作又挂了一张新卡）与 `answered_by_text`（用户在卡片所在会话里直接发了消息，D239）；其余关闭原因（`stopped` / `completed` / `failed` / `timeout`）按工作行状态现算，不写库。

`subagent_runs.continue_of` / `round`（D149）：续用轮的行指向前一轮，`round` 从 1 起，所以一条分身会话的轮次是一条链（不是树，也不 fork）。只加列，`round INTEGER NOT NULL DEFAULT 1` —— 旧行读作 `round = 1` / `continue_of = NULL`，不回填；`upsertSubagent` 的 `ON CONFLICT DO UPDATE` **不改**这两列。回滚不 `DROP COLUMN`（旧代码不读它们）。

定时投递与槽位（S-a / S-b，D151）：`scheduled_tasks.deliver TEXT NOT NULL DEFAULT 'wake'`（`'card' | 'wake'`；`create()` 写 `card`，旧行因此保持 wake）；`scheduled_task_runs` 加 `scheduled_at INTEGER`（认领的 `next_run_at`，手动触发为 `NULL`）、`skip_reason TEXT`（只有 `skipped` 才有值：`'overlap' | 'restart-miss'`）、`woken_at INTEGER`（叫醒 input 被接收的时间）。幂等键是 `(schedule_id, scheduled_at)`，靠部分唯一索引 `idx_scheduled_task_runs_slot ON (schedule_id, scheduled_at) WHERE scheduled_at IS NOT NULL` 落地（`INSERT OR IGNORE` 撞它就是 `changes === 0`，没有异常）；手动触发的 `NULL` 不在索引里，所以每次新行。迁移在 `migrateScheduledDelivery()`：`PRAGMA table_info` + 缺列才 `ALTER`，索引在 ALTER 之后建。回滚不 `DROP COLUMN`（旧代码不读新列）。

### 用量账本 `usage_daily` / `usage_cursor`（G-7 / R-01）

`usage_daily` 一天一个 Bot 一个模型一行（`PRIMARY KEY (day, bot_id, model)`）：四列 token（`input` / `output` / `cache_read` / `cache_write`）、`cost`、`calls`（**助手响应次数**，不是会话数）、`estimated`（这一天这个模型有没有一笔不是供应商实报，`MAX` 累积）。`day` 按 `resolveDefaultTimezone()` 切，改时区不重分历史行，也不回填。`usage_cursor` 每个会话一行：`models` 是上次读到的整份 `pi.usage.models` JSON，`last_entry_id` 是水位。pi-durable 只给会话级累积文档（没有 usage 事件流），采集只能靠「这次减上次」，游标就是幂等键 —— 同一次 commit 之后再读差量恒为 0。负差量（`replace` / 回滚 / 压缩重写）只 warn、该笔不入账、游标照常推进；`pi.usage.tools` 桶**不进表**（没有模型身份）。两张都是纯增量表（`IF NOT EXISTS`），写法与判据在 [`src/runtime/usage-ledger.ts`](../../src/runtime/usage-ledger.ts)。

#### 采集挂点（R-01 段 2 / D197）：什么时候写、为什么必须是差量

`pi.usage` 是**会话级累积文档**（键 `provider/modelId`，压缩调用的花费也在里面），pi-durable **没有** usage 事件流或回调 —— 所以采集只能「结束时读一次、和游标做差」，写口只有一个函数：`recordUsageDelta()`（[`src/runtime/usage-ledger.ts`](../../src/runtime/usage-ledger.ts)）。三个入口都只在「这一轮已经结束、文档已是最新值」的那一刻调它：

| 入口 | 挂点 | 覆盖的收尾 |
|---|---|---|
| DM（以及任意一轮正常结束） | `generation` 的 `afterRun` 钩子，[`src/plugins/usage.ts`](../../src/plugins/usage.ts)，挂在 `alwaysOn` 的 `platform` 扩展上 | 答完的一轮（answer / terminate） |
| 工单 / 分身 | `WorkRuntime.deliverTerminalWork` 与 `delivery.cancel`（[`src/runtime/work-runtime.ts`](../../src/runtime/work-runtime.ts)） | 终态与取消（失败 / 撞轮次上限 / 模型报错） |
| 定时运行 | `WorkRuntime.deliverRoutineWork` | `completed` / `failed` / `cancelled` |

为什么两条腿都要：`afterRun` 在**失败与中止时不跑**（pi-durable 的口径），只靠它会让「跑挂了的那一轮」的花费永远不入账（会话再也不跑，游标永远不前进）。所以任务 / 定时的终态口再补一次 —— **重复读同一个会话是安全的**，游标就是幂等键，第二次读的差量恒为 0。

为什么必须是差量而不是「这一轮的花费」：文档是累积值，没有事件流可切；「重叠的两次读」与「重放的收尾」都得靠游标挡住，否则同一段花费会被记两遍。写入包在 [`src/runtime/usage-post.ts`](../../src/runtime/usage-post.ts) 里：一次 `runtime.db` 的 commit 里读 `app.thread` 拿 `bot_id`、再调差量函数（`recordUsageDelta` 自带 `BEGIN IMMEDIATE` 写 `bot.db`，**不能**再嵌进调用方的 `bot.db` 事务）；同一会话的入账按 promise 链串行（差量在 `BEGIN IMMEDIATE` 之前读游标，并发会各读一次旧水位）；失败只 `warn`，绝不影响收尾。`day` 取的是**入账那一刻**的墙钟，所以跨零点才收尾的一轮落在次日那行。

### 用量视图（`UsageTab`）：读哪个接口、两个标记的语义

设置 · 独立「用量」页签（`usage`）只读一条接口：`GET /api/usage?from=&to=&botId=`（R-02 / D191，`src/routes/settings.ts`）→ `{ timezone, from, to, botId?, rows[], total }`，一天一行倒序，行与 `total` 都带 `totalTokens` / `cacheHitRatio`。前端不算第二套数字（[`web/src/lib/usage.ts`](../../web/src/lib/usage.ts) 只做 `B`/`M`/`K` 与千分位格式化及图表坐标序列整理，组件在 [`UsageTab.tsx`](../../web/src/features/settings/UsageTab.tsx) 与 [`UsageChart.tsx`](../../web/src/features/settings/UsageChart.tsx)）；每日明细表第一列数据为当日 `totalTokens`（「总计」），token 列统一展示 `B`/`M`/`K` 简写（hover `title` 保留完整千分位）。

- **`cacheHitRatio === null` 显示 `—`**：分母是 prompt token（`input + cacheRead + cacheWrite`），为 0 说明这段窗口里没有调用 —— 不是「命中率 0%」。`0.0%` 只在真的有调用、一次没命中时出现，两者不许合并成一个分支。
- **`estimated === 1` 显示「估算」**：这一天里至少有一笔不是供应商实报，花费与用量是按目录价估的（`MAX(estimated)`，与写侧同一口径），不能当精确值展示。

窗口默认今天（当天闭区间，`USAGE_DEFAULT_DAYS = 1`），按服务端时区切天：前端两个日期留空就不带 `from` / `to`，标题里直接显示响应回带的**实际生效**窗口，不自己算日期（否则跨零点 / 时区会和日表对不上）；快捷筛选提供「今天 / 最近 7 天 / 最近 14 天 / 最近 30 天」。失败按 `code` 分支（`invalid_from` / `invalid_to` / `invalid_range` / `usage_unavailable`），500 的 SQLite 原文只进服务端日志。

### `work_items`（统一工作账本，D155 / D232）

历史迁移规格见 [`../archive/refactor/01-spec-workitems-migration.md`](../archive/refactor/01-spec-workitems-migration.md) §1；`src/db.ts` 不直接建这两张表，由启动闸门 [`src/runtime/work-items-boot.ts`](../../src/runtime/work-items-boot.ts) 的 `bootWorkItems()`（`Platform.start()` 调）与 `createEmptyLedger()` 负责初始化与清理。共享状态/类型常量在 [`src/db/work-items-map.ts`](../../src/db/work-items-map.ts)（`src/runtime/work-items-map.ts` 保留 re-export），DDL 建表在 [`src/runtime/work-items-write.ts`](../../src/runtime/work-items-write.ts)（`createWorkItemsSchema()`、`ensureWorkItemFiveColumns()`），状态转换与事件表 `work_item_events` 在 [`src/runtime/work-status.ts`](../../src/runtime/work-status.ts)。

一行是什么：统一承载跨 Bot 工单、私有分身、定时执行记录的工作账本，用 `kind`（`'assignment' | 'subagent' | 'routine_run'`）区分来源。`id` 原样保留（工单 `t…`、分身 `sa…`、定时运行 `sr_…`），不重排、不补前缀。

列（分四组，名字逐字对齐 DDL）：

- 身份：`id`、`kind`、`owner_bot_id`、`executor_bot_id`、`parent_work_id`、`continue_of`、`round`、`schedule_id`、`pending_change_id`
- 会话：`origin_conversation_id`（回执投递目标）、`executor_dm_id`（执行方 DM）、`session_conversation_id`（专属执行会话）、`runtime_task_id`
- 内容：`title`、`spec`、`progress`、`result`、`error`、`turns`、`cost`、`priority`、`meta`（JSON，`CHECK json_valid`）
- 时间：`started_at`、`deadline_at`、`delivered_at`、`created_at`、`updated_at`、`completed_at`

`work_items.meta`（JSON 对象）承载可选运行时元数据：`model`（`ModelRef`）、`thinkingLevel`、`contextTokens`、`contextWindow`，以及 `routine_run` 的 `trigger` / `notify` / `wake_requested_at` / `followup_suppressed_*`。旧版五个送达键值（`receipt` / `receipt_id` / `receipt_attempts` / `next_check_at` / `receipt_copies`）已于 Schema v7（D258）迁出至独立 Outbox 表并在启动时一次清净；增量更新走 `patchWorkRuntimeMeta()` 的 SQLite `json_set`（单调推进 `updated_at = MAX(updated_at, now)`）。

`status` 七态（含 `skipped`）：`queued`、`running`、`completed`、`failed`、`cancelled`、`timeout`、`skipped`。定时运行没有 `queued`；`skipped` 只由定时运行（`overlap` / `restart-miss`，D151）写入，工单与分身永远不会是 `skipped`。

**`session_conversation_id` 可以为 NULL**，三种来路：

1. 早期 v2 升级把还空着的执行会话回填成了执行者 DM（同一 DM 上有多张历史工单），归并为 `work_items` 时将 `task_conversation_id = conversation_id` 归一化为 NULL（执行方 DM 仍在 `executor_dm_id`，背景见 [`../archive/refactor/c1f-duplicate-conversations.md`](../archive/refactor/c1f-duplicate-conversations.md)）。
2. 重复的执行会话置 NULL。
3. 本来就空（如部分历史记录）。

工作树 / 级联取消靠 `session_conversation_id = 我的 origin_conversation_id` 认父，所以这一列**不允许一个值挂多行**；运行时把「等于 DM」当没有专属会话处理（`work.ts` 级联取消、`parent-terminal.ts`）。

**不声明 SQLite 外键**：历史悬空 `parent_work_id` / `schedule_id` 不阻塞删除或归档，父链与调度关系由运行时约束与查询维护。

索引（`idx_work_items_…`）：`(executor_bot_id, status)`、`(owner_bot_id, status)`、`origin_conversation_id`、`session_conversation_id`、`parent_work_id`、`created_at DESC`、`runtime_task_id`、`(schedule_id, started_at DESC)`。`session_conversation_id` 替掉旧的表达式索引 `idx_tasks_execution_conversation`，查询不要再写 `COALESCE`。

**回收站 `work_items_trash`（P-e 前半，D176）。** 终态的工单 / 分身不直接删，先搬进同库这张表：`id`（原主键）、`row_json`（整行，`json_valid` 校验）、`trashed_at`。**没有索引**（表天生有界：只有「每 Bot 终态超过 500 的溢出部分」+ 只活 7 天）。**也没有** `bot_id` / `kind` 影子列：整行 JSON 里有，要按 Bot 数就 `json_extract(row_json, '$.executor_bot_id')`。搬行 = 一行一个 `BEGIN IMMEDIATE` 里「读整行 → 插 trash → 删原表」；物理删只删 `trashed_at` 满 7 天的，删前 `VACUUM INTO` 一份到 `backups/retention/`（失败就不删）。谓词与判据在 [`src/db/retention-trash.ts`](../../src/db/retention-trash.ts)，触发点是启动 `applyRetention()` 与 24 小时扫（`MaintenanceService.runOnce`），`runUpgrade` 不调。**不删 `runtime.db` 的 entry**（没有 GC 合同），**不碰 uploads**（保留期在全局设置，`UploadsGc` 每日跑）。

`work_ledger_meta` 只有一行（`id = 1`）：`phase`（当前固定写为 `'cleaned'`）、三张旧源表指纹计数（`tasks_n` / `subagent_n` / `routine_n`，新装库全为 0）、`migrated_at`。

**新装与老实例（D232 清理于 Schema v2，当前 `BOT_DB_SCHEMA_VERSION = 11`）。** 确认实例已升至 `v0.8.0` 后，D232 已整块移除 `< v0.6.0` 的旧三表（`tasks` / `subagent_runs` / `scheduled_task_runs`）回填、对账与离线迁移 CLI（原 `scripts/migrate-work-items.ts`、`src/db-legacy-board.ts`、`src/runtime/work-items-verify.ts` 已删除），**不再支持从 `< 0.6.0` 直接升级**（必须先经 `v0.8.0` 完成过渡）：

- 新装库或已清理库：`bootWorkItems()` 确保 `work_items`、`work_item_events`、`work_ledger_meta`（`phase='cleaned'`）就绪；已清理库直接返回 `noop-cleaned`。
- 残留旧三表但**一行都没有**：没有东西可迁，`bootWorkItems()` 建空账本（已有行与 meta 不动）、删掉空的旧三表、置 `phase='cleaned'`（D232 补充）。
- 残留旧三表有行且 `work_items` 已存在：只有 `work_ledger_meta.phase` 是 `'backfilled'` / `'cleaned'`（回填已做完）时，`bootWorkItems()` 才自动 `DROP` 残留旧三表并置 `'cleaned'`；没有 meta 行（迁移半截）抛 `WorkItemsBootError`（`exitCode = 5`），不动旧表。
- 残留旧三表有行且**没有** `work_items`（`< 0.6.0` 未过渡旧库）：`bootWorkItems()` 直接抛出 `WorkItemsBootError`（`exitCode = 5`）拒绝启动，提示先使用 `v0.8.0` 完成迁移。

`BOT_DB_SCHEMA_VERSION` 定义在 `src/db/schema.ts:39`（由 `src/db.ts` 重导出）：新装库的结构快照在 `test/fixtures/bot-db-schema.json`，结构变了不 bump，`test/db-schema-version.test.ts` 就红。

### `receipts` 与 `receipt_work_items`（单写者回执 Outbox，Schema v7，D258）

[`src/runtime/receipt-outbox-store.ts`](../../src/runtime/receipt-outbox-store.ts)（barrel，实现见 `src/runtime/receipt-outbox/`）与 [`src/runtime/receipt-outbox.ts`](../../src/runtime/receipt-outbox.ts) 将原本分散在 `work_items.meta` 上的五个回执键收口到独立 Outbox 两表（由 `migrateBotDb()` 与 `bootWorkItems()`/`createEmptyLedger()` 幂等创建；`bootWorkItems()` 在检测到旧 `$.receipt` 键时先以 `VACUUM INTO` 备份，随后单事务迁移与自愈并清掉旧键）：

- **`receipts`**：主键 `id`（逻辑回执基 id：`report:<id>[:round]` / `subagent-report:<runId>` / `sched-report:<runId>` / 历史 `report-batch:<origin>:<ts>`）、`kind`（`'assignment' | 'subagent' | 'routine_run' | 'batch'`）、`conversation_id`、`status`（`'pending' | 'delivered' | 'exhausted' | 'waived'`）、`attempt_seq`（从 0 起单调递增）、全局唯一 `active_request_id`（唯一索引 `idx_receipts_active_req`：`0 → id`、`1 → :re`、`>=2 → :a<k>`，另含启动收编来的在途旧 `receipt-copy:`）、`active_submission_id`、`failure_retries`（仅故障重试消耗，Stop 撤回恢复不加）、`withdrawn_at`（**撤回意图**，Schema v9 / #512-1 / #518-1 / #519-1：Stop 在 abort **之前**先把它写上，`pending` 行带着它时判死那条 CAS 会被 `withdrawn_at IS NULL` 拦下，只能走 `stop_recovery` 无损推进；巡检读到 `queued` 不清掉它也不往后推 `next_check_at`，只由 `abortWithQueueRecovery` 在确认未被撤回或 `advanceReceiptAttempt` / 终态转换落定后清除，意图本身从不作判定，真值永远读底座。**唯一例外**：目标会话已经解析不出来（`target_missing`）时 `stop_recovery` 永远不可能发生，`markReceiptExhausted({ clearWithdrawnIntent: true })` 把「清意图 + 判死」放进同一条 `UPDATE` 一次落定，否则该行会永久 `pending` 并每 60 秒重扫一次）、`next_check_at`（双重语义：`pending` 行是下一次巡检时刻，部分索引 `idx_receipts_pending`：`WHERE status = 'pending'`；`exhausted` 行是**迟到落地观察窗口的截止时刻**，部分索引 `idx_receipts_late_landing`：`WHERE status = 'exhausted'`——窗口内每拍只读底座、命中 `entry` 就 `allowFromExhausted` 回滚成 `delivered`，到点收窗前在锁内做最后一次 `entry` 复核（#518-4），仍未落地才置回 `NULL` 并写唯一一条「没能送到」）、`created_at`、`delivered_at`、`updated_at`、`legacy_copies_json`（仅升级过渡使用，`reconcileLegacyReceipts()` 按**完整历史**——首交、每次 `:re` / `:a<k>`、旧副本——对完账并在全部多余在途副本作废后清空；`delivered` / 已落地行仍继续作废多余排队副本（#518-2），若 `withdrawSubmission` 失败（含端口未接线）则保留待清理副本 ID 留待下次启动重试（#518-3 / #519-4）；仅迁移观察标记（`checkLateLanding: true`）可在 24h 内点亮 `RECEIPT_LATE_LANDING_WATCH_MS` 那套运行期观察窗口，见 #512-2。**这一列只由清理成功路径收缩**：`setLegacyCopies(剩余)` 变短、`clearLegacyCopies()` 消失；`markReceiptDelivered` / `markReceiptExhausted` / `markReceiptWaived` 一律不写它（#519-3 / #520，曾经的 `preserveLegacyCopies` 开关已删除——默认安全，不靠调用方记得传参），否则「撤回失败的副本」这条唯一线索被抹掉后它照样落地，就是第二份回执）。
- [回执生命周期](../../src/runtime/receipt-lifecycle.ts) 区分待投递、迁移待观察、观察中、观察已关闭、已送达与免投递。收窗同时消费观察标记，不清除待撤回 ID；启动时只为待投递或正在做迁移观察的回执保留一个在途请求，其余全部撤回。仅供清理的副本不会触发送达或重开已关闭的窗口。终态回执无法解析目标会话时，在创建后 24 小时内继续对账；超期仍无目标则告警并在原 JSON 标记 `orphaned`，保留副本 ID，不再自动扫描。补回 `receipts.conversation_id` 后下次启动继续清理。
- **`receipt_work_items`**：联合主键 `(receipt_id, work_id)` 与辅助索引 `idx_receipt_work_items_work(work_id)`；所有批量 `IN (...)` 查询按 500 条分块，`markReceiptDelivered()` 在同一个 `SAVEPOINT` 内同步补全全部关联 `work_items.delivered_at`。

### `dm_topics` 与 `dm_topic_state`（历史话题增量派生索引，Schema v11，D274）

[`src/runtime/dm-topics-index.ts`](../../src/runtime/dm-topics-index.ts) 为「1 Bot = 1 长期主 DM + `pi.reset` 分话题」模型维护跨重启持久化的只读派生索引（`runtime.db` 仍是唯一真相，与 `thread_index` 同口径）：

- **`dm_topic_state`**：主键 `conversation_id`，记录 `scanned_seq`（已连续折叠到的最新 entry id 水位）与 `updated_at`。无新写入时 `ThreadQuery.syncDmTopics()` 仅 seek 最新 1 条即可返回；`headSeq < scanned_seq`（重建/裁剪）时自动清空重扫。
- **`dm_topics`**：联合主键 `(conversation_id, topic_index)` 与倒序索引 `idx_dm_topics_conv_index(conversation_id, topic_index DESC)`，存储段首 `first_entry_id` / `first_seq`、`last_seq`、`started_at`、`entry_count`、`has_content`、`preview`（40 字）与 `search_text`（512 字，供 `?q=` 关键词与 `#序号` 搜索）。删 Bot 连同对话清理时（`RetentionService.purgeBotConversations`）同步按 `conversation_id` 清除两张表。

## `memory.db` 表

`memory_docs`、`memory_events`、`chunks`、`index_state`。写入、提炼、召回的规则不在这里，在 [`../memory-system.md`](../memory-system.md)。

`index_state` 的键（都是幂等用途，不是数据）：`distilled:<taskId>`（工单蒸馏，D61）、`distilled:dm:<conversationId>:<headEntryId>`（DM 蒸馏，D158）、`journaled:task|subagent|routine:<id>`（journal 行只写一次，D158）、`recall_seed_head:<conversationId>`（召回增量种子的水位线：已确认落进 `chunks` 的最大 entry id，启动时只从它往后扫；只有「到该 id 为止所有可索引 entry 都已在 `chunks`」时才推进，空白消息与卡片这类永不出 chunk 的 entry 不挡它，而 1–2 字的短消息**是**可索引的、必须等它落盘；`forgetConversation()` 与它一起清）。

## 记忆文件（D158）

`memory.db` 只是镜像，事实在文件里：

| 文件 | 放什么 | 注意 |
|---|---|---|
| `USER.md` | `user` 作用域 L1，所有 Bot 共享 | 每条正文后跟 `<!-- m:YYYY-MM-DD src:… [pin] -->` |
| `bots/<id>/memory/MEMORY.md` | `bot` 作用域 L1 | 同上；`<!-- topics -->` 之后是主题索引，不占配额 |
| `bots/<id>/memory/topics/*.md` | L3 主题文件 | 单篇 8000 字符、最多 50 篇 |
| `bots/<id>/memory/journal/YYYY-MM-DD.md` | 每天一个文件的时间线（日期按实例时区 `locale.timezone`，空 = 系统时区；行尾 `m:` 仍是 UTC 时刻） | **只追加**、不进提示词；检索只扫文件名在 90 天内的 |

条目的元数据注释是仓库写的，不是模型写的：`m` 是写入日、`src` 是 `ui` / `tool` / `review` / `dm` / `task/<id>` 等、`pin` 表示「用户明确要求记住」。模型看到的正文和 `bodyLength` 都把注释剥掉（`stripEntryMeta` / `entryBody`），所以加注释既不占配额也不改提示词字节。回滚 M-c 前先跑 `scripts/strip-memory-meta.mjs`（默认 dry-run）。

前端记忆页（W-l）解析同一段注释：`web/src/lib/memoryMeta.ts` **直接 import** `src/contracts/memory.ts` 的 `ENTRY_META_SOURCE`（前后端同一份事实来源，仓库里没有第二份字面量），`parseMemoryMeta(text).body` 走 `bodyLength` 同一条流水线（切掉末尾 `<!-- topics -->` 段 → 剥注释 → 不 trim），`memoryBodyLength` 与 `bodyLength` 同口径。`test/memory-meta-parse.test.ts` 断言前端拿到的就是那个字符串、任一侧再写一份 `String.raw` 副本就变红，并按长度对拍 `bodyLength` —— 规则改一处两边同时生效，前端显示的「多大」不会与后端的配额 / 淘汰判断各说一套。

记忆页本体（W-l 段 2，`web/src/features/settings/MemoryTab.tsx`，D216）消费的就是段 1 这三个函数：条目只画 `parseMemoryMeta().body`，`day` / `src` / `pin` 从同一次解析里拿，字符数走 `memoryBodyLength`（不另算一遍）。`journal/*.md` 由 `GET /api/memory/:scope/journal` 这条只读路由读出来 —— journal 行的注释是 `m:<ISO 时间戳> src:<src>`（`appendJournalLine` 写的，与 L1 条目的 `m:<day> src:<src>` 不是一个形状），由后端 `journalHitLine` 剥掉，**前端不另写一份剥离规则**。

## Entry kinds

`platform.toThreadEntry` 认 kind，不认正文。**禁止**用正则推断发给谁。

| kind | role | 用途 |
|---|---|---|
| `app.chat` | `user` | 用户消息（含附件；回复时 `data.reply` 保存同会话 Bot 消息的 `entryId` 与服务端生成的预览 `preview`） |
| `app.note` | `note` | 系统通知 / 历史遗留的派活记录。**`report_to_user` 不再写它**（D148） |
| `app.work-progress` | `work-progress` | `report_to_user` 的结构化进展（只显示，`type:'write'`、无 `model`）：`{ workId?, kind: 'progress'\|'result'\|'decision'\|'blocked'\|'plan_change', text, at, sourceConversationId, options?, allowCustom?, multiSelect?, questions? }`（`options` 项含 `{ id, label, description?, recommended? }`；多题 `questions` 项含 `{ id, prompt, options, multiSelect?, allowCustom? }`）。`workId` 为空 = 主会话里的普通进展；`dm:<会话 id>` = 主会话里的决定卡（D148） |
| `app.work-answer` | （不投影） | 用户对决定卡的回答，作为一条 input 写进**提问的会话**：`{ progressId, workId, optionId?, optionIds?, text?, answers?, at }`（多题时 `answers` 项含 `{ questionId, optionId?, optionIds?, text? }`）。`toThreadEntry` 返回 `undefined`：回答只改卡片投影，不在父时间线插气泡（D140 / D148） |
| `app.approval-resume` | （不投影） | `codemode` 嵌套调用或回退路径（`harness.signal` 返回 `closed`/`not_found`）下的工具审批恢复输入：`{ approvalIds, decisions, at }`（顶层工具审批现通过 `beforeTool` sleep + `ToolApprovalSignal` 原地恢复，不再写它）。由 `isHiddenInternalEntry()` 判定，既不在时间线渲染，也不在排队时暴露到前端「待处理队列」；`app.work-answer`、`app.secret-answer`、`app.ext-action-reply` 与带 `wake: true` 的 `app.scheduled-report` 遵循同一规则（`liveFrom()` 与 `formatThreadEntry()` 共用同一判据） |
| `app.bot-message` | `bot-message` | Bot 间消息，以及平台自己的通知：`{ from, to, text, direction: 'request'\|'reply', taskId?, notice?: 'worker-round'\|'subagent-done', roundStatus?: 'done'\|'unanswered'\|'cancelled' }`。`notice: 'subagent-done'` 是分身跑完回投父会话（D131）。`notice: 'worker-round'` 只出现在旧记录里，UI 仍按这个字段渲染，不要去匹配正文前缀（D123） |
| `app.task-card` | `task-card` | 工单卡片：`{ taskId, to, title, status, direction?: 'outbound'\|'inbound', phase?: 'delivered', summary? }`。`outbound` 是派单方留下的卡，`inbound` 是执行方 DM 上的状态卡，`phase: 'delivered'` 是交付摘要。以 `type: 'write'` 写入（永不叫醒会话）：执行方 DM（`inbound` 开单与交付）以及非工具触发（`fromTool !== true`，如 UI/API 手动派单）的 `outbound` 卡会附带一条极简被动的 `<event kind="task_card" sender="system">` `model` 消息供主对话按需知情（不改变 UI 卡片投影与未读计数） |
| `app.scheduled-report` | `scheduled-report` | 定时任务执行结果。**两种写法、同一个 kind**：① 可见卡片（`type:'write'`，无 `model`）：`{ scheduleId, runId, title, scheduleSummary, status, trigger, workerConversationId, text, error, at, deliver: 'card'\|'wake', runAt }`；② 叫醒 input 的 entry 只有 `{ wake: true, scheduleId, runId, at }`，`toThreadEntry` 见到 `wake === true` 就返回 `undefined`（提示词不进 `data`，也不画成气泡）。缺 `deliver`/`runAt` 的老 entry 照常投影（D151） |
| `app.bot-file` | `bot-file` | Bot 主动投递的文件：`{ text?, attachments: [{ name, kind: 'image'\|'video'\|'file', url, bytes }], at }`。**只显示**：`type:'write'` 且不带 `model`/`head`，不进模型上下文（D113） |
| `app.workspace-share` | `workspace-card` | `share_workspace` 的工作区卡片：`{ botId, envId, envName?, path, note?, at }`。**只显示**：`type:'write'` 且不带 `model`/`head`，路径不进模型上下文（V-1）。`envId` 是分享时捕获的运行环境，`envName` 是它的显示名（远程机器名；本机省略），`path` 是那台机器上的绝对路径（可以在 Bot 私有目录之外）；投影成 `workspace: { botId, envId, envName?, path, note? }`，链接由前端现问 `GET /api/editor/target` 拿，**entry 里不存 URI**。算未读（`countsAsUnread`）：它是 Bot 主动交付的一句入口，与 `app.bot-file` 同类 |
| `pi.reset` | `divider` | 上下文重置分隔线 |
| `pi.compaction` | `divider`（`kind:'app.compaction'`） | 压缩摘要：前端折叠成一行，点开在 `MessageDialog` 看 markdown |
| `app.process-summary`（仅传输投影） | `process-summary` | **不入库**，仅在客户端投影（`projectClientThreadEntries(..., { foldProcess: true })`，D281）生成：把 `>= 4` 条连续中间过程（非派单 `tool` + 纯思考 `assistant`）折成一条轻量摘要（`processSummary: { startSeq, endSeq, thinkingCount, toolCount, failedCount, durationMs?, toolSamples }`），点开再按 `fromSeq..toSeq` 懒加载明细 |

**线程的只读视图在 `src/runtime/thread-query/`（`src/runtime/thread-query.ts` 保留重导出，D127）。** `ThreadQuery` 负责聊天窗口与侧栏（当前话题、历史分页、话题列表），`Platform` 上只留一行委托。它不读 `taskConversationId`。`transcriptForTask` 留在 `Platform`（D131）：按 `executionConversationId` 读该会话的当前话题；id 是分身（`sa` 开头）时改读 `subagentConversationId`。不做 DM 区间扫描。`subscribe` / `liveState` 仍不属于 `ThreadQuery`。

**执行弹窗读的是「一条执行」，不是一页。** 同一条执行有三个读口，都以 `taskConversationId`（工单会话 / 分身会话 / 执行方 dm 回退，D131）为锚：首屏 `GET /api/threads/:cid?taskId=` 给最新一页 `entries` **加**三样与窗口大小无关的东西——`specEntry`（这条执行收到的首条指令）、`entriesCursor`（往更早一页的游标，`null` 表示窗口已到这条执行的第一条记录）与 `topicSeq`（当前话题的**稳定标识**：话题起点那条 `pi.reset` 的 seq，`0` = 会话没重置过，`null` = 未知）；更早的步骤走 `GET /api/threads/:cid/entries?taskId=&cursor=`（`ThreadQuery.transcriptPage`：按**可显示 entry** 计数、停在 topic 起点、末页 `nextCursor` 为 `null`；不支持 `around`，也不接受 ascending 游标；响应同样带 `topicSeq`）。`topicSeq` 由 `ThreadQuery.topicStartSeq` 复用 `topicMark` 水位算出，**不依赖可见窗口**：话题超过一屏之后 `pi.reset` 分隔线就滑出窗口，`entries` 里再也找不到「换了话题」的证据（#485）。两个读口都在窗口 / 页面**之后**读它，所以它只可能比返回的条目新 —— 客户端拿到对不上的标识只会丢掉那一页，不会把别的执行拼进来。`ThreadQuery.specEntry` 单独扫首条指令：从最新往回扫到 topic 起点，优先取 `data.taskId` 命中的那条；没命中时，话题首条指令只在**没有归属标记**且读的就是请求指定的会话时才垫上，标了别的任务（或跨会话回退到执行方 dm）一律给 `null`（回退到执行方 dm 时不会借用别的任务的指令；平台目前只有一把访问密码、没有 per-user ACL，所以这里不做 cid↔taskId 的归属校验，将来上 ACL 时必须补），上限 `TRANSCRIPT_MAX_PAGES`（50 页 × 200 = 10,000 条原始记录），超限记一条日志并给 `null`；命中后缓存（entries 只追加，首条指令不再变）。前端 `specEntry` 优先于窗口，并按 **id** 从轨迹里排掉，同一条不会画两次。

工作卡怎么把这些 entry 折到一起，见 [`collab.md`](collab.md)。

## 工具审批的挂起、恢复与硬刹车（#538 / #540）

- **挂起即刹车**：一轮工具调用里出现「等用户审批」的调用之后，同一 run 的后续轮次不再执行工具 —— `src/plugins/security.ts` 记下 `run.first` 与当时的轮次，下一轮 `beforeTool` 全部拦下，`afterTool` 回 `control: { terminate: true }` 结束本轮。审批被决定/释放，或者用户发来新消息（换了 run）才解除。**嵌套在 codemode 脚本里的调用自己带不了 `control`**（底座 `nestedResult()` 只给模型发起的调用），所以要把 terminate 冒泡到最外层那个调用上：否则父调用（codemode）照常完成，模型多跑一轮、审批卡晚一轮才弹（实测同一场景 2 轮 → 冒泡后 1 轮，`test/deferred-approval.test.ts` 的 codemode 用例守着）。
- **轮次计数不单调**：`live.run.turns` 在 `onYield` 续跑、以及失败后的 `continue`（沿用 `run.first`）里会从 0 重新计数。刹车判据不能写成 `turns > pausedAtTurn`——那一刻它会放行，等于审批未决时让工具真跑起来，而且 `first` 没变、状态也永远不会被清理。按「计数没往前走 = 同一次 run 的计数重来」重新锚定（`brakeDecision()`，纯函数，单测覆盖）。
- **顶层工具审批原地休眠唤醒（`pi-durable` 1.8.0）**：顶层工具调用（`!call.parent`）触发 `ask` 时不再先返回 `{ block }` 再在轮次结束走 `app.approval-resume`，而是由 `src/plugins/security.ts` 在 `beforeTool` 内写入 `api.memo('pi-bot.security.approval')` 并返回 `{ sleep: { signals: [ToolApprovalSignal.key(approvalId)] } }` 原地休眠 `ToolTask`（此时无活跃 `generation` 且所有工具均为 `'sleeping'`，`conversation-service.ts` 将 Bot 状态标为 `waiting`）。用户做决定时，`src/runtime/approvals.ts` 的 `decideApprovalWithStatus()` 通过 `ToolApprovalSignal` 定向唤醒同一 `ToolTask` 当场重检策略并继续/拦截执行，消除审批后额外一轮 LLM 推理。`codemode` 沙箱内嵌套调用因不能跨 VM 休眠，仍保持同步 `{ block }` + 终止冒泡与 `app.approval-resume` 兜底（同适用于跨版本遗留等 `harness.signal` 返回 `'closed'`/`'not_found'` 的场景）。
- **兜底路径的送回方式**：仅当走回 `app.approval-resume` 时，轮次已结束走 `followUp`、轮次仍在跑（如并行兄弟工具执行中）走 `steer` 在下一 `postTools` 边界生效，不出现在 `live.queue`。
- **abort 时不重放未决授权**：停止按钮先 `releaseApprovals`（未决审批置 `denied`、未消费的 grant 置 `consumed`），再 abort，既释放休眠中的 `ToolTask`，也不重放兜底 `app.approval-resume`。代价是「已批准但还没消费」的那一次审批一并作废，下次遇到同样的调用要重新问一遍；好处是不留悬挂的授权行。

## 历史 entry 不可改写

durable 日志只追加。删除附件靠追加 `app.bot-file-removed` tombstone，过期清理靠「文件已不在」，两者都在**读取时**过滤（`src/runtime/live-view/projection.ts` 的 `attachmentsFor`）。不要为了让界面消失去改 `data.attachments`：没有编辑 API，硬改 sqlite 会破坏重放。

**附件是否还在，走 `src/media/uploads-gc.ts` 的 `isStoredUploadPresent`**（live-view 里由 `attachmentsFor` 统一调用）。它按 Bot 缓存 uploads 目录（30s TTL，未命中才 `stat`）。删文件后必须 `invalidateUploadsIndex()`，否则界面会把已删的文件当成还在。

**缺 `data.at` 时不要用读取时刻补 `ts`。** 缺 `at` → `ts = 0`；排序和游标用 `seq`。用 `Date.now()` 回填会让同一会话两次读取顺序不同。

## `uploads/`

`bots/<id>/uploads/` 只由三个地方动（D115/D116）：

1. `send_file` / 入站上传往里**写**。出站文件名必须随机（`src/media/outbound-files/prepare.ts` 的 `randomStoredName`，由 `src/media/outbound-files.ts` 重导出）。`/api/bots/:id/uploads/:name` **无鉴权**，原名当 storedName 等于知道 botId 就能猜 URL。
2. `DELETE /api/threads/:cid/entries/:eid/attachments/:idx` 按用户意图**删一个**。同一个 storedName 可能被多条 entry 或排队中的 InboxDoc 引用，删前 `scanAttachmentReferences`，**只有 0 引用才 unlink**；命中扫描上限按「有人引用」处理。
3. `UploadsGc`（启动后 2 分钟首次、之后每 24 小时）按保留期 `uploads.retentionDays` 和配额 `uploads.quotaMb` **清理**。

其他代码不要 unlink 这个目录，也不要把它当缓存。渲染必须过存在性检查，不要假设文件永久在。出站不要走 `storeAttachments` / `modelContent`（那是入站，图片会 base64 进上下文，`uniqueName` 还会沿用原名）。

**`bots/<id>/uploads/.staging/` 是出站的暂存命名空间（#486），不是已发布附件。** 出站投递先流式写到 `.staging/<storedName>.part`，校验完再 `rename` 到 `uploads/<storedName>`（同一个文件系统，原子；#466）。**未完成与否由目录决定，不看文件名**：入站上传沿用用户原名，`<32 hex>.part` 是合法附件名，任何按名字猜「未完成」的规则都会把真实附件判成暂存（#481/#484 都在这上面返工过）。于是：`resolveUpload` 只拒分隔符、`.`/`..` 和保留名 `.staging`（子目录里的东西没有 URL）；`listBotUploads` / 存在性索引只看普通文件，天然漏掉该目录；`listStaleStagingUploads` 只在 `.staging/` 里按 mtime 收 24 小时前的残片，已发布附件永不被当残片。升级兼容：v0.38.0 及更早版本写在 `uploads/` 根目录的 `<32hex>.part` 残片一律按**已发布附件**对待（可下载、计入配额、受保留期约束），不再被任何名字规则清扫。

**回收站里的来源同样记在路径上，不记在名字上（#490）。** `trash/uploads/<日期>/<botId>/<storedName>` 是已发布附件，`trash/uploads/<日期>/<botId>/.staging/<storedName>` 是暂存清扫出来的投递残片（与 `uploads/` 的布局一一对应）。`POST /api/trash/uploads/restore` 只搬前一种：残片从没被发布过（发布就是那次 `rename`），搬回 `uploads/` 等于凭空造出一个可下载、计配额的附件，所以直接拒绝（409 + `code: 'uploads.trash.fragment'`），只等 7 天后 `pruneUploadsTrash` 物理删。`GET /api/trash/uploads` 多给 `origin`（`published` / `staging`）与 `restorable`，前端不用自己猜名字。升级兼容：本改动之前搬进回收站的条目没有 `.staging/` 那一层、也认不出来源，一律按**已发布附件**处理（能恢复）——这批条目最多活 7 天，不值得为了它们把正常恢复改坏。

## `bot.yaml` 的 `workspace`（已下线，D268）

**现在的唯一口径：Bot 的工作区永远是它自己的私有目录 `bots/<id>/home`。** `resolveCwd(bot)` 就返回它，不再有任何「挂到外部目录」的路径；`bot.yaml` 里遗留的 `workspace` 键不参与任何决策（解析器已经不再认这个字段）。

- 老数据：启动迁移 `legacy-workspaces`（`migrateLegacyWorkspacesToHome()`）把每个带 `workspace` 的 `bot.yaml` **备份后置 `null`**，写 `<data>/backup/workspace-unbind-<时间戳>/`（原 `bot.yaml` + `manifest.json` 记 `botId` / 旧值 / 旧路径 / 解析来源）。**只解绑、不搬文件**：外部仓库与旧 `<data>/workspaces/*.yaml` 一个字节都不动。没有可迁移数据也会 `recordMigration`，`/health` 不会一直 pending。
- 手工跑：`npm run migrate:workspace-unbind`（默认 dry-run，`-- --apply` 才写）。
- 写接口：`POST/PATCH /api/bots` 不再接受 `workspace`；带了也**忽略**（不回 400，老缓存前端编辑无关字段不该失败），永不落盘。
- `pathSource` 三种：`bot-home`（本机默认）、`env-cwd`（远程默认）、`shared-path`（请求显式给了 `path`）。
  `/api/editor/target` 的两个可选参数 `path` / `envId` 是给聊天里的工作区卡片用的：`path` 必须是绝对路径
  （本机由服务端校验存在且是目录，远程**绝不** stat），`envId` 一旦给了就压过会话 `env` 与 Bot 的 `defaultEnv`
  ——用户之后改了默认环境，旧卡片仍要打开分享时那台机器。没有 `path` 时行为与以前完全一致。

## `bot.yaml` 的 `fallbackModel`（R-14，可选）

存的是**模型引用字符串**（`<provider>/<modelId>`，或目录里的裸 id），解析走 `ModelManager.resolve()`。读写在 `src/domain/bot-schema.ts` + `src/domain/store/`（`src/domain/store.ts` 保留重导出）：`BOT_FIELDS` 白名单 + `getBot()` 两处，缺一处就是「改个名字这个字段就没了」。

- **缺省 = 不启用备用模型**。没配时 `getBot()` 返回 `undefined`，保存任何其它字段都**不会**把这个键写进 `bot.yaml`（不造默认值、不写迁移、不改老文件）。
- **脏值当没配**：空串、纯空白、不是字符串（手写 `fallbackModel: 123`）一律读作 `undefined`，**读取时不改文件**；下一次保存自然把那一行丢掉 —— 与 `pinned: "yes"` / `defaultEnv: " "` 同一口径。写口再收口一次，路由把请求体摊进 `BotConfig` 时非字符串不会落盘。
- **生效条件（R-14 段 2 / D201）**：只在**还没有助手消息的会话**上生效，而且只救「服务不可用」类错误（429 / 5xx / 过载 / 限流 / 超时 / 连接失败）。额度与鉴权类（`insufficient_quota` / 401 / 402 / 403 / 余额不足）与窗口溢出**不切、也不置标记** —— 换模型还是那把钥匙、那个窗口。切换发生在**下一次 run 开始前**（`threads.ts` 的 `ensureAgentChange`），不是失败的那一轮里；切了之后 `pi.agent.model` 记备用模型、思考档按备用模型的上限重钳、时间线留一条 `app.note`「主模型不可用，这个会话用 X。」。**`bot.yaml` 不回写**（切换是运行时行为）。判据与实现见 [`backend-structure.md`](backend-structure.md) 的「备用模型：什么时候切、什么时候不切」。
- **设置页可编辑（R-14 段 3 / D208）**：`web/src/components/EditBotModal.tsx` 里的「备用模型」输入框，逻辑在 `web/src/lib/fallbackModel.ts`（校验 / 提交体 / 保存后回读，三个请求由调用方注入，所以「发了几个请求」在测试里是可数的）。**空值 = 不启用，而且真的不写**：从来没配过 + 留空 → PATCH 体里**没有**这个键（不写空串）；配过又清空 → 提交 `fallbackModel: null`，`saveBot()` 归一成 `undefined`，键从 yaml 消失（不传这个键用户就关不掉备用模型）。形状只认 `provider/modelId`（至少一段斜杠、每段非空、不含空白），不合法当场提示、**一个请求都不发**；前端**不查模型目录** —— 存不存在由段 2 的 `ensureAgentChange` 判定，解析不到就不启用。保存后再 `GET /api/bots/:id` 回读，值没回来就报错、不关弹窗（`BOT_FIELDS` / `getBot()` 漏一处的那个坑，UI 侧也兼一层）。
