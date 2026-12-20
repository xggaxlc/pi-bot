---
name: swarm
description: Swarm 多成员编排工作流（支持可配置层级分裂与 ACP 双向协作）：用户以 /skill 调用本技能或明确要求开启 Swarm 时先 create，再拆活分片、按需受控分裂下级、消息板沟通、模型继承与合拢验收收口。
---

# Swarm 多成员编排工作流

> **主对话协调者负责开启与全局控制。** 任务会话、分身会话与定时任务执行会话不能使用 Swarm；Swarm 成员会话（`sw:`）不能 `create` / `pause` / `resume` / `close` / `overview` / `model`，但可以在未达 `swarm.maxDepth` 层级上限时受控调用 `swarm({ action: "add" })` 分裂下级并 `kill` 自己子树。ACP 直连 Bot 在自己的主对话里同样是协调者。

本指南用于主对话协调者把 Swarm 与多个命名分身组织得高效、有序、可控。

## 1. 开启方式（仅用户明确要求时）

- `create` / 全局控制仅主对话可用；任务 / 分身 / 定时会话拿不到 Swarm 工具；`sw:` 成员会话仅拿到受控 `swarm`（`add` / `kill` 自己子树 / `status` / `models`）与消息板工具。
- 当用户用 `/skill:swarm <任务>` 或明确要求开启 Swarm 时，协调者先备好 `swarm`（以及 `swarm_post`、`swarm_read`）工具——原生 Bot 用 `tool_search` 载入，ACP Bot 由平台 MCP 直接提供、无需 `tool_search`——第一步调用 `swarm({ action: "create", goal })` 开启。
- **只有用户明确要求时才 `create`**，不能自作主张开 Swarm。
- 若 `create` 返回冲突（当前主对话已有未结束的 Swarm），沿用现有的，不要重复创建。
- 预算走「设置 → Swarm」的默认值，工具不暴露预算参数。

## 2. ACP 两向用法

**ACP Bot 当协调者**：绑定了外部 ACP 智能体的 Bot（`acpAgentId` 非空）也能在自己的主对话里开启并管理 Swarm。

- 平台 MCP bridge 对主对话直接提供 `swarm` / `swarm_post` / `swarm_read` / `swarm_status`，**无需 `tool_search`**（原生 Bot 才需要）。
- 用法与原生协调者一致：`create`、拆活、`add`、`overview`、`swarm_post`、`close` 照常；板面唤醒会作为会话输入送达。
- `add` 默认产原生模型成员（该 Bot 没设默认模型时用全局默认模型，可用 `model` / `thinkingLevel` 显式指定）。
- `pause` / `close` / `stop_all` 不会中断正在执行的 ACP 协调者回合（按设计不打断用户主对话）：协调者随后可能仍会输出一次最终回复，此时再调板面或管理工具会收到 Swarm 已暂停 / 已结束的提示。需要彻底停止时用 `kill` / `close` 并等这一回合结束。

**ACP 智能体当成员**：`add` 支持可选参数 `acpAgentId`（外部 ACP 智能体 id，如 `antigravity` / `codex` / `codebuddy`，以平台「设置 → ACP 智能体」里启用的为准；原生协调者可用 `acp_list` 查）。

```js
swarm({ action: "add", name: "antigravity-1", acpAgentId: "antigravity", brief: "……" })
```

- 限制：**ACP 成员 v1 在本机（local）环境运行**；`acpAgentId` 与 `model` / `thinkingLevel` 互斥（ACP 成员的模型由外部智能体自己决定）；v1 不支持对 ACP 成员 `fork`；`swarm({ action: "model", ... })` 对 ACP 成员会被拒绝。
- 工作目录：原生成员的工作目录＝所属 Bot 工作区；ACP 成员优先使用该智能体在设置里配置的 `cwd`，未配置时才回落到所属 Bot 工作区。
- ACP 成员通过 `swarm_post` / `swarm_read` / `swarm_status` 及受控 `swarm`（`add` / `kill` 自己子树 / `status` / `models`）协作；没有 `assign_task` / `spawn_subagent` / `send_message` / `message_task` / `report_to_user` 等工具。
- ACP 成员交卷同样在板面写清 commit hash / 改动 / 测试结论；若它没有发帖，平台会把本轮最终回复摘要代发给它的直属上级（无父成员时发给 `@coordinator`）。
- 成员卡只读展示 ACP 平台徽标（如 `ACP · agy`）。

