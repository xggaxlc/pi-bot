# 信任模型：我们不是沙箱

> **结论先说：Pi-Bot 不是沙箱。** 它跑在**你自己的用户身份**下，文件、命令、网络都用你的权限。
> 它做的所有检查都是**减少事故**（误删、误发、无人值守时替你点了「允许」），**不是**「挡住有恶意的代码」。
> 要真正的隔离，得靠操作系统层（容器 / 独立用户 / 虚拟机），平台里没有这一层。

## 1. 我们在保护什么

| 保护 | 保护什么与边界 | 在哪 |
| --- | --- | --- |
| 防误操作 | 统一 4 档预设（`readonly` / `strict` / `standard` / `open`，界面称 `open` 为 YOLO）；默认 `standard`：写工作区外 deny、读工作区外 ask、危险 shell 命令 ask；`readonly` 拒写/拒 shell/拒平台写，`network` ask | `src/domain/security.ts` |
| 防凭据被读出 | `${PI_BOT_DATA}/secrets` 与 `auth.password` 是**硬规则**：算 capability 前直接拒，`open`（YOLO）档和后台会话也不豁免（仅对经过平台自身检查的工具生效；外部智能体引擎在 YOLO 下直接执行自带工具时不再逐次上报，见 §2）；shell 只拦明确能确定命中凭据目录的路径，无法确认的通配/溢出/截断形态放行并记日志 | `src/runtime/approval-helpers.ts`、`src/domain/shell-secrets-scan.ts`、`src/plugins/coding/secrets-guard.ts` |
| 防无人值守误放行 | 后台会话（任务 / 分身 / Swarm / 定时）按 `backgroundApproval` 三态改写「需要审批」那一档（见 §3） | `src/runtime/approval-helpers.ts` |
| 远程文件工具防误操作 | `remote_read/edit/write/grep/glob` 以登记的 `cwd` 为默认目录（不作访问边界），添加远程机器即可读写（`readOnly: true` 仍拒写），仅拒确定存密钥/私钥的文件（与 `RiskClassifier` 的宽泛敏感名单分开；`.ssh` 只拒私钥）；这只是防误操作，`remote_bash` 仍可改该 SSH 账号能改的任何文件 | `src/runtime/remote-file-approval.ts`、`src/plugins/remote-files.ts`、`src/domain/sensitive-path.ts` |
| 防外部智能体乱动文件 | ACP 权限请求先 realpath 算路径归属，算不清就拒；引擎 `read_only` / `deny_all` 为硬上限（高于 Bot 预设）；`follow_policy` 下 Codex/CodeBuddy 启动参数随 Bot 预设对齐（`readonly`→`read-only`/`plan`，`open`→`agent-full-access`/`bypassPermissions`）；对公布 `default` 模式的 Claude ACP（`cc-remote` / `claude-agent-acp`），每轮 `prompt` 前按有效权限同步会话模式：收紧档位（`follow_policy` 下 `readonly`/`strict`/`standard`/带收紧规则的 `open`/漏传预设，以及 `read_only`/`deny_all`/`ask`/`workspace_edits`）切到 `default`（切换失败则中止本轮，不把 `readonly` 映射为 `plan`）；`auto_allow` 或无收紧规则的 `follow_policy` + `open` 恢复会话初始模式（不主动改成 `bypassPermissions`）；未公布 `default` 模式或初始即为 `default` 的旧版跳过、不发多余请求，并消费 `current_mode_update` 跟踪当前模式；旧版 `workspace_edits` 仅放行工作区内原生 `edit`/`delete`/`move`，拒宽根目录、受保护 Git 路径、平台/MCP 包装与 shell 信号，`deny` 仍优先并写审计 | `src/runtime/acp/permission-gate.ts`、`src/runtime/acp/tool-paths.ts`、`src/runtime/acp/bundled-command.ts`、`src/runtime/acp/manager/session-mode.ts` |
| 外部智能体管理 Bot / 分组 | `platform` 读动作直用；写动作走统一 `platform.write` 策略、审批与后台三态（ACP `auto_allow` 不能跳过）；`bots.delete` / `groups.delete` 硬拒（`open` 与已批审批都不豁免）；Swarm 成员与协调者不可用；身份只取会话绑定 Bot，`security` 不可写 | `src/runtime/acp-platform-bridge/tool-dispatch/platform-admin.ts`、`tool-definitions/platform-admin.ts` |
| 事后能查 | 每次自动放行 / 拒绝均写审计 | `db.audit`（`evaluateCall`） |
| 飞书群准入与绑定 | 只接已绑定群内 @ 本机器人的真人消息（按 `open_id` 判定，默认仅主人，打开开关后放行群内真人且换群/换主人归位）；非主人消息在收到时和提交给 Bot 前各判一次并校验仍为内部群（读不到拒执行）；绑定仅认预期主人或已登录网页确认，换群/换主人/解绑后，排队消息不再执行，已在跑的那一轮不再往群里发；仅关闭开关时，已在跑的那一轮允许跑完 | `kernel-plugins/feishu/server/binding.ts`、`access.ts`、`routes.ts` |
| 飞书群消息身份标注 | 群消息包为带 `role`（仅主人/成员，由 `open_id` 得出）的边界块，正文打断标签边界、昵称清洗 | `kernel-plugins/feishu/server/prompt.ts` |
| 飞书群图片与引用 | 图片经 `ctx.uploads` 存 Bot 上传目录且失败如实告知；引用只看平台自存的当前绑定近期已发消息（不调读消息接口），包入独立块并注明不算主人要求 | `kernel-plugins/feishu/server/media-in.ts`、`quote.ts`、`db-sent.ts` |
| 飞书主动发群 | `feishu_send` 仅能发当前绑定群、仅主对话与定时可用（任务/分身/Swarm 拒）；复用 `bot.message` 策略、审批与 `secrets/` 硬拒；图片走 `readOutboundFile` 校验并限流去重，状态如实回报（不确定不自动重发） | `kernel-plugins/feishu/server/outbox.ts`、`feishu-send-meta.ts` |
| 审批卡发起人 | 仅主对话能确定由插件渠道消息触发时写入并显示（拿不准不显示）；**只用于显示，不参与任何审批判定** | `kernel-plugins/feishu/server/requester.ts`、`src/runtime/approval-requester-chain.ts`、`web/src/features/board/SafetyApprovalCard.tsx` |
| 出站外部 MCP 原生下发 | 仅 `network === 'allow'` 且未设 `PI_BOT_ACP_EXTERNAL_MCP=0` 时原生下发非 OAuth 服务（审计仅记服务名）；`ask`/`deny` 禁止原生下发，改走桥接 `platform_mcp_call`（受审批、后台三态与 `wrapLlmBlocks` 管控）；OAuth 一律不下发 | `src/runtime/acp/external-mcp-servers.ts`、`src/runtime/acp/direct-chat/mcp-servers.ts` |
| 外部智能体直连的 MCP 工具 | 名称干净的 `mcp__<server>__<tool>` 按 `shell` 策略裁决，`allow`（含 `open` 档）自动放行是有意行为，勿改回无条件审批；包装/非法/仿冒仍强制审批 | `src/runtime/acp/permission-gate.ts` |
| 浏览器工具（`browser_*`）开放范围 | 平台桥接 6 种会话都可用；写操作走平台审批，后台会话跟随 `backgroundApproval`（定时见 §3）。已连接浏览器由所有 Bot 共用、**不按 Bot 隔离**；`tools/list` 全量常驻，不做按需加载（均为有意取舍） | `src/runtime/acp-platform-bridge/formatting.ts`、`tool-dispatch/browser.ts` |
| 入站外部 MCP 插件工具（`POST /mcp`） | 仅接受 OAuth 2.1 令牌；`external-mcp-tools` 插件默认停用，启用后读工具默认开、写工具默认关、目录白名单默认空（损坏或缺字段 fail-closed）；文件工具严走 `ro`/`rw` 白名单、顺序符号链接解析与 `secrets/`、`auth.password` 硬拒；每次调用写脱敏审计 | `src/kernel/services/external-mcp-registry.ts`、`src/runtime/external-mcp/plugin-dispatch.ts`、`kernel-plugins/external-mcp-tools/server/` |
| 内核插件配置 ACP 引擎与 `cc-remote` | 读接口只返 `envKeys`/配置哈希不返 env 值，写接口校验 `pluginId` 并拦失活与 dry-run，`bindAgents` 属宿主专属；`runAgentCommand` 复用 `buildAcpChildEnv`、`shell: false`、进程组强杀、输出限长与原文脱敏（`<4` 字符短值不遮）。`cc-remote` 默认停用、固定 release + SHA-256 校验、参数数组防选项注入、自检复用同一路径并仅返登录三态不漏原始输出、保存前同步复核指纹并加互斥锁 | `src/kernel/services/acp-registry.ts`、`src/kernel/host/lifecycle-guard.ts`、`src/runtime/acp/agent-command-runner.ts`、`kernel-plugins/cc-remote/server/` |

