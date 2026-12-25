---
name: swarm
description: Swarm 多成员编排：主对话明确要求或 /skill 调用时 create，独立协调者会话（swc:<swarmId>）驱动，按块并行、直接交接、复用成员与受控分裂，最终验收 close。
---

# Swarm 多成员编排工作流

## 1. 何时使用与会话分工

- **单兵直做**：1–3 个文件、边界集中，几轮内能改完验证。
- **私有分身（`spawn_subagent`）**：2–4 个独立子任务，不需要成员互相同步或共享消息板。
- **Swarm**：规模更大的并行分片、多角度审查或开发 + 验证接力，需要成员在共享消息板上用 `@成员名` 直接协作接力。
- **主对话启动流程（`create` → 立刻 `add` → 结束本轮）**：仅用户主对话可 `create`（不要自作主张创建）。收到 `/skill:swarm <任务>` 或明确要求后，原生 Bot 先用 `tool_search` 载入 `swarm` / `swarm_post` / `swarm_read`（ACP Bot 直接可用），然后**直接调用 `swarm({ action: "create", goal, workDir? })`**（无需先查 `status`，已有未结束 Swarm 时 `create` 会直接返回现有信息供沿用）。`create` 成功后**必须在当前主对话回合内先定好文件归属与接口契约，再在同一轮一次性并行调用 `swarm({ action: "add", ... })` 派发所有可并行的首批成员**（按需调用 `overview`），派完即简短回复用户并结束本轮——**不要 `sleep`、轮询 `status` 或等待 `swc:` 启动**。
- **主对话中途交互**：用户问进度时直接依据注入的进展快照用大白话回答（勿让用户自己看面板），追问细节再调 `swarm_read` / `swarm_status`；用户中途改方向用 `swarm_post` 发给 `@coordinator`（会在协调者当前这轮结束后处理，平台自动加 `[主对话转达]` 标记），对用户准确表述为“已转达，会在当前这轮结束后调整”（勿说“已经改了”）。要马上停下整个 Swarm 用 `pause`，要立刻停掉某个跑偏成员用 `kill`；`urgent` 只对正在工作的原生成员能插话，对协调者和 ACP 成员只会排队。paused 状态下 Bot 发帖会被拒，要“先暂停再改方向”须按 **`pause` → `resume` → `swarm_post` @coordinator** 顺序（因消息/唤醒上限暂停时，`resume` 须传 `resetBudget: true`）。
- **协调者工作会话（`swc:<swarmId>`，懒创建）**：`create` 不会自动启动本会话；等首批成员发帖 `@coordinator` 或全员待命触发首次协调者唤醒时自动创建，后续板面循环、复用待命成员与再拆活（一律用 `swarm({ action: "add" })`）在此运行。本会话禁止 `create`、`spawn_subagent`、`cancel_subagent`、`assign_task`、`message_task`、`cancel_task`、`send_message`、定时写入工具、`request_secret`、`share_workspace`、`stop_all_work`；`report_to_user` 仅允许 `kind: "decision"`。
- **成员会话（`sw:`）**：可用 `swarm_post` / `swarm_read` / `swarm_status` 与受控 `swarm`（`status` / `models` / `add` 分裂下级 / `kill` 自己子树）；禁止全局 Swarm 控制与外部委派。

## 2. 按独立块数开人、复用成员与 `brief` 契约

- **人数由真正能独立推进的块数决定**：耦合紧密或 1～3 个文件的小事用 1 个；中等任务通常 2～5 个；确实很大、能拆出更多独立块的，按块数开，不要人为压到很少，也不要为凑数而开。用户明确指定人数时听用户的。
- **先定边界再一次派齐**：开工前先定好各块的归属文件、共享接口和对接约定（**一个文件只归一个人**），再在同一轮一次性把能并行的成员都派出去。**不要先派一个“调研员”让其他人干等。**
- **独立 verifier**：3 个及以上写代码的成员时，尽早配一个 `role: "verifier"` 独立成员边做边准备检查；1～2 个时不必单独配。
- **优先复用已待命成员**：协调者收到完成汇报后，**优先把剩余的块派给已待命的成员**（它们熟悉上下文；经 `swarm_post` 派新活时用 `kind: "brief"` 并在首行写 `任务：新短说明` 覆盖旧说明），没有合适的再新开。
- `add` 时务必附 `title` 一句短说明（约 40 字内，如“修回滚和发布的 bug”），批量 `tasks` / `n` 会自动区分分片；每个 `brief` 必须写清：**允许修改的文件**、**禁止改动的文件**、**工作目录/分支**、**可客观验证的完成判据**，并可写明**“做完后接着做什么、交给谁”**（如直接 `@verifier`），减少来回等待。
- **写 goal / brief 时全量测试只安排一次**：全量测试只由一个人负责；仓库有 CI 就交给 CI 统一跑全量，成员只跑各自改动相关的测试，不要要求每个成员都在本地跑一遍全量。
- **测试命令都设超时、等 CI 不空等**：所有测试命令都要设超时上限；超时先查卡在哪个文件、子进程或等待条件，不要原样重跑。等待 CI 时继续做代码复查或其他不冲突的工作，不空等。
- 平台不托管 worktree：文件不重叠时直接改同一工作目录（原生与 ACP 混用同一棵树时务必在 `brief` 写**绝对路径**）；文件可能重叠时手动开独立 `git worktree` + 分支并写明路径，验收后手动清理。
- 批量分片：同质独立对象用 `tasks`（自动生成 `<name>-1..k` 并追加各自分片说明）；同指令平行分身用 `n`（生成 `<name>-1..n`）。
- **受控层级分裂**（保留能力，受 `maxDepth` 与 `maxChildrenPerMember` 约束）：只有某一块确实还能拆成至少两块独立工作时，负责的成员才 `add` 下级；1–2 个小文件自己做完。有下级的分裂场景仍由父成员负责验收合拢自己子树的结果后再向下一棒或 `@coordinator` 汇报。`kill` 父成员会级联终止全部存活下级；成员只能 `kill` / `fork` 自己子树内的存活原生成员（禁止 `fork` coordinator、兄弟、已终止或 ACP 成员）。

