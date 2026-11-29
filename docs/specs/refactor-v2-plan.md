# v2 架构模块化重构方案（M1–M4）

本规格书定义 `pi-bot` v2 架构模块化重构（里程碑 **M1–M4**）的目标结构、模块职责、兼容边界与验收门禁。所有拆分均以**去除历史包袱、单一职责、契约单一数据源、零行为回归**为原则，不引入兼容旧形态的冗余旁路。文中的 `BOT_DB_SCHEMA_VERSION = 5` 是该方案冻结时的值，**不是现行版本**；现行值以 `src/db/schema.ts` 为准。

- 现行红线与协作不变量见 [`../../AGENTS.md`](../../AGENTS.md)、[`../architecture/collab.md`](../architecture/collab.md) 与 [`../architecture/data-model.md`](../architecture/data-model.md)。
- 架构总览与目录对照见 [`../architecture/backend-structure.md`](../architecture/backend-structure.md)；阶段里程碑见 [`../ROADMAP.md`](../ROADMAP.md)。

---

## 0. 重构目标与全局约束

1. **只拆结构，不改外部契约**：所有 HTTP 路由路径 / 方法 / 状态码 / 载荷形状、SSE 事件名与字段、SQLite 表结构（`BOT_DB_SCHEMA_VERSION = 5` DDL 指纹）、工具名称 / 参数 schema / `deferred` 标记、`renderPrompt('tools/...')` 文本与 `data-*` 前端测试属性保持不变。
2. **薄入口 + 域子模块**：将 700–1,500+ 行的聚合文件拆为职责单一的域子模块；入口文件只负责装配、编排入口与公开符号重导出（facade / barrel），确保现有调用方与测试零摩擦迁移。
3. **编译期守卫替代人工同步**：用 TypeScript 穷举约束（如 `Record<keyof BotConfig, ...>`）与 `src/contracts/*` 共享 DTO 消除跨处手工对齐。
4. **门禁零妥协**：每个里程碑及全量整合均须通过 `npm run check`（`check:deploy-facts` + `typecheck` + `check:web` + `lint` + `npm test`）、`npm run prompt:snapshot` 与 `node scripts/check-docs-links.mjs`。

---

## 1. M1 · 运行时清理与域子模块（`src/runtime/`）

### 1.1 退役 4 个历史遗留 Drain-only 任务定义

`app.work` 与 `app.routine` 已全面承接工单、分身与定时运行，不再保留早期遗留任务定义：

- **删除文件**：
  - `src/runtime/assignment.ts`（原 750 行，旧 `assignmentTask` / `assignmentResumeTask`）
  - `src/runtime/subagent.ts`（原 487 行，旧 `subagentTask`）
- **清理 `src/runtime/scheduler.ts`**：移除旧 `defineRunTask` / `runTask`（`app.scheduled_run`），保留活跃的 `app.routine` 调度路径。
- **清理注册与装配**：从 `src/runtime/platform.ts`、`src/runtime/platform-boot.ts` 与 `src/runtime/work.ts` 移除 `assignmentTask`、`assignmentResumeTask`、`subagentTask` 及 `scheduled_run` 的定义与注册；持久化任务注册表仅保留 `app.work` 与 `app.routine`（以及 follow-up 任务）。
- **迁移 `waitBounded` 到 `src/runtime/session-probe.ts`**：将工单与分身的有界等待实现（`waitBounded`、`waitBoundedOfWorkOrder`、`waitBoundedOfSubagent`）收拢进 `src/runtime/session-probe.ts`，`src/runtime/work-task-phases.ts` 改为直接从 `./session-probe.js` 导入。
- **测试迁移**：所有引用旧 `assignment.js` / `subagent.js` 的单测迁移至 `app.work`（`work-task.ts` / `work-task-phases.ts` / `session-probe.ts`），保持行为覆盖不降级。

### 1.2 拆分 `src/runtime/live-view-entries.ts`（原 1,104 行）

将实时视图的 entry 格式化与流式指标、附件墓碑缓存解耦：

