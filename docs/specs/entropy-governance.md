# 架构降熵与规范化治理方案

- **合入仓库路径**：[`docs/specs/entropy-governance.md`](entropy-governance.md)
- **为何放在 `docs/specs/`，而不是 `docs/architecture/` 或 `docs/plans/`**：基线没有 `docs/plans/`；`docs/architecture/` 只写与代码一致的现行地图。本文是尚未全部落地的目标形状与可验证递进路径，与 `refactor-v2-plan.md` 同类，因此放在 `docs/specs/`。合入后挂进 `docs/README.md`、`docs/specs/README.md`、`docs/architecture/README.md` 与 `AGENTS.md` 文档地图，并在文首保留本提示，避免被当成现行实现说明书。
- **锁定基线**：`master` `ed20b8a67b56b682c59965e4dfc00f14d14fc6fb`（Merge #548 `fix/mobile-attach-feedback`；根与 `web/package.json` 均为 `0.38.18`）。#546（D264）、#547（D265）已在该 SHA。提交时间 2026-11-28 23:35:20 UTC，即 **2026-11-29 07:35（Asia/Shanghai）**。
- **CHANGELOG**：撰写时对照基线看到顶部已有未发布的 `v0.38.19`。该条目内容是 #547 列表瘦身与 #548 手机附件反馈，不是本治理方案写进去的。
- **本文性质**：已定案的可实施方案。不是立即重构，也不是各方盘点报告的拼接。实施按本文批次进行：改代码的人按批实现并补测试，不擅自扩大范围；涉及可见界面的变更要做体验复看；每批按 §3.0 验收，合入前跑全量 `npm run check`；实施中不改判本文定案。**是否合并每一批，由仓库维护者决定。**
- **分析阶段**：未改产品代码、未跑迁移或 CI、未跑 `npm test` / `npm run check`。不得声称当前 SHA 全量 check 已绿（见 §4 第 8 项）。**本 PR（#550，分支 `docs/entropy-governance`）是本波集成分支**：方案与文档地图已在本分支，第 0 批及后续批次以单独 commit 叠入；master 仍等仓库维护者明确说合再合并。

---

## 0. 前言与阅读指南

### 0.1 本文是什么

假设产品第一天就要往这个形状上走，但已知全部真实约束（旧回执迁移、遗留别名、可选密码与上传鉴权的叠加、测试守卫、备份两套名单、文档口径落后于代码）。目标是：

1. 把已经收口的权威写清楚，避免再被当成问题反改；
2. 把真正的熵（双入口、死代码、文档说谎、环、门禁配方分裂、UI 原语未收口）收成单一权威，并让机器守住；
3. 用分批、可回滚、以测试证明行为不变的路径走到目标，而不是一次性重写。

### 0.2 实施与合并分工

下表写的是职责，不绑定特定人或特定助手。一个人可以兼多角；仓库里也不假设存在固定的岗位编制。

| 职责 | 做什么 |
| --- | --- |
| 实现 | 按批次改代码与测试；不擅自扩大范围；不改安全绑定策略；不先改 GitHub CI yaml |
| 界面复看 | 第 8 批及任何可见界面变更的体验复看；可见状态文案改字已在第 37 批落地（§4 第 6 项） |
| 验收 | 每批按 §3.0 做验收；合入前确认全量 `npm run check`；补齐本方案要求的新探针 |
| 方案维护 | 汇总偏差与待确认项；不在实施中改判本文定案 |
| 仓库维护者 | 决定是否合并每一批 |

### 0.3 评估准则如何使用

下列准则用来判断「这批该不该做、方案选哪条、新抽象能不能加」，而不是事后贴标签。

| 准则 | 在本方案中的用法 |
| --- | --- |
| **SSOT** | 一个事实只在一处定义：终态四值、数据目录、`PlatformEvent['type']`、已读水线口径、状态词表、设置路由 tab、门禁配方。 |
| **Canonical Implementation** | 一条写路径：回执只走 Outbox；工单状态迁移走 `applyWorkStatus`（`skipped` 除外）；数据目录走 `resolveDataDir`。禁止再实现合批调度。 |
| **Deep Modules** | 新模块必须藏住复杂度、对外接口变窄。禁止把 Platform / WorkService 拆成一堆浅文件却不减少调用方知识。 |
| **高内聚低耦合** | 用中性模块切断 type/值环（`WorkDeps`、`sessionReset`、`resolveRemoteEnvironment`、receipt 类型），而不是继续加再导出跳转。 |
| **Locality of Change** | 改一个概念应落到该概念的权威模块 + 少数调用方。批次按运行时边界切，不按「目录看起来整齐」切。 |
| **Deletion over Accumulation** | 每引入一处新抽象必须通过 §3.0 的 Deletion Test：能删掉什么、何时删。死合批、冗余并集、绕过守卫的手写默认路径、无调用的 `Sheet` 旁路，优先删除。 |
| **Enforceable Architecture** | 规则必须能被本地 `npm run check`（或本批新增的测试/脚本）抓住。只写 pitfalls、不打断环，不算完成。 |

**禁止**：过度抽象；无行为变化的目录搬家；把语义不同的概念合并（`TaskStatus` ≠ `WorkItemStatus`；`cleanUserMessageText` ≠ `cleanMessageText`；工作卡 ≠ 决定卡 ≠ 审批卡；确认框 ≠ 设置/工作详情工作台；SSE 全局事件 ≠ 会话流；YAML 配置 ≠ JSON 插件清单；聊天 SSE ≠ 桌面 WebSocket）。

### 0.4 证据与数字的标注约定

- **对照基线核对**：撰写本文时已在 `/tmp/pi-bot-qa-ed20b8a67b56b682c59965e4dfc00f14d14fc6fb`（该 SHA 的 tarball）上复查过的路径、符号与注释。
- **来自某方盘点，实施前对照基线核对**：行号、测试文件计数、import 边数、未在本文中逐条复验的清单。盘点来源：架构盘点、调研报告、开发盘点、测试工具链报告、UI 设计报告（完整版，含 3.2 续与第 4 节）。
- 测试盘点与开发盘点均**未**跑 `npm test` / `npm run check`。涉及「当前是否绿」一律见 §4 第 8 项，本文不臆造测试数或门禁结果。

### 0.5 本波明确不做（以免实施时膨胀）

安全取舍不改：D236 可选实例密码、D113 上传 `storedName` 随机、监听所有网卡 + Origin/Host 校验（不改 bind）、D139 SSH 主机密钥不自动信任。压缩阈值仍是 `SETTINGS` 表外例外，本波不强行折进注册表。不拆 `WorkService`、不重写 `Platform`。`migrateLegacyReceiptsToOutbox` 在现场抽样完成前不删。不先改 `.github/workflows/ci.yml`。不上 oxlint `--deny-warnings`。环境变量登记表可后续。IndexedDB 聊天缓存不要再引入。

---

## 1. 现状地图

先把「已经对的」和「真正的问题」分开。前者不是待办，后者才进入批次。

### 1.1 已收口的正面现状（不要反改）

下列在基线已成立，后续批次不得借「统一」之名拆掉或回退。

| 主题 | 权威与要点 | 不要做的事 |
| --- | --- | --- |
| 领域类型 | `src/contracts/` 是前后端共享类型的 SSOT；`src/domain/types.ts` 与 `web/src/types/index.ts` 是再导出，不是平行模型。 | 不要再复制一份 DTO；不要把再导出误判成第二模型。 |
| 失败原因与可续跑 | 已收口到 `src/contracts/work.ts`（D263）。`turn-limit.ts` 再导出可接受。前端 `lib/continue.ts` 只做动作分流与文案。 | 不要在前端或 runtime 再写一套 allowlist。 |
| Transcript / DM 缓存 | D264 之后仅为内存 LRU；登出/锁定驱逐。 | 不要再提或再引入 IndexedDB 持久聊天缓存。 |
| 列表瘦身 | D265 瘦身集中在 `client-work.ts`；列表/SSE 不再带长 `spec`/`result`（破坏性变更已在 CHANGELOG 声明，来自开发/架构盘点）。 | 不要把正文塞回列表形状。 |
| 设置注册表 | `SETTINGS` 是新增全局设置「改一处」的正面例子。压缩阈值仍是表外例外。 | 本波不要强行把压缩阈值折进注册表。 |
| 路由分层 | 路由不 import `server.ts`（D129/D132；开发盘点称本 SHA 已核对为零，实施涉及路由时抽查即可）。 | 不要为了「方便」让路由回头依赖装配根。 |
| 旧任务引用 | `legacyTaskRef` 有真实旧数据契约（C7-14），应保留。 | 不要按「不留兼容层」一刀删。 |
| 文本清洗 | `cleanUserMessageText` 与前端 `cleanMessageText` **语义不同**。 | 禁止合并。 |
| 思考等级 | `THINKING_LEVELS` 与 `work-items-read` 本地 `VALID_THINKING_LEVELS` 是有意避免值导入，可保留。 | 不要为「只留一处字面量」制造新的运行时耦合。 |
| 工作状态分层 | `TaskStatus` 六值（API/看板，无 `skipped`）与 `WorkItemStatus` 七值（账本，含 `skipped`）是 D151 有意设计；`applyWorkStatus` 拒绝 `skipped`。定时 `ScheduledRunStatus` 另有一套（无 `queued`）。`data-model.md` 已说明 `skipped` 只由定时运行写入。 | 禁止把 `skipped` 塞进 `BoardTask.status`。 |
| 会话种类 | `session-kind.ts` 是会话种类与协作禁令的单点；D260 禁止在工单/分身会话派单、开分身、传话。已有源码扫描测试（来自架构盘点）。 | 不要在他处再写前缀判断。 |
| 回执写路径 | Outbox 已是写权威：`receipt-outbox.ts` + `delivery-ledger.applyWithReceipt`（同一 SAVEPOINT 写终态并 `enqueueReceipt`）。（对照基线 + 开发盘点） | 禁止再实现一套合批调度。 |
| markdown 懒加载 | 前端 `markdownRuntime` 动态 import + type import 是有意懒加载。 | 保持，不要改回静态大包。 |
| 安全取舍 | 可选密码默认关（D236，Cookie `pibot_session`）；上传 URL 靠随机 `storedName`（D113）；进程听所有接口 + Origin/Host 校验，日志写 localhost；SSH 主机密钥不自动信任（D139）。Host 白名单（D185）、写闸门（D132）。 | 不改 bind、不改上传鉴权模型、不改密码政策。文档「URL 无鉴权」须与「开了实例密码则 `/api/bots/:id/uploads/:name` 也走闸门」对齐（见第 0 批）。 |
| 工单手势与决定作答（前端） | 续跑规则在 contracts；`continue.ts` / `workStop.ts` / `decisionAnswer.ts` / `workCard.ts` / `theme.ts` / hash 路由纯函数已较深，应保持。（来自 UI 设计报告） | 不要把这些判据拆回组件。 |

### 1.2 真正要治理的问题

按对正确性、可维护性与 Locality 的影响排序。细节与批次对应见 §3。

**P1 回执：写路径已换，死合批与旧名仍在树里。** 对照基线：`bucketReceipts` / `batchFlushAt` / `BATCH_WINDOW_MS` 仍在 `delivery-batch.ts`；开发盘点称它们在 `src/` 无生产调用，只留在该文件与 `test/delivery-batch.test.ts`（另有 `test/delivery-batch-flush.test.ts`，实施前核对该文件测的是死算法还是仍活的政策）。`isMergeable` 仍被 `delivery-ledger.receiptForMerge` 使用，却住在已无调度职责的 `delivery-batch.ts`。`WorkRuntime.flushReceiptBatches` 已转调 `outbox.flushPendingOnce()`，是兼容别名（`test/receipt-issue512|518|519` 仍调用 `platform.flushReceiptBatches()`，来自开发盘点）。启动仍跑 `migrateLegacyReceiptsToOutbox`，有真实历史契约，缺现场抽样前不删。

**P2 终态四值多份手写，顺序不统一。** 对照基线：

- `work.ts` `TERMINAL_TASK_STATUSES`：`completed, failed, cancelled, timeout`
- `parent-terminal.ts` `TERMINAL_PARENT`：同上顺序
- `retention-trash.ts` `TERMINAL_STATUSES`：同上顺序
- `work-receipts.ts` `WORK_TERMINAL_STATUSES`：`completed, failed, timeout, cancelled`（`timeout` 与 `cancelled` 对调）
- `work-task-types.ts` `WorkTerminalStatus`：`Extract<WorkItemStatus, 'completed' \| 'failed' \| 'timeout' \| 'cancelled'>`

改终态集合或可恢复失败原因时，要同时改 contracts、turn-limit、work-status、多份字面量与前端 continue（来自开发盘点的 Locality 反例）。`WorkItemRow.status` 现为 `WorkItemStatus`（`src/db/work-items-read.ts` 第 91 行）；`WorkItemStatus` 已含 `skipped`，曾经的 `WorkItemStatus | 'skipped'` 冗余并集已去掉。

