# C1-f 停机迁移演练 runbook

> 读者：QA 照着做，开发按同一份判据准备脚本。规格只读：[01-spec-workitems-migration.md](01-spec-workitems-migration.md)。不新编号，不改规格。
> 任务单基线 `origin/master` @ `763d99e`。开分支时 master 已快进到 `50d05c0`（PR #142，不碰迁移规格）。两提交上该规格文件字节相同，迁移脚本都还不在。
>
> **结论。** 这份金样本走不出规格 §5 的成功勾选。`tasks.task_conversation_id` 有 9 组重复、共 63 行；规格 §2 规定执行会话重复则整次回滚。因此 `--dry-run` 和 `--apply` 的退出码都必须非 0，跑完没有 `work_items`，旧三表行数不变。退出码 0 是实现错了，不是演练通过。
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
node --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[1]);
db.exec("CREATE TABLE tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER, kind TEXT, status TEXT)");
db.close();
' "$DRILL/runtime.db"
sha256sum "$DRILL/runtime.db" | awk '{print $1}' > "$DRILL/runtime.sha"
```

端口从 3213 起第一个空闲。禁止 3210（生产）、3211（dev）、3212（QA）。本副本预期不会 `listen`（C13）。

```bash
PORT=3213
while ss -ltn | awk '{print $4}' | grep -Eq "(^|:)${PORT}$"; do PORT=$((PORT+1)); done
if [ "$PORT" -gt 3229 ]; then echo "no free port"; exit 1; fi
export PORT && echo "PORT=$PORT"
export IMPL=/home/ubuntu/pi-bot-wt/<实现 slug>
```

`IMPL` 是实现 PR 的 worktree，不是本 runbook 的 worktree。脚本落地前，标【待实现】的命令会因找不到文件失败，那不算出演练结果。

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
**C5 同词映射；六值以外必须为 0。** 允许的词只有 `queued|running|completed|failed|cancelled|timeout`。禁止把 `waiting` / `sleeping` 改写成别的词。

```bash
q "$DRILL/bot.db" "SELECT COUNT(*) n FROM (SELECT status FROM tasks UNION ALL SELECT status FROM subagent_runs UNION ALL SELECT status FROM scheduled_task_runs) WHERE status NOT IN ('queued','running','completed','failed','cancelled','timeout')"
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
**C8 重复执行会话；主键不互撞。** 这是本副本必须回滚的原因。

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
期望：`tmw9x6hk0nwe`（cancelled）与 `tmw9x6hkiw0e`（completed），`depth=2`，父都是 `tmw9x2nsscba`，`parents=1`。没有「depth>1 且父为 0」。第二句 `n=62`：这 62 条是 `depth=1` 但父链边数已经是 1，规格步骤 5 只报告、不中止。本副本进不了步骤 5，因为 C8 会先回滚。不要插假行去补「父对不上」。
**C10 步骤 1：文件不在或读失败必须中止。【待实现】** 现有 `checkInFlightWork` 在文件不存在时返回 `blocked=false` 且不带 `error`。迁移不得只看 `blocked`。没有跳过开关。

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
**C11 `--dry-run`，`--apply`，再 `--apply`。【待实现】** 失败原因必须是 C8 那 9 个会话 id。不能是 `no such column: continue_of`，也不能是 runtime。

```bash
( cd "$IMPL" && PI_BOT_DATA="$DRILL" npx tsx scripts/migrate-work-items.ts --dry-run ); echo "dry=$?"
( cd "$IMPL" && PI_BOT_DATA="$DRILL" npx tsx scripts/migrate-work-items.ts --apply ); echo "apply1=$?"
( cd "$IMPL" && PI_BOT_DATA="$DRILL" npx tsx scripts/migrate-work-items.ts --apply ); echo "apply2=$?"
q "$DRILL/bot.db" "SELECT (SELECT COUNT(*) FROM tasks) tasks, (SELECT COUNT(*) FROM subagent_runs) subs, (SELECT COUNT(*) FROM scheduled_task_runs) runs"
q "$DRILL/bot.db" "SELECT name FROM sqlite_master WHERE name IN ('work_items','work_ledger_meta')"
test "$(sha256sum "$DRILL/runtime.db" | awk '{print $1}')" = "$(cat "$DRILL/runtime.sha")"
```
期望：三次都非 0。行数仍是 `272 / 9 / 79`。没有这两张新表。`runtime.db` 哈希不变。这是失败路径上的幂等，不是规格里 `phase=backfilled` 之后 `MAX(updated_at)` 不变；后者本副本不可达，不要填「已验证」。