| 目标模块 | 职责与核心导出 |
| --- | --- |
| `src/runtime/stream-timing.ts` | 流式解码计时与 token 速率计算：`UsageLike`、`AssistantMessageLike`、`DecodeTimingResolver`、`promptTokensOf`、`cacheReadTokensOf`、`cacheHitRatioOf`、`effectiveOutputTokens`、`reasoningTokensOf`、`decodeWindowOf`、`decodeOf`、`ttftMsOf`、`tokensPerSecondOf`、`lastEntryUsage`、`lastEntryTtftMs`、`lastEntryTokensPerSecond`、`contextTokensOfEntries`、`MIN_BUFFERED_FALLBACK_TOKENS` |
| `src/runtime/live-view-tombstones.ts` | 附件删除墓碑缓存与排队附件解析：`createAttachmentTombstoneCache`、`queuedText`、`QUEUED_FILE_LINE`、`storedNameOf`、`queuedAttachments` |
| `src/runtime/live-view-entries.ts`（< 450 行） | entry 投影格式化与文本/未读判定：`formatThreadEntry`、`cleanCompactionSummary`、`cleanUserMessageText`、`countsAsUnread`、`promptOriginOf`、`promptPreviewOf`、`entryTime`、`extractThinking`、`extractText`，并重导出上述两个子模块的公开符号 |

### 1.3 收拢桌面虚拟显示模块到 `src/runtime/desktop/`

- 将 `src/runtime/desktop-service.ts`、`desktop-rfb.ts`、`desktop-rfb-wire.ts`、`desktop-env.ts`、`desktop-des.ts` 的实现迁入 `src/runtime/desktop/`（`service.ts`、`rfb.ts`、`rfb-wire.ts`、`env.ts`、`des.ts` 等对应文件）。
- 在原 `src/runtime/desktop-*.ts` 位置保留轻薄的 `export * from './desktop/...'` barrel，保证 `src/routes/desktop.ts` 与测试导入路径无缝兼容。**这是该方案当时的迁移步骤；现行代码已无这些 barrel，实现只在 `src/runtime/desktop/`。**

### 1.4 消除 `CollabService` → `WorkService` 冗余透传、收拢 `Platform` 构造装配与移除 WeakMap 旁路

- **抽离 `Platform` 构造期装配（`src/runtime/platform-wiring.ts`）**：将 `Platform` 构造函数内约 240 行协作服务实例化（`createApprovals`、`createLiveView`、`ThreadQuery`、`WorkService`、`UploadsService`、`ConversationService`、`ActivityFeed`、`WorkDecisions`、`SecretRequests`、`FollowUpService`、`WebhookInboxService`、`CollabService`、`MemoryService`、`SchedulerService`、`WorkRuntime`、`StopAll`、`CompactionGate`、`RetentionService`）抽离至 `src/runtime/platform-wiring.ts`（`createPlatformCollaborators(platform)`），使 `src/runtime/platform.ts` 保持薄组合根（`< 600` 行）且不改变 `publicMembers` 清单。
- **收口 `CollabService` 透传**：`CollabService`（`src/runtime/collab-service.ts`）专注跨 Bot 传话（`sendBotMessage` / 连续传话熔断）、进展与决定卡上报（`reportToUser` / 限频）及派单前刷新等协作逻辑；`Platform` 对纯 `WorkService` 操作（`markTaskDriver`、`clearTaskDriver`、`dispatchDepth`、`assignTask`、`messageTask`、`continueTask`、`cancelTask`、`updateTaskProgress` 等）直接转发 `this.work.*`，避免经 `this.collab.*` 二次跳板。
- **移除 `Platform` 上的 WeakMap 旁路**：
  - 将 `webhooks` 与 `approvals` 设为 `Platform` 的 `readonly` 实例属性（`readonly webhooks: WebhookInboxService`、`readonly approvals: ApprovalsController`）。
  - 移除 `platform.ts` 中 `attachWebhookInbox(this, this.webhooks)` 与 `registerApprovalsController(this, this.approvals)` 的 WeakMap 注册调用；`webhookInboxOf(platform)`、`decideApprovalForPlatform` 与 `deferApprovalForPlatform` 直接读取 `platform.webhooks` / `platform.approvals`（同步更新 `test/mg-memory-service.test.ts` 的公开成员清单）。

