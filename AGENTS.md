# AGENTS.md

在本仓库干活的智能体：**动手前读完**。细节按下方地图读，不要靠聊天记录。

> **若仓库根存在 `AGENTS.local.md`，必须先读它**（模板 `AGENTS.local.example.md`，不入库）。它记本部署的机器、目录、端口、升级方式、禁止连接的主机。事实以它为准，红线以本文为准。

**阅读约定。** 带 `【必读】` 的章节全文注入提示词，其余只注入标题（到下一个同级或更高级标题之前；本文件导语始终全文注入）。注入上限 **8,000 字符**（含 `AGENTS.local.md`），超限时优先保红线。改标记必须同时改 `prompts/budget.json`。

## 1. 【必读】红线

违反 = 用户失联或数据不可逆。字段、现象和「为什么」在 `docs/architecture/`，这里只留会闯祸的规则。

1. **生产只读**（位置见 `AGENTS.local.md`）：不改生产代码，不 `build:web` / `npm install` / commit；生产目录 `git status` 必须干净，否则 `pi-bot update` 的 ff-only 失败。不 kill、不重启、不改生产数据。Agent 不得升级或重启生产（含远端 `git pull`、`npm run build`、`systemctl restart`），除非用户在**本会话**明确要求。
2. 起实例：`PI_BOT_DATA=$(mktemp -d)`，`PI_BOT_PORT` 用 **3400+**；只 kill 自己的 PID，禁止 `pkill`。`PI_BOT_TEST=1` 碰到生产目录直接退出。不读工作区外文件（尤其 `/tmp` 截图，会卡 `fs.read.outside`）；临时文件放仓库 `scratch/`。
3. 禁止 `git push --force`、`reset --hard`、`clean -fd`。禁止连接 `~/.ssh/config` 里的主机；远程测试只做 mock + 隔离 known_hosts。
4. **SSH 主机密钥不自动信任**（D139）：未知主机 409 `host_key_unknown` + 指纹，只有用户确认后才写入 `known_hosts`。yaml 里的 `hostKey` 不是信任来源。密钥变化永不自动接受。
5. **出站文件只用 `send_file`**（D113）：`app.bot-file` 是只显示 write（无 `model` / `head`）。不要用 `storeAttachments` / `modelContent` 做出站。storedName 必须随机。默认未启用实例密码时，uploads GET 靠不可猜测的 `storedName`；**启用实例密码后**（D236），`GET /api/bots/:id/uploads/:name` 也走 `authGuard`，与其它 `/api/*` 一样（豁免名单不含 uploads）。
6. **`uploads/` 只许三处动**（D115/D116/D180）：入站上传与 `send_file` 写、按意图删一个附件（**0 引用才 unlink**）、`UploadsGc` 清理。**保留策略 / 配额从来不是 `unlink` 原始路径**：一律先 `rename` 进 `<data>/trash/uploads/<日期>/<botId>/`，满 7 天才物理删，期间能列能移回（D180）。删后 `invalidateUploadsIndex()`。不要当缓存。
7. **历史 entry 不可改写**。删除附件靠追加 `app.bot-file-removed`，读取时过滤；不要改 `data.attachments`。sqlite 只经 `openDb()` 打开（`runtime.db` 例外）；备份用 `VACUUM INTO`，禁止 `copyFileSync`。
8. **`bot.yaml` 的 `workspace` 是目录 id，不是路径**（D142）。`migrate:workspace-refs` 默认 dry-run，`--apply` 前备份，启动时不跑。
9. **不留兼容层**（D24）：旧字段直接删，旧数据一次性迁移且**先备份**，不写 fallback。不主动删用户数据。废弃设置（如 `bot.primary`）静默忽略：不迁移、不删除、不写回、不告警，保存其他设置也不得抹掉。
10. **写请求闸门**（D132 / D261）：跨站 Origin → 403；带体但非 JSON → 415。multipart 登记 `MULTIPART_ROUTES`，流式直传登记 `STREAM_UPLOAD_ROUTES`，发消息只收 JSON；前端写走 `api()`。一域一文件，不改路径 / 方法 / 状态码 / 形状 / 文案；路由模块不 import `server.ts`。拆分史见 D129。
11. **Entry 认 kind，不认正文**（`platform.toThreadEntry`）：`app.chat` 用户；`app.note` 通知；`app.bot-message`（`direction`、`notice: subagent-done`；旧 `worker-round` 只认字段，D123）；`app.task-card`（outbound/inbound，`phase: delivered`）；`app.scheduled-report`；`app.bot-file`；`pi.reset` / `pi.compaction` 分隔。禁止用正则推断发给谁。工作卡不得折入 `role:user`；`app.note` 不能自己建卡。`ThreadQuery` 不读 `taskConversationId`。字段表见 `docs/architecture/data-model.md`。
12. 设置只有 global → bot → 运行时，**没有 team**。新增设置只加 `SETTINGS` 一条 spec。`BOT_FIELDS` 必须含 `overrides`，否则保存 Bot 抹掉覆盖。压缩阈值 Bot 级不覆盖；`modelCompaction` 与 `keys` 平级。
13. 底座 API 不许猜：先读 `node_modules/@earendil-works/*/dist/**/*.d.ts`。

