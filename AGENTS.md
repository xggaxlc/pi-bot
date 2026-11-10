# AGENTS.md

给在本仓库工作的智能体（PM / Dev / Tester）看的约定。**动手前先读这份**；改完代码顺手更新相关文档。

> **若仓库根存在 `AGENTS.local.md`，必须先读它。** 它记录本部署的具体环境（生产在哪、代码/数据目录、端口、服务名、升级方式、禁止连接的主机）；事实以它为准，红线以本文为准。模板见 `AGENTS.local.example.md`（复制为 `AGENTS.local.md` 后填写，该文件不入库）。

## 阅读约定

带 `【必读】` 的章节会被完整注入提示词，其余章节只注入标题。章节范围是该标题到下一个同级或更高级标题之前；`#` 标题下、第一个 `##` 之前的导语始终全文注入。新增或去掉红线标记时，必须同时改 `prompts/budget.json` 的预算。

---

## 1. 项目速览

- 后端：Node + TypeScript（ESM），Hono，运行时是 `@earendil-works/pi-durable`（conversation / entry / task 语义）
- 前端：`web/` 独立 package（Vite + React + Tailwind），构建产物输出到 `public/`（**不入库**）
- 数据目录：`PI_BOT_DATA`，默认 `~/.pi-bot`（`bot.db` / `runtime.db` / `memory.db` / `groups.yaml` / `bots/*/bot.yaml`）
- 端口：`PI_BOT_PORT`，默认 **3210**

## 2. 常用命令

```bash
npm run check                     # 门禁一条龙：typecheck + check:web + test
npm run typecheck                 # 只覆盖 src/，不覆盖 web/
npm run check:web                 # 前端 tsc --noEmit + vite build 到 /tmp/pi-bot-web-check + 生成并校验预压缩 .gz/.br（改 web/ 必跑）
npm test                          # 全量单测（自动带 PI_BOT_TEST=1 物理隔离防护）
npm run prompt:snapshot           # 提示词黄金快照 + 长度预算（改提示词/工具描述后 `-- --update` 重生成）
npm run build:web                 # 生产构建，写 public/（只在生产发布链路用；验证构建走 check:web）
npm run dev                       # watch 模式（会成为 live 实例，慎用）
node bin/pi-bot.mjs status        # 查看运行时 PID 锁状态与探活
node bin/pi-bot.mjs doctor        # 系统诊断（Node版本/sharp原生包/三库/端口占用）
node bin/pi-bot.mjs logs -f       # 追踪服务日志
```

**交付前 `npm run check` 必须全绿（至少 `typecheck` + `check:web`）。**

## 3. 【必读】红线（违反会直接让用户失联）

0. **生产实例只读，位置见 `AGENTS.local.md`**：不在生产代码目录改代码、跑 `build:web`、`npm install`、git commit。生产目录必须保持 `git status` 干净，否则 `pi-bot update` 的 `merge --ff-only` 会失败、发布通道被堵死。开发在 `AGENTS.local.md` 标明的开发工作区进行（见 `docs/ops/dev-workflow.md`）。生产进程不是 watch 模式；**Agent 不得自行升级或重启生产**，让改动生效的方式以 `AGENTS.local.md` 的「升级方式」为准。

1. **不要碰生产实例**（机器、端口、数据目录见 `AGENTS.local.md`）：不 kill、不重启、不改它的数据目录。
2. 需要起实例验证时：`PI_BOT_DATA=$(mktemp -d)` + `PI_BOT_PORT` 用 **3400 以上**空闲端口；结束时只 kill 自己记录的 PID，**不要 pkill**。测试严禁使用生产目录（`PI_BOT_TEST=1` 会触发刚性代码阻断直接 crash 退出）。
3. **不要读工作区外的文件**（尤其 `/tmp` 下的截图）：在开放模式下虽已彻底免审批放行，但在非开放模式下会触发 `fs.read.outside` 审批，超时即 expired。临时文件放仓库内 `scratch/`，或只输出数字不回读图片。
4. 不要 `git push --force`、不要 `git reset --hard`、不要 `git clean -fd`（会删掉别人的临时文件）。
5. **绝对禁止私自连接用户 `~/.ssh/config` 里的任何主机**：用户的 SSH 配置包含线上真实生产服务器，千万不要碰！自动化测试与研发一律采用本地 Mock、离线参数校验与 known_hosts 隔离测试，严禁向外部主机发起未授权的真实 SSH 连接。
6. **绝对禁止私自或主动更新/重启远程机器（如生产机等）上的代码与服务**：远端机器部署有用户正在执行关键业务与日常作业的真实 Bot。用户明确规定：远端机器（如生产机）的代码与服务更新由用户自己在远端手动点击更新，除非用户在会话中明确给出指令要求更新该机器，否则任何情况下智能体都绝对禁止擅自执行 `git pull`、`npm run build`、`systemctl restart` 等更新或重启操作。


