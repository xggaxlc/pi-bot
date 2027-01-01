# Cordis Kernel Plugins 参考

在 `ext_inspect` / `ext_save` / `ext_test` / `ext_apply` / `ext_manage` 中传入 `kind: "kernel"`，即可创建、校验、测试、发布、热挂载与回滚同进程全栈插件。内置插件位于 `kernel-plugins/<id>/`，全栈参考骨架见 `examples/kernel-plugins/feishu-swarm-bridge/`。

## 1. 目录结构与 `plugin.json`

外部插件存放在 `${PI_BOT_DATA}/kernel-plugins/<plugin-id>/`（含 `plugin.json`、服务端入口 `index.ts` 及可选前端入口 `client.tsx`）。

- 字段（`src/contracts/kernel-plugins.ts`、`src/kernel/manifest.ts`）：`id` / `name` / `version` / `description` / `entry` / `clientEntry?` / `inject?` / `provides?` / `configSchema?` / `botConfigSchema?` / `defaultEnabled?` / `platformWide?`。
- `id` 必须匹配 `^[a-z][a-z0-9-]{1,47}$` 且与目录名一致；`entry` 限 `.ts/.mts/.mjs/.js`（安全相对 POSIX 路径）；`clientEntry` 仅在需要前端 UI 时声明（限 `.ts/.tsx/.mts/.js/.jsx/.mjs`）。
- `configSchema` 为全局配置，`botConfigSchema` 为**单 Bot 配置**；两者数组项形状均为 `{ key, label, type, default?, description?, options? }`（`src/contracts/plugin-shared.ts`），`type` 支持 `'string' | 'number' | 'boolean' | 'select'`，`default` 支持 `string | number | boolean`，`options` 为 `Array<{ value: string; label: string }>`。
- `defaultEnabled: false` 仅对**内置插件**生效；新发现的非内置插件始终默认停用，忽略该字段。
- `platformWide: true` 用于平台级插件：范围归一为 `global`（`selected`/`deny` 清除并保留 `enabled` 与配置，`off` 转为 `enabled: false`，除非同时显式传 `enabled`），卡片仅保留启停开关。
- 依赖重映射（`src/kernel/module-hooks.ts`）：宿主通过 Node 24 `module.registerHooks` 自动将 `pi-bot/kernel`、`cordis`、`hono`、`@earendil-works/pi-durable`、`@earendil-works/pi-schema`（及后四个共享包的已导出子路径，如 `hono/cors`）解析到宿主单例，这些依赖无需安装；其他第三方依赖可装在插件目录 `node_modules/`。

## 2. 核心服务（`ctx.*`）与组合

完整宿主服务映射见 `src/kernel/types.ts`。插件可用 `ctx.provide` 暴露服务；消费者先加载时进入 `pending`（列出 `missingServices`），提供者激活后自动拉起，停用或重载时级联卸载消费者。

