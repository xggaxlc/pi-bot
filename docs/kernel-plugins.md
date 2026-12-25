# Pi-Bot Kernel Plugins（Cordis 微内核插件开发指南）

Pi-Bot 内置基于 **[Cordis](https://github.com/cordiverse/cordis)** 的同进程插件微内核（`src/kernel/`），让插件能像内置模块一样自由组合平台能力——例如「飞书 × Swarm」联动、自定义持久任务、动态 HTTP/Webhook 路由、原生 + ACP 双栖工具，并支持热重载与自动级联回收。

> 既有 v1 功能扩展（`~/.pi-bot/extensions/` + `ext_*` 子进程托管）完全保持向后兼容。

## 1. 目录结构与 `plugin.json`

将插件放在 `${PI_BOT_DATA}/kernel-plugins/<plugin-id>/`（默认 `~/.pi-bot/kernel-plugins/<plugin-id>/`）：

```text
~/.pi-bot/kernel-plugins/feishu-swarm/
  plugin.json
  index.ts        # Node 24 原生支持 .ts / .mts / .mjs / .js
```

```json
{
  "id": "feishu-swarm",
  "name": "Feishu Swarm Bridge",
  "version": "1.0.0",
  "description": "将 Swarm 协作状态同步到飞书群并开放双栖工具",
  "entry": "index.ts",
  "inject": ["feishu", "swarms", "http", "harness", "acp", "secrets", "storage"],
  "provides": [],
  "configSchema": [
    { "key": "notifyPrefix", "label": "消息前缀", "type": "string", "default": "[Swarm]" }
  ],
  "botConfigSchema": [
    { "key": "muted", "label": "静默通知", "type": "boolean", "default": false }
  ]
}
```

## 2. 零样板导入：`pi-bot/kernel`

微内核通过 Node 24 原生 `module.registerHooks` 自动把以下包解析到宿主单例，插件目录**不需要**重复安装依赖：

- `pi-bot/kernel`（含 `Context`、`Service`、`defineKernelPlugin`、`defineExtension`、`defineTool`、`hook`、`section`、`Hono` 与 `@earendil-works/pi-schema` 构建器）
- `cordis`、`hono`、`@earendil-works/pi-durable`、`@earendil-works/pi-schema`

```ts
import { Hono, defineExtension, defineKernelPlugin, defineTool, obj } from 'pi-bot/kernel';

export default defineKernelPlugin({
  inject: ['feishu', 'swarms', 'http', 'harness', 'acp', 'secrets', 'storage', 'events'],
  apply(ctx, config) {
    const db = ctx.storage.openDb('feishu-swarm');
    const secrets = ctx.secrets.scoped('feishu-swarm');
    const log = ctx.logger('feishu-swarm');

    // 1. 订阅平台事件（随插件卸载自动清理）
    const offEvent = ctx.events.subscribe((event) => {
      if (event.type === 'swarm') log.info(`swarm event: ${event.data.type}`);
    });
    ctx.effect(() => offEvent);

    // 2. 挂载受保护 API（/api/p/feishu-swarm/*）
    const api = new Hono();
    api.get('/status', (c) => c.json({ prefix: config.notifyPrefix, secrets: secrets.list().length }));
    ctx.effect(() => ctx.http.mountApi('feishu-swarm', api));

    // 3. 挂载公开 Webhook（/api/webhooks/p/feishu-swarm/*，需插件自行验签）
    const hookApp = new Hono();
    hookApp.post('/callback', async (c) => c.json({ ok: true }));
    ctx.effect(() => ctx.http.mountWebhook('feishu-swarm', hookApp));

    // 4. 注册 pi-durable 扩展（支持 tools / sections / hooks / wraps / tasks / namespaces）
    const ext = defineExtension({
      name: 'kernel:feishu-swarm',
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
        pluginId: 'feishu-swarm',
        extension: ext,
        toolRisks: { feishu_swarm_status: 'read' }, // 未声明或非 'read' 一律 fail-closed 为 'write'
      }),
    );

    // 5. 注册 ACP 外部智能体桥接工具（复用统一 evaluateCall 审批与审计）
    ctx.effect(() =>
      ctx.acp.registerTool({
        pluginId: 'feishu-swarm',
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
| `models` / `memory` / `approvals` | 模型管理器、记忆库与检索、统一审批控制器 |
| `conversations` / `work` / `collab` | 原生 + ACP 会话服务、工单与协作 |
| `scheduler` / `followUps` / `swarms` | 定时任务、跟进提醒、Swarm 协作室 |
| `feishu` / `webhooks` / `browserExt` | 飞书服务与链接、Webhook 收件箱、浏览器扩展中继 |
| `pluginServices` | 与内置插件一致的 `PluginServices` 视图 |
| `harness` | 动态挂/卸 `pi-durable` `Extension`（支持按 Bot / 线程过滤与 `global` 持久任务） |
| `acp` | 动态注册 ACP 桥接工具（自动过 `extension.tool.read/write` 审批与审计） |
| `http` | 动态挂载 `/api/p/:id/*` 与 `/api/webhooks/p/:id/*` |
| `secrets` | 插件隔离凭据库（`${PI_BOT_DATA}/secrets/plugins/<id>.json`，`0o600`） |
| `storage` | 插件隔离数据目录与 WAL SQLite（`${PI_BOT_DATA}/plugin-data/<id>/`） |
| `plugins` / `logger` | 内核插件宿主 API 与带前缀日志器 |

## 4. 服务互相组合（Provider → Consumer）

插件可以通过 `ctx.provide('myService', impl)` 或继承 Cordis `Service` 类对外暴露服务。若消费者插件先于提供者加载，它会保持 `pending` 并列出 `missingServices`；一旦提供者激活，Cordis 自动拉起消费者；停用或重载提供者时，Cordis 自动级联卸载消费者并释放资源。

## 5. 热重载、管理 API 与安全模式

- `GET /api/kernel-plugins`：查看插件列表、依赖状态、注册工具/路由与全部活跃内核服务。
- `POST /api/kernel-plugins/reload`：全量重扫并热重载。
- `POST /api/kernel-plugins/:id/reload`：单插件热重载。
- `PUT /api/kernel-plugins/:id/state`：启停、按 Bot scope（`global` / `selected` / `off`）、全局/单 Bot 配置。
- `PI_BOT_SAFE_MODE=1`：跳过所有用户内核插件，作为启动紧急逃生门。
- 安全边界见 [trust-model.md](./trust-model.md)：同进程插件受用户自身权限约束，不是 OS 沙箱；工具风险未显式声明 `'read'` 一律 fail-closed 为 `'extension.tool.write'`，凭据库位于受保护的 `${PI_BOT_DATA}/secrets/plugins/` 下。
