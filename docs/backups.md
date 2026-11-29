# 每日备份与回收站（G-5）

`<data>/backups/daily/` 与 `<data>/trash/` 两个目录，和它们的保留规则。决策见 D152 / D156，实现见
`src/runtime/maintenance.ts`、`src/domain/trash.ts`。

## 为什么不是 `cp`

核心库都在 WAL 模式（`openDb()` 设的；`runtime.db` 由 pi-durable 打开，同样是 WAL），`cp bot.db` 会漏掉 `-wal` 里已提交的内容 —— 拷出来是一个
**看起来合法**的坏文件。备份一律走 SQLite 自己：`backupDatabases()`（`src/cli/upgrade-guard.ts`）用
`VACUUM INTO` 生成一份去碎片、自洽的副本，再用 `PRAGMA integrity_check` 验一遍。`runtime.db` 属于
pi-durable，用只读连接读，不写。

**这两步都在子进程里跑**（G-36 / D156）：`VACUUM INTO` 是同步的，164MB 的库在主线程上会停 **899ms**
（改之前 QA 测的 156.6MB 是 748.7ms），每日备份又跑在服务进程里，停的就是所有聊天请求 / SSE / `/health`。
现在是一次性的 `node -e` 子进程（同一个 `process.execPath`、`node:sqlite` 内置）做完 VACUUM + 校验 +
`stat`，只回传一行 `{ bytes, integrity }`，主线程停 13.6ms。`integrity_check` 一起搬走是必须的：
留在父进程等于从另一扇门把停顿放回来。所以 `backupDatabases()` 是 `async` 的。

## 目录与保留

| 路径 | 内容 | 保留 |
|---|---|---|
| `<data>/backups/` | 升级前备份（`pi-bot update`），`BACKUP_KEEP = 5` 份 | 不动 |
| `<data>/backups/daily/` | 每日备份，**故意另一个目录** | 7 份 **且** 7 天，两条都执行 |
| `<data>/trash/` | 删掉的 Bot 目录 | 7 天 |

两个 `backups` 目录不能合并：`pruneBackups()` 按 stamp 扫它拿到的整个目录，写在一起两边会互相删。

每日一轮产出：

- `bot-<stamp>.db`、`memory-<stamp>.db`、`runtime-<stamp>.db`、`extensions-<stamp>.db` —— 每日备份四库（`DAILY_BACKUP_TARGETS`：`bot.db` / `memory.db` / `runtime.db` / `extensions.db`）。升级备份（`BACKUP_TARGETS`）是三份：`bot.db` / `runtime.db` / `extensions.db`。代码注释把升级备份省略 `memory.db` 当作有意省略（「它是可按需重建的索引」）；是否改为纳入升级备份，仍待仓库维护者授权，确认前不改 `BACKUP_TARGETS`。每日归档还要回答「上周删掉的那条记忆」，所以每日备份仍带上 `memory.db`。
- `bots-<stamp>.tar` —— 整个 `bots/`（人设、`home/`、`memory/`、`skills/`、`uploads/`）。**先写
  `bots-<stamp>.tar.tmp`，`tar -tf` 自检通过后 `rename` 成最终名**：同目录内 `rename` 是原子的，所以最终
  文件名只指向完整归档。tar 中途失败时 tmp 与最终名都删掉，进程被杀留下的 `*.tar.tmp` 由下一轮清（mtime
  超过 1 小时才动，避免断正在写的那份）。G-35 修的就是“失败留下 5,242,880 字节半成品”。
- `daily-state.json` —— `{ at, ok, attemptAt, note, includesUploads, uploadsOmittedReason }`。`at` 是最后一次**成功**的时间（毫秒），
  `ok` 是最近一次尝试的结果，`note` 是一句人话（超配额 / 超过 2 GB 归档上限 / 失败原因），`uploadsOmittedReason` 为
  `'quota' | 'archive_cap' | 'degraded'`（未省略时为 `undefined`）。**不写路径。**

`<stamp>` 是 `2026-11-12T03-00-00-000Z`（UTC，冒号换成 `-`，见 `util/files.ts` 的 `fsStamp`）。一个
stamp 下的所有文件算一「份」：删就整份删，只删一半会留下一个没人配得上的归档。

删除写在日志里，带原因：`每日备份：删除 bot-<stamp>.db（超过保留份数 7 份）` /
`（超过保留天数 7 天）`。

## `uploads/` 的 80% 与 2 GB 规则（D152 / D261）

`uploads/` 只在**同时满足**「没超配额（`uploads.quotaMb`）的 80%」且「总大小未超过 2 GB（`UPLOADS_ARCHIVE_MAX_BYTES`）」时进归档。
任一超线时从每日备份包里排除 `uploads/`（若此时整棵 `bots/` 仍满足其余空间条件，仅排除 `uploads/` 并置 `uploadsOmittedReason` 为 `'quota'` 或 `'archive_cap'`；空间不足时再整包降级为仅元数据，`uploadsOmittedReason: 'degraded'`），日志、`daily-state.json` 的 `note`、`GET /api/system/backup` 都写明原因。理由：默认配额已升至 10 GB（D261），附件本来就在磁盘上，七份多 GB 副本会先把备份要保护的空间吃掉。

