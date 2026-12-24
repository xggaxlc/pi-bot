---
name: swarm
description: Swarm 多成员编排工作流：仅在用户主对话明确要求或以 /skill 调用本技能时 create，板面循环在独立协调者工作会话（swc:<swarmId>）运行，按需拆活、受控层级分裂、自主决策或挂决定卡，最终合拢验收并 close。
---

# Swarm 多成员编排工作流

## 1. 何时使用与会话分工

- **单兵直做**：1–3 个文件、边界集中，几轮内能改完验证。
- **私有分身（`spawn_subagent`）**：2–4 个独立子任务，不需要成员互相同步或共享消息板。
- **Swarm**：规模更大的并行分片、多角度审查或开发 + 验证接力，需要成员在共享消息板上用 `@成员名` 协作沉淀结论。
- **主对话启动流程（`create` → 立刻 `add` → 结束本轮）**：仅用户主对话可 `create`（不要自作主张创建）。收到 `/skill:swarm <任务>` 或明确要求后，原生 Bot 先用 `tool_search` 载入 `swarm` / `swarm_post` / `swarm_read`（ACP Bot 直接可用），然后**直接调用 `swarm({ action: "create", goal, workDir? })`**（无需先查 `status`，已有未结束 Swarm 时 `create` 会直接返回现有信息供沿用）。`create` 成功后**必须在当前主对话回合内立刻拆活并调用 `swarm({ action: "add", ... })` 派发首批成员**（可一次并行多个 `add`，或用 `tasks`/`n` 批量创建；按需调用 `overview`），派完即简短回复用户并结束本轮——**不要 `sleep`、轮询 `status` 或等待 `swc:` 启动**。
- **协调者工作会话（`swc:<swarmId>`，懒创建）**：`create` 不会自动启动本会话；等首批成员发帖 `@coordinator` 或全员待命触发首次协调者唤醒时自动创建，后续板面循环与再拆活（一律用 `swarm({ action: "add" })`）在此运行。本会话禁止 `create`、`spawn_subagent`、`cancel_subagent`、`assign_task`、`message_task`、`cancel_task`、`send_message`、定时写入工具、`request_secret`、`share_workspace`、`stop_all_work`；`report_to_user` 仅允许 `kind: "decision"`。
- **成员会话（`sw:`）**：可用 `swarm_post` / `swarm_read` / `swarm_status` 与受控 `swarm`（`status` / `models` / `add` 分裂下级 / `kill` 自己子树）；禁止全局 Swarm 控制与外部委派。

## 2. 拆活、层级分裂与 `brief` 契约

- 先定契约再并行：多个成员依赖同一份类型/接口时先定稿，再并行派发实现成员。
- 每个 `brief` 必须写清：**允许修改的文件**、**禁止改动的文件**、**工作目录/分支**、**可客观验证的完成判据**。
- 平台不托管 worktree：文件不重叠时直接改同一工作目录（原生与 ACP 混用同一棵树时务必在 `brief` 写**绝对路径**）；文件可能重叠时手动开独立 `git worktree` + 分支并写明路径，验收后手动清理。
- 批量分片：同质独立对象用 `tasks`（自动生成 `<name>-1..k` 并追加各自分片说明）；同指令平行分身用 `n`（生成 `<name>-1..n`）。
- **层级分裂**（受 `maxDepth` 与 `maxChildrenPerMember` 约束）：仅当子任务还能拆成 ≥ 2 块独立并发工作时才允许成员 `add` 下级；1–2 个小文件自己做完。下级默认向直属上级 `@<parentName>` 汇报，不越级吵醒 `@coordinator`。`kill` 父成员会级联终止全部存活下级；成员只能 `kill` / `fork` 自己子树内的存活原生成员（禁止 `fork` coordinator、兄弟、已终止或 ACP 成员）。
- 复杂改动可单独拉 `role: "verifier"` 成员做只读审查与测试验证。

## 3. 模型继承与 ACP 成员

