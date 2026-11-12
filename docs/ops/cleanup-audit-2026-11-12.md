# 步骤 7（DROP 旧三表）独立复核 — 2026-11-12

**结论：现在不能删。** `npm run migrate:work-items -- --cleanup` 在今天的生产快照上 **exit 6**（对账前置拒绝），在生产上还会先被 **exit 3**（在途工作）挡住。
但**「删」这个动作本身经实测是安全的**：删完起实例，四类接口全部 200，旧表不会被 `migrate()` 重建，`--apply` / `--cleanup` 重跑是 no-op，`integrity_check` ok。
唯一阻塞是**对账口径与定时运行保留窗口打架**：32 行 `routine_run` 在账本里已被保留窗口剪掉、旧表里还在，`--cleanup` 判它们「漏迁」直接拒绝。

| 数字 | 值 |
|---|---|
| 旧三表行数 | **558**（tasks 410 / subagent_runs 15 / scheduled_task_runs 133） |
| 账本 `work_items` 行数 | **540**（assignment 418 / subagent 15 / routine_run 107） |
| 差额 | **32 行旧表有、账本没有**（全部在 `scheduled_task_runs`）；反向 14 行账本有、旧表没有（切换后新增，正常） |

一句话给决策：**动作安全，工具不让跑。** 32 行缺口怎么处理（剪旧表 or 放开口径）定了、再挑一个没有 cron 闹钟的窗口，就能做。

---

## 0. 复核范围与环境

| 项 | 值 |
|---|---|
| 复核对象 | `origin/master` @ `e27796d`（Merge PR #249） |
| worktree | `/home/ubuntu/pi-bot-wt/qa-cleanup-audit`（`git worktree add -b qa/cleanup-audit origin/master`） |
| 临时数据目录 | `/home/ubuntu/pi-bot-wt-data/qa-cleanup-audit`（复制品，禁止写生产） |
| 端口 | 3216（起实例前 `ss -ltn` 确认空闲；跑完 kill） |
| 生产数据 | 只读导出，未改 `/home/duwei/**`，未动 3210 |

本单**没有**复用主控的 `--verify-only` 结论；下面 §2 的对账、§3 的 grep、§4 的实跑都是独立做的。

---

## 1. 生产快照（只读导出）

导出方式（两条都只读；**不是 `cp`，也不是 `VACUUM INTO` 到生产目录**）：

```bash
# 本机（生产宿主），13:04 +08:00
mkdir -p /tmp/qa-cleanup-audit-export
sqlite3 "file:/home/duwei/.pi-bot/bot.db?mode=ro"     ".backup /tmp/qa-cleanup-audit-export/bot.db"
sqlite3 "file:/home/duwei/.pi-bot/runtime.db?mode=ro" ".backup /tmp/qa-cleanup-audit-export/runtime.db"
sha256sum /tmp/qa-cleanup-audit-export/*.db
# 只取 runtime.db 的「在途」判定所需：tasks 表里 status <> 'terminal' 的 20 行
sqlite3 /tmp/qa-cleanup-audit-export/runtime.db ".schema tasks" > runtime_tasks_schema.sql
sqlite3 /tmp/qa-cleanup-audit-export/runtime-inflight.db < runtime_tasks_schema.sql
sqlite3 /tmp/qa-cleanup-audit-export/runtime.db \
  "ATTACH 'runtime-inflight.db' AS o; INSERT INTO o.tasks SELECT * FROM tasks WHERE status <> 'terminal';"
```

| 文件 | 源大小（mtime） | 导出件大小 | sha256（导出件） | 导出时刻（+08:00） |
|---|---|---|---|---|
| `bot.db` | 7,827,456 B（11-12 12:16） | 7,876,608 B | `d52a5550165e785eb362da8958dc04460d48922009131b790cb53bddaef51f10` | 13:04:26 → 13:04:28 |
| `runtime.db` | 425,000,960 B（11-12 13:04） | 425,095,168 B | `aec2da8bd34fd218409066de64cacbf7323ce4c18784b20aa3086b4b7f8a8172` | 13:04:28 |
| `runtime-inflight.db` | — | 61,440 B | `e7179839bc861b67eb760c68926c69636c49c5d4ecb74224a01cf0d1ed5cd9ee` | 13:04:52 |

说明：