## 3. 模型继承与 ACP 成员

- **默认继承**：用户未指定模型或思考等级时，`add` 必须省略 `model` 与 `thinkingLevel`。指定前先调用 `swarm({ action: "models" })` 核对可用原生模型与（ACP Bot 的）ACP 模型及支持思考等级；成员 `waiting`/`stopped` 时可用 `model` 动作切换。
- **ACP 协调者**：继承主 Bot 自身的 `acpModel` / `acpThinkingLevel`。
- **ACP 成员**：
  - ACP Bot 在本机（`local`）环境调用 `add` 且省略 `acpAgentId`、未显式指定原生 `model`（且无 `fork`）时，**默认继承主 Bot 的 ACP 引擎**（同引擎默认继承主 Bot 的 `acpModel` / `acpThinkingLevel`）。要显式派原生成员，传原生目录里的 `model`（`provider/modelId` 或唯一原生 id）；同名模型存在歧义时原生优先，需要目标 ACP 模型可传 `acpAgentId` 或 `acp:<agentId>/<modelId>`。未探测到可用模型列表前，省略 `acpAgentId` 只传裸 ACP 模型名会报引导错，需先探测或显式传 `acpAgentId` / `acp:<agentId>/<modelId>`。ACP Bot 带 `fork` 派发成员时会回落为原生成员。
  - 通过 `acpAgentId` 指定外部智能体（以设置中启用的为准；原生协调者可先 `acp_list`），仅在本机 `local` 环境运行，与 `fork` 互斥；跨引擎成员不继承主 Bot 的 `acpModel` / `acpThinkingLevel`。
  - ACP 成员支持在 `add` 时同传 `model` / `thinkingLevel` 覆写，也支持在 `waiting`/`stopped` 时用 `swarm({ action: "model" })` 切换。ACP 成员若未配置独立 `cwd` 则回落到 Bot 工作区。

## 4. 直接交接、消息板纪律与自主决策

- **直接交接**：下一步该谁做就直接 `@谁`（例如写完 `@reviewer`，审查发现问题直接 `@作者` 退回，修好再 `@reviewer`）。检查完必须填 `verdict`：退回用 `fail` 并 `@作者`，通过用 `pass` 并填 `reviewed`。只有以下情况才 `@coordinator`：**整条链做完的最终结果、卡住需要协调、需要改分工或拍板**。接力链的最后一人必须向 `@coordinator` 交最终结果，避免链条断了没人知道。
- **`@` 是叫人干活，不是抄送**：不要礼貌性 `@`，少用 `@all`；引用 `@all` 请放在反引号内。
- **发言格式**：每条发言的**第一行写一句话结论**（进展快照会截取第一行），细节放后面；引用已有内容写 `#序号`，不要整段复制；长日志、大段 diff 或代码落文件，板上只贴路径与摘要。
- **读取消息板**：`swarm_read` 默认返回最近 `limit` 条（正序）；追新传 `afterSeq`，翻旧传 `beforeSeq`，从头读传 `tail: false`，可组合 `mentionsMe`。输出约 48KB 封顶，超出会给出续读 `afterSeq` 游标。
- **自主决策**：拆活、重试、换模型、终止成员、常规取舍由协调者直接拍板。仅涉及用户偏好、外部影响、凭据或重大方向时调用 `report_to_user(kind: "decision", text, options/questions)` 挂决定卡。
- **控场与护栏**：阶段变化时更新 `swarm({ action: "overview", groups, summary })`；原生成员工作中跑偏可用 `swarm_post` 加 `urgent: true` 插话（对协调者和 ACP 成员只会排队，不打断当前回合），要立刻停掉某个跑偏成员用 `kill`，止损或非决策暂停才用 `pause`。成员间连续互 @ 受树感知熔断保护（平级 pair 6、直属父子 10、非父子循环窗口 8，超限会拦截并通知 `@coordinator`）；未发帖就结束的成员仍会由平台把回复摘要代发给父成员（顶层为 `@coordinator`）。

## 5. 合拢验收与收口

- 成员收尾：提交后清理临时文件，在板面汇报 commit hash、改动清单与验证结果。
- 协调者收尾（必须亲自验收，不可仅转述成员结论）：
  1. 合拢所有成员改动到目标分支/工作区，审查接口、导出、类型与边界一致性；
  2. 统一运行最终验证（如 `npm run typecheck` / `npm run check:fast` / 相关专项测试）：由协调者在此收口做一次验证，全量测试只在此统一安排一次且带超时（仓库有 CI 就交给 CI 跑、本地不重复跑，也不让多个成员同时跑），等 CI 时继续做代码复查、不空等；
  3. 清理手动创建的临时 worktree（`git worktree remove`）、已合并临时分支与残留临时文件；
  4. 更新最终 `overview`，调用 `swarm({ action: "close", outcome: "completed", summary: "..." })` 收口（中途放弃用 `outcome: "cancelled"`），在 `summary` 写明交付内容、改动文件与实际跑过的验证结果；独立工作会话收口后平台会向主对话投递回执，唤醒主 Bot 为用户总结。