| 服务名 | 常用签名、边界与核心契约 |
| --- | --- |
| `store` / `db` / `events` | Bot/分组配置、业务库、全局 `EventBus`（订阅须挂 `ctx.effect(() => off)`） |
| `models` / `memory` / `approvals` | 模型目录、记忆检索（`{ store, service }`）、统一审批控制器（`registerRequesterResolver` 仅用于审批卡发起人显示） |
| `conversations` / `work` / `collab` | 原生 + ACP 会话服务、任务与协作 |
| `scheduler` / `followUps` / `swarms` | 定时任务、跟进提醒、Swarm 协作室（如 `ctx.swarms.listSwarms({})`） |
| `browserExt` / `pluginServices` | 浏览器扩展中继、与内置插件一致的 `PluginServices` 视图 |
| `feishu`（内置插件动态提供） | `kernel-plugins/feishu` `ctx.provide('feishu', { service, link, registrations })`：`ctx.feishu.link.state(botId)`；`ctx.feishu.service.sendToGroup({ botId, conversationId, session: 'dm' \| 'routine', requestId, text?, image?, root?, remote? })`（**勿传 `session: 'other'`**，outbox 直接拒绝） |
| `webhooks`（内置插件动态提供） | `kernel-plugins/webhooks`（默认停用）`ctx.provide('webhooks', { service })`：为单个 Bot 管理 Webhook 端点、签名校验与事件收件箱 |
| `harness` | `registerExtension({ pluginId, extension, toolRisks?, toolMeta?, global?, threadKinds?, matchThread?, frozenPrompt? }): () => void`。`matchThread?: (bot: BotConfig, thread: { kind: ThreadKind; taskId?: string }) => boolean`；`toolMeta?: Record<string, { risk?: 'read' \| 'write'; capability?: Capability; pathArgs?: readonly string[]; describeApproval?: (args: Record<string, unknown>) => string; activityCategory?: 'messaging' \| 'file' \| 'command'; labels?: Partial<Record<'zh-Hans' \| 'zh-Hant' \| 'en', string>> }>`。`extension.name` 须为 `kernel:<id>` 或 `kernel:<id>:*`，禁覆盖内置扩展或核心/保留/同插件重名工具；`toolRisks` 未标 `'read'` 一律 fail-closed 为 `'write'`；`pathArgs` 对所有插件生效，但第三方声明的 `capability` 一律剥除（落回 `extension.tool.read` / `extension.tool.write`） |
| `acp` | `registerTool({ pluginId, name, description, inputSchema, risk?, sessionKinds?, isVisible?, disallowedSessionMessage?, approvalLabel?, meta?, execute }): () => void`（`risk` 默认 `'write'`，`sessionKinds` 默认 `['dm']`）；`registerPromptSection({ pluginId, id, tag?, sessionKinds?, render, onClearedNotice? }): () => void`（`tag` 省略时由 `id` 推导）。`sessionKinds` 合法值为 `'dm' \| 'assignment' \| 'subagent' \| 'routine' \| 'swarm' \| 'swarm_coordinator'`，禁与内置/保留工具重名。引擎配置与命令原语：`getAgent(id)`（仅返 `envKeys`）、`getAgentRevision(id)`、`upsertAgent({ pluginId, id, input })`、`removeAgent({ pluginId, id })`（有 Bot 绑定时拒）、`runAgentCommand({ pluginId, agentId, command, args?, env?: { set?, unset? }, timeoutMs? })`（宿主合并 env、`shell: false`、进程组强杀、输出限 64K、遮已保存 env 与 `env.set` 但跳过 `<4` 字符短值、失活实例与 dry-run 拒）；`bindAgents` 属宿主专属，插件生命周期不删已配置引擎，dry-run 禁写 `acp.json` |
| `externalMcp` | `registerTool({ pluginId, name, description, inputSchema, risk?, annotations?, isVisible?, execute }): () => void`（向入站 `POST /mcp` OAuth 2.1 动态注册；`risk` 默认 `'write'`；`annotations?: { title?, readOnlyHint?, destructiveHint?, idempotentHint?, openWorldHint? }`；禁与内置保留工具重名；`execute` 返回 `{ text?, content?, isError?, structuredContent?, auditDecision?: 'allow' \| 'deny', auditDetail? }`）；`hostTools: Readonly<KernelExternalMcpHostTools>`（已冻结单例：暴露定义读取/路径守卫/技能与 MCP 查询及本地/远程/浏览器执行器，dry-run 下仅只读纯函数可用，技能列表返回空数组，宿主状态读取与副作用执行器显式抛 unavailable） |
| `http` | `mountApi(pluginId, honoApp): () => void` → `/api/p/<id>/*`（受鉴权保护）；`mountWebhook(pluginId, honoApp): () => void` → `/api/webhooks/p/<id>/*`（公开，插件须自行验签）；`mountWs(pluginId, handler, { path?, auth?, handleProtocols? }): () => void` → `/api/p/<id><path>`（默认 `path: '/ws'`、`auth: 'session' \| 'custom'` 默认 `'session'`，`handler: (ws, { req, url, subPath }) => void \| Promise<void>`，卸载/重载以 `1001` 关闭连接） |
| `lifecycle` | 钩子：`onBeforeResume(pluginId, fn)` / `onReady(pluginId, fn)` / `onBeforeStop(pluginId, fn)` / `onBotPurged(pluginId, (botId, reason) => ...)` / `onRetention(pluginId, fn)` / `onConversationRunEnded(pluginId, (info) => ...)`；辅助：`dataDir` / `isTestMode()` / `listTrashBots()` / `resetThread(conversationId)` / `harness()` / `subscribeConversation(conversationId)` / `refreshBeforeDispatch(conversationId)` / `isConversationRecovering(conversationId)` / `hasActiveAcpRun(conversationId)` / `isPlatformReady()` |
| `media` | 宿主原生 `sharp`（上限 256 MiB / 100 MP）：`encodeRaw(raw, { width, height, channels: 3 \| 4, format: 'webp' \| 'png' \| 'jpeg', quality?, removeAlpha? })`、`transcode(input, { format: 'webp' \| 'png' \| 'jpeg', quality?, maxWidth?, maxHeight?, fit?: 'inside' \| 'cover' \| 'contain' })`、`metadata(input)` |
| `uploads` | `storeInboundAttachments(botId, files, options?)` / `buildNativeContent(text, saved)` / `trashBotUploads(botId, storedNames)` / `uploadPath(botId, storedName)` / `uploadUrl(botId, storedName)` / `listBotUploads(botId)` / `detectImageMime(bytes)` / `readOutboundFile({ botId, rawPath, root?, remote?, maxBytes?, allowedKinds? })`（内置 `O_NOFOLLOW` 与 `outbound-files` 校验） |
| `channels` | `ingest({ pluginId, channelId, botId, text, senderName?, senderId?, externalMessageId?, summary?, at?, entryKind?, entryData?, attachments?, immutable? })`（按 Bot 分流 ACP/Native、`<untrusted_data>` 包裹外源文本、按 `[pluginId, channelId, botId, externalMessageId]` FIFO 5000 条幂等去重）；`registerAdapter(pluginId, { channelId, onDeliver? })`、`notifyDelivery(channelId, { botId, conversationId, text, channelId?, externalMessageId?, replyToMessageId?, metadata?, at? })`、`listAdapters()`；`registerEntryKind(pluginId, kind, { immutable?, standalone?, project? })`（限 `app.<pluginId>-message` 或 `plugin.<pluginId>.<segments>`，总长 ≤ 128）；`registerReceiptHandler(pluginId, { matchRequestId, markWithdrawn, clearWithdrawn, recoverWithdrawn })`（按 `<pluginId>:` 前缀过滤）；另含 `registerWakeSource` / `enqueuePersistedAcpWake` / `hasPersistedAcpWake`、`submitNativeInput`（校验 `entry.kind` 归属）/ `inspectSubmission` / `readNativeOutcome` / `readAcpTurn` / `abortSubmission` / `parkedOnApprovalSince`、`markWithdrawnReceipt` / `clearWithdrawnReceipt` / `recoverWithdrawnReceipt` |
| `storage` | `openDb(pluginId, filename = 'plugin.db')` / `dataDir(pluginId)` / `closeHandle(pluginId, db)` / `closeForPlugin(pluginId)`（隔离 `${PI_BOT_DATA}/plugin-data/<id>/` 下的 WAL SQLite） |
| `secrets` | `scoped(pluginId)` → `{ get(key), set(key, value, label?), delete(key), list() }`（`${PI_BOT_DATA}/secrets/plugins/<id>.json`，`0o600`，损坏 JSON 直接抛错防覆盖、拒原型键、自动纳入输出脱敏） |
| `plugins` / `logger` | `plugins`: `isSafeMode()` / `listPlugins()` / `getPlugin(id)` / `listServices()` / `snapshot()` / `reload()` / `reloadPlugin(id)` / `updatePluginState(id, patch)` / `isEnabledForBot(pluginId, botId)` / `getBotConfig(pluginId, botId)`；`logger(name)` |

