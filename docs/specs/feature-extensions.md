# `pi-bot` 功能插件系统（Feature Extensions）架构设计规格 V2.1

> 本文档定义 `pi-bot` 应用内功能插件系统（User / Feature Extensions）的目标架构、核心原语、安全边界、数据持久化、前端挂载位与分期落地计划。核心目标：**在不影响主平台稳定性与升级链路的前提下，以极简且通用的 5 项正交原语开放平台能力，同时支持「安装外部插件」与「让 Bot 现场制作并自测插件」。**

---

## 1. 定位与边界：与现有能力零重叠

| 体系 | 职责边界 | 典型例子 |
|---|---|---|
| **MCP（已有）** | 连接**外部系统与数据源**（纯文本/JSON 工具调用） | GitHub、Notion、数据库查询、外部 SaaS API |
| **Skills（已有）** | 沉淀**纯文本流程、规范与脚本指导** | 编码工作流、发布手册、排障清单 |
| **功能插件（本文设计）** | 扩展 **`pi-bot` 自身的交互能力、界面组件与会话功能** | 性能指标条（缓存命中/首字耗时/速度）、交互选择题卡、会话待办清单、密文采集卡、费用预算仪、代码审查清单、自定义表单工作流等 |

**设计铁律**：平台不针对任何单一功能写死特化接口，而是提供 **5 个正交的通用原语（Primitives）**，让外部作者和 Bot 可以自由组合出任意新功能。

---

## 2. 总体隔离架构

```mermaid
flowchart LR
  subgraph Web["Web 前端 (React + Vite)"]
    Slots["通用前端挂载点\n1. 消息脚注区 (Footer)\n2. 聊天交互卡 (app.ext-card)\n3. 右侧栏面板 (RightTaskPanel)\n4. 设置页表单 / 斜杠命令"]
    UiEngine["原生声明式 UiBlock 渲染器\n(可选兜底: 单文件 srcdoc iframe + postMessage)"]
    Slots --> UiEngine
  end

  subgraph Core["pi-bot 主进程 (Hono + pi-durable)"]
    Routes["src/routes/extensions.ts\n/api/extensions/* & /api/ext/:id/*\n(含主进程 secretRef 拦截)"]
    MgmtExt["extensions-mgmt 内置扩展\n(5 个 ext_* 平台管理工具)"]
    UserExt["用户扩展 (ext:<id>)\n按 Bot 作用域挂载进 extensionsForThread"]
    HostSvc["Platform.extensionHost\n(ExtensionHostService: 进程托管/熔断/状态同步)"]
    ExtDb["extensions.db (openDb + WAL)\n注册表 + 状态 + 卡片投影 + 尾部提醒 + Telemetry"]
    Sec["SecurityPolicy\n(严格对齐 strict / standard / open YOLO)"]
  end

  subgraph Runtime["隔离运行层"]
    Zero["模式 A: 纯声明式零进程 (runtime: none)\n消费 EntryTelemetry / State，0 内存开销"]
    Proc["模式 B: 独立 Node 子进程 (runtime: node)\n127.0.0.1:0 + 一次性随机 Token\n按需拉起 + 空闲回收 + 并行优雅退出"]
  end

  UiEngine -- "同源 JSON API" --> Routes
  Routes --> HostSvc
  MgmtExt --> Sec
  UserExt --> Sec
  UserExt -- "ext__<id>__<tool> (wrapLlmBlocks + 超时)" --> HostSvc
  HostSvc --> ExtDb
  HostSvc -- "HTTP + Bearer Token" --> Proc
  ExtDb -- "SSE: ext_state / ext_card" --> Web
  Zero -. "前端安全 AST 表达式求值" .-> UiEngine
```

---

## 3. 五大通用原语

