---
name: plugin-author
description: Pi-Bot 插件开发指南：开发、测试与热部署 Cordis 全栈内核插件（服务组合、双栖工具、路由、渠道与 UI 插槽）。
---

# Pi-Bot 插件开发指南

Pi-Bot 插件统一为 **Cordis 内核插件**（v1 子进程功能扩展已下线）：运行在宿主微内核中（`${PI_BOT_DATA}/kernel-plugins/<id>/`），可直接组合平台服务、挂载原生 + ACP 双栖工具、自定义 HTTP/Webhook 路由、接入外部渠道原语与注入前端 React UI 插槽。**宿主单例依赖无需安装**（后端 `pi-bot/kernel`、`cordis`、`hono`、`@earendil-works/pi-durable`、`@earendil-works/pi-schema` 及后四个共享包的已导出子路径由 Node 24 `module.registerHooks` 自动重映射；前端 5 个共享模块由打包器重写到宿主单例），其他第三方依赖可安装在插件目录 `node_modules/`。

- **纯 UI 内核插件范本**：`kernel-plugins/perf-metrics/`（`runtime.metrics` + `message.footer`）
- **全栈联动范本**：`examples/kernel-plugins/feishu-swarm-bridge/`（`ctx.channels` + `ctx.swarms` + `ctx.feishu` + `ctx.http` + UI 插槽）

## 关键契约与安全红线

1. **命名空间与工具风险**：`ctx.harness.registerExtension` 的 `extension.name` 必须为 `kernel:<id>` 或 `kernel:<id>:*`，禁止覆盖内置扩展（如 `security`）或与核心/保留工具重名。工具未显式声明 `risk: 'read'` 一律 fail-closed 为 `'write'`（且 `standard + autoMode` 不会自动放行进程内写工具）。
2. **凭据与隔离存储**：凭据使用 `ctx.secrets.scoped(id)`（`${PI_BOT_DATA}/secrets/plugins/<id>.json`，`0o600`，自动纳入输出脱敏），绝不向工具输出、HTTP 响应或日志泄露明文；持久数据使用 `ctx.storage.openDb(id)`（隔离 WAL SQLite）。
3. **Webhook 与副作用回收**：公开 Webhook（`/api/webhooks/p/<id>/*`）绕过浏览器鉴权，插件必须自行验签；所有副作用（路由、扩展、ACP 工具、渠道适配器、事件订阅、定时器）一律挂 `ctx.effect(() => disposer)`，确保热重载/卸载自动清理。
4. **前端 `client.tsx` 约束**：`react`、`react/jsx-runtime`、`react-dom`、`motion/react`、`pi-bot/client` 由宿主单例提供；其余裸包仅从插件自身 `<pluginDir>/node_modules/` 解析并打包（带 `realpathSync` 边界校验，无 `node_modules` 或越界则报错）；支持相对路径与 `.css`（禁 `file://` URL，打包上限 2 MiB）。必须用 `ctx.slots.registerList / registerKeyed / registerSingle / registerChain`（自动绑定 `pluginId` 与 Bot `scope`），清理务必写成 **`ctx.effect(() => off)`**——绝不要直接传 `ctx.effect(off)`（`ctx.effect` 会立即同步执行回调）。

## Creator Mode 工作流（`kind` 可省略或传 `"kernel"`）

1. **`ext_inspect`**：查看已安装插件、草稿、活跃 `ctx.*` 服务与 8 个前端 UI 插槽目录；传 `id` / `file` 可读源码。
2. **`ext_save`**：写入草稿并执行零执行静态语法校验 + `client.tsx` 打包预检（内置插件 ID 受保护不可覆盖）。
3. **`ext_test`**：静态校验清单、服务依赖与 ESM 导出（默认零代码执行）；传 `dryRunMount: true` 可在带 10s 超时隔离的 Worker 中试挂载并检查注册项（`PI_BOT_SAFE_MODE=1` 下拒绝执行）。
4. **`ext_apply`**：先落库 `enable` / `scope` / `config`，自动备份旧版、原子替换并经 SSE `global` 实时热挂载浏览器 UI；支持 `rollbackTo: "latest"` 或指定备份 `stamp` 回滚。
5. **`ext_manage`**：管理启停、生效范围（`global` / `selected` / `off`）、全局/单 Bot 配置（`botId` + `botConfig`）或软删除至回收站（`uninstall: true`）。

## 参考文档

- [references/kernel-plugins.md](references/kernel-plugins.md) — 唯一正本：`ctx.*` 服务、8 个 UI 插槽、启停默认值/超时/隔离边界及 HTTP 管理端点
- [references/examples.md](references/examples.md) — 可直接改用的纯 UI 与全栈 Cordis 内核插件骨架
