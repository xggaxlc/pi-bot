# AGENTS.md

给在本仓库工作的智能体（PM / Dev / Tester）看的约定。**动手前先读这份**；改完代码顺手更新相关文档。

---

## 1. 项目速览

- 后端：Node + TypeScript（ESM），Hono，运行时是 `@earendil-works/pi-durable`（conversation / entry / task 语义）
- 前端：`web/` 独立 package（Vite + React + Tailwind），构建产物输出到 `public/`（**不入库**）
- 数据目录：`PI_BOT_DATA`，默认 `~/.pi-bot`（`bot.db` / `runtime.db` / `memory.db` / `groups.yaml` / `bots/*/bot.yaml`）
- 端口：`PI_BOT_PORT`，默认 **3210**

## 2. 常用命令

```bash
npm run typecheck                 # 只覆盖 src/，不覆盖 web/
npm test                          # 全量单测（自动带 PI_BOT_TEST=1 物理隔离防护）
cd web && npx tsc --noEmit        # 前端必须单独跑
npm run build:web                 # 构建前端到 public/（运行中的服务刷新页面即生效，无需重启）
npm run dev                       # watch 模式（会成为 live 实例，慎用）
node bin/pi-bot.mjs status        # 查看运行时 PID 锁状态与探活
node bin/pi-bot.mjs doctor        # 系统诊断（Node版本/sharp原生包/三库/端口占用）
node bin/pi-bot.mjs logs -f       # 追踪服务日志
```

**交付前必须两条 typecheck 都过。**

## 3. 红线（违反会直接让用户失联）

0. **生产目录只读**：生产实例跑在本机 Linux 的 `~/pi-bot`，由 systemd 用户级 `pi-bot.service` 托管（`node --import tsx src/server.ts`，**无 watch**），端口 3210，数据 `PI_BOT_DATA=$HOME/.pi-bot`。**不要在生产目录改代码、跑 `build:web`、`npm install`、git commit** —— 它必须保持 `git status` 干净，否则 `pi-bot update` 的 `merge --ff-only` 会失败、发布通道被堵死。开发一律在开发机的 `/home/ubuntu/pi-bot-dev`（见 `docs/dev-workflow.md`）。
   让改动生效的方式：提交 + push → 在 live 目录 `git pull` → `npm run build:web` → 重启 live。

1. **不要碰正在运行的 `localhost:3210` 实例**：不 kill、不重启、不改它的数据目录。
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

| 文档 | 内容 | 什么时候必须更新 |
|---|---|---|
| `docs/prd-bot-messaging.md` | **核心 PRD**：Bot 间消息、工作会话模型、子 agent 演进 | 任何影响"消息如何在两个 Bot 窗口呈现"的改动 |
| `docs/session-model-design.md` | 会话模型早期调研（部分结论已被 PRD 取代） | 补充调研结论时；与 PRD 冲突以 PRD 为准 |
| `docs/architecture_review.md` | 总体架构与重构方向 | 引入新的运行时概念 / 分层变更 |
| `docs/memory-system.md`、`docs/memory_design.md`、`docs/memory_implementation_notes.md` | 记忆系统（现状实现详解以 `memory-system.md` 为准） | 记忆写入、提炼、召回、快照策略变更 |
| `docs/scheduled-tasks.md` | **定时任务**：调研对比、三态调度、独立 worker 与主对话通知、侧边栏 UI | 修改定时调度、通知投递、`schedule_task` 工具或侧边栏展示时 |
| `docs/DECISIONS.md` | **决策日志**（ADR-lite） | **每次做出会影响后续实现的决策，追加一条**（含日期、决定、理由、被推翻的旧结论） |
| `AGENTS.md`（本文件） | 协作约定 | 约定变化时 |

### 文档维护规则

1. **决策即时落盘**：在对话里定下的方案，当天写进 `docs/DECISIONS.md`，不要只留在聊天记录里。
2. **被推翻的旧结论要标注**，不要静默删除：在该段前加 `> ⚠️ 已被 <新文档/日期> 取代：<一句话原因>`。
3. **PRD 是唯一事实来源**：实现与 PRD 不一致时，要么改代码，要么改 PRD，不允许两边各说一套。
4. 新增"约定/坑"时，优先加到本文件 §3/§7，而不是散落在注释里。