## 2. 我们不防什么

| 形态 | 为什么挡不住 | 依据 |
| --- | --- | --- |
| 内核插件携带引擎 env 跑自检命令的残余风险 | `runAgentCommand` 防的是 env 值原样进入插件返回值/日志与 `keep` 漏带 env，不是恶意插件沙箱：内核插件本身是进程内代码，携带目标引擎 env 的子进程仍可自行访问网络/文件；原文值替换遮不住编码、拼接、切片或 <4 字符短值的变形。`cc-remote` 的并发复核与互斥只约束经本插件服务发起的保存/安装/删除/移除，外部手改 `acp.json` 若恰好绕过文件缓存戳记（同 inode/同大小/同时间戳的极粗粒度文件系统原地写）不在保证内 | `src/runtime/acp/agent-command-runner.ts`（`redactAgentEnvValues`）、`src/domain/file-cache.ts`、本节「网络出口」与「已经拿到的凭据本身」行 |
| 随意构造的 shell 命令（`base64`、变量拼接、`$(...)`） | 判断是**正则启发式 + 少量去混淆**，不是 shell 解析器：变量在运行时才展开，别名和程序自己解析的路径静态看不见；命令替换只在结果后面跟了分隔符时才命中 | `src/domain/security.ts` 在 `OUTSIDE_WORKSPACE_SHELL` 上方原话：「This is a **stop-and-ask filter, not a gate**」；`buildsPathFromSubstitution` |
| 被 prompt 注入后主动作恶的 agent | 没有任何一层判断「意图」。策略一旦是 `allow`（`open`/YOLO 档几乎全是），调用就执行；且在 `auto_allow` 或 `follow_policy` + `open`（无收紧 `security.rules` 覆盖）下 Codex 映射 `agent-full-access`、CodeBuddy 映射 `bypassPermissions`、Claude ACP（`cc-remote` / `claude-agent-acp`）保留或恢复会话初始模式（新版 `cc-remote v0.2.1-beansmile.3` / `claude-agent-acp 0.117.1` 默认为 `auto`），外部智能体引擎可能直接执行自带工具而不再逐条经 `session/request_permission` 上报（含 `secrets/` 守卫也不再逐条触发；仅平台自身工具仍受硬红线保护）。若引擎为收紧上限或 Bot 配有收紧预设/规则（非 `allow`），Codex/CodeBuddy 保持 `follow_policy`/只读启动参数，Claude 切到 `default` 让 CLI 继续逐条上报。网页、记忆、同伴消息都能影响它下一步做什么。输入侧只做隔离标记，输出侧只做脱敏 | `src/security/external-content.ts` 的 `wrapExternal`；`src/runtime/acp/output-sanitize.ts`；`src/runtime/acp/bundled-command.ts`；`src/runtime/acp/manager/session-mode.ts` |
| 同机的其它进程、本机其它登录用户 | 没有沙箱、不降权。唯一的缓解（把 shell 的 `HOME` 指到工作区）**只在 Windows 上有效、且默认关闭**，它自己就写明不是沙箱 | `src/runtime/shell-isolation.ts` 文件头：「This is a **mitigation, not a sandbox**… Real isolation needs an OS-level sandbox」；开关判据 `shellIsolationEnabled`（`win32` + `PI_BOT_SHELL_ISOLATION=1`） |
| 已经拿到的凭据本身 | `bash` 是**主动**把 Bot 的凭据注入命令环境的（这是它的功能）；脱敏只覆盖已知形态，任意变换（rot13、切片重排、只打印前 8 位）都能过 | `src/plugins/shell.ts` 的 `resolveBotSecretsForExecution`；`redactSecretsInText` 注释里列出的「故意不覆盖」：全是空白的凭据（打码会毁掉所有缩进，见 `buildRedactionNeedles`）、无已知前缀的裸随机串、PEM 私钥正文、散文式提及；命令行的凭据路径扫描同理 —— 只认明确拼写出来、能确定落在凭据目录的路径；只靠通配符可能碰到的、花括号溢出/超预算未枚举出的、或运行时构造的路径都绕得过 |
| 网络出口 | `network` 只是一个策略标签（`standard` 默认 `allow`），没有出口过滤或域名白名单；`shell: allow` 下 `curl` 直接跑。SSRF 防护只作用于平台自己发起的抓取 | `src/domain/security.ts` 的预设表；`src/security/net-guard.ts` |
| 原生下发的外部 MCP 调用 | `network === 'allow'` 下，平台把 `mcp.json` 中 `${VAR}` 解析后的真值传给第三方 ACP CLI，且原生工具调用不经过 `wrapLlmBlocks` 包裹和逐次审批；需要代理审批/包裹时请将 `network` 设为 `ask` / `deny`（或设 `PI_BOT_ACP_EXTERNAL_MCP=0`） | `src/runtime/acp/external-mcp-servers.ts`；`docs/external-mcp.md` §5 |
| 远端机器上的文件 | 非本机会话里 secrets 守卫直接返回「什么都不挡」，审批里的 secrets 硬规则也带「本地会话」前置 | `src/plugins/coding/secrets-guard.ts` 的 `envId !== 'node:local'` 分支；`evaluateCall` 里 `remote === undefined` |
| 你自己点错 | 审批卡就是人工判断；点了「允许」之后没有第二道闸 | —— |
| 飞书群成员诱导 Bot 做敏感操作 | 主人权限最高、成员要做敏感操作须先请主人在群里确认，这些**只写在系统提示词里，靠 Bot 自己把关，不是硬拦截**：打开“群成员都能 @ 机器人”后平台不按发言人限制工具或能力（只有主人与成员的 `role` 标注和提示词）。模型照样可能被说服；它能读到的文件和资料可能被发到群里，凭据也可能被诱导读出，所以打开前网页有确认。Bot 的回复、`feishu_send` 发出的内容和图片，群里每个人都看得到 | `kernel-plugins/feishu/server/prompt.ts` |
| 入站外部 MCP 开启高危工具后的调用（`bash` / `remote_bash` / 浏览器写 / 外部 MCP 代理） | 这些工具**不进入 Bot 安全预设与逐次审批卡**；一旦启用插件并开启总开关与对应写入工具，已授权的外部客户端调用时直接执行（启用插件后，只读类扩展工具默认已开启，见 §1）。开启 `bash` 等于交出当前系统用户的全部权限：`rw` 白名单只决定起始工作目录（`cwd`），不限制命令本身可访问的范围；字面凭据路径扫描挡不住 `cd`、变量拼接或脚本读取白名单外文件和凭据 | `kernel-plugins/external-mcp-tools/server/tools.ts`、`kernel-plugins/external-mcp-tools/client/i18n.ts` |

