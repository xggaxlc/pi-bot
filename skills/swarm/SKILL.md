---
name: swarm
description: Swarm 多成员编排工作流（仅主对话可用）：用户以 /skill 调用本技能或明确要求开启 Swarm 时先 create，再拆活分片、消息板沟通、模型继承与合拢验收收口。
---

# Swarm 多成员编排工作流

> **仅用于主对话的协调者。** 任务会话、分身会话、Swarm 成员会话（`sw:`）与定时任务执行会话都不能开启或管理 Swarm。

本指南用于主对话协调者把 Swarm 与多个命名分身组织得高效、有序、可控。

## 1. 开启方式（仅用户明确要求时）

- 只在主对话中使用；`swarm` 管理工具仅主对话可用，任务 / 分身 / `sw:` / 定时会话拿不到工具，调用也会被拒。
- 当用户用 `/skill:swarm <任务>` 或明确要求开启 Swarm 时，协调者先 `tool_search` 载入 `swarm`（以及 `swarm_post`、`swarm_read`），第一步调用 `swarm({ action: "create", goal })` 开启。
- **只有用户明确要求时才 `create`**，不能自作主张开 Swarm。
- 若 `create` 返回冲突（当前主对话已有未结束的 Swarm），沿用现有的，不要重复创建。
- 可选参数：用户提到仓库或环境时才传 `repoPath` / `envId`，没说就用默认（当前主对话环境 / Bot 默认环境，不绑仓库）；预算走「设置 → Swarm」的默认值，工具不暴露预算参数。

## 2. 适用边界与三层分工

1. **单兵直做（`fast-coding`）**：1–3 个文件、边界集中、几轮内能改完验证。
2. **私有分身（`spawn_subagent`）**：2–4 个独立子任务，不需要成员彼此同步进展或共享消息板。
3. **Swarm**：需要较大规模并行分片（批量模块重构、多角度审计、开发 + 多轮验证接力）、成员间通过 `@成员名` 精确协作并由共享消息板沉淀结论。

> **约束提醒**：Swarm 只能由用户在主对话显式发起（`/skill:swarm` 或明确要求），协调者才可 `create`，不能自作主张创建；成员会话（`sw:`）受隔离护栏约束，只能使用 `swarm_post` / `swarm_read` / `swarm_status` 在 Swarm 内协作，不得越界调用 `spawn_subagent` / `assign_task` / `send_message` / `message_task` / `report_to_user` 或修改定时任务（`routine_create` / `routine_update` / `routine_pause` / `routine_resume` / `routine_delete` / `routine_run_now` / `routine_cancel_run`；仅只读的 `routine_list` / `routine_history` 仍放行）。

## 3. 拆活与大批量分片规范

休眠态（`waiting`）成员零开销，真正占内存与模型并发限流的是**同时运行数（`maxConcurrent`）**，放心按工作量合理分片（默认上限可在「设置 → Swarm」调整）：

- **先定契约再并行**：多个成员会依赖同一份类型、接口或数据结构时，先由协调者在主对话定稿，再并行派发实现分身。
- **文件所有权严格互斥与 worktree 隔离**：每个 `brief` 必须写清**允许修改的文件**、**禁止改动的文件**与**可客观验证的完成判据**；若启动 Swarm 时绑定了仓库路径，并行写代码优先给成员传 `workspace: "worktree"` 做独立分支/目录隔离，避免互相覆盖；`kill` 遇到未提交改动或未合并 commit 时会默认拒绝，确认合拢或放弃后再传 `force: true`。
- **善用批量分片**：
  - 同质多份独立对象用 `tasks` 列表（自动生成 `<name>-1..k` 并把对应分片写进各自 `brief`）；
  - 相同指令的多个平行分身用 `n`（自动生成 `<name>-1..n`）。
- **按需使用 `fork` 与 `verifier`**：
  - 成员需要继承主对话或前序调研成员的大量上下文时，传入 `fork: "coordinator"` 或 `fork: "<member>"`；
  - 复杂改动可单独拉一个 `role: "verifier"` 成员做只读代码审查与测试验证，与实现成员解耦。

## 4. 模型与思考等级选择（必守）

- **默认完全继承**：用户未指定模型或思考等级、且已知偏好中没有相关约定时，`swarm({ action: "add", ... })` 必须省略 `model` 与 `thinkingLevel`，让分身自动继承主 Bot 配置。
- **指定前先查真实目录**：仅在用户明确要求时指定；先调用 `swarm({ action: "models" })` 核对真实的 `provider/modelId` 与可用思考等级，禁止凭记忆编造。
- 成员处于 `waiting` / `stopped` 状态时，可按用户要求用 `swarm({ action: "model", name, model, thinkingLevel })` 切换模型。

## 5. 消息板沟通与预算纪律

- **精确 `@成员名`，少用 `@all`**：派单、追问与返工只 `@` 相关成员；仅在需要全体同步重大方向变更时由协调者使用 `@all`。
- **长日志与 diff 落文件**：不要把大段构建日志、测试输出或完整 diff 贴上消息板，写入临时文件后在板面上只贴路径与精炼摘要。
- **增量翻页阅读**：使用 `swarm_read({ afterSeq, limit })` 按需查看新增板面消息，避免重复拉取全量历史。
- **及时更新概览与控场**：
  - 阶段变化时用 `swarm({ action: "overview", groups, summary })` 维护工作组进度，便于用户一眼看清全局；
  - 成员方向跑偏或卡住时，及时用 `swarm_post` 加 `urgent: true` 插话纠偏，必要时 `pause` / `kill` 止损。
  - 若触发自动唤醒或发言上限暂停，等待用户插话或决定卡拍板后继续。

## 6. 合拢验收与收口

当所有成员进入 `waiting` / `stopped` 并收到系统待命通知后，**协调者必须亲自做最终合拢验收**，不能直接转述“成员说完成了”：

1. 检查各分身改动之间的接口、导出、类型与边界是否一致；
2. 跑通必要的静态检查与集成/专项测试（如 `npm run typecheck` / `npm run check:fast` / 相关单测）；
3. 更新最终 `overview`，调用 `swarm({ action: "close", outcome: "completed", summary: "..." })` 收口；若中途放弃则用 `outcome: "cancelled"`；
4. 向用户简洁汇总交付内容、改动文件与实际跑过的验证结果。