`npx tsx scripts/rehearse-work-ledger.ts --data "$DRILL"` 是一键版，只能对一份新解压的目录单独跑，预期同样非 0。不要和上面三条叠在同一目录。
**C12 `--cleanup` 不能在未 backfilled 的库上动表。【待实现】** 步骤 7 不进启动，只有这条显式命令。

```bash
( cd "$IMPL" && PI_BOT_DATA="$DRILL" npx tsx scripts/migrate-work-items.ts --cleanup ); echo "cleanup=$?"
q "$DRILL/bot.db" "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('tasks','subagent_runs','scheduled_task_runs','scheduled_tasks','approvals','audit') ORDER BY 1"
q "$DRILL/bot.db" "SELECT (SELECT COUNT(*) FROM scheduled_tasks) s, (SELECT COUNT(*) FROM approvals) a, (SELECT COUNT(*) FROM audit) u"
```
期望：退出码非 0。六张表都在。计数仍是 `7 / 0 / 45`。
**C13 启动不得 listen，也不得 DROP。【待实现】** 按 §1.2 另解压一份，不要复用 C11 的目录。

```bash
( cd "$IMPL" && PI_BOT_DATA="$DRILL" PI_BOT_PORT="$PORT" npx tsx src/server.ts ); echo "server=$?"
curl -sf "http://127.0.0.1:${PORT}/health" && echo FAIL-listened || echo "no-health"
q "$DRILL/bot.db" "SELECT name FROM sqlite_master WHERE name IN ('tasks','work_items') ORDER BY 1"
```
期望：进程非 0；`curl` 连不上，没有 `{"status":"ok"}`；有 `tasks`、没有 `work_items`。health 200 即失败。日志若出现，必须写明没做步骤 7；正常情况走不到那句。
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
4. C11：dry-run 后用 C4、C6、C14 再核对，然后两遍 apply，每遍后再核对。
5. C12。本副本预期拒绝，没有「清完再从备份换回」这一步。
6. 另解压一份做 C13。
7. 回答 §5。秒数按 §6 另记，不写进本篇。
8. 只杀这次自己起的 pid。`rm -rf "$DRILL"`。不动 `$GOLD`。

本副本的通过：C1–C9 与期望一致，C10–C13 都非 0，且没有提交出 `work_items`。不是 `/health` 200，也不是 `phase=backfilled`。

## 4. 失败与回滚

回到起点只有一条：确认写者已退出，`rm -rf "$DRILL"`，从 §1.2 重做。禁止在副本里删重复会话、改 `depth`、补 `continue_of`，也禁止只从 `$GOLD` 拷回 `bot.db` 而留下 `-wal`。

| 情况 | 动作 |
|---|---|
| C1 哈希不符，或 `$GOLD` 旁出现 `-wal`/`-shm` | 中止整次。仅当 wal 为 0 字节且主文件哈希仍是 §1.1 时，只删这两个副文件。wal 非 0 就不要动，报告快照已脏 |
| C4–C9 与本文数字不符 | 中止。不改数字，也不改库 |
| 脚本退出码 0，或出现 `work_items` | 中止。实现没有按规格 §2 回滚。不要接着 `--cleanup` |
| 日志是 `no such column` | 中止。列探测没做（C7），不能当成「重复会话已验证」 |
| 缺 `runtime.db` 仍去建表 | 中止。步骤 1 被当成「检查失败就当没有在途」 |
| 三张旧表少了任意一张 | 中止。步骤 7 跑早了。不要启动旧代码去看还能不能开 |
| 非空 `-wal`，或 health 200 | 中止 |
| 写到了 `$GOLD` 或生产 / dev 目录 | 中止整次。不要在金样本上修补。本篇无权从生产再拷 |