### 原语 1：双运行模式（零进程纯声明式 + 独立 Node 子进程）
插件在 `manifest.json` 中自选运行模式：
- **模式 A：`runtime: "none"`（纯前端声明式，零后端进程）**
  - 适用于纯数据展示/计算/快捷命令插件（如消息性能指标、花费估算、模型标签、快捷提示词命令）。
  - 平台内置极简**安全 AST 表达式与模板求值器**（白名单运算：四则、条件、格式化、百分比，**绝不用 `eval` / `new Function`**），`ext_save` 时校验 AST 深度与长度上限；**任一引用字段为 `null`/`undefined` 或除零（`NaN`/`Infinity`）时，该 badge 静默不渲染**（绝不出现 `undefined ms` / `NaN tok/s`）。
- **模式 B：`runtime: "node"`（独立 Node 子进程，进程崩溃隔离）**
  - **通信协议**：主进程在 `127.0.0.1:0`（随机本地端口）启内部 Host HTTP 端点，同时为插件分配独立随机本地端口与**单次运行有效的高熵 Bearer Token**（无 Unix Socket 108 字节限制与跨平台坑）。
  - **依赖隔离**：默认鼓励零依赖单文件 `.mjs`（Node 24 原生能力），也允许插件在 `${PATHS.data}/extensions/<id>/` 携带私有 `package.json` + 独立 `node_modules`，绝不污染主仓库。
  - **生命周期**：默认 `on-demand`（按需拉起，空闲 5 分钟自动回收）；确需后台监听/轮询的可声明 `daemon: true`（异步非阻塞启动 + `1s→5s→30s` 退避重试 + 连续崩 3 次自动熔断发 `notice`）。
  - **并行优雅关闭**：`Platform.stop()` 并行向所有运行中的插件子进程发 `SIGTERM`，共享同一全局上限（**≤ 4 秒**，超时 `SIGKILL`），保证后续 `harness.close()` 准时刷盘 `runtime.db`。

### 原语 2：按 Bot 作用域真隔离的动态工具（`ext__<extId>__<tool>`）
- **命名空间彻底分离**：
  - 5 个平台内置扩展管理工具放进内置扩展 `extensions-mgmt`，命名为 `ext_inspect / ext_save / ext_test / ext_apply / ext_manage`（受 `prompts/tools/ext_*.md` 覆盖）；
  - 用户插件注册的工具统一用**双下划线前缀 `ext__<extId>__<toolName>`** 且全部 `deferred: true`，既绝不覆盖内置工具，也不会在 [`src/runtime/capabilities.ts`](../../src/runtime/capabilities.ts) 过滤动态工具时误伤内置 `ext_*` 工具。
- **`tool_search` 按 Bot 作用域真实隔离**：
  - **首选**：每个启用的用户插件注册为独立 `Extension`（名如 `ext:<extId>`），像 `routine-worker` 一样按 Bot 作用域（`global / selected / deny`）动态拼入 `extensionsForThread()`，使无权 Bot 在 `tool_search` 中**天然不可见**；
  - **备选**（若底座 `Registry` 打开后不可动态增删扩展）：使用单一共享桥接扩展，并在 [`src/plugins/index.ts`](../../src/plugins/index.ts) 包装 `tool_search` 按 `AppThread.botId` 过滤搜索结果。
- **保住前缀缓存（D168）**：
  - [`src/runtime/capabilities.ts`](../../src/runtime/capabilities.ts) 排除 `ext__` 前缀（同 `mcp_`）；
  - 在 `ThreadDoc` 增加会话级冻结字段 `frozenExtensions`（仿照 `frozenMcp`，只列当前 Bot 启用扩展的简短名称与摘要），启停扩展绝不击穿已有活跃会话的 Prompt Prefix Cache。
- **防提示词注入**：所有 `ext__*` 工具返回值一律经过 `wrapLlmBlocks(output, { source: 'extension', attrs: { ext, tool } })`（在 [`src/security/external-content.ts`](../../src/security/external-content.ts) 的 `ExternalSource` 登记 `'extension'`）。