- 生产库是 WAL 模式，`.backup` 会把 WAL 内容并进快照，所以导出件比源文件大；**sha256 指导出件**。源文件与 `-wal` 从头到尾没被写过。
- `runtime-inflight.db` 只有 `tasks` 表 + 20 行：`running 10 / sleeping 7 / waiting 3`，用于「在途」判断。
- 传输到 jp-arm 后 sha256 逐个比对一致（见 §4 第 0 步）。

---

## 2. 独立对账（D166 cleanup 口径：`(id, kind)`）

脚本：`/home/ubuntu/qa-cleanup-audit-data/reconcile.mjs`（`node:sqlite` 只读打开，js 见附录 A）。

```bash
node reconcile.mjs bot.db runtime-inflight.db
```

| 旧表 | 行数 | `work_ledger_meta` 指纹 | 账本同 kind 行数 | 旧表有/账本无 | 账本有/旧表无 | 旧表最新时间 | 晚于 `migrated_at` |
|---|---|---|---|---|---|---|---|
| `tasks` | 410 | 410 | 418（assignment） | **0** | 8 | 1794452995763 | **0** |
| `subagent_runs` | 15 | 15 | 15（subagent） | **0** | 0 | 1794396091226 | **0** |
| `scheduled_task_runs` | 133 | 133 | 107（routine_run） | **32** | 6 | 1794452409499 | **0** |
| 合计 | **558** | 558 | **540** | **32** | 14 | | **0** |

`work_ledger_meta`：`id=1, phase=backfilled, tasks_n=410, subagent_n=15, routine_n=133, migrated_at=1794453953687`
= `2026-11-12T03:25:53.687Z` = **11:25:53 +08:00**。

**G-58 新行闸：干净。** 三张表的最新行都早于 `migrated_at`，`--cleanup` 自己也打了
`[步骤 7] 新行闸：源表最新的行都不晚于 migrated_at（2026-11-12 03:25:53.687 UTC）`。
所以「有行没迁」不是回滚窗口里新写进来的，是**迁移之后被保留窗口剪掉的**（见 §2.1）。

### 2.1 缺口 32 行（旧表有、账本没有）

- 全部属于 `schedule_id = st_c5108754`（「testmate-feedback-patrol」），全部 `status = completed`
- `started_at` 1794182400001 ~ 1794281400001 —— 该计划**最早的一批**
- 旧表该计划 80 行；账本该计划 52 行（50 completed + 2 failed），旧表 78 completed + 2 failed

机制（这是本单最该记的一条）：

- `pruneRoutineRows()`（`src/runtime/work-items-mutate.ts:450`，`SCHEDULE_RUNS_PER_TASK = 50`，`src/db.ts:47`）
  在**每次** `platform.start()` 跑（`src/runtime/platform.ts:2524`），每个计划**每个池**保留最近 50 行，
  **只 DELETE `work_items`**，不碰旧表。
- 切换之后旧表不再是写口（`src/runtime/routine-settle.ts:15` 明说「不往旧表插行」），也**没有任何代码剪旧表**。
- 于是：**旧表冻结，账本继续按保留窗口收缩 → 缺口只增不减，每重启一次更大。**
- 实测增量：我在临时副本上起一次实例（§4 第 7 步），`work_items` 从 540 → **538**（日志 `retention: pruned ... 2 scheduled run(s)`）。

这 32 行在 UI 里本来就已经看不到（保留窗口外），所以**删掉它们不改变任何界面**；但它们确实是这批历史的唯一剩余记录。

### 2.2 账本多出 14 行（账本有、旧表没有）

- `subagent` 0 行；`assignment` 8 行；`routine_run` 6 行
- `created_at` **全部晚于** `migrated_at`（assignment 1794456758042~1794459832522；routine_run 1794454200004~1794459600113）
- 这是切换后新代码写进 `work_items` 的行（不双写，符合方案 §4）。cleanup 口径本来就不比这两个方向，非问题。

### 2.3 观察项（不阻塞）

- `--verify-only`（migration 口径）的 depth 检查：2 行 `tmw9x6hk0nwe` / `tmw9x6hkiw0e`（`tasks.depth=2` 但父链 1），
  工具自己标「只报告，不中止」。
- migration 口径的 status 漂移（`completed 364/361`、`running 5/0`）来自切换后新写口推进同一行，cleanup 口径故意不比（G-57）。

---

## 3. 反向验证：删掉旧三表，还有谁读不到东西？