**P3 `WorkDeps` 锚在 `work.ts`，与 `work-subagent` 形成 type/值环。** 对照基线：`WorkDeps` 定义在 `work.ts` 第 111 行。开发盘点：`work-stop-all` / `work-reconcile` / `work-subagent` 的 type import 指回它，同时 `work.ts` 对 `work-subagent` 做值导入。`stop-all.ts` 编排与 `work-stop-all.ts` 原语的拆分合理，但停止相关符号经 `work.ts` 再导出；`stop-all.ts` 与 `plugins/bot-comm.ts` 从 `work.js` 取 `stopAllMessage` 等（对照基线）。本波不拆 `WorkService`、不重写 `Platform`（Platform 约 127 个公开方法几乎全是转发，来自开发盘点，实施前可再数）。

**P4 数据目录与端口没有单一读取口。** 权威是 `config.resolveDataDir()`（`PI_BOT_TEST=1` 时禁止指向 `~/.pi-bot`）以及 `DEFAULTS.port` / `PATHS`。对照基线，下列仍手写 `process.env.PI_BOT_DATA ?? path.join(os.homedir(), '.pi-bot')`（或等价），**绕过测试守卫**：`server.ts` 的 `GET /api/system/version`（约第 277–278 行，连端口也手写 `PI_BOT_PORT ?? 3210`）、`cli/index.ts`、`daemon.ts`、`logs.ts`、`doctor.ts`、`rollback-check.ts` 的 `resolveRollbackDataDir`、`upgrade-backup.ts` 自己的 `resolveDataDir`（该文件有意不 import `config.ts`，以避免模块副作用；其本地函数**没有**测试守卫）。`scripts/strip-memory-meta.mjs` 与 `test/cli-doctor.test.ts` 也出现该默认串（后者是断言生产路径，删除条件需区分「定义」与「测试期望」）。其它 `PI_BOT_*` 仍分散直读 `process.env`（环境变量登记表可后续，本波不强制）。

**P5 SSE 事件与文档、前端 listener 不是同一份源。** 对照基线，`PlatformEvent`（`src/runtime/events.ts`）含：`task`、`subagent`、`schedule`、`approval`、`approval_resolved`、`secret_request_resolved`、`decision_resolved`、`notice`、`global`、`activity`、`read`、`bot_status`、`ext_state`、`ext_card`、`followup`。`docs/architecture/backend-structure.md` 约第 95–113 行的表不完整（来自开发盘点，缺项与上列对照后一致的有 `followup`、`read`、`secret_request_resolved`、`decision_resolved`、`ext_card`、`ext_state`、`bot_status`）。`connected` / `snapshot` / `entries` / `live` / `ping` 是会话流，不在 `PlatformEvent` 里，这是合理分层。前端 `useAppEvents.ts` 按事件名 `addEventListener` 登记，与联合类型不是同一份源。`ThreadEntry.kind` 在 `contracts/thread.ts` 是 `string`，`role` 已是穷举联合；新增 kind 容易漏投影。

**P6 已读水线：代码已是服务端权威，文档仍写反。** 对照基线，`backend-structure.md` 第 126 行仍写「已读水线只存在浏览器（localStorage），服务端不存」。写口是 `db/watermarks.ts` 的 `advanceReadWatermark`（MAX 合并）、`/api/unread`、SSE `read`；前端 `localStorage`（`pibot:last_read_watermarks`）只是快缓存（来自开发盘点）。

**P7 文档仍写三库，代码已是四库，备份名单两套。** 对照基线：`PATHS.extensionsDb`、`db/extensions.ts`；`maintenance.ts` 的 `DAILY_BACKUP_TARGETS` 为 `bot.db`、`memory.db`、`runtime.db`、`extensions.db`。`upgrade-backup.ts` 的 `BACKUP_TARGETS` 现为同一顺序的四份：`bot.db`、`memory.db`、`runtime.db`、`extensions.db`。原先注释把升级备份省略 `memory.db` 当作有意省略（「它是可按需重建的索引」）；2026-11-30 仓库维护者已授权改备份行为，第 36 批已把 `memory.db` 纳入升级备份，以便升级回滚时也能恢复记忆索引（§4 第 3 项）。`.browser-sessions.db` 的完整路径是 `<data>/secrets/.browser-sessions.db`（`src/runtime/browser-sessions.ts`；目录 0700、文件 0600），仍是辅助库、不计入核心四库。`BOT_DB_SCHEMA_VERSION` 代码为 **10**（`src/db/schema.ts` 第 37 行）；多处文档仍写 2 或 5（来自调研报告）。

**P8 前端 API 值循环（D265 去重引入）。** 开发盘点：`subagentsFetch.ts` → `api.ts` barrel → `api/system-desktop.ts` → `api/client.ts` → `auth.ts` → `subagentsFetch.ts`。成因是鉴权失败要清分身在途缓存，分身请求又走 API barrel。对照基线：`auth.ts` 确从 `subagentsFetch` 导入 `clearSubagentInflightCache`，`api/client.ts` 导入 `markAuthRequired`。这不是已知功能 bug；后续往 `auth`/`api` 加副作用容易触发 TDZ。只写 pitfalls 不算收口。

**P9 跨层与值环。** `conversation-env.ts` 值导入 `plugins/remote-tools.js` 的 `resolveRemoteEnvironment`（该函数本身只是对 `loadEnvironments()` 的查找 + 停用检查）。对照基线：`src/domain/environments.ts` **已经存在**，负责远程机器 YAML 的读写与校验；`remote-tools.ts` 已从该模块取值。应将 `resolveRemoteEnvironment` 迁入这个既有模块，而不是新建同名文件。`receipt-outbox-store.ts` 值导入 `receipt-lifecycle.ts` 的 `migrationWatchEligible`；`receipt-lifecycle.ts` 对 store 是 `import type { ReceiptOutboxRow }`。开发盘点记为值环；对照基线，运行时可能因 type import 被擦除而不成环，但双向引用仍在，后续加副作用仍危险，按定案切断。

**P10 门禁配方分裂，可执行约束没有全部接到本地 check。** 对照基线，`package.json` 的 `check` 为：`check:deploy-facts && check:rg && typecheck && check:web && lint && test`。`AGENTS.md` 的单 PR 公式漏了 `check:rg`（测试盘点）。根 `tsconfig.json` 只含 `src/**/*`，不含 `test/`，与部分文档「typecheck 覆盖 src 与 test」不符。`decisions-index.mjs --check`、`check-docs-links.mjs` 已有脚本，但不在本地 `check` 里（后者只写在 CI yaml）。hooks（需 `core.hooksPath .githooks`）：pre-commit 是 `typecheck && lint && npm test`；pre-push 是 `check:deploy-facts`（阻断）→ lint（只报告）→ `check:web`（阻断）。三套集合不一致。oxlint 的 `correctness` 为 warn，warning 退出码为 0。GitHub Actions 的远程开关与 yaml 定义是分层事实（§4 第 4 项已核实），不再当作未知；**门禁以本地 `npm run check` 为准，本波不改 CI yaml**。

**P11 D260 与政策表冲突。** 对照基线：`WORK_KIND_POLICIES.assignment.canSpawnSubagent === true`，注释表仍写「能」；`test/work-kind.test.ts` 断言该值为 `true`。运行时闸门是 `session-kind`（父会话只能是主对话），调研报告称该字段在生产路径上未被读作闸门（引用只落在 `work-kind.ts` 与其测试，实施前再扫一次）。测试正在锁死过时格。改该字段时的含义见第 2 批与 EG-11：`false` 只表示执行会话（任务会话）里不能再开分身，不表示禁止从主对话给该工单开分身；本批不要把它接到新的生产闸门上。

**P12 UI：原语已有但未成为标准，词表分叉，失败不可见，设置路由不同源。** 来自 UI 设计报告（完整版），实施前对照基线核对调用次数：`copy/status.ts` 自称状态词唯一来源，工作详情的 `HandoffStatusBadge` / `handoffDescribe.ts` 另写「执行中 / 执行失败 / 已中止」。审批提交失败只 `console.error`；工作详情轨迹初始加载失败被吞成空列表。`ui/Sheet.tsx` 对照基线无业务调用方（死原语）。`ui/Button` / `DialogShell` 调用面窄，旁边继续手写。设置路由 `SETTINGS_TABS` 含 `memory`，设置 UI 没有对应页签（记忆走 `MemoryManagerModal`），`#/settings/memory` 会落到 `DataTab`。代码块多处写死深色 `#191816` / `#22201d` / `#181816`。工作卡、决定卡、审批卡语义不同，只该收 chrome，不该合成一张通用卡。

**其它已知熵：** `PluginServices` 过大、`extension-host.ts` / `extension-authoring.ts` 体量——这些进入第 9 批之后的 Deep Module 小批，且必须先有 import 方向约束再搬代码。`db` 层反向依赖 `runtime`、`memory/distill-trace` → `plugins` 越界已收口（清零并改为阻断）。HTTP 错误形状不统一、决策索引 128 条「未知」的全面校对、整份 `ROADMAP` 阶段表的日常同步，**本波不排期，见 §6.3**。已核实的具体索引与结构文档谎言（D238 仍标已落地但已被 D253 下线、D17 指向空号 D78、overrides 仍写已删的 `migrate-workspace-refs.mjs` 与 `web/budget.json`、`backend-structure.md` 仍写已删的 `desktop-*.ts` barrel）单列进第 0 批，不挂到第 9 批。

### 1.3 有意保留的分层与双轨（不是问题）

不要为「看起来不统一」而合并：

- 配置序列化：YAML（settings / security / environments / bot）与 JSON（mcp / plugins）并存，不为统一而合并。
- 实时通道：聊天/看板走 SSE；远程桌面走独立 WebSocket。不为统一而合并。
- `openDb()` 是常规打开权威；健康探针、升级备份只读拷、少数级联删除路径对 `DatabaseSync` 的直接使用多数有注释理由，本波不强制清零。
- 内置 `src/plugins` 与 Feature Extensions（子进程 + `extensions.db`）是两套扩展模型。
- 对内技术用语可用「工单」；模型可见文本、拒绝文案、提示词走 D228（「任务会话」等）。现行 `collab.md` 若仍引用已改掉的模型可见旧句，属于文档口径问题（第 0 批修），不是要取消双轨。
- 「排队」三词（工单 `queued`、durable submission queued、会话输入排队）文档已澄清，标识符可继续叫 queue。
- 设置域对废弃字段「静默忽略、不迁移不删除」与 D24「不留兼容层」的张力，已是记录在案的产品取舍，逐项判断，不搞一刀切。
- 安全档位预设（strict / standard / open）住在 `security.yaml`（`src/domain/security.ts`），`SETTINGS` 另有可覆盖的 `security.autoMode`。这是有意拆分，本波不要把安全预设折进 `SETTINGS` 注册表。不是阻断项。

---

## 2. 目标架构

### 2.1 目标形状（结论）

一个贡献者以后应当能靠「找权威模块 + 跑本地 check」完成变更，而不必同时记住若干份过时文档和死代码路径。

- **契约**：`src/contracts/` 继续做领域与 DTO 的 SSOT。`ThreadEntry.kind` 改为穷举联合。`PlatformEvent['type']` 是全局 SSE 事件的唯一源；文档由测试或脚本对拍；前端 listener 穷举，缺 case 则 `tsc` 红。会话流事件 typenames 不进入 `PlatformEvent`。
- **状态所有权**：已读水线服务端权威，浏览器只做快缓存。工单账本七态与 API 六态保持分层。终态四值只有一处 `as const`，类型与 `Set` 由它派生。回执写入只走 Outbox；合批调度代码从树里消失（政策函数迁走后）。设置继续走 `SETTINGS`；压缩阈值本波仍例外。
- **配置**：数据目录与展示用端口一律经过 `resolveDataDir` / `PATHS` / `DEFAULTS.port`。手写 `homedir + '.pi-bot'` 只允许出现在 `resolveDataDir` 的定义处。`upgrade-backup` 等必须分享**同一套测试守卫**，但不得被迫吃下 `config.ts` 的模块级副作用。
- **模块边界**：`WorkDeps` 住在中性模块，切断与 `work-subagent` 的 type 环。停止原语从 `work-stop-all.ts`（或同层）直接导出，不再经 `work.ts` 跳转。`resolveRemoteEnvironment` 住在已有的 `src/domain/environments.ts`。receipt 的生命周期纯函数与 store 类型不再双向引用。前端用 `sessionReset.ts`（或同等中性模块）打断 `auth` ↔ `subagentsFetch`。
- **前端 UI**：状态词一个词表、两种外观。失败必须可见（审批提交、handoff 轨迹加载）。语义 token（含代码表面）为色值 SSOT。`Button` 为默认 CTA；弹窗分确认层与工作台层；激活 `Sheet`；Settings / Handoff **禁止**塞进默认 `max-w-lg` 的 `DialogShell`。设置 hash 与可见页签同一源，`#/settings/memory` 不得掉进数据页。
- **门禁**：唯一权威是本地 `npm run check`。它包含现有步骤，并接入 `decisions-index --check`、`check-docs-links`、test `tsc`。AGENTS、开发文档与钩子说明与这个配方对齐；钩子可以是更快子集，但说明必须与真实命令一致。误伤面小的可执行规则提前：库内禁 `console.*`、测试禁写死 `../web/src` 放进第 1 批（先 report-only，若基线已为零可立即阻断）；`type="password"` / SecretInput 白名单赶在第 8 批 UI 之前或当批开头做。import 分层在第 1 批先做基线扫描；完整分层与把稳定接线从 `readWebSource` 迁到 `web-ast` 仍留第 9 批。前端验收构建只走 `check:web` 的临时 `--outDir`，禁止用 `build:web` 覆盖正在用的 `public/`。