## 4. 任务颗粒度

- **Dev**：一个任务只做一个可验证的点（单文件改动 + typecheck）。不要在一个任务里塞"调研 + 实现 + 构建 + 端到端验证"。
- **Tester**：禁止 mock 整个应用、禁止起整站 E2E。用「静态 HTML 复刻真实 class + headless 量值」或纯代码审查；实机验证只读访问 live 实例。
- 预算：`maxTurns` 默认 200、任务墙钟 180 分钟。撞 `turn_limit` 时**优先 `continue` 续跑**（计数重置），不要重派（会重读所有文件）。

## 5. 文档地图（改了什么就更新哪份）

总览见 `docs/README.md`（目录骨架、现行文档、本轮旧路径对照）。下表是现行入口；`docs/archive/` 只读，不要再往里写现状。

| 文档 | 内容 | 什么时候必须更新 |
|---|---|---|
| `docs/prd-bot-messaging.md` | **核心 PRD**：Bot 间消息与工作会话。§7 / §8 / §14.4 已被协作 v2 取代 | 消息呈现、entry 契约；协作生命周期改 `docs/bot-collaboration-v2.md` |
| `docs/bot-collaboration-v2.md` | **协作事实来源**（D131）：传话、工单会话、私有分身 | 改 `send_message`、`assign_task`、工单会话、`spawn_subagent` 时 |
| `docs/ops/dev-workflow.md` | 开发、worktree、门禁、发布的通用步骤。具体机器与目录见 `AGENTS.local.md` | 流程变化时 |
| `docs/archive/session-model-design.md` | 会话模型早期调研，**已归档只读**（部分结论已被 PRD 取代） | 不改归档；产品行为改 `docs/prd-bot-messaging.md`，协作改 `docs/bot-collaboration-v2.md` |
| `docs/archive/architecture_review.md`（同目录还有 roadmap、v0.1-review） | 旧架构稿，**已归档只读** | 不改归档；现行协作看 `docs/bot-collaboration-v2.md`，架构正文等待 D-d |
| `docs/memory-system.md` | 记忆系统现状（`docs/archive/memory_design.md` 与 `docs/archive/memory_implementation_notes.md` 已归档） | 记忆写入、提炼、召回、快照策略变更 |
| `docs/scheduled-tasks.md` | **定时任务**：调研对比、三态调度、独立 worker 与主对话通知、侧边栏 UI | 修改定时调度、通知投递、`schedule_task` 工具或侧边栏展示时 |
| `docs/archive/decisions-history.md` | **决策原文**（ADR-lite）。索引入口 `docs/decisions/INDEX.md`。编号不重排（C6-2） | 追加到原文末尾后运行 `node scripts/decisions-index.mjs`，不要手改索引 |
| `AGENTS.md`（本文件） | 协作约定 | 约定变化时 |

### 文档维护规则

1. **决策即时落盘**：在对话里定下的方案，当天追加到 `docs/archive/decisions-history.md` 末尾（编号不重排、不补空号），并运行 `node scripts/decisions-index.mjs`。不要只留在聊天记录里，也不要手改 `docs/decisions/INDEX.md`。
2. **被推翻的旧结论要标注**，不要静默删除：在该段前加 `> ⚠️ 已被 <新文档/日期> 取代：<一句话原因>`。
3. **事实来源**：协作（传话 / 工单 / 分身）以 `docs/bot-collaboration-v2.md` 和 D131 为准，它取代 PRD 的 §7 / §8 / §14.4。其余产品行为仍以 `docs/prd-bot-messaging.md` 为准。实现与对应文档不一致时，要么改代码，要么改文档。
4. 新增"约定/坑"时，优先加到本文件 §3/§7，而不是散落在注释里。

## 6. 技术约定

### 6.1 【必读】Entry kinds（`platform.toThreadEntry`）