## 2. 【必读】协作约定

- `conversationId` 永远是执行方 DM。`taskConversationId` 才是工单会话。拿执行会话只用 `executionConversationId(task)`。
- `message_task` 只打工单会话；会话没有就拒绝，不去打 DM。`cancel_task` 只停这张工单，不杀别人的分身。
- 分身不是看板行，id 以 `sa` 开头。父会话只能是主对话，不能是分身、工单会话或 `sched:`（D260）。跑完以 `notice: subagent-done` 回投父会话。DM 上的停止不杀工单会话和分身（`background: true`）。
- 任务会话和分身会话里不能派单、不能开分身、不能 `send_message` / `message_task`（D260）。主对话不受影响；定时会话仍按 D230 / D231。
- `taskConversationId` 缺省是 `undefined` 不是 `null`，用 `if (!x)` 判断。定时任务的 `workerConversationId` 不要加回 `BoardTask`。不要恢复 `claimWorkerRound` / `awaiting` / `finish_task`（D131 已废除）。
- 弹窗优先读 `taskConversationId`，空则 `conversationId`。深度用 `WorkService.dispatchDepth`，不要再加 `driverTask()`。
- 不变量：`docs/architecture/collab.md`。全文：`docs/bot-collaboration-v2.md`。

## 3. 文档地图

| 改了什么 | 更新哪份 |
|---|---|
| 总文档导航 | `docs/README.md`（历史 `TODO.md`、`refactor/` 等归档在 `docs/archive/`，只读） |
| 传话 / 工单 / 分身 | `docs/architecture/collab.md`，全文 `docs/bot-collaboration-v2.md`（D131；取代 PRD §7 / §8 / §14.4） |
| 工单状态同步 | `docs/architecture/task-status-sync.md`（D187） |
| 数据模型 / entry kinds | `docs/architecture/data-model.md` |
| 路由、设置、构建 | `docs/architecture/backend-structure.md` |
| 坑的现象与原因 | `docs/architecture/pitfalls.md`（本文件 §5 只留索引） |
| 其他产品行为 | `docs/prd-bot-messaging.md` |
| 提示词用语 / 哪条规则写在哪 | `docs/architecture/prompts.md`（术语表即 `test/prompt-terms.test.ts` 的数据源） |
| 记忆 | `docs/memory-system.md` |
| 定时任务 | `docs/scheduled-tasks.md` |
| 备份与回收站 | `docs/backups.md` |
| 开发、门禁与发布步骤 | `docs/ops/dev-workflow.md`；真模型评测 `docs/ops/prompt-eval.md`；本机事实 `AGENTS.local.md` |
| 架构降熵治理方案（目标，尚未全部落地） | `docs/specs/entropy-governance.md` |
| 路线图 / 阶段状态 | `docs/ROADMAP.md`（方案原文 `docs/archive/refactor/00-overview.md`） |
| 决策 | 追加 `docs/archive/decisions-history.md` 后跑 `node scripts/decisions-index.mjs`，**不手改** `docs/decisions/INDEX.md`。编号不重排 |

被推翻的旧结论加「已被取代」，不要静默删。实现和文档不一致就改代码或改文档，不要两份都留着。

## 4. 常用命令