方法：全仓库 grep（`FROM|INTO|UPDATE|JOIN|TABLE` + 三个表名，以及裸字符串），逐条看调用链与守卫；
再在 §4 用真实实例验证。命令见附录 B。

### 3.1 结论

**没有一处运行期读路径会在 DROP 之后抛 `no such table`。** 所有引用归三类：迁移机器（有守卫）、
`BotDb.migrate()`（有 `phase='cleaned'` 守卫）、`runtime.db` 自己的 `tasks`（另一个库，不受影响）。

### 3.2 清单

| 位置 | 读/写什么 | 有没有 cleaned 保护 | 证据 |
|---|---|---|---|
| `src/db.ts:264,376` | 旧三表 DDL（`CREATE TABLE IF NOT EXISTS`） | ✅ `legacy = !legacyBoardTablesDropped()`（`:248-263`，读 `work_ledger_meta.phase`，表/行不在就按「还在」） | 起实例后旧表仍全不在（§4 第 10 步） |
| `src/db.ts:426-431` | `dropTeamColumns` / `migrateCollaborationV2` / `migrateTurnLimitColumns` | ✅ 整块在 `if (legacy) {}` 里 | 同上 |
| `src/db.ts:431,433` | `migrateScheduledDelivery(legacy)` / `createHotPathIndexes(legacy)` | ✅ 函数内 `if (!legacy) return`（`:658`、`:701`） | 同上 |
| `src/db.ts:610-846` | 旧表的 `ALTER TABLE` / 一次性 `INSERT..SELECT` / `UPDATE` / `DELETE` | ✅ 都在上面四步里 | 同上 |
| `src/runtime/work-items-boot.ts:178` | 启动闸门 | ✅ `phase==='cleaned'` → 立刻 `return`，**在任何源表读取之前** | 实例日志 `[c1f2] phase=cleaned；步骤 7 已完成；不补插` |
| `src/runtime/work-items-write.ts:301/333/361` | `SELECT * FROM tasks / subagent_runs / scheduled_task_runs` | ✅ 只在 `backfillWorkItems()`；`work-items-write.ts:590` 见 `phase='cleaned'` 直接返回；boot 更早返回 | §4 第 5/6 步 no-op |
| `src/runtime/work-items-verify.ts:245-253` | `sourceWatermark()` 的 `MAX(...)` | ✅ `tableExists()` 守卫，表不在 → `latest=null` | `--verify-only` 在 cleaned 库上不抛错，只报行数（§5 P2） |
| `src/runtime/work-items-verify.ts:458-460` | `readSource()` 三张表 | ✅ 表不在 → `rows=null` → 跳过 id 双向 EXCEPT，改与 meta 比 | 同上 |
| `src/runtime/work-items-verify.ts:699` | `SELECT id FROM tasks ...`（§2 的 DM 会话判据） | ✅ `if (tasks != null)` | 同上 |
| `src/runtime/work-items-rehearse.ts:90,117-121,139,158-161,182-214` | 演练四组数 | ✅ `available` / `tableColumns(db,'tasks') == null` 守卫 | cleaned 库上全部打 `n/a（源表 / 列不在）`（§4 第 11 步） |
| `src/cli/work-items-migrate.ts:521,581` | `--apply` / `--cleanup` | ✅ `phase='cleaned'` 早退 | §4 第 5/6/9 步 exit 0 |
| `src/cli/upgrade-guard.ts:297,435` | `FROM tasks` —— **`runtime.db` 的 durable `tasks`**（另一库、另一 schema） | 不适用（跟 bot.db 旧表无关）；看板名册已改读 `work_items`（`:354-390`） | `/api/system/upgrade-status` 200 |
| `src/runtime/{work,collab-service,retention-trash,platform,routine-settle}.ts`、`domain/types.ts` | 只有注释 / 字段名提到旧表 | 无 SQL | grep 无命中 |
| `web/src/**` | 只走 HTTP，不碰表 | — | — |

### 3.3 写口确认

全仓库**唯一**的旧表写语句在 `src/db.ts:795-846`（`migrateCollaborationV2()` 的一次性搬迁），受 `if (legacy)` 保护。
切换后没有任何代码写旧表 —— 所以 DROP **不会丢掉「本该被写」的行**，缺的 32 行是保留窗口剪掉的（§2.1）。

### 3.4 回滚这件事要单独说

