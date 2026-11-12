# C1-f2 停机切换作业单

> 基线 `origin/master` @ `62ffa85`。规格：[01-spec-workitems-migration.md](01-spec-workitems-migration.md)。演练 C1–C14：[c1f-drill-runbook.md](c1f-drill-runbook.md)。9 组 / 66 / 62：[c1f-duplicate-conversations.md](c1f-duplicate-conversations.md)。不新编号。
>
> **结论。** 停稳后 `VACUUM INTO`；在副本上 `--dry-run`、人工核对、`--apply`；通过后 Dave 才把生产代码快进到发布 tag 并启动。写真库只发生在新代码 `listen` 之前的步骤 1–6。Agent 不执行 `pi-bot update` / `pi-bot upgrade` / `systemctl`。步骤 7 不在当天。写生产的命令标「Dave」。架构师只宣布通过或不通过。

## 与规格的差异

1. **脚本不指生产目录。** 规格 §6 拒绝 `~/.pi-bot`、`/home/duwei/.pi-bot`、`/home/ubuntu/pi-bot-dev-data`。真库步骤 1–6 走启动路径（§0、§3 步骤 6）。核对在 `$REVIEW`。不加「跳过拒绝」开关。
2. **回滚只换窗口前的 `bot.db`。** 不用规格 §4「只 DROP `work_items`」（启动后分不清有没有新行）。迁移不写 `runtime.db`，回滚不覆盖它。
3. 演练的空 `runtime.db` 不用于本窗口。生产这份缺文件或读失败就中止。

## 1. 前置

P1–P7 全过才许停机。P5 停稳后按 §2 用 `q` 再查。P8 是 §2 第 2 步，做完才许 `--dry-run`。先 `export TAG` 与 `export OLD`，否则下面第一段会退出。

```bash
export DATA=/home/duwei/.pi-bot REPO=/home/duwei/pi-bot
: "${TAG:?先 export TAG=发布tag}" "${OLD:?先 export OLD=停机前HEAD}"
export SRC=/home/duwei/pi-bot-cutover/src
export KEEP=/home/duwei/pi-bot-cutover/keep REVIEW=/home/duwei/pi-bot-cutover/review
q() { node --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync("file:"+process.argv[1]+"?mode=ro&immutable=1"); console.log(JSON.stringify(db.prepare(process.argv[2]).all())); db.close();' "$1" "$2"; }
qro() { node --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync("file:"+process.argv[1]+"?mode=ro"); console.log(JSON.stringify(db.prepare(process.argv[2]).all())); db.close();' "$1" "$2"; }
```

服务已停且 `-wal` 不存在或为 0 字节时用 `q`。起来之后只用 `qro`（`immutable=1` 不读 WAL）。
**P1 实现在 tag 里。Dave。** `mkdir -p /home/duwei/pi-bot-cutover && git -C "$REPO" fetch origin tag "$TAG" && git -C "$REPO" worktree add --detach "$SRC" "$TAG" && test -f "$SRC/scripts/migrate-work-items.ts"`。期望退出码 0，且 `git -C "$REPO" status --porcelain` 仍为空。`$SRC` 已存在、或文件不存在：中止，不要复用旧侧车，不要现写脚本。
**P2 演练。** QA 回执写明 C1–C14 通过，且 §3 的两个中位数已填。没有回执就中止。
**P3 发布与指针。Dave。** `gh release view "$TAG" --repo xggaxlc/pi-bot` 退出码 0；生产 porcelain 为空；`git -C "$REPO" rev-parse HEAD` 等于 `$OLD` 且不等于 `$TAG`。脏树或已经在新 tag 上：中止。
**P4 侧车依赖。Dave。** 在 `$SRC` 执行 `npm ci`。`node -e 'import("node:sqlite")'` 退出码 0。失败就中止，不要装系统 `sqlite3`。窗口内不再为侧车装依赖。
**P5 没有在途。Dave 跑，架构师看。** 服务还开着时：

