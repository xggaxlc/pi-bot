# 信任模型：我们不是沙箱

> **结论先说：Pi-Bot 不是沙箱。** 它跑在**你自己的用户身份**下，文件、命令、网络都用你的权限。
> 它做的所有检查都是**减少事故**（误删、误发、无人值守时替你点了「允许」），**不是**「挡住有恶意的代码」。
> 要真正的隔离，得靠操作系统层（容器 / 独立用户 / 虚拟机），平台里没有这一层。

## 1. 我们在保护什么

| 保护 | 做什么 | 在哪 |
| --- | --- | --- |
| 防误操作 | 默认档 `standard` 下：写工作区外 **deny**、读工作区外 **ask**、危险 shell 命令 **ask** | `src/domain/security.ts` 的 `SECURITY_PRESETS` 与 `analyzeShellRisk` |
| 防凭据被读出 | 隔离凭据目录 `${PI_BOT_DATA}/secrets`（0700）与 `auth.password` 是**硬规则**：在算 capability 之前直接拒，`open` 档和后台会话也不豁免。文件工具看 `path` 参数；shell 看命令行里扫出来的路径候选，**只有确定命中才拦**：明确写出的路径经变量/引号/花括号/反斜杠/`..`/软链规范化后落在凭据目录内（含锚定在凭据目录内的通配符，如 `<data>/secrets/*`）；只靠通配符可能碰到的（`/**`、`~/**`、`<data>/*`、`<data>/secr*` 等）、花括号展开溢出、扫描预算截断等**无法确认的形态一律放行**并只记日志（归属判定与文件工具同一套） | `src/runtime/approval-helpers.ts` 的 `protectedSecretsRefusal`（`evaluateCall` 开头调用）；`src/domain/shell-secrets-scan.ts`；`src/plugins/coding/secrets-guard.ts` |
| 防无人值守时被自动点「允许」 | 后台会话（任务 / 分身 / Swarm / 定时）按 `backgroundApproval` 三态改写「需要审批」那一档 | `src/runtime/approval-helpers.ts` 的 `applyBackgroundApprovalPolicy` |
| 防外部智能体乱动文件 | ACP 发起的权限请求先算路径归属（realpath 规范化），**算不清就拒**；可选的 `workspace_edits` 自动放行档有硬限制：仅限原生 `edit`/`delete`/`move`（映射后 `evalTool === 'write'` 且无 `forceAsk`）、禁止平台工具/MCP 包装/解包 deferred 工具及任何 shell 信号、全部目标 realpath 后须落在 `cwd` 内、且 `cwd` 不得为根目录/家目录/数据目录及其祖先（`isBroadWorkspaceRoot`），且排除受保护 Git 路径（`.git/hooks/**`、`.git/config`/`config.*`、`.git/info/**`、`.gitmodules` 及 `.git` 文件本身），策略 `deny` 仍优先并写审计；命中受保护 Git 路径强制走审批/无人值守拒绝，其余一律退回 `follow_policy` | `src/runtime/acp/permission-gate.ts`（`unknown` → deny）；`src/runtime/acp/tool-paths.ts` |
| 外部智能体管理 Bot / 分组 | ACP 会话经平台桥接使用 `platform` 工具：读动作直接可用；`bots.create/update/clone`、`groups.create/update` 走同一条 `platform.write` 策略、审批与后台三态（ACP 智能体自身的 `permissionMode: auto_allow` 不能跳过）；`bots.delete` / `groups.delete` 是**硬拒绝**，`open` 档和已批准的审批都不豁免；Swarm 成员与协调者会话整个工具不可用。调用者身份只取自会话绑定的 Bot，`security` 不是可写字段 | `src/runtime/acp-platform-bridge/tool-dispatch/platform-admin.ts`；白名单在 `tool-definitions/platform-admin.ts` |
| 事后能查 | 每次自动放行 / 拒绝都落一条审计 | `db.audit`（`evaluateCall` 各分支） |
| 飞书群里谁能使唤 Bot | 只有**已绑定的那一个群**里、@ 了本机器人、发送者是真人的消息才进来（按飞书 `open_id` 判定，昵称不算）。默认只认主人；主人在网页打开“群成员都能 @ 机器人”后才放行群里所有真人（机器人永远不算），换群或换主人后开关自动回到关闭。非主人的消息在收到时和提交给 Bot 之前各判一次，提交前还要确认群仍是内部群（确认是内部群或外部群的结果缓存 10 分钟；读不到会在同一次检查里短暂重试，最多 3 次、总时长不超过 10 秒，仍失败则不执行并在群里回一句固定提示、不调用模型，失败结果最多缓存 30 秒；还没连上飞书时消息保持 `received` 等重试，排队超时照旧生效；变成外部群则不执行也不回复，只在设置页写明原因，主人不受影响）。关掉开关后其他成员排队的消息撤回并标 `dropped`，已在跑的那一轮允许跑完；保存开关走 `PUT /api/p/feishu/bots/:id/access`，只收 `{ mode }`。绑定只能由扫码返回的预期主人在群里 @ 一次完成，或由已登录网页的人从候选里确认；外部群、读不到群信息一律不绑；别的群一律忽略且不影响绑定。换群、换主人、被移出群或解绑后，旧绑定下排队的消息不再执行，已在执行的那一轮不再往群里发；换了主人会先开新话题，开好之前不执行新主人的消息 | `kernel-plugins/feishu/server/binding.ts` 的 `judgeFeishuMessage` / `feishuChatRefusal`；`kernel-plugins/feishu/server/access.ts` 的 `isAllowed` / `checkBeforeSubmit`；`kernel-plugins/feishu/server/routes.ts` |
| 飞书群消息的身份标注 | 每条群消息包成 `<event kind="feishu_message" sender="昵称" role="…">`，`role` 只有「主人」「成员」两种，只由 `open_id` 得出；正文里所有标签开头都被打断，伪造不了 `<event>`、`<platform-update>` 等边界；昵称去掉引号、尖括号、控制字符并截短 | `kernel-plugins/feishu/server/prompt.ts` |
| 飞书群里的图片与引用 | 事件里只存 `image_key`，提交前才下载（`im.messageResource.get`，每条最多 8 张、每张最多 20 MB，边下边计数、超限即断，失败最多 3 次且合计 30 秒）；按内容识别类型后经 `ctx.uploads` 存入该 Bot 的上传目录，结果落 `feishu.db` 的 `saved_images`，重启/重试不重复下载；取不到的只告诉 Bot“有 N 张没有取到”，缺权限时在设置页提示所需 scope。引用只看平台自己记下的、当前绑定（Bot + 群 + 绑定编号）30 天内发过的消息（`feishu_sent`，不调用飞书读消息接口）；找到的放进单独引用块、最多 1000 字并同样打断标签、注明不算主人的要求，找不到的只说读不到内容 | `kernel-plugins/feishu/server/media-in.ts`、`lark-download.ts`、`images.ts`、`quote.ts`、`db-sent.ts` |
| 飞书主动发群 | `feishu_send` 没有群参数，只能发到当前绑定的群；仅主对话和定时任务可用，任务/分身/Swarm 一律拒绝；经插件声明的 `toolMeta`（`capability: 'bot.message'`、`pathArgs: ['image']`、`describeApproval`）复用与 `send_file` 相同的策略、审批和 `secrets/` 硬拒绝规则；图片走 `ctx.uploads.readOutboundFile` 同一套路径校验（越界、软链、密钥、类型、10 MB/尺寸上限，支持远程机器）、同一次调用按 `requestId`（会话 + 工具任务）去重、每个 Bot 每 10 分钟最多 20 次；结果如实回报“已发送 / 没发 / 不确定”，不确定时提示不要自动重发；正文 `<at` 中和并复用长文本分段 | `kernel-plugins/feishu/server/outbox.ts`、`lark-upload.ts`、`db-outbox.ts`、`feishu-send-meta.ts` |
| 审批卡上的发起人 | 只在主对话里、且能确定当前这一轮由哪条插件渠道消息触发时显示（插件经 `ctx.approvals.registerRequesterResolver` 注册解析器，原生按当前 run 的输入和工具调用核对，ACP 按当前轮的记录回溯，拿不准一律不显示）；创建审批时写入 `approvals.requested_by`（含 `sourceLabel`），昵称经清洗，之后改昵称或重启不影响旧卡；**只用于显示，不参与任何审批判定**；网页消息触发和任务/分身不显示 | `kernel-plugins/feishu/server/requester.ts`、`src/runtime/approval-requester-chain.ts`、`web/src/features/board/SafetyApprovalCard.tsx` |
| 出站外部 MCP 原生下发边界 | 仅当 `effectiveRules(policy, bot.security).rules.network === 'allow'`（`standard` / `open` 默认）且未设 `PI_BOT_ACP_EXTERNAL_MCP=0` 时，才向外部 ACP 智能体原生下发非 OAuth 外部 MCP，并在会话绑定指纹时落一条仅含服务名的审计（不含凭据/URL secret）；`network` 为 `ask` / `deny`（如 `strict` 或 Bot 覆写）时禁止原生下发，仅保留平台桥接走 `platform_mcp_call` 代理（受 `network` 审批、`backgroundApproval`、审计与 `wrapLlmBlocks` 管控）。OAuth 服务一律不下发 | `src/runtime/acp/external-mcp-servers.ts`、`src/runtime/acp/direct-chat/mcp-servers.ts` |
| 外部智能体直连的 MCP 工具（`mcp__<server>__<tool>`） | 名称干净（无包装、无 shell 信号、无仿冒平台服务名）的直连调用发起权限请求时，按 `shell` 策略裁决：`allow`（含 `open` 档）自动放行、不弹审批，与原生命令一致；这是有意行为，不要改回无条件审批。服务名缺失或非法的包装调用仍强制审批 | `src/runtime/acp/permission-gate.ts` 的 `isCleanDirectExternalMcp` 分支 |
| 浏览器工具（`browser_*`）的开放范围 | 平台桥接的 6 种会话（主对话、任务、分身、定时、Swarm 成员、Swarm 协调者）都可用；写操作走平台审批，后台会话跟随 `backgroundApproval`（定时任务见 §3）。已连接的浏览器由所有 Bot 共用，**不按 Bot 隔离**；工具在 `tools/list` 里全量常驻，不做按需加载。以上均为有意取舍 | `src/runtime/acp-platform-bridge/formatting.ts` 的 `COMMON_TOOL_NAMES`；`src/runtime/acp-platform-bridge/tool-dispatch/browser.ts` |
| 入站外部 MCP 插件工具（`POST /mcp`） | 仅接受 OAuth 2.1 授权签发的令牌；内置插件 `external-mcp-tools` 本身默认停用（`defaultEnabled: false`）；启用后若无保存记录，总开关与目录中 12 个 `risk: 'read'` 只读工具默认开启（已授权客户端默认可读取浏览器当前页面、技能、Bot 记忆与历史对话；目录白名单默认为空，本地文件工具在添加目录前仍一律拒绝），7 个 `risk: 'write'` 写入类工具默认关闭需逐个开启。已保存设置保持原样不迁移；记录存在但损坏或缺少 `masterEnabled` / `enabledTools` 字段时按关闭处理。文件工具严格走 `ro`/`rw` 白名单、内核顺序符号链接解析、校验后绝对路径 `auth.targetPath` 传入（防 `~`/`@` 二次展开）并无条件硬拒绝 `${PI_BOT_DATA}/secrets/**` 与 `auth.password`；每次调用写入脱敏 `db.audit`，区分策略 `deny` 与已执行 `allow`（`outcome=ok\|error`） | `src/kernel/external-mcp-registry.ts`、`src/runtime/external-mcp-plugin-dispatch.ts`、`kernel-plugins/external-mcp-tools/server/path-guard.ts`、`kernel-plugins/external-mcp-tools/server/tools.ts` |
| 内核插件配置 ACP 引擎与 `cc-remote` 安装 | `ctx.acp.getAgent(id)` 只返回 `envKeys` 不返回环境变量值；`getAgentRevision` 只返回含 env 值的配置哈希；`upsertAgent`/`removeAgent` 复用现有 `acp.json` 校验与 Bot 绑定拒绝，`bindAgents` 列入宿主专属，写方法校验自身 `pluginId` 并拦截失效实例迟到写入；dry-run 桩不写入 `acp.json`。`runAgentCommand` 在宿主侧合并 env 并执行（复用 `buildAcpChildEnv` 过滤平台私有 `PI_BOT_*`/`PI_ACP_CONFIG_PATH` 等键，不另造过滤规则），cwd 取 `resolveWorkingDir(config.cwd)`，`shell: false`、进程组超时强杀、输出各限长 64K 字符；env 值不交给插件或前端，返回前把已保存 env 与 `env.set` 的值按原文遮掉（<4 字符短值不遮）；校验自身 `pluginId`、拦截失活实例（rejected Promise），dry-run 桩拒绝执行且不启动子进程。`cc-remote` 默认停用（`defaultEnabled: false`），只从写死的 release 版本与 SHA-256 流式下载、原子换入（失败/取消清理临时文件，关闭写流后复查取消信号、不可取消时如实报 `cancelled:false`），子进程用参数数组且拒绝 `-` 开头或含空白/换行的主机值；单独自检与保存前自检同一路径且 `keep` 携带已保存 env（含 `CC_REMOTE_SSH`），自检输出脱敏；`doctor` 通过后再用同一程序、主机与 env 覆盖跑只读 `--cli auth status`（10s 超时），仅解析布尔值 `loggedIn` 并只返回 `logged_in`/`logged_out`/`unknown` 三态，丢弃原始输出不回传前端、不写日志、不进错误信息；保存前在全部异步检查结束后无 `await` 同步复核配置指纹（含 env 值变化）不一致返回 409 不写文件，单保存锁与保存期间禁安装/重装/删程序/移除引擎（409） | `src/kernel/acp-registry.ts`、`src/kernel/lifecycle-guard.ts`、`src/runtime/acp/agent-command-runner.ts`、`kernel-plugins/cc-remote/server/` |

