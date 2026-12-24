# 原语：新功能先归到已有原语之一

> **加新功能前先问自己一句：这是不是已有原语的一个用法？**

「原语」不是比喻。一个 `Extension` 能做的事被类型写死了，只有 6 个可选槽位（`@earendil-works/pi-durable` 的
`harness/types.d.ts` 里 `interface Extension`：`tools` / `sections` / `hooks` / `wraps` / `tasks` / `namespaces`）。
加上必填的 `name` 和它自己那一个 `namespace`，就是全部。第 7 个槽位不存在，也不许现造。

## 1. 原语清单（穷尽）

| 槽位 | 一句话 | 仓库里现成的例子 |
| --- | --- | --- |
| `tools` | 一个可调用的动作。`deferred: true` 的工具不进当轮工具表，只能先 `tool_search` 载入 | `src/plugins/todo.ts`（三个工具；同一个扩展还挂了一个钩子）；延迟工具如 `src/plugins/acp.ts` 的 `acp_run` |
| `sections` | 每轮请求都渲染进系统提示词的一段，可以按会话读快照动态生成；`undefined` 表示这轮不出现 | `src/plugins/identity.ts` 的 `section('soul')`、`section('workspace-rules')`；`src/plugins/memory.ts` 的 `section('memory-guide')`；`src/plugins/skills.ts` 的 `section('skills')` |
| `hooks` | 挂到某个已有 task 的生命周期上，不改它的实现就插入判断：可以拦、可以让这次调用停在原地等、可以改写结果 | `src/plugins/security.ts` 的 `hook(ToolTask, { beforeTool })`（审批闸门）；`src/plugins/memory.ts` 的 `hook(CompactionTask, { beforeCompact })` |
| `wraps` | 就地包一层已有工具或已有提示词段（`wrapTool` / `wrapSection`），只在选中它的会话里生效 | **仓库目前 0 处使用**，见 §2 ③ |
| `tasks` | 一个可恢复的持久生命周期（进程重启后接着跑），有 phase、状态机、migrate | `src/runtime/platform-boot.ts` 的 `installTaskDefinitions` / `installFollowUpTask` / `installSwarmTurnTask`；任务名 `app.work`、`app.routine`、`app.followup`、`app.swarm_turn`、`app.tool_approval`、`app.card_hold.wake` |
| `namespaces` | codemode 里的命名空间：工具在脚本里怎么分组、在提示词里怎么列 | `src/plugins/codemode.ts` 的虚拟扩展 `__codemode_ns:<name>`；`src/plugins/mcp.ts` 的 `codemodeMcpNamespaces` |

钩子的挂载点是 pi-durable 定死的，**不能新增**（同一个 `harness/types.d.ts`）：

- `ToolTask`：`beforeTool`（可 `block` 一条拒绝理由，或 `sleep` 让这次调用停在闸门外等信号）、`afterTool`（可改写结果）
- `GenerationTask`：`beforeRequest`、`beforeProviderRequest`、`afterResponse`、`onYield`、`afterTools`、`afterRun`
- `CompactionTask`：`beforeCompact`

一个扩展里可以挂多组钩子，把已有的钩子组合进来的例子见 `src/plugins/platform.ts` 的
`hooks: [createUsageHook(services), createCardHoldHook()]`。

> 提示词段按扩展在 `PLUGIN_META`（`src/plugins/index.ts`）里的顺序渲染；新增一个段会改变顺序，改之前先读那里的注释。
> 新插件还要决定是否 `alwaysOn`：关掉 `alwaysOn` 的插件等于让用户能关掉这条能力，`tool-search` 这类入口则必须常开。

## 2. 判断顺序

从上往下试，第一个够用的就停下来。

1. **只加一个 tool 能不能解决？** 模型需要的只是「一个动作」时，写 `defineTool` + 一个 `defineExtension({ name, tools })`。
   例：`src/plugins/routine-worker.ts` 只有 `routine_complete` 一个工具；`src/plugins/todo.ts` 是三个工具（再加一个顺手挂的钩子）。
2. **只加一段 prompt section 能不能解决？** 需要的是「模型知道某件事」而不是「模型能做某个动作」时，写 `section(key, render)`。
   例：`src/plugins/identity.ts` 的 L0 人格与工作区规则。**不要**为了注入一段文字去写一个工具。
3. **能不能 wrap 已有工具（而不是复制实现）？** `wraps` 就是干这个的：`wrapTool(tool, wrapper)` / `wrapSection(key, wrapper)`。
   仓库现在 0 处用它；**等价效果目前靠「自己注册同名工具、内部委托上游实现」**：`src/plugins/shell.ts` 的
   `bash` 拿 `createBashTool()` 造出上游实现，只在外层加超时文案、脱敏、隔离与 spill，核心执行仍走 `base.execute`。
   扩展之间的同名工具是**替换**关系（`src/plugins/index.ts` 顺序注释第 2 条），
   所以重名就等于接管，别不小心盖掉别人的工具。
   真要用 `wraps` 时注意：wrapper 自己不能 park，否则这次调用以 `invalid_park` 结束（`harness/define.d.ts`）。