规格 §4 的 `DROP TABLE work_items` 只适用于已经成功提交、且没有新写入的库。本副本不该走到。实现若错误地提交了，仍然删掉整个 `$DRILL`，不要手 DROP 完继续。唯一不可回滚点仍是步骤 7：DROP 一提交，旧三表不能从 `bot.db` 找回来；先启动旧版本会建出空表。恢复是停进程、把 `bot.db` 与 `-wal`/`-shm` 三件一起挪走、用 `VACUUM INTO` 备份换成 `bot.db`、`integrity_check=ok` 后再启动。本副本预期不会产生那次已提交的 cleanup，不要为了演示去 DROP。

## 5. 演练后必须回答的 6 个问题

1. **条目数。** 旧表仍是任务 272、分身 9、定时运行 79、计划 7、审批 0、审计 45。`work_items` 不存在。
2. **有没有丢状态。** 本副本不应有提交。源侧是 cancelled 15、completed 226、failed 25、running 5、timeout 1，分身 completed 7 / failed 2，运行 completed 79。同词核对本副本不可达；表一旦出现，直接判不该写，而不是去对账。
3. **`waiting` / `sleeping`。** 这份 `bot.db` 里没有这两种，也没有 `queued`。它们不在六值里，出现就应让 INSERT 失败并回滚，禁止映射。在途含义在 `runtime.db`（含 waiting / sleeping）。空库**不能**回答「生产没有在途」。
4. **时间戳与排序。** 本副本不提交，不能观察。不要写「稳定」。成功路径才对 `id, created_at, updated_at, completed_at` 做 `EXCEPT`（定时运行的 `created_at` = 源 `started_at`，`updated_at` = `COALESCE(completed_at, started_at)`，`delivered_at` = `notified_at`）。【本副本不可达】
5. **双跑幂等。** 两遍 `--apply` 都非 0，之后仍是 C4 的行数，仍无 `work_items`。没有验证 `phase=backfilled` 时 `MAX(updated_at)` 不变。【本副本不可达】
6. **`--cleanup` 之后旧代码还能不能起。** 不能。步骤 7 之后旧代码 `CREATE TABLE IF NOT EXISTS` 会建出空的三张表。补救是换备份文件，不是先启动旧代码。本副本上 cleanup 应被拒绝；「拒绝之后旧表还在」不能用来代替这一问。

## 6. 时间与体量

不要在本篇填毫秒。每次用新解压的 `$DRILL`，同一命令三次，取中位数。

```bash
/usr/bin/time -f '%e' -o "$DRILL/time.txt" npx tsx scripts/migrate-work-items.ts --dry-run
stat -c '%s' "$DRILL/bot.db"
```

【待测】`--dry-run` 与 `--apply` 的墙钟中位数（本副本两者都应失败返回），以及返回后 `bot.db` 的字节。字节只记录：ROLLBACK 可能碰文件，不作为通过条件，通过看 C11 / C14。`runtime.db` 只比 sha256，不比「相对生产的字节」——生产那份不在现场。启动到 `/health` 200 的秒数：本副本预期没有，记「未 listen」，不要记成 0。

## 7. 与规格的差异

规格正文没改。只列本篇故意不跟字面走的地方。

1. **空的 `runtime.db`。** 规格 §5 要求 `.backup` 带走生产 `runtime.db`，缺了演练不算数，并要求字节与 mtime 相对那份副本不变。本演练按任务单不拷那 268MB，改为 0 行最小表，并标明会话内容与生产不一致。通过收成：迁移不改这只空库的 sha256；不把「在途检查代表生产」当通过。
2. **本副本的预期是回滚，不是 §5 那张成功清单。** §5 写 dry-run 退出码 0、apply 后行数相等、`phase=backfilled`、第二遍 `MAX(updated_at)` 不变、`/health` 200。同一份规格 §2 又规定重复执行会话整次回滚。这份金样本触发 §2。本篇以非 0 退出、无 `work_items`、旧表行数不变为通过。成功路径标【本副本不可达】。不改行，也不另造一份洗过的副本去凑 §5。