---

## 2. M2 · 域模型、数据库与媒体子系统整合

### 2.1 编译期穷举 `BotSchema`（`src/domain/bot-schema.ts` + `src/domain/store.ts`）

- 新建 `src/domain/bot-schema.ts`，使用 `satisfies Record<keyof BotConfig, ...>` 定义编译期穷举描述符表 `BOT_SCHEMA` 与字段有序列表 `BOT_FIELDS`。
- 统一导出 `normalizeBotConfig(botId, file, raw)` 与 `serializeBotConfig(bot)`，取代 `src/domain/store.ts` 中手工维护的 4 处字段同步（`BOT_FIELDS`、`getBot` 解析、`saveBot` 构造与 YAML 序列化）。
- 完整保留既有归一化规则：
  - `overrides` 原样保留不丢失；
  - `fallbackModel` 去首尾空白并在为空时省略；
  - `approvalMode` 仅 `'off'` 保留，其余转为 `undefined`；
  - `defaultEnv` 去首尾空白并在为空时省略；
  - `pinned` 仅 `=== true` 保留；
  - YAML 写出时显式保留 `group: next.group ?? null` 与 `workspace: next.workspace ?? null`（以及 `D142` 的 workspace id 契约）。
- 新增 `BotConfig` 字段时若未更新 `bot-schema.ts`，`tsc` 直接在编译期报错。

### 2.2 数据库层模块化（`src/db.ts` → `src/db/*.ts`）

在保留既有 `src/db/{approvals,audit,decisions,followups,schedules,secret-requests,webhooks}.ts` 的基础上，将 `src/db.ts`（原 1,222 行）进一步拆分为：

| 模块 | 职责与核心导出 |
| --- | --- |
| `src/db/schema.ts` | `BOT_DB_SCHEMA_VERSION`（方案冻结时为 `5`，非现行值）、`migrateBotDb(db)`（含主表 DDL、`migrateScheduledDelivery`、`migrateDeferredApprovals`、调用 `createWorkItemTrashSchema` / `createThreadIndexSchema` / `createUsageSchema` 并写入 `PRAGMA user_version`）。**严禁修改任何 SQL DDL 或索引定义**（受 `test/db-schema-version.test.ts` 指纹锁守卫） |
| `src/db/health-probe.ts` | `HEALTH_PROBE_BUSY_TIMEOUT_MS`、`HEALTH_PROBE_BUDGET_MS`、`STALE_RUNNING_LIST_LIMIT`、`StaleRunningCandidate`、`probeBotDbHealth(db, file)`、`countInFlightWork(db)`、`listStaleRunningCandidates(db, cutoff, limit)` |
| `src/db/watermarks.ts` | 线程已读水位仓储：`getReadWatermark(db, botId)`、`listReadWatermarks(db)`、`advanceReadWatermark(db, botId, seq, now)` |
| `src/db/work-board.ts` | `BOARD_PAGE`、`SqlQuery`、`TaskQuery`、`SubagentQuery`、`taskQuerySql`、`subagentQuerySql`、`TASK_BY_CONVERSATION_SQL`、`SUBAGENT_BY_CONVERSATION_SQL`，以及看板任务与分身运行仓储方法（`upsertTask`、`pendingChange`、`setPendingChange`、`getTask`、`tasksByRuntimeId`、`listTasks`、`taskByConversation`、`countRunning`、`recentWorkDigest`、`upsertSubagent`、`getSubagent`、`listSubagents`、`subagentByConversation`、`subagentContinuedBy`、`countRunningSubagents`、`referencedConversationIds`） |
| `src/db.ts`（< 300 行） | 纯净 `BotDb` facade，保持全部公开方法签名与模块重导出不变 |

### 2.3 媒体与附件子系统收拢（`src/media/`）

将分散在 `src/` 根目录的 4 个媒体/附件模块统一收拢至 `src/media/`，并将 803 行的出站处理拆分职责：

