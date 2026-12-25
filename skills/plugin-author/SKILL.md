---
name: plugin-author
description: Pi-Bot 插件开发指南：开发、测试与热部署 Cordis 全栈内核插件（服务组合、双栖工具、路由、渠道与 UI 插槽）。
---

# Pi-Bot 插件开发指南

新插件默认构建为 **Cordis 内核插件（`kind: "kernel"`）**：运行在宿主微内核中（`${PI_BOT_DATA}/kernel-plugins/<id>/`），可直接组合平台服务、挂载原生 + ACP 双栖工具、自定义 HTTP/Webhook 路由、接入外部渠道原语与注入前端 React UI 插槽，**无需在插件目录安装 `node_modules`**（Node 24 `module.registerHooks` 自动重映射 `pi-bot/kernel`、`cordis`、`hono`、`@earendil-works/pi-durable`、`@earendil-works/pi-schema`）。

- **纯 UI 内核插件范本**：`kernel-plugins/perf-metrics/`（`runtime.metrics` + `message.footer`）
- **全栈联动范本**：`examples/kernel-plugins/feishu-swarm-bridge/`（`ctx.channels` + `ctx.swarms` + `ctx.feishu` + `ctx.http` + UI 插槽）

## 关键契约与安全红线

1. **命名空间与工具风险**：`ctx.harness.registerExtension` 的 `extension.name` 必须为 `kernel:<id>` 或 `kernel:<id>:*`，禁止覆盖内置扩展（如 `security`）或与核心/保留工具重名。工具未显式声明 `risk: 'read'` 一律 fail-closed 为 `'write'`（且 `standard + autoMode` 不会自动放行进程内写工具）。
2. **凭据与隔离存储**：凭据使用 `ctx.secrets.scoped(id)`（`${PI_BOT_DATA}/secrets/plugins/<id>.json`，`0o600`，自动纳入输出脱敏），绝不向工具输出、HTTP 响应或日志泄露明文；持久数据使用 `ctx.storage.openDb(id)`（隔离 WAL SQLite）。
3. **Webhook 与副作用回收**：公开 Webhook（`/api/webhooks/p/<id>/*`）绕过浏览器鉴权，插件必须自行验签；所有副作用（路由、扩展、ACP 工具、渠道适配器、事件订阅、定时器）一律挂 `ctx.effect(() => disposer)`，确保热重载/卸载自动清理。
4. **前端 `client.tsx` 约束**：仅可导入 `react`、`react/jsx-runtime`、`react-dom`、`pi-bot/client` 与相对路径（禁裸外部依赖、打包上限 512 KiB）。必须用 `ctx.slots.registerList / registerKeyed / registerSingle / registerChain`（自动绑定 `pluginId` 与 Bot `scope`），清理务必写成 **`ctx.effect(() => off)`**——绝不要直接传 `ctx.effect(off)`（`ctx.effect` 会立即同步执行回调）。

## Creator Mode 工作流（全部传 `kind: "kernel"`）

1. **`ext_inspect`**：查看已安装插件、草稿、活跃 `ctx.*` 服务与 8 个前端 UI 插槽目录；传 `id` / `file` 可读源码。
2. **`ext_save`**：写入草稿并执行零执行静态语法校验 + `client.tsx` 打包预检（内置插件 ID 受保护不可覆盖）。
3. **`ext_test`**：静态校验清单、服务依赖与 ESM 导出（默认零代码执行）；传 `dryRunMount: true` 可在带 10s 超时隔离的 Worker 中试挂载并检查注册项（`PI_BOT_SAFE_MODE=1` 下拒绝执行）。
4. **`ext_apply`**：先落库 `enable` / `scope` / `config`，自动备份旧版、原子替换并经 SSE `global` 实时热挂载浏览器 UI；支持 `rollbackTo: "latest"` 或指定备份 `stamp` 回滚。
5. **`ext_manage`**：管理启停、生效范围（`global` / `selected` / `off`）、全局/单 Bot 配置（`botId` + `botConfig`）或软删除至回收站（`uninstall: true`）。

## 参考文档

- [references/kernel-plugins.md](references/kernel-plugins.md) — 完整 `ctx.*` 服务清单、8 个 UI 插槽、安全与并发约束及 HTTP 管理端点
- [references/examples.md](references/examples.md) — 可直接改用的纯 UI 与全栈 Cordis 内核插件骨架
- [references/host-protocol.md](references/host-protocol.md) — 仅用于维护既有 v1 子进程扩展（`~/.pi-bot/extensions/`）的兼容协议