| kind | role | 用途 |
|---|---|---|
| `app.chat` | `user` | 用户消息（含附件） |
| `app.note` | `note` | 系统通知 / 历史遗留的派活记录 |
| `app.bot-message` | `bot-message` | Bot 间消息，以及平台自己的通知：`{ from, to, text, direction: 'request'\|'reply', taskId?, notice?: 'worker-round'\|'subagent-done', roundStatus?: 'done'\|'unanswered'\|'cancelled' }`。`notice: 'subagent-done'` 是分身跑完回投父会话（D131）。`notice: 'worker-round'` 只出现在旧记录里，UI 仍按这个字段渲染，不要去匹配正文前缀（D123） |
| `app.task-card` | `task-card` | 工单卡片：`{ taskId, to, title, status, direction?: 'outbound'\|'inbound', phase?: 'delivered', summary? }`。`outbound` 是派单方留下的卡，`inbound` 是执行方 DM 上的状态卡，`phase: 'delivered'` 是交付摘要 |
| `app.scheduled-report` | `scheduled-report` | 定时任务执行结果通知：`{ scheduleId, runId, title, scheduleSummary, status, trigger, workerConversationId, text, error }` |
| `app.bot-file` | `bot-file` | Bot 主动投递的文件：`{ text?, attachments: [{ name, kind: 'image'\|'file', url, bytes }], at }`。**只显示**：`type:'write'` 且不带 `model`/`head`，不进模型上下文（D113） |
| `pi.reset` | `divider` | 上下文重置分隔线 |
| `pi.compaction` | `divider`（`kind:'app.compaction'`） | 压缩摘要：前端折叠成一行，点开在 `MessageDialog` 看 markdown |

- **线程的只读视图在 `src/runtime/thread-query.ts`（D127）**：`ThreadQuery` 负责聊天窗口与侧栏（当前话题、历史分页、话题列表），`Platform` 上只留一行委托。它不读 `taskConversationId`。`transcriptForTask` 留在 `Platform`（D131）：按 `executionConversationId` 读该会话的当前话题；id 是分身（`sa` 开头）时改读 `subagentConversationId`。不做 DM 区间扫描。`subscribe` / `liveState` 仍不属于 `ThreadQuery`。

**禁止**在前端用正则从文本推断"发给谁/是什么消息"——一律用结构化字段。

- **时间线按 `entry.taskId` 聚合成一张工作卡**（W-h0）：`web/src/lib/workCard.ts` 的 `buildWorkCardLayout` 把派单工具结果、`app.task-card`、`app.bot-message` 回执折成一张卡（`components/WorkCard.tsx`），卡画在组内**第一条** entry 的位置，状态取最新一条带状态的事件（有看板行时以它为准）。两条防误合并的硬规则：**`role: 'user'` 永远不折**（`message_task` 的「追加要求」也是 `role:user`+`taskId`，折进去等于吞了用户说的话）；**`app.note` 只能挂到已有的卡上**，不能自己建卡（DM 里跑一轮会留下 `byTaskId` = 运行时任务 id 的 entry，让它建卡会凭空多出一张空卡）。没有 `taskId` 的老数据继续走旧渲染器（C7-14）。状态词/色板的唯一来源是 `web/src/copy/status.ts` + `web/src/ui/StatusBadge.tsx`。

### 6.2 设置

- 所有全局设置定义在 `src/domain/settings.ts` 的 `SETTINGS` 注册表（schema 驱动：`group/label/type/default/overridable/min/max`）。
- 分层：`global(settings.yaml) → bot(bot.yaml overrides) → 运行时`。**不存在 team 层**（见 `docs/decisions/INDEX.md` 的 D22/D23）：设置分层只有 `global → bot → 运行时`；记忆作用域只有 `user` / `bot`。
- **压缩阈值是例外**：`global(compaction.triggerTokens，默认 400000) → 按模型(settings.yaml **顶层** `modelCompaction: { "<provider>/<modelId>": tokens }`) → 运行时 90% 窗口兜底`。**Bot 级不覆盖压缩**（模型可在会话内切换，per-bot 阈值会漂移，见 D14）。
- `modelCompaction` 与 `keys` 平级，**不要塞进 `keys` 子树**；读写走 `readModelCompaction()` / `writeModelCompaction()` / `triggerTokensForModel()`。
- **新增设置 = 加一条 spec**，不要在每个 UI 里手写字段。
- ⚠️ `src/domain/store.ts` 的 `BOT_FIELDS` 白名单必须包含 `overrides`，否则保存 Bot 会抹掉覆盖值。

### 6.3 【必读】其他