4. **能不能挂到某个已有 task 的 hook 上？** 需要在某个时刻插入判断（每次工具调用前、每轮请求前、压缩前）时，
   用 `hook(Task, { ... })`，**不要**去改那个 task 的实现，也**不要**为了「在某个时刻做一件事」新建一个 task。
   例：审批闸门是 `hook(ToolTask, { beforeTool })`，不是在 bash 工具里自己判一遍。
5. **都不行，才是新 task（或新原语）。** 新 task 要有可恢复的状态机才值得：
   `src/runtime/followups.ts` 的 `app.followup`（睡得久、重启后要接着等）、`src/runtime/swarm/turn-task.ts` 的 `app.swarm_turn`。
   「只是想跑一段异步逻辑」不是新 task 的理由。

## 3. 不许造第九个

三条明令禁止：

1. **不新增扩展槽位。** `Extension` 的 6 个槽位由上游类型定义，本地没有扩展点。需要「在某个时机做一件事」只有 hook 一条路。
2. **不新增与 `prompts/kernel/capabilities.md` 平行的工具分类表。** 那张表是**单一来源**：
   `src/runtime/capabilities.ts` 解析它，写错一行直接抛错（不会悄悄少一类）。新工具就是在表里加一行
   `- 工具名：一句话说明`；没进表的工具会掉进渲染兜底「扩展工具」，分类信息就丢了。
3. **不新造第二套审批 / 提问 / 事件通道。** 现成的通道（`src/runtime/events.ts` 是唯一的事件总线）：

   - `approval` / `approval_resolved`：工具闸门（`src/runtime/approvals.ts` 的 `evaluateCall`）
   - `mcp_elicitation` / `mcp_elicitation_resolved`：MCP 服务端向用户要输入（`src/runtime/mcp-elicitation.ts`）
   - `ext_card`：功能扩展的交互卡（`src/runtime/extension-host/service.ts`，落在 `ext_cards` 表）
   - `request_secret` / `secret_request_resolved`：收凭据（`src/runtime/secret-requests.ts`）
   - `report_to_user` 决定卡 / `decision_resolved`：让用户拍板（`src/runtime/work-decisions.ts`）

**判据**：如果你发现自己在同时写下面三样东西 ——（a）一个新的全局单例，（b）一个新的 SSE 事件名，（c）新的前端弹窗 ——
**先停下来**。大概率上面五条通道里已经有一条能办这件事，只是它的字段名不叫你要的那个。把新需求翻译成既有通道的
字段，通常比接一条新管道便宜，而且不用再教前端、不用再想「另一个标签页怎么同步」。

## 4. 反例（本仓真实历史）

两个，都能自己核实：

1. **安全策略曾经是两套。** `CHANGELOG.md` v0.40.41：「全局和单个 Bot 的安全设置统一成一套预设：以前全局策略和 Bot
   策略是两套互斥的东西，全局『开放』会绝对压过 Bot 自己的规则。」现在只有一套入口：`src/domain/security.ts` 的
   `effectiveRules(policy, override)` —— 全局 preset + Bot 覆盖。要加一种安全档就加在这里，不要另起一个 `security2.yaml`。
2. **ACP 用量曾经两处各算一次。** `src/runtime/acp/usage-normalize.ts` 文件头记录了这段历史：「原先两处提取代码
   （`protocol-options.ts` 的 `usage_update` 路径、`manager/prompt.ts` 的 `PromptResponse` 路径）各自换算过一次，
   等于两套口径。这里只留一套」（现已收敛为单一口径：`protocol-options.ts` 默认不折叠推理 token，`manager/prompt.ts`
   经 `src/runtime/acp/prompt-token-usage.ts` 委托 `normalizeAcpTokenUsage(..., { foldThoughtIntoOutput: true })`）。
   同一个数字有两条换算路径就会有两个口径 —— 和「同一件事有两套通道」是同一个病。

判定方式（本文用的就是这个）：`grep -rn "第二套\|另一套\|两套\|另起" src/ DESIGN.md`，命中的注释基本是同一个教训的
直接记录；再对照 `CHANGELOG.md` 里对应版本的条目，确认当时发生过什么。找不到具体事件就不要编。

## 5. 动手前的自检

- 有没有同义工具？`grep -rn "defineTool({" src/plugins` 先看一眼名字和职责。
- 新工具在 `prompts/kernel/capabilities.md` 里有一行？写了才会出现在分类清单里。
- 改了提示词或工具描述 → 跑 `npm run prompt:snapshot -- --update`（AGENTS.md 的门禁要求）。
- 增量的是「已有槽位的新用法」，还是「第 7 个槽位」？后者默认拒绝。
