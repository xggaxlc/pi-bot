# `@earendil-works/pi-durable` 1.5.2 → 1.8.0 升级方案

> 制定日期：2026-12-03｜最近更新：2026-12-04｜当前状态：Phase 1 已合入（PR #606 / `v0.40.26`）；Phase 2 #1（`feat/fit-images-extension`）与 #2（`feat/signal-approval-card-hold`）已实现待 Review；#3 按需评估

## 1. 背景与现状

- `pi-bot` 自 `v0.40.14`（提交 `9dd6e4b6`）起将 `@earendil-works/pi-durable` 精确锁定在 `1.5.2`，并将其余 `@earendil-works/*` 包对齐在 `1.5.2`。
- 锁定原因是需要通过 `patches/@earendil-works+pi-durable+1.5.2.patch` 给 `dist/env/decode.js` 与 `dist/env/node.js` 注入 `LegacyAwareStreamDecoder`（Windows 控制台 GBK/CP936 等传统编码逐行回退），并由 `scripts/check-pi-durable-patch.mjs` 在 `postinstall` 与 `npm run check` 时强校验版本等于 `1.5.2`。
- 上游 `@earendil-works/pi-durable` 最新版本为 **`1.8.0`**（2026-12-03 发布，期间经历 `1.6.0` / `1.6.1` / `1.7.0` / `1.8.0`）：
  - `1.8.0` 的 `dist/env/decode.js` 仍未内置 Windows 传统代码页回退，因此不能移除该补丁；
  - `1.8.0` 修复了 Windows Git Bash 找错 WSL `System32\bash.exe`（#12408）、>8 KB / 换行符命令静默截断（`PI_BASH_COMMAND` 环境变量传参，#12340）、`NodeTextLineReader` 超长行 $O(n^2)$ 扫描（#12224）、`SqliteStorage` 扫描编译（`BOUND_LIMIT`）及 `observeConversation` / `observeTaskGraph` 闭包内存泄漏（ERNDL-1289）；
  - 同时引入了 `ToolPark` + `defineSignal` + `beforeTool` sleep、`createFitImagesExtension`、`FileSystem.flushDir`、以及 `SqliteStorage` Schema v3（索引列去 JSON 化）等重大变更。

## 2. 总体策略：两阶段解耦

将升级拆为两个互相独立、风险可控的阶段：

- **Phase 1（纯底座对齐 PR）**：只把 `@earendil-works/*` 全家桶升级至 `1.8.0`（`@earendil-works/pi-durable` 精确锁 `"1.8.0"`），重做 Windows 编码补丁，最小必要修复 4 处编译断点与 `runtime.db` Schema v3 直读测试，保持现有业务语义、扩展结构与提示词快照（`prompt:snapshot`）不变。
- **Phase 2（底座稳定后分拆独立小 PR 按需接入新特性）**：
  1. **工具返回图片限额压缩（已实现，分支 `feat/fit-images-extension`）**：复用现有 `sharpImageProcessor` 接入 `@earendil-works/pi-durable/images/fit`（`createFitImagesExtension`），为 MCP / 外部插件 / `codemode` 返回图片加上限保护（不替换原生 `sharp`）。
  2. **审批与挂起流重构（已实现，分支 `feat/signal-approval-card-hold`）**：使用 `beforeTool` sleep + `defineSignal` 改造 `src/plugins/security.ts` 的顶层工具审批（免除审批后的二次 LLM 重推理）与 `src/runtime/card-hold.ts` 的 50ms 轮询。
  3. **按需能力评估**：若需在 `codemode` 沙箱内按单个 MCP 服务调用 `describeNamespace()`，再单独将 `mcp` 拆分为按 server 注册的扩展；`SubmissionDraft.notify` + `ToolPark` 与无状态 MCP `2026-07-28` 按业务需求启用。

## 3. Phase 1 实施清单

### 3.1 依赖对齐与 Windows 解码补丁重做
- 将 `package.json` 中的 `@earendil-works/*` 全部更新至 `1.8.0`（`@earendil-works/pi-durable` 保持精确版本 `"1.8.0"`，保证 `RemoteExecutionEnv` 通过 `@earendil-works/pi-env@1.8.0` 提供 `FileSystem.flushDir`）。
- 基于 `@earendil-works/pi-durable@1.8.0` 重新生成 `patches/@earendil-works+pi-durable+1.8.0.patch`，移除 `+1.5.2.patch`，并更新 `scripts/check-pi-durable-patch.mjs` 的 `EXPECTED_VERSION` 为 `'1.8.0'`。
- 保留 `sharp` 与 `sharpImageProcessor`，本阶段不切换 `@earendil-works/pi-images`。

### 3.2 修复 `1.6.0`～`1.8.0` 破坏性 API 变更
1. **`src/runtime/card-hold.ts`**：`runEndTask` 更名为 `hookTask`（`1.6.0`）。
2. **`src/plugins/memory.ts`**：`beforeCompact` 拒绝返回 `{ decline: true }` 改为 `{ kind: 'decline' }`（`1.6.1`）。
3. **工具包装处理 `ToolPark` 联合类型**：`src/plugins/shell.ts`、`src/plugins/index.ts`（`tool_search`）、`src/plugins/coding/file-tools.ts` 调用上游工具 `.execute()` 后需先判别并透传 `ToolPark`（`'kind' in result`），再读取或展开结果字段（`1.6.0`/`1.6.1`）。
4. **Codemode 命名空间兼容**：`1.6.0` 删除了 `CodemodeNamespace` 与 `CodemodeToolOptions.namespaces`（改用 `Extension.namespace`）。Phase 1 不改变单 `mcp` extension 架构，改为本地保留最小命名空间描述类型供 `src/plugins/codemode.ts` 的 `createCompactCodemodeSection` 分组渲染，并移除 `createCodemodeExtension({ namespaces })` 传参，保持提示词输出不变。