```bash
test -s "$DATA/runtime.db" || exit 2
( cd "$SRC" && PI_BOT_DATA="$DATA" npx tsx -e '
import { checkInFlightWork } from "./src/cli/upgrade-guard.ts";
const r = checkInFlightWork({ dataDir: process.env.PI_BOT_DATA });
console.log(JSON.stringify({ blocked: r.blocked, total: r.total, error: r.error ?? null, message: r.message }));
if (!r.error && r.total === 0 && r.blocked === false) process.exit(0);
process.exit(2);
' )
```

期望：两条都是退出码 0，`total=0`，`error=null`，message 含「没有在途工作」。缺文件时该函数 `blocked=false` 且不带 `error`，所以 `test -s` 不能省。`total>0`（含 `pending` / `running` / `waiting` / `sleeping` / `completing`）就先取消或等结束。停稳后不要再跑这段 tsx（可能造出 0 字节 `-wal`），改跑 §2 的 `q`。
**P6 磁盘。Dave。** 期望退出码 0。不够就中止，不许删 `backups/`。

```bash
python3 -c 'import os,shutil; d="/home/duwei/.pi-bot"; n=sum(os.path.getsize(d+"/"+x) for x in ("bot.db","runtime.db")); f=shutil.disk_usage(d).free; print(f"need={3*n} free={f}"); raise SystemExit(0 if f>=3*n else 2)'
```

**P7 计时已填。** 窗口记录里有 §3 的两个中位数（2026-11-11 实测：dry **1.374 s** / apply **1.723 s**，见 §3 的表）。空着就中止。
**P8 备份。** 见 §2 第 2 步。产物：`$DATA/backups/bot-<stamp>.db`、`runtime-<stamp>.db`，以及 `$KEEP/bot.db`、`$KEEP/runtime.db`、`$KEEP/manifest.txt`。stamp 形如 `2026-11-11T10-20-30-123Z`。

## 2. 停机窗口

从 `is-active` 打印 `inactive` 到 `/health` 的 `status=ok`。超过 30 分钟（政策值，不是实测）立刻 §4。

**1. 停服务。Dave。** 关于页会一起没掉，这一次不用 UI。

```bash
systemctl --user stop pi-bot.service
systemctl --user is-active pi-bot.service; echo "active_exit=$?"
LOCK="$DATA/.runtime.lock"
if [ -f "$LOCK" ]; then PID=$(tr -d "[:space:]" < "$LOCK"); kill -0 "$PID" 2>/dev/null && { echo FAIL-pid; exit 2; }; fi
if [ -s "$DATA/bot.db-wal" ] || [ -s "$DATA/runtime.db-wal" ]; then echo FAIL-wal; exit 2; fi
q "$DATA/runtime.db" "SELECT id, kind, status FROM tasks WHERE status <> 'terminal' ORDER BY id"
```

期望：`inactive` 且 `active_exit=3`；无 `FAIL-*`；最后一句 `[]`。仍 `active` 不要 `kill -9`。非空 `-wal` 不要删，用旧代码再启动让它自己 checkpoint，另约窗口。pid 已死的锁可以继续。`q` 非 `[]` 或打不开：中止。

**2. 备份。Dave。** 禁止 `cp` 热库。

```bash
( cd "$SRC" && KEEP="$KEEP" npx tsx -e '
import { copyFileSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto"; import path from "node:path";
import { backupDatabases } from "./src/cli/upgrade-guard.ts";
const keep = process.env.KEEP; rmSync(keep, { recursive: true, force: true }); mkdirSync(keep, { recursive: true });
const report = backupDatabases({ dataDir: "/home/duwei/.pi-bot" });
const lines = report.files.map((f) => { const dest = path.join(keep, f.target); copyFileSync(f.file, dest); return createHash("sha256").update(readFileSync(dest)).digest("hex") + "  " + dest; });
writeFileSync(path.join(keep, "manifest.txt"), lines.join("\n") + "\n"); console.log(JSON.stringify({ stamp: report.stamp, manifest: lines }));
' ) || exit 2
q "$KEEP/bot.db" "PRAGMA integrity_check"; q "$KEEP/runtime.db" "PRAGMA integrity_check"
test ! -e "$KEEP/bot.db-wal" && test ! -e "$KEEP/runtime.db-wal"
```

