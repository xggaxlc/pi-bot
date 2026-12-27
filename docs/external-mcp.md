# 外部接入（MCP）

Pi-Bot 提供一个标准 MCP 服务端入口 `POST /mcp`，供 Claude Code、Codex 等外部 MCP 客户端接入。
外部接入不是 Bot：不绑定任何 Bot、不需要名字，来源固定显示为「外部接入」。
（注：§1–§4 说明入站 `POST /mcp` 服务；向外部 ACP 智能体出站原生下发 `mcp.json` 的安全边界见 §5。）

## 1. 授权方式（OAuth 2.1）

`/mcp` 仅接受标准 OAuth 2.1 授权签发的 Bearer access token（不支持长期静态令牌）：

- **资源服务端发现（RFC 9728）**：
  - `GET /.well-known/oauth-protected-resource/mcp`（以及兜底 `GET /.well-known/oauth-protected-resource`）
  - 未携带令牌访问 `POST /mcp` 返回 `401`，响应头带 `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"`；携带无效或过期令牌时附带 `error="invalid_token"`
- **授权服务器元数据（RFC 8414）**：`GET /.well-known/oauth-authorization-server`
  - 支持 PKCE `S256`（拒绝 `plain`）、`authorization_code` + `refresh_token`、`iss` 响应参数（RFC 9207）、`resource` 参数校验（RFC 8707；`/oauth/authorize` 省略 `resource` 时默认绑定当前 `${origin}/mcp`，显式传入时仍严格校验相等）
- **客户端识别**：同时支持 **DCR**（`POST /register`，RFC 7591 public client）与 **CIMD**（Client ID Metadata Document，`https://` URL，带内网/回环 SSRF 防护与缓存）
- **用户同意与登录态**：`GET /oauth/authorize` 复用平台现有网页登录态；未登录时跳回平台登录页并在登录后回跳；已登录展示中文同意页，点击「允许 / 拒绝」通过同源 `POST /oauth/authorize`（受 `writeGuard` CSRF 保护）完成授权
- **令牌签发与撤销**：`POST /oauth/token`（`authorization_code` 换取短寿命 access token + 可轮换 refresh token；检测授权码重放与 refresh token 重用并吊销令牌家族）、`POST /oauth/revoke`（RFC 7009）
- **公网反代**：仅在回环反代（本机 `127.0.0.1` / `::1`）时采信 `x-forwarded-proto` 与 `x-forwarded-host`，否则使用 `Host`（也可由 `PI_BOT_PUBLIC_ORIGIN` 显式覆盖），保证发现文档、授权参数与令牌 `resource` 一致。反代应保留 `Host`（并将公网域名加入 `PI_BOT_ALLOWED_HOSTS`）；若反代改写了 `Host`，须配置 `PI_BOT_ALLOWED_ORIGINS` 或 `PI_BOT_PUBLIC_ORIGIN`（合法 `http(s)` origin 会自动并入 `writeGuard` 允许列表），否则同意页 `POST /oauth/authorize` 会因跨站检查返回 `403`

管理 API（挂在 `/api/*`，受全局登录态 `authGuard` 保护）：

- `GET /api/external-mcp/clients`：列出已授权的外部 OAuth 客户端（名称、类型、授权时间）
- `POST /api/external-mcp/clients/revoke`（JSON 请求体 `{ "clientId": "..." }`）：撤销指定客户端授权并立即作废其所有令牌

在 **设置 → MCP 服务 → 外部接入（MCP）** 中可查看接入地址、已授权客户端列表并随时撤销。

## 2. 接入地址与客户端配置

接入地址：`https://<host>/mcp`（或本地开发 `http://localhost:3210/mcp`）。客户端无需手动填写令牌，连接时自动完成 OAuth 发现与浏览器授权。

Claude Code：

```bash
claude mcp add --transport http pi-bot https://<host>/mcp
```

Codex（`~/.codex/config.toml`）：

```toml
[mcp_servers.pi-bot]
url = "https://<host>/mcp"
```

## 3. 协议

- JSON-RPC 2.0 over HTTP，无状态 JSON 响应（不开 SSE）；`GET /mcp` 返回 405；支持 batch。
- 老协议（≤ `2025-11-25`）：`initialize`、`notifications/initialized`（202）、`ping`、`tools/list`、`tools/call`。
- `2026-07-28` 无状态：`server/discover`，每个请求的 `_meta` 带
  `io.modelcontextprotocol/protocolVersion` / `clientInfo` / `clientCapabilities`。
- 服务端 capabilities 声明 `extensions: { "io.modelcontextprotocol/tasks": {} }`。
- `serverInfo`（`initialize` 的 `result.serverInfo` 与 `server/discover` 的 `_meta['io.modelcontextprotocol/serverInfo']` 同源）带 `name: "pi-bot"`、`version`、`title: "Pi Bot"`、`description`、`websiteUrl` 与 `icons`（`<origin>/icons/icon-192.png`、`<origin>/icons/icon-512.png`），供外部客户端展示 Logo。
- 未知方法返回 `-32601`；任务不存在返回 `-32602`；未声明 tasks 扩展却调用 `tasks/*` 返回 `-32021`。

