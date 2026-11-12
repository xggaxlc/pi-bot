# Phase 3 实施规格 · P-c/T-j、P-d、K-f/K-g、P-e、R-d/R-e/R-f、S-e/S-f/S-g、D-f

> 基线 `origin/master` @ `b0d3d0e`。行号都是这份。只写规格，不改代码，不新编号。
> 设计原文：[00 Phase 3](00-overview.md)、[08](08-prompts.md)、[04](04-skills.md)、[05](05-remote-env.md)、[03](03-scheduler.md)、[06](06-docs-governance.md)。
> 不重做：[04-spec-skills](04-spec-skills.md)（K-b～K-d）、[03 Phase 2 剩余](03-spec-phase2-rest.md)（S-c/S-d）。D134 在 `docs/archive/decisions-history.md`。

## 0. 结论

| 项 | 推荐 | 同 PR |
|---|---|---|
| P-c / T-j | 摘要改走已有工具，不首轮注入 | 单独。冻结同伴/机器/MCP 文本。不含 P-d |
| P-d | 12 个低频工具 `deferred` + 常驻 `tool_search` | 单独，紧跟 P-c |
| K-f + K-g + T-l | 索引冻结；超过 30 个只列名字 | 三项同一 PR。不夹 K-b～K-d |
| P-e | 只动投影和审计；正文与日志不动 | 单独。可在 S-d 之前 |
| R-d + R-f | 会话 env 默认 local；远程 `send_file` 一起做 | 同一 PR。R-e 不进 |
| R-e | 删 4 个 remote 文件工具 | 单独，R-d 发布一个版本之后 |
| S-e → S-f → S-g | 都在 S-d 之后 | 互不同 PR。S-g 还要在 P-d 之后 |
| D-f | 整目录搬进 archive，同目录链接不改 | 单独，Phase 3 代码合并之后 |

回滚默认是 revert 该 PR。有表、有文件、有 yaml 残留的写在该项。

## 1. P-c / T-j 提示词稳定化

每次开跑，`ensureAgentChange`（`src/runtime/threads.ts:329`）重算 `instructionsFor`（`:193`）。
DM 的 `recentWorkDigest`（`src/db.ts:675`，`:232` 拼入，接线在 `src/runtime/platform.ts:591`）随工单状态变。
同伴名单（`threads.ts:207`）、机器段（`:250`）、MCP 段（紧随其后）同一条路径。
cwd 与真实 cwd 已一致（T-b），本项不改。

**推荐按需工具，否决首轮注入。** 把 5 条摘要塞进第一条消息，只是把易变文本从 system 挪到对话；压缩后还得再塞，上下文变长，稳定没换到。D134 的两条够用：回执已在对话里；要查就 `list_tasks` / `get_task`（P-d 保持常驻）。

冻结文本仍写在 pi.agent 的 `instructions` 里，不另造 `app.prompt.snapshot`。多一次渲染就多一次把易变内容拼回去的机会。`ensureAgentChange` 继续做字符串比较：比较结果稳定，是因为函数不再读那些来源，不是因为少调用了比较。

1. 删掉对 `recentWorkDigest` 的调用，构造参数一并删。DM 加一句写死的话：「问近期工作先 `list_tasks`，要细节再 `get_task`。」不超过 40 个汉字，不带条数、不带标题。
2. `ensureAgentChange` 这条热路径禁止再调 `listBots`、`loadEnvironments`、`listMcpServersStatus`、`recentWorkDigest`。
同伴、机器、MCP 只在冻结点读取：建会话、reset、压缩后、设置里改了 Bot。
中途新建 Bot、改工单、改 `environments.yaml`、MCP 断开，不得重算。
改 workspace 仍更新 cwd 行。
3. 实时机器列表用 `env_list`（无参数，返回 id/name/cwd/enabled）。放在 `src/plugins/remote-tools.ts`，没有启用机器时返回「没有远程机器」，不返回空。本 PR 常驻，P-d 再延迟。MCP 提示词块本 PR 不删：删了到 P-d 之间模型两头都找不到。冻结块允许过时。
4. 同一 PR 改 `docs/bot-collaboration-v2.md:146` 与 `:258`，两处「近期工单微摘要」改成「问近期工作用 `list_tasks`」。D131 其余不动。发版说明写上 D134 的行为差异：模型不再自动看见最近五条。