期望：第一段退出码 0（内部 `integrity_check` 非 `ok` 会抛）。两句 `q` 都是 `[{"integrity_check":"ok"}]`。`backups/` 只留 5 套，会被 prune；回滚只用 `$KEEP`。不符就中止，不要启动。
**3. 副本。Dave。** `rm -rf "$REVIEW" && mkdir -p "$REVIEW" && cp -a "$KEEP/bot.db" "$KEEP/runtime.db" "$REVIEW/"`。`$REVIEW` 不得等于 `$DATA`。
**4. `--dry-run`。Dave。** stdout 另存 `$KEEP/dry-run.txt`。

```bash
( cd "$SRC" && PI_BOT_DATA="$REVIEW" npx tsx scripts/migrate-work-items.ts --dry-run ); echo "dry=$?"
q "$REVIEW/bot.db" "SELECT name FROM sqlite_master WHERE name='work_items'"
q "$REVIEW/bot.db" "SELECT (SELECT COUNT(*) FROM tasks) tasks, (SELECT COUNT(*) FROM subagent_runs) subs, (SELECT COUNT(*) FROM scheduled_task_runs) runs"
```

期望：`dry=0`；没有 `work_items`（`[]`）；行数与停机前对 `$DATA` 的同一查询一致；另存的 stdout 里要有 `rehearse:` 那几行（步骤 5 摘要，第 5 步用它）。否则中止，不要 `--apply`。

**5. 人工核对。架构师。** 先看第 4 步 `--dry-run` 打的步骤 5 摘要，**再用下面的 SQL 复核**——摘要不替代独立核验，SQL 一条也不删。金样本（sha256 前缀 `07b02020`）是对照，不是配额。禁止 `UPDATE` 旧表。

摘要就在 `$KEEP/dry-run.txt` 里（`--verify-only` 也一样打），行首就是 `rehearse:`，`grep -E '^rehearse:'` 得到的就是切换日要对的那几行：

```text
rehearse: dup-conversations groups=9 rows=63          # 第一句：重复执行会话的组数 / 行数
rehearse: parent-candidates-one rows=62               # 第四句：depth=1 且候选父恰好 1（映射后父为 NULL）
rehearse: dm-session rows=66                          # 第三句：执行会话 = 执行者 DM
rehearse: parent-candidates-many rows=105             # 来源会话落在重复 sid 上（候选父 ≥2），不是 62
rehearse: tasks-depth depth1=270 depth2=2             # tasks.depth 分布
rehearse: work-items-indexes n=10                     # work_items 的索引条数（不含 TEXT 主键 autoindex）；实测 10，旧写 8 已过期（G-56）
rehearse: source-rows tasks=272 subagent_runs=9 scheduled_task_runs=79
```

每行后面还跟一行 `rehearse: diff <组> 差额 0（金样本 …）`；差额不为 0 时逐条列名单（id + 原因），**名单要写进切换记录**。摘要里的数只是脚本自己算的，下面五句 SQL 仍是独立核验：两边不一致就中止。