### 原语 3：统一托管库 `extensions.db` + 零缓存击穿尾部提醒
- **所有持久化元数据统一收进 `extensions.db`**（经 [`openDb()`](../../src/util/db.ts) 打开，独立于 `bot.db` 与 `runtime.db`，不改 `BOT_DB_SCHEMA_VERSION`，避免双写与根目录配置漏备份）：
  - `ext_registry(ext_id, enabled, scope_json, source_json, installed_at, updated_at)`：启用态、Bot 作用域、来源与版本元信息；
  - `ext_state(ext_id, scope_type, scope_id, key, value_json, updated_at)`：`'global' | 'bot' | 'conversation'` 三级受控状态；
  - `ext_cards(card_id, ext_id, conversation_id, status, schema_json, payload_json, updated_at)`：聊天交互卡片的服务端权威 schema 与实时状态投影；
  - `ext_reminders(ext_id, conversation_id, text, updated_at)`：会话尾部提醒；
  - `entry_telemetry(entry_id, conversation_id, ttft_ms, tokens_per_second, tool_call_count, created_at)`：持久化只读运行指标（弥补 [`decode-timing-store.ts`](../../src/runtime/decode-timing-store.ts) 仅存进程内存 512 条 LRU、重启丢失的缺口）。
- **实时联动前端**：状态或卡片更新时经 `EventBus` 推轻量 SSE（`ext_state` / `ext_card`）；**SSE 断线重连（`sinceSeq > 0`）补拉时附带当前会话未终态卡片快照**，防断线期间仅更新卡片投影而漏刷新。
- **零缓存击穿的「尾部提醒（Tail Reminder）」**：
  - 借鉴 [`src/plugins/todo.ts`](../../src/plugins/todo.ts) 的 `beforeRequest`：插件通过 Host API 写入 `state.setReminder(conversationId, text | null)`（单插件 ≤ 500 字，单会话合计 ≤ 1500 字）；
  - 主进程维护**内存 write-through 缓存**（`beforeRequest` 热路径零 SQLite IO），读取时实时校验插件当前启用态与 Bot 作用域，文本经 `neutralizeProtocolTags` 转义并包裹 `<extension-reminder ext="...">` 后不可变拼在末尾 `user`/`toolResult` 消息上；在 `pi.reset` 与 `purgeBotConversations` 时自动清理对应行。

### 原语 4：统一声明式 `UiBlock[]` 引擎 + 四大通用挂载位 + `EntryTelemetry`
一套声明式积木定义驱动所有前端展示位，**原生 React 渲染，零 XSS、自动适配亮暗主题与移动端，主站升级 React/Tailwind 永不破坏旧插件**：

- **通用积木类型（`UiBlock`）**：
  - **展示类**：`markdown`、`badge_row`（轻量指标胶囊，支持颜色语义与 hover 提示）、`kv`、`list` / `checklist`（支持状态图标与行级点击动作）、`table`、`progress`、`callout`。
  - **交互类**：`actions`、`choice`（单选/多选 + 可选自定义输入）、`form`（字段支持 `text` / `textarea` / `number` / `select` / `toggle` / **`secret`**）。
