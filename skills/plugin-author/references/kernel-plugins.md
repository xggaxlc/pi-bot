# Cordis Kernel Plugins 参考

在 `ext_inspect` / `ext_save` / `ext_test` / `ext_apply` / `ext_manage` 中传入 `kind: "kernel"`，即可创建、校验、测试、发布、热挂载与回滚同进程全栈插件。内置插件位于 `kernel-plugins/<id>/`，全栈参考骨架见 `examples/kernel-plugins/feishu-swarm-bridge/`。

## 1. 目录结构与 `plugin.json`

外部插件存放在 `${PI_BOT_DATA}/kernel-plugins/<plugin-id>/`（含 `plugin.json`、服务端入口 `index.ts` 及可选前端入口 `client.tsx`）。

- `id` 必须匹配 `^[a-z][a-z0-9-]{1,47}$` 且与目录名一致；`clientEntry` 仅在需要前端 UI 时声明。
- `defaultEnabled: false` 仅对**内置插件**生效；新发现的非内置插件始终默认停用，忽略该字段。
- `platformWide: true` 用于平台级插件：范围归一为 `global`（`selected`/`deny` 清除并保留 `enabled` 与配置，`off` 转为 `enabled: false`，除非同时显式传 `enabled`），卡片仅保留启停开关。
- 宿主通过 Node 24 `module.registerHooks` 自动重映射 `pi-bot/kernel`、`cordis`、`hono`、`@earendil-works/pi-durable`、`@earendil-works/pi-schema` 到宿主单例，插件无需重复安装这些依赖。

## 2. 核心服务（`ctx.*`）与组合

插件可用 `ctx.provide` 暴露服务；消费者先加载时进入 `pending`（列出 `missingServices`），提供者激活后自动拉起，停用或重载时级联卸载消费者。

| 服务名 | 边界与核心契约 |
| --- | --- |
| `store` / `db` / `events` | Bot/分组配置、业务库、全局 `EventBus`（订阅须挂 `ctx.effect(() => off)`） |
| `models` / `memory` / `approvals` | 模型目录、记忆检索、统一审批控制器（`registerRequesterResolver` 仅用于审批卡发起人显示） |
| `conversations` / `work` / `collab` | 原生 + ACP 会话服务、任务与协作 |
| `scheduler` / `followUps` / `swarms` | 定时任务、跟进提醒、Swarm 协作室 |
| `feishu`（内置插件动态提供） | 由 `kernel-plugins/feishu` `provide('feishu')`；`sendToGroup` **勿传 `session: 'other'`**（outbox 直接拒绝） |
| `webhooks` / `browserExt` / `pluginServices` | Webhook 收件箱、浏览器扩展中继、与内置插件一致的 `PluginServices` 视图 |
| `harness` | `registerExtension`：`extension.name` 须为 `kernel:<id>` 或 `kernel:<id>:*`，禁覆盖内置扩展或核心/保留/同插件重名工具；`toolRisks` 未标 `'read'` 一律 fail-closed 为 `'write'`；第三方声明的 `toolMeta.capability` 一律剥除（落回 `extension.tool.read` / `extension.tool.write`） |
| `acp` | `registerTool` / `registerPromptSection`（`sessionKinds` 合法值为 `'dm' \| 'assignment' \| 'subagent' \| 'routine' \| 'swarm' \| 'swarm_coordinator'`，禁与内置/保留工具重名）；引擎配置与命令原语：`getAgent` 仅返 `envKeys`、`getAgentRevision` 仅返配置哈希、`upsertAgent`/`removeAgent`（有 Bot 绑定时拒绝）、`runAgentCommand`（宿主合并 env、`shell: false`、进程组强杀、输出限长 64K、按原文遮掉已保存 env 与 `env.set` 但跳过 `<4` 字符短值、失活实例与 dry-run 拒绝）。`bindAgents` 属宿主专属；插件生命周期不会删除已配置引擎；dry-run 禁写 `acp.json` |
| `externalMcp` | 向入站 `POST /mcp`（OAuth 2.1）动态注册工具：支持 `annotations`、`isVisible` 动态过滤（`tools/list` 与 `tools/call` 双校验）及脱敏 `db.audit` 审计；禁覆盖 8 个内置保留工具名；卸载或超时自动清理 |
| `http` | `mountApi` → `/api/p/<id>/*`（受鉴权保护）；`mountWebhook` → `/api/webhooks/p/<id>/*`（公开，插件须自行验签）；`mountWs` → `/api/p/<id><path>`（默认 `/ws`；仅 `mountWs` 限制自身 `pluginId`；`auth: 'session'` 走 Host+Origin+登录态，`'custom'` 仅验 Host 交由插件自鉴权；卸载/重载以 `1001` 关连接且 3s 后强断；单条上限 `4 MiB`、禁 `perMessageDeflate`；回调与非法帧异常不拖垮宿主） |
| `lifecycle` | `onBeforeResume` / `onReady` / `onBeforeStop` / `onBotPurged` / `onRetention` / `onConversationRunEnded` 及会话/运行时查询原语 |
| `media` | 宿主原生 `sharp`（`encodeRaw` / `transcode` / `metadata`），插件无需自带原生二进制 |
| `uploads` | 入站附件、上传查询与 `readOutboundFile`（内置 `O_NOFOLLOW` 与 `outbound-files` 校验） |
| `channels` | 统一入站/出站原语：`ingest` 自动按 Bot 分流 ACP/Native、用 `<untrusted_data>` 包裹外源文本、按 `[pluginId, channelId, botId, externalMessageId]` 做有界 FIFO 幂等去重（5000 条）；`registerEntryKind` 限插件命名空间 `app.<pluginId>-message` 或 `plugin.<pluginId>.<segments>`；`registerReceiptHandler` 按 `<pluginId>:` 前缀过滤；经守卫的 `submitNativeInput` 校验 `entry.kind` 归属 |
| `storage` | `openDb(id)`：隔离目录 `${PI_BOT_DATA}/plugin-data/<id>/` 下的 WAL SQLite |
| `secrets` | `scoped(id)`：`${PI_BOT_DATA}/secrets/plugins/<id>.json`（`0o600`），损坏 JSON 直接抛错防覆盖、拒原型键、自动纳入输出脱敏 |
| `plugins` / `logger` | 内核插件宿主 API 与带前缀日志器 |