## 3. 前端 UI、CSS、工作台原语与 8 个插槽（`client.tsx` / `pi-bot/client`）

声明 `clientEntry` 后，服务端经 `esbuild` 按需编译为独立 ESM bundle（`tsconfigRaw: '{}'`，上限 `2 MiB`）：5 个宿主共享模块（`react`、`react/jsx-runtime`、`react-dom`、`motion/react`、`pi-bot/client`）重写到 `globalThis.__PI_BOT_MODULES__`，其余裸包严格从插件自身 `<pluginDir>/node_modules/` 解析并打包（带 `realpathSync` containment 校验），支持相对路径与 `import './foo.css'`（禁 `file://` URL，自动注入、复用与卸载清理 `<style data-kernel-plugin-css="<id>">`）。

- `pi-bot/client`（导出 `slots`、`panels`、`commands`、`api`、`useSlice`、`useI18n`、`createPluginI18n`、`Button`、`Switch`、`Select`、`ErrorBoundary`、`Hint`、`SegmentedControl`、`cn`、`copyText`、`usePresence`、`defineClientPlugin`、`Surface`、`ConfirmDialog`、`AttachmentList`、`CollapsibleTextBubble`、`EntryTimestamp`、`resolveSafeHttpUrl`、`QrCode`、`ExternalMcpSection`、`toolLabels`、`theme`、`motion`、`AnimatePresence`、`useReducedMotion`、`LayoutGroup`）
- **`defineClientPlugin({ apply(ctx) })`**（`web/src/plugins/types.ts`）：`ctx` 成员为 `{ pluginId, slots, panels, commands, toolLabels, scope?, config, botConfigs, api, effect }`。
- **`ctx.slots`**：4 个注册方法 `registerSingle(slot, comp, opts?)`、`registerList(slot, comp, opts?)`、`registerKeyed(slot, key, comp, opts?)`、`registerChain(slot, comp, opts?)`（另含通用 `register(opts)`、`getSingle`/`getList`/`getKeyed`/`getKeyedEntries`/`getChain`、`subscribe`、`getVersion`）；`opts?: { pluginId?, scope?, priority?, order?, meta? }`。
- **`ctx.panels`**（渲染于通用 `WorkspacePanelDock`）：`register({ id, title, openLabel?, closeLabel?, description?, keywords?, icon, component, defaultWidth?, minWidth?, maxWidthRatio?, showInHeader?, showInCommandPalette?, order?, errorTitle? }): () => void`（`component` props：`{ open, visible, fullscreen, onClose, onToggleFullscreen, activeBot, conversationId }`，见 `web/src/plugins/workbenchRegistry.ts`）；另有 `open(id)`、`close(id)`、`toggle(id)`、`isOpen(id)`、`getOpenIds()`、`list()`、`subscribe(fn)`、`getVersion()`。
- **`ctx.commands`**（接入 `CommandPalette`）：`register({ id, label, description?, keywords?, section?: 'actions' | 'navigation', icon?, order?, when?: ({ activeBot }) => boolean, run: () => void }): () => void`；另有 `list()`、`subscribe(fn)`、`getVersion()`。
- **`ctx.toolLabels`**：`register(toolName, labels: Partial<Record<'zh-Hans' | 'zh-Hant' | 'en', string>>): () => void`、`get(toolName, locale?)`、`subscribe(fn)`、`getVersion()`。

