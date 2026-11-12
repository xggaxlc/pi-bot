# C1-f / C1-f2 规格 · work_items 迁移与演练

> 基线 `origin/master` @ `29df86e`。只覆盖账本迁移与演练，不含 C1-g 状态机、C1-h 合并回执、C1-i 拆文件。
> 不做：双写、启动时自动 DROP、改 `runtime.db`、本篇不跑迁移也不复制生产库。
> 决策沿用 C1-4（停机一次性迁移，不双写）、D24（不留兼容层）、D135 / D137 / D138。不新编号。
> 设计原文：[01 §3.3 / §4](01-bot-session-collab.md)、[00 Phase 2](00-overview.md)、[data-model](../../architecture/data-model.md)。

## 0. 结论

`tasks`、`subagent_runs`、`scheduled_task_runs` 收成 `bot.db` 的一张 `work_items`。`scheduled_tasks`、`approvals`、`audit` 留在原表。迁移函数只追加新表，**全程不 UPDATE / DELETE 旧三表**；删表是最后单独一步。

相对 00「启动时连着删表」收窄一步（理由在 §4）：C1-f 交付幂等迁移函数和演练脚本，启动不调用。C1-f2 在 `listen` 之前做完步骤 1–6。**步骤 7 不自动执行**，探活通过后由人跑 `--cleanup`。

**唯一不可回滚点是步骤 7（DROP 旧三表）。** 步骤 1–6 旧表还在，删掉新表即回到迁移前，不必动备份。

id 原样保留：工单 `t…`（`work.ts`）、分身 `sa…`、定时运行 `sr_` + hex（`scheduler.ts` 的 `shortId('sr')`）。不重排、不补前缀。

## 1. `work_items`

经 `openDb()`（D135：WAL、`busy_timeout=5000`、`foreign_keys=ON`）。**不声明 SQLite 外键**：现有表没有 FK；父链和 `schedule_id` 用步骤 5 的查询检查。硬加 FK 会让历史悬空 id 回填失败，删父行也会被卡住。

```sql
CREATE TABLE IF NOT EXISTS work_items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('assignment', 'subagent', 'routine_run')),
  owner_bot_id TEXT NOT NULL, executor_bot_id TEXT NOT NULL, parent_work_id TEXT,
  origin_conversation_id TEXT, executor_dm_id TEXT, session_conversation_id TEXT,
  runtime_task_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled','timeout','skipped')),
  continue_of TEXT, round INTEGER,
  title TEXT NOT NULL, spec TEXT NOT NULL DEFAULT '', progress TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', turns INTEGER, cost REAL,
  priority TEXT CHECK (priority IS NULL OR priority IN ('low','normal','high')),
  pending_change_id TEXT, schedule_id TEXT,
  started_at INTEGER, deadline_at INTEGER, delivered_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER,
  meta TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta))
);
```

`priority`、`pending_change_id`、`schedule_id` 是 §3.3 没写、但仍在用的列，升成真实列，不塞 `meta`（D55 的 token 不能进 UI；按计划查运行是现有热路径）。`deadline_at` 本轮全空（截止在 C1-b 的 checkpoint，不在 `bot.db`）。

**`status` 是七值，第七个是 `skipped`。** 它不是新造的状态机状态，而是 `scheduled_task_runs.status='skipped'` 原样抄过来的
（D151：上一次还在跑 → `overlap`；停机超过 15 分钟 → `restart-miss`）。**`skipped` 只由定时运行产生**，工单与分身永远不会是它
（`tasks` / `subagent_runs` 的 `CHECK` 仍是六值），所以读侧看到它就只有一个含义——「这一档没跑」，不必再看 `kind`；
`skip_reason`（`overlap` / `restart-miss`）也只在这种行上有值。c1f2 之前据「它不是第七态」而排掉 `skipped` 行的口径作废：源表里只要有跳过行，六值 `CHECK` 会让整次迁移 exit 5（G-42 的越界预检）。