```bash
q "$REVIEW/bot.db" "SELECT task_conversation_id sid, COUNT(*) n FROM tasks WHERE COALESCE(task_conversation_id,'')<>'' GROUP BY 1 HAVING n>1 ORDER BY n DESC"
q "$REVIEW/bot.db" "SELECT task_conversation_id sid, COUNT(*) n FROM tasks WHERE COALESCE(task_conversation_id,'')<>'' GROUP BY 1 HAVING n>1 AND SUM(CASE WHEN task_conversation_id=conversation_id THEN 1 ELSE 0 END)<>n"
q "$REVIEW/bot.db" "SELECT COUNT(*) n FROM tasks WHERE task_conversation_id = conversation_id"
q "$REVIEW/bot.db" "SELECT COUNT(*) n FROM tasks t WHERE t.depth=1 AND (SELECT COUNT(*) FROM tasks p WHERE p.task_conversation_id=t.from_conversation_id AND p.id<>t.id)=1 AND (SELECT COUNT(*) FROM subagent_runs p WHERE p.subagent_conversation_id=t.from_conversation_id)=0 AND (SELECT COUNT(*) FROM scheduled_task_runs p WHERE p.worker_conversation_id=t.from_conversation_id)=0"
q "$REVIEW/bot.db" "SELECT id, depth, status FROM tasks WHERE depth>1 ORDER BY id"
```

- 第一句金样本 9 行：`2448×28, 2725×9, 2191×8, 2733×5, 502×3, 2717×3, 2456×3, 494×2, 1969×2`。当天可以不同。
- 第二句必须 `[]`。有行就是共用工人会话，映射不会置空，父链会失败或挂错：中止。
- 第三句是 N。金样本 66（重复 63，加不重复的 `tmw9x2nsscba` / `tmwa58lfbb24` / `tmwab6ulqfyq`）。N≠66 时，差额 id 必须写入记录并说明仍是「执行会话等于执行者 DM」。没有名单就中止。
- 第四句是候选父恰好 1 的 `depth=1`。金样本 62，映射后父为 NULL。变了也要名单，否则中止。这不是「来源落在重复 sid 上」的 105。
- 第五句金样本是 `tmw9x6hk0nwe`（cancelled）、`tmw9x6hkiw0e`（completed），`depth=2`。有行则下一步这些 id 的父必须为 NULL。

**6. `--apply`（只打副本）。Dave。**

```bash
( cd "$SRC" && PI_BOT_DATA="$REVIEW" npx tsx scripts/migrate-work-items.ts --apply ); echo "apply=$?"
q "$REVIEW/bot.db" "SELECT 'tasks' t, status, COUNT(*) n FROM tasks GROUP BY status UNION ALL SELECT 'subagent', status, COUNT(*) FROM subagent_runs GROUP BY status UNION ALL SELECT 'routine', status, COUNT(*) FROM scheduled_task_runs GROUP BY status ORDER BY 1, 2"
q "$REVIEW/bot.db" "SELECT (SELECT COUNT(*) FROM tasks)=(SELECT COUNT(*) FROM work_items WHERE kind='assignment') AND (SELECT COUNT(*) FROM subagent_runs)=(SELECT COUNT(*) FROM work_items WHERE kind='subagent') AND (SELECT COUNT(*) FROM scheduled_task_runs)=(SELECT COUNT(*) FROM work_items WHERE kind='routine_run') ok"
q "$REVIEW/bot.db" "SELECT kind, status, COUNT(*) n FROM work_items GROUP BY 1, 2 ORDER BY 1, 2"
q "$REVIEW/bot.db" "SELECT COUNT(*) n FROM work_items WHERE kind='assignment' AND session_conversation_id IS NULL"
q "$REVIEW/bot.db" "SELECT COUNT(*) n FROM (SELECT session_conversation_id FROM work_items WHERE session_conversation_id IS NOT NULL GROUP BY 1 HAVING COUNT(*)>1)"
q "$REVIEW/bot.db" "SELECT id, parent_work_id FROM work_items WHERE id IN (SELECT id FROM tasks WHERE depth>1) ORDER BY id"
q "$REVIEW/bot.db" "SELECT phase FROM work_ledger_meta"
q "$REVIEW/bot.db" "PRAGMA integrity_check"
```