- `web/vite.config.ts` 的 `emptyOutDir: true`：`public/` 必须只放构建产物（`public/` 内不要提交任何被跟踪文件）。
- **前端构建产物必须带 `.gz` / `.br`，缺了构建就失败**（W-a）：`web/scripts/precompress.mjs <outDir>` 在 `vite build` 之后跑（`npm run build:web` 与 `npm run check:web` 都接了），对 `assets/*.js|css` 与 `index.html` 生成预压缩文件并校验齐全。`serveStatic({ precompressed: true })` 找不到 `.gz`/`.br` 时会**静默回退**到未压缩、不报错，所以校验只能放在构建里。脚本只认参数里的 outDir（不要硬编码 `../public`）；只校验不生成用 `--verify`。验证构建一律 `npm run check:web`（产物落 `/tmp`）。
- 安全区 padding：`.pt-safe` / `.pb-safe` 会覆盖同名方向 padding。与 `p-*` 共用时写成 `pt-[calc(1rem_+_env(safe-area-inset-top,0px))]`（`calc` 里 `+` 两侧必须有空格，Tailwind 用下划线转义）。
- 图片：客户端降采样到 2000px 内；**压完不比原图小就回退原图**；GIF 超限阻断不静默丢帧；服务端 sharp 兜底自动降采样至 2000px 盒内并剥离 EXIF 元数据。
- 历史兼容：`findTaskForEntry` 里的 `#<id>` 正则为历史 `[任务 #x]` 消息保留，不要删。
- **新机器的 SSH 主机密钥必须人工核对指纹**（R-b / D139）：`EnvironmentsPool.probe()` 的 `autoAccept` 默认 **false**，未知主机返回 409 `host_key_unknown` + sha256 指纹，只有用户点「我已核对，信任该主机」（`POST /api/environments/:id/accept`）才写 `ssh/known_hosts`。**不要为了“少一步操作”把默认值改回自动信任**；`environments.yaml` 里的 `hostKey` 只是审计/展示记录，**不是信任来源**（信任只看 `known_hosts`）。主机密钥**变化**永远不自动接受（409 `HostKeyChangedError`），换了机器就先 `forget` 再重新核对。
- **出站（Bot → 用户）投递文件走 `send_file`**（D113）：一次一个，只写当前会话，entry 是 `app.bot-file` 的**只显示** write。不要用 `storeAttachments` / `modelContent` 做出站（那是入站方向，图片会 base64 进上下文）；不要把原名当 storedName（`/api/bots/:id/uploads/:name` 无鉴权）；不要给非图片加预览。实现集中在 `src/outbound-files.ts`，新增类型先改那里的白名单与限额。
- **`bots/<id>/uploads/` 只由三个地方动**（D115/D116）：`send_file` / 入站上传往里**写**、`DELETE /api/threads/:cid/entries/:eid/attachments/:idx` 按用户意图**删一个**（且只在该文件无人引用时删磁盘文件）、`UploadsGc`（`src/uploads-gc.ts`，启动后 2 分钟首次、之后每 24 小时）按保留期与配额**清理**。其他代码不要 unlink 这个目录里的东西，也不要把它当缓存目录。
- **SQLite 只通过 `src/util/db.ts` 的 `openDb()` 打开**（M-a / D135）：它统一设 `journal_mode=WAL`、`busy_timeout=5000`（`BUSY_TIMEOUT_MS`）、`foreign_keys=ON`。只读调用传 `readOnly: true` 或 `file:...?mode=ro`，那种连接**不碰** `journal_mode`、不建目录。不要在业务代码里直接 `new DatabaseSync(...)`；`runtime.db` 例外（pi-durable 自己打开）。测试要缩短忙等就传 `openDb(file, { busyTimeoutMs: 300 })`。**备份 db 文件不能 `copyFileSync`**（WAL 下还要 `-wal`/`-shm`），用 `VACUUM INTO` 或 sqlite 的 backup。
- **技能索引走缓存**（K-a，`src/domain/skills-cache.ts`）：`indexFor` / `catalogFor` 按根目录记住扫描结果，插件、`GET /api/skills/:botId` 与 platform 共用同一个 domain 层实例（不挂在 `Platform` 上）。校验键 = 根目录 `mtimeMs:size` + 根目录下每个条目 `SKILL.md` 的 `mtimeMs:size`（只 `statSync`，不 `readFile`）。**改索引逻辑（扫描规则、frontmatter 解析、根目录解析）必须同步改 `rootSignature`**，否则磁盘改动不会失效；`skill_read` 读正文不走缓存。基准：`npx tsx scripts/bench-skills.ts`（/tmp 造 80 个技能，冷/热 p50/p99）。
- **历史 entry 不可改写**：删除附件靠追加 `app.bot-file-removed` tombstone，过期清理靠"文件已不在"，两者都在**读取时**过滤（`live-view.ts` 的 `attachmentsFor`）。不要为了"让界面消失"去改 `data.attachments` —— durable 日志只追加，修改等于破坏重放。
- **附件相关的渲染/判存走 `src/uploads-gc.ts` 的 `isStoredUploadPresent`（live-view 里由 `attachmentsFor` 统一调用）**：它按 Bot 缓存 uploads 目录（30s TTL，未命中才 `stat`）。删文件后必须 `invalidateUploadsIndex()`，否则界面会把已删的文件当成还在。
- **`bot.yaml` 的 `workspace` 存的是工作目录 id，不是路径**（D142）：读侧 `resolveBotWorkspace()`（`store.ts`）先按 id 查、查不到按 `realpath` 匹配已有工作目录的 `path`（软链/尾斜杠都算）、再查不到退回 Bot 自己的 home 并 `log.warn` 一次；写侧 `POST/PATCH /api/bots` 只接受已有工作目录（传路径会改写成 id，其它值 400「请选择已有工作目录」）。老数据里的路径值用 `npm run migrate:workspace-refs`（默认 dry-run，`-- --apply` 才写盘，写前备份 `bot.yaml` 到 `<data>/backup/`）改成 id —— 它**不**在启动时自动跑。

