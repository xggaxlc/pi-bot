# Cordis Kernel Plugins 完整参考

在 `ext_inspect` / `ext_save` / `ext_test` / `ext_apply` / `ext_manage` 中传入 `kind: "kernel"`，即可创建、校验、测试、发布、热挂载与回滚同进程全栈插件。

## 1. 目录结构与 `plugin.json`

插件存放在 `${PI_BOT_DATA}/kernel-plugins/<plugin-id>/`（仓库内置只读插件位于 `kernel-plugins/<plugin-id>/`）：

```text
<plugin-id>/
  plugin.json   # 清单：id / name / version / description / entry / clientEntry? / inject? / provides? / configSchema? / botConfigSchema?
  index.ts      # 服务端入口（Node 24 原生支持 .ts / .mts / .mjs / .js）
  client.tsx    # 可选：前端 React UI 插槽入口（esbuild 按需打包）
```

> `id` 必须匹配 `^[a-z][a-z0-9-]{1,47}$` 且与目录名一致。`clientEntry` 仅在需要前端 UI 时声明。可选 `"platformWide": true` 用于平台级插件：范围始终归一为 `global`（`off` 转为 `enabled: false`，`selected`/`deny` 保留原 `enabled` 与配置），卡片仅保留启停开关。

## 2. 核心服务清单（`ctx.*`）

| 服务名 | 常用 API 与约束 |
| --- | --- |
| `store` / `db` / `events` | Bot/分组配置、业务库、全局 `EventBus`（订阅须 `ctx.effect(() => off)`） |
| `models` / `memory` / `approvals` | 模型目录、记忆检索、统一审批控制器（`registerRequesterResolver` 注册审批卡发起人解析） |
| `conversations` / `work` / `collab` | 原生 + ACP 会话服务、工单与协作 |
| `scheduler` / `followUps` / `swarms` | 定时任务、跟进提醒、`ctx.swarms.listSwarms({})` 等 |
| `feishu`（内置插件动态提供） | 由 `kernel-plugins/feishu` 通过 `ctx.provide('feishu', ...)` 提供，含 `ctx.feishu.link.state(botId)`、`ctx.feishu.service.sendToGroup({ botId, conversationId, session: 'dm', requestId, text })`（**勿传 `'other'`**，outbox 会直接拒绝） |
| `webhooks` / `browserExt` | Webhook 收件箱、浏览器扩展中继 |
| `harness` | `ctx.harness.registerExtension({ pluginId, extension, toolRisks, matchThread?, toolMeta? })`：`extension.name` 必须为 `kernel:<id>` 或 `kernel:<id>:*`，禁止覆盖内置扩展或核心/保留/同插件重名工具；`toolRisks` 未标 `'read'` 一律 fail-closed 为 `'write'`；`toolMeta` 的 `pathArgs` / `describeApproval` / `activityCategory` / `labels` 对所有插件生效，但 `capability` 只对内置插件生效（第三方声明的 `capability` 一律被剥除，落回 `extension.tool.read` / `extension.tool.write`） |
| `acp` | `ctx.acp.registerTool({ pluginId, name, description, inputSchema, risk, sessionKinds?, isVisible?, disallowedSessionMessage?, approvalLabel?, meta?, execute })` 与 `ctx.acp.registerPromptSection({ pluginId, id, tag, sessionKinds, render, onClearedNotice? })`：`sessionKinds` 合法值为 `'dm' | 'assignment' | 'subagent' | 'routine' | 'swarm' | 'swarm_coordinator'`；禁止与内置/保留工具重名 |
| `http` | `ctx.http.mountApi(id, honoApp)` → `/api/p/<id>/*`（受鉴权保护）；`ctx.http.mountWebhook(id, honoApp)` → `/api/webhooks/p/<id>/*`（公开，插件须自行验签）；`ctx.http.mountWs(id, handler, { path?, auth?, handleProtocols? })` → `/api/p/<id><path>`（默认 `/ws`，`auth: 'session' | 'custom'`，卸载/重载自动以 `1001` 关闭活跃连接） |
| `lifecycle` | 生命周期钩子 `onBeforeResume` / `onReady` / `onBeforeStop` / `onBotPurged` / `onRetention` / `onConversationRunEnded`，以及 `dataDir`、`isTestMode`、`listTrashBots`、`resetThread`、`harness`、`subscribeConversation`、`refreshBeforeDispatch`、`isConversationRecovering`、`hasActiveAcpRun` |
| `media` | 宿主原生 `sharp`：`encodeRaw(raw, { width, height, channels, format, quality?, removeAlpha? })`、`transcode(input, { format, quality?, maxWidth?, maxHeight?, fit? })`、`metadata(input)` |
| `uploads` | `storeInboundAttachments`、`buildNativeContent`、`trashBotUploads`、`uploadPath`、`uploadUrl`、`listBotUploads`、`detectImageMime`、`readOutboundFile`（内置 `O_NOFOLLOW` 与 `outbound-files` 校验） |
| `channels` | `ctx.channels.ingest(...)`、`registerAdapter`、`registerWakeSource`、`registerReceiptHandler`、`registerEntryKind`、`submitNativeInput`、`inspectSubmission`、`readNativeOutcome`、`readAcpTurn`、`abortSubmission`、`parkedOnApprovalSince`、`enqueuePersistedAcpWake`、`hasPersistedAcpWake` |
| `storage` | `ctx.storage.openDb(id)`：隔离目录 `${PI_BOT_DATA}/plugin-data/<id>/` 下的 WAL SQLite |
| `secrets` | `ctx.secrets.scoped(id)`：`${PI_BOT_DATA}/secrets/plugins/<id>.json`（`0o600`），提供 `get` / `set` / `list` / `delete`；损坏 JSON 直接抛错防覆盖，拒绝原型键，并自动纳入输出脱敏 |
| `plugins` / `logger` | 内核插件宿主 API 与带前缀日志器 |