## 6. 技术约定

### 6.1 Entry kinds（`platform.toThreadEntry`）

| kind | role | 用途 |
|---|---|---|
| `app.chat` | `user` | 用户消息（含附件） |
| `app.note` | `note` | 系统通知 / 历史遗留的派活记录 |
| `app.bot-message` | `bot-message` | Bot 间消息，以及平台自己的回合通知：`{ from, to, text, direction: 'request'\|'reply', taskId?, notice?: 'worker-round', roundStatus?: 'done'\|'unanswered'\|'cancelled' }`。`notice: 'worker-round'` 是「后台一轮结束」回执（`from = to` = 执行方自己），UI 只按这个字段判别文案，绝不去匹配正文前缀（D123） |
| `app.task-card` | `task-card` | 任务派发卡片：`{ taskId, to, title, status }` |
| `app.scheduled-report` | `scheduled-report` | 定时任务执行结果通知：`{ scheduleId, runId, title, scheduleSummary, status, trigger, workerConversationId, text, error }` |
| `app.bot-file` | `bot-file` | Bot 主动投递的文件：`{ text?, attachments: [{ name, kind: 'image'\|'file', url, bytes }], at }`。**只显示**：`type:'write'` 且不带 `model`/`head`，不进模型上下文（D113） |
| `pi.reset` | `divider` | 上下文重置分隔线 |
| `pi.compaction` | `divider`（`kind:'app.compaction'`） | 压缩摘要：前端折叠成一行，点开在 `MessageDialog` 看 markdown |

- **线程的只读视图（读模型）在 `src/runtime/thread-query.ts`（D127）**：`ThreadQuery` 负责聊天窗口与侧栏的读路径（当前话题窗口、历史分页、话题列表），`Platform` 上只留一行委托。这个模块**只读、无副作用、不读 `workerConversationId`**。`transcriptForTask`（数据源是 `executionConversationId`，P1 会换掉"读哪里"）、`subscribe` / `liveState`（持有 watch 与订阅表）**不属于**它——要改"任务详情读哪里"，还不在这里。

**禁止**在前端用正则从文本推断"发给谁/是什么消息"——一律用结构化字段。

### 6.2 设置

- 所有全局设置定义在 `src/domain/settings.ts` 的 `SETTINGS` 注册表（schema 驱动：`group/label/type/default/overridable/min/max`）。
- 分层：`global(settings.yaml) → bot(bot.yaml overrides) → 运行时`。**不存在 team 层**（见 DECISIONS D22/D23）：设置分层只有 `global → bot → 运行时`；记忆作用域只有 `user` / `bot`。
- **压缩阈值是例外**：`global(compaction.triggerTokens，默认 400000) → 按模型(settings.yaml **顶层** `modelCompaction: { "<provider>/<modelId>": tokens }`) → 运行时 90% 窗口兜底`。**Bot 级不覆盖压缩**（模型可在会话内切换，per-bot 阈值会漂移，见 D14）。
- `modelCompaction` 与 `keys` 平级，**不要塞进 `keys` 子树**；读写走 `readModelCompaction()` / `writeModelCompaction()` / `triggerTokensForModel()`。
- **新增设置 = 加一条 spec**，不要在每个 UI 里手写字段。
- ⚠️ `src/domain/store.ts` 的 `BOT_FIELDS` 白名单必须包含 `overrides`，否则保存 Bot 会抹掉覆盖值。

### 6.3 其他