**不许用更长上下文换稳定。** `prompts/budget.json` 五个上限都不许上调。禁止把摘要、同伴全表、机器清单贴进别的 system 段或用户消息头。

测算（本篇不跑数）：现快照 `assistant-dm` 的 instructions 是 1784 字符，且没有「近期工单」——夹具没工单，空摘要不进提示词，空库 diff 看不出收益。
单测直接调 `instructionsFor`：5 张已终态工单、每条 result 100 字。
改前长度减改后长度才是收益；改后比「无摘要」只许多那句。稳定：同一会话两次 `ensureAgentChange`，中间插入 Bot、完成工单、断开 MCP，instructions 字符串相等；改 workspace 后只有 cwd 行变。
热路径上那四个函数的调用次数为 0（spy）。`npm run prompt:snapshot` 的 tools 段本 PR 只多 `env_list`。

验证：`test/prompt-stability.test.ts`；行为评测加「问最近在干什么会调 `list_tasks`」。回滚：revert。无表、无 yaml。

## 2. P-d 延迟工具

`assistant-dm` 快照：34 个工具，紧凑 JSON **17677** 字符（34 个对象 17642 + 33 个逗号 + 2 个括号）。
不自造加载器。pi-durable 的 `deferred: true` 不进当轮请求；`@earendil-works/pi-durable/tool-search` 的 `tool_search` 对延迟集合做 BM25（描述、参数名、参数描述，中文可搜），命中后 `control.addTools` 写入该分支的 `modelTools.add`，下一轮可见，压缩后仍在。

**不按「这一轮像什么」换名单。** 每轮换工具集会改写 tools 前缀，把 P-c 抵消掉。两档，所有会话种类共用。不看用户这句话像不像「在用网页」。

常驻：名字已经出现在 instructions / 内核里的，加上 `tool_search` 自己。
即 `bash` `read` `write` `edit` `list_dir`、四个 memory、`session_read`、`skill_list` `skill_read`、`assign_task` `spawn_subagent` `send_message` `send_file` `report_to_user` `stop_all_work` `list_tasks` `get_task` `list_bots`、两个 todo。
`send_file` 有 1183 字符，是最大的一块，仍然常驻——提示词点过名。

延迟 12 个（对象长度，同一份紧凑 JSON）：`remote_bash` 532、`remote_read` 546、`remote_write` 520、`remote_edit` 688、`remote_list_dir` 509、`schedule_task` 1009、`platform` 766、`web_search` 308、`web_fetch` 304、`message_task` 530、`cancel_task` 395、`cancel_subagent` 385。
合计 **6492**，再加它们在数组里的逗号。只给这些 `defineTool` 加 `deferred: true`，参数 schema 一字不改。

找得到的办法：

1. `src/plugins/index.ts` 的 `PLUGIN_META` 增加 `{ id: 'tool-search', alwaysOn: true }`，在 `buildExtensions` 里装 `createToolSearchExtension()`。
不进 `bot.yaml` 的插件开关：关掉就等于把延迟工具藏死。它没有 prompt section，不改变现有段顺序。
2. 描述用上游固定英文，已量过 **338** 字符，不随工具增减改写。L0 加一句：「工具列表里没有的能力，先 `tool_search`（名字或用途）；查到的从下一轮可用。没有结果就告诉用户做不到，不要编调用。」不附延迟工具目录。
3. 门禁 `test/prompt-resident-tools.test.ts`：从快照的 tools 数组和 `instructionsFor` 的文本里抽出工具名，凡是文本里点了名的，必须出现在当轮 tools 里。对不上就失败。
4. 直接调用未提供的工具，上游记 `unoffered`。不要因此自动 `addTools`：一次幻觉就会把工具永久挂上。
5. MCP 工具一律 deferred（插件已是 alwaysOn，`src/plugins/index.ts` 里 id `mcp`）。P-c 留下的 MCP 冻结块在**本 PR** 删除。删除和 deferred 必须同一 PR。