```bash
npm run check                  # 单 PR 门禁，交付前必须绿。配方以 package.json 为准（见下行）
npm run check:deploy-facts     # 部署事实防泄漏扫描
npm run check:rg               # 校验 ripgrep >= 14
npm run check:web              # 前端 tsc + vite 到 /tmp；不要用 build:web 当检查（会清空 public/）
npm run lint                   # oxlint 全仓扫描（约 0.2 秒）；warning 只报，error 才非零退出（不要加 --deny-warnings）
npm test                       # PI_BOT_TEST=1
npm run prompt:snapshot        # 改提示词/工具描述后用 `-- --update` 重生成
npm run prompt:eval -- --gate-only   # 真模型工具路径门禁（缺模型配置明确跳过，见 docs/ops/prompt-eval.md）
```

**单 PR 门禁 = `npm run check`**，现行配方（以 `package.json` 为准）：`check:deploy-facts` + `check:rg` + `check:decisions-index` + `check:docs-links` + `check:source-guards` + `check:import-layers` + 根 `typecheck`（只覆盖 `src/`）+ `check:test-types`（`test/` 的独立 tsc；历史错误暂走允许清单，只阻断新增）+ `check:web` + `lint` + `npm test`。`npm run test:empty-home` 与 `npm run prompt:snapshot`（不带 `--update`）改成**合并到 `master` 前由 PM 跑一次**（并在合并后跑一轮 `test:empty-home` 当夜间门禁）。

一个任务一个 worktree、一个分支、一个 PR。不在 `master` 上改，不在共用工作区切分支或 `npm ci`。谁写谁不合并自己的 PR。生产升级只由运维者按 `AGENTS.local.md` 执行。撞 `turn_limit` 用 continue，不重派。步骤见 `docs/ops/dev-workflow.md`；颗粒度见 `docs/architecture/collab.md`。

**本地钩子是 `npm run check` 的更快子集，不是全量 check。** `core.hooksPath` 指向 `.githooks` 后：`.githooks/pre-commit` 跑根 `typecheck` + `lint` + 全量 `npm test`（约 4.5 分钟），不含 `check:deploy-facts` / `check:rg` / `check:decisions-index` / `check:docs-links` / `check:source-guards` / `check:import-layers` / `check:test-types` / `check:web`。`.githooks/pre-push` 跑 `check:deploy-facts` + `check:rg` + `check:import-layers` + `check:web`（失败即阻断），`lint` 只报告不阻断；同样不等于全量 check。不要把钩子写成「等于 check」却漏步。交付前仍须全量 `npm run check` 绿。

`check:import-layers`（`scripts/check-import-layers.mjs`）已是可执行分层门禁，不再是「永远 exit 0 的基线扫描」。已阻断：`routes` 不得 import `server.ts`；`contracts` 不得引 runtime / routes / plugins / cli / server（不扩展成不得引 domain / util / db）；`domain` 不得值导入 routes / runtime；`memory` 不得导入 `plugins`；`runtime` 不得值导入 `plugins`（0）；`db` 不得导入 `runtime`（0）；`db` 不得导入 `prompts`（0）；`domain` 不得值导入 `plugins`（0）。已无允许清单。库内禁 `console.*`、测试禁写死 `web/src` 运行时路径、SecretInput / `type="password"` 白名单见 `check:source-guards`，不在本脚本。

- 钩子跑过之后不要再手动重跑一遍全量。
- review / 合并阶段不重复跑测试；合并不要求 rebase 到最新 `master`，只在 GitHub 报冲突时处理。
- 发版就是一次 bump 提交，它会自动触发这次全量，所以不需要单独再跑；**发版时不要用 `--no-verify`**。

## 5. 坑表（速查索引）

详细现象、原因与门禁断言见 `docs/architecture/pitfalls.md`（及对应主题文档）。下面是红线没覆盖、忽略会返工的索引：