### 2.2 写路径与模块边界（目标）

```
contracts  ──►  domain（纯领域：settings / environments / session 规则的非运行时部分）
                 │
                 ▼
              runtime（WorkService、Outbox、会话、EventBus）
                 │
                 ▼
              routes / plugins / cli     （plugins 不反向被 runtime 值导入）
                 │
                 ▼
              web（types 再导出 contracts；API 经 client；sessionReset 为登出副作用单点）
```

- 回执：`applyWithReceipt` 与 `enqueueReceipt` 仍是同一 SAVEPOINT 的写权威；巡检只冲 Outbox。
- 工单状态：`applyWorkStatus` 仍是迁移权威；终态集合从单一常量推导。
- 数据目录：所有 CLI、daemon、doctor、logs、rollback-check、upgrade-backup、`/api/system/version` 走同一解析函数。
- 文档中的库清单与 schema 版本以代码为准，并由第 0 批改写；SSE 事件表由第 7 批对拍，避免手写再漂。

### 2.3 被否定的替代方案及理由

| 被否定的做法 | 理由 |
| --- | --- |
| 一次性重写 `Platform` 或拆 `WorkService` | Platform 仍是大转发面，Work 簇体量大、测试面宽。一次性重写无法证明行为不变，违反 Deep Modules「先收口再扩公共面」与可验证递进。本波只做 `WorkDeps` 抽离、终态收口、stop-all 直出。 |
| 合并 `TaskStatus` 与 `WorkItemStatus` | D151 有意分层：`skipped` 只属于账本/定时，不能出现在 `BoardTask.status`。合并会把 API 看板与库内第七态缠在一起，属于合并语义不同的概念。 |
| 重新实现回执合批 | D249/D258 已取消延迟合批，Outbox 是写权威。合批调度是死代码。再实现一套是 Accumulation，且会与直投契约冲突。 |
| 为迁就旧文档删除服务端已读水线表 | 代码已是服务端权威，多端 SSE `read` 依赖它。删表是用错误文档覆盖正确实现。只改文档。 |
| 再引入 IndexedDB（或其它持久层）做聊天缓存 | D264 刚把持久缓存拆掉，墓碑与迟到 snapshot 约束以内存 LRU 为前提。再引入会把已关闭的正确性漏洞请回来。 |
| 把 Settings / Handoff 塞进 `DialogShell` | 二者是工作台级 overlay（设置 13 页签、工作详情滚动与「加载更早」），默认确认框（`max-w-lg`）装不下。只抽共用 Overlay / 安全区 / 动效，外壳保持独立。 |
| 合并 `cleanUserMessageText` 与 `cleanMessageText` | 语义不同。合并会悄悄改变用户可见文本或入库文本。 |
| 改 bind / 上传鉴权模型 / 密码政策 | 已记录的安全取舍。本波只把文档写成与现行叠加行为一致。 |
| 仅为统一而合并 YAML+JSON，或合并 SSE 与独立 WebSocket | 协议与生命周期不同，统一没有行为收益，只有回归成本。 |
| 先改 GitHub CI，或立刻 `oxlint --deny-warnings` | 仓库约定门禁以本地 `check` 为准。GitHub Actions 工作流 `CI` 远程为 `disabled_manually`，yaml 触发器仍在，本波不改 yaml、不擅自启用。warning 基线未统计，立刻 deny 会把无关噪音变成阻断。 |
| 无行为改变的目录重排（例如只把 `src/runtime` 按前缀建子目录） | 违反 Deletion Test 与 Locality：搬迁本身不删重复、不减少调用方知识，却全面改 import、放大冲突面。先有分层 lint，再在第 9 批按运行时边界、带着探针搬。 |

---

## 3. 分批实施计划

批次按依赖排列：先让文档不再说谎，再让门禁接住新约束，再改运行时核心（终态、D260、回执、数据目录），然后切环，再做可执行契约（SSE / kind），然后 UI，最后才启动分层 lint 与 Deep Module 拆分。

**不要跳批把第 9 批的搬家做进第 2–6 批。** 每批只打自己的 Deletion Test 与验收。涉及界面的批次需做体验复看；所有代码批次需按 §3.0 验收。是否合并由仓库维护者决定。

### 3.0 所有批次共用的验收、回滚与 Deletion Test

**合入前（每一批，含纯文档批）：** 在真实 git 工作副本上跑全量 `npm run check`（第 1 批起，`check` 的内涵按该批落地后的配方）。本文撰写时**未**跑该命令。

**前端构建：** 只用 `npm run check:web`（其脚本把 vite `--outDir` 指到临时目录）。**禁止**用 `npm run build:web` 或默认 `vite build` 验收，以免清空仓库 `public/`。若需 `smoke:web`，注意它在缺少 `public/index.html` 时会先跑默认构建（来自测试盘点）；不要在共用工作区无保护地跑。

**代码批次（第 2 批起）必跑探针**（即使本批看起来「只改后端常量」）：

- `test/transcript-switch-loading.test.ts`
- `test/web-lost-reply.test.ts`
- `test/web-transcript-topic-boundary.test.ts`
- `test/sse-incremental-and-ondemand.test.ts`
- `test/uploads-delete.test.ts`
- `test/web-sse-resume.test.ts`

按改动范围附加：`shared-contracts`、`prompt-snapshot`、`log-context`，以及该批「相关测试」栏列出的文件。

**第 7 批或更早（只要开始动 SSE / 列表合并 / 工作详情）：** 补上并此后每批必跑「已展开的工具结果 / 工单或分身详情正文，在 snapshot 或 entries 刷新后仍保留展开态与已加载正文」的探针。测试盘点确认基线**没有**与思考正文 `mergeEntries` 对等的这类测试。该探针本身可在第 7 批落地前先作为独立测试 PR 合入（更稳），但不得晚于第 7 批。

**墓碑直接单测与前端附件缓存失效：** 给 `live-view-tombstones.ts`（或同等）过滤函数补直接单测；并契约测试「墓碑或全量回退后，前端不得残留旧预览 / 缩略图 / blob URL」。截止不得晚于第 7 批 SSE 对拍，或本波第一次改附件投影之时，以较早者为准。该探针一旦落地，此后相关批次必跑。

**不能只靠现有单测、需在合并前按风险补强的场景**（来自测试盘点，不强制本波引入 Playwright）：真 UI 快速切换且 SSE/GET 乱序、已展开详情被刷新、删附件后预览/缩略图/重连（上款已规定截止批次）、Reset 后向前翻页、合并前由维护者跑 `test:empty-home`。`smoke:web` 可选，但须避开覆盖正在用的 `public/`。

**Deletion Test（每个新抽象、每个新文件必须书面回答，写在该批 PR 说明里）：**

1. 它让我们**删掉**哪一段旧实现、旧字面量、旧再导出或旧测试？
2. 旧实现在哪一次提交删除（本批还是「一个弃用周期之后」）？
3. 若答不出「删除什么」，就不要加这个抽象——改现有权威模块，或只改文档。

**回滚默认策略：** 每批一个（或一组紧密）PR，保持可 `git revert`。不在同一 PR 混入无关重构。不改 schema 版本、不改备份名单（除非某批先完成 §4 第 3 项确认并单独授权）。废弃别名期间保留转发，删除死代码前用 `rg` 证明生产调用为零。

---

### 第 0 批 — 文档口径对齐（不改备份行为）

- **范围声明**：**本 PR（#550）是本波集成分支。** 第 0 批及后续批次以单独 commit 叠入本分支，不另开 PR；master 仍等仓库维护者明确说合再合并。本批下列清单是本批工作范围。
- **目标**：让现行架构文档与代码一致，消除会误导后续重构的谎言。不改运行时行为，不改备份目标，不改 CI yaml。
- **对应准则**：SSOT（文档向代码对齐）、Enforceable Architecture 的前置（先有真话，第 1 / 7 批再加对拍）。
- **触及的文件 / 模块**（实施前以 `rg` 再扫一遍，下表是对照基线与盘点的起点）：
  - `docs/architecture/backend-structure.md`（已读水线第 126 行；三库表述；SSE 表可先加「以 `PlatformEvent` 为准、完整对拍见治理方案第 7 批」的指向，避免本批手补后再漂；仍写已删的 `desktop-*.ts` barrel，实现只在 `src/runtime/desktop/`，一并改口）
  - `docs/architecture/data-model.md`（四库；`extensions.db`；`.browser-sessions.db` 完整路径为 `<data>/secrets/.browser-sessions.db`，仍是辅助库、不计入核心四库；`BOT_DB_SCHEMA_VERSION` 历史切点须标明「当时为 2」，现行以 `src/db/schema.ts` 为准，现为 10）
  - `docs/architecture/README.md`（「三库」索引改为四库；加入本文合入后的条目）
  - `docs/backups.md`、根 `README.md` 中每日备份「三库」表述（每日实际四库；升级备份三份及代码注释中「把 `memory.db` 当可重建索引」的有意省略照实写，并注明是否纳入升级备份仍待仓库维护者授权，不写成已经压过该注释）
  - `docs/architecture/collab.md`：过时的模型可见拒绝文案须改引现行整句「任务 #${task.id} 的任务会话还没建好，稍后再试。」（对照基线 `work.ts` 约 L431）；不要再要求「工单会话还没建好」。顺手把 `executionConversationId` 的定位改为定义在 `src/contracts/work.ts`（约 L122），`domain/types.ts` 只是再导出。不改决策原文。
  - `AGENTS.md`：已读水线口径；uploads「URL 无鉴权」改为与 D236 叠加后的真实行为（默认关密码时仍靠不可猜测的 `storedName`；**启用实例密码后**该 GET 走 `authGuard`，与其它 `/api/*` 一样，豁免名单不含 uploads）
  - 其它仍写死 schema=5 的现行文档（如 `backend-structure.md`；`docs/specs/refactor-v2-plan.md` 若作为历史方案保留，加一句「冻结值，非现行」即可，不必把方案书改写成现行手册）
  - 决策索引已核实的具体谎言（必要）：D238 仍标「已落地」但功能已被 D253 下线，应标为已被 D253 取代；D17 指向空号 D78，在编号异常处写清「被引用但无标题」；`status-overrides.json` 仍写已删的 `scripts/migrate-workspace-refs.mjs`（现行是 `.ts`）与 `web/budget.json` / `web/scripts/budget.mjs`。改完跑 `node scripts/decisions-index.mjs`。128 条「未知」的全面校对仍留本波窗外。
  - （可选顺手）`docs/ROADMAP.md` 开篇「当前主线」版本与索引进度各改一句，与现行发版对齐（package `0.38.18`、INDEX 最大 D266），并注明以 `package.json` / INDEX 为准。不重写整份阶段表。
- **步骤**：
  1. 按上表逐条改现行文档，不改 `docs/archive/` 决策原文。
  2. 把本文合入 `docs/specs/entropy-governance.md`，并在 `docs/README.md`、`docs/specs/README.md`、architecture README、AGENTS 地图各加一行（#550 初稿已加地图链接；本批完成其余口径对齐）。
  3. 备份文档写清两套名单：**每日** `bot.db` / `memory.db` / `runtime.db` / `extensions.db`；**升级** `bot.db` / `runtime.db` / `extensions.db`（代码注释视 `memory.db` 为可重建索引，这是有意省略）。倾向纳入的讨论留在 §4 第 3 项，等仓库维护者授权；不改 `BACKUP_TARGETS`。
  4. 修正上列决策索引具体谎言，并跑 `node scripts/decisions-index.mjs`（不要手改 `INDEX.md`）。
  5. 把 CI 相关文档改成与 §4 第 4 项已核实的分层事实一致，仍不改 yaml。
  6. （可选）ROADMAP 开篇版本与索引进度各改一句。
- **迁移范围**：仅文档与地图链接。无数据迁移。
- **删除清单**：删除或改写「服务端不存已读水线」「只有三库」「uploads URL 无鉴权」（作为无条件陈述）等过时句子。不删服务端水线表，不删 `extensions.db`，不删升级备份注释。
- **测试 / 验证**：本批无行为变化。若第 1 批尚未接入 `check-docs-links`，至少手跑 `node scripts/check-docs-links.mjs`（来自测试盘点的路径）。与 §3.0 相同：合入前（含纯文档批）须在真实 git 工作副本上跑全量 `npm run check`。**不得**用本批结果回溯声称「盘点时 SHA 已绿」。
- **风险与回滚**：把历史方案书里的数字改成现行值，可能让「当时决定」难读——历史数字保留并标明时间。回滚即还原文档 PR。
- **任务闭环**：无旧实现可删。Deletion Test：本批不加新抽象。
- **不阻塞**：§4 其余未确认项不阻塞本批。CI 远程状态已核实（§4 第 4 项），本批按该分层事实改文档口吻，仍不改 yaml、不擅自启用。

