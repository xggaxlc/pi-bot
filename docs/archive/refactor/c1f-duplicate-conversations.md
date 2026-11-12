# C1-f 重复执行会话：事实与迁移路线

> 结论。推荐 **B**。迁移映射里，`task_conversation_id = conversation_id` 的行把 `session_conversation_id` 写成 NULL。不改旧表，不新造会话 id，不加状态 `unknown`。
> A 把执行者 DM 留成专属会话：父链没有别的列可走，标量更新仍然报错。C 把同一件事做成对已上线 `tasks` 的手工 `UPDATE`，而且只处理 9 组会漏掉 3 行。不新编号。
>
> 副本 `/home/ubuntu/pi-bot-rehearse-data/bot.db`，sha256 `07b02020d99ad3d44c6e2d99cc6bb612a7249bef0f032d682b0faa677a0f497b`，2543616 字节。打开方式只许 `file:…?immutable=1`。查完目录仍只有 `bot.db` 与 `config.tgz`，没有 `-wal`/`-shm`。行数：tasks 272、subagent_runs 9、scheduled_task_runs 79、scheduled_tasks 7。

## 1. 九组画像

`tasks` 没有 `kind`，也没有 `parent_task_id`。63 行全在这张表，全是 `depth=1`。`28+9+8+5+3+3+3+2+2=63`。

| sid | n | 状态 | 谁派给谁 | DM | 来源会话 | runtime | 创建（UTC） |
|---|---|---|---|---|---|---|---|
| 2448 | 28 | completed 18，failed 8，cancelled 2 | 豆见 → 豆见·开发 | 2448 | 494 | 28 | 11-09 02:26 … 11-10 06:46 |
| 2725 | 9 | completed 9 | PM → 开发 | 2725 | 2697 | 9 | 11-08 23:56 … 11-09 15:48 |
| 2191 | 8 | completed 8 | AI对话采集 → 采集·开发 | 2191 | 649 | 8 | 11-09 05:44 … 11-10 00:31 |
| 2733 | 5 | completed 4，cancelled 1 | PM → 测试 | 2733 | 2697 | 5 | 11-10 00:18 … 11-10 03:54 |
| 502 | 3 | completed 3 | 家 → 北京国贸公寓 | 502 | 154 | 3 | 11-08 08:29 … 11-08 08:39 |
| 2717 | 3 | completed 3 | PM → 架构师 | 2717 | 2697 | 3 | 11-10 01:05 … 11-10 05:07 |
| 2456 | 3 | completed 3 | 豆见 → 豆见·测试 | 2456 | 494 | 3 | 11-09 09:56 … 11-10 04:19 |
| 494 | 2 | completed 2 | 家 → 豆见 | 494 | 154 | 2 | 11-08 08:29 … 11-08 08:39 |
| 1969 | 2 | completed 2 | 北京国贸公寓 → 国贸·开发 | 1969 | 502 | 2 | 11-09 08:05 … 11-09 09:13 |

63 行合计 completed 52、failed 8、cancelled 3，没有 `running`。每组的 `from_bot_id`、`to_bot_id`、`conversation_id`、`from_conversation_id` 都只有一个值。组内没有一行的 `from_conversation_id` 等于本组 sid，不存在组内互为父子。

bot id：豆见 `bot-dj7z`，豆见·开发 `bot-ai2a`，AI对话采集 `bot-gc2k`，家 `bot-8rfn`，北京国贸公寓 `bot-gm9x`，国贸·开发 `bot-168l`，豆见·测试 `bot-98gz`，架构师 `pi-bot`，PM `pi-bot-pm`，开发 `pi-bot-2`，测试 `pi-bot-3`，采集·开发 `ai-collect-dev`，采集·测试 `ai-collect-qa`，西启·开发 `bot-i3tb`。

```sql
SELECT task_conversation_id sid, COUNT(*) n
FROM tasks
WHERE COALESCE(task_conversation_id,'') <> ''
GROUP BY 1 HAVING n > 1
ORDER BY n DESC;
```

## 2. 不是同一个工人会话

63 行全部满足 `task_conversation_id = conversation_id`。272 行里这样的一共 **66**。多出来的 3 行 sid 不重复，所以进不了上面的 9 组：

| id | sid | 执行者 | 状态 | 创建（UTC） |
|---|---|---|---|---|
| `tmw9x2nsscba` | 649 | AI对话采集 | completed | 11-09 23:53 |
| `tmwa58lfbb24` | 2199 | 采集·测试 | completed | 11-10 03:41 |
| `tmwab6ulqfyq` | 83970 | 西启·开发 | cancelled | 11-10 06:28 |

`runtime_task_id` 在这 63 行里是 63 个值，全表也不重复。标题是不同工单。同一 sid 没有第二个 `to_bot_id`：