- `web/vite.config.ts` 的 `emptyOutDir: true`：`public/` 必须只放构建产物（`public/` 内不要提交任何被跟踪文件）。
- 安全区 padding：`.pt-safe` / `.pb-safe` 会覆盖同名方向 padding。与 `p-*` 共用时写成 `pt-[calc(1rem_+_env(safe-area-inset-top,0px))]`（`calc` 里 `+` 两侧必须有空格，Tailwind 用下划线转义）。
- 图片：客户端降采样到 2000px 内；**压完不比原图小就回退原图**；GIF 超限阻断不静默丢帧；服务端 sharp 兜底自动降采样至 2000px 盒内并剥离 EXIF 元数据。
- 历史兼容：`findTaskForEntry` 里的 `#<id>` 正则为历史 `[任务 #x]` 消息保留，不要删。
- **出站（Bot → 用户）投递文件走 `send_file`**（D113）：一次一个，只写当前会话，entry 是 `app.bot-file` 的**只显示** write。不要用 `storeAttachments` / `modelContent` 做出站（那是入站方向，图片会 base64 进上下文）；不要把原名当 storedName（`/api/bots/:id/uploads/:name` 无鉴权）；不要给非图片加预览。实现集中在 `src/outbound-files.ts`，新增类型先改那里的白名单与限额。
- **`bots/<id>/uploads/` 只由三个地方动**（D115/D116）：`send_file` / 入站上传往里**写**、`DELETE /api/threads/:cid/entries/:eid/attachments/:idx` 按用户意图**删一个**（且只在该文件无人引用时删磁盘文件）、`UploadsGc`（`src/uploads-gc.ts`，启动后 2 分钟首次、之后每 24 小时）按保留期与配额**清理**。其他代码不要 unlink 这个目录里的东西，也不要把它当缓存目录。
- **历史 entry 不可改写**：删除附件靠追加 `app.bot-file-removed` tombstone，过期清理靠"文件已不在"，两者都在**读取时**过滤（`live-view.ts` 的 `attachmentsFor`）。不要为了"让界面消失"去改 `data.attachments` —— durable 日志只追加，修改等于破坏重放。
- **附件相关的渲染/判存走 `src/uploads-gc.ts` 的 `isStoredUploadPresent`（live-view 里由 `attachmentsFor` 统一调用）**：它按 Bot 缓存 uploads 目录（30s TTL，未命中才 `stat`）。删文件后必须 `invalidateUploadsIndex()`，否则界面会把已删的文件当成还在。

### 6.4 任务行（`BoardTask`）：要"执行会话"就走 `executionConversationId()`

- 一行任务有两个会话字段，含义不同（D53）：
  - `conversationId: string | null` —— 执行方的 **DM**。UI 用它开主窗口（D1）。**永远不要**把它指向别处。
  - `workerConversationId?: string` —— 这个任务自己的 worker 线程（P1）。
- **凡是要"拿执行会话"的地方一律走 `executionConversationId(task)`（`src/domain/types.ts`），不许直读 `conversationId`。** 它做 `workerConversationId || conversationId || null`，空串也会回退。
- **例外，而且是红线（D58）：跨 Bot 的消息永远打执行方的 DM。** `messageTask` 用的是 `task.conversationId`，**不是** `executionConversationId()` —— 谁的 worker 只能由谁控制，别的 Bot 连入口都没有。往 worker 投消息只有执行方自己的 `message_worker`（它按"任务的 `conversationId` 就是当前会话"匹配，别的 Bot 从自己的 DM 调永远匹配不上）。执行方对**自己** worker 的三个动作（`continue_in_background` 开 / `cancel_worker` 停 / `message_worker` 补话）都用同一条判据；`cancel_worker` 只停那一轮、行状态不动（D59/D60）。`cancel_task` 是唯一的跨 Bot 例外：它停的是**任务**（worker 随子树一起停），不是"指挥别人的 subagent"。新增任何跨 Bot 的写路径，先问一句"这是在指挥别人的 subagent 吗"。
- **一个任务可以有多个 worker（D114）**：同一轮两次 `continue_in_background` 会开出两个并行 worker，行上的 `workerConversationId` 只指向**后建的那个**。所以"这个任务有几个 worker"只能靠 owner 边枚举（`WorkService.workerSessions()` → `scanConversations({ ownerTaskId })`，按 id 升序 = 创建顺序 = 1 起序号），不要用行指针去回答。`message_worker` / `cancel_worker` 的 `worker` 参数（会话 id 或序号，**id 优先**）只在上面那条权限判据**内部**选目标；不指定且候选 >1 时**拒绝并列出候选**，绝不猜——猜错是静默的，以为纠了偏实际改了另一个 worker。
- 两种表示并存是这条约定存在的原因，也最容易出事：
  - 同一张表里 `conversationId` 是 `string | null`，新字段是 `?: string`（SQL 的 `NULL` 读成 `undefined`，不是 `null`）；
  - `tsconfig` 的 `strictNullChecks` 是关的，`row.workerConversationId === null` **编译器不会报错**，但永远为假 —— 判断"有没有 worker"只能写 `if (!x)` 或 `=== undefined`。