## 2. 我们不防什么

| 形态 | 为什么挡不住 | 依据 |
| --- | --- | --- |
| 内核插件携带引擎 env 跑自检命令的残余风险 | `runAgentCommand` 防的是 env 值原样进入插件返回值/日志与 `keep` 漏带 env，不是恶意插件沙箱：内核插件本身是进程内代码，携带目标引擎 env 的子进程仍可自行访问网络/文件；原文值替换遮不住编码、拼接、切片或 <4 字符短值的变形。`cc-remote` 的并发复核与互斥只约束经本插件服务发起的保存/安装/删除/移除，外部手改 `acp.json` 若恰好绕过文件缓存戳记（同 inode/同大小/同时间戳的极粗粒度文件系统原地写）不在保证内 | `src/runtime/acp/agent-command-runner.ts`（`redactAgentEnvValues`）、`src/domain/file-cache.ts`、本节「网络出口」与「已经拿到的凭据本身」行 |
| 随意构造的 shell 命令（`base64`、变量拼接、`$(...)`） | 判断是**正则启发式 + 少量去混淆**，不是 shell 解析器：变量在运行时才展开，别名和程序自己解析的路径静态看不见；命令替换只在结果后面跟了分隔符时才命中 | `src/domain/security.ts` 在 `OUTSIDE_WORKSPACE_SHELL` 上方原话：「This is a **stop-and-ask filter, not a gate**」；`buildsPathFromSubstitution` |
| 被 prompt 注入后主动作恶的 agent | 没有任何一层判断「意图」。策略一旦是 `allow`（`open` 档几乎全是），调用就执行；网页、记忆、同伴消息都能影响它下一步做什么。输入侧只做隔离标记，输出侧只做脱敏 | `src/security/external-content.ts` 的 `wrapExternal`；`src/runtime/acp/output-sanitize.ts` |
| 同机的其它进程、本机其它登录用户 | 没有沙箱、不降权。唯一的缓解（把 shell 的 `HOME` 指到工作区）**只在 Windows 上有效、且默认关闭**，它自己就写明不是沙箱 | `src/runtime/shell-isolation.ts` 文件头：「This is a **mitigation, not a sandbox**… Real isolation needs an OS-level sandbox」；开关判据 `shellIsolationEnabled`（`win32` + `PI_BOT_SHELL_ISOLATION=1`） |
| 已经拿到的凭据本身 | `bash` 是**主动**把 Bot 的凭据注入命令环境的（这是它的功能）；脱敏只覆盖已知形态，任意变换（rot13、切片重排、只打印前 8 位）都能过 | `src/plugins/shell.ts` 的 `resolveBotSecretsForExecution`；`redactSecretsInText` 注释里列出的「故意不覆盖」：无已知前缀的裸随机串、PEM 私钥正文、散文式提及；命令行的凭据路径扫描同理 —— 只认明确拼写出来、能确定落在凭据目录的路径；只靠通配符可能碰到的、花括号溢出/超预算未枚举出的、或运行时构造的路径都绕得过 |
| 网络出口 | `network` 只是一个策略标签（`standard` 默认 `allow`），没有出口过滤或域名白名单；`shell: allow` 下 `curl` 直接跑。SSRF 防护只作用于平台自己发起的抓取 | `src/domain/security.ts` 的预设表；`src/security/net-guard.ts` |
| 原生下发的外部 MCP 调用 | `network === 'allow'` 下，平台把 `mcp.json` 中 `${VAR}` 解析后的真值传给第三方 ACP CLI，且原生工具调用不经过 `wrapLlmBlocks` 包裹和逐次审批；需要代理审批/包裹时请将 `network` 设为 `ask` / `deny`（或设 `PI_BOT_ACP_EXTERNAL_MCP=0`） | `src/runtime/acp/external-mcp-servers.ts`；`docs/external-mcp.md` §5 |
| 远端机器上的文件 | 非本机会话里 secrets 守卫直接返回「什么都不挡」，审批里的 secrets 硬规则也带「本地会话」前置 | `src/plugins/coding/secrets-guard.ts` 的 `envId !== 'node:local'` 分支；`evaluateCall` 里 `remote === undefined` |
| 你自己点错 | 审批卡就是人工判断；点了「允许」之后没有第二道闸 | —— |
| 飞书群成员诱导 Bot 做敏感操作 | 主人权限最高、成员要做敏感操作须先请主人在群里确认，这些**只写在系统提示词里，靠 Bot 自己把关，不是硬拦截**：打开“群成员都能 @ 机器人”后平台不按发言人限制工具或能力（只有主人与成员的 `role` 标注和提示词）。模型照样可能被说服；它能读到的文件和资料可能被发到群里，凭据也可能被诱导读出，所以打开前网页有确认。Bot 的回复、`feishu_send` 发出的内容和图片，群里每个人都看得到 | `kernel-plugins/feishu/server/prompt.ts` |
| 入站外部 MCP 开启高危工具后的调用（`bash` / `remote_bash` / 浏览器写 / 外部 MCP 代理） | 这些工具**不进入 Bot 安全预设与逐次审批卡**；一旦启用插件并开启总开关与对应写入工具，已授权的外部客户端调用时直接执行（启用插件后，只读类扩展工具默认已开启，见 §1）。开启 `bash` 等于交出当前系统用户的全部权限：`rw` 白名单只决定起始工作目录（`cwd`），不限制命令本身可访问的范围；字面凭据路径扫描挡不住 `cd`、变量拼接或脚本读取白名单外文件和凭据 | `kernel-plugins/external-mcp-tools/server/tools.ts`、`kernel-plugins/external-mcp-tools/client/i18n.ts` |