```sql
SELECT task_conversation_id
FROM tasks
WHERE COALESCE(task_conversation_id,'') <> ''
GROUP BY 1
HAVING COUNT(DISTINCT to_bot_id) > 1
    OR COUNT(DISTINCT conversation_id) > 1;
-- 结果：空
```

这是 v2 回填，不是多张工单共用一个工人会话。`migrateCollaborationV2` 在列刚加上、或旧列 `worker_conversation_id` 还在时，把空的 `task_conversation_id` 写成 `conversation_id`（`src/db.ts:486-500`）。注释写的是 pre-P1 工单跑在执行者 DM 里。

不能按 `created_at` 切。同一执行者上两种行是交错的：豆见·开发的专属会话最早 11-09 08:00，DM 回填最晚 11-10 06:46。全库最后一条 DM 回填是 11-10 06:46:10Z 的 `tmwabtr7nwsm`。此后 81 行全是 `task_conversation_id <> conversation_id`。专属会话一共 206 行、206 个 id。

当前写路径不再抄 DM：

- `src/runtime/platform.ts:867` `createTaskWorkerConversation` 的 owner 是 harness 任务，不是 DM。
- `src/runtime/assignment.ts:164` 把新建会话 id 交给 `markTaskRunning`。`src/runtime/work.ts:950-956` 只写这个参数。
- 读的时候已经把等式当历史行丢掉：`src/runtime/work.ts:767` 等于 DM 就不级联取消；`src/runtime/parent-terminal.ts:21` 滤掉等于 DM 的行。

回填不会在本库重跑。列已经在，`worker_conversation_id` 已经不在，两段 `UPDATE` 的条件都不成立。

## 3. 父链：runbook 的 62，另有 105

父不在列上。规格用「对方的执行会话 = 我的 `from_conversation_id`」做标量子查询，命中多行 SQLite 直接报错并回滚。

源表直方图（只算 `tasks`，`p.id <> t.id`）：

| 候选父 | depth | 行数 |
|---|---|---|
| 0 | 1 | 103 |
| 1 | 1 | 62 |
| 1 | 2 | 2 |
| 2 | 1 | 97 |
| 3 | 1 | 8 |

`97+8=105`。这 105 行的 `from_conversation_id` 落在重复 sid 上，**不是** runbook 写的 62。runbook C9 第二句的 `n=62` 是「`depth=1` 且候选父恰好 1」，本副本查出来仍是 62。两笔都对，说的不是一件事。

| 来源会话 | 候选父行数 | 子工单 | 其中自己也在 63 行里 |
|---|---|---|---|
| 494（豆见 DM） | 2 | 97 | 31（2448 的 28 + 2456 的 3） |
| 502（国贸 DM） | 3 | 8 | 2（1969） |
| 合计 | | **105** | 33 |

105 全是 `depth=1`。标量 `UPDATE` 会失败。另有 7 条分身的 `parent_conversation_id` 也落在重复 sid 上，同一条更新一起失败：`tmw8zwi4icil`、`tmwa4spu30jn`（2448），`tmw8sv4ly9d7`、`tmw8xza7ut6y`（2191），`tmw8mxov43i0`、`tmw91q9t0z5m`（2456），`tmw8ighn2mvc`（2733）。`2697` 上的 `tmw8i49n8l67`、`tmw8ibswqp1w` 对不上任何工单，父本来就是 NULL。

62 全是 `from_conversation_id=649` 且 `depth=1`。649 只有 `tmw9x2nsscba` 一行，不在 9 组里，重复检查不拦，父会被静默挂上。这 62 张不是它的子工单。它的运行窗口是 11-09 23:53:11Z–23:57:07Z，窗口里从 649 派出去的只有 2 张 `depth=2`：`tmw9x6hk0nwe`（cancelled，会话 55994）、`tmw9x6hkiw0e`（completed，会话 56052），源查询的父都是它。另外 19 张在它创建之前，43 张在它结束之后。

只处理 `HAVING COUNT(*)>1` 的 9 组，会留下这 3 行。649 继续把 62 张 `depth=1` 挂到 `tmw9x2nsscba`。步骤 5 只报告 depth 不符，不中止。这是假通过。

`depth>1` 全表只有这 2 行，和 runbook C9 第一句一致。

分身 9 个 `subagent_conversation_id` 各不相同，没有一个等于 `parent_conversation_id`。定时运行 79 个 `worker_conversation_id` 各不相同。三表执行会话两两不撞。`approvals.task_id`、`audit.task_id` 没有指向这 66 个工单。

把 66 行的执行会话在映射里置空之后再算父：272 张工单的候选父都是 0；那 2 张 `depth=2` 变成对不上（只报告）；9 条分身的父都是 NULL。没有歧义。全库 5 行 `status='running'` 都不在这 66 行里，置空不会碰到还开着的看板行。

`from_conversation_id` 的分布说明假父从哪来。只有「来源会话正好等于某组被回填的 DM」才会多候选：