### 6.4 【必读】任务行（`BoardTask`）与私有分身（D131）

- 一行工单有两个会话字段，含义不同：
  - `conversationId: string | null` —— 执行方的 **DM**。UI 用它开主窗口（D1）。**永远不要**把它指向别处。
  - `taskConversationId?: string` —— 这个工单自己的执行会话。`assign_task` 在 `open` 里建好。
- **凡是要"拿执行会话"的地方一律走 `executionConversationId(task)`（`src/domain/types.ts`）。** 它做 `taskConversationId || conversationId || null`，空串也会回退。
- **`message_task` 打工单会话**（`task.taskConversationId`），不打执行方 DM。会话还没建好就拒绝，文案含「工单会话还没建好」，不要改去打 DM。`cancel_task` 先撤回该会话里排队的 `assign:`，再 `abortTask`。停的是这张工单，不是别人的私有分身。
- **私有分身不是看板行。** `spawn_subagent` 写入 `subagent_runs`，id 以 `sa` 开头。父会话可以是 DM 或工单会话，不能是分身会话，也不能是 `sched:` 定时执行会话。跑完以 `app.bot-message` + `notice: 'subagent-done'` 回投父会话。外部 Bot 没有入口。看板并发（`countRunning`）和分身并发（`countRunningSubagents`）分开计数，共用同一个数字上限。
- **DM 上的停止不杀掉工单会话和分身。** 两者的 harness 任务都是 `ownership: { kind: 'conversation', conversationId: 父会话, background: true }`。
- 空值仍容易出事：`conversationId` 是 `string | null`，`taskConversationId` 是 `?: string`（SQL 的 `NULL` 读成 `undefined`）。`strictNullChecks` 关着，`row.taskConversationId === null` 编译器不报错，但永远为假。判断「有没有工单会话」写 `if (!x)` 或 `=== undefined`。
- **定时任务的 `workerConversationId` 还在**（`ScheduledTaskRun` 与 `app.scheduled-report`）。不要把它当成工单字段，也不要在 `BoardTask` 上加回来。
- **前端任务弹窗读工单会话**（D111 的展示口径，字段按 D131）：优先 `taskConversationId`；为空时读 `conversationId`。不读 `task.spec`。分身 id（`sa` 开头）不显示追加输入，取消走 `POST /api/subagents/:id/cancel`。
- 协作深度（D36）走 `WorkService.dispatchDepth`：已登记且未终态的 driver，否则最新一条 `executionConversationId` 等于当前会话的 queued/running 工单，否则 1。不要再加 `driverTask()`。

### 6.5 【必读】路由层（`src/routes/*.ts`，D129）