期望：`apply=0`；`ok` 为 1；`kind`+`status` 与第一句源表计数一致，词只许 `queued|running|completed|failed|cancelled|timeout|skipped`（`skipped` 只属于 `routine_run`，D151）；NULL 行数 = N（不允许「大约」）；重复会话 `n=0`；每个 `depth>1` 的父为 NULL，源表有子工单时这份名单不得为空；`phase` 为 `backfilled`；`integrity_check` 为 `ok`。源表重复组再查一次，必须仍是第 5 步那组 sid。任一不符就中止。不要对 `$REVIEW` 跑 `--cleanup`。

**7. 切代码并启动。Dave。** 先 `q "$DATA/bot.db" "SELECT name FROM sqlite_master WHERE name='work_items'"`，期望 `[]`，否则中止。

```bash
test -z "$(git -C "$REPO" status --porcelain)" || exit 2
git -C "$REPO" merge --ff-only "$TAG"
if ! git -C "$REPO" diff --quiet "$OLD" HEAD -- package-lock.json web/package-lock.json; then ( cd "$REPO" && npm ci && npm ci --prefix web ); fi
( cd "$REPO" && npm run build:web ) && test -f "$REPO/public/index.html"
systemctl --user start pi-bot.service
curl -sf http://127.0.0.1:3210/health; echo
```

期望：merge 成功；`public/index.html` 在；JSON 含 `"status":"ok"`，`version` 等于该 tag 的 `package.json`。`build:web` 会清空 `public/`。它失败：不要 start，`git -C "$REPO" reset --hard "$OLD"` 后启动旧代码。真库还没迁，不要恢复 `$KEEP`。不要改跑 `pi-bot update`（核对前就会重启，失败时按 D138 两份库一起盖掉）。
**8. 真库复验。Dave 跑 `qro`，架构师看。**

> **D164 覆盖本步的通过条件。** 服务在 `listen` 之前会跑启动对账，停机超过 15 分钟还会写下 `skipped` / `restart-miss`，并按每计划每池 50 条清理定时运行。这些只变 `work_items`、不变旧三表的差额，**不要**当成与 `$REVIEW` 不一致而去 §4。通过 / 不通过以 [`docs/release/rc-040.md`](../../release/rc-040.md) 的「窗口后验证」为准。下面的 SQL 仍要跑，用来出数字，不再要求与 `$REVIEW` 逐状态全等。

第 6 步从 `ok` 那句起的 SQL，库换成 `$DATA/bot.db`。再：

```bash
qro "$DATA/bot.db" "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('tasks','subagent_runs','scheduled_task_runs','work_items','work_ledger_meta') ORDER BY 1"
journalctl --user -u pi-bot.service -n 200 --no-pager
```

期望五张表都在。少旧表即步骤 7 提前了，§4。日志要能看出没做步骤 7；对不上时以表还在为准。Dave 打开一个已有工单会话、看板、一条定时运行：打得开，工单不是 0。是 0 就 §4。

## 3. 时间预算

**【实测 2026-11-11，两个中位数已填，P7 可过。】** 机器 **jp-arm**（4 vCPU / 23 GB，Node v24.22.2，代码 `origin/master` @ `0e4a0c8`）。副本 = 金样本 `bot.db`（**2543616 B**）+ 解开的 `config.tgz` + G-53 修好的 `runtime.db` 夹具（**122880 B**，pi-durable schema v2、`tasks` 0 行）。**每次重新解一份副本**，同一命令各跑 3 次；中位数 = 3 个数排序后取第 2 个（`sort -n | sed -n '2p'`）。测量基线 `0e4a0c8`；`0e4a0c8..fe51ba9` 的 13 个提交只新增 `src/runtime/work-task.ts`（未接进迁移 / 启动路径），`scripts/`、`src/cli/`、`src/runtime/work-items-*`、`package*.json` 都没动，换基不影响本表。

下表每个秒数与字节都是【实测】（没有估算）；机器、副本大小与次数见上句。