| 来源会话 | 工单数 | 它是谁的 DM |
|---|---|---|
| 494 | 97 | 豆见，被回填了 2 行 → 97 个歧义父 |
| 2697 | 97 | 不是任何工单的 `conversation_id`（PM 的 DM）→ 父为 NULL |
| 649 | 64 | AI对话采集，被回填了 1 行 → 64 个唯一假父，其中 2 个是真 `depth=2` |
| 502 | 8 | 北京国贸公寓，被回填了 3 行 → 8 个歧义父 |
| 154 | 5 | 不是任何工单的 `conversation_id`（家的 DM） |
| 83962 | 1 | 不是 |

```sql
SELECT COUNT(*) n FROM tasks WHERE task_conversation_id = conversation_id;
-- 66

SELECT COUNT(*) n, COUNT(DISTINCT task_conversation_id) d
FROM tasks
WHERE task_conversation_id <> conversation_id;
-- 206, 206
```

映射就这一句，写在 `INSERT…SELECT` 里，不写回 `tasks`：

```sql
CASE WHEN task_conversation_id = conversation_id THEN NULL
     ELSE NULLIF(task_conversation_id, '') END
```

## 4. 三条路线

| | 做法 | 代价 | 风险 | 已上线数据 | 回滚 |
|---|---|---|---|---|---|
| A | 容忍重复。一个会话多行，父链改走别的键 | 没有 `parent_task_id`。父 SQL 不改的话 105 张工单加 7 条分身仍会把事务打爆。`LIMIT 1` 会把从豆见 DM 派出的 97 张挂到 2 张历史工单之一 | 运行时按「一个会话一行」做级联取消和终态判断（`work.ts:767`、`parent-terminal.ts:21`）。DM 留在 `session_conversation_id` 里，这条例外就没了 | 旧表不动。新表里一个 DM 挂着多张已结束工单 | 步骤 7 之前可以删新表。挂错之后已经发生的级联取消删表救不回来 |
| **B** | 映射时等式成立就写 NULL | 2 张真子工单的父一起丢掉。它们父列里只有 DM，和 62 张无关派发分不开。206 条专属会话原样留 | 低，和现有读路径是同一条判断。新造一个 runtime 里不存在的会话 id，迁移后的代码会去打开空会话 | 旧三表一行不改。DM 仍在 `executor_dm_id`。步骤 7 之后「这列曾经等于 DM」不在新表里，步骤 2 的备份里还有 | 能。删 `work_items` 和 `work_ledger_meta` 即回到迁移前。不可回滚点仍只是步骤 7 |
| C | 维持回滚，等人先改掉这 9 组 | Phase 2 停在这份金样本上。人找不到已经不存在的工人会话，能做的也是置 NULL | 手工改生产列，漏掉 3 行不重复的 DM 回填，62 张假父会进迁移还不报错 | 直接改已上线的 `tasks` | 只靠步骤 2 的备份，不靠迁移函数自己 |

不按时间窗口把那 2 张 `depth=2` 认回 `tmw9x2nsscba`。窗口只有 4 分钟，没有列可依。规格原来的「父对不上只报告」够用。`unknown` 不是状态七值之一，不能拿来标记这种行。

不另做 `--fix-dup-conversations`。那个开关只能去 `UPDATE tasks`，违反「迁移不改旧三表」。旧列一改，回滚就分不清「本来等于 DM」和「本来就是空」。

## 5. 规格与演练改了哪些句子

`01-spec-workitems-migration.md`：

1. §2 映射表。assignment 的 `session_conversation_id` 改为 `CASE WHEN task_conversation_id = conversation_id THEN NULL ELSE NULLIF(task_conversation_id,'') END`。分身、定时运行两列仍是 `NULLIF`。
2. §2 重复检查留着，打在映射之后的列上。源表那 9 组不再是回滚条件。映射之后还重复，才整次回滚。
3. 步骤 5 加一条：源行等式成立、新列却不是 NULL → 中止。66 这个数只写进报告。
4. §7 加一条：只处理 `HAVING>1` 会放过 649 上的 62 张假父。
5. §8 第 4 条记下这个取舍。不新编号。运行时已经把等式当成「没有专属会话」，迁移跟它对齐。C1-4、D24、D135、D137、D138 都不改。

`c1f-drill-runbook.md` 的源库查询不动：9 组还在，C9 的 62 还在，禁止改副本。变的是迁移结果。`--dry-run` / `--apply` 可以退出 0；`work_items` 里非空执行会话的重复数是 0；`kind='assignment'` 且会话为 NULL 的是 66 行；`tmw9x6hk0nwe` 与 `tmw9x6hkiw0e` 的 `parent_work_id` 为 NULL，进 depth 报告。C10（runtime 读失败必须中止）不放宽。

## 6. 不在本篇做的

不写迁移脚本，不在副本上试跑，不碰生产库。实现只按规格 §2 的 `CASE` 做。
