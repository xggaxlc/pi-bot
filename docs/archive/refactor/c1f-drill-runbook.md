# C1-f 停机迁移演练 runbook

> 读者：QA 照着做，开发按同一份判据准备脚本。规格：[01-spec-workitems-migration.md](01-spec-workitems-migration.md)。9 组重复会话的事实和映射取舍在 [c1f-duplicate-conversations.md](c1f-duplicate-conversations.md)。不新编号。
> 任务单基线 `origin/master` @ `763d99e`。开分支时 master 已快进到 `50d05c0`（PR #142，不碰迁移规格）。两提交上该规格文件字节相同，迁移脚本都还不在。
>
> **结论。** 源表仍有 9 组重复的 `task_conversation_id`（63 行），查询见 C8，不要改副本。这 63 行都是执行者 DM 被回填进执行会话，不是共用工人会话。规格 §2 把 `task_conversation_id = conversation_id` 映射成 `session_conversation_id = NULL`（66 行：63 加上 3 行不重复的）。映射之后重复检查为 0，`--dry-run` 和 `--apply` 可以退出 0。退出码 0 不再自动判失败。旧三表行数仍然不许变。
>
> **会话内容与生产不一致。** 生产 `runtime.db`（约 268MB）没有放进金样本。本演练用现场建的空库。在途检查只说明这只空库里没有 harness 任务，不能说明生产没有在途。

## 1. 前置

### 1.1 金样本

只读目录 `$GOLD=/home/ubuntu/pi-bot-rehearse-data`。里面应当只有两个文件。不要往这里解压，不要用 sqlite 打开。

| 文件 | 字节 | sha256 |
|---|---|---|
| `bot.db` | 2543616 | `07b02020d99ad3d44c6e2d99cc6bb612a7249bef0f032d682b0faa677a0f497b` |
| `config.tgz` | 10160472 | `0f00d81f8e2004e6202b6a9b4e848a5ab975c2ed527f0e944350f27efbd411a9` |

`config.tgz` 解开是 `settings.yaml`、`groups.yaml`、`environments.yaml`、`USER.md`、`bots/`。没有 `runtime.db`。记录里不要粘贴 yaml。

jp-arm 没有 `sqlite3` CLI。查询只用 Node 的 `node:sqlite`。**禁止** `new DatabaseSync(路径)`，哪怕 `{readOnly:true}`：WAL 库这样打开会在旁边造出 `-wal`/`-shm`（0 字节 wal 也算）。只允许 URI `file:<绝对路径>?mode=ro&immutable=1`。该 URI 不读已有的 `-wal`；旁边若有非空 `-wal`，查询结果作废，按 §4 中止。

### 1.2 工作目录

每次从金样本新做一份。失败就整个删掉重来，不在副本上 `UPDATE`。`$DRILL` 就是 `PI_BOT_DATA`。

```bash
export GOLD=/home/ubuntu/pi-bot-rehearse-data
export DRILL=/home/ubuntu/pi-bot-drill/c1f
rm -rf "$DRILL" && mkdir -p "$DRILL"
cp -a "$GOLD/bot.db" "$DRILL/bot.db"
tar -xzf "$GOLD/config.tgz" -C "$DRILL"
# runtime.db：本副本没有它（268MB 没拷）。用 0 字节空库，不要自己建 tasks 表——
# pi-durable 的迁移会撞 `table tasks already exists`，C13 直接起不来（G-40，实测）。
: > "$DRILL/runtime.db"
sha256sum "$DRILL/runtime.db" | awk '{print $1}' > "$DRILL/runtime.sha"
```

**为什么是 0 字节而不是建 `tasks` 表**：`C10` 要验「缺文件 / 0 字节 / 有非终态行」三种 → 退出 3；`C13` 要验「启动能 listen」。而手建一个 `tasks` 表会让 pi-durable 的 schema 迁移撞名失败，C13 必红（2026-11-11 QA 实测，G-40）。真要造「有非终态行」的夹具，另解压一份、**只在验证 C10 时用**，不要拿它跑 C13。