- **`secret` 字段的端到端不漏明文闭环**：
  1. 前端掩码展示、提交后立即清空组件状态；
  2. `POST /api/ext/:extId/cards/:cardId/action` 在**主进程路由层**先查 `extensions.db` 里服务端存的 `schema_json`（不信任前端自报类型），抽出所有 `type: 'secret'` 字段明文，放入**纯内存、30 秒 TTL、单次消费**的 `Map<secretRef, { value, botId, extId, cardId, expiresAt }>`；
  3. 传给插件子进程 `onAction` 的 payload 仅含 `{ secretRef: 'sec_...' }`（**明文绝不经过子进程 HTTP、绝不进 `extensions.db`、绝不进日志与模型上下文**，`onAction` 结束后 `finally` 立即清除未消费引用）；
     **边界（别的字段不要当成本保护）**：这条只覆盖**卡片里声明了 `type: 'secret'` 的字段**。同一个卡片里的普通 `text` / `textarea` / `number` / `select` / `toggle` 字段原样进 payload，和其他普通字符串一视同仁；`iframe` 视图（`ui.inspectorPanel.html` / `uiBlock.type === 'iframe'`）是插件自己写的页面，里面输入的内容不经此路 —— 要用隔离存储就得写成 `type: 'secret'` 字段 + `host.saveBotSecret(keyName, secretRef)`，否则插件拿到的是明文；
  4. 插件调 `host.saveBotSecret(keyName, secretRef)` 时，主进程**强制按 `secretRef` 绑定的 `(botId, extId)` 落库**（禁止插件指定任意 `botId` 越权），底层复用 `setBotSecretWithUndo` + `validateSecretName` + `BLOCKED_SECRET_NAMES`（[`src/domain/secrets.ts`](../../src/domain/secrets.ts)）；全局 `onError` 不记录原始请求体。
- **四大通用前端挂载位**：
  1. **聊天交互卡片（独立不可变 `app.ext-card` entry）**：
     - 插件调 `host.emitCard({ cardId, title, blocks, closeOnUserMessage? })` 写入不可变展示 entry（`showTools = false` 时同样可见）；
     - 完整接线清单：
       - [`src/contracts/thread.ts`](../../src/contracts/thread.ts)：新增 `role: 'ext-card'` 与 `extCard?: ExtCardView`；
       - [`src/runtime/live-view-entries.ts`](../../src/runtime/live-view-entries.ts)：在 `if (!message)` 前识别 `app.ext-card`，经 `FormatThreadEntryDeps.extCardOf(cardId)` 投影实时状态，并接入 `countsAsUnread`；
       - [`src/runtime/live-view.ts`](../../src/runtime/live-view.ts) 的 **`indexEntry` 跳过 `role === 'ext-card'`**（防止卡片/表单状态污染 `memory.db`）；
       - `host.sendReplyToBot(conversationId, text)` 写入专用内部 `kind: 'app.ext-action-reply'`，并加入 `live-view-entries.ts` 隐藏列表（参照 `app.secret-answer`，避免时间线冒出幽灵用户气泡）；
       - [`web/src/features/chat/entry/rowModel.ts`](../../web/src/features/chat/entry/rowModel.ts)：接入回合分组与头像头逻辑；`useAppEvents.ts` 收到 `ext_card` 事件时不可变替换 entry 触发 `ChatEntryRow` memo 重渲染。
  2. **运行指标卡（`runtimeMetrics`）与消息脚注区（`messageFooter`）+ 补齐 `ThreadEntry.telemetry` 数据源**：
     - `runtimeMetrics` 挂在 [`RuntimeSection.tsx`](../../web/src/features/inspector/RuntimeSection.tsx) 内的通用槽位 [`RuntimeMetricsSlot.tsx`](../../web/src/features/extensions/RuntimeMetricsSlot.tsx)，任何已启用扩展均可声明响应式指标卡并汇总至折叠态摘要；仓库首个内置扩展 [`extensions/perf-metrics/manifest.json`](../../extensions/perf-metrics/manifest.json)（`builtin: true`、不可移除、可停用/按 Bot 范围/按项配置）即承载原缓存命中率 / 首字耗时 / 输出速度三栏；
     - 在 [`src/contracts/thread.ts`](../../src/contracts/thread.ts) 给 `ThreadEntry` 新增可选 `telemetry?: EntryTelemetry`（`inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheHitRatio`、`ttftMs`、`tokensPerSecond`、`model`、`provider`、`durationMs`、`toolCallCount`）；
     - 在 [`formatThreadEntry`](../../src/runtime/live-view-entries.ts) 从 `EntryRecord.model[0]` + `decodeTiming`（回退查 `extensions.db` 的 `entry_telemetry` 表）统一投影；
     - 在 [`MessageBubbleRow.tsx`](../../web/src/features/chat/entry/MessageBubbleRow.tsx) 挂载 `messageFooter` 时将指标本身置于悬停隐身容器之外（确保指标常驻可见；存在指标时复制/回复按钮经 `trailingActions` 同行并排在右侧，避免闲置时下方多占一行空白），并通过按 `botId + extRevision` 稳定的引用传入 [`ChatEntryRow`](../../web/src/features/chat/ChatEntryRow.tsx)（加入 `chatEntryRowPropsEqual`）保住全时间线 memo 性能。
  3. **右侧检查器折叠区（`inspectorPanel`）**：挂在 [`RightTaskPanel.tsx`](../../web/src/features/board/RightTaskPanel.tsx)，按当前 Bot 作用域显示。
  4. **设置页表单 & 斜杠命令（`configSchema` + `commands`）**：[`SettingsModal.tsx`](../../web/src/features/settings/SettingsModal.tsx) 新增 `React.lazy` 页签（外包 `<ErrorBoundary>` + `<TabSkeleton>`，符合 D221）；`commands` 注册进 [`CommandPalette.tsx`](../../web/src/shell/CommandPalette.tsx)。
