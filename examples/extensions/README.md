# 功能扩展参考示例（Feature Extensions Examples）

本目录包含两款零外部依赖的参考扩展，可直接打包为 `.zip` 在「平台设置 → 功能扩展 → 导入 .zip」安装，或整体复制到 `<PI_BOT_DATA>/extensions/` 下点击「重新扫描」启用。

## 1. `perf-metrics`（零进程纯声明式）

- **形态**：`runtime: "none"`，仅含 `manifest.json`，不启任何子进程。
- **能力**：读取平台投影到每条助手消息上的只读遥测字段（`EntryTelemetry`），在消息底栏展示：
  - 缓存命中率（`telemetry.cacheHitRatio`）
  - 首字耗时（`telemetry.ttftMs`）
  - 平均输出速度（`telemetry.tokensPerSecond`）
  - 可选的工具调用次数（通过 `configSchema` 开关控制）

## 2. `interactive-kit`（隔离 Node 子进程）

- **形态**：`runtime: "node"`，单文件 `index.mjs`（仅用 Node 内置 `node:http` 与 `fetch`）。
- **能力**：一次示范三大通用交互原语：
  1. **交互式选择卡（`ask_choice`）**：在时间线发 `choice` 卡片（支持单选/多选/自定义输入，`closeOnUserMessage: true`），用户点击后更新卡片为 `resolved` 并通过 `/host/reply` 回投结果。
  2. **会话待办面板 + 尾部提醒（`todo_update`）**：将待办状态写入 `/host/state`（`progress` + `checklist` + `actions`），实时渲染到右侧工作台面板，支持点击面板勾选/清理，并自动通过 `/host/reminder` 维护与清除尾部提醒。
  3. **脱敏凭据录入卡（`request_credential`）**：发出含 `type: "secret"` 字段的 `form` 卡片；主进程拦截明文并生成一次性 `secretRef`，扩展调 `/host/secrets/save` 写入当前智能体密钥库，全程不接触明文。