净省 = 6492 + 拿掉的逗号 − `tool_search` 整对象。整对象等注册后用同一快照脚本量，本篇不写死；描述只有 338。
即便整对象到一千字符这一档，净省仍是数千，大约 tools 段的三分之一。**省在 tools 段，不搬进 system。** `budget.json` 只许下调或不动。测算方法就用现成快照：把格式化 JSON 再压成紧凑 JSON，与头上的 17677 对拍，然后减去延迟对象。
R-e 再删 4 个 remote 文件工具（对象合计 2263）另计。S-g 之后只有 `routine_list` 常驻，其余 `routine_*` 生下来就是 deferred。

验证：快照里这 12 个不在请求体；单测 `tool_search` 能把其中一个载入下一次 `agent().tools`。
点名一个延迟工具则门禁失败。评测：「查个网页」先搜索再 `web_fetch`；「全部停掉」直接 `stop_all_work`。
回滚：revert。会话里已写下的 `modelTools.add` 在旧代码上调用会失败，可见，不清库。
无 yaml。

## 3. K-f / K-g（含 T-l）

[04-spec-skills](04-spec-skills.md) 做 helper、frontmatter、`skill_save`。
本项不动 `rootSignature`、`SkillIndexCache`（K-a，`src/domain/skills-cache.ts`）、`skill_read` 的文件参数、`hidden`。
技能段仍是 `src/plugins/skills.ts:78`，描述截断仍是 120（`:8`）。

**K-f。** 新文档 `app.skills.snapshot`：`version: 1`，`scope: 'conversation'`，`history: 'latest'`，`fork: 'current'`，初值空字符串。
与 `app.memory.snapshot`（`src/runtime/docs.ts:56`）同一冻结点，存的是**已经渲染好的索引文本**，不是技能列表对象。
section 只读这份文档。写入和记忆快照同一次 commit：`ThreadService.applyThread`（`src/runtime/threads.ts:270`），以及 `src/plugins/memory.ts:243` 那个压缩 hook 的旁边。
磁盘上中途新加的技能不进当前提示词；`skill_list` / `skill_read` 仍实时，所以模型要最新名单可以自己查。
目录不可读时沿用上一份文本并 warn，不要把 section 写成空——空会改前缀，也会让模型以为没有技能。
K-d 那句「索引下次重置才更新」就是这份合同。K-d 没合并也不挡；本 PR 不加 `skill_save`。

**K-g。** 非 hidden **超过 30** 时，冻结文本只有名字。不超过 30 仍是名字加 120 字描述。30 来自 04 §3.2，不进 `settings.yaml`。不要把「只列名字」做成每轮现算：那仍是每轮扫盘进提示词，K-f 就白做了。名字清单也进同一份快照。

`skill_list` 今天没有参数（`src/plugins/skills.ts` 里是空对象）。
K-g 给它加可选 `query`：不传时返回与现在一致，包括 hidden（索引不放 hidden，工具仍能读，这条不变）。
传了就按名字和描述做子串匹配，大小写不敏感，不做向量。这不是 K-b 的 helper 清单，也不改 `skill_read` 的返回正文。

K-a 的 mtime 缓存只服务「重画快照那一次」。冻结期间 section 不调 `listSkills`。重画时走缓存，不绕过它再读一遍 YAML。

**T-l。** 上限不在本篇写死。/tmp 造 31 个技能、描述各 120 字，打印全描述与只列名字两个长度；PR 把后者 × 1.1 向上取整写进预算，超了失败。生产技能个数【待测】：数 `bots/<id>/skills` 与共享根的一层目录。

验证：`test/skills-snapshot.test.ts`（中途写 `SKILL.md`，section 不变；reset 后出现；31 个不含描述；目录不可读时 section 与上一份相同）。回滚：revert。多出来的文档旧代码不读。无 yaml。跟在 P-c 后面单独 PR，不和 P-c 混 diff。不依赖 P-d。

## 4. P-e 保留策略

启动时 `applyRetention`（定义 `src/runtime/platform.ts:2957`，调用 `:646`）只剪四样：chunks 每会话 2000（`src/memory/db.ts:10`）、audit 2000、已答审批 500、每计划定时运行 50（`src/db.ts:15-17`）。
uploads 走 `UploadsGc`：默认 30 天、2048 MB（`src/domain/settings.ts:84`），2 分钟后第一次，之后每 24 小时（`src/uploads-gc.ts:274-275`），现在直接 unlink。
日志是 stdout/stderr（`src/log.ts`），没有日志文件。`runtime.db` 的 entry 不剪，注释写明 harness 没有 GC 合同。