| 插槽名 | 形状 | 挂载位置与 Props / Meta |
| --- | --- | --- |
| `entry.renderer` | `keyed`（按 `entry.kind`） | 聊天消息行自定义渲染（`{ entry, activeBot, allBots, displayTs, onOpenLightbox? }`） |
| `inspector.section` | `list` | 右侧任务检查面板（`{ activeBot, conversationId? }`） |
| `sidebar.section` | `list` | 侧栏扩展区（`{ activeBot, bots }`） |
| `chat.overlay` | `list` | 主聊天区浮层（`{ activeBot, conversationId? }`） |
| `bot.settings.tab` | `keyed`（按 Tab `id`） | 编辑 Bot 弹窗标签页（`{ bot, active, modalOpen }`，`meta: { id, label, shortLabel?, icon? }`） |
| `app.settings.tab` | `keyed`（按 Tab `id`） | 应用设置弹窗标签页（平台级，不按 `bots`/`deny` 过滤，仅 `off` 隐藏；`{ activeBot, bots }`，`meta: { id, label, group?: 'appearance' \| 'extensions', icon?, hostedSections? }`） |
| `runtime.metrics` | `list` | 工作台「运行状态」指标卡区（`{ liveState, botId, isAcpBot }`，`meta?: { summarize?, hasContent? }`） |
| `message.footer` | `list` | 助手回复气泡底栏标签区（`{ entry, botId, telemetry? }`，`meta?: { hasContent? }`；须实现 `meta.hasContent`，避免渲染空底栏） |

