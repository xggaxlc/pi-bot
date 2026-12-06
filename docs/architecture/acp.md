# 外部智能体（ACP）

「现在是什么」，而且要和代码一致。改了对应行为，同 PR 改这里。

## 一句话

平台可以把自己的一段活**整包委派**给一个外部编码智能体（目前已内置支持 OpenAI Codex `@agentclientprotocol/codex-acp`，同时支持外部安装的 Google Antigravity 官方 CLI `agy acp`），
用 ACP（Agent Client Protocol）跑在我们自己的服务器上。它是**高信任委派**，不是沙箱。

## 信任模型（读这一节就够决定要不要用）

- 外部 CLI 以**当前用户身份**在本机运行：读写文件、执行命令、访问网络都不经过平台的 fs/shell 沙箱，
  `${DATA_DIR}/secrets` 的隔离对它同样不成立。`src/plugins/acp.ts` 只做入口处的 cwd 检查，不是完整隔离。
- 因此委派是**独立能力** `acp.delegate`，并且是 `ALWAYS_ASK`（`src/domain/security.ts`）：任何预设
  （含全局 `open`）、Bot 级「不审批」、历史「始终允许」都不能让它静默放行——每次 `acp_run` 都弹审批。
- 入口处的 cwd 检查：路径必须存在且是目录；不能是 `${DATA_DIR}`（除调用者自己的 `bots/<id>/home`）或
  `${DATA_DIR}/secrets`；路径不存在就报错，**不回落到 `process.cwd()`**（`src/plugins/acp.ts` 的
  `validateAcpCwd`，manager 侧 `resolveWorkingDir` 同样不回落）。
- 子进程环境由 `buildAcpChildEnv()` 构造：剥离 `PI_BOT_*`、`PI_MODELS_PATH`、`PI_ACP_CONFIG_PATH`、
  `PI_MCP_CONFIG_PATH` 等平台专属键（agent 自己配的 `env` 也补不回来），保留 CLI 自用的模型厂商 key
  （`GEMINI_API_KEY` 等）。外部 CLI 看不到数据目录，也看不到别的 Bot 的记忆。

## 内置与外部 CLI 分工及 Codex 配置约定

- **OpenAI Codex（`codex-acp`）**：`@agentclientprotocol/codex-acp` 直接作为 `pi-bot` 的 npm 依赖内置，由 `src/runtime/acp/bundled-command.ts`（`resolveAcpSpawnSpec()`）把命令 `codex-acp` 透明解析到随仓库安装的入口脚本，用户一键接入后无需额外全局安装即可启动。`codex-acp` 默认继承本机 `~/.codex/config.toml` 中已配置的模型、自定义服务商（`model_provider` / `[model_providers.*]`）与环境凭据；如需按智能体单独覆盖，可在配置页「高级设置」通过环境变量或 `-c` 参数传入。由于 `codex-acp` 默认会启用 `agent`（Auto review / Guardian Review）模式，启动时 `applyBundledAcpEnvDefaults()` 会在未显式设置 `INITIAL_AGENT_MODE` 时按 `permissionMode` 自动补齐默认值，每一档都映射到 `codex-acp` 有实际意义的沙箱档位：`read_only`/`deny_all` → `read-only`（不许写；`deny_all` 的平台全拒之外再加一层只读防线），`follow_policy`/`ask` → `workspace-write`（能正常写工作区，越界写和联网仍由 Codex 自己拦），`auto_allow` → `agent-full-access`（平台与沙箱全放行）。`agent` 档带 Guardian auto_review，平台不使用。逃生口只认**智能体 agent 级 `env`** 里的 `INITIAL_AGENT_MODE`：部署机宿主环境变量继承来的同名键不享有否决权，会被平台映射覆盖并打 warn。agent 级的值 trim 后必须精确命中 codex-acp 的合法档位（`read-only` / `workspace-write` / `agent` / `agent-full-access` 或 `permission-profile:<id>`）；非法值（含空格、下划线拼错、乱写）会覆盖为平台映射并打 warn，说明被拒原值与替换值——codex-acp 对匹配不上的值会静默回落 `agent`，不能原样透传。
- **Google Antigravity（`agy acp`）**：`agy` 是 Google 外部发布的原生可执行文件，受 Antigravity 用户协议约束，不打入 npm 依赖，仍要求部署机自行安装 `agy` 并位于 `PATH` 中。
- **订阅额度查询门控（`supportsUsage`）**：`--print /usage --output-format json` 是 `agy` 私有 CLI 能力，并非 ACP 标准接口；后端通过 `supportsAcpUsageCli()` 判定并下发 `AcpAgentStatus.supportsUsage`，UI（`AcpTab` 与工作台 `RuntimeSection`）对不支持的智能体（如 Codex）自动隐藏订阅额度入口。

