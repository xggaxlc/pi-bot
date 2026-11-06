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