## 3. 真正的边界在哪

**跑在谁的身份下**：启动进程的那个用户，不 setuid、不降权，也没有 namespace / 容器。

**能读到什么**：这个用户能读的一切，只有两个例外 ——（a）`${PI_BOT_DATA}/secrets/**`，（b）`${PI_BOT_DATA}/auth.password`。
而且这两条例外只对**本地会话**、且只对带文件路径的工具生效（`read`/`list_dir`/`grep`/`glob`/`write`/`edit`/`send_file`/`acp_run`
的 cwd）。
`bash` 拿的是**注入进环境的**凭据（那是它的功能），所以「bash 能不能读到凭据」不靠上面这条路径规则；
不过命令里**字面写出**且能确定落在凭据目录的路径会被扫出来硬拒（`domain/shell-secrets-scan.ts`：只靠通配符可能碰到的、花括号展开溢出、扫描预算截断等拿不准的形态放行并只记日志；变量拼接、`$(...)`、程序自己读文件都能绕过，见 §2）。默认还不许写工作区外（`standard` 档 `fs.write.outside: deny`）。

**审批卡是谁在点**：你，在网页上。审批单落在 `bot.db`，也可以被 defer 到平台统一处理。
后台会话的三态（全局设置里的 `backgroundApproval`，默认 `auto_allow`）：