## 4. 工具

核心默认只暴露 8 个工具：`list_bots`、`get_bot`、`send_message`、`assign_task`、`get_task`、`wait_task`、`cancel_task`、`message_task`；其它平台能力不默认开放，需要时可通过内核插件（`ctx.externalMcp`）按需注册（见下文内置插件 `external-mcp-tools`）。

### `list_bots`

入参 `{}`。返回 Bot 列表（`id`、`name`、`title`）。

### `get_bot`

入参 `{ "botId": "<bot id>" }`。返回单个 Bot 的公开详细资料：id、名称、定位、所在分组、模型、思考等级、
当前在跑 / 排队任务数（不返回 prompt、凭据、路径）。找不到返回错误。

### `send_message`

入参 `{ "to": "<bot id>", "text": "..." }`。单向投进目标 Bot 的主对话（followUp 入队，不打断当前轮），
来源显示「外部接入」。目标 Bot 收到的提示明确说明这是外部经 MCP 传来的单向消息，不是用户本人也不是其他 Bot，
不用 `send_message` 回话。

### `assign_task`

创建：`{ "to": "<bot id>", "title": "...", "spec": "..." }`，`priority` 可选（`low` / `normal` / `high`）。
只负责创建，立即返回回执（`taskId`、状态、目标 Bot、标题与下一步提示）。走现有工单体系：在目标 Bot 的独立工单会话里执行，
并发上限（`runtime.concurrency`，默认 6）、超时（`runtime.taskTimeoutMin`，默认 180 分钟）、`depth=1` 照旧生效。
目标 Bot 主对话显示 inbound 工单卡（完成时更新为完成卡），右侧任务面板可见；外部没有派单方会话，因此不产生派单方任务卡或回执。

### `get_task`

入参 `{ "taskId": "<id>" }`。立即返回外部来源的任务摘要：id、标题、状态、目标 Bot、进度、结果或错误、创建时间等；
终态直接带 `result`（或错误）。只认外部来源的任务，查不到返回「没有任务 <id>」。

### `wait_task`

入参 `{ "taskId": "<id>" }`。等待任务到终态，单次最多 30 秒：完成返回 `task.result` 文本；
失败/超时返回错误文本；取消返回已取消；未完成返回当前状态与再次调用 `wait_task({ taskId })` 的提示。
只认外部来源的任务，查不到返回「没有任务 <id>」。

### `cancel_task`

入参 `{ "taskId": "<id>", "reason"?: "..." }`。取消外部来源的任务并做权限校验（仅外部接入来源可取消），
`reason` 缺省为「外部接入取消」。

### `message_task`

入参 `{ "taskId": "<id>", "text": "...", "mode"?: "interrupt" | "steer" | "followUp" }`。
给外部来源的任务追加说明 / 改需求，语义与内部同名工具一致：`mode` 默认 `interrupt`（未开跑时撤回派单，
在跑时打断当前轮立即处理），可选 `steer`（下一个工具边界改计划）/ `followUp`（等这一轮结束再说）。
仅限外部来源任务，查不到返回「没有任务 <id>」。

两种等待形状：

- **传统模式**（客户端未声明 tasks 能力）：`tools/call assign_task` 创建立即返回回执（`taskId`、状态、
  目标 Bot、标题与下一步提示），不再同步等待。之后用 `wait_task({ taskId })` 轮询等待，单次最多 30 秒：
  完成返回 `task.result` 文本；未完成返回 `taskId` + 状态 + 再次 `wait_task` 的提示；
  失败/超时返回错误文本；取消返回已取消。也可用 `get_task({ taskId })` 查看状态、`cancel_task({ taskId })` 取消。
- **MCP Tasks 扩展**（请求 `_meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"]`）：
  `tools/call assign_task` 立即返回 `CreateTaskResult`：`resultType: "task"`、`taskId`、`status: "working"`、
  `createdAt` / `lastUpdatedAt`（ISO 8601）、`ttlMs`、`pollIntervalMs`。之后用 `tasks/get` 轮询：
  `resultType: "complete"` + 当前状态；`completed` 带 `result`（`{ content: [{ type: "text", text }], isError: false }`），
  `failed` 带 `error`，进行中为 `working`，取消为 `cancelled`。`tasks/cancel` 返回空 ack；
  `tasks/update` 暂不支持输入写回，返回 JSON-RPC 错误 `-32601` 并提示改用 `message_task` 追加任务说明。
  未声明能力的客户端不会收到 task 形状。

### 插件扩展与内置「外部 MCP 工具」

