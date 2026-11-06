# 决策日志（ADR-lite）

规则：**每次做出会影响后续实现的决策就追加一条**。格式固定：日期 / 决定 / 理由 / 推翻了什么。
被推翻的旧条目不要删除，在其后在「状态」里标注。

---

## 2026-11-06

### D1. 一个 Bot 一个会话，不做多会话管理
- **决定**：每个 Bot 固定一个 chat 会话（`kind:'dm'`）。「新话题」= `reset()` 清空模型可见上下文，**不新建 conversation**；历史记录仍可回看。
- **理由**：底座 `conversation.context()` 只给模型可见段落，而 `conversation.entries()` 能读全部 entries（含被 reset 隐藏的）。因此"回看历史"靠换读取接口即可，不需要多会话 + active 标记。
- **推翻**：早先提出的"active session + 每次新话题 createConversation"方案。

### D2. Bot 间消息使用结构化 entry，禁止文本正则
- **决定**：新增 `app.bot-message`（`from/to/text/direction/taskId`）、`app.task-card`、`pi.reset → role:'divider'`。前端按 `role` 渲染，删除 `findHandoffTarget` 正则。
- **理由**：文本正则已两次产生错误文案（「未知智能体」「协作智能体」）。底座 `submit({content, entry})` 支持"模型看 content、界面看 entry"。
- **备注**：`findTaskForEntry` 的 `#<id>` 正则**保留**，只为历史 `[任务 #x]` 消息兜底。

### D3. 任务在目标 Bot 自己的 chat 会话里执行
- **决定**：取消"每个任务一个独立 `kind:'task'` 会话"，改为投递到目标 Bot 的 chat 会话（`whenBusy: 'followUp'`），跑完向发起方投递 `reply`。
- **理由**：独立任务会话导致成员 Bot 的窗口永远是空的，Bot 在用户眼里不像"有对话的实体"。
- **代价**：同一 Bot 串行；上下文累积。缓解：M3 后台任务、M5 话题分段。

### D4. 串行阻塞的演进路线：串行 → 后台任务 → 子 agent
- **决定**：先在 Bot 会话内串行；随后加 `background: true` 子会话 + ack 话术 + reporter 投回；最后让 Bot 自主派子 agent。
- **理由**：subagent 的前提是"父会话在子任务运行期间 idle"，这只有 `background: true` 的任务边界能提供（README §Abort and Subagents）。
- **判定顺序**（子 agent 阶段）：显式标记 → 启发式（spec 长度/关键词/历史耗时）→ 模型判断。模型判断不得作为唯一依据。

### D5. 预算参数
- **决定**：`maxTurns` 40 → **200**（当作防死循环的断路器，不是工作流预算）；`taskTimeoutMin` 45 → **180 分钟**；不设墙钟护栏。
- **理由**：用户有模型极慢，单任务可能跑 2 小时；而 40 轮装不下"调研 + 实现 + 验证"的复合任务，导致大量任务在代码已写完时被掐断。

### D6. `LiveStateView` 暴露 `turns` / `maxTurns`
- **决定**：`liveFrom()` 读 `pi.live.run.turns` 与 `pi.agent.maxTurns`，前端顶部显示 `⚡ turns/maxTurns`（≥80% 变黄）。
- **理由**：计数器原本完全不可观测，只能等它撞墙；不可观测时调参等于盲调。

### D7. 设置采用 schema 驱动的分层模型
- **决定**：`src/domain/settings.ts` 定义 `SETTINGS` 注册表；解析顺序 `global(settings.yaml) → bot(bot.yaml overrides) → 运行时`，team 层预留。
- **理由**：用户预期"以后会有很多 Bot 覆盖全局设置的地方"，逐条硬写会失控。新增设置 = 加一条 spec，UI 与覆盖能力自动获得。
- **注意**：`src/domain/store.ts` 的 `BOT_FIELDS` 白名单必须包含 `overrides`，否则保存 Bot 会抹掉覆盖值（当前**尚未修复**）。

### D8. 压缩设置简化为单一阈值
- **决定**：UI 只暴露「自动压缩开关」+「启动压缩阈值 N k tokens」。内部换算 `reserveTokens = contextWindow − triggerTokens`；`triggerTokens` 超过模型窗口 90% 时自动夹到 90% 并提示；模型窗口未知则按用户值生效 + 黄色警告。`keepRecentTokens` / `backgroundTokens` 收进「高级」折叠区，自动预填。
- **理由**：原三个数值（预留/保留近期/后台提前量）对用户无意义，且不同 Bot 用不同模型，预留值必须模型感知。