**不删会话正文，不新增日志清理。** 删 entry 会拆压缩锚点；日志不在库里，交给进程管理器。

| 类 | 留什么 | 怎么删才可挽回 |
|---|---|---|
| runtime entry、日志 | 全留 / 不接管 | — |
| `tasks`、`subagent_runs` | 非终态全留。终态要同时超过 90 天、且该 Bot 终态多于 500 才动 | 先入同库 `*_trash`。满 7 天再物理删。设置页显示条数，可恢复 |
| `scheduled_task_runs` | 仍每计划 50。跳过未终态，以及 harness 仍是 running / waiting / sleeping 的行 | 只删 SQL，不删 worker 会话 |
| 会话索引 | 仍被上面三张表引用的不归档 | 只把无引用且归档超过 90 天的 task 线程标 `archived`。不删 runtime 文档。不走 `hideLegacyTaskThreads` |
| `memory_events` | 只剪 `op='search'`（M-h，正文为空）。写操作不剪。search 超过 5000 删最旧 | 删前打一条 id 范围日志。不做整库备份 |
| uploads | 天数和配额的老设置不变 | 先移到 `<data>/trash/uploads/<日期>/`，7 天后 unlink。把天数调小之前要确认 |

`tasks_trash` / `subagent_runs_trash` 的列：原主键、整行 JSON、`trashed_at`。
恢复是插回原表并删掉 trash 行；主键冲突则拒绝恢复并留下 trash 行。物理删除只删 `trashed_at` 早于 7 天的。
谓词：`status` 不属于 queued/running，且（没有 runtime 任务 id，或该 id 在 harness 里不是 running/waiting/sleeping），且 `completed_at` 早于 90 天，且该 Bot 满足条件的终态行数大于 500。
只删超出的最旧行，使终态行数回到 500。一天内刚终态的，哪怕超过 500 条也不动。

触发挂在现有启动剪枝和 24 小时扫上，一步失败不跳过其他步。sleeping 的 `app.routine` 不是 `tasks` 行，本项不扫 `runtime.db` 去删它。所以 S-d 上线不用再改 P-e，P-e 可以先合并。`runUpgrade` 不调用剪枝。

设置页不新开。数据组加一行只读「回收站 N 条」。保存 `uploads.retentionDays` 时，新值比旧值小且请求没有 `confirm=1`，返回 409 和将多移出的文件数；自动扫永远不走这条确认。每晚弹窗等于无界面时永不执行，所以不弹。

第一次物理删除 `tasks` / `subagent_runs` 之前，对该库 `VACUUM INTO`（复用 `src/cli/upgrade-guard.ts` 的写法），留最近 2 份。备份失败就跳过物理删除。日常只进回收站，不每天 VACUUM。

验证：扩展 `test/retention.test.ts`——运行中、sleeping 假任务、未终态工单、90 天内的终态，都是零删除；更老的超额终态进 trash 而不是消失；文件先出现在 trash；调小天数不带 confirm 得到 409。
回滚：revert。trash 表旧代码不读；trash 里的文件可手动移回。沿用老设置键，无 yaml 迁移。

## 5. R-d / R-e / R-f

`env` 回调算出了 `botId` 仍返回 `NodeExecutionEnv`（`src/runtime/platform.ts:539`）。
五件远程工具在 `src/plugins/remote-tools.ts`。主机密钥以 D139 为准：未知主机回指纹，`POST /api/environments/:id/accept` 才写入。
三项都不许把自动信任设回来，也不许在绑定会话时跳过指纹。已在 known_hosts 里的主机不重复打扰。