---

### 第 1 批 — 本地 check 接入缺检查，对齐文档与钩子（不改 CI yaml）

- **目标**：本地 `npm run check` 成为唯一门禁配方，并真正跑到已经存在、但未接入的检查；根测试得到独立 `tsc`；AGENTS / 开发文档与钩子说明与真实命令对齐（允许钩子是更快子集，不得写成「等于 check」却漏步）。
- **对应准则**：Enforceable Architecture、SSOT（门禁配方）。
- **触及的文件 / 模块**：
  - `package.json` 的 `check` 脚本
  - 新建（或现有脚本接好）`check:decisions-index`、`check:docs-links`、`check:test-types`（名称可调整，职责不可少）
  - 新增 `tsconfig.test.json`（或 project reference）：覆盖 `test/`，避免与根 `rootDir: ./src` 冲突
  - `AGENTS.md` 单 PR 公式（补上已存在的 `check:rg`，以及本批新步骤）
  - `docs/ops/dev-workflow.md`、`README.md`、`docs/architecture/backend-structure.md` 中互相矛盾的 check 列表（测试盘点：同一 `dev-workflow.md` 内部也有两套写法，以 `package.json` 落地后的 `check` 为准全部改齐）
  - `.githooks/pre-commit`、`.githooks/pre-push` 及描述它们的文档：钩子可以是 `check` 的更快子集，但**必须写明子集内容**，不得再写成「等于 check」却漏步
  - 误伤面小的可执行规则（本批接入，先 report-only）：库代码（`src/**`，排除 `src/cli/**` 与 `src/log.ts`）禁 `console.*`；测试禁止写死 `../web/src` 运行时路径（type-only 除外，应走 `test/helpers/web.ts`）
  - import 分层的**基线扫描**脚本或报告（完整分层规则与 `readWebSource`→`web-ast` 仍留第 9 批）
- **步骤**：
  1. 先在该 SHA 上单独跑 `decisions-index.mjs --check`、`check-docs-links.mjs`，以及 `tsc -p tsconfig.test.json --noEmit`，把错误数记入 PR 说明（本方案撰写时未跑，不臆造数量）。
  2. 若 test `tsc` 错误面很大：本批先合入 tsconfig 与脚本，把现有错误列成允许清单或先修明显损坏的测试类型，**再**让 `check` 阻断。不得为凑绿削弱 `src/` 的 strict，也不得把测试语义改掉只为过类型。
  3. 将上述检查接到 `npm run check`，顺序建议：`deploy-facts`、`rg`、`decisions-index --check`、`check-docs-links`、根 `typecheck`、test `tsc`、`check:web`、`lint`、`npm test`（若决策索引检查在文档 PR 频繁改 INDEX 生成结果，保持「不手改 INDEX、改历史后重跑生成器」的既有约定）。
  4. 对齐 AGENTS 与 dev-workflow / README。钩子：至少在文档中列出真实命令；建议 pre-push 增加 `check:rg`（本地 `check` 已要求 rg ≥ 14）。**不要**把 pre-commit 扩成全量 `check`（测试盘点：现有 pre-commit 已约数分钟）。不要改 `.github/workflows/ci.yml`。把 CI 相关文档改成与 §4 第 4 项已核实的分层事实一致（远程手动停用、yaml 定义仍在、本波不改 yaml）。
  5. **不要**上 oxlint `--deny-warnings`。可在 PR 说明里附一次 warning 计数，作为后续基线，不当门禁。
  6. 接入库内禁 `console.*`、测试禁写死 `../web/src` 运行时路径：先 report-only；若基线扫描已为零违规，可立即阻断。把 import 分层的基线扫描结果记入 PR 说明，本批不把完整分层规则改为阻断。
  7. SecretInput / `type="password"` AST 白名单（仅登录页 + SecretInput 回退）宜在本批或第 8 批开头落地，**不得晚于第 8 批 UI 收口开工**。不要等到第 9 批才上。
- **迁移范围**：工具链与文档。无运行时行为变化。无数据迁移。
- **删除清单**：删除文档里「typecheck 覆盖 test/」却与 tsconfig 不符的夸大句（在 test tsc 真正接入之后，改成新的真实覆盖）。删除「每个 PR 都跑 CI」这类与远程开关不符的断言，改为 §4 第 4 项的分层事实；不要再并列两种互搏说法。
- **测试 / 验证**：全量 `npm run check` 必须在本批结束后定义下变绿（若本批第一次接入 test tsc，以「错误已清或已有明确豁免计划」为完成定义）。抽查：故意弄脏 `INDEX.md` 或断一个文档相对链接，`check` 应非零。
- **风险与回滚**：test tsc 可能暴露大量历史类型债，阻塞所有后续 PR。缓解：分两步合入（先报告、再阻断），或极小范围的测试类型修补。回滚：把 `check` 脚本还原，保留 tsconfig 文件亦可。`check:deploy-facts` 在无 `.git` 的 tarball 目录会失败（测试盘点），验收必须在 git 仓库内做。
- **任务闭环 / Deletion Test**：本批几乎不新增运行时抽象。新 tsconfig 删除的是「文档说谎、测试类型漂移无人抓」的状态，不是一段代码。
- **依赖**：可与第 0 批前后排列，但第 0 批的链接改动在本批接入 `check-docs-links` 之后更稳。建议先 0 后 1，或同一开发周期内连续合入。

---

### 第 2 批 — 终态常量收口 + D260 政策 / 测试对齐

- **目标**：终态四值只留一处 `as const`；类型与集合由它派生。`WORK_KIND_POLICIES.assignment.canSpawnSubagent` 不得再为 `true` 并被测试锁死，与 D260 一致。
- **对应准则**：SSOT、Canonical Implementation、Enforceable Architecture（用推导测试锁住集合）、Deletion over Accumulation。
- **触及的文件 / 模块**（对照基线起点）：
  - 新增或选定一处中性定义，优先靠近 `WorkItemStatus`（例如 `src/db/work-items-map.ts` 或 `src/contracts/work.ts` 旁的运行时常量模块）。若放进 `contracts/`，须遵守 contracts 无运行时依赖的既有纯度测试。
  - 删除并改为再导出或直接改用该常量：`work.ts` 的 `TERMINAL_TASK_STATUSES`、`parent-terminal.ts` 的 `TERMINAL_PARENT`、`work-receipts.ts` 的 `WORK_TERMINAL_STATUSES`、`retention-trash.ts` 的 `TERMINAL_STATUSES`、`work-task-types.ts` 的 `WorkTerminalStatus`。
  - `src/runtime/work-kind.ts` 政策表与注释表；`test/work-kind.test.ts`。
  - 实施前再 `rg canSpawnSubagent`、`rg TERMINAL_` 确认无遗漏。
- **步骤**：
  1. 定义例如 `WORK_TERMINAL_STATUSES = ['completed', 'failed', 'cancelled', 'timeout'] as const`，`type WorkTerminalStatus = (typeof WORK_TERMINAL_STATUSES)[number]`，需要 `Set` 的调用方由该数组构造。选定并写死一个顺序（建议与 `work.ts` / `retention-trash` 现顺序一致），不要保留第二份顺序不同的字面量。
  2. 所有读终态的地方改用该常量；旧名字若有外部测试引用，可做本批内的再导出，并在本批结束时删除再导出（能删就删，不必刻意留弃用周期）。
  3. 补测试：从 `WorkItemStatus` 推导终态集合（不含 `queued` / `running` / `skipped`），与该 `as const` 对拍。
  4. D260：将 `assignment.canSpawnSubagent` 改为 `false`，修正 `work-kind.ts` 注释表「能否再开分身」一行，并写清字段含义。该字段定义是「能否在这一轮里再开分身」：`false` **只表示执行会话（任务会话）里不能再开分身**（D260），**不表示禁止从主对话给该工单开分身**。目前生产闸门并未读取该字段，改布尔值不会立刻改变拒绝行为。本批不要把它接到新的生产闸门上。测试改为断言 `false`。实施前保留 `rg canSpawnSubagent`，确认闸门仍是 `session-kind`（若确认仍无生产读取，保留字段作为文档化政策锁是可接受的；**禁止**再写断言 `true` 的测试）。不要在本批重新设计政策表结构。
- **迁移范围**：常量与一处政策布尔值。无数据迁移，无 API 形状变化。运行时派单禁令本已由 `session-kind` 执行；本批对齐的是政策表、注释与测试，在不把该字段接到新闸门的前提下，不应改变已拒绝或仍允许的请求（主对话给工单开分身的路径须保持可走）。
- **删除清单**：四（五）处手写终态字面量；政策注释中与「任务会话里不能再开分身」相反的「能」（不要改成「assignment 一律不许有分身」）；`work-kind.test.ts` 中 `canSpawnSubagent === true` 的断言。
- **测试 / 验证**：§3.0 探针；`test/work-status*.ts`、`test/work-items-*.ts`、`stop-all*`、`retention-*`（来自开发盘点的建议名，实施前 `ls test/` 核对）；`test/work-kind.test.ts`；既有 `session-kind` 扫描测试必须仍红于违规前缀判断。相关提示词 / 拒绝文案测试若触及「不能在任务会话开分身」，应仍绿。
- **风险与回滚**：改 `Set` 与数组的包含判断时注意只读类型与 `BoardTask['status']`（无 `skipped`）的赋值兼容。D260 字段改 `false` 若存在未扫到的读取点，可能改变那条支路——故本批必须先 `rg`。回滚该 PR 即可。
- **任务闭环 / Deletion Test**：新常量模块（若新建文件）必须同时删掉旧字面量，不允许「新旧并存一个周期」却两边都手写。`WorkTerminalStatus` 改为派生类型，删除重复的 `Extract<…>` 手写成员列表（派生本身可保留）。
- **依赖**：不依赖第 1 批才能改代码，但合入前的 `check` 应使用当时已经落地的配方。建议在第 1 批之后，以便 test tsc 能抓住未改完的字面量。

---

### 第 3 批 — 删除回执死合批，迁出 `isMergeable`；别名弃用一个周期

- **目标**：Outbox 作为唯一写权威在目录结构上名实相符。活着的政策函数迁走；死合批调度函数及专门测例删除；`flushReceiptBatches` 保留弃用别名一个发布周期；遗留迁移暂不删。
- **对应准则**：Canonical Implementation、Deletion over Accumulation、Locality of Change。
- **触及的文件 / 模块**（对照基线起点）：
  - `src/runtime/delivery-batch.ts`（`isMergeable`、`bucketReceipts`、`batchFlushAt`、`BATCH_WINDOW_MS` / `BATCH_MAX_MS`）
  - `src/runtime/delivery-ledger.ts`（`receiptForMerge` 使用 `isMergeable`）
  - `src/runtime/work-runtime.ts`、`src/runtime/platform.ts` 的 `flushReceiptBatches` 转发
  - `src/runtime/receipt-outbox-store.ts` 的 `migrateLegacyReceiptsToOutbox`、`src/runtime/work-items-boot.ts` 的启动调用——**保留**
  - `test/delivery-batch.test.ts`、`test/delivery-batch-flush.test.ts`（删除前先读：只测死调度的用例删；测 `isMergeable` 政策的用例迁走）
  - 仍调用 `flushReceiptBatches` 的测试（开发盘点：`test/receipt-issue512|518|519`）可在本批改为 `flushPendingOnce`，或暂时继续走弃用别名（本周期内两种都可以，下周期删别名前必须改完）
- **步骤**：
  1. 把 `isMergeable` 与政策表迁到 `delivery-ledger.ts`，或一个无调度职责的纯政策模块（例如 `receipt-merge-policy.ts`）。`receiptForMerge` 行为必须保持不变。
  2. 用 `rg` 证明 `bucketReceipts` / `batchFlushAt` / `BATCH_WINDOW_MS` / `BATCH_MAX_MS` 在 `src/` 无生产调用后删除它们。
  3. 给 `flushReceiptBatches` 加 deprecated 注释：等价于 `flushPendingOnce()`，计划在「本批合入后的下一个正式发布版本」删除。Platform / WorkRuntime 继续转发一个周期。
  4. **不删** `migrateLegacyReceiptsToOutbox` 与 `legacy_copies_json` 路径。删除条件见 §4 第 1 项。
  5. 补回归：`isMergeable` 迁走后，`receiptForMerge` 的合并/不合并矩阵与迁前一致。