| 坑 | 一句话结论 | 详见 |
|---|---|---|
| 开发实例指到生产端口 / 数据 | 显式另一套 `PI_BOT_PORT` + `PI_BOT_DATA`；前端 dev 设 `VITE_API_TARGET` | `pitfalls.md` / `dev-workflow.md` |
| `npm install` / 共用工作区 `npm ci` | 一律 `npm ci`；增删依赖才 `npm install <pkg>` 并提交 lock；只在自己 worktree 装 | `pitfalls.md` / `dev-workflow.md` |
| 根 `typecheck` 不覆盖 `web/` | 改前端必须跑 `npm run check:web`（不写 `public/`） | `pitfalls.md` |
| 根 `typecheck` 不覆盖 `test/` | `test/` 由 `npm run check:test-types`（`tsconfig.test.json`）检查；历史类型债走允许清单，禁止为凑绿削弱 `src/` strict 或改测试语义 | `dev-workflow.md` |
| 已读水线权威 | 服务端 `bot_read_watermarks`（`advanceReadWatermark` MAX 合并）是权威；SSE `read` 与 `/api/unread` 是同步路径；浏览器 `localStorage` 只是快缓存。不要写成「只存在浏览器 / 服务端不存」 | `backend-structure.md` |
| 前端测试写死 `../web/src` | 统一走 `test/helpers/web.ts`（`importWeb` / `readWebSource` / `renderUi`） | `pitfalls.md` |
| 凭据输入框写成 `type="password"` | 一律用 `components/SecretInput.tsx`（text + 打码 + 三家忽略属性 + Firefox 回退）；登录密码框除外 | `pitfalls.md` |
| 测试读 `~/.pi/agent/models.json` | 静态 `import './helpers/hermetic-models.js'`；合并前 `npm run test:empty-home` | `pitfalls.md` / `dev-workflow.md` §2.2 |
| 从模型正文里解析结构（W-w） | 判定一律看结构化字段；工具名对照只在 `live-view.ts`（`DISPATCH_TOOL_NAME`），前端 `lib/dispatchCollapse` 里不出现工具名字面量 | `pitfalls.md` |
| `React.lazy` 具名导出 / 缺 `ErrorBoundary` / SSR Portal | 懒弹窗须有接线 + `installSsrDialogPortal()` 本体测试；挂载点外包 `<ErrorBoundary>`（D221） | `pitfalls.md` |
| 窄屏收纳写成 JS 断点 / Radix Dropdown（D237） | 只用 CSS 断点 `hidden sm:flex`，弹层自实现并暴露受控 `open` prop | `pitfalls.md` |
| 「全部停止」用 stub 验 / 整树 abort / 计数错（D147 / G-24–26） | 逐项调 `cancelTask`/`cancelSubagent`，不杀定时；计数只算发起方（`stoppableCount.ts`），真检在 `stop-all-scheduled.test.ts` | `pitfalls.md` / `collab.md` |
| `connected` 当已同步 / 首屏加载整表替换（D211） | 会话正文只并集不替换（`applyTranscriptLoad`），每次 `connected` 按本地最大 `seq` 增量补拉 | `pitfalls.md` |
| 回答决定卡不刷新 / 文字回复关闭卡片（G-27 / D239） | 决定卡用 POST 返回打补丁；用户消息路由调用 `closeDecisionsAnsweredByText()` 置 `answered_by_text` | `pitfalls.md` |
| 前端 live 状态塞回时间线（W-c） | 流式态只给 `LiveBubble`；`ChatEntryRow` 按 `id + seq` memo，回调须 `useCallback` 固定 | `pitfalls.md` |
| 延迟工具被提示词私自点名（D174 / D241 / D243） | 除自动生成的延迟工具索引节（D241 / D243）外，其余提示词严禁点名未常驻工具（`prompt-resident-tools.test.ts`） | `pitfalls.md` / `prompts.md` |
| 改提示词直接改 TS / 忘更新快照（T-d / T-a） | 固定句统一写进 `prompts/*.md` + `manifest.ts`；改后跑 `npm run prompt:snapshot -- --update` | `backend-structure.md` |
| `bash` 超时与远程环境绑定（D136 / D169） | `bash` 默认 600s；会话绑了远程 `env` 后所有文件/shell 工具直接走远端、绝不落回本机 | `pitfalls.md` |
| `remote_bash` 漏 `machine` 参数 | `machine` 与 `command` 独立必填；`machine=` 放最前（`remote_write` 已随 D179 移除） | `pitfalls.md` |
| 给 `Platform` 加公开方法（M-g） | 公开方法被 `test/mg-memory-service.test.ts` 锁死；新能力走私有字段 / `PluginServices` 可选口 | `pitfalls.md` |
| Tool 创建 Bot 的 security（提权防护） | 工具创建的 Bot 默认不继承 security（`inheritSecurity: false`），与 API 创建不同 | `pitfalls.md` |
| 没配模型时隐式回落内置目录（D154） | 无配置时 `ModelManager.list()` 为 `[]`；发送前抛 `NoModelConfiguredError`（400） | `pitfalls.md` |
| 技能索引缓存 / 冻结 / 写入（K-a/d/f/g，D159 / D171） | 改索引须改 `rootSignature`；系统段按会话冻结不扫盘（>100 只列名字）；`skill_save` 最后写 `SKILL.md` | `pitfalls.md` / `backend-structure.md` |
| `memory` 写入与蒸馏路径（D158） | 渲染与计长须经 `stripEntryMeta`；`pin` 不蒸馏、仅 UI 或明确指令可加；`journal` 只追加且检索限 90 天 | `pitfalls.md` / `memory-system.md` |
| 外部内容隔离与 SSRF 防护（D150） | 第三方结果一律过 `wrapExternal`；`web_fetch` 走 `guardedFetch`（不新增红线、不改 `SECURITY_PRESETS`） | `pitfalls.md` / `backend-structure.md` |
| 局域网域名 421 / 可选密码（D185 / D236） | 反代/MagicDNS 域名加 `PI_BOT_ALLOWED_HOSTS`（逗号分隔）；访问密码可由 `auth.password` 或环境变量启用 | `pitfalls.md` / `backend-structure.md` |
| 终态工单 & `uploads` 两级回收站（D176 / D180） | 终态白名单 + `inspect()` 失败整轮跳过，进 `work_items_trash`；`uploads` 调小天数未带 `confirm=1` 回 409，只移不直接删 | `pitfalls.md` / `backups.md` |
| 每日备份 & `/health` & 崩溃退出（D152 / D153 / D156 / D229） | 每日备份子进程 `VACUUM INTO` + `*.tar.tmp` 原子改名；`/health` 永远 200（`?deep=1` 才 503），崩溃退 1 | `pitfalls.md` / `backups.md` |
| 手工回滚 / 陈旧行告警（G-29–31） | 回滚前先停服务再跑 `npm run upgrade:rollback-check`（退 2 不可回）；`stale-work.ts` 监控挂起行 | `pitfalls.md` / `dev-workflow.md` |
| 回执判死与迟到落地 / 排队中判死 / 停止后恢复（D258，#499–#510） | 已由单写者 Outbox（`receipts` + `receipt_work_items`）取代 `meta.receipt*` 与 `receipt-copy:`：`queued` 永不判死、`stop_recovery` 推进 `:re`/`:a<k>` 且不耗故障配额，全路径经 `receipt-outbox.ts` 按 `receiptId` 互斥，批量查按 500 分块 | `pitfalls.md` / `data-model.md` |
| `< v0.6.0` 旧三表与 `work_items` 读写（D161 / D232） | 旧迁移 CLI 已在 D232 移除；`work_items` 七态含 `skipped`，读写走 `work-items-read/mutate`，测试先建账本与真实父链 | `pitfalls.md` |
| `app.work` / `applyWorkStatus` / 回执送达（D162 / D172） | 终态与事件同一 savepoint；`await` 用 `sleepUntil` 切片不靠 `setTimer`；回执先 `claim` 后 `submit`，来源会话缺失收口 `exhausted` + note；判死先进 10 分钟迟到落地观察窗口（窗口内命中 `entry` 回滚 `delivered`），「没能送到」的 note 只在收窗时才写 | `pitfalls.md` |
| 撞 `turn_limit` 与供应商错误文案（D146 / D263） | 判 `settled.reason`，不数 `pi.generation`；`turn_limit` 与 `provider_error` 都可在原会话 `continue`（**共享 allowlist** `RESUMABLE_FAILURE_REASONS`，D263），前者按钮「继续交代」、后者「重试」；`provider_error` 仍带原文，`message_task` 仍只放行 `turn_limit` | `pitfalls.md` |
| 子会话进度 `report_to_user` / 分身续用（D148 / D149） | 子会话写 `app.work-progress` 到上一级；分身续用复用原会话、`whenBusy:followUp`，会话缺失拒绝 | `pitfalls.md` / `collab.md` |
| `runtime.db.tasks.kind` & `scheduled_tasks`（D151 / D186） | `kind` 列存 JSON 编码字符串须过 `normalizeTaskKind()`；定时直投卡不进上下文，`wake` 不进正文；禁止 `setTimeout` | `pitfalls.md` |
| `data.at` 缺失 & team 已删除（D22–D24） | 缺 `at` 取 `ts = 0`，按 `seq` 排序；严禁重新引入 `TeamConfig` / `teamId` | `pitfalls.md` / `data-model.md` |
| 过期语义的用例读真实时钟 | 负载下跨秒 → 偶发 `401 != 202` 假红；判定一律注入 `now` / 注入定时器，等待只留可 `abort` 的看门狗 | `pitfalls.md` |