- **高级自定义视图兜底（Phase 3 可选）**：仅支持**单文件自包含 HTML 走 `<iframe sandbox="allow-scripts allow-forms" srcdoc={...}>` + 纯 `postMessage`**，不发 HTTP 子资源请求，零 401/403/CORS 冲突。

### 原语 5：与平台完全一致的安全模型（`strict / standard / open (YOLO)`）
在 [`src/contracts/settings.ts`](../../src/contracts/settings.ts)、[`src/domain/security.ts`](../../src/domain/security.ts) 与 [`src/runtime/approvals.ts`](../../src/runtime/approvals.ts) 显式接入 3 项标准能力：

| 新增能力 | 覆盖操作 | `strict` | `standard` | `open`（YOLO） |
|---|---|---|---|---|
| `extension.manage` | `ext_test`（含装依赖与试运行）、`ext_apply`、`ext_manage`、外部安装 | `ask` | `ask` | **`allow`** |
| `extension.tool.read` | 插件声明 `risk: "read"` 的只读工具 | `ask` | `allow` | **`allow`** |
| `extension.tool.write` | 插件声明 `risk: "write"` 的写操作工具 | **`deny`** | `ask` | **`allow`** |

- **审批闭环保障**：
  1. `ApprovalsDeps` 注入 `extensionToolRisk?: (toolName: string) => 'read' | 'write' | undefined`，任何未登记或异常的 `ext__*` 工具**默认 fail-closed 判为 `extension.tool.write`**（堵死未知工具静默 `allow` 漏洞）；
  2. 在 [`src/runtime/risk-classifier.ts`](../../src/runtime/risk-classifier.ts) 的 `analyzeToolCallRisk` 中把 `ext_test` / `ext_apply` / `ext_manage` 标记为 `sensitiveTarget: true`，防止 `standard + autoMode` 下 LLM 分类器静默放行草稿代码执行；
  3. **诚实安全声明**：UI 与文档明确告知——Node 插件子进程与 `bash` 同属 OS 同用户边界（提供崩溃隔离而非 OS/容器沙箱，无法阻止恶意插件读盘访问本机文件）；`secret` 卡片机制防的是明文进入对话/记忆/模型上下文/插件业务态/日志；`open`（YOLO）模式下 Bot 可自主完成插件编写、测试与启用。

---

## 4. 泛化验证：6 个不同场景检验原语零写死