## Antigravity 用户协议约束（我们的实现必须守住）

协议**允许**通过 ACP / 第三方 harness 包装、CLI headless 模式使用**未修改的** Antigravity harness；**禁止**
把 OAuth token / entitlement 拿到第三方软件里用、修改或绕过 Antigravity runtime、把 harness 当 raw model
proxy 或外部推理后端、共享或转售个人 entitlement。对应到代码：

- 预设固定 `agy acp`（`web/src/features/settings/acp/presets.ts`），不加任何绕过 runtime 的参数。
- 我们**不读取、不存储、不转发** OAuth token：授权走 CLI 自己的流程（终端登录/浏览器），平台只把授权码
  写一次 stdin（`src/runtime/acp-auth.ts`，不落盘、不记日志、不回传），凭据留在 CLI 自己的目录里。
- `acp_run` 是「把一段任务交给外部智能体」，不是通用模型代理：平台不提供把任意 prompt 转发到某个模型的接口。
- UI 与提示词都要写明：不要委派密钥/凭据/私密数据；一份 Antigravity 授权只供一个用户使用，不要多人共享。

## 工具权限与平台审批弹窗（`session/request_permission`）

外部 ACP CLI 通过 JSON-RPC `session/request_permission` 请求工具调用权限。Agent 的 `permissionMode` 支持五档（默认 `follow_policy`）：

| 模式 | 行为 |
| --- | --- |
| `follow_policy`（默认） | 遵循全局 `security.preset`、`backgroundApproval` 与该 Bot 自身的 `security` 覆盖（即使全局为 `open`，单 Bot 设为 `strict`/`standard` 也会生效）；触发 `'ask'` 时在界面弹出 `SafetyApprovalCard`。 |
| `ask` | 遇到需要确认的外部工具调用时强制弹窗等待人工批准（即使全局/Bot 为 `open`）；显式 `deny` 规则与 `secrets/` 保护仍直接拒绝。 |
| `auto_allow` | 除内部平台规则外直接按 ACP allow 选项放行，不弹审批卡。 |
| `read_only` | 只允许 `read`/`search`/`fetch`/`think` 类只读操作，写入与执行直接拒绝。 |
| `deny_all` | 拒绝所有 ACP `session/request_permission` 请求。 |

- **映射与弹窗桥接（`src/runtime/acp/permission-gate.ts`）**：`createAcpPermissionHandler()` 把 ACP `ToolCallUpdate` 的 `kind`、`locations`、`rawInput` 与 `title` 映射为平台 `capability` 与参数；`secrets/` 与显式 `deny` 直接拒绝，需要人工确认时走 `ApprovalsController.deferApproval()` 落库并推 SSE `approval` 卡，由进程内 `waitForApprovalDecision()` 等待界面点击「允许 / 此 Bot 始终允许 / 拒绝」。
- **等待期间不超时、不发多余恢复消息**：等待用户审批卡期间，`AcpClientManager` 通过 `beginHold()`/`endHold()` 暂停单轮空闲超时计时；审批完成后直接把 `PermissionOutcome` 返回给外部 CLI 进程继续执行，并抑制 Pi LLM 的 `app.approval-resume` 提交（以免向 ACP 对话注入多余的文本轮）。

## 生命周期

- **进程**：子进程 `detached` 启动（自成进程组），关闭/驱逐/超时都走 `killAcpProcessGroup()` → `kill(-pid)`，
  连 `npx` 之类的 wrapper 和它 fork 出来的孙进程一起收掉。
- **热会话**：同一 `agentId + sessionId(+scope)` 复用一条常驻进程；上限默认 8（`AcpClientManagerOptions.maxWarmSessions`），
  超限先驱逐最久未用且当前不忙的那一条；空闲 15 分钟自动回收。退出登录（`logoutAgent`）以及重新授权成功
  （`AcpAuthFlow` 完成 `authenticate` 或 `terminal-login`）时都会调用 `closeSessionsForAgent()` 立即驱逐该智能体的旧热会话进程，避免后续原对话仍复用缓存旧账号凭据的进程；下次请求会自动重起新进程并以 `session/load` 续接原会话。
