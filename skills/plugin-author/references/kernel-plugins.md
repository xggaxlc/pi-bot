# Cordis Kernel Plugins Creator Mode 指南

在 `ext_inspect` / `ext_save` / `ext_test` / `ext_apply` / `ext_manage` 中传入 `kind: "kernel"`，即可直接创建、校验、测试、发布、热挂载与回滚同进程全栈插件（无需在插件目录安装 `node_modules`）。

## 1. 插件目录结构

插件存放在 `${PI_BOT_DATA}/kernel-plugins/<plugin-id>/`（草稿由 Creator 工具托管）：

```text
<plugin-id>/
  plugin.json   # 清单：id / name / version / entry / clientEntry? / inject? / configSchema? / botConfigSchema?
  index.ts      # 服务端入口（Node 24 原生支持 .ts / .mts / .mjs / .js）
  client.tsx    # 可选：前端 React UI 插槽入口（esbuild 按需打包）
```

最小 `plugin.json`：

```json
{
  "id": "my-kernel-plugin",
  "name": "My Kernel Plugin",
  "version": "1.0.0",
  "description": "一句话说明插件能力",
  "entry": "index.ts",
  "clientEntry": "client.tsx",
  "inject": ["http", "harness", "acp", "secrets", "storage"],
  "provides": [],
  "configSchema": [
    { "key": "prefix", "label": "Prefix", "type": "string", "default": "[Demo]" }
  ]
}
```

> `id` 必须匹配 `^[a-z][a-z0-9-]{1,47}$` 且与目录名一致；需要前端 UI 时才声明 `clientEntry`。

## 2. 服务端入口：`index.ts`（`pi-bot/kernel`）

宿主通过 `module.registerHooks` 把 `pi-bot/kernel`、`cordis`、`hono`、`@earendil-works/pi-durable`、`@earendil-works/pi-schema` 重映射到宿主单例。

```ts
import { Hono, defineExtension, defineKernelPlugin, defineTool, obj, opt, str } from 'pi-bot/kernel';

const PLUGIN_ID = 'my-kernel-plugin';

export default defineKernelPlugin<{ prefix?: string }>({
  name: PLUGIN_ID,
  inject: ['http', 'harness', 'acp', 'channels', 'swarms', 'feishu', 'secrets', 'storage', 'events'],
  apply(ctx, config) {
    const db = ctx.storage.openDb(PLUGIN_ID);
    const secrets = ctx.secrets.scoped(PLUGIN_ID);

    // 1. 受保护 API：/api/p/<plugin-id>/*
    const api = new Hono();
    api.get('/status', (c) => c.json({ ok: true, prefix: config?.prefix ?? '[Demo]', secretCount: secrets.list().length }));
    ctx.effect(() => ctx.http.mountApi(PLUGIN_ID, api));

    // 2. 公开 Webhook：/api/webhooks/p/<plugin-id>/*（自行验签）
    const webhook = new Hono();
    webhook.post('/hook', async (c) => c.json({ ok: true }));
    ctx.effect(() => ctx.http.mountWebhook(PLUGIN_ID, webhook));

    // 3. 原生 pi-durable 工具（toolRisks 未标 'read' 一律 fail-closed 为 'write'）
    const ext = defineExtension({
      name: `kernel:${PLUGIN_ID}`,
      tools: [
        defineTool({
          name: 'my_plugin_status',
          description: '查看插件状态',
          parameters: obj({ botId: opt(str({ description: '可选 Bot ID' })) }),
          execute: async (args) => ({ output: [{ type: 'text', text: JSON.stringify({ botId: args.botId ?? null }) }] }),
        }),
      ],
    });
    ctx.effect(() =>
      ctx.harness.registerExtension({ pluginId: PLUGIN_ID, extension: ext, toolRisks: { my_plugin_status: 'read' } }),
    );

    // 4. ACP 双栖工具（复用统一 evaluateCall 审批与审计）
    ctx.effect(() =>
      ctx.acp.registerTool({
        pluginId: PLUGIN_ID,
        name: 'my_plugin_status',
        description: '查看插件状态',
        inputSchema: { type: 'object', properties: { botId: { type: 'string' } } },
        risk: 'read',
        execute: async (args) => ({ text: JSON.stringify({ botId: args.botId ?? null }) }),
      }),
    );

    // 5. 确保所有副作用都挂到 ctx.effect，热重载/卸载时自动清理
    const offEvents = ctx.events.subscribe((ev) => {
      if (ev.type === 'swarm') db.exec('SELECT 1');
    });
    ctx.effect(() => offEvents);
  },
});
```

## 3. 常用核心服务速查（Recipes）

- **`ctx.channels`**（统一外部渠道原语）
  - 入站：`await ctx.channels.ingest({ pluginId, channelId, botId, text, senderName?, senderId?, externalMessageId?, summary? })` — 自动包 `<untrusted_data>`、按 `externalMessageId` FIFO 幂等去重、自动按 Bot 分流 Native 或 ACP。
  - 出站：`ctx.effect(() => ctx.channels.registerAdapter(PLUGIN_ID, { channelId, onDeliver: async (reply) => { ... } }))`。
- **`ctx.swarms`**
  - `ctx.swarms.listSwarms({})` 查看活跃协作室、成员状态与 `boardSeq`。
- **`ctx.feishu`**
  - `ctx.feishu.link.state(botId)` 读取绑定状态；`ctx.feishu.service.sendToGroup({ botId, conversationId, session: 'dm', requestId, text })` 推送群消息（不要传 `'other'`，会被 outbox 拒绝）。
- **`ctx.http`**
  - `ctx.http.mountApi(PLUGIN_ID, honoApp)` → `/api/p/<plugin-id>/*`（受平台鉴权保护）。
  - `ctx.http.mountWebhook(PLUGIN_ID, honoApp)` → `/api/webhooks/p/<plugin-id>/*`（公开端点，插件必须自行验签）。