| 插件场景 | `runtime` | 用到的原语组合 | 核心平台需写特化代码？ |
|---|---|---|---|
| **1. 缓存命中 / 首字耗时 / 输出速度（首个内置扩展）** | `none`（0 进程） | `runtimeMetrics` + `messageFooter` + `EntryTelemetry` + 安全 AST 模板 | **0 行** |
| **2. Bot 提问题让用户单选/多选** | `node` | 工具 `ext__poll__ask` + `emitCard(choice + actions)` + `onAction` 回传 `sendReplyToBot` | **0 行** |
| **3. Bot 的会话待办清单（Todolist）** | `node` | 工具 `ext__todo__*` + `state(conversation)` + `setReminder` 尾部提醒 + `inspectorPanel(checklist)` | **0 行** |
| **4. 弹出密码/API Key 采集框** | `node` | 工具 `ext__vault__ask` + `emitCard(form[secret])` + 主进程 `secretRef` 拦截 + `host.saveBotSecret` | **0 行** |
| **5. 个人花费与 Token 预算仪（拓展）** | `none` / `node` | `inspectorPanel(progress + kv)` + `configSchema` + `EntryTelemetry` | **0 行** |
| **6. 代码/文章 Review 批注确认卡（拓展）** | `node` | 工具 `ext__review__propose` + `emitCard(checklist + form)` + `onAction` 回传批注 | **0 行** |

---

## 5. Bot 造插件与外部安装（5 工具精简闭环）

- **内置 Skill**：`skills/plugin-author/`（`SKILL.md` + `references/manifest-schema.md` + `references/ui-blocks.md` + `references/host-sdk.d.ts` + 4 类参考范例）。
- **5 个平台管理工具**（全部 `deferred: true`，放进内置扩展 `extensions-mgmt`，补齐 `prompts/tools/ext_*.md` 与 `ROUTINE_SESSION_CAPABILITY_VIEW.omit`）：
  1. `ext_inspect`（只读三合一：列表 / 读源码 / 查日志与崩溃堆栈）
  2. `ext_save`（原子写入草稿区 `extension-drafts/<id>/`，支持 `cloneFrom` 魔改已有插件，自动做 Manifest/AST/语法静态检查）
  3. `ext_test`（按需隔离装草稿依赖 + 临时子进程实测 `/health`/工具/卡片 `onAction`，受 `extension.manage` 控制）
  4. `ext_apply`（原子切换草稿为生效版并备份旧版到 `extension-backups/`，或一键回滚，受 `extension.manage` 控制）
  5. `ext_manage`（启停与修改 Bot 作用域，受 `extension.manage` 控制）
- **外部安装与分享**：设置页支持上传 `.zip`（登记 `MULTIPART_ROUTES`）、贴 Git URL 浅克隆导入与一键导出 `.zip`；修改/定制扩展直接在对话中通过 `plugin-author` skill 驱动智能体完成。

---

## 6. 目录、备份、回收站与门禁清单

```text
<repo>/extensions/<ext-id>/          # 随仓库发布的内置扩展（只读，如 perf-metrics；不可删除，可停用/配置/按 Bot 作用域）
~/.pi-bot/
  extensions.db                      # openDb() + WAL：注册表 / 状态 / 卡片 / 提醒 / EntryTelemetry
  extensions/<ext-id>/               # 生效版代码与私有 node_modules（排除在每日备份 tar 外）
  extension-drafts/<ext-id>/         # Bot 草稿工作区
  extension-backups/<ext-id>/<ts>/   # 覆盖升级保留的历史快照（最近 3 版）
  trash/extensions/<date>/<ext-id>/  # 卸载进独立回收站子目录（不撞 Bot 回收站正则）
```

**开工必改的仓库门禁与运维清单**：
1. **`Platform` 挂载名**：使用 **`readonly extensionHost: ExtensionHostService`**（严禁占用已有私有字段 `extensions`，不新增 `Platform` 公开方法，保住 `test/mg-memory-service.test.ts` 与 `test/prompt-extract-finish.test.ts`）。
2. **备份与清理 4 处同步**：
   - `src/cli/upgrade-backup.ts` `BACKUP_TARGETS` 加 `'extensions.db'`；
   - `src/runtime/maintenance.ts` `DAILY_BACKUP_TARGETS` 加 `'extensions.db'`；
   - `src/runtime/maintenance.ts` `DAILY_FILE_RE` 正则加 `extensions`（防旧备份文件永不清理撑爆磁盘）；
   - `test/daily-backup.test.ts` 同步更新预期库数量；`MaintenanceService` 挂载 `trash/extensions/` 7 天物理清理。