- **会话建立**：`session/new` / `session/load` 走 45s 预算（`sessionCreateTimeoutMs`），超时给可读错误
  （「创建会话超时（45 秒）：CLI 可能卡在登录、网络或首次下载」），不是裸 AbortError。
- **单轮超时（活动续期 + 兜底上限）**：配置项 `timeoutSec`（默认 `600` 秒，设置页「无活动超时（秒）」）是**无进展超时**——收到
  当前会话的 `session/update` 通知、`session/request_permission` 请求或经 `AcpPlatformBridge` 发来的 MCP `tools/list`
  都会重置空闲倒计时；当 `AcpPlatformBridge` 正在执行 `/tools/call`（含 `remote_bash` 与等待人工审批）时，外部 CLI
  侧空闲计时暂停，待桥接返回后重新计满。同时另设单轮总耗时硬上限 `ACP_MAX_TURN_WALL_CLOCK_SEC`（默认 4 小时；worker
  任务可通过 `maxWallClockSec` 贴合自身任务预算）兜底防止死循环，两类超时均会驱逐热会话并区分提示文案。
  **`acp_run`（模型发起的工具委派）例外**：`src/plugins/acp.ts` 把 `timeout` 经 `resolvePromptTimeoutSec()` 同时下传成
  `timeoutSec` 与 `maxWallClockSec`，即一次工具调用的总耗时仍被 `timeout`（默认取该智能体配置，clamp 到 `3600` 秒）硬掐，
  不会吃掉 4 小时兜底（旧行为就是 `timeout` 秒硬掐，工具调用不该挂满窗口）。
- **模型/思考等级**：`probeAgentOnce` 与运行期 `syncFromSession` 按模型分别采集并缓存各自支持的 `thinkingLevels`（`AcpOptionChoiceView.thinkingLevels`），供多模型（如 Codex 自定义模型）按模型展示独立思考档位；probe 同时把 `session/new` 的初始 `currentValue` 透传为 `AcpAgentStatus.initialModel`。前端与发送端保持一致的有效模型优先级：Bot 指定模型 → agent `defaultModel` → CLI `initialModel`；只有该模型缺少档位信息时才回退 agent 级列表。发送时先按 agent 探测到的 `entry.models` 校验，不存在就回落会话初始模型（不中断本轮），`session/set_config_option` 失败只记日志、不驱逐会话。`resolveThinkingValue` 优先直传当前模型显式声明的档位（如 Codex 模型自带的 `max`/`ultra`），仅在模型未声明该档位时才把平台专属词（`max`/`off`/`minimal`）归一化为 `xhigh`/`low` 并按序回退。
- **平台 MCP 桥接（并发与 `remote_bash` 分窗托管）**：`src/runtime/acp-mcp-stdio.mjs` 按 JSON-RPC `id` 并发转发请求
  （响应写 stdout 独立、不互相排队卡死）；因为外部 ACP 客户端对单次 MCP 工具调用通常有 3 分钟上限，
  `AcpPlatformBridge` 对 `remote_bash` 设了 120 秒单次同步等待窗口（`remoteSyncWaitMs`），超时未结束（含仍在等审批卡或远端命令仍在跑）时自动保留后台任务与进程组并返回 `jobId` + 最新尾部输出，模型可继续传 `jobId` + `action="wait" | "status" | "cancel"` 接力等结果、查输出或中止（停机/停止按钮/重置会话同步中止）。
- **探测缓存**：`acp-probe-cache.json` 写在配置目录旁，运行期写入按 500ms 合并；显式探测与 `closeAll()` 会立即落盘。
- **删除**：还有 Bot 绑着（`bot.acpAgentId`）的 agent 不能删，`DELETE /api/acp/:id` 返回 409 并列出 Bot 名。
- **Bot 侧**：`acpAgentId` 存在时 Bot 直连外部智能体（不走底座模型循环）；平台在 `src/runtime/acp-platform-prompt.ts` 的 `<platform-rules>` 中要求回复引用文件/行号直接写行内代码而非 `file://` 或相对路径 Markdown 链接（Web 端无本地文件查看器，且前端 Markdown 渲染层统一兜底剥离非 `http(s):`/`mailto:` 链接）；直聊时的工具事件经 `mapAcpToolKindToRegisteredName` 优先匹配平台 MCP 与常见内置工具（`acp_plan` / `acp_ask` / `acp_subagent` / `acp_delete` / `acp_move` / `acp_switch_mode` / `acp_step` 等），不再把未知 `ToolKind` 兜底成 `acp_run`；`acpModel` 只能指向该 agent
  探测到的模型；从模板创建 ACP Bot 不继承模板 `security`；克隆 Bot 不带走上一个 Bot 的委托绑定。
  校验实现在 `src/domain/acp-model.ts` 的 `validateAcpModel`，探测状态由调用方注入（`src/domain` 不依赖 `src/runtime`）：
  HTTP 路由（`routes/bots.ts`）与 `platform` 工具（`plugins/platform/bot-actions.ts`）共用同一份判定。`platform` 工具
  同时给 `acpAgentId` 与普通 `model` 时按 HTTP 路由同口径置空 `model`；`bots.update` 传 `acpAgentId: ''` 解绑、或改绑到另一个
  非空智能体，都会级联清掉 `acpModel` / `acpThinkingLevel`，不留孤儿配置；同一次调用显式传了新值则以新值为准（级联在前、
  显式赋值在后）。HTTP `PATCH /api/bots/:id` 同一口径（D282 / D284）。