**排除只针对每个 Bot 顶层的 `uploads/` / `home/`**（D229）：不用 `--exclude` 通配（GNU tar 不锚定、`*` 跨 `/`，
bsdtar 的 `*` 也跨 `/`，会把 `skills/<x>/home/`、`memory/uploads/` 这类同名子目录一起丢掉），而是把要保留的
顶层条目逐个写进清单，用 `--null -T` 交给 tar（GNU tar 与 bsdtar 同一条命令行）。归档生成后 `tar -tf` 自检两件事：
顶层 `uploads/` / `home/` 确实不在包里；`bots/` 下其余目录、文件、符号链接都在包里（tar 开始后才新建 / 改名的、
名字可能被 `tar -t` 转义的跳过）。任一不满足这一轮按失败处理 —— 宁可报错，也不悄悄交付一个和说明不符的包。

## 空间上限与磁盘余量（G-37）

整棵 `bots/`（含 `home/`）也按 `uploads.quotaMb` 的 80% 算：`uploads` 或整棵 `bots/` 超线先排除 `uploads/`。
再算预计归档体积，若 `statfs` 的剩余空间 `< 2 ×` 体积（`DISK_FREE_MULTIPLIER`），或排除 `uploads/` 后仍超
80%，**降级为仅元数据**：`home/` 与 `uploads/` 都不进包（`tar -tf` 自检，仍在包里按失败处理）。原因写进日志、
`daily-state.json` 的 `note` 与 API。

`daily-state.json` 在 `backups/` 下、不在 `daily/` 里（G-38）。升级后第一次启动若还没有它，会先读旧的
`backups/daily/last.json`（不会多跑一轮、`/health` 不会显示「没有备份」），新文件写成功后删掉旧文件。

## 什么时候跑

- 在 `server.ts` 里 `platform.start()` 之后创建 `MaintenanceService`，`start()` 只 arm 一个 `unref()` 的定时器，
  **不挡监听**。
- 没有 `daily-state.json` 或最后一次成功超过 24 小时：启动 30 秒后在后台跑一轮（给启动时的 resume / reconcile 让路）。
- 失败：只记日志（完整栈 + 原因），`daily-state.json` 写 `ok:false`，**1 小时后重试**，进程不退出。
- 同一时刻只允许一轮；24 小时内成功过就跳过（skip 也写日志、也出现在结果里）。
- 不放进 Bot 的 `Scheduler`：定时任务要 Bot 和模型，而首用时没有模型（G-14 说的就是这个状态），备份却必须跑。

可观测的三个出口：日志（`maintenance` scope）、`daily-state.json`、`GET /api/system/backup`
（`{ at, ok, attemptAt, includesUploads, uploadsOmittedReason, note, retention }`，没有绝对路径）；`/health` 的
`backup` 字段是同一份数据。

失败路径的取舍：`backupDatabases({ cleanupOnFailure: true })` 只用在每日路径 —— 校验不过的新文件删掉，
否则它按 stamp 占掉一个保留名额。升级路径**保留**坏文件给人看（`upgrade-guard-pipeline.test.ts` 钉的），两者不同是有意的。

失败的一轮**不留下任何东西**（G-35）：它已经写下的库副本也删掉（没有归档的一套不算备份），然后一样跑
`pruneDailyDir` + `pruneTrash` + 清 `.tar.tmp`。保留清理不再只跟在成功后面 —— 否则一个一直失败的目录
永远不会缩小，而每小时重试攒下的半成品会把最后几份**完整**的旧集挤出 7 份保留位。

## 回收站

删 Bot 不再是 `rm -rf`：`DomainStore.deleteBot()` 调 `moveBotToTrash()`，把 `bots/<id>` **rename** 成
`trash/<id>--<stamp>`。