### D9. 模型设置收敛
- **决定**：删除设置面板里"逐 Bot 切换模型/思考深度"的区块；新增「全局默认模型 + 默认思考深度」（新建 Bot 使用）；模型切换只在聊天窗口按会话进行。`bot.yaml.model` 保留为回退值。
- **理由**：per-bot 模型入口与会话内切换重复，且用户实际只用后者。

### D10. 图片上传策略
- **决定**：客户端等比缩放到 2000px 内；**压缩结果不小于原图就回退原图**（不再返回更大的文件）；GIF 超限明确阻断不静默丢帧。服务端仍保留 2000px 拒绝作为兜底，`sharp` 服务端降采样列为后续工作。
- **理由**：真实浏览器实测发现"压缩后反而大 39%"的 case（3000×1000 JPEG 595KB → 827KB webp）。

### D11. 构建产物清理
- **决定**：删除 `public/index.legacy.html`（旧版单文件原型，0 处引用），`web/vite.config.ts` 的 `emptyOutDir` 恢复 `true`。
- **理由**：旧 hash 产物堆积，存在被 `index.html` 误引用而静默回退旧前端的风险。

### D12. 分组允许重名
- **决定**：移除 `createGroup` / `renameGroup` 的"已有同名组"校验，分组一律以 `groupId` 标识。
- **理由**：用户明确要求允许重名；全仓除该两行外无任何按 name 匹配分组的逻辑，id 由 `uniqueId(slug(name), taken)` 自动去重，不影响稳定性。

### D13. 彻底删除 team 概念
- **决定**：移除 `TeamConfig`、`bot.team`、`thread.teamId`、`teams.yaml`、团队记忆（`TEAM.md` 与 memory `team` scope）、prompt 里的团队简介，以及 "只有 lead 能派活" 的门禁。
- **理由**：产品层早已没有 team 概念（前端只剩 1 处占位）。分组（group）是纯 UI 文件夹，Bot 可随时改组，与协作关系无关，不能拿来当 team。
- **新规则**：**任意 Bot 都能派活给任意 Bot**；护栏只有两条 —— 不能派给自己、`maxDepth`（默认 3）防递归。
- **`TEAM.md` 内容不迁移**（用户已确认），`~/.pi-bot/teams/` 作为历史数据保留但不再读取。
- **实施分 5 步**：P1 去门禁（行为）→ P2 数据模型 → P3 记忆 → P4 前端/API → P5 迁移与文档。

### D14. 压缩阈值按模型配置，不按 Bot
- **日期**：2026-11-06
- **决定**：压缩阈值分层为 `global(compaction.triggerTokens，默认 400000) → 按模型(settings.yaml 顶层 modelCompaction 表) → 运行时 90% 窗口兜底`；`triggerTokensForModel()` 覆盖表优先，`platform.compactionSettings()` 用它生成底座的 `modelOverrides`。**Bot 级不再覆盖压缩阈值**。
- **理由**：阈值真正取决于**模型窗口**，而 Bot 的模型可以在会话内切换（`bot.yaml.model` 只是回退值），per-bot 阈值会随模型漂移；同一模型被多个 Bot 使用时，按模型只算一次也更省。
- **边界**：模型窗口未知（catalog 不认）时跳过该模型，走全局 `reserveTokens` 兜底，不猜。
- **推翻**：早期计划里的「Bot 覆盖压缩」（D8 曾把压缩当成通用的 per-bot 设置）。

### D15. `triggerTokens` 取代 `reserveTokens` 作为唯一语义
- **日期**：2026-11-06
- **决定**：对外只有「上下文累计到多少 token 就压缩」（`compaction.triggerTokens`）。内部换算是 `reserveFromTrigger(trigger, window)`：`capped = min(max(trigger, 8192), floor(window*0.9))`，`reserveTokens = max(window - capped, floor(window*0.1))`。
- **理由**：`reserveTokens` 是"反过来算"的余量（窗口 − 阈值），用户无法直观理解"还要留多少"，也无法跨模型比较；把换算和 90% 兜底收进一处，前端只需给一个 k 值。
- **影响**：旧 `reserveTokens` 字段仍可读（兼容层过渡），但**不驱动任何计算**；UI 不再让用户填它。