## 3. 真正的边界在哪

**跑在谁的身份下**：启动进程的那个用户，不 setuid、不降权，也没有 namespace / 容器。

**能读到什么**：这个用户能读的一切，例外只有本地会话下带文件路径的工具对 `${PI_BOT_DATA}/secrets/**` 与 `${PI_BOT_DATA}/auth.password` 的硬拒；`bash` 主动注入环境凭据，只对字面确定命中凭据目录的路径做硬拒（见 §2）。

**审批卡是谁在点**：你，在网页上。审批单落在 `bot.db`，也可以被 defer 到平台统一处理。
后台会话的三态（全局设置里的 `backgroundApproval`，默认 `auto_allow`）：

| 值 | 主对话 | 任务 / 分身 / Swarm | 定时任务 |
| --- | --- | --- | --- |
| `auto_allow`（默认） | 照常问你 | **需要审批的一律自动放行**，并写一条审计 | 恒拒（无人值守，无法等人工审批） |
| `ask` | 照常问你 | 照常弹卡等人点；没人看就停在那一步 | 恒拒 |
| `deny` | 照常问你 | 一律拒 | 恒拒 |

飞书群消息进 Bot **主对话**，按「主对话」列执行（群里回复不算审批，网页审批卡上的发起人只作显示）。入站外部 MCP（`POST /mcp`）无绑定会话，不走 Bot 预设与逐次审批卡，边界是 OAuth 2.1 授权 + 三层开关 + 风险提示 + `db.audit` 脱敏审计。