- `src/media/image-process.ts` ← 原 `src/image-process.ts`（服务端 `sharp` 降采样与 EXIF 剥离）
- `src/media/inbound-attachments.ts` ← 原 `src/attachments.ts`（入站附件解析、存储与校验）
- `src/media/outbound-specs.ts` + `src/media/outbound-files.ts` ← 拆分原 `src/outbound-files.ts`（803 行），将文件规格校验 / magic 检测与出站文件解析 / 随机 `storedName` 落盘解耦（严格遵守 D113 `send_file` 约定与 D115/D116/D180 `uploads/` 规则）
- `src/media/uploads-gc.ts` ← 原 `src/uploads-gc.ts`（`UploadsGc` 两级回收站与清理，先 `rename` 至 `<data>/trash/uploads/` 满 7 天再物理删除）
- 过渡期在 `src/image-process.ts`、`src/attachments.ts`、`src/outbound-files.ts`、`src/uploads-gc.ts` 保留单行 `export * from './media/...'` barrel（**已被取代**：v3 Batch 2 已将所有调用方改写为直指 `src/media/...` 并删除这 4 个过渡 barrel）。

---

## 3. M3 · 插件模块化（`src/plugins/`）

### 3.1 `src/plugins/coding.ts`（原 1,165 行）→ `src/plugins/coding/`

| 目标模块 | 职责 |
| --- | --- |
| `src/plugins/coding/image-read.ts` | `sharpImageProcessor`、`EXTENDED_IMAGE_EXT`、`unwrapEnv`、`readExtendedImage` |
| `src/plugins/coding/secrets-guard.ts` | `SecretsGuard`、`createSecretsGuard`、`tryRealpath` |
| `src/plugins/coding/file-tools.ts` | `readTool`、`writeTool`、`editTool` |
| `src/plugins/coding/glob-tool.ts` | `normalizeGlobPattern`、`globToRegExpSource`、ripgrep / JS 遍历回退与 `globTool` |
| `src/plugins/coding/grep-tool.ts` | ripgrep / JS 遍历回退、上下文行、二进制检测与 `grepTool` |
| `src/plugins/coding.ts`（< 70 行） | 装配 `codingExtension` 并重导出 `readTool`、`writeTool`、`editTool`、`globTool`、`grepTool`、`codingExtension` 等原公开符号 |

### 3.2 `src/plugins/platform.ts`（原 877 行）→ `src/plugins/platform/`

| 目标模块 | 职责 |
| --- | --- |
| `src/plugins/platform/types.ts` | 内部 Action 上下文、参数与响应类型 |
| `src/plugins/platform/validators.ts` | Bot / 分组 / 工作目录参数校验与路径安全检查 |
| `src/plugins/platform/bot-actions.ts` | Bot 增删改查动作处理器（保持工具创建 Bot 默认 `inheritSecurity: false` 提权防护） |
| `src/plugins/platform/group-actions.ts` | 分组管理动作处理器 |
| `src/plugins/platform/workspace-actions.ts` | 工作目录动作处理器 |
| `src/plugins/platform.ts`（< 140 行） | 定义 `ACTION_HANDLERS`、`platformTool`、`createPlatformPlugin` 及公开符号重导出 |

> **红线提示**：两处拆分均严禁修改任何工具名、参数 schema、`deferred` 标志或 `renderPrompt('tools/...')` 调用（受 `test/prompt-snapshot.test.ts` 与 `test/prompt-extract-finish.test.ts` 锁死）。

---

## 4. M4 · 前端组件、Hooks 与 API 模块化（`web/src/` + `src/contracts/`）

### 4.1 大型组件拆解

- **`EditBotModal.tsx`（原 1,109 行）**：
  - 将状态管理、副作用与提交组装抽离至 `web/src/components/bot-editor/useEditBotForm.ts`（或 `web/src/features/bot-editor/`），页签面板拆分为 `BasicInfoTab.tsx`、`PersonaMemoryTab.tsx`、`RuntimeModelTab.tsx`、`SecuritySkillsTab.tsx`。
  - `web/src/components/EditBotModal.tsx` 保留 `EditBotModal`、`readBotCodemodeChoice`、`buildBotCodemodePluginsPatch` 导出与 `React.lazy` 懒加载边界。