SQLite 改不了 `CHECK`：已有 `work_items` 是旧 DDL（六值）时**不做表重建**，迁移层认出来（`staleStatusCheckOf`）就拒绝并写明
`DROP TABLE work_items; DROP TABLE work_ledger_meta;` 两句——会撞上的只有「用旧代码 apply 过的演练库」，生产第一次启动本来就是按本节的 DDL 建表。

索引（D137，`CREATE INDEX IF NOT EXISTS`，与回填同一事务）。§3.3 点名的五个：`idx_work_items_executor_bot_id_status` `(executor_bot_id, status)`、`idx_work_items_owner_bot_id_status` `(owner_bot_id, status)`、`idx_work_items_origin_conversation_id`、`idx_work_items_session_conversation_id`、`idx_work_items_parent_work_id`。另加三个替旧热路径，不是预建：`idx_work_items_created_at` `(created_at DESC)`、`idx_work_items_runtime_task_id`、`idx_work_items_schedule_id_started_at` `(schedule_id, started_at DESC)`。`session_conversation_id` 替掉表达式索引 `idx_tasks_execution_conversation`，查询禁止再写 `COALESCE`。不建 `continue_of` 索引。旧名 `tasks_status`、`tasks_to_bot` 随表删除。

```sql
CREATE TABLE IF NOT EXISTS work_ledger_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  phase TEXT NOT NULL CHECK (phase IN ('backfilled', 'cleaned')),
  tasks_n INTEGER NOT NULL, subagent_n INTEGER NOT NULL,
  routine_n INTEGER NOT NULL, migrated_at INTEGER NOT NULL
);
```

## 2. 逐列映射

没有来源的写「新」。`continue_of` / `round`：源表有这两列（C1-e 已落地）就抄，没有就 NULL。不要把历史行写成 `round=1`。

| 新列 | assignment ← | subagent ← | routine_run ← |
|---|---|---|---|
| `id` | `tasks.id` | `subagent_runs.id` | `scheduled_task_runs.id` |
| `kind` | 新 `'assignment'` | 新 `'subagent'` | 新 `'routine_run'` |
| `owner_bot_id` | `from_bot_id` | `bot_id` | `bot_id` |
| `executor_bot_id` | `to_bot_id` | `bot_id` | `bot_id` |
| `parent_work_id` | 新，步骤 4 | 同左 | 新，NULL |
| `origin_conversation_id` | `from_conversation_id` | `parent_conversation_id` | 新，NULL |
| `executor_dm_id` | `conversation_id` | 新，NULL | 新，NULL |
| `session_conversation_id` | `CASE WHEN task_conversation_id = conversation_id THEN NULL ELSE NULLIF(task_conversation_id,'') END` | `NULLIF(subagent_conversation_id,'')` | `NULLIF(worker_conversation_id,'')` |
| `runtime_task_id` | 同名 | 同名 | 同名 |
| `status` | 同名，原样 | 同名，原样 | 同名，原样（无 `queued`；`skipped` 只在这一列出现） |
| `continue_of` / `round` | 新，或抄（若列在） | 同左 | 新，NULL |
| `title` | 同名 | 同名 | `COALESCE(scheduled_tasks.title,'')` |
| `spec` | 同名 | 同名 | 新 `''`（prompt 在计划上，可能已改，不抄） |
| `progress` | 同名 | 同名 | 新 `''` |
| `result` / `error` / `turns` / `cost` | 同名 | 同名 | 同名 |
| `priority` | 同名 | 新，NULL | 新，NULL |
| `pending_change_id` | `NULLIF(pending_change_id,'')` | 新，NULL | 新，NULL |
| `schedule_id` | 新，NULL | 新，NULL | `schedule_id` |
| `started_at` | 新，NULL（不用 `created_at` 冒充） | 新，NULL | `started_at` |
| `deadline_at` | 新，NULL | 新，NULL | 新，NULL |
| `delivered_at` | 新，NULL | 新，NULL | `notified_at` |
| `created_at` | 同名 | 同名 | `started_at` |
| `updated_at` | 同名 | 同名 | `COALESCE(completed_at, started_at)` |
| `completed_at` | 同名 | 同名 | 同名 |
| `meta` | 新 `'{}'` | 新 `'{}'` | 新 `json_object('trigger', trigger)` |

