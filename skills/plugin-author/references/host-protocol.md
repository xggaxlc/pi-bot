# Node 扩展子进程 HTTP 协议与 Host API

## 1. 启动环境变量

平台拉起 `node <entry>` 时注入：
- `PI_BOT_EXT_ID`：当前扩展 id
- `PI_BOT_EXT_PORT`：必须监听的 `127.0.0.1` 端口
- `PI_BOT_EXT_TOKEN`：平台调用子进程时的 Bearer Token（子进程必须校验 `Authorization: Bearer <PI_BOT_EXT_TOKEN>`）
- `PI_BOT_EXT_NONCE`：本次启动的随机数。子进程**必须**在 `/health` 响应里原样回显（见下），否则平台认为端口被别的进程抢走，直接判启动失败
- `PI_BOT_HOST_URL`：宿主本地控制面地址（如 `http://127.0.0.1:xxxxx`）
- `PI_BOT_HOST_TOKEN`：子进程调用宿主 API 时的 Bearer Token
- `PI_BOT_EXT_DIR`：扩展自身根目录
- `PI_BOT_EXT_CONFIG`：当前生效配置的 JSON 字符串（合并了 `configSchema` 默认值与用户配置）

## 2. 子进程必须实现的端点

### `GET /health`
- 校验 `Authorization: Bearer <PI_BOT_EXT_TOKEN>`，返回 `200 { "ok": true, "nonce": "<PI_BOT_EXT_NONCE>" }`。
- `nonce` 必须原样回显环境变量 `PI_BOT_EXT_NONCE`：平台拿端口的方式是「先 bind 再 close 交给子进程」，同机其他进程有机会抢先监听同一个端口；只认 200 会把扩展 token 和后续工具调用发给抢占者。回显对不上时平台换端口 + 换 token 重试，**不回显则直接启动失败**（错误信息里会写明这一条）。
- 启动后宿主会轮询 `/health`（5 秒超时）。

### `POST /tool/:toolName`
请求体：
```json
{
  "args": { "...": "..." },
  "context": {
    "botId": "bot-1",
    "conversationId": "conv-1",
    "threadKind": "dm | task | group",
    "taskId": "可选：子任务/分身/定时任务 id（如 sa... / sched:...）",
    "envId": "local 或远程环境 id",
    "isLocalEnv": true,
    "parentConversationId": "可选：工单或分身子会话的父会话 id",
    "workId": "可选：当前子任务/分身/定时运行的 work id",
    "config": { "...": "..." }
  }
}
```
响应体（200）：
```json
{
  "text": "返回给模型的简明结果文本",
  "isError": false,
  "terminate": false,
  "details": {}
}
```
- 也可返回 `blocks: [{ "type": "text", "text": "..." }]`。
- 当 `isError` 不为 `true` 且返回 `"terminate": true`（或 `"control": { "terminate": true }`）时，宿主会将本轮在工具边界直接终止（不再发起下一次模型请求），适用于在 DM 对话中弹交互卡片 / 凭据输入卡后等待用户操作的场景。注意两项约束：
  - **仅 DM 会话生效**（`context.threadKind === "dm"`）：在分身 / 工单 / 定时运行等非 DM 会话中宿主会忽略 `terminate: true`，避免任务在无最终文本时误终止或提前结单；
  - **同轮全部工具一致才终止**：若模型在同一轮并行调用了多个工具，只有该轮**所有**工具均返回 `terminate: true` 时宿主才会终止本轮。

### `POST /action`（使用卡片、可交互面板或 `actionId` 快捷命令时实现）
请求体：
```json
{
  "kind": "card | panel | command",
  "cardId": "xc_...",
  "commandName": "sync",
  "actionId": "pick_env",
  "values": {},
  "selectedIds": ["staging"],
  "customText": "",
  "context": {
    "botId": "bot-1",
    "conversationId": "conv-1",
    "threadKind": "dm | task | group",
    "taskId": "可选：子任务/分身/定时任务 id（非 DM 任务会话时传入）",
    "envId": "local",
    "isLocalEnv": true,
    "parentConversationId": "可选：工单或分身子会话的父会话 id",
    "workId": "可选：当前子任务/分身/定时运行的 work id",
    "config": {}
  }
}
```
- `kind === "card"` 时带 `cardId`；`kind === "command"` 时带 `commandName`（来自 `manifest.commands`）且用户附带的命令参数放在 `customText`。
卡片交互响应体（200）：
```json
{
  "ok": true,
  "card": {
    "status": "resolved",
    "resolvedText": "已选择：预发环境"
  }
}
```
其中 `card.status` 支持 `"active"` | `"resolved"` | `"closed"` | `"expired"`；也可同时返回新 `blocks` 或 `title`。

## 3. 宿主受控能力 API（子进程调用 `PI_BOT_HOST_URL`）

所有请求必须带头：`Authorization: Bearer <PI_BOT_HOST_TOKEN>`、`Content-Type: application/json`。

### 状态读写（自动按 `extId` 隔离）
- `GET /host/state?scopeType=conversation&scopeId=<convId>&key=<k>`（`scopeType` 支持 `global` / `bot` / `conversation`；省略 `key` 返回 `{ state: Record<string, { value, updatedAt }> }`）
- `POST /host/state`：`{ "scopeType": "conversation", "scopeId": "<convId>", "key": "<k>", "value": ... }`（`value: null` 或 `undefined` 时清除键）

### 卡片推送与更新
- `POST /host/cards`：
  ```json
  {
    "conversationId": "<convId>",
    "title": "请选择部署策略",
    "blocks": [...],
    "closeOnUserMessage": true
  }
  ```
  返回 `{ "ok": true, "card": { "cardId": "xc_...", ... } }`。
- `POST /host/cards/:cardId/update`：
  ```json
  { "status": "resolved", "resolvedText": "已完成", "blocks": [...] }
  ```

### 向对话回投用户选择/结果（唤醒模型继续执行）
- `POST /host/reply`：
  ```json
  {
    "conversationId": "<convId>",
    "text": "用户选择了：预发环境"
  }
  ```

### 会话尾部系统提醒（每轮自动附加到模型末尾，不污染缓存前缀）
- `POST /host/reminder`：
  ```json
  {
    "conversationId": "<convId>",
    "text": "当前待办进度：2/5（下一项：运行回归测试）"
  }
  ```
  单扩展限 500 字符，全部扩展合计限 1500 字符；传 `"text": null` 或 `""` 清空提醒。

### 智能体凭据库（元数据查询 + `secretRef` 安全写入）
- `GET /host/secrets/list?botId=<botId>`：
  查询该智能体已保存凭据的元数据列表（仅含 `name` / `label` / `createdAt` / `updatedAt`，不含明文 `value`），返回 `{ "secrets": [...] }`；受当前扩展的 `scope` 校验约束（`scope: "global"` 下可查询所有未被 `deny` 的智能体元数据）。错误码：`400`（缺少 `botId` 或格式不合法）、`403`（扩展未启用或目标智能体不在 `scope` 允许范围内）、`404`（目标智能体不存在）。
- 当 `form` 卡片含 `"type": "secret"` 字段时，`/action` 收到的 `values.<field>` 为 `{ "secretRef": "sec_..." }`：
- `POST /host/secrets/save`：
  ```json
  {
    "secretRef": "sec_...",
    "keyName": "GITHUB_TOKEN",
    "label": "GitHub API Token"
  }
  ```
  宿主校验归属、消费一次性句柄后直接写入目标智能体的凭据库（`0o600`），返回 `{ "ok": true, "meta": { ... } }`。子进程全程不接触明文。