- **一个域一个文件**，每个导出 `export function registerX(app: Hono, platform: Platform): void`（没有 `await` 就返回 `void`），`server.ts` 原位只留一行 `registerX(app, platform)` + 段 banner。
- **模块里只注册路由，不写业务逻辑**：不补参数校验、不重排 `if`、不改 `await` 顺序，**路径 / 方法 / 状态码 / query 名 / 请求响应形状 / 错误文案一律不改**。加一条路由 = 在对应域模块里加，不要新建“大杂烩”文件。
- **共享 HTTP 工具放 `src/routes/http.ts`**（现为 `parseJsonBody`、`templateFailure`）。**路由模块不许 import `server.ts`**（会成环）；需要 `platform` 就从 `registerX` 的参数拿。
- **写请求闸门**（D132）：`src/routes/write-guard.ts` 在 `server.ts` 里于所有路由之前 `app.use`。写请求（POST/PUT/PATCH/DELETE）跨站 Origin → 403，带体但不是 `application/json` → 415。新增接受 multipart / 二进制体的接口，必须在 `MULTIPART_ROUTES` 登记；前端写请求一律走 `api()`（自带 JSON 头）。测试里的写请求带体时要带 `content-type: application/json`。额外允许的来源用环境变量 `PI_BOT_ALLOWED_ORIGINS`（逗号分隔的完整 origin，默认空）。
- `server.ts` 留着：`onError`、bootstrap、system（version / update-status / upgrade / models）、`GET /api/events`（SSE）、`app.route('/', createHealthRouter())`、两条 `app.use`、`serve()`、`shutdown`，以及**末尾的 `export { app, platform }`**（40+ 个测试从 `../src/server.js` 拿它）；`parseJsonBody` 由 server.ts 再导出，外部 import 路径不变。
- 拆分史：Step 1 线程与消息（`threads.ts`）→ Step 2 Bot / 分组 / 模板 / 技能 / 环境 / 工作目录 → Step 3 settings / providers / mcp / tasks / schedules / approvals / audit / memory / plugins。搬家证明方法见 D129（方法+路径清单 diff 必须为空，`npm test` 678 基线不变）。

## 7. 已知坑