- **迁移范围**：仅代码与测试。无数据库迁移，无 Outbox schema 变更。
- **删除清单**：死合批调度函数与只为其存在的测试；`delivery-batch.ts` 若在迁出政策后变为空壳则删文件。不删 Outbox、不删 ledger、不删遗留迁移。
- **测试 / 验证**：§3.0 探针；开发盘点建议：`delivery-ledger`、`immediate-work-receipt`、`receipt-outbox-*`、`receipt-issue*`、`receipt-state-*`（实施前核对文件名）。全量 `check`。
- **风险与回滚**：误删仍被测试或仓库外脚本依赖的符号。缓解：别名留一个发布周期；§4 第 2 项确认前不删 `flushReceiptBatches`。回滚该 PR。禁止在回滚或「修复」中重新实现合批窗口。
- **任务闭环 / Deletion Test**：政策模块只有在 `delivery-batch.ts` 的调度部分被删除时才允许新增。若只搬家不删除调度函数，本批不算完成。弃用别名的删除时间：本批合入所在版本的**下一个**正式版本，且 §4 第 2 项已确认无仓库外依赖、仓库内测试已改调 `flushPendingOnce`。
- **依赖**：建议在第 2 批之后（终态集合若被 `isMergeable` 间接使用，应先单一化）。不依赖第 4–6 批。

---

### 第 4 批 — 数据目录与端口的单一读取口

- **目标**：CLI、daemon、logs、doctor、rollback-check、upgrade-backup、`GET /api/system/version` 一律使用权威的 `resolveDataDir` / `PATHS` / `DEFAULTS.port`（或其无副作用等价物）。`PI_BOT_TEST=1` 守卫不被绕过。
- **对应准则**：SSOT、Canonical Implementation、Enforceable Architecture（对拍测试锁守卫）。
- **触及的文件 / 模块**（对照基线已列出的手写点）：
  - `src/config.ts` 的 `resolveDataDir`、`DATA_DIR`、`PATHS`、`DEFAULTS.port`
  - `src/server.ts`（version 接口约第 277–278 行）
  - `src/cli/index.ts`、`daemon.ts`、`logs.ts`、`doctor.ts`（手写默认链在 `doctor.ts` 约 L192：`options?.dataDir ?? process.env.PI_BOT_DATA ?? path.join(os.homedir(), '.pi-bot')`）
  - `src/cli/rollback-check.ts` 的 `resolveRollbackDataDir`
  - `src/cli/upgrade-backup.ts` 自己的 `resolveDataDir`（第 91–96 行；该文件注释写明只读打开要避开 `config.ts` import）
  - `scripts/strip-memory-meta.mjs`（对照基线也手写了同一默认链；纳入本批删除条件，除非脚本明确声明不在测试守卫范围内——即便如此，生产默认仍应与 `resolveDataDir` 一致）
- **步骤**：
  1. **先处理副作用**：`config.ts` 在模块加载时执行 `export const DATA_DIR = resolveDataDir()`。`upgrade-backup.ts` / 只读升级路径有意不 import 该模块。本批第一步应把 `resolveDataDir`（以及纯函数式的 port 默认读取，若需要）抽到**无模块级副作用**的小文件（例如 `src/config-data-dir.ts`）。`config.ts` 继续导出 `PATHS` / `DATA_DIR`，内部改调该函数。这不是「环境变量登记表」，登记表仍后续。
  2. 所有手写默认链改为调用该函数。允许保留「显式 `--data` / `options.dataDir` 优先」的参数，但回落到环境变量与 `~/.pi-bot` 时必须走同一守卫。
  3. `version` 接口的 `dataDir` 与 `port` 分别来自 `resolveDataDir()`（或 `PATHS.data`）与 `DEFAULTS.port`，不要再本地 `Number(process.env.PI_BOT_PORT ?? 3210)`。
  4. 补对拍测试：生产默认与 `resolveDataDir` 一致；`PI_BOT_TEST=1` 且 `PI_BOT_DATA` 为空或指向 `~/.pi-bot`（及其子路径）时，CLI / version / upgrade-backup 解析必须失败或拒绝，不得悄悄落进家目录。注意：`test/cli-doctor.test.ts` 里出现的 `homedir + '.pi-bot'` **主要是在测 import `config.js` 的守卫**，不是另一套默认链；手写默认链在 `doctor.ts` L192。本批不要误改该测试的期望，只改 `doctor.ts` 的解析路径并让既有守卫测试继续锁住 `resolveDataDir`。
- **迁移范围**：解析路径与测试。不改默认端口数值（对照基线默认 3210），不改数据目录布局，不改备份目标。
- **删除清单**：各文件本地的 `resolveDataDir` / `resolveRollbackDataDir` 与手写 `path.join(os.homedir(), '.pi-bot')`。**删除条件（本批完成定义）：** `rg` 在 `src/` 与 `scripts/` 中，`homedir()` 与 `'.pi-bot'` 的组合**仅剩**权威 `resolveDataDir` 的定义处。测试文件里作为「期望生产路径」的字符串可以保留；尤其不要为了「测试里不能出现该字符串」而改掉 `test/cli-doctor.test.ts` 对 `config.js` 守卫的既有期望。
- **测试 / 验证**：§3.0 探针；新建或扩展的 CLI / version / 守卫对拍；既有 doctor / upgrade-guard / rollback-check 测试。全量 `check`。
- **风险与回滚**：upgrade-backup 若误 import `config.ts`，可能在不该解析数据目录的上下文触发 FATAL 或读到错误目录。缓解即第 1 步的无副作用模块。doctor 的 `options.dataDir` 覆盖语义必须保留。回滚该 PR。
- **任务闭环 / Deletion Test**：无副作用小模块只有在本地副本函数被删除、守卫测试锁住之后才算通过。不允许 `config.resolveDataDir` 与 `upgrade-backup.resolveDataDir` 长期并存。
- **依赖**：不依赖第 2–3 批。可与它们并行，但不要与第 3 批挤在同一个「大扫除」PR。

---

### 第 5 批 — 抽取 `WorkDeps` 切断 type 环；stop-all 直出

- **目标**：`WorkDeps` 离开 `work.ts`，落到中性模块，切断 `work.ts` ↔ `work-subagent`（及其它 work-*）的 type/值环。停止相关符号从原语模块直接导出。顺手改正 `WorkItemRow.status` 的冗余并集。本波**不**拆 `WorkService`、**不**重写 `Platform`。
- **对应准则**：高内聚低耦合、Locality of Change、Deletion over Accumulation。
- **触及的文件 / 模块**（对照基线起点）：
  - `src/runtime/work.ts`（`WorkDeps` 约第 111 行；对 `work-stop-all` 的再导出约第 68–80 行）
  - `work-stop-all.ts`、`work-reconcile.ts`、`work-subagent.ts`、`stop-all.ts`
  - `plugins/bot-comm.ts`（从 `work.js` 取 `stopAllMessage`）
  - `src/db/work-items-read.ts` 第 91 行 `status: WorkItemStatus`（冗余并集已不在）
  - 其它 `import type { WorkDeps } from './work.js'` 的调用方（实施前 `rg`）
- **步骤**：
  1. 把 `WorkDeps` 接口迁到中性模块（例如 `work-deps.ts`），该模块不得值导入 `work-subagent.ts` / `work.ts`。调用方改 type import。用 import 图或 `madge`（若用）确认 `work.ts` → `work-subagent` 的值导入不再与反向 type 导入构成环。
  2. `stopAllMessage`、`toStopAllTask`、`toStopAllSubagent` 以及经 `work.ts` 再导出的 `StopAll*` 类型，改为从 `work-stop-all.ts`（类型与纯函数的家）直接导出。`stop-all.ts` 与 `bot-comm.ts` 改 import。`work.ts` 上的再导出本批删除（或若测试大量写 `from '../src/runtime/work.js'`，允许保留**一层**再导出，但新代码不得再经此跳转；能改完测试与调用方则删）。
  3. `WorkItemRow.status` 改为 `WorkItemStatus`。实施前搜 typings / 文档是否依赖显式并集写法（§4 第 10 项）。若仅仓库内注释承认「并集已冗余」，直接改；若发现外部声明文件依赖该写法，再留一个周期的类型别名。
- **迁移范围**：类型位置与 import。无行为变化是本批的成功标准。
- **删除清单**：`work.ts` 内的 `WorkDeps` 定义；不必要的 stop-all 再导出；`WorkItemRow.status` 上的 `| 'skipped'`。
- **测试 / 验证**：§3.0 探针；`work-status`、`work-items-read` / `mutate`、`stop-all*`、`retention-*`（开发盘点建议，实施前核对）。全量 `check` 与根 `tsc` 必须抓住残留环（若第 9 批前还没有分层 lint，至少用一次依赖扫描写在 PR 里）。
- **风险与回滚**：抽 `WorkDeps` 时若把不该公开的运行时依赖带进中性模块，会制造新环。中性模块只应包含接口与必要的 type-only import。改冗余并集的风险低。回滚该 PR。
- **任务闭环 / Deletion Test**：`work-deps.ts` 只有在 `work.ts` 不再定义该接口、环被切断时通过。禁止再包一层「WorkServiceFacade」而不删任何调用方知识。stop-all 直出必须减少跳转，而不是增加第三个入口。
- **依赖**：建议在第 2 批之后（终态与 work 簇同时改时冲突多）。不依赖第 3–4 批。

---

### 第 6 批 — `sessionReset` 切环；`resolveRemoteEnvironment` 迁层；切断 receipt store / lifecycle 环

- **目标**：去掉三处已点名的环或跨层值导入，且不扩大重构面。
- **对应准则**：高内聚低耦合、Deletion over Accumulation、Deep Modules（中性模块只藏「登出要清什么 / 机器是否可用」的决策）。
- **触及的文件 / 模块**：
  - 前端：`web/src/lib/auth.ts`、`web/src/lib/subagentsFetch.ts`、`web/src/lib/api/client.ts`、`web/src/lib/api.ts`（barrel）、新建 `web/src/lib/sessionReset.ts`（名称可同等替换）
  - 后端：`src/plugins/remote-tools.ts` 的 `resolveRemoteEnvironment`；已有的 `src/domain/environments.ts`；`src/runtime/conversation-env.ts`
  - 后端：`src/runtime/receipt-outbox-store.ts`、`src/runtime/receipt-lifecycle.ts`；可能的中性类型文件（例如 `receipt-outbox-types.ts`）
- **步骤**：
  1. **前端环**：把「鉴权失败 / 登出 / 锁定时要清的在途缓存」收进 `sessionReset.ts`。`auth.ts` 与 `subagentsFetch.ts` 都只依赖它，互不 import。`subagentsFetch` 取 HTTP 客户端时改从 `api/client`（或更细的模块）取，**不要**经 `api.ts` barrel 回到 `auth`。保持 `markdownRuntime` 动态 import。用一份简短测试或依赖扫描证明值环消失。
  2. **远程环境**：把 `resolveRemoteEnvironment` 原样迁入已有的 `src/domain/environments.ts`（该文件已有 `loadEnvironments` / `getEnvironment`，对照基线，该函数只是查找 + 对停用抛错）。`remote-tools.ts` 与 `conversation-env.ts` 都从 domain 调用。`remote-tools.ts` 可保留再导出一个周期，若 `rg` 显示只有这两处调用则本批直接改完并删除再导出。不要新建第二个 `environments.ts`。
  3. **receipt 环**：把 `ReceiptOutboxRow`（或 lifecycle 真正需要的最小字段）和/或 `migrationWatchEligible` 抽到任一方都依赖的中性模块。store 与 lifecycle 不得再互相 import（type-only 也不留，以免再次滑成值导入）。行为不变：迁移观察窗、迟到落地判定与现网一致。
- **迁移范围**：符号搬家与 import。无 API、无 schema 变化。
- **删除清单**：`auth` ↔ `subagentsFetch` 的直接依赖；`conversation-env` 对 `plugins/remote-tools` 的值导入；store ↔ lifecycle 的双向 import。若 `remote-tools` 再导出已无调用方，删除再导出。
- **测试 / 验证**：§3.0 探针；前端鉴权 / 分身在途缓存相关测试（实施前按文件名搜索 `subagentsFetch`、`markAuthRequired`、锁定与登出）；远程环境 / `conversation-env` / `remote_bash` 测试；`receipt-outbox-*`、`receipt-state-*`、遗留迁移相关测试。全量 `check`。
- **风险与回滚**：`sessionReset` 若漏清某一处缓存，登出后可能串数据。必须把当前 `auth.ts` 里已有的清理调用原样迁走并列出清单。`domain/environments.ts` 已依赖 `config.js`；确认 `conversation-env` 改 import 后不会在测试里过早触发数据目录解析（通常 runtime 已经依赖 config）。回滚该 PR。
- **任务闭环 / Deletion Test**：每个新文件必须消灭一条环。只增加 `sessionReset` 却让 `auth` 仍 import `subagentsFetch`，不算完成。禁止「只在 pitfalls 写明不要再 import」作为本批的替代交付。
- **依赖**：可与第 5 批并行（前后端不同）。receipt 部分与第 3 批可能碰同一簇文件，应在第 3 批之后，避免双改 `receipt-outbox-store.ts`。