**R-d，默认 local。** `BotConfig.defaultEnv` 可选，缺省 local。
老 `bot.yaml` 没有该键，行为不变；回滚后不认识这个键就不读（与旧 `concurrency` 相同）。
会话覆盖是 `app.thread` 的可选 `env`，空字符串当缺省。顺序：会话 `env` ?? `defaultEnv` ?? `local`。
非 local 走 `getRemoteExecutionEnv`。绑定之后 `bash` / `read` / `write` / `edit` / `list_dir` 就在那台机器，不加 `machine`。
`remote_bash` 只用于临时看另一台，机器参数仍必填。没有让模型切换环境的工具；切换在 UI（W-r2），下一轮生效。
审批继续带 `[ssh:<id>]`。路径用 `isInside`，cwd 用该 env 的。

失败：

| 情况 | 行为 |
|---|---|
| 机器 id 不存在或 disabled | 工具报错，不执行 |
| 未知主机 / 密钥变化 | 原样把 `host_key_unknown` 交回去，零次 exec，不在这条路径上 accept |
| SSH 断线、命令中途断开 | 报错，文案带机器 id 和「未在本机执行」。进程组仍按 D136 超时去杀。下次调用由连接池重试 |
| 以上任一 | **禁止** catch 之后改走 `NodeExecutionEnv` |

`AppThread` 今天是 version 1（`src/runtime/docs.ts:24`）。旧文档没有 `env` 字段时读作缺省【已测，PR #216】：拿真实 `runtime.db` 夹具（`qa-phase0-backend` 7 份 + `qa-phase1-a` / `qa-c1d-cron` / `refactor-b`，全部 version 1、字段止于 `archived`）配全新 `bot.db` 起真 `Platform.start()` → `start: ok`，2 个存活会话逐条 `snapshot(AppThread)` 0 次抛错，`env` 读作 `undefined`。**不抛错 → 不升版本**（升版本要靠 `migrate` 补 `""`，缺字段本来就是这个语义，等于给所有老会话白加一次写库风险；`checkRecordVersion` 对无 `migrate` 的低版本直接抛）。

**R-f 与 R-d 同一 PR。** 否则远程会话能改文件却不能把文件交给用户。
`send_file`（`src/plugins/bot-comm.ts:243`）在会话 env 不是 local 时，用执行环境读字节，回到本机再走现有投递；uploads 仍在服务器。
读不到就报错，不改读本机同路径。在线状态只在打开设置页时看池子里的最近成功和最近错误，不加后台 SSH。

**R-e 不进这个 PR。** 晚一个发布版本再删 `remote_read` / `remote_write` / `remote_edit` / `remote_list_dir`。
`remote_bash` 留下；P-d 已延迟则不必再改。快照要更新。若文末第 1 条被否决，R-e 只保持 deferred，不删。
删之前 grep 调用点：平台自己的探测、指纹确认不许改走「会话 env 上的 read」。

**已落地（D179，PR #231）**：这四条删了，`remote_bash` / `env_list` 一字未改；`resolveRemotePath` 跟着删（只服务这四条，删完零调用点）。快照跑完**零 diff**—— P-d 已把它们挡在请求体之外，`renderCapabilityPrompt` 也不列 deferred 工具，所以“删掉工具”不改变发给模型的字节。平台探测 / 指纹确认仍在直连 SSH 上。

同一条 SSH 上 10 个并行 exec 是否串行、是否报错【已测，PR #216】：真 pi-env daemon（`localDaemon()`，本机回环）+ 真 `RemoteExecutionEnv` 发 10 个并行 `bash`（各 `sleep 0.6; echo done-<i>`）→ **10/10 成功、0 报错、各拿到自己的输出**，总耗时 631ms（单跑）/ 643ms（套件内），串行会 ≥6000ms。客户端按请求 id 复用一条连接（`Connection.request` → `session.pending`），**不串行**。用例在 `test/env-routing.test.ts` 末条（没有 daemon 产物时跳过，不假装测过）。

验证：`test/env-routing.test.ts`（16 例：命中远程；反向对照；不可达不落本机；未 accept 零 exec；`send_file` 远端字节 vs 本机同名不同内容；老文档 / 老 `bot.yaml` / 生产 `env` 回调；10 并行 exec）。现有 hostkey 测试不许红（`environments-hostkey` 9/9）。门禁（PR #216）：typecheck / check:web / `npm test` 1316 / `test:empty-home` 1316 全绿。回滚：revert。`defaultEnv` 被忽略，会话回到本机。远端已写出的文件不自动删。version 没动，没有「旧代码不认识」的问题。