DROP 之后**不能靠回滚代码恢复看板**：`phase='cleaned'` 守卫是 `643fc89`（C1-f2 工单 D）才引入的，旧版本没有它，
开机就会把旧三表重建为空表，看板 / 定时历史全空。`--cleanup` 动手前强制做一套**新**备份（不复用旧备份），
实测产出 `backups/bot-2026-11-12T05-13-23-748Z.db`（7,532,544 B）+ `runtime-...db`（412,823,552 B），回滚只能回到这一份。

---

## 4. 临时库实跑（真 DROP + 端口 3216）

数据目录 `/home/ubuntu/pi-bot-wt-data/qa-cleanup-audit`（生产 `bot.db` 副本 + 生产 `runtime.db` 副本 + `bots/` 等配置副本，22 MB）。
**隔离动作（只作用于副本）**：把副本 `runtime.db` 里 20 个非 terminal 任务标成 terminal（否则起实例会恢复执行 ⇒ 真调模型）；
`submissions` 的 11 条 `queued/placed` 标 `done`；7 只 `scheduled_tasks` 全部停用。脚本：`neutralize.mjs` / `quiesce-boot.mjs`。

| # | 命令 | 退出码 | 关键输出 |
|---|---|---|---|
| 0 | `cp` 生产 `bot.db` → 副本；两边 sha256 比对 | — | `d52a5550…` 一致 |
| 1 | `node --import tsx scripts/migrate-work-items.ts --verify-only --data <副本>` | **4** | 6 项中止级：`tasks 410 vs 418`、`scheduled_task_runs 133 vs 107`、id 集 `源有 32 个新表没有`… |
| 2 | `--cleanup`（未隔离 runtime.db 时） | **3** | `[步骤 1] 中止：还有工作在途（20 项）` |
| 3 | `--cleanup`（隔离后，生产快照原样） | **6** | `[步骤 7] 拒绝：步骤 5 对账没通过（规格步骤 7 的前置「步骤 5 再通过」）` |
| 4 | 数据动作：删掉 32 行「保留窗口已从 work_items 剪掉」的旧 `routine_run`（anti-join 计算，不硬编码） | — | `scheduled_task_runs: 133 -> 101` |
| 5 | `--cleanup` | **0** | `[步骤 7] 已 DROP：tasks, subagent_runs, scheduled_task_runs`；`保留：scheduled_tasks / approvals / audit / work_items 一行未动；phase=cleaned`；备份 bot 7,532,544 B + runtime 412,823,552 B |
| 6 | 删后状态（`check.mjs`） | — | 旧三表 + 7 个旧索引全 `false`；`work_items 540`；`phase=cleaned`；`integrity_check: ok`；`foreign_key_check: 0` |
| 7 | `PI_BOT_DATA=<副本> PI_BOT_PORT=3216 node --import tsx src/server.ts` | — | `[c1f2] phase=cleaned；步骤 7 已完成；不补插` → `thread_index reconciled: 496` → `platform ready` → `listening on http://localhost:3216` |
| 8 | 接口烟测（见下表） | 200 | 全部 200 |
| 9 | 起实例后 `--apply` / `--cleanup` | **0 / 0** | `phase=cleaned（步骤 7 已做）：无需变更，不备份也不写` / `phase=cleaned：旧三表已经删过，无需变更` |
| 10 | 起实例后查 `sqlite_master` | — | 旧三表与旧索引**仍然全不在**（`migrate()` 没重建） |
| 11 | 起实例后 `--verify-only` | **4** | `✗ kind=assignment 418 行 vs 指纹 410`、`✗ kind=routine_run 107 行 vs 指纹 133`（见 §5 P2） |

### 4.1 接口烟测（cleaned 库，端口 3216）

| 面 | 接口 | 结果 |
|---|---|---|
| 健康 | `GET /health` | 200 `{"status":"ok",...}` |
| 侧栏 | `GET /api/bootstrap` / `/api/bots` / `/api/unread` / `/api/trash` | 200（29.2 KB / 6.0 KB / 3.9 KB / `{"entries":[],"retentionDays":7}`） |
| 线程 | `GET /api/threads?botId=bot-042y` / `/api/threads/83978` / `/api/threads/83978/entries` | 200（1 条 / 4.8 KB / 4.5 KB） |
| 看板 | `GET /api/tasks` / `/api/subagents` / `/api/tasks/<id>` | 200（3.1 MB / 156 KB / 3.8 KB） |
| 定时任务 | `GET /api/schedules` / `/api/schedules/st_c5108754/runs` / `.../runs/<id>/entries` | 200（18.4 KB / 11.6 KB / 7.4 KB） |
| 升级闸门 | `GET /api/system/upgrade-status` / `/api/system/stale-work` / `/api/system/version` | 200（`{"report":null}` / `total:0` / `0.7.0 @ e27796d`） |

