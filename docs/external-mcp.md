# 外部接入（MCP）

Pi-Bot 提供标准 MCP 服务端入口 `POST /mcp`，供 Claude Code、Codex 等外部客户端接入。外部接入不是 Bot，来源固定显示为「外部接入」。（§1–§4 说明入站 `POST /mcp`；向外部 ACP 智能体出站原生下发 `mcp.json` 的安全边界见 §5。）

## 1. 授权方式（OAuth 2.1）

`/mcp` 仅接受 OAuth 2.1 签发的 Bearer access token，不支持长期静态令牌：

- **发现端点**：`GET /.well-known/oauth-protected-resource/mcp`（兜底 `/.well-known/oauth-protected-resource`）与 `GET /.well-known/oauth-authorization-server`；未授权返回 `401` 并带 `WWW-Authenticate`（无效/过期附 `error="invalid_token"`）。
- **协议约束**：PKCE `S256`（拒 `plain`）、`authorization_code` + 可轮换 `refresh_token`、`iss` 参数（RFC 9207）、`resource` 校验（RFC 8707；`/oauth/authorize` 省略时默认绑定 `${origin}/mcp`，显式传入须相等）。
- **客户端识别**：支持 **DCR**（`POST /register` public client）与 **CIMD**（`https://` 元数据 URL，带 SSRF 防护与缓存）。
- **同意与令牌**：`GET /oauth/authorize` 复用网页登录态，`POST /oauth/authorize` 受 `writeGuard` CSRF 保护；`POST /oauth/token` 检测授权码重放与 refresh token 重用并吊销令牌家族；`POST /oauth/revoke`（RFC 7009）。
- **公网反代**：仅在回环反代（`127.0.0.1` / `::1`）采信 `x-forwarded-proto` 与 `x-forwarded-host`，否则用 `Host`（可由 `PI_BOT_PUBLIC_ORIGIN` 覆盖）。反代须保留 `Host`（并配置 `PI_BOT_ALLOWED_HOSTS`）；改写 `Host` 时须配 `PI_BOT_ALLOWED_ORIGINS` 或 `PI_BOT_PUBLIC_ORIGIN`，否则同意页 `POST /oauth/authorize` 会被跨站检查拒为 `403`。
- **管理 API**（受 `authGuard` 保护）：`GET /api/external-mcp/clients`、`POST /api/external-mcp/clients/revoke`；界面在 **设置 → MCP 服务 → 外部接入（MCP）**。

## 2. 接入地址与客户端配置

接入地址：`https://<host>/mcp`（本地开发 `http://localhost:3210/mcp`），连接时自动完成 OAuth 发现与浏览器授权：

Claude Code：

```bash
claude mcp add --transport http pi-bot https://<host>/mcp
```

Codex（`~/.codex/config.toml`）：

```toml
[mcp_servers.pi-bot]
url = "https://<host>/mcp"
```

## 3. 协议兼容

- JSON-RPC 2.0 over HTTP，无状态 JSON 响应（不开 SSE）；`GET /mcp` 返回 `405`；支持 batch。
- ≤ `2025-11-25`：`initialize`、`notifications/initialized`（202）、`ping`、`tools/list`、`tools/call`。
- `2026-07-28` 无状态：`server/discover`，请求 `_meta` 带协议版本、客户端信息与能力；`serverInfo` 与 `initialize` 同源。
- 声明 `extensions: { "io.modelcontextprotocol/tasks": {} }`；未知方法 `-32601`，任务不存在 `-32602`，未声明 tasks 能力却调 `tasks/*` 返回 `-32021`。
- **两种等待形状**：未声明 tasks 能力时，`assign_task` 立即返回回执，后续用 `wait_task` / `get_task` / `cancel_task`；声明了 tasks 扩展时，返回 `CreateTaskResult`，后续用 `tasks/get` / `tasks/cancel`，`tasks/update` 暂不支持写回（返回 `-32601` 提示改用 `message_task`）。

## 4. 工具与安全边界

- **核心 8 个内置工具**：`list_bots`、`get_bot`、`send_message`、`assign_task`、`get_task`、`wait_task`、`cancel_task`、`message_task`。参数与返回结构以 `src/runtime/external-mcp-tools.ts` 为准；任务类工具只认当前客户端自己创建的外部来源任务（不产生派单方卡或回执）。
- **内核插件扩展（`ctx.externalMcp.registerTool`）**：见 [skills/plugin-author/references/kernel-plugins.md](../skills/plugin-author/references/kernel-plugins.md)。核心禁止覆盖上述 8 个保留名；每次调用写入脱敏 `db.audit`（区分 `deny` 与 `allow` + `outcome`）。
- **内置插件 `external-mcp-tools`**：默认停用（`defaultEnabled: false`）；启用后若无保存记录，总开关与只读工具默认开启（目录白名单为空，本地文件工具添加目录前一律拒绝），写入类工具默认关闭；损坏或缺字段按关闭处理。工具**不走 Bot 安全预设与逐次审批卡**；文件工具硬拒 `${PI_BOT_DATA}/secrets/**` 与 `auth.password`，而开启 `bash` 等于交出当前系统用户全部权限（`rw` 白名单仅决定起始 `cwd`）。完整边界见 [trust-model.md](./trust-model.md)。

## 5. 出站：外部 MCP 原生下发边界

平台在创建或载入外部 ACP 会话（`session/new` / `session/load`）时，会按 `effectiveRules(policy, bot.security).rules.network` 决定是否把 `mcp.json` 中配置的外部 MCP 原生下发给第三方 CLI：

- **`network === 'allow'`（`standard` / `open` 默认）**：允许原生下发非 OAuth 外部 MCP。平台会将 `${VAR}` 与 `$$` 解析成真值写入会话参数交给第三方 CLI；**原生调用不经过 `wrapLlmBlocks` 包裹和逐次审批**。每次会话绑定外部 MCP 指纹时，会写入一条 `db.audit`（`capability: "network"`、`decision: "allow"`），仅记录下发的服务名列表，不包含凭据值或 URL secret。
- **`network === 'ask'` 或 `'deny'`（如 `strict` 预设或 Bot 覆写）**：禁止原生下发外部 MCP，仅保留平台桥接 MCP，让外部 CLI 经 `platform_mcp_call` 代理执行，完整受 `network` 审批、`backgroundApproval`、审计与 `wrapLlmBlocks` 管控；有已启用外部服务时会在会话内写入一条提示。
- **始终不原生下发的情况**：OAuth 类 HTTP 服务（配置了 `oauth` 或平台本地存在未失效的 OAuth 授权状态，且展开 `${VAR}` 后无可用静态 `Authorization` 头）、非 `http:`/`https:` 协议的 URL、字段非法或配置了 `PI_BOT_ACP_EXTERNAL_MCP=0|false|off`。
- **热会话漂移检测**：`network` 策略、外部 MCP 清单或解析后的凭据摘要变化时自动驱逐旧热会话（仅在 `evictSession` 成功后删除旧指纹）；`mcp.json` 临时损坏或读盘失败时跳过误驱逐。