- 还剩下的直读点（P1 第 3 步要一起改）：`work.ts` 的 `dispatchDepth` 兜底、`platform.ts` 的 `queuedHandoffs`（用户打断时按 id 匹配行）、`whoIs` 的第三兜底（按 `conversationId` 反查 Bot）。
- **前端读路径的例外（D111）：任务执行弹窗是 worker 视角，不用 `executionConversationId()`。** 它优先读 `workerConversationId`；为空时读 `conversationId`（执行方自己的 dm，`assignment.ts` 用 `ensureDmThread(boardTask.toBotId)` 开的），因为弹窗每次读取都带 `?taskId=`、服务端 `transcriptForTask` 只返回该任务区间（起点就是执行方收到的派发指令）。两者都为空才是「未启动」空态。不读 `task.spec`；写路径与后端判定仍然走 `executionConversationId()`。

### 6.5 路由层（`src/routes/*.ts`，D129）

- **一个域一个文件**，每个导出 `export function registerX(app: Hono, platform: Platform): void`（没有 `await` 就返回 `void`），`server.ts` 原位只留一行 `registerX(app, platform)` + 段 banner。
- **模块里只注册路由，不写业务逻辑**：不补参数校验、不重排 `if`、不改 `await` 顺序，**路径 / 方法 / 状态码 / query 名 / 请求响应形状 / 错误文案一律不改**。加一条路由 = 在对应域模块里加，不要新建“大杂烩”文件。
- **共享 HTTP 工具放 `src/routes/http.ts`**（现为 `parseJsonBody`、`templateFailure`）。**路由模块不许 import `server.ts`**（会成环）；需要 `platform` 就从 `registerX` 的参数拿。
- `server.ts` 留着：`onError`、bootstrap、system（version / update-status / upgrade / models）、`GET /api/events`（SSE）、`app.route('/', createHealthRouter())`、两条 `app.use`、`serve()`、`shutdown`，以及**末尾的 `export { app, platform }`**（40+ 个测试从 `../src/server.js` 拿它）；`parseJsonBody` 由 server.ts 再导出，外部 import 路径不变。
- 拆分史：Step 1 线程与消息（`threads.ts`）→ Step 2 Bot / 分组 / 模板 / 技能 / 环境 / 工作目录 → Step 3 settings / providers / mcp / tasks / schedules / approvals / audit / memory / plugins。搬家证明方法见 D129（方法+路径清单 diff 必须为空，`npm test` 678 基线不变）。

## 7. 已知坑