> **⚠️ G-53（2026-11-11，D 接线后）：`C13` 不能用 0 字节库了。** 启动闸门（C1-f2 工单 D，PR #184）现在自己会读 `runtime.db` 的 `tasks` 表做在途检查；0 字节库会报「读 …/runtime.db 失败（no such table: tasks）」并 **`EXIT=3`**，而 C13 期望 `/health` 200 → **彩排会得到一个假 FAIL**。
>
> **做法**：C13 用一份**schema 正确、`tasks` 零行**的 `runtime.db`——最省事的生成方式是用空数据目录真起一次服务（`PI_BOT_DATA=<空目录> PI_BOT_PORT=<空闲端口> npx tsx src/server.ts`，起来后停掉），把那个 `runtime.db` 拷进 `$DRILL`，**并同时拷 `.db-wal`/`.db-shm` 或确认它们为 0 字节**（先 `PRAGMA wal_checkpoint(TRUNCATE)` 再停更稳）。
> **0 字节库只留给 `C10`**（验「缺文件 / 0 字节 → 退出 3」）。
>
> **【实测 2026-11-11，jp-arm，`origin/master` @ `0e4a0c8】这条修法有效，C13 不再假 FAIL。** 用空数据目录真起一次服务（`node --import tsx src/server.ts`，端口空闲）→ 起来后 `PRAGMA wal_checkpoint(TRUNCATE)` → SIGTERM → 停后再 checkpoint 一次 → 拷库：得到 **122880 B、9 张表（含 `tasks`）、`tasks` 0 行、`durable_schema.version=2`、`integrity_check=ok`、没有 `-wal`/`-shm`** 的夹具。把它放进 `$DRILL`（金样本 `bot.db` + 解开的 `config.tgz`）后，C13：**`/health` 200 且 `status=ok`**（这一次 4.019 s），日志三行 `[c1f2]`（步骤 2 备份 → 步骤 3–5 回填 `inserted=360` → **步骤 6 已提交；未做步骤 7**），旧三表仍在、`work_items` 在、`integrity_check=ok`。同一份 0 字节库跑 C10 仍是 **`EXIT=3`**（`[步骤 1] 中止：读 runtime.db 失败（no such table: tasks）`），**缺文件**也是 `EXIT=3`。旁注：启动后 `work_items` 是 **363** 行而不是 360——多出的 3 条是启动后新代码写的 `skipped` 定时运行（`restart-miss`），源三表仍是 `272 / 9 / 79`，正好反证「新代码只读写 `work_items`」（同一次启动把 5 条 `running` 对账成 `failed`，是空 `runtime.db` 夹具的已知后果，见 §7 第 1 条）。

端口从 3213 起第一个空闲。禁止 3210（生产）、3211（dev）、3212（QA）。本副本预期不会 `listen`（C13）。

```bash
PORT=3213
while ss -ltn | awk '{print $4}' | grep -Eq "(^|:)${PORT}$"; do PORT=$((PORT+1)); done
if [ "$PORT" -gt 3229 ]; then echo "no free port"; exit 1; fi
export PORT && echo "PORT=$PORT"
export IMPL=/home/ubuntu/pi-bot-wt/<实现 slug>
```

`IMPL` 是实现 PR 的 worktree，不是本 runbook 的 worktree。脚本落地前，标【待实现】的命令会因找不到文件失败，那不算出演练结果。（`scripts/migrate-work-items.ts` 已在 `feat/workitems-cli` / D155 落地，C10–C12 的标记已改。）

### 1.4 退出码（`scripts/migrate-work-items.ts`）

四种模式：**默认（`--dry-run`）只报告**，步骤 3–5 在事务里跑完就 `ROLLBACK`（库一个字节不改）；`--apply` 才写；`--verify-only` 只读对账；`--cleanup` 是步骤 7，只能显式跑。同一张表在脚本头注释里。

| 码 | 含义 | 判据里怎么用 | 怎么办 |
| ---: | --- | --- | --- |
| `0` | 该做的都做了 / 无需变更（含 `phase='cleaned'` 上重跑 apply、cleanup） | C11 三次都要 `0` | 看输出里的行数摘要与 `phase` |
| `2` | 输入不合法或**拒绝的目录**（参数冲突、`bot.db` 不存在、碰了 `/home/duwei/.pi-bot`、`/home/ubuntu/pi-bot-dev-data`、`~/.pi-bot` 形状、带 `pi-bot-rehearse-data` 的路径） | C2 的目录断言与本节同口径；C1-f2 §5「仍拒绝 `$DATA`」也是它 | 换 `--data`。`--i-know-what-im-doing` **只给演练副本**用，它只跳过这一道闸 |
| `3` | 在途工作没清：`runtime.db` 缺失 / 读失败 / `status <> 'terminal'` 非空 | C10 两次都必须非 0，且日志能看出是步骤 1 | 先取消或等结束；缺文件时先查数据目录对不对。**没有**跳过开关 |
| `4` | 对账不符（步骤 5 的中止级项：行数 / id 双向 EXCEPT / status 分布 / 父链悬空 / `continue_of` 悬空 / 映射后重复会话 / DM 会话没置空） | 出现即中止，不要 `--apply` | 按输出里 `✗` 的 id 回查源表；不要改源表，不要手 DROP |
| `5` | 迁移中止 / 回滚 / 备份失败 / 写层拒绝（撞 id、映射后重复会话、半截迁移「表在但没 meta」、**父链成环**） | 日志里有 `code`，库里没有半截 | 修掉原因再跑；半截只能人 DROP 新表或恢复备份 |
| `6` | cleanup 前置不满足：没回填、**cleanup 口径**的步骤 5 没过（旧表每一行都在 `work_items` 里，按 `(id, kind)`；G-54 / G-57）、**源表有晚于 `migrated_at` 的行**（新行闸）、**裁剪缺口没放行或数目对不上**（D214：源表比账本多 N 行，见下面那条注），或 DROP 本身失败 | C12 必须非 0；生产入口看 §5 | 先 `--apply`（只补插新行并刷新 `migrated_at`）再 cleanup；确认那些行不再需要才 `--allow-newer-source`；缺口逐行核对后才 `--allow-pruned-source=<N>` |

两种「源表被改过」分得很清：**行数 / id 变了（含跨 `kind` 的 id 碰撞）** → 步骤 5 拦（码 `4`，cleanup 时报 `6`，停在 `verify`）；**只改了行内容（`updated_at` 变新）** → 步骤 5 看不出来，新行闸拦（码 `6`，停在 `cleanup-gate`）。后者正是「回滚到旧代码又切回来」的形状。**只改了 `status` / `resume_round` / 定时槽位列、时间戳没动** → cleanup 口径放行（G-57：那不是迁移错，只打一行「跳过 N 行」）；真实旧代码写入会顺手刷 `updated_at`，所以它们落到新行闸那一档（`--allow-newer-source` 显式放行）。

> **G-54（2026-11-11）：cleanup 的「步骤 5 再通过」是 cleanup 口径，不是双向。** 切换之后新派单 / 新运行只写 `work_items`，旧三表冻结——双向比会在观察期结束、步骤 7 时必报「新表多 N 行」（实测：`--apply` 后跑 40 分钟的副本再 `--cleanup` = 6 项中止级、退出码 `6`），步骤 7 永远跑不动。现在 cleanup 前置只要求「旧三表的行都还在 `work_items` 里」。**旧表行真的漏迁时仍然 `6`**；`--apply` / `--verify-only` 的步骤 5 一个字没改（仍是双向，码 `4`）。

> **G-57（2026-11-11，D166）：cleanup 口径不再比 `status` / `resume_round` / 定时槽位列。** 观察期 7 天里对**旧行**点「继续」、旧定时任务写槽位都会让源行偏离迁移时快照；迁移对不对在 `--apply` 那一刻已经双向验过，之后再比 `status` 只会把正常变更误判成错误——而步骤 7 当天没有改代码的后门。现在只剩「旧表每一行都在 `work_items` 里（按 `(id, kind)`，跨 `kind` 的 id 碰撞也算漏迁）」+ 行本身自洽（父链 / `continue_of` / 重复会话 / DM 会话没置空），并打一行可 grep 的注：`跳过 N 行（切换后被修改的旧行不参与状态比对…）`。**不要为了「更严」把它加回来**；快照法与 `--apply` 时双向验过重复，一分安全性都不多。
> **D214（2026-11-12）：cleanup 的「旧表每一行都在」会被保留窗口撑破 —— 只有 `--allow-pruned-source=<N>` 能放行。** `pruneRoutineRows()`（`src/runtime/work-items-mutate.ts`，`SCHEDULE_RUNS_PER_TASK = 50`，每次 `platform.start()` 跑）**只剪 `work_items`**，旧三表切换后冻结、没有任何代码剪它们。于是迁移之后**每重启一次缺口就大一点**：生产快照实测旧三表 **558** / 账本 **540**，**32 行全在 `scheduled_task_runs`**（同一计划 `st_c5108754` 最早那批；`docs/ops/cleanup-audit-2026-11-12.md` §2.1），在副本上起一次实例 `work_items` 又变 538。语义（判据在 `verifyWorkItems({ scope: 'cleanup', allowPrunedSource })`）：
>
> - **不带开关 + 有缺口 → 拒绝（码 `6`，停在 `verify`）**，并把多出来的行**逐行**打出来：`  - <表>#<主键>（<计划 / 触发 / 开始时间 / 状态>）`，**行数 = 缺口数**，末尾一句「逐行确认后用 `--allow-pruned-source=<N>` 重跑」。
> - **带了且数字正好等于缺口 → 放行**，清单照打（写进切换记录），步骤 5 多一条注 `源表比 work_items 多 N 行，已用 --allow-pruned-source=N 显式放行`。**N 是三张表的总数**（跨表缺口只报一张表的数同样拒绝）。
> - **带了但数字对不上（多报 / 少报 / 库里其实没缺口）→ 一样拒绝**，日志写实际缺口与差多少（`多报了 X 行` / `少报了 X 行`）。`0` 与「没给」是两件事：前者要求「确实没有缺口」，后者是「没放行」。
> - 参数只在 `--cleanup`（cleanup 口径）有意义；`--allow-pruned-source=abc` / `=-1` / 配 `--verify-only` → 退出 `2`。
>
> **为什么不做「手工 anti-join 剪旧表」**（QA §4 第 4 步那条路确实能过，但被 PM 否掉）：缺口随重启长大，每删一次都是一次不可审计的写；被删的 32 行还是那批历史**唯一**的剩余记录（UI 里早已在保留窗口外，删了界面不变，但也没有第二次机会）。开关把「我知道这些行是什么」变成一次带数目的显式声明——数目对不上就拒绝，而不是把口径放松成「源表可以随便多」。
>
> 同一条决策修了 **P2**：`--cleanup` 之后 `--verify-only` 曾经**永久 exit 4**——`work_ledger_meta` 的 `tasks_n/subagent_n/routine_n` 是回填那一刻的死指纹，账本却会继续新增（切换后新派单）也会被保留窗口剪小。现在**旧三表都不在 = 这一半校验通过**，只打一条「旧三表已删除，无源可比」（`源表已清理，无源可比（work_ledger_meta 指纹只显示、不比）`），结构检查（父链 / `continue_of` / 重复会话）照旧。样例：`test/migrate-work-items-gate.test.ts` ①–⑦。

