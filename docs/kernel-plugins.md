# Pi-Bot Kernel Plugins（Cordis 微内核插件开发指南）

Pi-Bot 内置基于 **[Cordis](https://github.com/cordiverse/cordis)** 的同进程插件微内核（`src/kernel/`），让插件能像内置模块一样自由组合平台能力——例如「飞书 × Swarm」联动、自定义持久任务、动态 HTTP/Webhook 路由、原生 + ACP 双栖工具，并支持热重载与自动级联回收。

> 旧版 v1 子进程功能扩展已下线，平台仅加载 Cordis 内核插件；磁盘上遗留的 `~/.pi-bot/extensions/` 与 `extensions.db` 不会被修改或删除（首次升级时仍只读迁移旧版 `perf-metrics` 设置）。

## 1. 目录结构与 `plugin.json`

将插件放在 `${PI_BOT_DATA}/kernel-plugins/<plugin-id>/`（默认 `~/.pi-bot/kernel-plugins/<plugin-id>/`）：

```text
~/.pi-bot/kernel-plugins/feishu-swarm-bridge/
  plugin.json
  index.ts        # Node 24 原生支持 .ts / .mts / .mjs / .js
```

```json
{
  "id": "feishu-swarm-bridge",
  "name": "Feishu Swarm Bridge",
  "version": "1.0.0",
  "description": "将 Swarm 协作状态同步到飞书群并开放双栖工具",
  "entry": "index.ts",
  "inject": ["feishu", "swarms", "http", "harness", "acp", "channels", "secrets", "storage", "events"],
  "provides": [],
  "configSchema": [
    { "key": "notifyPrefix", "label": "消息前缀", "type": "string", "default": "[Swarm]" }
  ],
  "botConfigSchema": [
    { "key": "muted", "label": "静默通知", "type": "boolean", "default": false }
  ]
}
```

可选字段：
- `"defaultEnabled": false` 仅对**内置插件**生效，用于在首次发现时默认保持停用；非内置插件首次发现始终默认停用（忽略 `defaultEnabled`）。
- `"platformWide": true` 声明插件为**平台级**（不按智能体区分范围）。声明后：加载与更新均会把范围归一为 `{ "scope": "global" }`（清除 `selected` / `bots` / `deny`，保留 `enabled` 与配置）；若原先范围是 `off` 则保持/转为停用（`enabled: false`），除非更新请求同时显式传入 `enabled`；插件卡片不渲染范围编辑器，仅保留右上角启停开关。缺省或为 `false` 时范围行为不变。

## 2. 零样板导入：`pi-bot/kernel`

微内核通过 Node 24 原生 `module.registerHooks` 自动把以下包解析到宿主单例，插件目录**不需要**重复安装依赖：

- `pi-bot/kernel`（含 `Context`、`Service`、`defineKernelPlugin`、`defineExtension`、`defineTool`、`hook`、`section`、`Hono` 与 `@earendil-works/pi-schema` 构建器）
- `cordis`、`hono`、`@earendil-works/pi-durable`、`@earendil-works/pi-schema`

```ts
import { Hono, defineExtension, defineKernelPlugin, defineTool, obj } from 'pi-bot/kernel';

export default defineKernelPlugin({
  inject: ['feishu', 'swarms', 'http', 'harness', 'acp', 'channels', 'secrets', 'storage', 'events'],
  apply(ctx, config) {
    const db = ctx.storage.openDb('feishu-swarm-bridge');
    const secrets = ctx.secrets.scoped('feishu-swarm-bridge');
    const log = ctx.logger('feishu-swarm-bridge');

    // 1. 订阅平台事件（随插件卸载自动清理）
    const offEvent = ctx.events.subscribe((event) => {
      if (event.type === 'swarm') log.info(`swarm event: ${event.data.type}`);
    });
    ctx.effect(() => offEvent);

    // 2. 挂载受保护 API（/api/p/feishu-swarm-bridge/*）
    const api = new Hono();
    api.get('/status', (c) => c.json({ prefix: config.notifyPrefix, secrets: secrets.list().length }));
    ctx.effect(() => ctx.http.mountApi('feishu-swarm-bridge', api));

    // 3. 挂载公开 Webhook（/api/webhooks/p/feishu-swarm-bridge/*，需插件自行验签）
    const hookApp = new Hono();
    hookApp.post('/callback', async (c) => c.json({ ok: true }));
    ctx.effect(() => ctx.http.mountWebhook('feishu-swarm-bridge', hookApp));

    // 4. 注册 pi-durable 扩展（支持 tools / sections / hooks / wraps / tasks / namespaces）
    const ext = defineExtension({
      name: 'kernel:feishu-swarm-bridge',
      tools: [
        defineTool({
          name: 'feishu_swarm_status',
          description: '查看当前 Swarm 房间数量',
          parameters: obj({}),
          execute: async () => ({ output: [{ type: 'text', text: 'ok' }] }),
        }),
      ],
    });
    ctx.effect(() =>
      ctx.harness.registerExtension({
        pluginId: 'feishu-swarm-bridge',
        extension: ext,
        toolRisks: { feishu_swarm_status: 'read' }, // 未声明或非 'read' 一律 fail-closed 为 'write'
      }),
    );

    // 5. 注册 ACP 外部智能体桥接工具（复用统一 evaluateCall 审批与审计）
    ctx.effect(() =>
      ctx.acp.registerTool({
        pluginId: 'feishu-swarm-bridge',
        name: 'feishu_swarm_status',
        description: '查看当前 Swarm 房间数量',
        inputSchema: { type: 'object', properties: {} },
        risk: 'read',
        execute: async () => ({ text: 'ok' }),
      }),
    );
  },
});
```

## 3. 核心服务清单（`ctx.*`）

| 服务名 | 职责 |
| --- | --- |
| `store` / `db` / `events` | Bot/分组配置、SQLite 业务库、全局 `EventBus` |
| `models` / `memory` / `approvals` | 模型管理器、记忆库与检索、统一审批控制器（含 `registerRequesterResolver` 发起人解析器注册） |
| `conversations` / `work` / `collab` | 原生 + ACP 会话服务、工单与协作 |
| `scheduler` / `followUps` / `swarms` | 定时任务、跟进提醒、Swarm 协作室 |
| `webhooks` / `browserExt` | Webhook 收件箱、浏览器扩展中继（`feishu` 已迁移为内置 Cordis 插件并动态 `provide('feishu')`） |
| `pluginServices` | 与内置插件一致的 `PluginServices` 视图 |
| `harness` | 动态挂/卸 `pi-durable` `Extension`（支持 `matchThread` 按 Bot / 会话过滤、`toolMeta` 声明内置工具元数据与 `global` 持久任务） |
| `acp` | 动态注册 ACP 桥接工具（支持 `isVisible`、`meta`、`disallowedSessionMessage`、`approvalLabel`）、动态提示词段 `registerPromptSection`（含 `onClearedNotice`），以及通用 ACP 智能体配置原语 `getAgent(id)`（仅返回 `envKeys`，不返回环境变量值）、`getAgentRevision(id)`（返回含 env 值在内的完整引擎配置 SHA-256 指纹，不返回配置/env 值；失效实例抛错，dry-run 返回 `undefined`）、`upsertAgent({ pluginId, id, input })`（复用 `upsertAcpAgent` 校验与保存并触发 `markGlobal('settings')`）、`removeAgent({ pluginId, id })`（有 Bot 直连绑定时拒绝并返回绑定 Bot 列表）与受控执行原语 `runAgentCommand({ pluginId, agentId, command, args?, env?: { set?, unset? }, timeoutMs? })`（宿主侧复用 `buildAcpChildEnv` 合并平台过滤后的宿主 env + 目标 agent 已保存 `env` + `set`/`unset` 覆盖并套 `applyBundledAcpEnvDefaults`，cwd 按引擎真实启动规则取 `resolveWorkingDir(config.cwd)`；参数数组 + `shell: false` + 超时进程组 SIGTERM/SIGKILL，stdout/stderr 各限长 64K 字符；返回前把已保存 env 与 `env.set` 的值按原文遮成 `[已脱敏]`（长度 <4 字符的短值跳过，避免把版本号/端口替换花），绝不向插件返回 env 值；守卫校验自身 `pluginId` 并拦截失效实例（rejected Promise）；dry-run 桩拒绝执行、不启动子进程）。宿主经 `bindAgents` 绑定且 `bindAgents` 列入 `ACP_HOST_ONLY`；插件停用/热重载/报错/卸载不删除也不停用已配置的引擎条目；dry-run 桩禁止写入 `acp.json` |
| `externalMcp` | 向入站 `POST /mcp`（OAuth 2.1）动态注册扩展工具（支持 `annotations`、`isVisible` 动态过滤与自动审计；禁止覆盖 8 个内置保留工具名，卸载/超时自动清理） |
| `http` | 动态挂载 `/api/p/:id/*`、`/api/webhooks/p/:id/*` 与 WebSocket `/api/p/:id<path>` |
| `lifecycle` | 宿主生命周期与运行时原语：`onBeforeResume` / `onReady` / `onBeforeStop` / `onBotPurged` / `onRetention` / `onConversationRunEnded` 与 `dataDir`、`resetThread`、`harness`、`subscribeConversation` 等 |
| `media` | 宿主原生 `sharp` 图片处理（`encodeRaw`、`transcode`、`metadata`），插件无需自带原生二进制 |
| `uploads` | 统一上传与出站文件服务（`storeInboundAttachments`、`buildNativeContent`、`trashBotUploads`、`uploadPath`、`uploadUrl`、`listBotUploads`、`detectImageMime`、`readOutboundFile`，复用 `O_NOFOLLOW` 与 `outbound-files` 边界） |
| `secrets` | 插件隔离凭据库（`${PI_BOT_DATA}/secrets/plugins/<id>.json`，`0o600`） |
| `storage` | 插件隔离数据目录与 WAL SQLite（`${PI_BOT_DATA}/plugin-data/<id>/`） |
| `channels` | 统一外部渠道原语：入站分流、`<untrusted_data>` 隔离、幂等去重、出站适配器、`registerWakeSource` / `registerReceiptHandler` / `registerEntryKind` 及提交/结果查询原语 |
| `plugins` / `logger` | 内核插件宿主 API 与带前缀日志器 |

### WebSocket 挂载与媒体服务

- **WebSocket（`ctx.http.mountWs`）**：`ctx.http.mountWs(pluginId, handler, { path?, auth?, handleProtocols? })` 将升级请求挂载到 `/api/p/:id<path>`（默认 `path: '/ws'`）：
  - `auth: 'session'`（默认）复用宿主 Host + Origin + 登录态校验；`auth: 'custom'` 仅做 Host 校验，由插件自行鉴权。
  - 返回可逆 disposer；插件停用、卸载或热重载时，宿主会以状态码 `1001` 主动关闭所有活跃 socket（3 秒未关闭则强制 terminate）并释放 `WebSocketServer`。
  - 单条消息上限 `4 MiB`、禁用 `perMessageDeflate`；插件 `handleProtocols` 抛错、客户端非法帧或 handler 抛错仅影响该连接，不会带崩宿主进程。
  - 只有 `ctx.http.mountWs` 限制只能挂载到插件自身的 `pluginId`；其他挂载与读写接口保持既有行为，生命周期失效后由守卫统一拦截并清理已登记的 disposer。
- **媒体服务（`ctx.media`）**：由宿主原生 `sharp` 提供，包含 `encodeRaw(raw, { width, height, channels, format, quality?, removeAlpha? })`、`transcode(input, { format, quality?, maxWidth?, maxHeight?, fit? })` 与 `metadata(input)`，避免每个插件重复打包原生图像依赖。

### 插件独立 npm 依赖（`package.json` / `node_modules`）

外部插件可在自身目录下声明 `package.json` 并维护独立的 `node_modules`：

- 后端加载（`module-hooks.ts`）优先将宿主单例（`pi-bot/kernel`、`cordis`、`hono` 等）重映射到平台实例，其余包回落到 Node 原生模块解析（支持插件自己的 `node_modules`）。
- 前端打包（`client-bundler.ts`）可在插件目录 containment 校验内打包相对文件与插件自身依赖（单 bundle 上限 `2 MiB`）。
- Creator Mode 的发布与回滚在声明依赖（`package.json` 的 `dependencies`/`optionalDependencies`，两边都有 `package-lock.json` 时也比对 lock 内容）一致时把既有 `node_modules` 带入新目录（一边有 lock 一边无 lock 也视为一致）；若发布失败恢复旧代码，原 `node_modules` 也会一并恢复。回滚备份不含 `node_modules`：依赖一致时正常随目录换入；不一致时不携带旧 `node_modules` 照常回滚，若回滚后插件处于 `error`，结果会提示运行安装依赖，执行安装依赖后即可恢复。
- 显式安装依赖：调用 `POST /api/kernel-plugins/:id/install-deps`（请求体 `{ allowScripts?: boolean }`）、`ext_manage({ kind: 'kernel', id, installDeps: true, allowScripts? })`，或在「设置 → 内核插件」中点击安装依赖按钮。安装先在隔离 staging 目录执行 `npm install --omit=dev --no-audit --no-fund --ignore-scripts`（失败/超时不会污染正在运行的 `node_modules`），成功后只把 `node_modules`、`package-lock.json`（及 npm 若改动的 `package.json`）换回线上目录并热重载，保留线上 `.git`、符号链接与其他文件；仅在明确传入 `allowScripts: true` 时才放行安装脚本。

## 4. 统一渠道原语（`ctx.channels`）

`ctx.channels`（`KernelChannelService`）为外部消息平台插件提供统一的 Native + ACP 入站与出站原语：

- **自动路由**：`ctx.channels.ingest({ pluginId, channelId, botId, text, senderName?, senderId?, externalMessageId?, summary?, at? })`
  - 校验 `pluginId` 格式及插件是否对该 Bot 启用（`isEnabledForBot`），并确认 `botId` 存在。
  - 使用 `wrapExternal(text, { source: 'extension', attrs: { channel, plugin, sender, externalMessageId } })` 将外部不可信文本包进 `<untrusted_data>` 边界，防提示注入。
  - 提供 `externalMessageId` 时启用有界 FIFO 幂等去重（上限 5000 条，键为 `[pluginId, channelId, botId, externalMessageId]`），重复投递返回 `{ ok: true, deduplicated: true, conversationId }`。
  - 若目标 Bot 配置了 `acpAgentId` 且宿主绑定了 `sendAcp`，自动投递给 ACP 会话；否则获取 `ensureDmThread(botId)` 并以 `entry.kind = 'app.kernel-channel-message'`、`whenBusy: 'followUp'` 投递给 Native 会话。
- **出站适配器**：
  - `ctx.channels.registerAdapter(pluginId, { channelId, onDeliver? })` 返回可逆 disposer，插件卸载/热重载时自动通过 `removePlugin(pluginId)` 清理。
  - `ctx.channels.notifyDelivery(channelId, reply)` 安全通知对应渠道的全部已注册适配器（单个适配器抛错不影响其余适配器）。
  - `ctx.channels.listAdapters()` 查看当前活跃渠道适配器清单。
- **自定义 entry kind（插件命名空间）**：`ctx.channels.registerEntryKind(pluginId, kind, spec)` 只接受本插件命名空间 `app.<pluginId>-message` 或 `plugin.<pluginId>.<segments>`（总长 ≤128，与 Bot 迁移白名单共用同一套规则）；核心 kind（`pi.*`、`app.note`、`app.acp-reply` 等）不可注册。`ingest` 省略 `entryKind` 时为默认 `app.kernel-channel-message`，否则必须是同一 `pluginId` 已注册的 kind，否则返回 `{ ok: false, code: 'invalid_entry_kind' }`。
- **回执处理归属**：`registerReceiptHandler(pluginId, handler)` 只接收 `<pluginId>:` 前缀的 `requestId`；`markWithdrawnReceipt` / `clearWithdrawnReceipt` / `recoverWithdrawnReceipt` 先按前缀过滤再调用 `matchRequestId`，宽匹配插件无法截走其他插件的回执。
- **受守卫提交**：经守卫 `ctx.channels.submitNativeInput(input)` 调用时会附上当前 `pluginId`，`entry.kind` 必须是默认 kind 或该插件已注册的 kind，否则抛错（守卫外直接调用 `channels.submitNativeInput(input)` 保持兼容）。

```ts
const offAdapter = ctx.channels.registerAdapter('feishu-swarm-bridge', {
  channelId: 'feishu-swarm',
  onDeliver: async (reply) => {
    await ctx.feishu.service.sendToGroup({
      botId: reply.botId,
      conversationId: reply.conversationId,
      session: 'dm',
      requestId: `fsb:${reply.externalMessageId ?? Date.now()}`,
      text: reply.text,
    });
  },
});
ctx.effect(() => offAdapter);

const res = await ctx.channels.ingest({
  pluginId: 'feishu-swarm-bridge',
  channelId: 'feishu-swarm',
  botId: 'bot-1',
  text: '帮我查看当前 Swarm 进展',
  senderName: 'Alice',
  externalMessageId: 'om_12345',
});
```

## 5. 前端 UI 插件（`client.tsx`、`pi-bot/client`、CSS 与工作台原语）

在 `plugin.json` 中声明 `"clientEntry": "client.tsx"` 即可启用全栈前端扩展。服务端通过 `KernelClientBundler`（esbuild，单 bundle 上限 `2 MiB`）按需编译为独立 ESM bundle（`GET /api/kernel-plugins/clients` 与 `GET /api/kernel-plugins/:id/client.js?h=<hash>`），并把以下模块重映射到宿主 `globalThis.__PI_BOT_MODULES__` 单例（插件无需打包 React）：

- `react` / `react/jsx-runtime` / `react-dom`
- `motion/react`（由宿主共享，不重复打包；导出 `motion`、`AnimatePresence`、`useReducedMotion`、`LayoutGroup`、`MotionConfig`）
- `pi-bot/client`（导出 `slots`、`panels`、`commands`、`api`、`useSlice`、`useI18n`、`Button`、`Switch`、`ErrorBoundary`、`Hint`、`SegmentedControl`、`cn`、`copyText`、`usePresence`、`defineClientPlugin`、`Surface`、`ConfirmDialog`、`AttachmentList`、`CollapsibleTextBubble`、`EntryTimestamp`、`resolveSafeHttpUrl`、`QrCode`、`ExternalMcpSection`、`toolLabels`、`theme`、`motion`、`AnimatePresence`、`useReducedMotion`、`LayoutGroup`）

### 插件 CSS 打包与生命周期

在 `client.tsx` 及其相对模块中可以直接 `import './my-plugin.css'`。编译后的 CSS 会通过 `<style data-kernel-plugin-css="<id>">` 注入文档 `<head>`，在同 `bundleUrl` 的 ES 模块缓存重载或停用后重新启用时自动复用缓存并重新挂载，在插件停用/卸载时自动移除。建议语义类名前缀化（如 `.pibot-<id>-*`）并消费宿主 `var(--*)` 主题变量。

### 工作台面板与命令（`ctx.panels` / `ctx.commands`）

前端入口通过 `defineClientPlugin({ apply(ctx) { ... } })` 接收 `{ pluginId, slots, panels, commands, scope, config, botConfigs, api, effect }`：

- **`ctx.panels`**（渲染于通用 `WorkspacePanelDock`）：提供 `register`、`list`、`open`、`close`、`toggle`、`isOpen`、`getOpenIds`、`subscribe`、`getVersion`。注册可声明 `id`、`title`、`openLabel?`、`closeLabel?`、`description?`、`keywords?`、`icon`、`component`、`defaultWidth?`、`minWidth?`、`maxWidthRatio?`、`showInHeader?`、`showInCommandPalette?`、`order?`、`errorTitle?`，宿主会自动在聊天顶栏与命令面板中接入入口并隔离错误边界。
- **`ctx.commands`**：提供 `register`、`list`、`subscribe`、`getVersion`，将自定义操作注册进 `CommandPalette`。

### 8 个核心类型化插槽

每个插件组件均自动包裹在 `<ErrorBoundary>` 中隔离故障：

| 插槽名 | 形状 | 挂载位置与 Props |
| --- | --- | --- |
| `entry.renderer` | `keyed`（按 `entry.kind`） | 聊天消息行自定义渲染（`{ entry, activeBot, allBots }`） |
| `inspector.section` | `list` | 右侧任务面板检查区（`{ activeBot, conversationId }`） |
| `sidebar.section` | `list` | 侧栏扩展区（`{ activeBot, bots }`） |
| `chat.overlay` | `list` | 主聊天区浮层（`{ activeBot, conversationId }`） |
| `bot.settings.tab` | `keyed`（按 Tab id） | 编辑 Bot 弹窗附加标签页（`{ bot }`，含 `{ id, label, shortLabel? }`） |
| `app.settings.tab` | `keyed`（按 Tab id） | 应用设置弹窗附加标签页（平台级插槽，不按 `bots`/`deny` 过滤，仅 `off` 隐藏；`{ activeBot, bots }`，meta 含 `{ id, label, group?: 'appearance' \| 'extensions', icon?: ComponentType<{ className?: string }> }`） |
| `runtime.metrics` | `list` | 工作台「运行状态」指标卡区（`{ liveState, botId, isAcpBot }`，`meta?: { summarize?, hasContent? }`） |
| `message.footer` | `list` | 助手回复气泡底栏标签区（`{ entry, botId, telemetry? }`，`meta?: { hasContent? }`） |

> 提示：始终优先使用 `ctx.slots`、`ctx.panels` 与 `ctx.commands`（而非未绑定作用域的全局单例），这样宿主会自动注入 `pluginId` 与 Bot `scope` 过滤，并在插件卸载/热重载时自动清理。

```tsx
import { Button, defineClientPlugin } from 'pi-bot/client';

export default defineClientPlugin({
  apply(ctx) {
    const MyInspectorCard = ({ activeBot }: { activeBot: { id: string } | null }) => (
      <Button size="sm" variant="ghost">
        Bot: {activeBot?.id ?? 'none'}
      </Button>
    );
    const MyBotTab = ({ bot }: { bot: { id: string } | null }) => {
      if (!bot) return null;
      return <div>Bot: {bot.id}</div>;
    };

    const offInspector = ctx.slots.registerList('inspector.section', MyInspectorCard, {
      order: 40,
    });
    const offBotTab = ctx.slots.registerKeyed('bot.settings.tab', 'my-plugin-tab', MyBotTab, {
      meta: { id: 'my-plugin-tab', label: 'My Plugin', shortLabel: 'Plugin' },
    });

    // 注意：ctx.effect 会立即执行传入的回调并收集其返回的清理函数
    ctx.effect(() => offInspector);
    ctx.effect(() => offBotTab);
  },
});
```

## 6. 服务互相组合（Provider → Consumer）

插件可以通过 `ctx.provide('myService', impl)` 或继承 Cordis `Service` 类对外暴露服务。若消费者插件先于提供者加载，它会保持 `pending` 并列出 `missingServices`；一旦提供者激活，Cordis 自动拉起消费者；停用或重载提供者时，Cordis 自动级联卸载消费者并释放资源。

## 7. 内置插件与全栈参考插件示例

仓库内置五个正式插件与一个全栈参考骨架：

- **内置插件 `perf-metrics`**：[`kernel-plugins/perf-metrics/`](../kernel-plugins/perf-metrics/) — 运行性能指标（已从旧版 v1 `extensions/perf-metrics/` 迁移至 Cordis 微内核），通过 `runtime.metrics` 与 `message.footer` 插槽展示缓存命中率、首字耗时（TTFT）、输出速度（TPS）与可选的工具调用次数（只读内置，可停用/配置，不可卸载）。
- **内置插件 `desktop`**：[`kernel-plugins/desktop/`](../kernel-plugins/desktop/) — 远程「电脑桌面」全栈微内核插件（原硬编码 `src/runtime/desktop`、`src/routes/desktop.ts`、`web/src/features/desktop` 与 `pi-bot desktop` CLI 子命令及 `doctor` 检查已移除）。仅复用通用原语：`ctx.http.mountApi`（`/api/p/desktop`）、`ctx.http.mountWs`（`/api/p/desktop/ws`）、`ctx.media`（WebP 编码）、`ctx.storage`、`ctx.panels`（`WorkspacePanelDock`）、`client.tsx` 与独立 `client/desktop.css`，无任何桌面专属宿主后门。
- **内置插件 `feishu`**：[`kernel-plugins/feishu/`](../kernel-plugins/feishu/) — 飞书群接入全栈微内核插件（原硬编码 `src/runtime/feishu/`、`src/routes/feishu*.ts`、`src/db/feishu*.ts`、`src/domain/feishu-*.ts`、`web/src/features/feishu/`、`prompts/*/feishu*` 等已全部移除，`BOT_DB_SCHEMA_VERSION` 升至 `25`）。仅通过通用原语（`lifecycle`、`uploads`、`channels`、`acp`、`harness`、`approvals.registerRequesterResolver`、`http.mountApi('/api/p/feishu')`、`storage.openDb('feishu', 'feishu.db')`、`secrets.scoped('feishu')`、`bot.settings.tab`、`entry.renderer`、`toolLabels`、`QrCode`）运行并动态 `provide('feishu')`；首次启动自动幂等只读迁移旧版 `bot.db` 的 `feishu_*` 表（保留原表作回滚保险）与 `secrets/_feishu/*.json`。`@larksuiteoapi/node-sdk` 保留在根 `package.json`，确保内置插件开箱即用、无需手动 `install-deps`。
- **内置插件 `app-skins`（主题与外观中心）**：[`kernel-plugins/app-skins/`](../kernel-plugins/app-skins/) — 统一管理浅色/深色与 8 套精选主题（气泡对话、极速工作台、原生桌面 + 5 套改良经典主题），共享 App 结构骨架、移动端全宽排版、三级工具区与全局弹窗控件一致性、首屏零闪烁。服务端入口 `index.ts` 零副作用、零服务依赖；前端 `clientEntry`（`client.tsx`）仅依赖 `react`、`pi-bot/client`、相对模块与 CSS，注册 `app.settings.tab` 主题设置页、`chat.overlay` 悬浮换肤胶囊与 `ctx.commands` 主题切换命令，支持 `defaultSkin` 与 `showSwitcher` 配置（内置，可停用/配置，不可卸载）。
- **内置插件 `cc-remote`（cc-remote 远端智能体）**：[`kernel-plugins/cc-remote/`](../kernel-plugins/cc-remote/) — 声明 `"defaultEnabled": false` 默认停用；仅在用户点击安装时流式下载固定版本 `beansmile/cc-remote` `v0.2.1-beansmile.1`（按平台写死 SHA-256 校验、原子换入、进度/超时/取消/并发保护、处理 macOS Rosetta 架构识别），存放在 `plugin-data/cc-remote/bin/<version>/`（不进每日备份、升级备份与 Bot 迁移包）。配置固定引擎 ID `cc-remote`（默认新建 `permissionMode: 'follow_policy'`，更新已有条目仅改命令、`--host` 与 `CC_REMOTE_SSH`，其余字段/其他参数/其他 env 原样保留；清空 SSH 命令会真正删除 `CC_REMOTE_SSH`）。单独自检（`POST /doctor`）与保存前自检（`PUT /config`）共用同一条服务端自检路径，经 `ctx.acp.runAgentCommand` 执行 `cc-remote --host <host> doctor`（默认 45 秒超时、参数数组不经 shell）：`keep` 携带已保存的 `CC_REMOTE_SSH` 与其他 env 值，`set`/`clear` 对应覆盖/删除 `CC_REMOTE_SSH`，cwd 与保存后引擎一致；宿主侧把已保存 env 及 `env.set` 值原文遮掉后再经插件脱敏，不返回 `sshCommandKeepNote`。`doctor` 失败时返回 422 不改 `acp.json` 且不查登录状态；`doctor` 通过后，复用同一程序、主机、环境变量覆盖与 `ctx.acp.runAgentCommand` 执行只读 `--cli auth status`（独立 10 秒超时，合计 55 秒内），解析顶层 JSON 布尔字段 `loggedIn`（允许前后混有其他输出），仅返回 `authStatus` 三态（`logged_in` / `logged_out` / `unknown`），原始输出可能含账号信息，不返回前端、不写日志、不进错误信息，且不影响自检通过或保存（兼容 API key / 第三方认证）。所有异步检查（`doctor` 与登录检查）结束后、写入前（检查到 `upsertAgent` 之间无 `await`）用 `getAgentRevision` 复核目标引擎未发生新建/删除/args/字段/env 值变化，变了返回 `409 config_changed` 并提示刷新重试、不写入；同时只允许一个保存（并发保存 409 `save_in_progress`），保存期间拒绝安装/重装、删除程序和移除引擎（均 409 `save_in_progress`），安装/重装进行中拒绝保存（409 `install_in_progress`）；下载关闭写流后再检查一次取消信号，已进入不可取消阶段时取消如实返回 `cancelled: false`；启用插件本身、停用、热重载与卸载均不下载程序也不改动/删除 `acp.json`。提供 `app.settings.tab`（`extensions` 组）中英文设置页（程序状态与安装、连接配置、自检结果、引擎状态）。
- **内置插件 `external-mcp-tools`（外部 MCP 工具）**：[`kernel-plugins/external-mcp-tools/`](../kernel-plugins/external-mcp-tools/) — 声明 `"defaultEnabled": false` 默认停用；启用后在无历史保存记录时，总开关与目录中 12 个 `risk: 'read'` 工具默认开启（已授权客户端默认可读取浏览器当前页面、技能、Bot 记忆与历史对话；白名单目录默认为空，本地文件工具在添加目录前仍一律拒绝），7 个 `risk: 'write'` 工具默认关闭需逐个开启。已有保存记录保持原样不迁移；记录存在但损坏或缺 `masterEnabled`/`enabledTools` 字段时按关闭处理。插件页通过 `meta.hostedSections: ['external-mcp']` 声明并复用 `pi-bot/client` 的 `ExternalMcpSection` 承载 `/mcp` 接入地址与 OAuth 客户端撤销（插件停用或加载失败时自动回退至「设置 → MCP 服务」）。文件工具严格按校验后绝对路径执行 `ro`/`rw` 白名单与 `secrets/**` / `auth.password` 硬拒绝；高危工具开启后不经逐次审批，其中 `bash` 等同当前系统用户全部权限（白名单仅决定起始 `cwd`，详见 [trust-model.md](./trust-model.md)）。
- **全栈参考骨架**：[`examples/kernel-plugins/feishu-swarm-bridge/`](../examples/kernel-plugins/feishu-swarm-bridge/)：

- `plugin.json`：声明 `entry: "index.ts"`、`clientEntry: "client.tsx"`、`inject`（含 `channels`）、`configSchema` 与 `botConfigSchema`。
- `index.ts`：组合 `ctx.swarms`、`ctx.feishu`、`ctx.channels`、`ctx.http`（`/api/p/feishu-swarm-bridge/overview`）、`ctx.harness` + `ctx.acp` 双栖工具、`ctx.storage.openDb`、`ctx.secrets.scoped` 与 `ctx.events` 订阅。
- `client.tsx`：基于 `defineClientPlugin` 注册 `inspector.section` 实时状态卡片与 `bot.settings.tab` 配置状态页。

将该目录复制到 `${PI_BOT_DATA}/kernel-plugins/feishu-swarm-bridge/` 后执行 `POST /api/kernel-plugins/reload`：新发现的非内置插件默认登记为**停用**且不执行任何代码（含 `import`），需在「设置 → 内核插件」中手动启用（或调用 `PUT /api/kernel-plugins/feishu-swarm-bridge/state` 传入 `{"enabled":true}`）后才会加载生效。

## 8. Creator Mode（Bot 自建全栈插件、热装载与回滚）

Pi-Bot 将既有的 5 个扩展自建工具与内核插件统一为一套 Creator Mode 闭环：Bot 无需切换工具名，只需传入 `kind: "kernel"` 即可完成设计、校验、测试、发布、热挂载与回滚。

### 工具工作流（`ext_*({ kind: 'kernel' })`）

- `ext_inspect({ kind: 'kernel', id?, source?, file? })`：列出已安装内核插件、草稿与可用服务/插槽目录，或读取指定插件文件。
- `ext_save({ kind: 'kernel', id, files, deleteFiles?, cloneFrom?, replaceAll? })`：写入或增量更新内核插件草稿（`plugin.json`、`index.ts`、可选 `client.tsx`、`package.json`、`.css` 等）。
- `ext_test({ kind: 'kernel', id, dryRunMount?, config? })`：校验清单、依赖与前端 `clientEntry` 编译结果；传入 `dryRunMount: true` 可在临时隔离 Cordis Context 中试挂载并检查注册项（不污染线上运行态）。
- `ext_apply({ kind: 'kernel', id, enable?, scope?, config?, rollbackTo?, discardDraft? })`：发布草稿并自动保留旧版本备份（同时保留已有 `node_modules`），或传 `rollbackTo: 'latest'` / 指定备份时间戳回滚并热重载。
- `ext_manage({ kind: 'kernel', id, enabled?, scope?, config?, botId?, botConfig?, installDeps?, allowScripts?, uninstall? })`：启停、调整作用域/全局配置、写入单 Bot 专属配置（`botId` + `botConfig`）、安装独立 npm 依赖（默认 `--ignore-scripts`）或卸载非内置内核插件。

Bot 侧精简开发速查见 [`skills/plugin-author/references/kernel-plugins.md`](../skills/plugin-author/references/kernel-plugins.md)。

### Creator / 生命周期 HTTP 端点

- `GET /api/kernel-plugins/catalog`：返回 `{ services, slots, safeMode }`（当前可用服务、8 个核心 UI 插槽及参数说明）。
- `POST /api/kernel-plugins/creator/save`：保存内核插件草稿。
- `POST /api/kernel-plugins/creator/test`：测试/校验内核插件草稿（含前端 bundle 编译）。
- `POST /api/kernel-plugins/creator/apply`：发布草稿并热重载（覆盖安装前自动备份，并保留既有 `node_modules`）。
- `POST /api/kernel-plugins/import`：multipart 上传插件 zip（字段 `file`，压缩包 ≤ 4 MiB，源码文件 ≤ 64 个、单文件 ≤ 256 KiB、总大小 ≤ 2 MiB）；只写入草稿并做零执行静态校验（内置插件拒绝），前端确认后调 `creator/apply` 安装并启用。
- `GET /api/kernel-plugins/:id/export`：把已安装的非内置插件打包为 zip 下载（不含 `node_modules`/`.git`，拒绝含符号链接的目录；内置插件返回 `builtin_protected`）。
- `POST /api/kernel-plugins/:id/install-deps`：请求体 `{ allowScripts?: boolean }`，在插件目录执行 `npm install --omit=dev --no-audit --no-fund [--ignore-scripts]` 并热重载。
- `GET /api/kernel-plugins/:id/backups`：返回 `{ id, backups: Array<{ id, stamp, version?, name? }> }`。
- `POST /api/kernel-plugins/:id/rollback`：请求体 `{ stamp? }`，回滚到指定或最新备份并返回 `{ ok, id, restoredFrom?, plugin?, plugins?, services?, error? }`。
- `DELETE /api/kernel-plugins/:id`：卸载非内置插件（软删除移入回收站）并返回 `{ ok, id, uninstalled: true, trashPath?, plugins?, services?, error? }`。

### 浏览器端实时热挂载

服务端在内核插件安装、重载、回滚、状态变更或卸载后发出 SSE `global` 事件。前端 `handleGlobal`（`web/src/app/events/systemHandlers.ts`）在原有 250ms 防抖回调中同步触发 `kernelClientPluginLoader.sync()`，使所有已打开的浏览器标签页自动拉取最新 `/api/kernel-plugins/clients` 并按 `bundleHash` 差量热挂载/卸载 UI 插槽、工作台面板、命令与 `<style data-kernel-plugin-css="<id>">`，无需刷新页面；设置页（`KernelPluginsSection`）的重载、启停、配置保存、安装依赖、回滚与卸载操作也会立即调用 `kernelClientPluginLoader.sync()`。

## 9. 热重载、管理 API 与安全模式

- `GET /api/kernel-plugins`：查看插件列表、依赖状态、注册工具/路由（含 `ws`）与全部活跃内核服务。
- `GET /api/kernel-plugins/clients`：列出已启用且含 `clientEntry` 的前端插件元数据与内容哈希 `bundleUrl`。
- `GET /api/kernel-plugins/:id/client.js`：获取单个插件编译后的前端 ESM bundle。
- `POST /api/kernel-plugins/reload`：全量重扫并热重载，返回 `{ ok: true, plugins, services, safeMode }`。
- `POST /api/kernel-plugins/:id/reload`：单插件热重载，返回 `{ ok: true, plugin, services, plugins? }`（前端在缺少 `plugins` 时会自动回拉全量快照以刷新级联依赖状态）。
- `POST /api/kernel-plugins/:id/install-deps`：安装插件独立 `package.json` 中的生产依赖并热重载。
- `PUT /api/kernel-plugins/:id/state`：启停、按 Bot scope（`global` / `selected` / `off`）、全局/单 Bot 配置（`botId` + `botConfig`），返回 `{ ok: true, plugin, services, plugins? }`。
- **发现与启停默认值**：启动、全量重载与单插件重载发现没有注册记录的非内置插件时，默认登记为停用且不执行其任何代码（含 `import`）；内置插件首次默认启用（清单声明 `"defaultEnabled": false` 的除外）；已有注册记录保持原启停状态；经审批的 `ext_apply` 首次安装未传 `enable` 时默认启用，显式 `enable: false` 则停用，覆盖安装沿用原状态。
- **生命周期超时与隔离边界**：导入 + 挂载默认上限 10 秒，卸载/停止默认上限 5 秒（可通过 `KernelPluginOptions` 覆盖）。超时插件会被标为 `status: 'error'`，其迟到的返回、注册或清理不会覆盖或误删后续重载的新实例，且操作锁正常释放。超时**无法**救回同步死循环（如 `while (true)`）或插件进程内崩溃，此类情况请使用 `PI_BOT_SAFE_MODE=1` 逃生。
- `PI_BOT_SAFE_MODE=1`：跳过所有内核插件（含内置插件），作为启动紧急逃生门。
- 安全边界见 [trust-model.md](./trust-model.md)：同进程插件受用户自身权限约束，不是 OS 沙箱；工具风险未显式声明 `'read'` 一律 fail-closed 为 `'extension.tool.write'`，凭据库位于受保护的 `${PI_BOT_DATA}/secrets/plugins/` 下。

## 10. 升级说明

### v0.44.0 飞书插件化升级说明（#1066 / #1081）

> 说明：`CHANGELOG.md` 的已发布 `v0.44.0` 条目中提及「功能与接口保持不变」，此处补充精确口径：飞书**群聊业务功能**保持不变，但**网页管理 HTTP 接口路径**已随内置插件挂载规则迁移至 `/api/p/feishu/*`。已发布版本历史段落保持原样，以本节为准。

- **保持不变**：飞书群绑定、消息收发、图片与引用、成员权限策略、主动发送及凭据在升级后首次启动时自动幂等迁移（`bot.db` 中的旧表保留作回滚保险）。
- **已变更（HTTP 管理接口路径）**：所有管理端点仍受相同的登录态与写保护守卫约束，路径由旧核心 `/api/bots/:id/feishu*` 迁至内核插件前缀 `/api/p/feishu/bots/:id*`：

| 旧路径（v0.43.0 及之前） | 新路径（v0.44.0 起） |
| --- | --- |
| `GET /api/bots/:id/feishu` | `GET /api/p/feishu/bots/:id` |
| `POST /api/bots/:id/feishu/register` | `POST /api/p/feishu/bots/:id/register` |
| `GET /api/bots/:id/feishu/register/:sid` | `GET /api/p/feishu/bots/:id/register/:sid` |
| `DELETE /api/bots/:id/feishu/register/:sid` | `DELETE /api/p/feishu/bots/:id/register/:sid` |
| `POST /api/bots/:id/feishu/candidates/:messageId/confirm` | `POST /api/p/feishu/bots/:id/candidates/:messageId/confirm` |
| `DELETE /api/bots/:id/feishu/candidates/:messageId` | `DELETE /api/p/feishu/bots/:id/candidates/:messageId` |
| `POST /api/bots/:id/feishu/rebind` | `POST /api/p/feishu/bots/:id/rebind` |
| `POST /api/bots/:id/feishu/enable` | `POST /api/p/feishu/bots/:id/enable` |
| `DELETE /api/bots/:id/feishu` | `DELETE /api/p/feishu/bots/:id` |
| `PUT /api/bots/:id/feishu/access` | `PUT /api/p/feishu/bots/:id/access` |

- **迁移方式**：若有外部脚本或自动化直接调用旧路径，请将请求前缀 `/api/bots/:id/feishu` 替换为 `/api/p/feishu/bots/:id`，请求方法、请求体与响应结构均与之前一致。