## 3. 适用边界与三层分工

1. **单兵直做（`fast-coding`）**：1–3 个文件、边界集中、几轮内能改完验证。
2. **私有分身（`spawn_subagent`）**：2–4 个独立子任务，不需要成员彼此同步进展或共享消息板。
3. **Swarm**：需要较大规模并行分片（批量模块重构、多角度审计、开发 + 多轮验证接力）、成员间通过 `@成员名` 精确协作并由共享消息板沉淀结论。

> **约束提醒**：Swarm 只能由用户在主对话显式发起（`/skill:swarm` 或明确要求），协调者才可 `create`，不能自作主张创建；成员会话（`sw:`）受隔离护栏约束，可使用 `swarm_post` / `swarm_read` / `swarm_status` 以及受控 `swarm`（仅 `status` / `models` / `add` 分裂下级 / `kill` 自己子树），不得越界调用 `spawn_subagent`（避免黑盒委托）/ `acp_run` / `assign_task` / `send_message` / `message_task` / `report_to_user`、全局 Swarm 控制（`create` / `overview` / `model` / `pause` / `resume` / `close`）、`skill_promote` 或修改定时任务（仅只读的 `routine_list` / `routine_history` 放行）。

## 4. 拆活、层级分裂与大批量分片规范

休眠态（`waiting`）成员零开销，真正占内存与模型并发限流的是**同时运行数（`maxConcurrent`）**，放心按工作量合理分片（默认上限可在「设置 → Swarm」调整）：

- **先定契约再并行**：多个成员会依赖同一份类型、接口或数据结构时，先由协调者在主对话定稿，再并行派发实现分身。
- **按文件/模块拆活**：协调者先按文件或模块边界拆活，尽量让成员负责的文件互不重叠；每个 `brief` 写清**允许修改的文件**、**禁止改动的文件**、**工作目录/分支**与**可客观验证的完成判据**。
- **工作目录差异**：原生成员工作目录＝所属 Bot 工作区；ACP 成员优先使用该智能体在设置里配置的 `cwd`，未配置时才回落到 Bot 工作区。
- **文件不重叠**：成员直接在当前工作目录按 `brief` 改指定文件，不需要额外开 worktree；要让原生与 ACP 成员改同一棵树时，`brief` 里务必写清**绝对路径**，避免 ACP 默认 `cwd` 不同改到另一棵树。
- **文件会重叠**：协调者给这些成员各自开独立 `git worktree` + 分支，`brief` 写明绝对路径与分支，成员只在该 worktree 内改动。
- **善用批量分片**：
  - 同质多份独立对象用 `tasks` 列表（自动生成 `<name>-1..k` 并把对应分片写进各自 `brief`）；
  - 相同指令的多个平行分身用 `n`（自动生成 `<name>-1..n`）。
- **层级分裂纪律（默认 `maxDepth=2`：`协调者 → worker → worker2`，单成员最多 `6` 个存活下级）**：
  - 只有当单个 worker 接到的子任务边界清晰、还能拆成 ≥ 2 块独立并发工作，且串行明显慢或会撑爆上下文时，才允许调用 `swarm({ action: "add", ... })` 分裂下级；1–2 个小文件直接自己做完，不要为了拆而拆。
  - 下级成员共用房间总预算（默认 `maxMembers=48` / `maxConcurrent=8` / `maxAutoWakes=160` / `maxBoardMessages=400`），可在「设置 → Swarm」按全局或单 Bot 调整。
  - 下级成员完成后默认向**父成员**（`@<parentName>`）汇报，不要越级吵醒 `@coordinator`；父成员负责审查、合拢自己子树改动并清理临时 worktree/文件后再向上级汇报。
  - `kill` 某个父成员会**级联终止**它名下的全部存活下级，避免留下孤儿节点消耗预算；成员只能 `kill` 自己子树，无权动兄弟或上级。
- **按需使用 `fork` 与 `verifier`**：
  - 协调者需要让新成员继承主对话或前序成员上下文时，传入 `fork: "coordinator"` 或 `fork: "<member>"`；成员会话只能 `fork` 自己或自己子树内的存活成员，无权 `fork` coordinator、兄弟或已终止成员；
  - 复杂改动可单独拉一个 `role: "verifier"` 成员做只读代码审查与测试验证，与实现成员解耦。