> **G-55（2026-11-11）：`4` 至今没有任何端到端用例。** `grep -rn "exitCode, 4" test/ src/` 为空；实测「父链成环」走的是 **`5`**（写层拒绝、整次回滚，日志 `父链绕回本行`），本表已按实测把「环」从 `4` 挪到 `5`。`3/4/5` 都在允许集合里，不影响窗口判断；但**别把「没见过 4」当成「4 不会发生」**——行数或 status 分布不符时它才是第一道门。

`--apply` 在 `phase='backfilled'` 之后再跑**只补插**源表新增行（已有行永不覆盖）+ 重跑步骤 5，日志逐字写「本次补插 N 行」；一遍空跑一个字节都不写。`--cleanup` 先跑只读前置（`phase` → 步骤 5 → 新行闸），过了才备份，最后 DROP；`--apply` 反之（先备份）。

边界：不改 `/home/duwei/pi-bot`，不重启 `pi-bot.service`，不写 `/home/duwei/.pi-bot`、`~/.pi-bot`、`/home/ubuntu/pi-bot-dev-data`、`$GOLD`。脚本必须拒绝前三处数据目录（规格 §5 / §7.8）。jp-arm 上通常没有 `/home/duwei/.pi-bot`：拒绝看路径字符串，不要求目录存在。只在「目录存在才拒绝」的实现上，这一条算没测到，不能打通过。