| 步骤 | 各次（秒）【实测】 | 中位数（秒）【实测】 | 同轮判据 |
| --- | --- | --- | --- |
| `--dry-run` | 1.206 / 1.374 / 1.649 | **1.374** | 3 次退出码都是 0；`bot.db` 2543616 → 2543616 B（0 变化）；跑完没有 `work_items` |
| `--apply` | 1.626 / 1.723 / 1.866 | **1.723** | 3 次退出码都是 0；`bot.db` 2543616 → **4857856 B**；`phase=backfilled`；`integrity_check=ok` |
| 启动 → `/health` 200 | 3.405 / 4.035 / 3.905 | **3.905** | 只记录、不设门槛。冷启动（首启跑完步骤 1–6 才 `listen`），`status=ok` |

`runtime.db` 三次 `--apply` 前后：**字节 122880 → 122880、mtime 不变、sha256 不变**——这是判据，3/3 PASS。迁移会在副本里**新建**两个旁车文件（`runtime.db-wal` 0 B、`runtime.db-shm` 32768 B）：`-wal` 是 0 字节，§2 第 1 步的 `-s` 检查（非空才算失败）不受影响；主文件字节与 mtime 仍是「没被迁移改过」。

**测法与偏差。** jp-arm 没有 `/usr/bin/time`，墙钟用 `process.hrtime.bigint()` 包住 `npx tsx scripts/migrate-work-items.ts <mode>` 的 spawn，语义同 `/usr/bin/time -f '%e'` 的 elapsed：**含 `npx`/`tsx` 启动开销**。空跑 `npx tsx -e 'process.exit(0)'` 三次是 625 / 624 / 637 ms，所以脚本本体约 dry 0.75 s、apply 1.10 s。复现脚本（QA 机，不入库）：`/home/ubuntu/verify-scripts/qa-timing/measure-migrate.mjs`、`startup-measure.mjs`，原始结果 JSON 在同目录 `report/`。`--apply` 必须在**每次新解的副本**上跑：同一份连跑三次，后两次只重校验，中位数会偏小（本表 3 次都是新副本）。

重测（换机器时照这个跑，每换一份新副本跑一次）：

```bash
# 有 /usr/bin/time 的机器（本单在 jp-arm 上不可用）：
/usr/bin/time -f '%e' -o "$DRILL/time.txt" npx tsx scripts/migrate-work-items.ts --dry-run
# jp-arm：用 date 取纳秒差，等价于 elapsed（含 npx tsx 启动）
s=$(date +%s%N); ( cd "$SRC" && PI_BOT_DATA="$DRILL" npx tsx scripts/migrate-work-items.ts --dry-run ); e=$(date +%s%N); echo "dry=$(( (e-s)/1000000 ))ms"
```

启动→`/health` 200 本单的测法：spawn `node --import tsx src/server.ts`（`PI_BOT_DATA` 指副本、`PI_BOT_PORT` 指空闲端口），从 spawn 到第一次 `GET /health` 拿到 200 且 `status=ok`。比 `systemctl --user start` 少一层 systemd 开销，开窗时按「只会更慢」算。

**旧数字保留，不覆盖。** `c1f2-plan.md` 里记的副本演练是 dry **985 ms** / apply **1251 ms**（委派说明的读数，未注明是否含 `npx tsx` 启动，副本与机器条件也没记）。本表的两个中位数更大，条件差异：(1) 本表**含**约 0.63 s 的 npx+tsx 启动；(2) 夹具按 G-53 换成 schema 正确的 `runtime.db`。两个数都留：预算按本表（更保守、可复现）算，旧数只作历史参照。

**启动 3.905 s 是下限，不是生产预期。** 夹具的 `runtime.db` 是**空会话**（0 thread）；生产那份约 268 MB 且有会话，`reindexThreads` 要订阅每条线程并读最新 200 条 entry，`listen` 之前的耗时只多不少。开窗时不许把 3.905 s 当生产数字，也不许据此调 30 分钟的整窗预算。