> 务必经 **`ctx.slots` / `ctx.panels` / `ctx.commands` / `ctx.toolLabels`** 注册（而非全局单例），以自动绑定 `pluginId`、Bot `scope` 与卸载清理。清理函数必须写成 **`ctx.effect(() => off)`**，绝不要写成 `ctx.effect(off)`。样式优先用宿主 CSS 变量（`var(--bg-surface)`、`var(--border-subtle)`、`var(--text-primary)`、`color-mix(...)`），避免在未知变量上用 Tailwind `/NN` 透明度后缀。

### 主题包注册（`theme`）

- **入口**（从 `'pi-bot/client'` 导入 `theme`，避免重复打包导致注册表分裂；源码 `web/src/lib/theme/{types,runtime,boot,tokens}.ts`）：`theme.registerThemePack(pack: ThemePack): () => void`、`theme.persistThemeBootSnapshot(extraAttrs?: Record<string, string>, extraCss?: string): void`、`theme.setStoredThemePreset(id)` / `theme.useThemePacks()` / `theme.useActiveThemePack()` / `theme.useThemePack()`（另见 `web/src/plugins/platformModules.ts`）；卸载同样走 `ctx.effect(() => off)`。
- **`ThemePack`**：`{ id: string, label: string, description: string, swatch?: { light: string, dark: string, accent: string }, light: Record<string, string>, dark: Record<string, string>, radii?: { xs?, sm?, md?, lg?, xl?, '2xl'? }, iconPack?: { surface: 'frameless' | 'solid' | 'tinted-duotone' | 'mono-hairline' | 'soft-card' | 'circle', shape?: 'squircle' | 'rounded' | 'circle', solidFg?, strokeScale?, duotoneFillOpacity? }, chrome?: { cardTopAccent?: boolean }, css?: string }`。
- **作用域与结构 CSS**：`pack.css`（及 `chrome.cardTopAccent` 自动顶条规则）挂单个 `<style data-theme-pack-css="<id>">`，选择器一律以 `[data-theme-preset="<id>"]`（深色叠 `:root.dark[data-theme-preset="<id>"]`）限定；不要高特异性覆写整段 `box-shadow` 盖掉 `ring-*` / `focus-visible:ring-*`。
- **首屏快照与上限**（`web/src/lib/theme/boot.ts`）：快照存 `localStorage['pibot:skin-boot']`（镜像 `pibot:theme-tokens`，CSS 镜像 `pibot:skin-boot.css`），结构 CSS 字段名为 `css`（不再写入旧 `bootCss`）；`SKIN_BOOT_MAX_BYTES = 192 * 1024`（192 KiB）、`SKIN_BOOT_CSS_MAX_BYTES = 96 * 1024`（96 KiB）、未注册主题异步加载宽限 `UNREGISTERED_THEME_PACK_GRACE_MS = 3000`（ms）。主动注销当前主题立即清快照回落 `base`。HSL 桥接变量未显式提供时由 `resolvePackVars` 自动推导；`data-skin` / `data-skin-*` / `data-pb-*`（不含 `data-pb-transitioning`）随快照恢复。设计规则与对比度要求见 [DESIGN.md](../../../DESIGN.md)。

## 4. 启停默认值、超时、依赖与安全边界