---

### 第 7 批 — SSE / `PlatformEvent` 可执行对拍；`ThreadEntry.kind` 穷举

- **目标**：`PlatformEvent['type']` 成为全局 SSE 事件的唯一源；文档由测试或脚本对拍；前端 listener 缺 case 则类型检查失败。`ThreadEntry.kind` 改为穷举联合。会话流 `connected` / `snapshot` / `entries` / `live` / `ping` **不**进入 `PlatformEvent`。
- **对应准则**：SSOT、Enforceable Architecture、Locality of Change（以后加事件只改联合类型 + 发布点 + 一个会红的 listener）。
- **触及的文件 / 模块**：
  - `src/runtime/events.ts` 的 `PlatformEvent`
  - `docs/architecture/backend-structure.md` 事件表
  - `web/src/app/useAppEvents.ts`（以及其它按事件名登记的 listener，实施前 `rg addEventListener`）
  - 可能的 `src/contracts` 再导出（注意 contracts 纯度；若 Event 类型依赖 runtime 结构，可让前端从共享类型入口引用，而不把 EventBus 推进 contracts）
  - `src/contracts/thread.ts` 的 `kind: string`；`formatThreadEntry` / `isHiddenInternalEntry`（`live-view-entries.ts`）；前端 `rowModel` / `ChatEntryRow` / `StructuredEntryRows` / `MessageRenderer` 等
  - 新建对拍测试（例如扩展 `test/global-events.test.ts`，来自开发盘点）与 kind 穷举测试
- **步骤**：
  1. 以 `PlatformEvent['type']` 生成或对拍文档表格；测试失败当文档缺项或多项。不要手写第二份事件名数组作为权威——若需要数组，从该联合类型派生（`satisfies` / 穷举映射）。
  2. 前端把 listener 收成对 `PlatformEvent['type']` 的穷举（例如满足 `Record<PlatformEvent['type'], …>` 的映射，或带 `never` 检查的 switch）。新增事件未接线则 `check:web` 的 `tsc` 变红。会话流 typenames 单独建模，不混入该映射。
  3. 收集 `ThreadEntry.kind` 的完整集合：以 `formatThreadEntry` 与写入点为准，对照 `data-model.md` 与 AGENTS 精简红线（红线可保持短，完整表只留一处：contracts 联合类型 + data-model 对拍）。隐藏 kind（如 `work-answer`、`secret-answer`、`ext-action-reply`、墓碑、wake 版 scheduled-report 等）必须进入联合，即使 UI 不渲染。把 `kind` 从 `string` 改为该联合。方向对，但历史库中的旧 kind 风险高：实施必须覆盖写入点与 `formatThreadEntry`，并对未知 kind **安全降级**（投影层不抛崩，行为与现状一致），同时用测试锁住「加 kind 必须改联合」。不要用重新引入 `kind: string` 来回避历史值。
  4. 本批同时落地 §3.0 要求的「已展开工具 / 工单 / 分身详情不被 SSE 冲掉」探针（若尚未单独合入）。若此时墓碑直接单测与「墓碑后不得残留旧预览 / 缩略图 / blob URL」的契约测试尚未落地，本批必须补上（不得晚于本批，或第一次改附件投影时——以较早者为准）。
- **迁移范围**：类型收紧 + 文档对拍 + 测试。理想情况无运行时行为变化；若发现未文档化的发布事件，只补类型与文档，不擅自删除发布点。
- **删除清单**：文档中过时或不完整的手写事件表（改为对拍生成或「此表由测试锁定」）。`kind: string`。禁止删除会话流事件或把它们合并进 `PlatformEvent`。
- **测试 / 验证**：§3.0 探针 + 新展开态探针；`global-events` / SSE 相关；前端 `check:web`；涉及 entry 投影与未读的测试（`unreadAnchor` / `countsAsUnread` 等，来自开发盘点 Locality 例子，实施前核对）。全量 `check`。
- **风险与回滚**：穷举 `kind` 时漏掉写入点或历史库中的旧 kind，会导致类型以为不可能、运行时仍出现。缓解：联合包含现行写入与 `formatThreadEntry` 已处理的全部 kind；未知值必须安全降级；若有证据的历史成员经评审后可列入联合，而不是用 `string` 偷懒。回滚该 PR（类型放宽是安全回滚）。
- **任务闭环 / Deletion Test**：对拍脚本/测试删除「靠人记着改文档」的过程。若新增 `ALL_EVENT_TYPES` 手写数组却不从联合派生，是新的双源，本批失败。
- **依赖**：建议在第 1 批之后（test tsc / check:web 更严）。不依赖第 8 批。

---

### 第 8 批 — UI 词表 / token / 原语 / 设置路由（可见状态文案先不改字）

- **目标**：把已经声明却未被遵守的 UI 权威收口。可见状态用词等待 §4 第 6 项，本批先做到「只有一处词表、调用方不再各写一份」；失败可见性、token、按钮与弹窗原语、设置路由可以（在不改状态用词的前提下）前进。
- **对应准则**：SSOT、Canonical Implementation（原语真正成为默认实现）、Deletion over Accumulation、禁止合并语义不同的卡片。
- **触及的文件 / 模块**（来自 UI 设计报告，实施前对照基线核对）：
  - 词表：`web/src/copy/status.ts`、`HandoffStatusBadge.tsx`、`handoffDescribe.ts` 的 `HEADLINE_STATUS_LABEL` 与 `GENERIC_RUNNING_PROGRESS`、`ui/StatusBadge.tsx`
  - 失败可见性：`useBotHandoff.ts`（轨迹初始加载失败被吞）、`useThreadActions.ts` 的 `handleDecideApproval`、`ChatAreaModals.tsx` 的 ErrorBoundary 缺口、可抽出的 `ErrorState` / `EmptyState`（若能删除重复才建）
  - token：`web/src/index.css`；写死 `#191816` / `#22201d` / `#181816` 的 `MessageRenderer.tsx`、`ProcessStepGroup.tsx`、`ToolExecutionCard.tsx`、`SafetyApprovalCard.tsx`、`ErrorBoundary.tsx`、`DesktopSetupGuide.tsx`
  - 按钮：`ui/Button.tsx`；优先迁移 `TranscriptStates`、App 引导失败、`PasswordLoginScreen`、`EnvironmentsTab` 空态 CTA、设置 Tab 主操作。不要一次改光所有手写 `<button>`
  - 弹窗：`ui/DialogShell.tsx`、`ui/Sheet.tsx`（对照基线无业务调用方）、五处 `MOBILE_SHEET_CLASS` 复制、`Sidebar.tsx` / `RightTaskPanel.tsx` 抽屉；`SettingsModal` / `BotHandoffDialog` 只抽 Overlay，不塞进 `DialogShell`；三处 `window.confirm`（`ConnectedAccountsList.tsx`、`ProviderAccounts.tsx`、`ProviderAuthParts.tsx`）
  - 设置路由：`web/src/store/route.ts` 的 `SETTINGS_TABS`、`SettingsModal.tsx`、`useSettingsForm.ts`、`SettingsTabContent.tsx`
- **步骤**（建议在本批内再分成多个小 PR，但仍属第 8 批）：
  0. 若第 1 批尚未落地 SecretInput / `type="password"` AST 白名单（仅登录页 + SecretInput 回退），本批开头先做，再改 UI 调用面。
  1. **词表**：`copy/status.ts` 保持唯一词表。详情头徽标改为 `StatusBadge` 的外观变体（允许更重的图标），删除内嵌色板。`HEADLINE_STATUS_LABEL` 改为调用同一词表函数。**在 §4 第 6 项确认前，用词表模块内的显式现状映射保住可见字符串**，并在代码注释标明「确认后删除映射」。禁止再开第二张永久词表。必须写死的四组分叉（`queued` / `completed` 两侧已是「排队中」「已完成」，不必进映射）：
     - `running`：`copy/status.ts`「进行中」vs 详情「执行中」（词表注释已写不要说「执行中」）
     - `failed`：「没完成」vs「执行失败」
     - `cancelled`：「已停止」vs「已中止」
     - `timeout`：「超时」vs「执行超时」
     缺省 / 未知值口径须收窄，不要把三类兜底混为一谈：`StatusBadge` 的 D189 只覆盖 `status === undefined` → 渲染 `null`；`workStatusLabel` 对未知枚举落到 `LABELS.running`；`HandoffStatusBadge` / `HEADLINE_STATUS_LABEL` 对未识别值展示原始 `status` 字符串。第 8 批不要把后两类兜底改成 `null` 或「进行中」，除非另行规定并加测试。
  2. **失败可见性**：handoff 轨迹加载失败不得再变成「没有轨迹」；审批提交失败（含非 409）要在卡片或明确错误区可见并可重试；409 的静默重拉若保留，须在注释与测试中写清。这是行为缺口，允许新增简短错误文案（这不是第 6 项要冻结的「状态词」）。
  3. **token**：新增代码/日志表面 token（如 `--bg-code` / `--text-code`），替换上述硬编码色。不改布局，不删 SyntaxHighlighter 主题。可加 `rg` 或简易检查，禁止再引入这组字面量。
  4. **Button**：表单提交、对话框页脚、空态 CTA、重试、设置主/次操作走 `Button`。侧栏 Bot 行、气泡复制、Composer 发送区等独特布局不要强行吞掉。按域分 PR，不追求清零所有 `<button>`。
  5. **弹窗**：先删除五份 `MOBILE_SHEET_CLASS`，让短弹窗走 `DialogShell` 的 sheet variant 或真正使用 `Sheet`。侧栏与右栏检查器改走 `Sheet`（可按现宽补 size）。Settings / Handoff 抽共用 Overlay + 安全区 + 动效，**禁止**压进默认 `DialogShell`。`window.confirm` 迁到 `ConfirmDialog`。`Sheet` 有调用方后再删抽屉里复制的 overlay class。
  6. **设置路由**：以可见导航为 SSOT，收缩路由联合类型。`#/b/<id>/settings/memory` 不得渲染 `DataTab`：应打开记忆管理、归到明确存在的页签，或关闭设置并走既有记忆入口——选一个并测试锁住。未识别 tab 不得默默落到数据页。
- **迁移范围**：前端展示与路由规范化。不改后端 API，不改工作/决定/审批的业务语义。
- **删除清单**：`HEADLINE_STATUS_LABEL` 与 Handoff 内嵌 switch 色板（在映射取消后）；复制的 `MOBILE_SHEET_CLASS`；无调用方的死 `Sheet` 状态（激活后「有原语无人用」消失）；设置路由里无页面的 `memory` tab（或把它变成真正入口，二者择一，不可继续「类型里有、UI 没有、掉进 Data」）。
- **测试 / 验证**：§3.0 探针 + 展开态探针；既有 `web-render-*`、工作卡 / 审批静态渲染、设置表单、handoff / 工作详情滚动（含「加载更早的步骤」验位）。新增：词表四处位置一致（在改字前断言「走同一函数」，改字后断言可见字符串）；`#/settings/memory` 规范化；审批失败可见；handoff 轨迹失败可见。`check:web` 验收。合入前复看浅色/深色代码块与抽屉手势 / 安全区 / Esc。
- **风险与回滚**：误改可见状态词；把工作台塞进过小对话框破坏设置与详情；Button 迁移影响焦点环或 Composer。缓解：词表本批不改字；Settings/Handoff 不进 DialogShell；按域小 PR。回滚单个小 PR。§4 第 6 项一旦改字，还须同步更新 `handoffDescribe.ts` 的 `GENERIC_RUNNING_PROGRESS`（「执行中」/「后台执行中」会被当无信息占位筛掉）；本批先不改字时不必动这张集合。
- **任务闭环 / Deletion Test**：每个新原语包装必须删掉一处复制（class 字符串、词表、空态模板）。禁止发明第四种转圈加载。禁止把工作卡、决定卡、审批卡合成「通用卡」。
- **明确不做（待 §4 第 7 项，或本波窗外另开）**：`user-scalable`、全局 `select-none`、登录显隐密码 `tabIndex={-1}`、设置页签在移动端的信息架构，本批不改。下列同样不塞进第 8 批，见 §4 追踪与 §6.3 窗外项：`EnvironmentsTab` 空态出现的 `remote_*` 工具家族名；`ChatMessageList` 空态混用「Bot」与「智能体」、以及无 Bot 时「先在左侧创建一个 Bot」（手机上侧栏不在左侧）；`SafetyApprovalCard` 把 `JSON.stringify(approval.args)` 铺在主路径、`ErrorBoundary` 默认展示 `error.stack`；工作详情打开/关闭与 decision-answer 接线扇出。
- **依赖**：第 1 批（`check:web` 配方稳定）之后。与第 7 批若同时改 `useAppEvents` / 详情展开，应错开或由同一开发者连续接手。

---

### 第 9 批 — 启动可执行分层 lint；后续 Deep Module 各自成批并带探针