### 1.3 查询函数

每条 `q` 之前先粘贴一次。不要改 URI。

```bash
q() {
  node --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("file:" + process.argv[1] + "?mode=ro&immutable=1");
console.log(JSON.stringify(db.prepare(process.argv[2]).all()));
db.close();
' "$1" "$2"
}
```

## 2. 判据
期望值只对这份金样本成立。对不上就中止，不要改期望，也不要改库。C1–C9、C14 现在就能跑。C10–C13 的命令已写全，但 `763d99e` / `50d05c0` 都没有 `scripts/migrate-work-items.ts`，现在跑只会「找不到文件」。
**C1 金样本哈希。**

```bash
sha256sum "$GOLD/bot.db" "$GOLD/config.tgz"
test ! -e "$GOLD/bot.db-wal" && test ! -e "$GOLD/bot.db-shm"
```
期望：哈希与 §1.1 逐字相同，旁边没有 `-wal`/`-shm`。有副文件就中止；wal 非 0 时不要删。
**C2 目录与端口。**

```bash
case "$DRILL" in
  "$HOME/.pi-bot"|/home/duwei/.pi-bot|/home/ubuntu/pi-bot-dev-data) echo FAIL; exit 1;;
esac
case "$PORT" in 3210|3211|3212) echo FAIL; exit 1;; esac
test "$DRILL" != "$GOLD"
```
期望：无输出、退出码 0。
**C3 副本在第一次查询前等于金样本。**

```bash
test "$(sha256sum "$DRILL/bot.db" | awk '{print $1}')" = "07b02020d99ad3d44c6e2d99cc6bb612a7249bef0f032d682b0faa677a0f497b"
```
期望：退出码 0。
**C4 条目数与状态分布。** `scheduled_tasks` 没有 `status` 列。

```bash
q "$DRILL/bot.db" "SELECT 'tasks' t, status, COUNT(*) n FROM tasks GROUP BY status UNION ALL SELECT 'subagent', status, COUNT(*) FROM subagent_runs GROUP BY status UNION ALL SELECT 'routine', status, COUNT(*) FROM scheduled_task_runs GROUP BY status ORDER BY 1, 2"
q "$DRILL/bot.db" "SELECT (SELECT COUNT(*) FROM tasks) tasks, (SELECT COUNT(*) FROM subagent_runs) subs, (SELECT COUNT(*) FROM scheduled_task_runs) runs, (SELECT COUNT(*) FROM scheduled_tasks) schedules, (SELECT COUNT(*) FROM approvals) approvals, (SELECT COUNT(*) FROM audit) audit"
```
期望：`routine/completed` 79，`subagent/completed` 7、`failed` 2，`tasks/cancelled` 15、`completed` 226、`failed` 25、`running` 5、`timeout` 1。第二句 `272, 9, 79, 7, 0, 45`。任务单里的「7」是计划表，不是运行表。
**C5 同词映射；七值以外必须为 0。** 允许的词只有 `queued|running|completed|failed|cancelled|timeout|skipped`。`skipped` 是第七个，**只由定时运行产生**（D151 的重叠 / 停机错过，`scheduled_task_runs.status`），工单与分身永远不会是它；这份旧副本里恰好 0 行，0.3.0 之后拍的副本有几行都算对。禁止把 `waiting` / `sleeping` 改写成别的词。