| 值 | 主对话 | 任务 / 分身 / Swarm | 定时任务 |
| --- | --- | --- | --- |
| `auto_allow`（默认） | 照常问你 | **需要审批的一律自动放行**，并写一条审计 | 恒拒（无人值守，无法等人工审批） |
| `ask` | 照常问你 | 照常弹卡等人点；没人看就停在那一步 | 恒拒 |
| `deny` | 照常问你 | 一律拒 | 恒拒 |

飞书群消息进的是 Bot 的**主对话**，所以按「主对话」那一列：需要审批时照常在网页上问你，群里只收到一句「这条要等主人在网页上审批后才能继续」，在群里回复不算审批。平台原有的策略、审批和三态对飞书消息**一律不变**，没有为飞书另开审批通道。通过飞书消息触发的审批，卡片上会写明发起人（主人 / 某位群成员），**这只用于显示**，不影响是否需要审批。

入站外部 MCP（`POST /mcp`）没有绑定的 Bot 或用户对话会话，因此扩展工具**不走** Bot 安全预设与逐次审批卡。真正的边界是 **OAuth 2.1 授权同意 + 三层开关（插件默认停用；启用后总开关与只读工具默认开启，写入类工具默认关闭）+ 设置页显式风险提示 + `db.audit` 脱敏审计**；其中文件工具严格受白名单与 `secrets/` 硬拒绝约束，而 `bash` 开启后即代表当前系统用户的全部权限。