- **目标**：先让「允许的 import 方向」成为机器可执行的约束（先 report-only），再按运行时边界做后续拆分，每次一小批、带着 §3.0 探针。本批是系列的**启动**，不是把 extension-host 一次拆完。
- **对应准则**：Enforceable Architecture 必须先于搬家；Deep Modules；禁止无行为变化的目录重排。
- **触及的文件 / 模块**：
  - 新建或扩展的 lint / AST / 自定义检查脚本（接到第 1 批之后的 `npm run check`，启动时以 report-only 为主）
  - `.oxlintrc.json`（若用 oxlint 表达规则；不要在本批改 `--deny-warnings`）
  - `test/helpers/web-ast.ts` 与仍用 `readWebSource` 正则的接线测试
  - 后续搬家批才会改到的大文件：`src/runtime/extension-host.ts`、`extension-authoring.ts`、`src/runtime/services.ts`（`PluginServices`）、`src/db/schema.ts` 与其反向依赖的 runtime DDL、`memory` / `distill-trace` 相关模块——**启动批只扫描与记基线，不搬这些文件**
- **本启动批包含的约束**（库内禁 `console.*`、测试禁写死 `../web/src`、SecretInput 白名单应已在第 1 / 8 批接入；本批不再当作首次引入。下列以完整分层与 AST 迁移为主，建议先报告、记基线，再逐条转阻断）：
  1. import 方向：`contracts` 不依赖运行时；`domain` 不值导入 `plugins` / `routes` /（目标态下的）runtime 实现细节；`routes` 不 import `server.ts`；`runtime` 不值导入 `plugins`（第 6 批后 `resolveRemoteEnvironment` 已迁走，这条应可逐步收紧）；纠正 `db` → `runtime` 与 `memory/distill-trace` → `plugins` 属于后续搬家的目标，**先在 lint 里标违规，再单独成批搬**。
  2. 把稳定接线断言从 `readWebSource` 正则迁到 `web-ast`（已有约 9 个测试文件用 AST，来自测试盘点）。
- **后续各自成批的 Deep Module 工作（每项单独 PR，带着探针；不要塞进启动批）**：
  - 小心拆分 `extension-host.ts` / `extension-authoring.ts`（架构盘点：体量最大；未在本次各方盘点中细读内部边界，拆前要先补模块内地图）
  - 收缩 `PluginServices`（完整接口只留装配点，插件参数用 `Pick` 或能力面）
  - 把 runtime 里被 `db/schema` 反引的 DDL 助手下沉，切断 `db` → `runtime`
  - `memory/distill-trace` 对 `plugins` 的越界（先确认正确归属再搬）
  - 超大测试文件拆分单独成批，不得为拆文件改测试语义
- **步骤**：启动批只加约束脚本/lint 与基线报告，以及 1–2 条已无违规、可以立刻阻断的规则（例如 `routes` 不 import `server.ts`，开发盘点称本 SHA 已为零）。其它规则 report-only。后续搬家批必须在 PR 里写 Deletion Test，且不夹带目录美学重排。
- **迁移范围**：启动批无产品行为变化。后续搬家批以「对外 export 与行为不变」为完成定义。
- **删除清单**：启动批删除「只有注释、没有门禁」的状态。搬家批必须删除旧路径上的实现，不得长期双轨。
- **测试 / 验证**：每次全量 `check` + §3.0 探针 + 展开态探针。涉及扩展时加 `extension-host` 相关测试（文件很大，见测试盘点风险）。墓碑直接单测与前端附件缓存失效不得晚于第 7 批（或更早的附件投影改动），本批若仍碰到附件路径则加跑 `uploads-delete` 与该直接单测，不再把它们当作「考虑补」。
- **风险与回滚**：过早把 report-only 改成阻断，会把历史违规变成全员阻塞。分层规则写错会误伤合法调用。搬家批的最大风险是「看起来只是 mv」。回滚单个规则或单个搬家 PR。
- **任务闭环 / Deletion Test**：禁止「先建 `src/runtime/work/` 子目录再谈约束」。没有规则先落地，就不搬。
- **依赖**：第 6 批切环完成后再收紧 `runtime` ↛ `plugins`。第 1 批的 check 配方已稳定。

---

## 4. 待确认列表

下列**不阻塞**已定案批次的启动。确认结果只影响标注出的那一步，不得回头改判 §2.3 的否定项。

| # | 问题 | 确认后怎样用 | 阻塞哪一步 |
| --- | --- | --- | --- |
| 1 | 生产库里 `migrateLegacyReceiptsToOutbox` / `legacy_copies_json` 是否还有旧行（缺现场抽样） | 若长期为零并有抽样证据，可另开「删除遗留迁移」批；否则保持启动迁移 | 删除该迁移（第 3 批明确不删） |
| 2 | `flushReceiptBatches` 是否被仓库外运维脚本依赖（仓库内测试仍有调用） | 无依赖且测试已改调 `flushPendingOnce` 后，在约定的下一正式版本删别名 | 删除弃用别名（不是第 3 批完成的前提） |
| 3 | `upgrade-backup` 不含 `memory.db` 是否仍有意（代码注释把它当可重建索引才省略；每日备份仍含它） | 这是产品权衡（有意省略 vs 升级回滚时是否需要记忆镜像），不是「漏了第四库」。倾向纳入，但须等仓库维护者授权后再改 `BACKUP_TARGETS` 与文档，不要写得像已经压过该注释 | **未确认前不改备份行为**（第 0 批只写清现状与待确认）。2026-11-30 仓库维护者授权，已在第 36 批落地 |
| 4 | （已核实，不再当作未知）GitHub Actions 工作流 `CI` 的远程开关与 yaml 定义，见本表下的分层事实。未查的只剩谁在何时手动停用、是否计划重新打开——那是运维意向，不影响当前远程状态 | 第 0 批把文档改成该分层事实；**本波仍不改 CI yaml、不擅自重新启用** | 文档口吻；不阻塞第 1 批接入本地 check |
| 5 | 生产日志如何落到 `live.log`（logger 本身写 stdout/stderr；`pi-bot logs` 读已有文件；测试盘点未连生产） | 需要时补运维文档；不在本波改 logger | 无代码批依赖 |
| 6 | 可见状态文案是否改字。须一并决定下列四组分叉（`queued` / `completed` 已是「排队中」「已完成」，不必改）：`running` 进行中 vs 执行中；`failed` 没完成 vs 执行失败；`cancelled` 已停止 vs 已中止；`timeout` 超时 vs 执行超时 | 确认后删除第 8 批的临时映射，让四处用词一致；并同步更新 `handoffDescribe.ts` 的 `GENERIC_RUNNING_PROGRESS`（「执行中」/「后台执行中」会被当占位筛掉） | 第 8 批「改字」；不阻塞词表收口与失败可见性。2026-11-30 仓库维护者授权按词表改字，已在第 37 批落地 |
| 7 | 移动端 `user-scalable`、body `select-none`、登录显隐密码 `tabIndex={-1}`、设置页签在窄屏上的发现性；以及本波窗外的 UI 残余（`EnvironmentsTab` 空态工具家族名、`ChatMessageList` 的 Bot/智能体与手机端「先在左侧创建」、审批卡 `JSON.stringify(args)` 与 ErrorBoundary 的 `error.stack`、工作详情开关与 decision-answer 接线扇出） | 单独 UX / 接线批，不塞进第 8 批原语收口；见 §6.3 窗外项 | 第 8 批明确不做这些 |
| 8 | 当前锁定 SHA 上 `npm run check` 是否绿（各方盘点未跑；开发盘点仅称 #547 合入时门禁绿，本 SHA 还含 #548） | 实施第 1 批前先在 git 工作副本上跑一次并记录 | 不改本文定案；若红，先修与本波无关的断裂再开始，或把断裂记入该次实施报告 |
| 9 | `serve({ port })` 未传 `hostname` 时，运行实例上 `@hono/node-server` 是否默认 `0.0.0.0`（开发盘点未在实例上核对） | 只补充观测，**不改监听策略** | 无 |
| 10 | `WorkItemRow.status` 冗余并集是否还有旧 typings / 文档依赖 | 无依赖则第 5 批直接改正；有则留一个周期别名 | 第 5 批删除并集写法的方式，不阻塞抽 `WorkDeps` |

**§4 第 4 项已核实的分层事实**（架构师用 `gh api` 查阅，本波当作既成事实，不再并列互搏说法）：门禁以本地 `npm run check` 为准。GitHub Actions 工作流 `CI`（`.github/workflows/ci.yml`）远程 `state` 为 `disabled_manually`；yaml 对 `master` 的 PR/push 触发器仍在，重新打开不必先改 yaml。最近一次运行 `created_at` 为 2026-11-11T15:24:51Z（Asia/Shanghai **2026-11-11 23:24:51**），`conclusion=failure`，`event=pull_request`，`head_branch=feat/wf-store`。本波仍不改 CI yaml，也不擅自重新启用。

---

## 5. 架构决策记录（ADR）

以下为本次治理定案的短决策。编号使用 `EG-`（Entropy Governance），避免与产品决策 `D1–D266` 抢号。合入仓库后不必立刻拆成 `docs/decisions/Dxxx-slug.md`（该机制仍未启用，来自调研报告）；本文件即这些 ADR 的载体。

### EG-1 已读水线以服务端为权威

**决定**：服务端 `bot_read_watermarks`（经 `advanceReadWatermark` MAX 合并）是权威；SSE `read` 与 `/api/unread` 是同步路径；浏览器 `localStorage` 只是快缓存。只改文档与索引，不改行为，不删服务端表。

**理由**：代码已如此实现；旧文档句子是错的。删表会破坏多端清徽标。

**否定**：为迁就 `backend-structure.md` 第 126 行而回退到「只存在浏览器」。

### EG-2 文档按四库书写；升级备份名单未确认前不改行为

**决定**：现行数据平面写为 `bot.db` / `runtime.db` / `memory.db` / `extensions.db` 四库；`.browser-sessions.db` 位于 `<data>/secrets/.browser-sessions.db`，是辅助库，不计入核心四库。每日备份四份、升级备份三份（缺 `memory.db`）照实记录。代码注释把升级备份省略 `memory.db` 当作有意省略（可重建索引）；是否改为纳入，等仓库维护者授权，确认前不改 `BACKUP_TARGETS`。倾向可以讨论，但不得写得像已经压过该注释。后续已授权并落地：2026-11-30 仓库维护者授权改备份行为，第 36 批已将 `memory.db` 纳入升级备份（现与每日名单同一顺序）。

**理由**：代码与每日备份已含第四库；升级省略有源码注释。这是产品权衡，不是「漏了第四库」，不能在授权前改保护范围。

### EG-3 回执以 Outbox 为唯一写权威，删除死合批

**决定**：写入继续走 Outbox + `applyWithReceipt`。迁出仍存活的 `isMergeable` / 政策表。删除无生产调用的合批调度函数及专门测例。`flushReceiptBatches` 作弃用别名保留一个发布周期。`migrateLegacyReceiptsToOutbox` 在现场抽样前不删。禁止再实现合批。

**理由**：D249/D258 已完成语义迁移；残留调度是熵。遗留迁移仍可能面对真实旧行。

### EG-4 终态四值单一来源；本波不拆 WorkService、不重写 Platform

**决定**：终态四值只留一处 `as const`，类型与 `Set` 派生自它。`WorkDeps` 抽到中性模块以切断 type 环。`stop-all` 相关符号直接导出。`WorkItemRow.status` 冗余并集可改正。不在本波拆 `WorkService` 或重写 `Platform`。

**理由**：重复字面量已造成 Locality 失败；环会在后续改动中变成 TDZ 或循环初始化风险。一次性重写无法验证。

**否定**：合并 `TaskStatus` 与 `WorkItemStatus`；把 `skipped` 塞进 `BoardTask.status`。

### EG-5 数据目录与端口只有一个读取口

**决定**：所有 CLI 与 version 展示走 `resolveDataDir` / `PATHS` / `DEFAULTS.port`。删除条件：手写 `homedir + '.pi-bot'` 仅剩 `resolveDataDir` 定义处。用对拍测试锁住 `PI_BOT_TEST` 守卫。为避开 `config.ts` 模块副作用，允许把解析函数抽到无副作用模块。环境变量登记表后续再做。

**理由**：平行默认已绕过「测试严禁写进 `~/.pi-bot`」的守卫，这是正确性问题，不是风格问题。

### EG-6 SSE 事件以 `PlatformEvent['type']` 为唯一源；`ThreadEntry.kind` 穷举

**决定**：文档对拍该联合类型；前端 listener 穷举，缺 case 则 tsc 红。会话流 typenames 保持独立。`ThreadEntry.kind` 在同一实施波次的第 7 批改为穷举联合。

**理由**：事件与 kind 都是「改一处、漏一处就串话或丢投影」的契约。手写文档已经落后。

### EG-7 用中性模块打断前端 auth 环，而不是只写 pitfalls

**决定**：用 `sessionReset.ts`（或同等）承接登出/鉴权失败的缓存清理，切断 `auth` ↔ `subagentsFetch` 值环。保持 `markdownRuntime` 动态 import。