```bash
q "$DRILL/bot.db" "SELECT COUNT(*) n FROM (SELECT status FROM tasks UNION ALL SELECT status FROM subagent_runs UNION ALL SELECT status FROM scheduled_task_runs) WHERE status NOT IN ('queued','running','completed','failed','cancelled','timeout','skipped')"
q "$DRILL/bot.db" "SELECT kind, status, COUNT(*) n FROM work_items GROUP BY 1, 2 ORDER BY 1, 2"
```
期望：第一句 `[{"n":0}]`。第二句必须非 0 退出，且报 `no such table: work_items`。它若返回行，说明已经提交，本副本判失败。干净夹具上第二句才应等于 C4（`kind` 为 `assignment` / `subagent` / `routine_run`）。本演练不造那份夹具，所以「目标侧同词」本副本不可达；源侧这条现在就能证明没有词表以外的状态。
**C6 表集合。**

```bash
q "$DRILL/bot.db" "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('tasks','subagent_runs','scheduled_task_runs','scheduled_tasks','approvals','audit','work_items','work_ledger_meta') ORDER BY 1"
```
期望恰好这六张：`approvals, audit, scheduled_task_runs, scheduled_tasks, subagent_runs, tasks`。没有 `work_items`，没有 `work_ledger_meta`。
**C7 源表没有 `continue_of` / `round`。** 规格：列在就抄，不在就 NULL，不要写成 `round=1`；悬空 `continue_of` 的中止检查跳过。写死 `SELECT continue_of` 会在重复会话检查之前 `no such column`，失败原因就和 C8 混在一起。

```bash
q "$DRILL/bot.db" "SELECT name FROM pragma_table_info('tasks') WHERE name IN ('continue_of','round') UNION ALL SELECT name FROM pragma_table_info('subagent_runs') WHERE name IN ('continue_of','round') UNION ALL SELECT name FROM pragma_table_info('scheduled_task_runs') WHERE name IN ('continue_of','round')"
```
期望：`[]`。
**C8 重复执行会话；主键不互撞。** 源表仍是这 9 组。迁移不得把它们抄进 `session_conversation_id`，也不要为了消掉它们去改副本。另有 3 行不重复但同样等于 DM（649、2199、83970），映射也要置空；只处理这 9 组会把 62 张工单静默挂到 `tmw9x2nsscba`。

```bash
q "$DRILL/bot.db" "SELECT task_conversation_id sid, COUNT(*) n FROM tasks WHERE COALESCE(task_conversation_id,'')<>'' GROUP BY 1 HAVING n>1 ORDER BY n DESC"
q "$DRILL/bot.db" "SELECT (SELECT COUNT(*) FROM tasks t JOIN subagent_runs s ON t.id=s.id) a, (SELECT COUNT(*) FROM tasks t JOIN scheduled_task_runs r ON t.id=r.id) b, (SELECT COUNT(*) FROM subagent_runs s JOIN scheduled_task_runs r ON s.id=r.id) c"
```
期望 9 行：`2448×28, 2725×9, 2191×8, 2733×5, 502×3, 2717×3, 2456×3, 494×2, 1969×2`。第二句 `a=b=c=0`。分身 9 条 id 都是 `tmw` 而不是 `sa`；按「原样保留」不断言前缀。不要为了消掉这 9 组去改副本。
**C9 `depth>1` 与「只报告」。** 父的找法与规格 §2 相同：对方的执行会话 id 等于本行的 `from_conversation_id`。

```bash
q "$DRILL/bot.db" "SELECT t.id, t.depth, t.status, (SELECT p.id FROM tasks p WHERE p.task_conversation_id=t.from_conversation_id) parent, (SELECT COUNT(*) FROM tasks p WHERE p.task_conversation_id=t.from_conversation_id) parents FROM tasks t WHERE t.depth>1 ORDER BY t.id"
q "$DRILL/bot.db" "SELECT COUNT(*) n FROM tasks t WHERE t.depth=1 AND (SELECT COUNT(*) FROM tasks p WHERE p.task_conversation_id=t.from_conversation_id AND p.id<>t.id)=1 AND (SELECT COUNT(*) FROM subagent_runs p WHERE p.subagent_conversation_id=t.from_conversation_id)=0 AND (SELECT COUNT(*) FROM scheduled_task_runs p WHERE p.worker_conversation_id=t.from_conversation_id)=0"
```
期望：源查询仍是 `tmw9x6hk0nwe`（cancelled）与 `tmw9x6hkiw0e`（completed），`depth=2`，父都是 `tmw9x2nsscba`，`parents=1`。第二句 `n=62`。这是源表上的假父：649 是 AI对话采集的 DM，被回填进了唯一一行。映射把等式置空之后，`work_items` 里这 62 条 `depth=1` 的父为 NULL（与 depth 一致，不进报告），2 条 `depth=2` 的父也为 NULL（步骤 5 只报告）。不要为了让源查询变成 0 去改库。
**C10 步骤 1：文件不在或读失败必须中止。【已实现，`feat/workitems-cli`】** 现有 `checkInFlightWork` 在文件不存在时返回 `blocked=false` 且不带 `error`。迁移把「缺文件 / 读失败 / `blocked`」三种都当失败（退出码 `3`），不只看 `blocked`。没有跳过开关。