- **内核原语 `ctx.externalMcp.registerTool`**：允许 Cordis 内核插件向入站 `POST /mcp` 动态注册额外工具（详见 [kernel-plugins.md](./kernel-plugins.md)）。支持 MCP `annotations`、`isVisible` 动态过滤（`tools/list` 过滤且 `tools/call` 仍再次校验）、`text` / `image` 内容块返回以及每次调用自动写入脱敏 `db.audit` 审计记录（区分策略拒绝 `deny` 与已执行 `allow` + `outcome=ok|error`）。核心禁止插件覆盖上述 8 个内置保留工具名；插件卸载或超时会自动清理已注册工具。
- **内置插件 `external-mcp-tools`**：位于 [`kernel-plugins/external-mcp-tools/`](../kernel-plugins/external-mcp-tools/)，声明 `"defaultEnabled": false`（默认停用）。启用插件后，新安装（无保存记录）的总开关与目录中 12 个只读工具默认开启（已授权客户端默认就能读取浏览器当前页面、技能、Bot 记忆与历史对话），目录白名单仍为空（本地文件工具在添加目录前仍一律拒绝），7 个写入类工具（`write`、`edit`、`bash`、`remote_bash`、`browser_navigate`、`browser_act`、`platform_mcp_call`）默认关闭需逐个开启；已保存设置保持原样不迁移，记录损坏或缺字段时按关闭处理。启用时「外部接入（MCP）」区块合入「设置 → 外部 MCP 工具」页，停用或加载失败时留在「设置 → MCP 服务」页。这些工具**不走 Bot 安全预设与逐次审批卡**，边界见 [trust-model.md](./trust-model.md)。
  - **目录白名单与安全边界**：文件工具支持按目录配置 `ro`（只读）或 `rw`（可读写）模式，使用内核顺序符号链接解析（遇 `EACCES`/`ELOOP` 等不可判定路径 fail-closed），校验后直接传绝对路径 `auth.targetPath`（避免 `~`/`@` 二次展开），并无条件硬拒绝 `${PI_BOT_DATA}/secrets/**` 与 `auth.password`；但开启本机 `bash` 等于交出当前系统用户的全部权限（`rw` 白名单只决定起始 `cwd`，字面凭据路径扫描无法拦住 `cd` / 变量拼接等绕过）。
  - **复用平台既有实现（零重复逻辑）**：直接复用 `coding` 文件与搜索工具（`list_dir`、`read`、`grep`、`glob`、`write`、`edit`）、本机 `bash`（基于 `pi-durable` `createBashTool`，不注入 Bot secrets 并剔除 `PI_BOT_PASSWORD`）、远程 SSH 工具（`env_list`、`remote_bash`）、浏览器扩展工具（`browser_snapshot`、`browser_read`、`browser_screenshot`、`browser_navigate`、`browser_act`）、技能读取（`skill_list`、`skill_read`）、只读记忆检索（`memory_search`）与平台外部 MCP 代理（`platform_mcp_list`、`platform_mcp_call`）。

## 5. 出站：外部 MCP 原生下发边界

平台在创建或载入外部 ACP 会话（`session/new` / `session/load`）时，会按 `effectiveRules(policy, bot.security).rules.network` 决定是否把 `mcp.json` 中配置的外部 MCP 原生下发给第三方 CLI：

- **`network === 'allow'`（`standard` / `open` 默认）**：允许原生下发非 OAuth 外部 MCP。平台会将 `${VAR}` 与 `$$` 解析成真值写入会话参数交给第三方 CLI；**原生调用不经过 `wrapLlmBlocks` 包裹和逐次审批**。每次会话绑定外部 MCP 指纹时，会写入一条 `db.audit`（`capability: "network"`、`decision: "allow"`），仅记录下发的服务名列表，不包含凭据值或 URL secret。
- **`network === 'ask'` 或 `'deny'`（如 `strict` 预设或 Bot 覆写）**：禁止原生下发外部 MCP，仅保留平台桥接 MCP，让外部 CLI 经 `platform_mcp_call` 代理执行，完整受 `network` 审批、`backgroundApproval`、审计与 `wrapLlmBlocks` 管控；有已启用外部服务时会在会话内写入一条提示。
- **始终不原生下发的情况**：OAuth 类 HTTP 服务（配置了 `oauth` 或平台本地存在未失效的 OAuth 授权状态，且展开 `${VAR}` 后无可用静态 `Authorization` 头）、非 `http:`/`https:` 协议的 URL、字段非法或配置了 `PI_BOT_ACP_EXTERNAL_MCP=0|false|off`。
- **热会话漂移检测**：`network` 策略、外部 MCP 清单或解析后的凭据摘要变化时自动驱逐旧热会话（仅在 `evictSession` 成功后删除旧指纹）；`mcp.json` 临时损坏或读盘失败时跳过误驱逐。