三态**只改写「ask」那一档**：策略里显式 `allow` / `deny` 的判定在任何会话里都一样。默认值见 `DEFAULT_SECURITY`（`src/domain/security.ts`）。

## 4. 给使用者的三条建议

1. **别把生产凭据放进 Bot 的 secrets。** 放进去就意味着「它的每条命令都能用」，而输出脱敏不保证认得出所有形态。
   临时给一次、给只读的、给能随时吊销的。
2. **后台会话按「已经在自动放行」评估，定时任务更严。** 这里只说**原本需要审批**的那一档操作（`standard` 档下读工作区外、危险 shell 命令等；策略里显式 `allow` / `deny` 的在任何会话都一样）：
   - 默认 `auto_allow` 下，分身（含任务、Swarm 成员）要读工作区外的文件不会停下来问你，只会留下一条审计；
     不能接受就把后台策略改成 `ask` / `deny`。
   - 定时任务无人值守：同一档操作**一律拒绝**（`auto_allow` / `ask` / `deny` 三个取值下都是恒拒，见上表），
     要让定时任务能做某件事，得在策略里显式 `allow`。
3. **跨机器时看清「会话绑在哪台」。** `bash` 会把凭据注入到**会话绑定的那台机器**的进程环境（本机或它选中的远程机）；
   `remote_bash` 去**别的**机器时不会带上它们。但远端那台机器上这个账号能做什么，就是它的边界 —— 它不继承本机的任何限制。

## 5. 给开发者的红线

新增一个「自动放行」档、或新增一条走文件/命令的路径之前，必须能回答这四个问题：

1. **路径判定走 `src/domain/path-normalize.ts` 了吗？** realpath 规范化 + 大小写折叠 + `path.relative` 包含，
   三样缺一不可；别处不许按 `process.platform` 分支路径语义（文件头写明了为什么）。
2. **失败是 fail closed 吗？** 「算不出归属」必须是 deny（`tool-paths.ts` 的 `unknown`）；
   「读不到会话元数据」必须是不注入凭据（`shell.ts` 的 `matchesRuntimeEnv`）。
3. **有审计吗？** 自动放行必须写一条 `db.audit`，否则事后无法回答「谁在什么时候放过了什么」。
4. **能被 `open` 档或后台会话绕开吗？** 会的话，就得写成**不可豁免的硬规则** —— 像 secrets 目录那样，
   放在算 capability 之前，且不受 `backgroundApproval` 影响。

判定顺序本身就是规矩（`evaluateCall`）：**硬规则 → capability → 预设/覆盖 → 后台三态 → 审计**。
新入口接进这条链，不要绕开它另判一遍。