- 实例日志**没有**任何 `no such table` / `ERROR`（`grep -nE "ERROR|no such table|Error:" /tmp/qa-cleanup-instance.log` 空）。
- 首次烟测时 `/health`、`/api/bootstrap`、`/api/bots` 曾出现 `HTTP 000`（实例刚 `listen`、维护备份在跑），30 秒后重测全 200 —— 与 DROP 无关，记在这里免得别人照着跑以为失败。
- 日志里 6 条 `reconciled board task …：启动对账：任务在运行时侧已不存在` 是**我把副本 runtime 的在途任务全标 terminal 的副作用**，不是 DROP 造成的（生产上等在途结束再删就不会出现）。
- 跑完 `kill <pid>`，`ss -ltn | grep 3216` → 端口已释放。

---

## 5. 问题清单（按严重度）

### P0-1 对账口径与保留窗口打架 → `--cleanup` exit 6

> **【已修：D214】** 选了 B 之后那一半里的「显式开关」：`--allow-pruned-source=<N>`（逐行清单 + 数目对不上也拒绝），
> 手工剪旧表那条路（下面 A）否掉。判据见 `docs/archive/refactor/c1f-drill-runbook.md` §1.4 的 D214 段。

`work-items-verify.ts` 的 cleanup 口径要求「旧三表每一行都还在 `work_items`（按 id + kind）」，
但 `pruneRoutineRows()` 每次启动只剪账本、不剪旧表（§2.1），所以**迁移之后只要重启过一次，缺口就出现**，
高频计划（保留窗口 50）尤其明显。今天 32 行，且会随重启继续变大。

两条路（**都不在本单实施**，等 PM / 架构师定）：

- **A. 不改代码**：步骤 7 前先在旧表上按同一窗口剪一次，再 `--cleanup`。本单实测这条路 **exit 0**（§4 第 4/5 步）。
  代价：这 32 行历史永久消失（它们已在 UI 保留窗口外，删了界面不变）。
- **B. 改代码**：cleanup 口径把「源表行不在账本、且该行时间早于账本同计划最早行」判成 retention 剪掉的、不中止；
  或加 `--allow-pruned-source` 显式开关（与 `--allow-newer-source` 同族，默认仍拒绝）。

### P0-2 在途闸 → `--cleanup` 在生产会 exit 3

生产快照有 **20 项在途**：`running 10 / sleeping 7 / waiting 3`。
其中 **7 个 `sleeping` 是 cron 的 wait 闹钟**（G-1a「升级在途闸门把睡着的定时闹钟当成在途」正在修的就是这个）——
它们可能长期存在，导致 `--cleanup` **等不到干净窗口**。步骤 7 必须安排在「没有 cron 闹钟 + 没有在跑工单」的窗口，
或者先合入 G-1a。

### P1 缺口随时间增长

「`--apply` → 观察一段时间 → 再 `--cleanup`」这条路天然会红。要么按 B 修口径，要么在 runbook 里写死
「`--apply` 之后尽快 `--cleanup`，中间不要重启服务」。

### P2 cleanup 之后 `--verify-only` 永久 exit 4

> **【已修：D214】** 走「cleaned 相位下不比行数」那条：旧三表不在 = 这一半校验通过，只打一条「旧三表已删除，无源可比」。

`work_ledger_meta` 的 `tasks_n/subagent_n/routine_n` 是回填时刻的指纹；cleaned 相位下 verify 拿它跟**现在的**
`work_items` 比，而账本会继续新增（+8 assignment）和被剪（-32 routine_run）→ 永远不符。
DROP 之后没有自动路径跑 verify（boot 在 cleaned 直接返回），不影响运行；但人工体检会一直看到红。
建议：cleanup 时把当时的 `work_items` 计数写进 meta（或 cleaned 相位下不比行数）。

### P3 CLI 文档与实现的小出入