- **默认继承**：用户未指定模型或思考等级时，`add` 必须省略 `model` 与 `thinkingLevel`。指定前先调用 `swarm({ action: "models" })` 核对可用原生模型与（ACP Bot 的）ACP 模型及支持思考等级；成员 `waiting`/`stopped` 时可用 `model` 动作切换。
- **ACP 协调者**：继承主 Bot 自身的 `acpModel` / `acpThinkingLevel`。
- **ACP 成员**：
  - ACP Bot 在本机（`local`）环境调用 `add` 且省略 `acpAgentId`、未显式指定原生 `model`（且无 `fork`）时，**默认继承主 Bot 的 ACP 引擎**（同引擎默认继承主 Bot 的 `acpModel` / `acpThinkingLevel`）。要显式派原生成员，传原生目录里的 `model`（`provider/modelId` 或唯一原生 id）；同名模型存在歧义时原生优先，需要目标 ACP 模型可传 `acpAgentId` 或 `acp:<agentId>/<modelId>`。未探测到可用模型列表前，省略 `acpAgentId` 只传裸 ACP 模型名会报引导错，需先探测或显式传 `acpAgentId` / `acp:<agentId>/<modelId>`。ACP Bot 带 `fork` 派发成员时会回落为原生成员。
  - 通过 `acpAgentId` 指定外部智能体（以设置中启用的为准；原生协调者可先 `acp_list`），仅在本机 `local` 环境运行，与 `fork` 互斥；跨引擎成员不继承主 Bot 的 `acpModel` / `acpThinkingLevel`。
  - ACP 成员支持在 `add` 时同传 `model` / `thinkingLevel` 覆写，也支持在 `waiting`/`stopped` 时用 `swarm({ action: "model" })` 切换。ACP 成员若未配置独立 `cwd` 则回落到 Bot 工作区。

## 4. 消息板纪律与自主决策

- **精确 `@成员名`，少用 `@all`**：派单、追问与返工只 `@` 相关成员；引用 `@all` 请放在反引号内。
- **长日志与 diff 落文件**：板面只贴路径与精炼摘要，不要粘贴大段日志或完整 diff。
- **读取消息板**：`swarm_read` 默认返回最近 `limit` 条（正序）；追新传 `afterSeq`，翻旧传 `beforeSeq`，从头读传 `tail: false`，可组合 `mentionsMe`。输出约 48KB 封顶，超出会给出续读 `afterSeq` 游标。
- **自主决策**：拆活、重试、换模型、终止成员、常规取舍由协调者直接拍板。仅涉及用户偏好、外部影响、凭据或重大方向时调用 `report_to_user(kind: "decision", text, options/questions)` 挂决定卡。
- **控场与护栏**：阶段变化时更新 `swarm({ action: "overview", groups, summary })`；成员跑偏用 `swarm_post` 加 `urgent: true` 插话，止损或非决策暂停才用 `pause`。成员间连续互 @ 受树感知熔断保护（平级/父子/多节点循环超限会拦截并通知 `@coordinator`）；未发帖就结束的成员会由平台把回复摘要代发给直属上级。

## 5. 合拢验收与收口

- 成员收尾：提交后清理临时文件，在板面汇报 commit hash、改动清单与验证结果。
- 协调者收尾（必须亲自验收，不可仅转述成员结论）：
  1. 合拢所有成员改动到目标分支/工作区，审查接口、导出、类型与边界一致性；
  2. 统一运行最终验证（如 `npm run typecheck` / `npm run check:fast` / 相关专项测试）；
  3. 清理手动创建的临时 worktree（`git worktree remove`）、已合并临时分支与残留临时文件；
  4. 更新最终 `overview`，调用 `swarm({ action: "close", outcome: "completed", summary: "..." })` 收口（中途放弃用 `outcome: "cancelled"`），在 `summary` 写明交付内容、改动文件与实际跑过的验证结果；独立工作会话收口后平台会向主对话投递回执，唤醒主 Bot 为用户总结。