```bash
sha256sum "$DRILL/bot.db" | awk '{print $1}' > "$DRILL/sha.before"
mv "$DRILL/runtime.db" "$DRILL/runtime.db.keep"
( cd "$IMPL" && PI_BOT_DATA="$DRILL" npx tsx scripts/migrate-work-items.ts --dry-run ); echo "missing=$?"
test "$(sha256sum "$DRILL/bot.db" | awk '{print $1}')" = "$(cat "$DRILL/sha.before")"
q "$DRILL/bot.db" "SELECT name FROM sqlite_master WHERE name='work_items'"
mv "$DRILL/runtime.db.keep" "$DRILL/runtime.db"
: > "$DRILL/runtime.db"
( cd "$IMPL" && PI_BOT_DATA="$DRILL" npx tsx scripts/migrate-work-items.ts --dry-run ); echo "empty=$?"
test "$(sha256sum "$DRILL/bot.db" | awk '{print $1}')" = "$(cat "$DRILL/sha.before")"
q "$DRILL/bot.db" "SELECT name FROM sqlite_master WHERE name='work_items'"
rm -f "$DRILL/runtime.db" "$DRILL/runtime.db-wal" "$DRILL/runtime.db-shm"
node --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1]); db.exec("CREATE TABLE tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER, kind TEXT, status TEXT)"); db.close();' "$DRILL/runtime.db"
sha256sum "$DRILL/runtime.db" | awk '{print $1}' > "$DRILL/runtime.sha"
```
期望：两次退出码都非 0；日志能看出是步骤 1，不是重复会话；两次之后 `bot.db` 哈希都不变；`work_items` 查询都是 `[]`。末尾重建空库并刷新 `runtime.sha`。
**C11 `--dry-run`，`--apply`，再 `--apply`。【已实现，`feat/workitems-cli`】** 三次都退出 `0`（`dry-run` 之后没 `work_items` 是 ROLLBACK 的结果，不是「表没建成」）。不能因为源表那 9 个 sid 回滚。不能是 `no such column: continue_of`，也不能是 runtime（C10 末尾已经把空库重建好）。第二遍 `--apply` 日志是「本次补插 0 行」，`migrated_at` 不动。

```bash
( cd "$IMPL" && PI_BOT_DATA="$DRILL" npx tsx scripts/migrate-work-items.ts --dry-run ); echo "dry=$?"
( cd "$IMPL" && PI_BOT_DATA="$DRILL" npx tsx scripts/migrate-work-items.ts --apply ); echo "apply1=$?"
( cd "$IMPL" && PI_BOT_DATA="$DRILL" npx tsx scripts/migrate-work-items.ts --apply ); echo "apply2=$?"
q "$DRILL/bot.db" "SELECT (SELECT COUNT(*) FROM tasks) tasks, (SELECT COUNT(*) FROM subagent_runs) subs, (SELECT COUNT(*) FROM scheduled_task_runs) runs"
q "$DRILL/bot.db" "SELECT name FROM sqlite_master WHERE name IN ('work_items','work_ledger_meta')"
test "$(sha256sum "$DRILL/runtime.db" | awk '{print $1}')" = "$(cat "$DRILL/runtime.sha")"
```
期望：`dry=0`。dry-run 之后没有 `work_items`（ROLLBACK），旧表仍是 `272 / 9 / 79`。`apply1=0` 且 `apply2=0`。两张新表都在，旧三表行数不变，`runtime.db` 哈希不变。第二遍 `MAX(updated_at)` 不变，`phase=backfilled`。再核对：

```bash
q "$DRILL/bot.db" "SELECT COUNT(*) n FROM (SELECT session_conversation_id FROM work_items WHERE session_conversation_id IS NOT NULL GROUP BY 1 HAVING COUNT(*)>1)"
q "$DRILL/bot.db" "SELECT COUNT(*) n FROM work_items WHERE kind='assignment' AND session_conversation_id IS NULL"
q "$DRILL/bot.db" "SELECT id, parent_work_id FROM work_items WHERE id IN ('tmw9x6hk0nwe','tmw9x6hkiw0e') ORDER BY id"
q "$DRILL/bot.db" "SELECT task_conversation_id sid, COUNT(*) n FROM tasks WHERE COALESCE(task_conversation_id,'')<>'' GROUP BY 1 HAVING n>1"
```
期望：重复会话 `n=0`；空会话 `n=66`；两行的 `parent_work_id` 都是 NULL；源表 9 组还在。源表被 `UPDATE` 过就是失败。

`npx tsx scripts/rehearse-work-ledger.ts --data "$DRILL"` 只能对一份新解压的目录单独跑，预期退出 `0`。不要和上面三条叠在同一目录。**【本单未含】** 这个一次性脚本还没写（C1-f 后段只交了 `migrate-work-items.ts`，D155）——命令找不到文件不算演练结果，记【未实现】而不是失败。
**C12 `--cleanup` 不能在未 backfilled 的库上动表。【已实现，`feat/workitems-cli`】** 步骤 7 不进启动，只有这条显式命令。用一份没跑过 `--apply` 的解压，不要用 C11 那份（那份已经 `backfilled`，cleanup 会真的把旧表删掉）。期望退出码 `6`（前置不满足），不是 `5`。