| 坑 | 现象 | 处理 |
|---|---|---|
| 在开发机上把实例指到生产 | 改动/脏数据直抵用户，或 `npm run dev`（tsx watch）反复重载打断对话 | 开发实例必须显式指定 `PI_BOT_PORT`（3211/3212）与独立 `PI_BOT_DATA`，前端 dev 必须 `VITE_API_TARGET` 指到自己的端口 |
| 移动端 `/tmp` 图片审批 | 12 次 expired 死循环 | 见 §3.3 |
| 撞 `turn_limit` | 任务"未产出结果"但代码已改完 | 用 continue 续跑，别重派 |
| 前端 typecheck 盲区 | 根 `typecheck` 不覆盖 `web/` | 两条都跑 |
| **猜底座 API** | 写了 `harness.submissionByRequest`（不存在）→ 编译失败 → live 崩溃、用户失联 | 涉及 pi-durable 的 API，**先读 `node_modules/@earendil-works/pi-durable/dist/**/*.d.ts` 确认签名**，再写代码 |
| 在生产目录里跑构建或起服务 | `build:web` 的 `emptyOutDir` 清空 `public/` → 用户刷新白屏；脏工作区堵死 ff-only 发布 | 构建验证一律 `--outDir /tmp/...`；生产目录只读，服务只由 systemd 托管 |
| 构建产物残留 | `public/assets` 堆积旧 hash | `emptyOutDir: true` 已处理 |
| **老会话缺 `app.thread` 文档** | 早于 `conversationCreated` 钩子的会话没有该 doc → `liveFrom()` 取不到 `botId` → `contextWindow` 为 `undefined` → 前端上下文圆环整块不渲染 | 已有两层防护：`ThreadService.botIdOf()` 同步兜底（缓存由 `threads()` 填）+ 启动时 `backfillThreadDocs()` 幂等补写。**以后再加会话级文档，必须同时给同步兜底与启动补写**，否则老会话会静默缺字段 |
| **team 概念已移除** | 代码里没有 `TeamConfig` / `bot.team` / `teamId`；老数据在启动时一次性清理（`groups.yaml` 的 `teams` 段、`bot.yaml` 的 `team` 键、`plugins.json` 的 `team-comm` 键 → 备份后删除/改名；`tasks`/`approvals` 的 `team_id` 列 DROP；`app.thread` 老文档的 `teamId` 忽略不读） | 新代码**不得再引入 team**；别为老字段写 fallback（见 §9、D22–D24） |
| **Radix `asChild` 里包了普通 FC** | 菜单点不开、键盘不可用、`aria-expanded` / `ref` 全丢（`Hint` 不会透传） | 子元素必须是真实 DOM 或 `forwardRef` 组件；`Hint` 只能放**外层**（见 D35） |
| **出站搜索不带浏览器 UA** | DDG 直接回 202 空页，搜索看起来「没结果」 | 一律带浏览器 UA；`202` 优先按拦截处理，别当成「没有结果」 |
| **消息没有 `data.at` 时用读取时刻补 `ts`** | 时间线乱序、翻页抖动、同一会话两次读取顺序不同 | 缺 `at` → `ts = 0`；排序与游标一律用 `seq`，**不许**用 `Date.now()` 回填 |
| **`npm install` 刷脏 lockfile** | npm 11 把两个 `package-lock.json` 顶层的 `"version"` 从 `1.0.0` 刷成 `package.json` 的版本号 → 工作区变脏 → 生产目录 `pi-bot update` 的 `merge --ff-only` 直接失败 | 装依赖一律 `npm ci`（实测不改 lock）；只有增删依赖才用 `npm install <pkg>` 并提交 lock；bump 版本时顺手对齐两个 lock 的 `"version"` |
| **共用工作区里跑依赖安装** | `npm ci` 会删/重建整个 `node_modules`，同一台机上正在跑的 `npm test` 立刻 `Cannot find module` 批量全红（实际踩过：开发机上 444 tests 跑到一半被打断） | 装依赖前先确认没人在这台机的工作区跑测试；能开 worktree 就在自己 worktree 里装。被干扰的中断不计 FAIL，但必须避开窗口重跑确认 |
| **在生产目录里开发** | 生产目录出现未提交改动 → `pi-bot update` 的 ff-only merge 失败、发布通道被堵 | 开发只在开发机的 `/home/ubuntu/pi-bot-dev` 做；生产目录 `~/pi-bot` 只读，`git status` 必须干净 |
| **后台轮次号「先读后写」** | 同一助手消息里并行两次 `continue_in_background` → 两次都算第 1 轮 → 两个 worker 会话、`worker_conversation_id` 只记后一个 → 先建的那个终态后永远没有 `workerdone:` 事件，启动方会话一直「进行中」（生产实证：`tmw8nxrrl5vb` 的 10367/10384，D112） | 轮次号必须走 `db.claimWorkerRound()`（`UPDATE … RETURNING` 原子领取），**不要**写 `workerRounds() + 1`；`awaiting` 靠 `unannouncedWorkerRounds()` 按 `workerdone:` 幂等键审计+补发，不只看 `worker_round_submission` 一格；`postWorkerDone` 返回 false 时**不**记账（否则这次丢失永久化） |
| **把 uploads 的文件名当成可信输入** | `/api/bots/:id/uploads/:name` **无鉴权**：把用户/模型提供的原文件名当 storedName，等于「知道 botId 就能猜 URL 下载工作区里的文件」 | 写向 uploads 的文件名一律随机（`src/outbound-files.ts` 的 `randomStoredName`）；非图片响应 `Content-Disposition: attachment` + `nosniff` |
| **出站走 `storeAttachments`** | 图片被 base64 塞进模型上下文，一轮下来上下文爆掉，且 `uniqueName` 沿用原名 | 出站只用 `send_file`（`app.bot-file` 的只显示 write）；`modelContent` 仅用于入站 |
| **删附件时直接改写 entry 的 `data.attachments`** | durable 的 `EntryRecord` 不可变、`submit()` 只追加，没有编辑 API；硬改 sqlite 会破坏重放，「历史可审计」这条底线没了 | 删除 = 追加 `app.bot-file-removed` tombstone；渲染侧过滤（D115）。GC 同理：只 unlink 文件，不改历史（D116） |
| **删引用就顺手 unlink** | 同一个 storedName 可能被多条 entry（转发）或排队中的 InboxDoc 条目引用，删了另一条消息的图就坏了 | 删前扫一遍会话 + inbox 数引用（`scanAttachmentReferences`），只有 0 引用才 unlink；命中扫描上限按「有人引用」处理 |
| **把 uploads 的大小当成无上限** | `send_file` + 入站上传只增不删：30 天记录 + 几张截图就能吃掉几 GB，用户不知道该清哪里 | 保留期 / 配额在全局设置（`uploads.retentionDays` / `uploads.quotaMb`，`group: 'data'`）；`UploadsGc` 每日跑一次；新增写 uploads 的路径不需要自己清理，但**不要**假设文件会永久存在（渲染必须过存在性检查） |