放弃线：某一步超过自己中位数的 3 倍（dry > 4.12 s、apply > 5.17 s），或整窗超过 30 分钟，立即 §4。中位数已填（上表）。30 分钟含 `build:web`，lockfile 有变时还含生产目录的 `npm ci`。到点不再等。

## 4. 回滚

Dave 执行。已经停稳，且 **在途必须再为空**（G-30）：§2 第 1 步的 `q` 为 `[]`。非空就等，不要换代码。旧代码会把在途分身对账成 `failed`、任务 `orphaned(task_too_old)`，父会话无通知（G-29）。`waiting` / `sleeping` 算在途。

不恢复 `runtime.db`。sha256 与 `$KEEP/manifest.txt` 相同说明它没被迁移改过；变了也不要盖（会丢掉停机后的会话）。不要学 `runUpgrade()` 两份一起恢复。

```bash
systemctl --user stop pi-bot.service
test -s "$DATA/runtime.db" || exit 2
( cd "$SRC" && PI_BOT_DATA="$DATA" npx tsx -e '
import { checkInFlightWork } from "./src/cli/upgrade-guard.ts";
const r = checkInFlightWork({ dataDir: process.env.PI_BOT_DATA });
console.log(JSON.stringify({ blocked: r.blocked, total: r.total, error: r.error ?? null }));
if (r.error || r.blocked || r.total !== 0) process.exit(2);
' ) || exit 2
cd "$DATA"
mv bot.db "bot.db.failed-$(date -u +%Y%m%dT%H%M%SZ)"
for s in wal shm; do [ -e "bot.db-$s" ] && mv "bot.db-$s" "bot.db-$s.failed-$(date -u +%Y%m%dT%H%M%SZ)"; done
cp -a "$KEEP/bot.db" "$DATA/bot.db"
test ! -e "$DATA/bot.db-wal" && test ! -e "$DATA/bot.db-shm" || exit 2
test "$(q "$DATA/bot.db" "PRAGMA integrity_check")" = '[{"integrity_check":"ok"}]' || exit 2
git -C "$REPO" reset --hard "$OLD"
systemctl --user start pi-bot.service
curl -sf http://127.0.0.1:3210/health; echo
```

期望：在途检查退出码 0（非 0 则停在 `mv` 之前）；`integrity_check` 为 `ok`；健康检查 `status=ok`；起来后 `qro` 看不到 `work_items`；看板有窗口前的工单；抽一个会话打得开。只挪主文件会让留下的 `-wal` 回放：再停，把副文件也挪走，重新 `cp`。健康检查不过就不要对外说已恢复。
§2 第 7 步还没 `start` 就失败：只 `git reset --hard "$OLD"` 再启动，不要换库。

## 5. `--cleanup` 另一次

当天不做。步骤 7 是唯一不能在库内撤销的点。旧表还在时，换 `$KEEP` 或起旧代码都看得到历史工单。

观察期 **7 天**（从 §2 健康检查通过起）。期内一直是这个 tag，`phase=backfilled`，旧三表还在，没发生 §4。回滚过就重算，或放弃 cleanup。

观察期里新派单 / 新运行只写 `work_items`（旧三表冻结），所以 `--cleanup` 的前置在**到期那天的任意时刻**都应当过（G-54）：
它只要求「旧三表的行都还在 `work_items` 里」，逐状态只比 migrated 子集，行数不比新表总数。若这一版仍然报
「新表多 N 行」，那是 G-54 之前的 bug，**不要用 `--allow-newer-source` 绕**——那会把真问题一起放过去。

**另一道闸要分开看（G-58）**：**新行闸**（源表出现晚于 `updated_at` 水线的行 → `cleanup-gate` exit 6）判的是水线，它挡的是「**旧代码在这之后还写过**」。观察期正常不会有旧代码写入，一旦出现，最可能的解释是**有人把服务回滚到了旧版本**——这正是要停手核对的时刻。处置：用 `--allow-newer-source` 放行前先**人工确认那些行的来路**（是观察期内的意外回滚就放行；不是就停下查），不要为了省这一步去放宽闸门。