- 同一文件系统内的一次 `rename`，没有「拷一半」。rename 失败 → 500，Bot 留在原处，**禁止**「先复制再删源目录」。
- id 里禁止 `/`、`\`、`..`（`isSafeBotId`）：删除路径上的一个坏 id 就是 `rename(bots/../../etc, …)`。
- 恢复：`POST /api/trash/<dirname>/restore` 搬回 `bots/<id>`。目标已存在 → 409，**不覆盖**；`dirname`
  不合法或不存在 → 404。
- 列：`GET /api/trash` 只给 `{ dirname, botId, deletedAt, idTaken }` 与 `retentionDays`，**没有绝对路径**。
- 过期：每日那一轮顺带 `pruneTrash()`，按**名字里的 stamp** 判断（不看 mtime —— `cp -a`、解包都会改 mtime）。
  单个删不掉只 warn，不影响其它条目。

### uploads 的回收站（D180）

保留期 / 配额清出来的附件不 `unlink`：`UploadsGc` 把它们 **rename** 进 `trash/uploads/<日期>/<botId>/<storedName>`，
满 7 天才物理删。同一个 `trash/` 目录下，但和 Bot 回收站是两套（`pruneUploadsTrash` 只删过期的文件，不碰 `bots--*`）。
暂存清扫（`uploads/.staging/` 里 24 小时前的半成品）走同一个回收站，但多一层：`trash/uploads/<日期>/<botId>/.staging/<storedName>`。

- 只搬不拷：`rename` 在同一个文件系统里是原子的；搬失败文件留在 `uploads/`（安全的那一边），**没有** copy-then-delete。
- `uploads.quotaMb` 是**在线 `uploads/` 目录的清理目标**，而非整机磁盘硬上限：被移入 `trash/uploads/` 的文件在 7 天保留期满前仍占用磁盘空间。
- 还在流式写入中的出站文件先落在 `<storedName>.part` 暂存名下，全部写完并通过校验后才原子 `rename` 为 `<storedName>`，并在 `app.bot-file` 卡片落库前挂在途保护；`*.part` 暂存文件与在途提交不进入 `UploadsGc` 清理候选，也不会被下载路由暴露（#466）。
- 启动剪枝只搬不删；物理删在每日那一轮里、**排在备份成功之后** —— 备份失败的一轮一个文件都不会删。
- 列 / 恢复：`GET /api/trash/uploads`（`bucket` / `botId` / `storedName` / `bytes` / `trashedAt` / `origin` / `restorable` / `taken`，无路径）、
  `POST /api/trash/uploads/restore`（同名 409 不覆盖）。
- **投递残片不能恢复**（#490）：`origin: 'staging'` 的条目 `restorable: false`，强行 POST → 409 + `code: 'uploads.trash.fragment'`，
  文件留在回收站里等 7 天物理删。它从没被发布过，搬回 `uploads/` 就是凭空造出一个可下载、计配额的附件。
  来源靠 `.staging/` 那一层目录判断，**不靠名字**（用户自己的 `<32 hex>.part` 是普通附件）。
- 把 `uploads.retentionDays` 调小且没带 `confirm=1` → 409，正文带「将多移出多少个文件」；自动扫不走这条。
- 设置页的「回收站 N 个文件」= `GET /api/uploads/usage` 的 `trashFiles`，与 `listTrashedUploads()` 同源。

**搬回来补不回的：**

- 未完成工单已被结算（`routes/bots.ts` 删前调 `settleTasksOfDeletedBot`）。
- 这个 Bot 的定时任务行已删掉（`deleteScheduledTasksForBot`）。
- `trash/` 过了 7 天。
- 会话不在 Bot 目录里：`runtime.db` / `bot.db` 从来没被 `deleteBot` 碰过，所以同 id 搬回去 DM 还在；结算过的
  工单和删掉的定时任务不会复活。

**过期清理也不碰库行**（R-17 段 1 实测，2026-11-12，D196）：`MaintenanceService` 的每日一轮会把 `trash/` 里超过
`TRASH_RETENTION_DAYS`（**代码里是 7 天**）的目录 `rmSync` 掉，`runtime.db` 的 conversations / entries / documents、
`bot.db` 的 `thread_index` / `work_items` **一行不动**。所以「删掉的 Bot 到期自动清库」今天**不成立**，是已知口子
（段 2 按 D195 用标记位处理，不物理删）。钉在 `test/trash.test.ts` 的「回收站过期清理只删磁盘目录…」那一例。

## 恢复一份每日备份（手工）

```bash
# 1. 停服务，别让第二个写者进来
# 2. 把当前目录挪开（不要删）
mv ~/.pi-bot ~/.pi-bot.before-restore
# 3. 放回库与 Bot 目录
mkdir -p ~/.pi-bot/backups
cp ~/.pi-bot.before-restore/backups/daily/bot-<stamp>.db         ~/.pi-bot/bot.db
cp ~/.pi-bot.before-restore/backups/daily/memory-<stamp>.db      ~/.pi-bot/memory.db
cp ~/.pi-bot.before-restore/backups/daily/runtime-<stamp>.db     ~/.pi-bot/runtime.db
cp ~/.pi-bot.before-restore/backups/daily/extensions-<stamp>.db  ~/.pi-bot/extensions.db
tar -xf ~/.pi-bot.before-restore/backups/daily/bots-<stamp>.tar -C ~/.pi-bot
# 4. 起服务；/health 的 migrations.version 应当是 1
```

`backups/daily/*.db` 是普通 sqlite 文件，可以直接 `sqlite3 file:...?mode=ro` 打开核对。

## 回滚

revert 实现 PR。`backups/daily/` 与 `trash/` 留在磁盘上，旧代码不读也不删；回滚后的删除又变回直接
`rmSync`，要救那时删掉的 Bot 只能手工把 `trash/<id>--<stamp>` 搬回 `bots/<id>`（id 目录不存在时才搬）。
没有表、没有新列、没有配置项。**关掉定时备份**就是把整段 revert 掉 —— 没有「只关一半」的开关，也不留半截数据。