### 3.3 `runtime.db` Schema v3 适配与测试更新
- `1.8.0` 在 `SqliteStorage` schema v3 中把 `tasks.kind`、`submissions.request_id`、`documents.kind`、`documents.key_value` 从 JSON 字符串字面量迁移为纯文本（`json_extract(col, '$')`）。
- 生产代码 `src/cli/upgrade-guard.ts` 的 `normalizeTaskKind()` 已兼容 JSON 与纯文本两种格式；`src/runtime/delete-cascade.ts` 仅按数值 id 查询，不受影响。
- 以下直读/直写 `runtime.db` 的测试需同步适配为纯文本口径（或双格式兼容读取）：
  - `test/receipt-issue506.test.ts`、`test/receipt-issue508.test.ts`、`test/receipt-issue512.test.ts`、`test/receipt-issue518.test.ts`、`test/receipt-issue519.test.ts`、`test/receipt-queue-real-path.test.ts`、`test/receipt-state-machine.test.ts`
  - `test/change-fold.test.ts`
  - `test/upgrade-guard.test.ts`、`test/legacy-task-kinds.test.ts`
- 新增/保留一条从 `1.5.2` JSON 编码 `tasks.kind` 经 `openNodeSqliteStorage` v3 迁移到 `1.8.0` 纯文本后的在途检查回归验证。

## 4. 运维与回滚边界（重要）

- `1.6.0` 将内置任务版本升至 `pi.tool` v4、`pi.generation` v3；`1.8.0` 将 `runtime.db` 升至 `durable_schema` v3。
- `1.5.2` 的 `applySqliteMigrations` 遇到高于 v2 的库会拒绝打开（`SQLite schema version 3 is newer than supported version 2`）。
- **结论**：一旦线上实例升级到包含 `pi-durable 1.8.0` 的版本，若要降级回 `1.5.2` 时代的代码，**必须同时从升级前备份恢复 `runtime.db`**，不能只回退代码而不回退库。

## 5. Phase 2 实施摘要（#1 与 #2）

### 5.1 `#1` 工具返回图片限额压缩（`feat/fit-images-extension`）
- **`src/plugins/index.ts`**：在 `PLUGIN_META` 最末注册 `{ id: 'fit-images', alwaysOn: true }`，并在 `buildExtensions` 中追加 `createFitImagesExtension(sharpImageProcessor)`。保留原生 `sharp`（`src/media/image-process.ts`）与 `src/plugins/coding/image-read.ts` 不变；其余如 MCP、外部插件、`codemode` `image()` 返回的超大或非标准格式图片统一按当前模型上限自动压缩、转码或省略（见 `test/fit-images.test.ts`）。

### 5.2 `#2` 审批休眠与卡片挂起 Signal 改造（`feat/signal-approval-card-hold`）
- **顶层工具审批零重推理**：
  - `src/runtime/approvals.ts` 定义 `ToolApprovalSignal`（`app.tool_approval` v1），`decideApprovalWithStatus()` 通过 `harness.signal(taskId, ToolApprovalSignal.key(id), payload)` 定向唤醒挂起中的 `ToolTask`；仅当 `harness.signal` 返回 `'closed'` 或 `'not_found'`（例如 `codemode` 嵌套调用或历史遗留待批任务）时回退 `claimResolvedBatchForNotification`（`app.approval-resume`）。
  - `src/plugins/security.ts` 对顶层调用（`!parentCallId`）改用 `api.memo('pi-bot.security.approval')` 保存 `approvalId` 并返回 `{ sleep: { signals: [ToolApprovalSignal.key(approvalId)] } }`；被信号唤醒时在同一次 `beforeTool` 内读取信号与数据库状态并重检策略（单次 `ask` 仅授权当前已批 `approvalId`，避免连带放行未批同工具）。
  - `codemode` 沙箱嵌套调用（`call.parent` 存在）因运行在内存 VM isolate 内无法跨进程休眠，仍保持同步 `{ block }` + `nestedDeferrals` 与 `afterTool` 终止冒泡，避免长阻塞或死锁。
- **`card-hold` 事件唤醒与状态映射**：
  - `src/runtime/card-hold.ts` 定义 `CardHoldWakeSignal`（`app.card_hold.wake`），用持久化的 `runtime.commit({ status: 'sleeping', until, signals, checkpoint })`（外加 `2000ms` 兜底检查以承接带外数据库关闭）替代 `50ms` `sleepUntil` 与内存 `setTimeout` 轮询；进程重启时通过 `TaskInspection.record.id` 还原运行中挂起任务。
  - `src/runtime/conversation-service.ts` 在无活跃 `generation` 且活跃工具全部处于 `'sleeping'` 时向状态观测上报 `'waiting'`；`web/src/lib/processGroup.ts` 将 `'sleeping'`/`'waiting'`/`'pending'` 统一映射为进行中状态 `'pending'`。