不进上表的旧列：

| 旧列 | 去向 |
|---|---|
| `tasks.depth` | **不落列**。步骤 5 对账（应等于父链边数 + 1），对完即弃 |
| `scheduled_task_runs.trigger` | `meta.trigger` |
| `scheduled_tasks.*` | **整表保留**（含 `running_run_id`），不进 `work_items` |

`tasks.task_conversation_id = tasks.conversation_id` 的行不是专属工单会话。v2 升级把还空着的执行会话回填成执行者 DM（`db.ts` 的 `migrateCollaborationV2`，只跑一次）。同一个 DM 上有多张工单，源列就会重复。映射时这种行的 `session_conversation_id` 写 NULL，不新造会话 id，也不 `UPDATE` 旧表。执行者 DM 仍在 `executor_dm_id`。分身、定时运行没有这个等式，两列仍是 `NULLIF`。只把 `HAVING COUNT(*)>1` 的组置空不够：唯一但等于 DM 的行会让父链静默挂错，重复检查不拦它。事实与取舍见 [c1f-duplicate-conversations.md](c1f-duplicate-conversations.md)。

重复检查打在映射之后的 `session_conversation_id` 上，不打在源列上。DM 回填不再触发回滚。映射之后仍然重复，才整次回滚。

父链在三条 `INSERT…SELECT` 之后、提交之前。先拒绝重复的执行会话，再填父：

```sql
SELECT session_conversation_id FROM work_items
WHERE session_conversation_id IS NOT NULL
GROUP BY 1 HAVING COUNT(*) > 1;  -- 有行 → 整次回滚

UPDATE work_items AS w
SET parent_work_id = (
  SELECT p.id FROM work_items AS p
  WHERE p.session_conversation_id = w.origin_conversation_id AND p.id <> w.id
)
WHERE COALESCE(w.origin_conversation_id, '') <> '';
```

标量子查询命中多行时 SQLite 直接报错，事务回滚，不挑「最新的一条」。零行则父为 NULL。从 DM 派出的工单、从 DM 开的分身，父就是 NULL，与 `depth=1` 一致。从定时工人会话派发的工单也对不上父：`receiptConversation` 写入时已把 `sched:` 会话改成 DM（`work.ts`）。这是现有数据，不从 `runtime.db` 反推。

## 3. 步骤

一个迁移函数。`--dry-run` 做步骤 3–5 后 **ROLLBACK**（SQLite DDL 可回滚）。`--apply` 提交到步骤 5 为止。C1-f2 启动在 `listen` 前做步骤 1–6。步骤 7 只有 `--cleanup`。

幂等：没有 `work_items` → 全量做。有表但没有 `work_ledger_meta` → **中止**（半截，人来 DROP 或恢复备份），不补插。`phase=backfilled` → 只重跑步骤 5，不 INSERT、不覆盖。`phase=cleaned` → `--apply` 与 `--cleanup` 都当成功返回。

> D155 收窄了上面第三句：`phase='backfilled'` 之后再 `--apply` **只补插源表新增行 + 重跑步骤 5**（已有行永不覆盖，日志写「本次补插 N 行」），并且 `--cleanup` 前多一道「源表没有晚于 `migrated_at` 的行」的闸。两处偏离的理由与判据在 [c1f-drill-runbook.md](c1f-drill-runbook.md) §7.3 / §7.4。
>
> G-54（2026-11-11）改了步骤 7 的「步骤 5 再通过」：切换之后 `work_items` 只会长（新派单 / 新运行**只写新表**，
> 旧三表冻结），拿迁移时刻的双向对账当清理前置会让步骤 7 永远跑不动（QA 实测：`--apply` 后跑 40 分钟的副本再
> `--cleanup` = 6 项中止级、退出码 6）。步骤 7 的前置改为 **cleanup 口径**：① 源表 ⊆ `work_items`（源表每一行都要
> 在新表里，**漏迁照样中止**）② 逐状态计数只比 migrated 子集（`work_items` 里 id 在对应源表里的行）③ 行数不比。
> `--apply` / `--dry-run` / `--verify-only` / 启动闸门的步骤 5 **仍是双向**（`verifyWorkItems` 的 `scope: 'migration'`，
> 那几处库里还没有「切换后新写的行」）。父链 / `continue_of` / 重复会话 / §3.1 五列两种口径完全一致。
> 样例：`test/workitems-cli.test.ts` ⑮–⑱。>
>
> D214（2026-11-12）在 G-54 后面补了两个口子：① **裁剪缺口**——`pruneRoutineRows()` 只剪 `work_items`、旧表冻结，
> 「旧表 ⊆ 新表」这条前置会随每次重启变红（生产实测 558 / 540，32 行全在 `scheduled_task_runs`）；现在只有
> `--allow-pruned-source=<N>`（N = 三张表的总缺口数；逐行清单在拒绝与放行时都打）能放行，不带或数目不对一律退出 6。
> ② **`--verify-only` 在 `phase='cleaned'` 上不再 exit 4**：旧三表已 DROP = 无源可比，不再拿 `work_ledger_meta`
> 的死指纹去比会继续增长 / 被剪小的账本。判据与样例：`c1f-drill-runbook.md` §1.4、`test/migrate-work-items-gate.test.ts`。