## 3. 前端 UI、CSS、工作台原语与 8 个插槽（`client.tsx` / `pi-bot/client`）

服务端通过 `esbuild` 按需编译 `clientEntry`（`tsconfigRaw: '{}'`，上限 `2 MiB`），宿主单例重映射 `react`、`react/jsx-runtime`、`react-dom`、`motion/react`、`pi-bot/client`，其余包支持从插件自身 `node_modules`（带 containment 校验）与相对路径打包，并支持 `import './foo.css'`（自动注入/复用/清理 `<style data-kernel-plugin-css="<id>">`）。

`pi-bot/client` 导出：`slots`、`panels`、`commands`、`api`、`useSlice`、`useI18n`、`Button`、`Switch`、`ErrorBoundary`、`Hint`、`SegmentedControl`、`cn`、`copyText`、`usePresence`、`defineClientPlugin`、`Surface`、`ConfirmDialog`、`AttachmentList`、`CollapsibleTextBubble`、`EntryTimestamp`、`resolveSafeHttpUrl`、`QrCode`、`toolLabels`、`theme`、`motion`、`AnimatePresence`、`useReducedMotion`、`LayoutGroup`。

- **`ctx.panels`**（渲染于通用 `WorkspacePanelDock`）：`register` / `list` / `open` / `close` / `toggle` / `isOpen` / `getOpenIds` / `subscribe` / `getVersion`，可声明 `showInHeader` 与 `showInCommandPalette` 自动接入顶栏按钮与命令面板。
- **`ctx.commands`**：`register` / `list` / `subscribe` / `getVersion`，注册操作到 `CommandPalette`。

| 插槽名 | 形状 | 挂载位置与 Props / Meta |
| --- | --- | --- |
| `entry.renderer` | `keyed`（按 `entry.kind`） | 聊天消息行自定义渲染（`{ entry, activeBot, allBots }`） |
| `inspector.section` | `list` | 右侧任务检查面板（`{ activeBot, conversationId }`） |
| `sidebar.section` | `list` | 侧栏扩展区（`{ activeBot, bots }`） |
| `chat.overlay` | `list` | 主聊天区浮层（`{ activeBot, conversationId }`） |
| `bot.settings.tab` | `keyed`（按 Tab `id`） | 编辑 Bot 弹窗标签页（`{ bot }`，`meta: { id, label, shortLabel? }`） |
| `app.settings.tab` | `keyed`（按 Tab `id`） | 应用设置弹窗标签页（`{ activeBot, bots }`，`meta: { id, label }`） |
| `runtime.metrics` | `list` | 工作台「运行状态」指标卡区（`{ liveState, botId, isAcpBot }`，`meta?: { summarize?(liveState, locale): string[], hasContent?(liveState): boolean }`） |
| `message.footer` | `list` | 助手回复气泡底栏标签区（`{ entry, botId, telemetry? }`，`meta?: { hasContent?(telemetry, entry): boolean }`；务必实现 `meta.hasContent`，否则不会显示空条目底栏且不影响悬浮操作） |

> 务必通过 **`ctx.slots` / `ctx.panels` / `ctx.commands`** 注册（而不是全局单例），这样宿主会自动绑定 `pluginId` 与 Bot `scope` 过滤并在卸载/热重载时自动清理。清理函数必须写成 **`ctx.effect(() => off)`**，绝不要写成 `ctx.effect(off)`。
> 样式优先使用平台已编译的 CSS 变量（如 `var(--bg-surface)`、`var(--bg-surface-2)`、`var(--border-subtle)`、`var(--text-primary)`、`var(--text-muted)`、`color-mix(...)`），避免在未知变量上使用 Tailwind `/NN` 透明度后缀。