3. **提示词与工具门禁**：
   - `test/prompt-extract-finish.test.ts` 放行动态用户扩展（`ext:<id>`），5 个内置工具走 `prompts/tools/ext_*.md`；
   - `test/prompt-resident-tools.test.ts`、`ROUTINE_SESSION_CAPABILITY_VIEW.omit`、`prompts/budget.json` 登记 5 个延迟工具；
   - `test/prompt-terms.test.ts`：全部提示词/工具描述/报错文案严禁出现禁用术语（统一用 `主对话` / `任务`）；
   - `src/security/external-content.ts` 登记 `'extension'` 来源；
   - `src/routes/write-guard.ts` 把 `.zip` 上传路由加进 `MULTIPART_ROUTES`；
   - 紧急开关：`PI_BOT_SAFE_MODE=1` 跳过全部用户扩展加载。

---

## 7. 三期实施路线

### Phase 1：底座 + 首个内置扩展 + 声明式卡片闭环（MVP）
- 核实 `@earendil-works/pi-durable` `Registry` 热插拔 `.d.ts` → 实现 `extensions.db`（含 `entry_telemetry` 与备份 4 处同步）+ `Platform.extensionHost`（支持内置 `extensions/` + 用户 `<data>/extensions/` 发现、子进程 `127.0.0.1:0` + 随机 Token + 熔断 + 4s 并行优雅退出 + `PI_BOT_SAFE_MODE`）
- 按 Bot 作用域隔离注册 `ext:<id>` + `frozenExtensions` + write-through `beforeRequest` 尾部提醒 + `wrapLlmBlocks` + 3 项安全能力对齐 `strict/standard/open`
- `ThreadEntry.telemetry` 投影 + `app.ext-card` 全链路（含 `secretRef` 主进程拦截、`indexEntry` 跳过、`app.ext-action-reply` 隐藏、SSE 重连同步）
- 前端原生 `UiBlock` 渲染器 + `ui.runtimeMetrics` + `ui.messageFooter`（安全 AST 表达式、memo 稳定）+ `RightTaskPanel` 面板槽
- 首个真正内置扩展：`extensions/perf-metrics` 承接「缓存命中率 / 首字耗时 (TTFT) / 输出速度 (TPS)」指标栏（后续可继续逐步将其他内置功能拆成内置扩展）

### Phase 2：Bot 自造插件闭环 + 外部导入分享
- `skills/plugin-author/` + `extensions-mgmt` 5 个工具（`ext_inspect / ext_save / ext_test / ext_apply / ext_manage`）
- 设置页「扩展管理」懒加载 Tab（`configSchema` 自动表单、启停、Bot 作用域、日志、回滚）
- `.zip` 上传/导出 + Git URL 浅克隆导入 + `trash/extensions/` 回收站清理

### Phase 3：增强体验（按需开启）
- ✅ `manifest.commands` 接入命令面板（⌘K）与输入框 `/` 斜杠补全（支持 `promptTemplate` 含 `{{args}}` 展开，及 `node` 扩展 `actionId` 后端动作调用 `POST /api/ext/:extId/command`）
- ✅ 高级单文件 `srcdoc` 沙盒 `<iframe>` 兜底插槽（`UiBlock` `type: "iframe"` 与 `ui.inspectorPanel.htmlFile`，`sandbox="allow-scripts allow-forms"`、严格内联 CSP、`window.piBot` 频道隔离 `postMessage` 协议与浅/深主题 CSS 变量实时同步）
- ⏭ 后续按需推进：逐步将其他内置能力拆分为内置扩展