- **直连队列与 `steer` 边界**：
  - ACP v1（`agy acp`）只支持单回合 `session/prompt` 与整轮 `session/cancel`，没有回合中工具边界注入（`steer`）能力；
    直连与委派消息的 `mode: 'steer'` 会如实按 `followUp` 排队，`POST /api/threads/:id/queue/:subId/steer` 返回 `{ ok: false }`，
    前端主对话与执行控制台对 ACP Bot 隐藏「干预」按钮（保留「编辑 / 打断 / 取消」）。
  - ACP 直连排队项保存在 `AcpDirectChatRunner` 内存队列（id 为 `acp-*`），但用户的 `app.chat` 与插话的 `app.bot-message`
    不会在入队时提前写进转录，而是在 `drainLoop` 真正出队开跑那一轮前才落盘；因此取消（`DELETE /queue/:id`）可彻底撤回、
    不会在下一轮复活或留下幽灵气泡。`ConversationService` 将 `acp-*` 的取消 / 编辑（含 `beginEditQueueItem` 与 `reinsertEditedMessage`）/ 打断路由到 `AcpDirectChatRunner`，
    前端 `useThreadActions` 校验响应 `ok === true` 后再更新本地排队状态。主对话点「编辑」时先原子撤回主输入框（支持带图/文件及既有附件混排），编辑完按前后锚点插回原位；若期间智能体已空闲，保存时直接发送，取消时弹窗由用户决定保留草稿或放弃。
  - 插回原位的降级顺序两条路径一致：**原后继之前 → 原前驱之后 → 队尾**。原来就在队尾的消息（`trailingIds` 为空）在编辑期间来了新消息时，必须插回那条新消息之前，不能排到它后面。
  - ACP 的排队项虽然只活在内存里，`beginEditQueueItem` 也会先写同一份服务端留底（`app.queue-edit`，见 [常见坑](pitfalls.md) 的「编辑排队消息只活在前端输入框」）：撤出后关页面 / 响应丢失时，重新打开会话仍能从 `live.pendingQueueEdit` 把文本与附件回填输入框，保存 / 取消 / 明确放弃时清掉。

## 相关代码

| 关注点 | 位置 |
| --- | --- |
| 工具与 cwd 校验 | `src/plugins/acp.ts` |
| ACP 直聊运行时与工具映射 | `src/runtime/acp/direct-chat/`、`src/runtime/acp/tool-mapping.ts` |
| ACP 平台系统提示词 | `src/runtime/acp-platform-prompt.ts` |
| 子进程 / 内置命令解析 / 会话 / 探测缓存 | `src/runtime/acp/manager/`、`src/runtime/acp/process-pool.ts`、`src/runtime/acp/bundled-command.ts`、`src/runtime/acp/probe-cache.ts` |
| 平台 MCP 桥接与 `remote_bash` 托管 | `src/runtime/acp-platform-bridge/`、`src/runtime/acp-mcp-stdio.mjs` |
| 登录与授权码 | `src/runtime/acp-auth.ts` |
| 工具权限弹窗桥接 | `src/runtime/acp/permission-gate.ts` |
| 配置校验与 `acp.json` | `src/domain/acp-config.ts` |
| 审批能力 `acp.delegate` | `src/runtime/approvals.ts`、`src/domain/security.ts` |
| HTTP 路由 | `src/routes/acp.ts` |
| 直连会话与排队控制 | `src/runtime/acp/direct-chat/`、`src/runtime/conversation-service/` |
| 设置页 | `web/src/features/settings/AcpTab.tsx`、`EditAcpModal.tsx`、`AcpAuthModal.tsx` |