## 4. 独立依赖、安全与生命周期保证

- **独立 npm 依赖**：外部插件可放 `package.json`，后端 `module-hooks.ts` 未命中宿主单例（含 `hono/*` 等共享包子路径）时回落到插件 `node_modules`；`ext_apply` 与回滚在声明依赖一致时保留既有 `node_modules`，依赖不一致的回滚照常执行（不携带旧 `node_modules`），若插件进入 `error` 则调用 `installDeps` 即可恢复。安装依赖在隔离临时目录运行 `npm install --omit=dev --no-audit --no-fund [--ignore-scripts]`，成功后只同步 `node_modules` 与锁文件/改动的 `package.json` 到线上目录（保留 `.git`、符号链接和其他文件），通过 `ext_manage({ kind: 'kernel', id, installDeps: true, allowScripts? })` 或 `POST /api/kernel-plugins/:id/install-deps` 调用（默认禁用安装脚本）。
- **并发串行化**：`PluginKernel` 与 `KernelPluginCreatorService` 均对启停、重载、发布、回滚与卸载加锁，避免僵尸 Cordis fiber 或磁盘竞态。
- **先落库后挂载**：`ext_apply` 会在调用 `reloadPlugin` 前先写入 `enable` / `scope` / `config`，所以 `enable: false` 不会误执行 `apply()`。
- **多文件热重载**：`module-hooks.ts` 会把 `?v=` / `?creatorTest=` 查询参数透传到同插件根目录内的相对导入（并拦截跨插件目录逃逸）。
- **`scope` 全链路生效**：`scope: 'off'` 时服务端 `GET /api/kernel-plugins/clients` 与 `/client.js` 直接跳过；`selected` / `deny` 在前端按 `botId` 过滤（`app.settings.tab` 为平台级插槽，不按 `bots`/`deny` 过滤，仅 `off` 隐藏）；配置/scope 变更时 `KernelClientPluginLoader` 会自动 re-apply 并复用缓存 CSS。
- **认证与逃生门**：浏览器锁屏/登出自动 `disposeAll()`；`PI_BOT_SAFE_MODE=1` 跳过全部内核插件（含内置插件 `perf-metrics`、`desktop`、`feishu`、`app-skins`）并禁止 `testDraft`。
- **零执行与隔离试挂**：`ext_inspect` / `ext_save` 与默认 `ext_test` 均不执行用户 JS/TS（仅 `esbuild` 静态校验）；`ext_test({ dryRunMount: true })` 在带 10s 超时的独立 `node:worker_threads` Worker 中运行。
- **进程内写工具审批**：第三方内核插件写工具（非内置且 capability 不是 `extension.tool.read`）在 `RiskClassifier` 中标记 `sensitiveTarget: true`，`standard + autoMode` 不会静默自动放行；内置内核工具不盖此标记，但所有内核工具的 `pathArgs` 敏感路径照常扫描。同一工具同时注册在 `harness` 与 `acp` 时按 fail-closed 合并（任一为 `write` 即为 `write`，一致按各自解析后的 risk 判定）。

## 5. HTTP 管理端点

- `GET /api/kernel-plugins` — 插件列表、活跃服务（含 `media`）、路由（含 `ws`）与 `safeMode`
- `GET /api/kernel-plugins/catalog` — 活跃服务与 8 个 UI 插槽目录
- `GET /api/kernel-plugins/clients` — 已启用且非 `scope: 'off'` 的客户端入口
- `GET /api/kernel-plugins/:id/client.js` — 按需编译的前端 ESM bundle（`Cache-Control: no-store`）
- `POST /api/kernel-plugins/reload` — 全量重扫并热重载
- `POST /api/kernel-plugins/:id/reload` / `PUT /api/kernel-plugins/:id/state` — 返回 `{ ok, plugin, services, plugins }`
- `POST /api/kernel-plugins/:id/install-deps` — 请求体 `{ allowScripts?: boolean }`，安装插件依赖并热重载
- `GET /api/kernel-plugins/:id/backups` — 返回 `{ id, backups }`
- `POST /api/kernel-plugins/:id/rollback` — 返回 `{ ok, id, restoredFrom?, plugin?, plugins?, services?, error? }`
- `DELETE /api/kernel-plugins/:id` — 软删除（内置插件返回 400），返回 `{ ok, id, uninstalled: true, trashPath?, plugins, services }`
- `POST /api/kernel-plugins/creator/{save,test,apply}` — Creator Mode HTTP 入口
- `POST /api/kernel-plugins/import` — multipart 上传插件 zip（字段 `file`，压缩包 ≤ 4 MiB；只写入草稿并做静态校验、绝不执行代码，安装仍需调用 `creator/apply`）
- `GET /api/kernel-plugins/:id/export` — 导出非内置插件为 zip（不含 `node_modules`/`.git`；内置插件拒绝导出）