CLI 头注说「`phase='cleaned'` 上重跑 apply / cleanup 返回 0」，但步骤 1 的在途检查在 cleaned 早退**之前**跑：
有在途时 cleaned 库上的 `--apply` 也是 exit 3（本单实测到）。建议把 cleaned 判断提到在途检查之前，或文档补一句。

---

## 6. 结论

| 问题 | 判定 |
|---|---|
| 删了会不会坏？ | **不会。** 反向验证无运行期读路径依赖旧三表；实测四类接口 200、旧表不被 `migrate()` 重建、`integrity_check ok`、apply/cleanup 重跑 no-op |
| 现在能不能删？ | **不能。** 生产快照 `--cleanup` → exit 6（32 行缺口）；生产上还会先 exit 3（20 项在途，含 7 个 cron sleeping 闹钟） |
| 需要先做什么 | ① 32 行缺口的口径决定（A 剪旧表 / B 改口径）；② 挑干净窗口（等 G-1a 或手动压掉闹钟） |

---

## 7. 复现步骤

```bash
# 0) 生产只读导出（在生产宿主上）
mkdir -p /tmp/qa-cleanup-audit-export
sqlite3 "file:/home/duwei/.pi-bot/bot.db?mode=ro"     ".backup /tmp/qa-cleanup-audit-export/bot.db"
sqlite3 "file:/home/duwei/.pi-bot/runtime.db?mode=ro" ".backup /tmp/qa-cleanup-audit-export/runtime.db"
sha256sum /tmp/qa-cleanup-audit-export/*.db

# 1) jp-arm 上准备
git -C /home/ubuntu/pi-bot-dev worktree add -b qa/cleanup-audit /home/ubuntu/pi-bot-wt/qa-cleanup-audit origin/master
cd /home/ubuntu/pi-bot-wt/qa-cleanup-audit && npm ci
mkdir -p /home/ubuntu/pi-bot-wt-data/qa-cleanup-audit
# 把导出件 + 生产 bots/ 等配置放进临时目录；脚本在 /home/ubuntu/qa-cleanup-audit-data/

# 2) 对账（不需起服务）
node /home/ubuntu/qa-cleanup-audit-data/reconcile.mjs <临时目录>/bot.db <临时目录>/runtime-inflight.db

# 3) 复现 exit 6（生产快照原样）
node --import tsx scripts/migrate-work-items.ts --cleanup --data <临时目录>; echo "exit=$?"   # → 6

# 4) 复现「剪掉 32 行后能删」
node /home/ubuntu/qa-cleanup-audit-data/prune-legacy.mjs <临时目录>/bot.db    # 133 -> 101
node --import tsx scripts/migrate-work-items.ts --cleanup --data <临时目录>; echo "exit=$?"   # → 0
node /home/ubuntu/qa-cleanup-audit-data/check.mjs <临时目录>/bot.db           # 旧表全 false / phase=cleaned

# 5) 起实例（先做隔离：见 neutralize.mjs / quiesce-boot.mjs）
PI_BOT_DATA=<临时目录> PI_BOT_PORT=3216 node --import tsx src/server.ts &
curl -s localhost:3216/health
curl -s "localhost:3216/api/tasks" -o /dev/null -w '%{http_code}\n'
kill %1
```

附录脚本（都在 `/home/ubuntu/qa-cleanup-audit-data/`）：`reconcile.mjs`（对账）、`prune-legacy.mjs`（anti-join 剪旧表）、
`check.mjs`（删后状态）、`neutralize.mjs`（副本 runtime 去在途）、`quiesce-boot.mjs`（副本关调度/队列）、`dig.mjs`（缺口明细）。

---

## 8. 没验证的 / 边界

- **没在生产上跑**：全部动作在只读副本 + 临时目录里做；生产 `bot.db` / `runtime.db` 只被 `.backup` 读过。
- **没验前端渲染**：只打 HTTP 接口，没起浏览器逐屏看（本单范围是后端可读性）。
- 32 行缺口只核了 `id / status / started_at / schedule_id`，没逐条比对 `result` 文本。
- `runtime.db` 只导出了非 terminal 的 `tasks` 行做在途判断；完整 `runtime.db` 另有一份副本用于起实例。
- 副本起实例时把在途任务标 terminal、停用了 7 只计划 —— 这些是**隔离动作**，不改变关于 DROP 的结论。