### D16. 开发阶段不留兼容层
- **日期**：2026-11-06
- **决定**：默认取新语义。旧字段（`bot.maxTurns`、旧 `compaction` 块、旧 `/api/settings` 的 `compaction` 响应）**只读不写**，没有读取方就清理；不做"新旧双写"。
- **理由**：用户明确要求开发阶段不背历史包袱。兼容层最坏的结果是"界面上能改、实际不生效"——本批的 `reserveTokens` 就是这个坑（用户反馈"还是旧版本"）。
- **待办（不阻塞）**：`BotConfig.maxTurns` / `BOT_FIELDS` / 前端类型里的 `maxTurns` 现已无读取方；`/api/settings` 的 `compaction` 响应字段等设置面板完全切到 `schema`/`values` 后删除。

### D17. Bot 间消息视图只含消息本身
- **日期**：2026-11-06
- **决定**：`BotHandoffDialog` 只渲染 `role === 'bot-message'`（请求 + 回复），不再混入 `tool` / `assistant` / `note` / `user` 条目；`request` 条目下给一个「查看 <执行方> 的工作过程 →」跳转（关弹窗 + 切到该 Bot 的对话）。
- **理由**：PRD 规定「收到消息 = 触发一次工作；工作输出直接铺在接收方自己的对话流里」。把工具块塞进"消息"里既违反语义，又让弹窗变成噪音墙（实测整屏 `工具 bash` 输出）。
- **影响**：空态改为「暂无消息记录（工作过程在 <执行方> 自己的对话里）」；标题「关闭聊天」改「关闭」。

### D18. 压缩摘要 = 分隔行 + 弹窗
- **日期**：2026-11-06
- **决定**：`pi.compaction` 从 `role:'user'` 改为 `role:'divider'` + `kind:'app.compaction'`；聊天流里只留一行「上下文已压缩 · 查看摘要」，点开在 `MessageDialog` 里按 markdown 渲染。文本经 `cleanCompactionSummary()` 剥掉英文前缀与 `<summary>` 标签（剥完为空回退原文）。
- **理由**：摘要曾伪装成用户消息全文铺开（几万字符、markdown 不渲染），既误导又拖慢滚动；摘要本身属于系统记账，不是用户说的话。
- **不变**：记忆索引里仍记为 `kind:'summary'`（检索要能搜到摘要）；`lastEntryUsage()` 跳过 `pi.compaction` 的逻辑不动。
- **相关**：`live.compactions` / `live.compactionFailure` 已透出到前端，压缩期间 UI 显示「压缩上下文中…」（threshold / overflow / manual 三档文案），失败转红并带 `title`。

### D19. 设置改动在 run 前重配，而不是「下次建会话才生效」
- **日期**：2026-11-06
- **决定**：`pi.agent.maxTurns` 这类被写进会话文档的值，在**每次启动 run 前**与 `maxTurnsFor(bot)` 比对，不一致就重配（`ThreadService.ensureMaxTurns()`）；判定点覆盖 `ensureDmThread()` 的既有 dm 分支、`sendUserMessage()` 的 threadId 分支、`messageTask()` 三处，覆盖用户发消息、Bot 间消息、任务派发三条入口。
- **理由**：设置面板能改、老会话却不生效，是「能改但不生效」里最伤信任的形态。`configure(tx, conversationId, change)` 的签名里没有幂等 key（见 `node_modules/@earendil-works/pi-durable/dist/harness/agent.d.ts:15`），所以幂等只能靠「比较文档现值」：相等就不写，不相等才 commit。重配失败只 `log.warn`，绝不阻断运行。
- **影响**：每次 run 多一次 `AgentDoc` 快照读（匹配时零 commit）。**以后再加会话级文档字段，必须同时提供「重配/补写」路径**，否则老会话会静默停在旧值（同 D14 之后 `app.thread` 缺失的坑，见 `AGENTS.md §7`）。

> ⚠️ 已被同日修订取代：原「轮询 conversationId + 任务板兜底 + 30 秒重试」的方案已废弃，理由见本条。