## 6. S-e / S-f / S-g

都依赖 S-d（见 [03-spec-phase2-rest](03-spec-phase2-rest.md)）。
没合并就不动。顺序 **S-d → S-e → S-f → S-g**，三份 PR。
S-g 放最后，是为了 schema 一次带上 `context` 和 `watch`，并且 P-d 的 `tool_search` 已经在；否则延迟的 `routine_*` 没有入口。

**S-e。** `ALTER TABLE scheduled_tasks ADD COLUMN context TEXT DEFAULT 'fresh'`。
已有行是 fresh。只有显式 `continue` 才把 routine 文档上的 conversation id 复用下去。
这个 id 写在 routine 文档里，不写进 DM。压缩只动这个会话，不把压缩结果拷贝 DM，也不因此换一个新会话。
创建之外的路径不许把现有计划改成 continue。上一次还在跑时，下一次到点不并行再开一轮（沿用现有「同一计划已有运行则跳过」）。
回滚：revert，列留着，不 DROP。continue 用过的那个会话留在，只是不再被下一次打开。

**S-f。** `watch` 的阶段：等到 N 分钟 → 跑检查 → 空或整段 `[SILENT]` 就回到等待，不创建主运行；有内容才创建主运行；检查抛错走现有失败投递，不当作静默。
检查用**同一个模型、同一条 prompt**，另开一个短会话，不写进 continue 那个长会话（避免每 N 分钟把长会话撑大）。
主运行还在跑时，这一轮检查照跑，但有内容也不再开主运行，记一行跳过。全局并发仍走 S-d 之前已经定下的闸门，检查也占一个名额。
不加事件源，不做便宜模型，不跑 skill 脚本。N 存在该计划上，不进全局 `settings.yaml`。
表单是 W-s，不在本 PR。回滚不能只 revert：旧代码没有「看见 watch 就拒绝」的逻辑，留着行会被当成普通计划。
先把 `trigger='watch'` 的行 `enabled=0`（配置还在），再 revert。

**S-g。** 与今天 `schedule_task`（`src/plugins/schedule.ts:70`）的 action 一一对应，不丢能力：`list`→`routine_list`（常驻），`create`→`routine_create`，`update`→`routine_update`，`pause`/`resume`/`delete` 同名带 `routine_` 前缀，`run`→`routine_run_now`，`runs`→`routine_history`，`cancel_run`→`routine_cancel_run`。
除 `routine_list` 外全部 deferred。同一 PR 删除 `schedule_task`，不留别名。
内核里的工具名改成 `routine_list`。worker 里只许只读这一条守卫留下：定时运行会话里不能创建、触发或修改计划。
回滚：revert。已加载的新工具名调用失败，可见，不清库。无列可删。

验证：continue 两次同一 conversation id，fresh 各开一个。
`[SILENT]` 时 DM 无新 model run，历史里有检查记录。请求体里定时工具只有 `routine_list`，`tool_search("暂停定时")` 能载入 `routine_pause`。
worker 会话里调用 `routine_create` 被拒。

## 7. D-f 归档

Phase 3 代码 PR 都合并后再做。提前搬会把还在改的规格藏进 archive。本篇此刻放在 `docs/refactor/`，归档时跟着走。

整目录 `git mv` 到 `docs/archive/refactor/`，文件名不变，正文的句子不改写。
原处只留新的 `docs/refactor/README.md`（一张对照表就够，不要把方案再写一遍）：旧文件名 → `../archive/refactor/<文件>`，加一句现行结论在 `docs/architecture/`。
不要把 00–10 再抄进 architecture；那里只加短指针，链到 archive。

`scripts/check-docs-links.mjs` 扫全部 `docs/**/*.md`，不跳过 archive，只检查相对路径在不在，不查标题锚点。