三态**只改写「ask」那一档**：策略里显式 `allow` / `deny` 的判定在任何会话里都一样。默认值见 `DEFAULT_SECURITY`（`src/domain/security.ts`）。

## 4. 给使用者的三条建议

1. **别把生产凭据放进 Bot 的 secrets。** 放进去就意味着「它的每条命令都能用」，而输出脱敏不保证认得出所有形态。临时给一次、给只读的、给能随时吊销的。
2. **后台会话按「已经在自动放行」评估，定时任务更严。** 对原本需要审批的操作，默认 `auto_allow` 下任务/分身/Swarm 会自动放行并记审计；定时任务在三个取值下都是恒拒，需要就显式 `allow`。
3. **跨机器时看清「会话绑在哪台」。** `bash` 会把凭据注入会话绑定的机器；`remote_bash` 去别的机器时不带它们，但远端账号本身的权限就是边界。

## 5. 给开发者的红线

新增一个「自动放行」档、或新增一条走文件/命令的路径之前，必须能回答这四个问题：

1. **路径判定走 `src/domain/path-normalize.ts` 了吗？** realpath 规范化 + 大小写折叠 + `path.relative` 包含，三样缺一不可；别处不许按 `process.platform` 分支路径语义（文件头写明了为什么）。
2. **失败是 fail closed 吗？** 「算不出归属」必须是 deny（`tool-paths.ts` 的 `unknown`）；「读不到会话元数据」必须是不注入凭据（`shell.ts` 的 `matchesRuntimeEnv`）。
3. **有审计吗？** 自动放行必须写一条 `db.audit`，否则事后无法回答「谁在什么时候放过了什么」。
4. **能被 `open` 档或后台会话绕开吗？** 会的话，就得写成**不可豁免的硬规则** —— 像 secrets 目录那样，放在算 capability 之前，且不受 `backgroundApproval` 影响。

判定顺序本身就是规矩（`evaluateCall`）：**硬规则 → capability → 预设/覆盖 → 后台三态 → 审计**。新入口接进这条链，不要绕开它另判一遍。