到期另约停机。重跑 P5 与 §2 第 1–2 步，新备份放进 `$KEEP-cleanup`，不要覆盖切换当天的 `$KEEP`。停着服务时，先把这份备份复制到新的 `$REVIEW` 跑 `--cleanup`（退出码 0，旧三表消失，`scheduled_tasks` / `approvals` / `audit` 还在，`phase=cleaned`）。再对生产：

```bash
( cd "$SRC" && PI_BOT_DATA="$DATA" npx tsx scripts/migrate-work-items.ts --cleanup ); echo "cleanup=$?"
```

期望：脚本仍拒绝 `$DATA` 时退出码非 0。**到此为止**，不要手写 `DROP`。拒绝不是故障。待拍板见 §7。
若这一版已经允许该目录且退出码为 0：

```bash
q "$DATA/bot.db" "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('tasks','subagent_runs','scheduled_task_runs','scheduled_tasks','approvals','audit') ORDER BY 1"
q "$DATA/bot.db" "SELECT phase FROM work_ledger_meta"
q "$DATA/bot.db" "PRAGMA integrity_check"
```

期望只剩 `approvals, audit, scheduled_tasks`；`phase` 为 `cleaned`；`ok`。然后只启动新代码。
旧版本不能再起。判据：上面三张旧表已不在。旧代码 `CREATE TABLE IF NOT EXISTS` 会建出空表，看板像没有工单。误启动：再停，用 `$KEEP-cleanup` 按 §4 换回 `bot.db`。

## 6. 必须中止

已经 `start` 过新代码的走 §4；还没 start 的只退代码。

1. `runtime.db` 缺失、为空、打不开，或 P5 / 停稳后的在途查询非 0。只看 `blocked=false` 不算过。
2. `status <> 'terminal'` 不是 0，含回滚当时（G-29 / G-30）。
3. `integrity_check` 不是 `ok`，备份旁有 `-wal`/`-shm`，或不是 `VACUUM INTO`。
4. `--dry-run` 非 0，或之后 `work_items` 还在。
5. 旧三表行数变化，或源表重复组被改写。
6. 映射后 `session_conversation_id` 仍重复，或第 5 步第二句不是 `[]`。
7. NULL 行数 ≠ N；或 N 相对 66 的差额没有逐条名单。
8. 源表有 `depth>1`，apply 后这些 id 的父不是 NULL，或名单为空。
9. 行数或六态与源表不一致，或 `phase` 不是 `backfilled`。
10. 超过 §3 放弃线，或中位数未填。
11. 脚本接受了 `PI_BOT_DATA=$DATA` 却继续迁真库；或 start 前真库已有 `work_items`。
12. start 之后与 `$REVIEW` 不一致，旧三表缺失，或看板工单为 0。

## 7. 谁点什么

普通发版：Dave 在关于页点升级。Agent 禁止 `pi-bot update`、`pi-bot upgrade`、重启 `pi-bot.service`。

这一次：Dave 用 `systemctl --user stop|start`，以便启动前看完副本。禁止用 `pi-bot update` 代替。架构师只对 §2 第 5 步说通过或不通过。不通过不要 merge。
**待拍板（1）。** 步骤 7 的生产入口。推荐：脚本继续拒绝 `$DATA` 就不删，不手写 `DROP`；要真删，先发一版给 `--cleanup` 加显式确认参数。那一版之前观察期可以开始，到期不能删。

## 8. 升级须知（贴进该版 CHANGELOG；本 PR 不改 CHANGELOG）

- 这次会停机，计划不超过 30 分钟。超时会退回停机前的代码和工单库，恢复后历史工单还在。
- 停机期间打不开对话、看板和定时任务。还有工作在进行（含等待中、休眠中）时不会开始。
- 失败会恢复停机前的工单库。恢复完成前不要自己重启，也不要派新工单。
- 当天不会删旧表。以后若删，会另一次停机；删完就不能再退回旧版本。