| 坑 | 现象 | 处理 |
|---|---|---|
| 在开发机上把实例指到生产 | 改动/脏数据直抵用户，或 `npm run dev`（tsx watch）反复重载打断对话 | 开发实例必须显式指定与生产不同的 `PI_BOT_PORT` 和独立 `PI_BOT_DATA`（分配见 `AGENTS.local.md`），前端 dev 必须 `VITE_API_TARGET` 指到自己的端口 |
| 移动端 `/tmp` 图片审批 | 12 次 expired 死循环 | 见 §3.3 |
| 撞 `turn_limit` | 任务"未产出结果"但代码已改完 | 用 continue 续跑，别重派 |
| 前端 typecheck 盲区 | 根 `typecheck` 不覆盖 `web/` | 改前端跑 `npm run check:web`（本地 pre-push 也会跑） |
| **前端测试硬编码 `../web/src/...`** | `web/src` 目录一重排（W-f）就整批 ENOENT；`fs.readFileSync(path.join(cwd,'web/src',…))` 还依赖 cwd | 前端模块的 import / 源码读取 / 渲染一律走 `test/helpers/web.ts`：`importWeb()`、`readWebSource()`、`renderUi()`（`react-dom/server`，零新依赖、不需要 jsdom）。新测试不要再写 `../web/src`；样例见 `test/web-render.test.ts`（W-c0） |
| **猜底座 API** | 写了 `harness.submissionByRequest`（不存在）→ 编译失败 → live 崩溃、用户失联 | 涉及 pi-durable 的 API，**先读 `node_modules/@earendil-works/pi-durable/dist/**/*.d.ts` 确认签名**，再写代码 |
| 在生产目录里跑构建或起服务 | `build:web` 的 `emptyOutDir` 清空 `public/` → 用户刷新白屏；脏工作区堵死 ff-only 发布 | 验证构建用 `npm run check:web`（产物在 `/tmp/pi-bot-web-check`，不写 `public/`）。不要用 `npm run build:web` 当检查。生产目录只读，服务只由 `AGENTS.local.md` 写明的进程托管拉起 |
| 构建产物残留 | `public/assets` 堆积旧 hash | `emptyOutDir: true` 已处理 |
| **长命令被默认超时杀掉**（D136） | `bash` / `remote_bash` 未传 `timeout` 时用 `tools.bashTimeoutSec`（默认 600s）→ 长编译 / `npm ci` / 数据处理会批量报「超时 600s，已终止进程组」 | 长任务在调用里显式传 `timeout`（秒）；某个 Bot 长期需要更长的值就在它自己的设置里覆盖，别改全局。 |
| **`probe` 报 409 `host_key_unknown`**（R-b / D139） | 新加机器点「测试连接」不再自动信任，“在线”圆点保持灰色 | 这是有意的人为卡点：设置 → 远程机器 → 卡片里的指纹确认块，到服务器上 `ssh-keygen -lf <hostkey>.pub` 核对一致后点「我已核对，信任该主机」。**不要**改成自动信任。`host_key_changed` 说明远端密钥真的变了，先 `forget` 再重新核对 |
| **老会话缺 `app.thread` 文档** | 早于 `conversationCreated` 钩子的会话没有该 doc → `liveFrom()` 取不到 `botId` → `contextWindow` 为 `undefined` → 前端上下文圆环整块不渲染 | 已有两层防护：`ThreadService.botIdOf()` 同步兜底（缓存由 `threads()` 填）+ 启动时 `backfillThreadDocs()` 幂等补写。**以后再加会话级文档，必须同时给同步兜底与启动补写**，否则老会话会静默缺字段 |
| **team 概念已移除** | 代码里没有 `TeamConfig` / `bot.team` / `teamId`；老数据在启动时一次性清理（`groups.yaml` 的 `teams` 段、`bot.yaml` 的 `team` 键、`plugins.json` 的 `team-comm` 键 → 备份后删除/改名；`tasks`/`approvals` 的 `team_id` 列 DROP；`app.thread` 老文档的 `teamId` 忽略不读） | 新代码**不得再引入 team**；别为老字段写 fallback（见 §9、D22–D24） |
| **Radix `asChild` 里包了普通 FC** | 菜单点不开、键盘不可用、`aria-expanded` / `ref` 全丢（`Hint` 不会透传） | 子元素必须是真实 DOM 或 `forwardRef` 组件；`Hint` 只能放**外层**（见 D35） |
| **出站搜索不带浏览器 UA** | DDG 直接回 202 空页，搜索看起来「没结果」 | 一律带浏览器 UA；`202` 优先按拦截处理，别当成「没有结果」 |
| **消息没有 `data.at` 时用读取时刻补 `ts`** | 时间线乱序、翻页抖动、同一会话两次读取顺序不同 | 缺 `at` → `ts = 0`；排序与游标一律用 `seq`，**不许**用 `Date.now()` 回填 |
| **`npm install` 刷脏 lockfile** | npm 11 把两个 `package-lock.json` 顶层的 `"version"` 从 `1.0.0` 刷成 `package.json` 的版本号 → 工作区变脏 → 生产目录 `pi-bot update` 的 `merge --ff-only` 直接失败 | 装依赖一律 `npm ci`（实测不改 lock）；只有增删依赖才用 `npm install <pkg>` 并提交 lock；bump 版本时顺手对齐两个 lock 的 `"version"` |
| **共用工作区里跑依赖安装** | `npm ci` 会删/重建整个 `node_modules`，同一台机上正在跑的 `npm test` 立刻 `Cannot find module` 批量全红（实际踩过：开发机上 444 tests 跑到一半被打断） | 装依赖前先确认没人在这台机的工作区跑测试；能开 worktree 就在自己 worktree 里装。被干扰的中断不计 FAIL，但必须避开窗口重跑确认 |
| **在生产目录里开发** | 生产目录出现未提交改动 → `pi-bot update` 的 ff-only merge 失败、发布通道被堵 | 开发只在 `AGENTS.local.md` 标明的开发工作区做；生产目录只读，`git status` 必须干净 |
| **一个工单多个 worker（已废除，D112）** | 旧模型里并行两次 `continue_in_background` 会丢回执，启动方一直「进行中」 | 已被 2026-11-10 D131 废除。不要恢复 `claimWorkerRound`、`awaiting`、`worker-done`、`finish_task`。一个工单只有 `taskConversationId`；私有并行用 `spawn_subagent` |
| **把 uploads 的文件名当成可信输入** | `/api/bots/:id/uploads/:name` **无鉴权**：把用户/模型提供的原文件名当 storedName，等于「知道 botId 就能猜 URL 下载工作区里的文件」 | 写向 uploads 的文件名一律随机（`src/outbound-files.ts` 的 `randomStoredName`）；非图片响应 `Content-Disposition: attachment` + `nosniff` |
| **出站走 `storeAttachments`** | 图片被 base64 塞进模型上下文，一轮下来上下文爆掉，且 `uniqueName` 沿用原名 | 出站只用 `send_file`（`app.bot-file` 的只显示 write）；`modelContent` 仅用于入站 |
| **删附件时直接改写 entry 的 `data.attachments`** | durable 的 `EntryRecord` 不可变、`submit()` 只追加，没有编辑 API；硬改 sqlite 会破坏重放，「历史可审计」这条底线没了 | 删除 = 追加 `app.bot-file-removed` tombstone；渲染侧过滤（D115）。GC 同理：只 unlink 文件，不改历史（D116） |
| **删引用就顺手 unlink** | 同一个 storedName 可能被多条 entry（转发）或排队中的 InboxDoc 条目引用，删了另一条消息的图就坏了 | 删前扫一遍会话 + inbox 数引用（`scanAttachmentReferences`），只有 0 引用才 unlink；命中扫描上限按「有人引用」处理 |
| **把 uploads 的大小当成无上限** | `send_file` + 入站上传只增不删：30 天记录 + 几张截图就能吃掉几 GB，用户不知道该清哪里 | 保留期 / 配额在全局设置（`uploads.retentionDays` / `uploads.quotaMb`，`group: 'data'`）；`UploadsGc` 每日跑一次；新增写 uploads 的路径不需要自己清理，但**不要**假设文件会永久存在（渲染必须过存在性检查） |