## 3. 前端 UI、CSS、工作台原语与 8 个插槽（`client.tsx` / `pi-bot/client`）

声明 `clientEntry` 后，服务端经 `esbuild` 按需编译为独立 ESM bundle（上限 `2 MiB`），重映射 `react`、`react/jsx-runtime`、`react-dom`、`motion/react`、`pi-bot/client` 到宿主单例，其余包支持从插件自身 `node_modules`（带 containment 校验）与相对路径打包，并支持 `import './foo.css'`（自动注入、复用与卸载清理 `<style data-kernel-plugin-css="<id>">`）。

- `pi-bot/client`（导出 `slots`、`panels`、`commands`、`api`、`useSlice`、`useI18n`、`Button`、`Switch`、`ErrorBoundary`、`Hint`、`SegmentedControl`、`cn`、`copyText`、`usePresence`、`defineClientPlugin`、`Surface`、`ConfirmDialog`、`AttachmentList`、`CollapsibleTextBubble`、`EntryTimestamp`、`resolveSafeHttpUrl`、`QrCode`、`ExternalMcpSection`、`toolLabels`、`theme`、`motion`、`AnimatePresence`、`useReducedMotion`、`LayoutGroup`）

- **`ctx.panels`**（渲染于通用 `WorkspacePanelDock`）：可声明 `showInHeader` 与 `showInCommandPalette` 自动接入顶栏与命令面板。
- **`ctx.commands`**：注册操作到 `CommandPalette`。

| 插槽名 | 形状 | 挂载位置与 Props / Meta |
| --- | --- | --- |
| `entry.renderer` | `keyed`（按 `entry.kind`） | 聊天消息行自定义渲染（`{ entry, activeBot, allBots }`） |
| `inspector.section` | `list` | 右侧任务检查面板（`{ activeBot, conversationId }`） |
| `sidebar.section` | `list` | 侧栏扩展区（`{ activeBot, bots }`） |
| `chat.overlay` | `list` | 主聊天区浮层（`{ activeBot, conversationId }`） |
| `bot.settings.tab` | `keyed`（按 Tab `id`） | 编辑 Bot 弹窗标签页（`{ bot }`，`meta: { id, label, shortLabel? }`） |
| `app.settings.tab` | `keyed`（按 Tab `id`） | 应用设置弹窗标签页（平台级，不按 `bots`/`deny` 过滤，仅 `off` 隐藏；`{ activeBot, bots }`，`meta: { id, label, group?: 'appearance' \| 'extensions', icon?, hostedSections? }`） |
| `runtime.metrics` | `list` | 工作台「运行状态」指标卡区（`{ liveState, botId, isAcpBot }`，`meta?: { summarize?, hasContent? }`） |
| `message.footer` | `list` | 助手回复气泡底栏标签区（`{ entry, botId, telemetry? }`，`meta?: { hasContent? }`；须实现 `meta.hasContent`，避免渲染空底栏） |