```bash
( cd "$IMPL" && PI_BOT_DATA="$DRILL" npx tsx scripts/migrate-work-items.ts --cleanup ); echo "cleanup=$?"
q "$DRILL/bot.db" "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('tasks','subagent_runs','scheduled_task_runs','scheduled_tasks','approvals','audit') ORDER BY 1"
q "$DRILL/bot.db" "SELECT (SELECT COUNT(*) FROM scheduled_tasks) s, (SELECT COUNT(*) FROM approvals) a, (SELECT COUNT(*) FROM audit) u"
```
期望：退出码非 0。六张表都在。计数仍是 `7 / 0 / 45`。
**C13 启动可以 listen，不得 DROP。【待实现】** 按 §1.2 另解压一份，不要复用 C11 的目录。

```bash
( cd "$IMPL" && PI_BOT_DATA="$DRILL" PI_BOT_PORT="$PORT" npx tsx src/server.ts ); echo "server=$?"
curl -sf "http://127.0.0.1:${PORT}/health" || echo "no-health"
q "$DRILL/bot.db" "SELECT name FROM sqlite_master WHERE name IN ('tasks','work_items') ORDER BY 1"
```
期望：旧表都还在。C1-f 的启动不调迁移：可以 listen，库里没有 `work_items`。C1-f2 在 listen 前做步骤 1–6：health 200，`work_items` 在，日志写明没做步骤 7。两种都不许丢掉 `tasks`。health 200 且旧表不见了，才是失败。
**C14 完整性。** 每轮脚本退出后跑。非空 `-wal` 时不要用 `q` 的结果。

```bash
q "$DRILL/bot.db" "PRAGMA integrity_check"
if [ -s "$DRILL/bot.db-wal" ]; then echo FAIL-wal; exit 1; fi
```
期望：`[{"integrity_check":"ok"}]`，且没有写者还开着这个库。

## 3. 执行顺序

1. C1、C2，然后 §1.2，然后 C3。
2. 贴上 `q`，跑 C4–C9。不符就停。此时还没跑脚本，删 `$DRILL` 即可。
3. C10。重建空库并刷新 `runtime.sha` 已写在该条末尾。
4. C11：dry-run 退出 0 且不留 `work_items`，然后两遍 apply。每遍后核对旧表行数、重复会话 0、空会话 66、`phase=backfilled`。
5. C12 用另一份没有 `work_ledger_meta` 的解压。不要对 C11 那份跑 `--cleanup`。
6. 另解压一份做 C13。
7. 回答 §5。秒数按 §6 另记，不写进本篇。
8. 只杀这次自己起的 pid。`rm -rf "$DRILL"`。不动 `$GOLD`。

本副本的通过：C1–C9 的源库数字不变，C10 非 0，C11 退出 0 且 `phase=backfilled`、重复会话 0、空会话 66，C12 在未回填的解压上非 0，C13 不丢旧表。

## 4. 失败与回滚

回到起点只有一条：确认写者已退出，`rm -rf "$DRILL"`，从 §1.2 重做。禁止在副本里删重复会话、改 `depth`、补 `continue_of`，也禁止只从 `$GOLD` 拷回 `bot.db` 而留下 `-wal`。

| 情况 | 动作 |
|---|---|
| C1 哈希不符，或 `$GOLD` 旁出现 `-wal`/`-shm` | 中止整次。仅当 wal 为 0 字节且主文件哈希仍是 §1.1 时，只删这两个副文件。wal 非 0 就不要动，报告快照已脏 |
| C4–C9 与本文数字不符 | 中止。不改数字，也不改库 |
| C11 非 0，且日志是那 9 个 sid | 中止。映射没做，源列重复不再是回滚条件 |
| C11 退出 0，但旧表行数变了，或源表 9 组消失 | 中止。迁移改了旧表。不要接着 `--cleanup` |
| 非空 `-wal`，或 health 200 且旧表不见了 | 中止 |
| 日志是 `no such column` | 中止。列探测没做（C7），不能当成「重复会话已验证」 |
| 缺 `runtime.db` 仍去建表 | 中止。步骤 1 被当成「检查失败就当没有在途」 |
| 三张旧表少了任意一张 | 中止。步骤 7 跑早了。不要启动旧代码去看还能不能开 |
| 写到了 `$GOLD` 或生产 / dev 目录 | 中止整次。不要在金样本上修补。本篇无权从生产再拷 |

C11 成功提交 `work_items` 是通过，不是事故。步骤 7 不在本演练里跑：不要对已经 `backfilled` 的那份执行 `--cleanup`。误跑了的话删掉整个 `$DRILL` 重解压，不要手 DROP 完继续。唯一不可回滚点仍是步骤 7。DROP 一提交，旧三表不能从 `bot.db` 找回来；先启动旧版本会建出空表。恢复是停进程、把 `bot.db` 与 `-wal`/`-shm` 三件一起挪走、用 `VACUUM INTO` 备份换成 `bot.db`、`integrity_check=ok` 后再启动。