### D20. 「消息往来」以任务板为请求的权威来源，请求行立即渲染
- **日期**：2026-11-06
- **决定**：请求泡直接用任务板的 `task.spec` / `task.title` / `task.fromBotId` / `task.createdAt` 渲染（正文点击走 `MessageDialog` 看 markdown），**不依赖 `conversationId` 是否存在**。真实 `bot-message` 条目只用来补充回复与中途消息；`direction === 'request'` 且正文与 `task.spec` 相同的派发原件去重不渲染（同一 taskId 的请求只出现一次，以任务板版本为准），`message_task` 的中途指令正文不同，照常保留。`conversationId` 为空时只在请求行下方显示一行「等待 <执行方> 开始执行…」，不再有独立空态；轮询 `GET /api/tasks/:id`（1.5s）只用于刷新五态标签，进入 `completed` / `failed` / `cancelled` / `timeout` 或弹窗关闭即停。
- **理由**：内容归属**发送方**——`spec` / `title` / `fromBotId` / `createdAt` 在派发那一刻就已确定，不该被接收方的执行进度决定能不能看见。旧实现把「有没有内容」绑在 `conversationId` 上（为空 → 空态），而 `assignTask` 建看板任务时就已经是 `status:'running'`（进度「已派发，等待接单」），`conversationId` 要等 assignment 的 `prepare` 阶段才写回；这段窗口里 UI 显示「暂无消息记录」，与卡片上的「执行中」自相矛盾。用任务板兜底整条消息、而不是在空态里放合成条目，也顺带消掉了 30 秒超时与「重试」这类没有意义的状态。
- **影响**：以后任何「按任务展示消息」的视图，都以**任务板为请求的权威来源、会话条目为补充**；`conversationId` 为空只代表「执行方还没接单」，不代表没有内容。

### D21. 运行时提示词只描述事实与能力，不描述身份
- **日期**：2026-11-06
- **决定**：`instructionsFor()` 里不出现职位词（lead / PM / Dev / 一线执行 / 管理者）。身份、语气、专业领域全部来自用户配置的 SOUL。权限用「能做什么」表达（「你可以把工作分派给团队里的其他 Bot」），指代他人用名字与 id，不用职位称呼。
- **理由**：Bot 是用户自定义扮演的，不存在固定的 PM/Dev 分工；把职位写进系统提示词会让自定义 Bot（如「审稿人」「翻译」）收到错误的自述。
- **影响**：`team.lead` 字段保留（它是权限数据），但只用于能力判断与找到「谁有派活权」，不得拼成自然语言职位；`src/domain/templates.ts` 里的预设 SOUL 属于新建 Bot 的初始文案，不受此约束。

### D22. 没有 team，也没有 lead：所有 Bot 平级协作
- **日期**：2026-11-06
- **决定**：删除 `team` / `lead` 概念。任意 Bot 可给任意 Bot 派活（`assign_task`）、追加指示（`message_task`）、中止（`cancel_task`）、发消息（`send_message`），护栏只剩「不能派给自己」+ `runtime.maxDepth`。`team.lead` 字段与 `/api/teams` 在后续步骤删除。
- **理由**：Bot 的身份与分工由用户通过 SOUL 定义，系统层面的固定层级会与用户设定冲突；所谓「lead 才能派活」只是实现便利，不是产品需求。
- **影响**：`LEAD_ONLY_TOOLS` 工具过滤已删除；提示词的成员名单改为「其他 Bot」并列全部；`assignTask` 不再校验同 team。`group`（用户自定义分组名）与此无关，保留。

### D23. 记忆只有 user / bot 两级；team 记忆整体废弃
- **日期**：2026-11-06
- **决定**：`MemoryScope` 取消 `team`；删除「记忆提议」机制（两级作用域下每个 Bot 都能直接写自己的记忆，提议没有存在意义）；`memory.db` 删除 `team_id` 列与 proposals 表；已有 `teams/*/memory/**` 经**人工筛选**后备份并删除，不自动合并。
- **理由**：team 记忆依赖 team 边界；自动合并会把过时内容（如旧的角色分工、「谁代跑兜底」）重新灌回共享记忆，让所有 Bot 读到。
- **影响**：`memory` / `memory_files` 工具的 scope 只剩 `user` / `bot`；启动时执行一次性迁移（`backup/teams-<timestamp>/` → 删除 `teams/`）。

### D24. 开发阶段不做兼容层
- **日期**：2026-11-06
- **决定**：不为「旧前端 bundle / 旧数据」保留分支与兜底；旧字段直接删（`bot.maxTurns`、`bot.compaction`、`team` 系列），旧数据走一次性迁移（迁移前备份到 `backup/<name>-<timestamp>/`）。
- **理由**：兼容分支会长期留在热路径上，每加一个概念就要维护 N 个历史版本，后续没法维护。
- **影响**：`/api/settings` 里过渡的 `compaction` 字段、旧 `PUT` 分支等也应尽快删除，而不是长期保留。

