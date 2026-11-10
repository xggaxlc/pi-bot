# CHANGELOG

> 每个版本固定三段：**用户可见**（能感觉到的变化）／**升级须知**（升级前必须知道的事，会显示在升级对话框和
> `pi-bot upgrade` 输出里）／**内部**（实现、重构、决策编号，不影响使用）。
>
> 记录规则：发版前把本版本的一段写完；「升级须知」只写会影响升级这一步的事（需要停机、会中断在途工作、依赖或
> 数据结构变化、默认行为变了）。由 `runUpgrade()` 读取并展示（G-10a）。

## v0.3.0 — 未发版（Phase 0 批次：已合入的项）

> 本段记录 **Phase 0 这一批已经合入 master 的改动**，不是最终发版说明：发版前再统一收口措辞、核对版本号。
> 还没合入的 Phase 0 项（R-b、D-a/D-b、W-*、T-*）不写在这里。

### 用户可见

- 升级前先检查有没有在途工作：工单、分身、定时运行或对话回合还在跑（**包括 waiting / sleeping**）就**拒绝升级**，
  并列出清单——哪一项、什么状态、哪个 Bot、什么时候开始的，不再一点就重启。
- 升级会自动备份 `bot.db` 与 `runtime.db`（`VACUUM INTO` + `integrity_check` 校验，保留最近 5 份），
  备份位置显示在升级结果里。
- 新版本起不来时**自动回滚**：退回升级前的 commit、恢复备份、重启并再次探活；回滚没成功时给出可照做的
  手动步骤，不会假装成功。
- 关于页的升级对话框会显示：在途检查结果、备份位置、依赖是否重装、探活结果、是否回滚。

### 升级须知

- **超过 10 分钟的命令会被杀**（R-a，D136）：`bash` / `remote_bash` 默认超时 600 秒，超时后整组进程一起终止。
  确实需要更久的，调大设置里的 `tools.bashTimeoutSec`，或把长活拆小 / 放进定时任务。
- **有在途工作时不能升级**：升级会重启服务，`waiting` / `sleeping` 的工单与定时运行同样会被打断。先取消或
  等它们结束——工单用 `cancel_task`，分身在侧栏取消，定时运行等它跑完。
- **依赖变化时升级会变慢**：只有 `package-lock.json` 或 `web/package-lock.json` 变了才会 `npm ci`（没变则跳过）；
  走网络装依赖，几分钟属正常，失败会中止升级并保留原 commit。
- 升级会写 `<数据目录>/backups/`：注意磁盘占用（最多 5 份两份数据库的副本），以及同目录的
  `upgrade-status.json`（升级进度，供对话框轮询）。

### 内部

- P-a：`npm run check:web`（web typecheck + `vite build --outDir /tmp/...`）作为本地门禁，pre-push 与 CI 共用。
- M-a：`bot.db` / `memory.db` 统一走 `src/util/db.ts` 的 `openDb()`（WAL + `busy_timeout=5000` + `foreign_keys`，D135）。
- C1-a：协作热路径 SQL 下推 + 索引（`listTasks` 等不再全表扫描后在 JS 里过滤，D137）。
- K-a：技能索引按 mtime 缓存，不再每次模型请求都扫一遍技能目录。
- R-a：工具默认超时 600s（D136）；G-1：写请求过 Origin + Content-Type 闸门（D132）。
- P-h / G-3 / G-10a（本 PR，D138）：`runUpgrade()` 内置在途检查 + `VACUUM INTO` 备份与校验 + 依赖按需安装 +
  探活失败自动回滚（含手动兜底）+ `upgrade-status.json` 进度 + 本文件的升级须知读取；`POST /api/system/upgrade`
  与 `pi-bot upgrade` 共用同一条路径。

## v0.2.0 — 2026-11-10

### 用户可见

- 协作模型换成三层：**传话**（`send_message`，不派人）／**工单会话**（`assign_task` 在对方 Bot 的工单会话里
  执行）／**私有分身**（`spawn_subagent`，只有父会话看得见）。工单的执行会话和 Bot 的 DM 分开，不再互相打断。
- 工具栏、卡片、回执的文案跟着三层模型改写：谁在替谁干活、任务跑到哪一步，看得更清楚。
- 关于页出现「检查更新」与服务端缓存的更新角标（10 分钟，失败 60 秒）。

### 升级须知

- **不兼容旧的在途工单**：升级后启动对账会把旧版本留下的、无法继续的工单 / 分身标记为失败（写明原因），不再
  让它们挂在 `running` 上占并发额度。升级前请让在途工作跑完（这条是后来 P-h「拒绝升级」闸门的由来）。
- `finish_task` 的候选范围变成「任务的 DM ∪ 它的工单会话」：Bot 在工单会话里也能宣布完成。
- 数据目录结构不变，无需手动迁移；`bot.db` 会补 `task_conversation_id`、`pending_change_id` 两列并把旧的自派
  任务搬进 `subagent_runs`。

### 内部

- D128 / D129 / D130 / D131：协作三层（传话 / 工单会话 / 私有分身）、`server.ts` 按路由域拆分、`finish_task`
  候选放宽、三层正交隔离。
- D126：`update-status` 进程内缓存 + 侧栏「可更新」角标。
- D127：`ThreadQuery` 只读一半抽出（`transcript` / `transcriptWindow` / `historyPage` / `topics`）。