- 同目录链接搬迁后仍有效。`09-gaps.md` 只有一条，指向 `review-response-r2.md`。本篇只链同目录文件。这两份**不要改链接**，也不要把单篇拆到别的子目录。
- 以 `../` 开头的要加一层，目标才还在。例外：`../archive/decisions-history.md` 改成 `../decisions-history.md`，因为文件已经和 `decisions-history.md` 的父目录相邻。
- 基线上是 **13 组、出现 18 次**。同一目标写了多次的：`01-spec-stop-all.md` 两次、`01-spec-turn-limit.md` 三次、`01-spec-workitems-ledger.md` 两次、`02-spec-memory.md` 两次。归档 PR 把 `](../` 全部打出来，18 处都改，不要改到 13 就停。改完跑检查脚本，不要凭计数。
- 改成 `../decisions-history.md` 的 6 组：`01-spec-report-to-user.md`、`01-spec-stop-all.md`、`01-spec-subagent-continue.md`、`01-spec-turn-limit.md`、`07-web-interaction-draft.md`、`09-spec-g7-g13.md`。
- 加一层的 7 组：`01-spec-workitems-ledger.md` → `../../architecture/collab.md`；`01-spec-workitems-migration.md` → `../../architecture/data-model.md`；`02-spec-memory.md` → `../../memory-system.md`；`06-agents-draft.md` → `../../../AGENTS.md` 与 `../../architecture/README.md`；`06-docs-governance.md` → `../../README.md`；`09-spec-g4-g14.md` → `../../ops/README.md`。
- 仓里指向 `docs/refactor/` 的 markdown 链接（`AGENTS.md`、`docs/ROADMAP.md`、`docs/architecture/backend-structure.md`、`docs/ops/dev-workflow.md`，以及代码注释里的链接）同一 PR 改到 `docs/archive/refactor/`。`docs/archive/decisions-history.md` 里的旧句子是历史，不是链接就不要改。

验收：`node scripts/check-docs-links.mjs` 为 0 broken。回滚：搬回来并 revert README 和那 18 处路径。无运行时影响。

## 8. 风险

1. **找不到工具（P-d）。** 点过名的被延迟、没装 `tool_search`、或 MCP 块先删。对策：常驻门禁、MCP 块与 deferred 同一 PR、两条评测、未提供调用不自动加载。搜不到就说做不到。
2. **延迟把字符赚回来。** `modelTools.add` 会把工具留在该分支，前缀变长。这仍短于 34 个全挂。禁止开场就全部 `addTools`。
3. **误删（P-e）。** 谓词漏了 sleeping / running，uploads 直接 unlink，或把 entry 当索引剪。对策：正文不删；未终态、sleeping、90 天以内跳过；文件和终态行先进 7 天回收站；VACUUM 失败不物理删；调小天数要 409 确认。恢复时主键冲突不要覆盖活行。
4. **用更长提示词换稳定（P-c）。** 首轮注入或把清单贴进别的段。对策：注入否决；预算不许上调；5 工单夹具看长度；热路径 spy 四个易变读取。
5. **远程失败落到本机（R-d）。** 断线或未知主机若改走 local，命令会在服务器上执行。对策：报错，测试锁本机 exec 零次。D139 不许绕，绑定会话时也不许自动 accept。
6. **S-g 排早了。** schema 改两次，或延迟工具没有搜索入口。`cancel_run` 若对不上新工具，就少了一种停止。顺序写死，对照表写进 PR。
7. **continue 把会话撑大（S-e）。** 默认 fresh。不把 routine 历史抄进主 DM。watch 行回滚时若还 enabled，旧代码会误跑——先停用再 revert。
8. **归档拆开或只复制（D-f）。** 同目录链接断，或两份原文各改各的。`../archive/` 若仍加一层会指向不存在的 `archive/archive`。整目录搬，18 处 `../` 按规则改，检查脚本过了才合并。
9. **新技能要 reset 才进索引（K-f）。** 接受。`skill_list` 实时。目录读失败若写成空 section，模型会以为技能被卸掉。沿用上一份。

## 9. 待拍板

1. **C5-1 / R-e**：R-d 发布一个版本之后，是否删除 `remote_read` / `remote_write` / `remote_edit` / `remote_list_dir`？建议删。若不删，R-e 只保持 deferred，`remote_bash` 仍是临时去另一台的口。两种都不动 D139。
2. **S-f 检查器**：第一期是否改用更便宜的模型或 skill 脚本？建议否，同一模型加 `[SILENT]`。便宜模型和外部事件放到第二期，本项不做第二条模型路由。