## 8. 工作流与提交节奏（v0.1.0 起全面升级为 PR 驱动）

从 `v0.1.0` 创世版本起，团队研发工作流全面升级为 **GitHub PR 驱动的工程协作规范**（保持 Private 私有仓库）：

1. **分支开发**：
   - 所有新需求、功能演进或 Bug 修复，一律在独立特性分支 `feat/<name>` 或 `fix/<name>` 上开发；
   - **默认一个任务一个 worktree**：`git worktree add <worktree-root>/<slug> -b feat/<name> origin/master`（`<worktree-root>` 与共用工作区见 `AGENTS.local.md`），各自 `npm ci`、独立数据目录、独立端口（分配见 `AGENTS.local.md`，步骤见 `docs/ops/dev-workflow.md` §3.2）。严禁在 `master` 上直接改；也不要在共用开发工作区里切来切去——那是常驻 dev 实例的地方，只用来跑当前主线或做快速验证。
2. **提 PR 与 Review 验收**：
   - Dev 完成改动后，在本地跑 `npm run check`（`typecheck` + `check:web` + `test`）全绿，提交 commit 并 push 到 GitHub；
   - 创建 Pull Request（PR）；
   - 由 Tester 针对 PR 的提交冻结快照进行独立代码审查与全量自动化测试（`npm test`）；
3. **合并入主线（谁写谁不自己合并）**：
   - 验收通过后，由 PM 或代码负责人执行合并入 `master`（Squash / Rebase / Fast-Forward）；
   - 合并后的生产升级由运维者按 `AGENTS.local.md` 执行（通常是网页「关于」或 `pi-bot update`：ff-only 拉 master → typecheck → `build:web` → 重启 → `/health` 探活）。**Agent 不得在生产机上执行升级或重启。** `scripts/release.sh` 是 macOS/launchd 时代的遗留脚本，未在 `AGENTS.local.md` 写明适用时不要跑。
4. **阶段发版（GitHub Release）**：
   - 日常 bug 修复与体验优化记录在 commit 中，不频繁打 tag；
   - 当完成一个完整模块或阶段性里程碑时，在 GitHub 私有仓库打 Tag（如 `v0.1.1`、`v0.2.0`）并发布正式 Release Notes。


## 9. 【必读】开发原则：不留兼容层

开发阶段（用户明确）：**旧字段直接删、旧数据一次性迁移（迁移前备份），不要为「旧 bundle / 旧数据还能跑」写 fallback。** 提交前 grep 确认没有遗留的兼容分支（见 `docs/decisions/INDEX.md` 的 D24）。

边界澄清：本节约束的是**代码**——不为旧数据写兼容分支。它**不**要求主动删除用户数据。功能下线后残留的旧数据（例如 `settings.yaml` 里已废弃的 key）按需求方口径处理：本次 `bot.primary` 的口径是「静默忽略、不迁移、不删除、不写回、不告警」，且不得因保存其他设置而被动抹掉。是否清理老数据由需求方决定，不由开发自行加清理逻辑。
