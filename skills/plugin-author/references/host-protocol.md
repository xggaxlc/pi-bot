# Node 扩展子进程与 Host API 协议（v1 兼容）

> **兼容提示**：本协议仅用于维护既有 **v1 子进程扩展**（`~/.pi-bot/extensions/`、`runtime: "none" | "node"`）。所有新插件请优先构建为 **Cordis 内核插件（`kind: "kernel"`）**，详见 [kernel-plugins.md](kernel-plugins.md) 与 [examples.md](examples.md)。

## 1. 宿主注入环境变量

- `PI_BOT_EXT_ID` / `PI_BOT_EXT_PORT`（监听 `127.0.0.1`）/ `PI_BOT_EXT_TOKEN` / `PI_BOT_EXT_NONCE`
- `PI_BOT_HOST_URL` / `PI_BOT_HOST_TOKEN` / `PI_BOT_EXT_DIR` / `PI_BOT_EXT_CONFIG`

## 2. 子进程端点（均须常量时间校验 `Authorization: Bearer <PI_BOT_EXT_TOKEN>`，未授权返回 `401`）

- `GET /health`：返回 `200 { "ok": true, "nonce": process.env.PI_BOT_EXT_NONCE }`（端口防抢占握手，未回显或不一致则判启动失败）。
- `POST /tool/:toolName`：体 `{ args, context: { botId, conversationId, threadKind, config, ... } }`；返回 `{ text, isError?, terminate?, details? }`（或 `blocks`）。
- `POST /action`：体 `{ kind: 'card'|'panel'|'command', cardId?, actionId?, commandName?, values?, selectedIds?, customText?, context }`；卡片交互返回 `{ ok: true, card: { status: 'active'|'resolved'|'closed'|'expired', resolvedText?, blocks?, title? } }`（异常返回 `{ ok: false, error }`）。
- 收到 `SIGTERM` 优雅关闭 HTTP 服务并退出 0。

## 3. Host API（`PI_BOT_HOST_URL` + `Authorization: Bearer <PI_BOT_HOST_TOKEN>`）

- `GET /host/state?scopeType=global|bot|conversation&scopeId=<id>&key=<k>`
- `POST /host/state`：`{ scopeType, scopeId, key, value }`（`inspectorPanel` 读取 `{ blocks: UiBlock[] }`）
- `POST /host/reminder`：`{ conversationId, text }`（`text: null` 清空尾部提醒）
- `POST /host/cards`：`{ conversationId, cardId?, title?, blocks: UiBlock[], closeOnUserMessage?, status? }`
- `POST /host/reply`：`{ conversationId, text }`（回投可读文本，禁止含凭据明文）
- `GET /host/secrets/list?botId=<botId>`：返回 `{ secrets: [{ name, label?, createdAt, updatedAt }] }`
- `POST /host/secrets/save`：`{ secretRef, keyName, label? }`（消费一次性句柄写入 Bot 凭据库，返回 `{ ok: true, meta }`）