| 步 | 前置 | 做什么 | 成功 | 失败时库的状态 | 回滚 |
|---|---|---|---|---|---|
| 1 在途 | 数据目录已定；本进程即将写 `bot.db` | 复用 `checkInFlightWork`（P-h）。不新写状态列表。`runtime.db` 只读 | `blocked=false` 且无 `error` 且文件在 | 与调用前相同 | 能。什么都没写 |
| 2 备份 | 步骤 1 过 | `<data>/backups/` 最新一套 `bot-*.db` 与 `runtime-*.db` 都 `integrity_check=ok` 就沿用。否则 `backupDatabases()`：`VACUUM INTO`，保留 5 份，目录和文件名同 D138 | 两份都 ok | 源库未改。半成品目标文件删掉 | 能。源库未改 |
| 3 建表 | 步骤 2 过；`openDb(bot.db)`；`BEGIN IMMEDIATE` | §1 的两张表 + 索引 | 新表在，旧三表行数未变 | ROLLBACK 则无新表 | 能 |
| 4 回填 | 同事务 | 按 §2 三条 `INSERT…SELECT`，再跑父链 SQL。跨表撞主键 → 回滚并报 id，不改号 | 行数与源表相等 | 旧三表未改 | 能 |
| 5 校验 | 同事务末尾 | 见下。通过后写入 `work_ledger_meta`（`phase='backfilled'`）并 COMMIT | 该行在，`integrity_check=ok` | 失败则 ROLLBACK，回到步骤 2 之后 | 能。已提交：`DROP TABLE work_items; DROP TABLE work_ledger_meta;` |
| 6 切换 | `phase=backfilled`；再跑步骤 5；尚未 `listen` | **提交点**。新代码只读写 `work_items`。日志写明未做步骤 7。然后才 `listen` | `GET /health` 200 | 不 `listen`，退出非 0。走升级时 D138 探活失败会退代码并恢复备份 | **能**，见 §4。不是不可回滚点 |
| 7 清理 | 显式 `--cleanup`；`phase=backfilled`；步骤 5 再通过（**cleanup 口径**：源表 ⊆ `work_items` + 只比 migrated 子集，见上方 G-54 注） | 单独事务，见下 | 三表不在 `sqlite_master`；计划 / 审批 / 审计还在 | 未提交则三表还在 | **不能。唯一不可回滚点** |

步骤 7 的 SQL 只删这三张表（索引随表走）：

```sql
DROP TABLE tasks;
DROP TABLE subagent_runs;
DROP TABLE scheduled_task_runs;
UPDATE work_ledger_meta SET phase = 'cleaned' WHERE id = 1;
```

**保留的列与表**（不要为了整齐删）：`scheduled_tasks` 全表；`approvals.task_id`；`audit.task_id`。id 仍指向已经搬进 `work_items` 的同一行。`work_items` 自己的列一步都不删。

步骤 5（全量才算过；抽样只进报告，每表最多 20 个 id，按 `created_at` 取头尾）：