- **`AboutTab.tsx`（原 847 行）**：
  - 将轮询判据与状态文案纯函数（`evaluateUpgradePoll`、`isNewServerIdentity`、`getUpgradePhaseText`、`UPGRADE_PHASE_LABELS`）抽离至 `web/src/features/settings/about/upgradePoll.ts`（并从 `AboutTab.tsx` 重导出），UI 子区块拆为 `SystemVersionGrid.tsx`、`ChangelogCard.tsx`。
- **`DecisionCard.tsx`（原 770 行）**：
  - 抽取 `web/src/features/board/decision/DecisionMarkdown.tsx` 与 `ClosedDecisionView.tsx`，保留全部 `data-decision-*` 属性与交互契约。
- **`Sidebar.tsx`（原 785 行）**：
  - 抽取 `web/src/features/sidebar/SidebarBotMenu.tsx` 与 `SidebarFooter.tsx`，使 `Sidebar.tsx` 收敛至 `< 450` 行。

### 4.2 SSE 事件处理与前端 API 域模块化

- **`web/src/app/useAppEvents.ts`（原 684 行）**：按全局事件、会话增量同步（`connected` 按 `seq` 增量补拉 / `applyTranscriptLoad` 只并集不替换）、工作板 / 分身事件与未读推送拆分域处理模块，消费 `src/contracts/` 共享事件 DTO。
- **`web/src/lib/api.ts`（原 697 行）**：按域拆分为 `web/src/lib/api/` 下的模块：
  - `client.ts`（基础 `api()` 请求封装与错误映射）
  - `schedules.ts`
  - `memory.ts`
  - `providers-mcp.ts`
  - `environments-ssh.ts`
  - `system-desktop.ts`
  - `security-secrets.ts`
  - `web/src/lib/api.ts` 作为统一入口执行 `export * from './api/...'`，保证现有组件零改动；所有前后端请求/响应 DTO 统一以 `src/contracts/`（纯 TS，禁止引入 `node:*` / `hono` / `@earendil-works/*`）为单一数据源。

---

## 5. 验收门禁与回滚策略

### 5.1 交付验收标准

1. **全量门禁**：`npm run check`（`check:deploy-facts` + `typecheck` + `check:web` + `lint` + `npm test`）全部通过。
2. **提示词与文档门禁**：`npm run prompt:snapshot`（不带 `--update`）exit 0；`node scripts/check-docs-links.mjs` 0 失效链接。
3. **体量收敛**：入口文件（`platform.ts`、`db.ts`、`coding.ts`、`plugins/platform.ts`、`live-view-entries.ts`、`EditBotModal.tsx`、`AboutTab.tsx`、`DecisionCard.tsx`、`Sidebar.tsx`、`api.ts`）行数显著收敛且无循环依赖。

### 5.2 回滚策略

- M1–M4 为纯代码结构重构与历史遗留任务清理，不涉及数据库 schema 变更（方案要求当时将 `BOT_DB_SCHEMA_VERSION` 保持为冻结值 `5`，非现行值）或磁盘配置格式变更。
- 任意里程碑出现回归时可直接按对应 PR `git revert`，无需数据回迁脚本。
- **已删除的 4 个旧任务定义**（`app.assignment` / `app.assignment_resume` / `app.subagent_run` / `app.scheduled_run`）：升级后它们不再有定义，历史残留的**非终态**记录只会停在 `blocked`（`missing_task`），既不执行也不恢复，更不会抛「未注册 kind」；指向它们的板行 / 分身行由启动对账收成失败并归还并发名额（`test/legacy-task-kinds.test.ts` 钉住）。所以升级不需要任何清理动作，但**在途的旧任务不会续跑**——有在途时升级闸门会先拦住（`checkInFlightWork` 把所有非终态 harness 任务算在途）。