## 5. 模型与思考等级选择（必守）

- 本节针对原生模型成员；ACP 智能体成员用 `acpAgentId` 指定，不接受 `model` / `thinkingLevel`，也不能用 `swarm({ action: "model", ... })` 切换模型。
- **默认完全继承**：用户未指定模型或思考等级、且已知偏好中没有相关约定时，`swarm({ action: "add", ... })` 必须省略 `model` 与 `thinkingLevel`，让分身自动继承主 Bot 配置。
- **指定前先查真实目录**：仅在用户明确要求时指定；先调用 `swarm({ action: "models" })` 核对真实的 `provider/modelId` 与可用思考等级，禁止凭记忆编造。
- 成员处于 `waiting` / `stopped` 状态时，可按用户要求用 `swarm({ action: "model", name, model, thinkingLevel })` 切换模型。

## 6. 消息板沟通与预算纪律

- **精确 `@成员名`，少用 `@all`**：派单、追问与返工只 `@` 相关成员；仅在需要全体同步重大方向变更时由协调者使用 `@all`。
- **长日志与 diff 落文件**：不要把大段构建日志、测试输出或完整 diff 贴上消息板，写入临时文件后在板面上只贴路径与精炼摘要。
- **读取消息板（默认最近）**：`swarm_read` 未传 `afterSeq`/`beforeSeq` 时默认返回最近 `limit` 条（按时间正序）；继续追新用 `swarm_read({ afterSeq: 最新seq })`，向前翻旧用 `beforeSeq`，需要从最早开始读时传 `tail: false`。单次输出约 48KB 封顶，超出会按整条消息截断并在尾部给出 `afterSeq` 续读游标；返回文本尾部带本次覆盖的 seq 范围；`mentionsMe` 可与 `tail`/`afterSeq` 组合。
- **mention 提醒**：正文里未识别的 `@token` 不会唤醒任何人，`swarm_post` 回执会列出未识别项与当前可提及成员；没有有效唤醒目标时也会提醒。引用 `@all` 请放在反引号内；显式 `mentions` 里的未知/已终止成员仍会报错并给出花名册与改 `@` 提示。
- **截断自动补投与失败通知**：单次唤醒投递超过 20 条或 16KB 时，平台会自动续排覆盖剩余区间的唤醒（不额外扣自动唤醒预算）；成员唤醒失败或超时会由平台写一条 system 板面消息并 mention 直属上级（顶层为 `@coordinator`）触发正常唤醒，协调者唤醒失败会写 system 板面但不自唤醒；全员待命通知会附上 stopped/失败成员名单与错误摘要。
- **及时更新概览与控场**：
  - 阶段变化时用 `swarm({ action: "overview", groups, summary })` 维护工作组进度，便于用户一眼看清全局；
  - 成员方向跑偏或卡住时，及时用 `swarm_post` 加 `urgent: true` 插话纠偏，必要时 `pause` / `kill` 止损。
  - 若触发自动唤醒或发言上限暂停，等待用户插话或决定卡拍板后继续。

## 7. 合拢验收与收口

- **成员收尾**：提交后清理自己在工作区/worktree 里产生的临时文件、测试/调试产物，在消息板汇报 commit hash、改动清单与验证结果。

当所有成员进入 `waiting` / `stopped` 并收到系统待命通知后，**协调者收尾**必须亲自做最终合拢验收，不能直接转述“成员说完成了”：

1. 把所有成员的改动合到一个地方（目标分支/主工作区），逐一审查合并，检查接口、导出、类型与边界是否一致；
2. 统一跑最终验证（静态检查与集成/专项测试，如 `npm run typecheck` / `npm run check:fast` / 相关单测）；
3. 移除临时 worktree（`git worktree remove <path>`）、删除已合并的临时分支（`git branch -d <branch>`），并清理残留临时文件；
4. 更新最终 `overview`，调用 `swarm({ action: "close", outcome: "completed", summary: "..." })` 收口；若中途放弃则用 `outcome: "cancelled"`；
5. 向用户简洁汇总交付内容、改动文件与实际跑过的验证结果。