1. 行数：`tasks` = `kind='assignment'`，`subagent_runs` = `kind='subagent'`，`scheduled_task_runs` = `kind='routine_run'`。
2. id 双向 `EXCEPT` 为空。
3. 按 `status` 分组计数一致。
4. `parent_work_id` 悬空为 0。递归超过 100 仍不到根 → 当环，中止。
5. `tasks.depth <> 父链边数+1`：不中止，id 进报告。
6. `schedule_id` 不在 `scheduled_tasks`：不中止，进报告（计划可删，运行历史还在）。
7. `approvals.task_id`、`audit.task_id` 非空且两张表都不认识：不中止，进报告。
8. `continue_of` 非空且不在 `work_items.id`：中止。源表没有该列则跳过。
9. 源行 `task_conversation_id = conversation_id` 但对应 `session_conversation_id` 不是 NULL：中止。条数本身不中止，写进报告。
10. `status='skipped'` 与 `skip_reason` 不自洽（`skipped` 没原因、或非 `skipped` 却有原因）：**不中止**，进报告。写口不会产生这种行（`scheduler.ts` 两处都同时写 `status` / `scheduled_at` / `skip_reason`），未知原因在 UI 落到「这次跳过」，不值得卡切换日。

`--dry-run` 看逻辑内容：没有 `work_items`，源表行数不变。不要用文件 mtime（ROLLBACK 后 WAL 仍可能碰文件）。

步骤 1 的判定比 D138 严：`checkInFlightWork` 在文件缺失或读失败时返回 `blocked=false` 并带说明 / `error`。迁移把这两种都当成失败。函数默认调用它；单测可以注入返回值。脚本不提供「跳过在途检查」的开关。

## 4. 回滚

> **警告：唯一不可回滚点是步骤 7。** DROP 一提交，旧三表不能从 `bot.db` 里找回来。不要先启动旧版本再恢复备份：旧代码 `migrate()` 是 `CREATE TABLE IF NOT EXISTS`，会建出**空**的三表，看板看起来像从来没有工单。

| 停在哪 | 怎么回到迁移前 |
|---|---|
| 步骤 1–2 | 不用做。备份文件可删 |
| 步骤 3–5 未提交 | 进程退出即 ROLLBACK |
| 步骤 5 已提交，且没有切换后的新写入（含已 `listen` 但没人派单） | 停进程。`DROP TABLE work_items; DROP TABLE work_ledger_meta;`。装回旧版本 |
| 步骤 6 已有新写入，步骤 7 未做 | 不能靠 DROP 新表（新行会丢，没有反向迁移）。停进程，走备份恢复 |
| 步骤 7 之后 | **不能**库内回滚。只能备份恢复；切换之后的新行同样没有 |

备份恢复用步骤 2 / D138 的 `VACUUM INTO` 文件（单文件，自带一致性，旁边没有 `-wal`）：

1. 停进程，确认没有写者。
2. 把现役 `bot.db`、`bot.db-wal`、`bot.db-shm` **三件一起**改名挪走。只挪主文件时，留下的 `-wal` 会在下次打开回放。
3. 把备份复制成 `bot.db`。不要在旁边放 `-wal` / `-shm`。
4. `PRAGMA integrity_check` 必须是 `ok`，再启动旧版本。
5. 这次迁移不写 `runtime.db`。只回滚步骤 7 时不必动它。整次 `runUpgrade()` 失败仍按 D138 两份一起恢复。

禁止 `cp` 热库。WAL 下主文件不含尚未 checkpoint 的已提交页，拷出来是一个能打开的坏库（D135、D138）。

## 5. 演练（C1-f2 的前置）

在 jp-arm 上对**副本**做。数据目录 `/home/ubuntu/pi-bot-rehearse-data`。端口从 3213 起取第一个空闲（`ss -ltn`，禁止 3210 / 3211 / 3212）。代码用实现 PR 的 worktree，不是本篇。

**在线复制推荐 `.backup`，不用 `VACUUM INTO`，不用 `cp`。** 生产还在服务时，`.backup` 走在线备份 API，按页复制，源库有写入会重试，产物是单文件。`VACUUM INTO` 整库重写，锁更久，留给已经决定停机的 D138。在生产机上由运维者执行（实现者不要连生产库）：