- **发现与启停默认值**：启动、全量重载与单插件重载发现无注册记录的非内置插件时，默认登记为停用且不执行任何代码（含 `import`）；内置插件首次默认启用（`defaultEnabled: false` 除外）；已有注册记录保持原状态。经审批的 `ext_apply` 首次安装未传 `enable` 时默认启用，显式 `enable: false` 则停用，覆盖安装沿用原状态。
- **生命周期超时与隔离边界**：加载（导入 + 挂载）默认上限 10s，卸载/停止默认上限 5s（可通过 `KernelPluginOptions` 覆盖）。超时插件标 `status: 'error'`，迟到的返回、注册或清理不会覆盖或误删后续重载实例，操作锁正常释放。超时**无法**救回同步死循环或进程内崩溃，此类情况请用 `PI_BOT_SAFE_MODE=1` 逃生。同进程插件跑在宿主系统用户权限下，不是 OS 沙箱，见 [trust-model.md](../../../docs/trust-model.md)。
- **独立 npm 依赖**：后端 `module-hooks.ts` 先映射宿主单例及共享包已导出子路径（如 `hono/cors`），未命中或子路径未导出时回落到插件 `node_modules`；前端 `client-bundler.ts` 除 5 个宿主共享模块外，仅从插件自身 `node_modules` 解析裸包并打包（无 `node_modules` 或越界则报错）。发布与回滚在声明依赖一致时保留既有 `node_modules`；回滚备份不含 `node_modules`，依赖不一致时照常回滚（进入 `error` 后可跑安装依赖恢复）。安装依赖先在隔离临时目录执行 `npm install --omit=dev --no-audit --no-fund --ignore-scripts`（仅显式 `allowScripts: true` 才放行脚本），成功后只同步 `node_modules`、锁文件与被改动的 `package.json`。
- **并发与热重载保证**：`PluginKernel` 与 `KernelPluginCreatorService` 对启停、重载、发布、回滚与卸载串行加锁；`ext_apply` 先落库 `enable` / `scope` / `config` 再重载，避免 `enable: false` 误执行 `apply()`；`module-hooks.ts` 透传 `?v=` / `?creatorTest=` 查询参数到同插件相对导入并拦截目录逃逸；服务端变更经 SSE 通知前端热挂载/卸载 UI 与 CSS。
- **`scope` 全链路生效**：`scope: 'off'` 时服务端跳过前端入口返回；`selected` / `deny` 在前端按 `botId` 过滤（`app.settings.tab` 例外，仅 `off` 隐藏）。
- **认证与逃生门**：浏览器锁屏/登出自动 `disposeAll()`；`PI_BOT_SAFE_MODE=1` 跳过全部内核插件（含 6 个内置插件：`perf-metrics`、`desktop`、`feishu`、`app-skins`、`cc-remote`、`external-mcp-tools`）并禁止 `testDraft`。
- **零执行、隔离试挂与包传递**：`ext_inspect` / `ext_save` 与默认 `ext_test` 零代码执行（仅静态校验）；`ext_test({ dryRunMount: true })` 在 10s 超时独立 Worker 中试挂。zip 导入只写入草稿并做零执行静态校验（限额见 `src/kernel/creator-package.ts`：zip ≤ 4 MiB、解压 ≤ 8 MiB、条目 ≤ 512、源码 ≤ 64 个、单文件 ≤ 256 KiB、总 ≤ 2 MiB、根 `package-lock.json` 单槽 ≤ 2 MiB，内置插件受保护）；导出不含 `node_modules`/`.git` 且拒绝符号链接。
- **进程内写工具审批**：非内置且 `capability` 不是 `extension.tool.read` 的写工具标记 `sensitiveTarget: true`，`standard + autoMode` 不会静默自动放行；内置工具不盖此标记，但所有内核工具的 `pathArgs` 照常扫描敏感路径。同一工具同时注册在 `harness` 与 `acp` 时按 fail-closed 合并（任一为 `write` 即为 `write`）。

## 5. HTTP 管理端点

- `GET /api/kernel-plugins` / `catalog` / `clients` / `drafts/:id` / `:id/client.js` / `:id/backups` / `:id/export`
- `POST /api/kernel-plugins/reload` / `:id/reload` / `creator/{save,test,apply}`
- `POST /api/kernel-plugins/:id/install-deps` — 请求体 `{ allowScripts?: boolean }`，安装插件依赖并热重载
- `POST /api/kernel-plugins/:id/rollback` — 请求体 `{ stamp?: string }`（省略则回滚到最新备份）
- `POST /api/kernel-plugins/import` — `multipart/form-data`，字段 `file`（zip ≤ 4 MiB；仅写入草稿并做零执行静态校验，安装须调 `creator/apply`）
- `PUT /api/kernel-plugins/:id/state` — 请求体 `{ enabled?: boolean, scope?: { scope: 'global' | 'selected' | 'off', bots?: string[], deny?: string[] }, config?: Record<string, unknown>, botId?: string, botConfig?: Record<string, unknown> }`
- `DELETE /api/kernel-plugins/:id` — 软删除至回收站（内置插件返回 400）