- **`ctx.storage`**
  - `ctx.storage.openDb(PLUGIN_ID)` 返回隔离 WAL SQLite 数据库（`${PI_BOT_DATA}/plugin-data/<plugin-id>/`）。
- **`ctx.secrets`**
  - `const secrets = ctx.secrets.scoped(PLUGIN_ID)`（`${PI_BOT_DATA}/secrets/plugins/<plugin-id>.json`，`0o600`）；提供 `get` / `set` / `list` / `delete`。严禁把明文凭据返回给 HTTP 或工具输出。

## 4. 前端入口：`client.tsx`（`pi-bot/client`）与 6 个 UI 插槽

服务端按需将 `clientEntry` 打包为 ESM，`react`、`react/jsx-runtime`、`react-dom`、`pi-bot/client` 均映射到宿主单例。`pi-bot/client` 导出：`slots`、`api`、`useSlice`、`useI18n`、`Button`、`Switch`、`ErrorBoundary`、`defineClientPlugin`。

| 插槽名 | 形状 | 位置与 Props |
| --- | --- | --- |
| `entry.renderer` | `keyed`（按 `entry.kind`） | 聊天消息行自定义渲染（`{ entry, activeBot, allBots }`） |
| `inspector.section` | `list` | 右侧任务检查面板（`{ activeBot, conversationId }`） |
| `sidebar.section` | `list` | 侧栏扩展区（`{ activeBot, bots }`） |
| `chat.overlay` | `list` | 主聊天区浮层（`{ activeBot, conversationId }`） |
| `bot.settings.tab` | `keyed`（按 Tab `id`） | 编辑 Bot 弹窗标签页（`{ bot }`，需传 `id` / `label` / `shortLabel?`） |
| `app.settings.tab` | `keyed`（按 Tab `id`） | 应用设置弹窗标签页（`{ activeBot, bots }`，需传 `id` / `label`） |

> 提示：始终优先使用 `ctx.slots`（而非未绑定作用域的全局 `slots`），这样宿主会自动注入 `pluginId` 与 Bot `scope` 过滤，并在卸载/热重载时自动清理。

```tsx
import { Button, defineClientPlugin } from 'pi-bot/client';

export default defineClientPlugin({
  apply(ctx) {
    const MyCard = ({ activeBot }: { activeBot: { id: string } | null }) => (
      <Button size="sm" variant="ghost">
        Bot: {activeBot?.id ?? 'none'}
      </Button>
    );
    const MyBotTab = ({ bot }: { bot: { id: string } | null }) => {
      if (!bot) return null;
      return <div>Bot: {bot.id}</div>;
    };

    const offInspector = ctx.slots.registerList('inspector.section', MyCard, {
      order: 40,
    });
    const offBotTab = ctx.slots.registerKeyed('bot.settings.tab', 'my-plugin-tab', MyBotTab, {
      meta: { id: 'my-plugin-tab', label: 'My Plugin', shortLabel: 'Plugin' },
    });

    // 注意：ctx.effect 会立即执行回调并收集其返回的清理函数
    ctx.effect(() => offInspector);
    ctx.effect(() => offBotTab);
  },
});
```

## 5. 工具工作流（`kind: "kernel"`）

1. **查看现状与可用服务/插槽**：调用 `ext_inspect({ kind: "kernel" })` 查看已安装插件、草稿、活跃服务与 UI 插槽目录；传 `id` / `file` 可读取源码。
2. **保存草稿**：调用 `ext_save({ kind: "kernel", id, files: { "plugin.json": "...", "index.ts": "...", "client.tsx": "..." } })`。
3. **测试草稿**：调用 `ext_test({ kind: "kernel", id, dryRunMount?, config? })` 校验清单、依赖服务与编译打包（含 `client.tsx`）；传 `dryRunMount: true` 可在隔离 Cordis Context 中试挂载并检查注册项。
4. **发布热重载**：调用 `ext_apply({ kind: "kernel", id, enable: true, scope: { scope: "global" } })`。发布后宿主广播 SSE `global`（`{ what: 'extensions' }`），所有已打开浏览器标签页自动触发 `kernelClientPluginLoader.sync()` 热挂载 UI 插槽，无需刷新页面。
5. **配置 / 停用 / 卸载**：调用 `ext_manage({ kind: "kernel", id, enabled?, scope?, config?, botId?, botConfig?, uninstall? })`（支持通过 `botId` + `botConfig` 写单 Bot 专属配置；卸载软删并返回 `{ ok, id, uninstalled: true, trashPath? }`）。

## 6. 备份、回滚与安全模式

- **自动备份与回滚**：覆盖发布前自动保留历史备份。`GET /api/kernel-plugins/:id/backups` 返回 `{ id, backups }`；回滚调用 `ext_apply({ kind: "kernel", id, rollbackTo: "latest" })`（或指定 backup `stamp`），HTTP 端点 `POST /api/kernel-plugins/:id/rollback` 返回 `{ ok, id, restoredFrom?, plugin?, plugins?, services?, error? }`。单插件 `reload`/`state` 返回 `{ ok, plugin, services, plugins? }`（前端在缺少 `plugins` 时会回拉全量快照）。用户也可在设置页「内核插件（Cordis）」展开非内置插件卡片，点击「回滚」或两步确认「卸载」。
- **紧急逃生**：环境变量 `PI_BOT_SAFE_MODE=1` 会跳过所有用户内核插件并卸载前端插槽。
- **边界提醒**：内核插件运行在平台主进程用户身份下，不是 OS 沙箱；完整参考实现见 `examples/kernel-plugins/feishu-swarm-bridge/`。