```bash
mkdir -p /tmp/pi-bot-rehearse
sqlite3 "file:/home/duwei/.pi-bot/bot.db?mode=ro" ".backup /tmp/pi-bot-rehearse/bot.db"
sqlite3 "file:/home/duwei/.pi-bot/runtime.db?mode=ro" ".backup /tmp/pi-bot-rehearse/runtime.db"
```

`mode=ro` 保证这两条不写源库。再打包同一时刻的 `bots/` 和 `settings.yaml`（`tar` 排除 `*.db*` 与 `backups/`）。最小集就是这两个库加这两样；缺了进程往往仍能 `listen`，但演练不算数。放到 jp-arm 的 `/home/ubuntu/pi-bot-rehearse-data/`。不要把 `-wal` / `-shm` 一并拷走。

记录：`--dry-run` 与 `--apply` 的墙钟时间；`bot.db` 前后字节（跑了 cleanup 再记一次）；三表与各 `status` 行数；父链条数；depth 对不上的条数；`integrity_check`；进程启动到 `GET /health` 200 的秒数（只记录，不设门槛）。`runtime.db` 的字节和 mtime 必须不变。

通过（逐条）：

- [ ] `--dry-run` 退出码 0；之后没有 `work_items`；源表行数不变
- [ ] `--apply` 后三表行数等于对应 `kind`，id 双向 `EXCEPT` 为空，按 status 计数一致
- [ ] 重复会话 id = 0（映射之后）；`parent_work_id` 悬空 = 0；环 = 0
- [ ] 源行 `task_conversation_id = conversation_id` 的，`session_conversation_id` 为 NULL；不因为这些行回滚
- [ ] depth 对不上的 id 有清单（允许非 0，不允许静默）
- [ ] `integrity_check` = `ok`；`phase` = `backfilled`；旧三表还在
- [ ] 再跑一次 `--apply`：行数不变，`MAX(updated_at)` 不变
- [ ] `runtime.db` 字节与 mtime 不变
- [ ] `PI_BOT_DATA` 指向副本、`PI_BOT_PORT` 为选定端口，`/health` 200 且 `status=ok`；日志写明未 cleanup
- [ ] 脚本拒绝 `~/.pi-bot`、`/home/duwei/.pi-bot`、`/home/ubuntu/pi-bot-dev-data`

演练默认不跑步骤 7。要验证清理：在副本上 `--cleanup`，确认三表消失且 `scheduled_tasks`、`approvals`、`audit` 还在，再用备份按 §4 恢复**这份副本**。不要在即将用于对照生产的那份副本上把步骤 7 留下。

清理现场：停进程，`rm -rf /home/ubuntu/pi-bot-rehearse-data`。实现 worktree 另行 `git worktree remove`。

## 6. `runtime.db`、旧代码、测试

**`runtime.db` 不动。** 它归 pi-durable。迁移函数只接受 `bot.db` 路径，打开别的文件就拒绝。在途检查复用 `checkInFlightWork` 的只读连接。不写 harness 任务，不加 `migrate()`（那是 C1-g）。`runtime_task_id` 是字符串，不是外键。共存方式就是步骤 1 和步骤 6 之前各读一次；读失败中止。

**不需要只读兼容层。** D24 / C1-4 已经否掉双写和双读。旧代码不认识 `work_items`，步骤 7 之前也不需要认识：旧三表还在。步骤 7 之后旧代码只会建出空表，所以退回旧版本的补救是 §4 的备份，不是一条读新表的分支。

