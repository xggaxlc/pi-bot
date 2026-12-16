# 外部接入（MCP）

Pi-Bot 提供一个标准 MCP 服务端入口 `POST /mcp`，供 Claude Code、Codex 等外部 MCP 客户端接入。
外部接入不是 Bot：不绑定任何 Bot、不需要名字，消息与工单来源统一显示为「外部接入」。

## 1. 创建令牌

在 **设置 → MCP 服务 → 外部接入（MCP）** 里新建长期令牌（`pbm_...`），可填写备注名。
明文只在创建时显示一次；平台只保存 sha256 哈希，撤销后立即失效（`/mcp` 返回 401）。

管理 API（走正常登录态）：

- `GET /api/external-mcp/tokens`：列出有效令牌（不含明文/哈希）
- `POST /api/external-mcp/tokens`：新建令牌（body 可带 `label`），响应里的 `token` 只返回这一次
- `POST /api/external-mcp/tokens/:id/revoke`（或 `DELETE /api/external-mcp/tokens/:id`）：撤销

## 2. 接入地址与客户端配置

接入地址：`http://<host>:<port>/mcp`（平台端口，默认 3210），所有请求带
`Authorization: Bearer <token>`，`Content-Type: application/json`。

Claude Code（项目 `.mcp.json` 或用户配置）：

```json
{
  "mcpServers": {
    "pi-bot": {
      "type": "http",
      "url": "http://<host>:<port>/mcp",
      "headers": { "Authorization": "Bearer ${PI_BOT_MCP_TOKEN}" }
    }
  }
}
```

Codex（`~/.codex/config.toml`）：

```toml
[mcp_servers.pi-bot]
url = "http://<host>:<port>/mcp"
bearer_token_env_var = "PI_BOT_MCP_TOKEN"
```

把令牌放进 `PI_BOT_MCP_TOKEN` 环境变量后再启动客户端，避免明文写进配置文件。

## 3. 协议

- JSON-RPC 2.0 over HTTP，无状态 JSON 响应（不开 SSE）；`GET /mcp` 返回 405；支持 batch。
- 老协议（≤ `2025-11-25`）：`initialize`、`notifications/initialized`（202）、`ping`、`tools/list`、`tools/call`。
- `2026-07-28` 无状态：`server/discover`，每个请求的 `_meta` 带
  `io.modelcontextprotocol/protocolVersion` / `clientInfo` / `clientCapabilities`。
- 服务端 capabilities 声明 `extensions: { "io.modelcontextprotocol/tasks": {} }`。
- 未知方法返回 `-32601`；任务不存在返回 `-32602`；未声明 tasks 扩展却调用 `tasks/*` 返回 `-32021`。

## 4. 工具

只暴露 3 个工具，其它平台工具（memory、routine、remote_bash、文件、spawn_subagent、send_file、report_to_user 等）都不开放。

### `list_bots`

入参 `{}`。返回 Bot 列表（`id`、`name`、`title`）。

### `send_message`

入参 `{ "to": "<bot id>", "text": "..." }`。单向投进目标 Bot 的主对话（followUp 入队，不打断当前轮），
来源显示「外部接入」。目标 Bot 收到的提示明确说明这是外部经 MCP 传来的单向消息，不是用户本人也不是其他 Bot，
不用 `send_message` 回话。

### `assign_task`

创建：`{ "to": "<bot id>", "title": "...", "spec": "..." }`。走现有工单体系：在目标 Bot 的独立工单会话里执行，
并发上限（`runtime.concurrency`，默认 2）、超时（`runtime.taskTimeoutMin`，默认 180 分钟）、`depth=1` 照旧生效。
目标 Bot 主对话显示 inbound 工单卡（完成时更新为完成卡），右侧任务面板可见；外部没有派单方会话，因此不产生派单方任务卡或回执。

续等 / 查状态 / 取消：`{ "taskId": "<id>", "action": "wait" | "status" | "cancel" }`（`action` 缺省为 `wait`）。

两种等待形状：

- **传统模式**（客户端未声明 tasks 能力）：`tools/call assign_task` 同步等待最多 120 秒；
  完成直接返回结果，未完成返回 `taskId` + 状态 + 继续等待的提示（`taskId` + `action: "wait"`）。
  完成返回 `task.result` 文本；失败/超时返回错误文本；取消返回已取消。
- **MCP Tasks 扩展**（请求 `_meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"]`）：
  `tools/call assign_task` 立即返回 `CreateTaskResult`：`resultType: "task"`、`taskId`、`status: "working"`、
  `createdAt` / `lastUpdatedAt`（ISO 8601）、`ttlMs`、`pollIntervalMs`。之后用 `tasks/get` 轮询：
  `resultType: "complete"` + 当前状态；`completed` 带 `result`（`{ content: [{ type: "text", text }], isError: false }`），
  `failed` 带 `error`，进行中为 `working`，取消为 `cancelled`。`tasks/cancel` / `tasks/update` 返回空 ack。
  未声明能力的客户端不会收到 task 形状。