**理由**：#547 去重引入的环在现网未必发作，但继续往 `auth`/`api` 加副作用容易 TDZ。只写约定不可执行。

### EG-8 跨层函数回到领域模块；切断 receipt 双向引用

**决定**：`resolveRemoteEnvironment` 迁入已有的 `src/domain/environments.ts`。receipt store 与 lifecycle 不再互相引用（含 type import）。

**理由**：runtime 值导入 plugins 违反目标分层；该函数的实现已经依赖 domain 的 `loadEnvironments`。双向引用是以后加副作用的陷阱。

### EG-9 门禁以本地 `npm run check` 为准

**决定**：把已有的 `decisions-index --check`、`check-docs-links`、以及 test `tsc` 接入本地 `check`。对齐 AGENTS（含已存在的 `check:rg`）与钩子说明（允许钩子是更快子集）。不先改 GitHub CI yaml。不上 oxlint `--deny-warnings`。误伤面小的规则提前：库内禁 `console.*`、测试禁写死 `../web/src` 放进第 1 批（先 report-only，基线为零可立即阻断）；SecretInput 白名单赶在第 8 批之前或当批开头。import 分层基线扫描也在第 1 批；完整分层与 `readWebSource`→`web-ast` 留第 9 批。前端验收禁止 `build:web`。每批必跑指定探针，合入前全量 `check`。补「已展开详情被 SSE 冲掉」探针，以及不得晚于第 7 批的墓碑直接单测与前端附件缓存失效测试。

**理由**：仓库已选择本地串行门禁作为权威；缺的是把已有脚本接上。GitHub Actions 工作流 `CI` 远程为 `disabled_manually`，yaml 定义仍在，本波不改 yaml。立刻 deny-warnings 会把未治理的 warning 变成全局阻塞。

### EG-10 UI 收口原语与词表，但不合并不同业务卡片

**决定**：第 8 批做词表 SSOT、失败可见性、代码表面 token、`Button` / 对话框原语（激活 `Sheet`）、设置路由 SSOT。可见状态文案改字待确认，可先收口调用点。禁止把 Settings / Handoff 塞进 `DialogShell`。工作卡 ≠ 决定卡 ≠ 审批卡。其它 UX 项（缩放、选择、tabIndex、设置移动端信息架构）另候确认。后续已授权并落地：2026-11-30 仓库维护者授权按词表改字，第 37 批已删除临时映射，四处可见用词与词表一致。

**理由**：最大的 UI 熵是「有标准实现却不走」。合并不同语义的卡片或把工作台塞进确认框，会损害任务完成，只换来表面一致。

### EG-11 D260 的政策表必须与运行时闸门一致

**决定**：禁止 `assignment.canSpawnSubagent = true` 继续被测试锁死。第 2 批将该字段改为 `false`，并写清含义：字段定义是「能否在这一轮里再开分身」；`false` 只表示执行会话（任务会话）里不能再开分身（D260），不表示禁止从主对话给该工单开分身。目前生产闸门并未读取该字段，改布尔值不会立刻改变拒绝行为。本批不要把它接到新的生产闸门上。实施前保留 `rg canSpawnSubagent`。

**理由**：两套权威中，运行时与协作文档已按 D260 拒绝任务会话/分身会话再开分身；政策表与测试仍描述旧世界。这是可执行的谎言。但若注释写成「assignment 一律不许有分身」，会与仍允许的主对话路径冲突。

### EG-12 先有 import 方向约束，再做 Deep Module 拆分

**决定**：`extension-host` 小心拆分、收缩 `PluginServices`、纠正 `db` → `runtime` 与 `memory/distill-trace` → `plugins`，全部放在第 9 批之后的独立小批，并且必须先落地分层 lint（可先 report-only）。

**理由**：没有机器约束的搬家，只会把环和越界搬到新路径上，且回归面大。

### 覆盖「已收口、不要反改」的确认（不另开长 ADR）

下列作为本方案的约束条款，实施时视同已批准：`src/contracts/` 为类型 SSOT；失败原因 allowlist 保持在 `contracts/work.ts`（D263）；不再引入 IndexedDB 聊天缓存（D264）；D265 瘦身保持在 `client-work.ts`；`SETTINGS` 注册表保持；压缩阈值本波不强行折进；`security.yaml` 安全档位预设与 `SETTINGS.security.autoMode` 的拆分本波不要折进注册表；路由不 import `server.ts`；保留 `legacyTaskRef`；不合并两种 `clean*Text`；可保留本地 `VALID_THINKING_LEVELS`；保留 TaskStatus / WorkItemStatus 分层；不改 D236 / D113 / bind / D139；保持 `markdownRuntime` 动态 import。

---

## 6. 任务池

状态含义：**可立刻做** = 定案已足够、不依赖未完成批次、也不等 §4（或只等「做的时候跑一次 check」）；**被依赖阻塞** = 要等所列批次合入；**被决策阻塞** = 要等 §4 的确认（或明确的用户授权）。

### 6.1 可立刻做

| 任务 | 批次 | 备注 |
| --- | --- | --- |
| 改已读水线、四库、uploads 鉴权叠加、schema 版本口径、collab 过时拒绝文案与 `executionConversationId` 定位、`desktop-*.ts` barrel、已核实的索引谎言（D238/D253、D17/D78、过时 overrides）等文档；CI 文档改成已核实的分层事实 | 0 | 不改备份代码、不改 CI yaml；本 PR 是本波集成分支，本批以单独 commit 叠入，master 仍等仓库维护者明确说合再合并 |
| 合入本文到 `docs/specs/entropy-governance.md` 并挂地图 | 0 | #550 初稿已加方案与地图链接；其余口径对齐叠入同一 PR |
| （可选）ROADMAP 开篇版本与索引进度各改一句 | 0 | 不重写整份阶段表 |
| 在 git 工作副本上跑一次当前 `npm run check` 并记录结果 | 准备 | 满足 §4 第 8 项；不声称历史盘点已绿 |
| 接入 `decisions-index --check`、`check-docs-links`、test tsc，对齐 AGENTS / 钩子说明（允许子集）；库内禁 `console.*`、测试禁写死 `../web/src`（先 report-only）；import 分层基线扫描 | 1 | test tsc 若债深则按第 1 批两步走；SecretInput 白名单不得晚于第 8 批开工 |
| 终态四值收口 + 推导测试 | 2 | 建议紧跟第 1 批 |
| D260 政策与测试对齐 | 2 | 与终态同一批，改动面小 |
| 迁出 `isMergeable`、删除死合批、标注 `flushReceiptBatches` 弃用 | 3 | 不删遗留迁移 |
| 抽无副作用的 `resolveDataDir`，收口 CLI / version / upgrade-backup | 4 | 可与 2–3 并行，但单独 PR |
| 在第 7 批前先合入「展开详情不被 SSE 冲掉」探针 | 7 的前置，鼓励提前 | 不改产品行为 |
| 墓碑过滤函数直接单测，以及墓碑后不得残留旧预览/缩略图/blob URL | 不得晚于第 7 批，或第一次改附件投影时（以较早者为准） | 不改产品行为 |

### 6.2 被依赖阻塞

| 任务 | 等待 | 备注 |
| --- | --- | --- |
| 抽 `WorkDeps`、stop-all 直出、改冗余并集 | 建议等第 2 批 | 第 5 批；并集写法见 §4 第 10 项 |
| `sessionReset` 切前端环 | 无硬阻塞，建议等第 1 批 | 第 6 批前半 |
| `resolveRemoteEnvironment` 迁入 `domain/environments.ts` | 无硬阻塞 | 第 6 批；不要新建第二文件 |
| 切断 receipt store / lifecycle 双向引用 | 第 3 批 | 避免双改 store |
| SSE 对拍 + `ThreadEntry.kind` 穷举（含未知 kind 安全降级）；墓碑直接单测若尚未提前合入则本批必须补上 | 第 1 批 | 第 7 批；展开态与墓碑探针不得晚于本批 |
| UI 词表 / token / 原语 / 设置路由（含四组临时映射与收窄的 D189 口径） | 第 1 批；与第 7 批错开文件冲突；SecretInput 白名单须已落地 | 第 8 批；改字另见 6.3 |
| 完整 import 分层与 `readWebSource`→`web-ast`（report-only 起步） | 第 1 批基线扫描；第 6 批后再收紧部分规则 | 第 9 批启动 |
| 收紧 `runtime` ↛ `plugins` 为阻断规则 | 已在第 33 批落地 | 0 边、blocking |
| 收紧 db ⇏ prompts 为阻断规则 | 已在第 35 批落地 | 0 边、blocking |
| 拆 `extension-host`、收缩 `PluginServices`、下沉 DDL、纠 `distill-trace` | 第 9 批启动（lint 先于搬家） | 每项单独成批 + 探针 |
| 删除 `flushReceiptBatches` 别名 | 第 3 批 + 一个发布周期 + §4 第 2 项 | 见 6.3 |

### 6.3 被决策阻塞

| 任务 | 等待 | 备注 |
| --- | --- | --- |
| 删除 `migrateLegacyReceiptsToOutbox` | §4 第 1 项抽样 | 现在不能定删除条件 |
| 删除 `flushReceiptBatches` | §4 第 2 项 + 弃用周期结束 | |
| 把 `memory.db` 纳入 `upgrade-backup` 的 `BACKUP_TARGETS` | §4 第 3 项 + 仓库维护者授权改备份行为；已在第 36 批落地 | 升级备份现含 `memory.db`，与每日名单同一顺序 |
| 补「生产日志如何进 live.log」运维说明 | §4 第 5 项 | |
| 去掉状态词四组临时映射，四处可见用词统一改字，并同步 `GENERIC_RUNNING_PROGRESS` | §4 第 6 项；已在第 37 批落地 | 第 8 批可先收口调用、先不改字 |
| `user-scalable` / `select-none` / `tabIndex` / 设置移动端 IA | §4 第 7 项 | 不进第 8 批 |
| `EnvironmentsTab` 空态工具家族名；`ChatMessageList` 的 Bot/智能体与手机端「先在左侧创建」；审批卡 `JSON.stringify(args)` 与 ErrorBoundary 的 `error.stack`；工作详情开关与 decision-answer 接线扇出 | 可另开 UX / 接线批，本波可留窗外 | 不进第 8 批；见 §4 第 7 项 |
| 按实例观测补写 bind 默认地址 | §4 第 9 项 | 不改策略 |
| `WorkItemRow.status` 若存在外部 typings 依赖时的别名周期 | §4 第 10 项 | 无依赖则可在第 5 批直接删 |

环境变量登记表、HTTP 错误形状统一、决策索引 128 条「未知」的全面校对、单文件 ADR 机制，**不是本波已排期的必须项**，确认有维护窗口后再单开，不得塞进第 0–8 批。`ROADMAP` 开篇版本与索引进度各改一句已作为第 0 批可选一步；不把整份阶段表重写纳入本波。已核实的具体索引谎言（D238/D253、D17/D78、过时 overrides）属于第 0 批必要项，不在此窗外包里。

---

## 7. 文档自查

完稿时按下列清单核对（撰写核对结果：均已覆盖）。

| 应含章节 | 位置 |
| --- | --- |
| 合入路径与放在 `docs/specs/` 的说明 | 文首 |
| 前言：非立即重构、目标形状 + 可验证递进、分工 | §0 |
| 现状地图：正面已收口 vs 真正问题 vs 有意双轨 | §1 |
| 目标架构 | §2.1–2.2 |
| 被否定的替代方案及理由 | §2.3 |
| 分批计划；每批含目标、文件/模块、步骤、迁移范围、删除清单、测试/验证、风险与回滚 | §3 第 0–9 批 |
| 任务闭环（迁调用方、何时删旧实现、如何证明行为不变） | 各批「任务闭环 / Deletion Test」及步骤 |
| 每个新抽象的 Deletion Test | §3.0 定义 + 各批回答 |
| 评估准则落到批次与取舍 | §0.3、各批「对应准则」、§2.3 |
| 待确认列表（不阻塞已定案工作） | §4 |
| ADR 覆盖定案 | §5 EG-1–EG-12 + 收口条款 |
| 任务池：可立刻做 / 被依赖阻塞 / 被决策阻塞 | §6 |
| 未跑全量 check、不编造测试数 | 文首、§0.4、§4 第 8 项 |
| 盘点数字/行号的来源标注 | §0.4 与正文括号 |

**与定案的对照**：A 节已收口项写入 §1.1 与 EG 附款，未改判。B 节 12 条定案分别落在第 0–9 批与 EG-1–EG-12。C 节否定项全部进入 §2.3，并在相关批次的「不要做」中复述。D 节十条待确认与 §4 一一对应。E 节批次顺序与 §3 一致。

---

*方案锁定基线 `ed20b8a67b56b682c59965e4dfc00f14d14fc6fb`。实施时若 `master` 已前进，先把差异 rebase 到新基线，再按批次开工；不得在未对照的新提交上假设本文行号仍然精确。*