| 进 `test/`（CI） | 一次性脚本 |
|---|---|
| 空库 `--apply` → 0 行，再跑一次无变化 | `scripts/migrate-work-items.ts`：默认 `--dry-run`；`--apply` 停在步骤 5；`--cleanup` 是步骤 7 |
| 老库夹具：父链、`depth>1` 且父会话没了、计划已删的运行、`notified_at`、`pending_change_id`、跨表撞 id | `scripts/rehearse-work-ledger.ts --data <副本>`：dry-run 再 apply，按 §5 打报告，非 0 即未通过。不启动 HTTP |
| `backfilled` 后再 apply 不改 `updated_at` | 两个脚本都拒绝已知的生产 / dev 数据目录 |
| 该中止的（重复会话、撞 id、悬空 `continue_of`）中止且库不变；该报告的不中止 | 起进程、探活、删目录由人按 §5 做 |
| `--dry-run` 之后没有 `work_items`；`--apply` 不 DROP；哨兵 `runtime.db` 字节不变 | |
| `--cleanup` 后三表没了，`scheduled_tasks` / `approvals.task_id` / `audit.task_id` 还在 | |

夹具用 `openDb(tmp)`，不碰真实数据目录。

## 7. 风险

| # | 触发条件 → 后果 → 缓解 |
|---|---|
| 1 | `cp` 热库 → 能打开的坏库，演练全是假结果 → 在线副本只用 `.backup`；停机备份只用 `VACUUM INTO` |
| 2 | 只把 `running` 当在途 → 重启打断 `waiting` / `sleeping`（D131.10）→ 步骤 1 复用 `checkInFlightWork`，不自己列状态 |
| 3 | `runtime.db` 读失败仍继续 → 可能在有活任务时删表 → 读失败就中止（§8.3） |
| 4 | 一个会话对上多行仍挑一行当父 → 工作树接错，级联取消打错人 → 多行直接回滚；零行留空并写入报告 |
| 5 | 步骤 6 之后又 `--apply` → 新写入被旧快照盖住 → `backfilled` 只重校验，不写行 |
| 6 | 步骤 7 之后先启动旧代码 → 空表盖住现场 → §4：先停、先换文件并确认旁边没有 `-wal`/`-shm`、再启动 |
| 7 | 步骤 6 与 7 之间派了新工单，再用 DROP 新表回滚 → 新工单消失 → 这个窗口只许探活，不许派新单；要留新单就不要回滚 |
| 8 | 脚本指到生产数据目录 → 在真库上 DROP → 拒绝 `~/.pi-bot`、`/home/duwei/.pi-bot`、dev 数据目录；本篇不连生产 |
| 9 | 只把源列 `HAVING COUNT(*)>1` 的组置空，留下唯一但等于 DM 的行 → 父链静默挂错，重复检查不拦 → 按等式处理全部这种行，不只处理重复组；不要另写会 `UPDATE tasks` 的修复开关 |
| 10 | **两条工单共用同一个非 DM 会话 → 映射后仍重复，实现会把两条都置 NULL 并继续（退出 0），而 §2 字面要求整次回滚** → 父链接不上但不会报错。实测只有**跳 kind**（task↔subagent）才回滚（`5` `duplicate-session`）。生产副本无此形状（206 行 206 会话，均为专属）；新代码写专属会话，不会造出这种行。**取舍：文档化偏离，不收窄 `duplicateConversations()`**（收窄会把已修好的 DM 回填行重新当成重复）；切到新代码前若又出现这种形状，用 `--verify-only` 的步骤 5 拦（G-39） |

## 8. 待拍板

正文按下面的推荐写死。不同意才改对应步骤。不新编号。

1. **步骤 7 不进启动。** 00 的 C1-f2 行写「同一 PR 删除旧表」。推荐：删除代码和 `--cleanup` 都在这个 PR，但 `listen` 前不 DROP。若要求与 00 字面一致，把步骤 7 并进同一次启动；它仍是唯一不可回滚点，演练必须在副本上跑完 `--cleanup` 才能发版。
2. **`depth>1` 且父对不上：报告，不中止。** 父会话可能已不在三表里。多匹配、环、撞 id、悬空 `continue_of` 仍然中止。
3. **`runtime.db` 读失败：中止。** 不沿用 D138「检查失败就当没有在途」。
4. **DM 回填不占执行会话。** 推荐已写入 §2：`task_conversation_id = conversation_id` 则 `session_conversation_id` 为 NULL。不同意的做法是维持「源列重复即回滚」，这份金样本就不能迁移，得先改生产数据。不新编号。