## 8. 工作流与提交节奏（v0.1.0 起全面升级为 PR 驱动）

从 `v0.1.0` 创世版本起，团队研发工作流全面升级为 **GitHub PR 驱动的工程协作规范**（保持 Private 私有仓库）：

1. **分支开发**：
   - 所有新需求、功能演进或 Bug 修复，一律在独立特性分支 `feat/<name>` 或 `fix/<name>` 上开发；
   - **默认一个任务一个 worktree**：`git worktree add /home/ubuntu/pi-bot-wt/<slug> -b feat/<name> origin/master`，各自 `npm ci`、独立数据目录、独立端口（分配表见 `docs/dev-workflow.md` §3.2）。严禁在 `master` 上直接改；也不要在共用工作区 `/home/ubuntu/pi-bot-dev` 里切来切去——那是常驻 dev 实例的地方，只用来跑当前主线或做快速验证。
2. **提 PR 与 Review 验收**：
   - Dev 完成改动后，在本地通过双通道 typecheck（`npm run typecheck` 与 `cd web && npx tsc --noEmit`），提交 commit 并 push 到 GitHub；
   - 创建 Pull Request（PR）；
   - 由 Tester 针对 PR 的提交冻结快照进行独立代码审查与全量自动化测试（`npm test`）；
3. **合并入主线（谁写谁不自己合并）**：
   - 验收通过后，由 PM 或代码负责人执行合并入 `master`（Squash / Rebase / Fast-Forward）；
   - 合并后由 PM 在**生产机**上执行 `pi-bot update` 平滑升级（ff-only 拉 master → typecheck → build:web → 重启守护进程 → `:3210/health` 探活 30s）；`scripts/release.sh` 是 macOS/launchd 时代的遗留脚本（`launchctl kickstart` + `pi-bot-master-run` live worktree），**Linux + systemd 生产不适用**，不要在生产机上跑它。
4. **阶段发版（GitHub Release）**：
   - 日常 bug 修复与体验优化记录在 commit 中，不频繁打 tag；
   - 当完成一个完整模块或阶段性里程碑时，在 GitHub 私有仓库打 Tag（如 `v0.1.1`、`v0.2.0`）并发布正式 Release Notes。


## 9. 开发原则：不留兼容层

开发阶段（用户明确）：**旧字段直接删、旧数据一次性迁移（迁移前备份），不要为「旧 bundle / 旧数据还能跑」写 fallback。** 提交前 grep 确认没有遗留的兼容分支（见 DECISIONS D24）。

边界澄清：本节约束的是**代码**——不为旧数据写兼容分支。它**不**要求主动删除用户数据。功能下线后残留的旧数据（例如 `settings.yaml` 里已废弃的 key）按需求方口径处理：本次 `bot.primary` 的口径是「静默忽略、不迁移、不删除、不写回、不告警」，且不得因保存其他设置而被动抹掉。是否清理老数据由需求方决定，不由开发自行加清理逻辑。