> 务必经 **`ctx.slots` / `ctx.panels` / `ctx.commands`** 注册（而非全局单例），以自动绑定 `pluginId`、Bot `scope` 与卸载清理。清理函数必须写成 **`ctx.effect(() => off)`**，绝不要写成 `ctx.effect(off)`。样式优先用宿主 CSS 变量（`var(--bg-surface)`、`var(--border-subtle)`、`var(--text-primary)`、`color-mix(...)`），避免在未知变量上用 Tailwind `/NN` 透明度后缀。

## 4. 启停默认值、超时、依赖与安全边界

- **发现与启停默认值**：启动、全量重载与单插件重载发现无注册记录的非内置插件时，默认登记为停用且不执行任何代码（含 `import`）；内置插件首次默认启用（`defaultEnabled: false` 除外）；已有注册记录保持原状态。经审批的 `ext_apply` 首次安装未传 `enable` 时默认启用，显式 `enable: false` 则停用，覆盖安装沿用原状态。
- **生命周期超时与隔离边界**：加载（导入 + 挂载）默认上限 10s，卸载/停止默认上限 5s（可通过 `KernelPluginOptions` 覆盖）。超时插件标 `status: 'error'`，迟到的返回、注册或清理不会覆盖或误删后续重载实例，操作锁正常释放。超时**无法**救回同步死循环或进程内崩溃，此类情况请用 `PI_BOT_SAFE_MODE=1` 逃生。同进程插件跑在宿主系统用户权限下，不是 OS 沙箱，见 [trust-model.md](../../../docs/trust-model.md)。
- **独立 npm 依赖**：后端 `module-hooks.ts` 未命中宿主单例（含 `hono/*` 等子路径）时回落到插件 `node_modules`。发布与回滚在声明依赖一致时保留既有 `node_modules`；回滚备份不含 `node_modules`，依赖不一致时照常回滚（进入 `error` 后可跑安装依赖恢复）。安装依赖先在隔离临时目录执行 `npm install --omit=dev --no-audit --no-fund --ignore-scripts`（仅显式 `allowScripts: true` 才放行脚本），成功后只同步 `node_modules`、锁文件与被改动的 `package.json`。
- **并发与热重载保证**：`PluginKernel` 与 `KernelPluginCreatorService` 对启停、重载、发布、回滚与卸载串行加锁；`ext_apply` 先落库 `enable` / `scope` / `config` 再重载，避免 `enable: false` 误执行 `apply()`；`module-hooks.ts` 透传 `?v=` / `?creatorTest=` 查询参数到同插件相对导入并拦截目录逃逸；服务端变更经 SSE 通知前端热挂载/卸载 UI 与 CSS。
- **`scope` 全链路生效**：`scope: 'off'` 时服务端跳过前端入口返回；`selected` / `deny` 在前端按 `botId` 过滤（`app.settings.tab` 例外，仅 `off` 隐藏）。
- **认证与逃生门**：浏览器锁屏/登出自动 `disposeAll()`；`PI_BOT_SAFE_MODE=1` 跳过全部内核插件（含 6 个内置插件：`perf-metrics`、`desktop`、`feishu`、`app-skins`、`cc-remote`、`external-mcp-tools`）并禁止 `testDraft`。
- **零执行、隔离试挂与包传递**：`ext_inspect` / `ext_save` 与默认 `ext_test` 零代码执行（仅静态校验）；`ext_test({ dryRunMount: true })` 在 10s 超时独立 Worker 中试挂。zip 导入只写入草稿并做零执行静态校验（限额见 `src/kernel/creator-package.ts`：zip ≤ 4 MiB、源码 ≤ 64 个、单文件 ≤ 256 KiB、总 ≤ 2 MiB，内置插件受保护）；导出不含 `node_modules`/`.git` 且拒绝符号链接。
- **进程内写工具审批**：非内置且 `capability` 不是 `extension.tool.read` 的写工具标记 `sensitiveTarget: true`，`standard + autoMode` 不会静默自动放行；内置工具不盖此标记，但所有内核工具的 `pathArgs` 照常扫描敏感路径。同一工具同时注册在 `harness` 与 `acp` 时按 fail-closed 合并（任一为 `write` 即为 `write`）。

## 5. HTTP 管理端点

- `GET /api/kernel-plugins` / `catalog` / `clients` / `:id/client.js` / `:id/backups` / `:id/export`
- `POST /api/kernel-plugins/reload` / `:id/reload` / `:id/install-deps` / `:id/rollback` / `import` / `creator/{save,test,apply}`
- `PUT /api/kernel-plugins/:id/state` — 启停、scope、全局/单 Bot 配置
- `DELETE /api/kernel-plugins/:id` — 软删除至回收站（内置插件返回 400）