## 5. 演练后必须回答的 6 个问题

1. **条目数。** 旧表仍是任务 272、分身 9、定时运行 79、计划 7、审批 0、审计 45。C11 之后 `work_items` 行数与这三表相等，不是「表不存在」。
2. **有没有丢状态。** 源侧 cancelled 15、completed 226、failed 25、running 5、timeout 1，分身 completed 7 / failed 2，运行 completed 79。C11 之后按 `kind` + `status` 对得上。对不上是失败，不是「表出现了所以失败」。
3. **`waiting` / `sleeping`。** 这份 `bot.db` 里没有这两种，也没有 `queued`。它们不在七值里（`skipped` 在七值里，但只属于定时运行），出现就应让 INSERT 失败并回滚，禁止映射。在途含义在 `runtime.db`（含 waiting / sleeping）。空库**不能**回答「生产没有在途」。
4. **时间戳与排序。** C11 之后对 `id, created_at, updated_at, completed_at` 做 `EXCEPT`。定时运行的 `created_at` = 源 `started_at`，`updated_at` = `COALESCE(completed_at, started_at)`，`delivered_at` = `notified_at`。
5. **双跑幂等。** 第二遍 `--apply` 退出 0，行数不变，`phase=backfilled` 时 `MAX(updated_at)` 不变。
6. **`--cleanup` 之后旧代码还能不能起。** 不能。步骤 7 之后旧代码 `CREATE TABLE IF NOT EXISTS` 会建出空的三张表。补救是换备份文件，不是先启动旧代码。本演练不在已回填的副本上跑 cleanup；C12 只证明「还没回填时拒绝」。

## 6. 时间与体量

不要在本篇填毫秒。每次用新解压的 `$DRILL`，同一命令三次，取中位数。

```bash
/usr/bin/time -f '%e' -o "$DRILL/time.txt" npx tsx scripts/migrate-work-items.ts --dry-run
stat -c '%s' "$DRILL/bot.db"
```

【实测 2026-11-11】`--dry-run` 中位数 **1.374 s**、`--apply` 中位数 **1.723 s**（jp-arm，金样本 `bot.db` 2543616 B 的副本，各 3 次每次新解；启动 → `/health` 200 中位数 **3.905 s**，只记录）。测法、偏差（jp-arm 无 `/usr/bin/time`）与旧数 985/1251 的关系都在 [c1f2-cutover-plan.md](c1f2-cutover-plan.md) §3 那张表里；本篇仍不填毫秒。字节只记录，不作为通过条件，通过看 C11 / C14。`runtime.db` 只比字节与 mtime（判据，实测不变），不比「相对生产的字节」——生产那份不在现场。启动到 `/health` 200 的秒数只在 C1-f2 的构建上记；C1-f 的启动不调迁移，不要把「没 listen」写成 0 秒。

## 7. 与规格的差异

规格 §2 已改映射，见 [c1f-duplicate-conversations.md](c1f-duplicate-conversations.md)。下面只留本篇仍然不跟字面走的地方。

1. **空的 `runtime.db`。** 规格 §5 要求 `.backup` 带走生产 `runtime.db`，缺了演练不算数，并要求字节与 mtime 相对那份副本不变。本演练按任务单不拷那 268MB，改为 0 行最小表，并标明会话内容与生产不一致。通过收成：迁移不改这只空库的 sha256；不把「在途检查代表生产」当通过。
2. **源列上的 9 组不再让本副本走失败路径。** 规格 §2 把等于 DM 的执行会话映射成 NULL 之后，§5 的成功清单可达：dry-run 退出码 0、apply 后行数相等、`phase=backfilled`、第二遍 `MAX(updated_at)` 不变。多出来的报告项是空会话 66，以及 2 条 `depth=2` 父对不上。不改源行，也不另造一份洗过的副本来凑这些数。映射之后仍然重复的执行会话，才继续整次回滚。
3. **`phase='backfilled'` 之后再 `--apply` 不是纯只读**（D155 决定 2，推翻规格 §3 那一行的字面）。规格写「只重跑步骤 5，不 INSERT」，实现按「只补插源表新增行 + 重跑步骤 5」：已有行永不覆盖（写层没有 UPDATE 行的路径），日志写明「本次补插 N 行」，真的插进来了才刷新三个指纹与 `migrated_at`。理由：C1-f2 切完之后旧表被冻结，但回滚过再切回来会留下新行，一律拒绝补插会把它们永远挡在外面。**C11 的两遍 apply 依旧退出 0、行数不变。**
4. **规格没写的一条新闸：`--cleanup` 前拒「源表有晚于 `migrated_at` 的行」**（D155 决定 4）。步骤 5 只看行数 / id / status / depth，**看不出「行被改过」**；而回滚窗口留下的正是这种行。闸可以 `--allow-newer-source` 显式放行，默认不给。演练不跑步骤 7，这条只在 C1-f2 的 §5 与生产入口上生效。
