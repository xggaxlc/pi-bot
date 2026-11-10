# TODO / 路线图

> 用户提出的待办，按提出顺序记录。状态：`待做` / `进行中` / `待评审` / `已完成`。

## 执行顺序（用户确认，2026-11-06）

1. 当前批次：输入框卡顿（#5）、Bot 间消息弹窗（#0 的一部分）、队列来源区分
2. **#4 上下文用量圆环**（用户要求提前，改动小、可见）
3. 设置接线（schema → API → tab UI → 压缩简化 → 模型收敛）
4. ✅ 已完成的清理项：原「team 删除 P1–P5」——team 概念已整体删除（后端 + 前端，见 `docs/archive/decisions-history.md` D22–D24）
5. **架构 P0-① Work 聚合**（`docs/archive/architecture-roadmap.md` §4；阻塞 P1，先做）
6. **记忆增强（按 Hermes 对齐）+ Bot 间通信的记忆核查**（见下文两节）
   - 排在 P0-① 之后：等 Tester `#tmw5ufpgnskr` 的实测数据，且改动落在 `sendUserMessage` / `refreshMemory` 原位 —— 趁 P0-②「拆 `Platform`」**之前**做，比拆完再回头改新结构少改一遍。
7. **Bot 模板系统**（见下文，3–4 天）：纯产品功能，不阻塞架构演进，所以排在 Work 聚合之后；排在记忆增强之后是因为记忆那条更短、且实测数据快回来了（模板是自包含的 UI 活，随时可插）。
8. #0 后台 subagent（串行 → 后台 → 自主判定）
9. #8 定时任务（用户标注非常重要，但不插队）
10. 其余（#1 #2 #3 #6 #7 #9）按需插入

## 0. Bot 对话的后台 subagent — 已完成（2026-11-07）
- 目标：Bot 收到消息 → 立即 ack（"正在处理"）→ 实际工作交给 `background: true` 的子会话 → reporter 投回结果。
- 前置：M1（任务改在 Bot 自己的会话执行）已完成；M2 前端渲染；M3 后台任务。
- 参考：`docs/prd-bot-messaging.md` §8、§14.4（anchor / worker / reporter 三角色）。
- 并发上限已可配置：`runtime.concurrency`（默认 2）改成可被 Bot 覆盖，派活守卫读 `resolveSettings(target)`（D55）。
- 状态：**已完成（D54–D60，commit `cb431af` 已上线）**
  1. ✅ **自主转后台与控制权闭环**：`continue_in_background`（自主判定转入后台）、`cancel_worker`（停当前轮保任务行）、`message_worker`（steer 投递带折叠）；
  2. ✅ **跨 Bot 隔离红线**：跨 Bot 消息一律进执行方 DM（`task.conversationId`），外部严禁直透别人的 worker 会话；
  3. ✅ **叫醒与宣布机制**：`worker-done` 以 `followUp` 唤醒发起方验收；`finish_task` 为后台任务终结与宣布结果的唯一出口；单任务最多复用 5 轮。
  4. ✅ **运行时状态投影**：右侧 Inspector 活跃任务抽屉只展示 running/queued 任务，历史归档按需折叠。

## 1. 侧边栏改为不脱离文档流 — 已完成（2026-11-07）
- 现状：右侧「检查器 (Inspector)」面板最初为 `fixed` 浮层抽屉，且存在 Tailwind 类名失效导致全屏占满的问题。
- 落地：
  1. 修复 Tailwind 失效类名，小屏以 `max-w-[85vw]` 保持抽屉留出遮罩空白；
  2. 桌面端固定 360px 常驻文档流双栏（`md:static md:w-[360px]`），展开时聊天区平滑自适应向左缩进，折叠时聊天区占满全宽。
- 状态：**已完成**（commit `23ac09f` 已合入 master 并上线）

## 2. ~~侧边栏的"协作任务"改造成 TODO 面板~~ —— 不做（用户 2026-11-07 决定）
- 理由：和看板模型重复（`bot.db` 的 tasks 已经是任务列表，`RightTaskPanel` 在展示它），再叠一个独立 todo store 只会出现"两边各一套状态"。

## 3. 思考（thinking）的展示开关 — 已完成（2026-11-07）
- 需求：全局设置 + Bot 级设置里，各有一个"是否显示思考过程"与"思考 UI 如何展示"的开关。
- 实现：
  1. `SETTINGS` 注册 `ui.showThinking`（布尔型，默认 `true`，可覆盖）；
  2. `SettingsModal` 通用 Tab 自动提供全局开关；
  3. `EditBotModal` 提供 Bot 级覆盖选项（跟随全局 / 强制开启 / 强制关闭）；
  4. `MessageRenderer` 在关闭时彻底剥离 `<think>` 标签，流式中间态优雅回退；
  5. 扩展至工具调用展示开关 `ui.showTools`（默认关闭）。
- 状态：**已完成**（commit `e3173f2`，全量测试通过）

## 4. Chat 显示上下文用量（圆环）—— 已完成
- 需求：聊天窗口显示当前上下文大小 / 已用比例，用**圆环图**表示，hover 显示文字版百分比与具体 token 数。
- 数据来源：`pi.usage`（usage/spend）与模型 `contextWindow`（`/api/models` 已暴露 `contextWindow`），当前 compaction 阈值也在设置里。
- 状态：**已完成**（圆环已上线；D56 之后压缩 gate 也用同一个真实 usage 口径，两边不会再打架）

## 5. 聊天输入框打字卡顿（性能）与停止生成 — 已完成（2026-11-07）
- 现象：用户在 chat 主输入框及排队消息打字明显卡顿；Bot 输出未完时缺少停止按钮。
- 落地：
  1. ✅ **排队消息性能隔离（commit `ca998c9`）**：排队项独立封装为 `QueuedMessageRow`，编辑态与草稿自闭环，支持排队打断、图片删/看；
  2. ✅ **底部主输入框解耦（commit `48368fc`）**：拆分独立组件 `ChatInputBar`（`React.memo`），打字草稿与附件状态彻底下沉，输入法按键 0 次触碰外层；
  3. ✅ **历史消息列表 memo 隔离（commit `48368fc`）**：历史时间线拆分为 `ChatMessageList`（`React.memo`），打字时历史节点跳过重绘；
  4. ✅ **运行时停止生成按钮（commit `48368fc`）**：Bot 输出时发送按钮自动变为黑底白方块的「停止生成」按钮（`Square`），点击调用 `POST /api/threads/:id/abort` 中止生成，已键入文字完整保留。
- 状态：**已完成**（全量测试通过已上线）

## 6. 服务端压缩/裁剪图片
- 现状：客户端降采样（webp/jpeg 候选、压不小回退原图），服务端基于 sharp 自动降采样至 2000px 盒内并剥离 EXIF 元数据。
- 需求：服务端用 `sharp` 兜底压缩/裁剪，覆盖非浏览器入口，并剥 EXIF。
- 决策记录：`docs/archive/decisions-history.md` D10（客户端回退原图 + 服务端 sharp 兜底）。
- 状态：`已完成`

## 7. Bot 的内置能力提示词（capability prompt）— 已完成（2026-11-07）
- 问题：Bot 不知道自己有哪些能力（创建 Bot、派活、改动设置等），也不会主动告诉用户。
- 落地：
  1. 新增 `src/runtime/capabilities.ts` 纯函数模块，根据当前 Bot 实际挂载的 extensions / tools 动态生成客观中立的能力清单；
  2. 在 `instructionsFor` 中动态注入 `## 当前可用能力与工具`，在 `## 沟通风格` 前呈现；
  3. 严禁固化职位词（无“你是 PM/程序员”等），遵循 SOUL 契约；
  4. 7 项单测全绿。
- 状态：**已完成**（commit `bd5b6af` 已合入 master 并上线）

## 8. 定时任务（高优先级）— 已完成（2026-11-07）
- 需求：每个 Bot 都能拥有自己的定时任务（按 cron / 固定间隔 / 单次时间执行，例如每天巡检、定时汇报），任务完成必须通知到当前 Bot，并在 Bot Chat 侧边栏清晰准确地看到。
- 设计与实现文档：`docs/scheduled-tasks.md`（对标调研 `NousResearch/hermes-agent` 与 `OpenClaw / OpenBot`）及 `docs/archive/decisions-history.md` **D62**。
- 状态：**已完成**
  1. ✅ **每 Bot 独立三态调度与工具/API 闭环**：零依赖 5 段 POSIX Cron + IANA 时区引擎（`src/domain/cron.ts`），支持 `cron` / `every` / `at`；`bot.db` 持久化 `scheduled_tasks` 与 `scheduled_task_runs`；内置 `schedule_task` 工具严格按当前 Bot 隔离并带防递归衍生守卫，配套完整 `/api/schedules/*` REST 接口；
  2. ✅ **独立 Worker 执行与强制主对话唤醒通知**：`SchedulerService` + `app.scheduled_run` 在独立后台 worker 会话执行（含 `runningRunId` 防重入锁与启动对账 `reconcileScheduledTasks`）；无论完成/失败/超时，强制通过 `type: 'input'` + `whenBusy: 'followUp'` + 幂等 `requestId: sched-notify:<runId>` 向所属 Bot 主对话写入结构化 `app.scheduled-report` 并唤醒 Bot 汇报；
  3. ✅ **Bot Chat 侧边栏与聊天流实时呈现**：SSE `schedule` 事件驱动右侧检查器 `ScheduledTasksSection`（实时状态、下次触发倒计时、上次结果、启停/立即运行/停止/新建编辑/历史日志 `ScheduleRunsDialog`）、聊天顶栏快捷胶囊、左侧 Bot 列表计数徽章及主对话 `scheduled-report` 报告卡片；13 条专属单测与端到端测试通过。

## 9. 插件系统 / MCP — 外部承接
- 需求：按需安装插件给 Bot 增加能力（如 web 搜索）。
- 现状：已有 `src/plugins/*`（coding / shell / web / memory / skills / todo / bot-comm / identity / security），插件清单见 `docs/plugins.json` 与 `src/domain/plugins.ts`。
- 方向：插件声明式加载 + 能力开关（全局/Bot 级），后续考虑兼容 MCP server。
- 状态：`外部承接`（用户定 2026-11-07，可能交给外部 agent 处理，本组不派发）

## 10. Bot 的记忆自动提炼（任务结束后）
- 现状：Bot **不会**自动把任务中学到的东西写进记忆 —— 记忆只在它主动调用 memory 工具时才落盘。上下文（entries）在 reset 后消失，仅靠 compaction 摘要保留。
- 后果：每个任务都像"从零开始"，重复踩同样的坑不会沉淀。
- 需求：任务完成时自动提炼一条记忆（平台触发，比提示词要求更可靠）。
- 设计要点：
  - 触发点：`assignment` 的 `report` 阶段，任务成功且耗时/复杂度超过阈值时。
  - 提炼内容：任务结论 + 踩过的坑 + 关键文件路径；限制字数，避免记忆膨胀。
  - 存储：`~/.pi-bot/bots/<id>/memory/`，走现有 memory store；写入后按需刷新快照（注意快照是冻结的，下一次 reset/压缩才进 prompt）。
  - 去重：同一主题的旧记忆要合并/覆盖，不能每次任务追加一条。
- 相关代码：`src/memory/distill.ts`、`src/memory/store.ts`、`src/runtime/assignment.ts`、`src/runtime/platform.ts`、`test/memory-distill.test.ts`、`docs/archive/memory_design.md`
- **设计参考**：先读 `NousResearch/hermes-agent` 的记忆机制（何时写、写什么、如何防膨胀、何时生效），按其思路设计，
  **不要做成每次追加一条**。架构师已出调研报告（任务 report 后短调用、只写 bot 作用域、同主题 replace、无工具调用跳过、不重冻快照）。
- 状态：`已完成`（D61 + D64，`app.memory.distill`：任务 `report` 成功收尾后异步无工具短调用；0 实质工具/失败任务/Bot 已主动写 `memory`/`autoReview=off` 前置跳过；只写 `bot` 作用域；默认配额提至 `bot: 4500 / user: 2500`，同主题单条 `replace` 合并、同模块多条 `archive_to_topic` 自动下沉至 L3 `topics/*.md`（`<!-- topics -->` 零配额索引）、≥80% 容量禁 `add`、拦截交付流水账，配套侧边栏 `MemoryManagerModal` 可视化管理与回滚）

---

## 11. 审批策略改成可配置（安全能力按 Bot / 全局设置）— 已完成（2026-11-07）
- 现状：能力决策原本硬编码在默认表中，无人值守时 `ask` 容易挂死任务。
- 实现：
  1. 全局设置「安全」Tab 上线，支持 9 项能力微调、高危命令列表编辑与预设模版；
  2. `bot.yaml` 支持安全规则覆盖；
  3. **无人值守模式（`unattended: true`）** 上线：自动将 `ask` 降级为阻断 `deny`，彻底解决夜间任务挂死问题。
- 状态：**已完成**（commit `f797f13` 已合入 master；后按 D65 极简化为三档预设并彻底移除无人值守与微调项）

---

## 全局变更实时刷新 —— 已做（D45）

- 服务端：`global` 事件（`{what, revision}`）+ 注入式发布点（store 的 `onChange` + settings 的 platform 包装），复用现有 `/api/events`（无参即全局流），未加 endpoint / 未加第二条连接。
- 前端：现有 SSE 连接上监听 `global`（250ms 去抖 → `loadBootstrap()`）与 `connected`（重连补偿，首条跳过）。
- 不做：按连接过滤、多标签页去重、弹窗冲突合并、skills/models/memory 的磁盘热同步（理由见 D45）。

## 架构路线（来自 2026-11-07 第二轮评审）

来源：`docs/archive/research/arch-review-raw.md`（原文）→ `docs/archive/architecture-roadmap.md`（整理稿）→ `docs/archive/decisions-history.md` D40 / D41。
**P0 里 ②启动对账（`72dbf95`）、③取消（`afffef0`）已落地；①④⑤ 见下。**

### P0（剩下两项，2–4 天）

1. **Work 聚合**（`work` 是聚合根，看板行只是投影）— **第 1 步（D48）**：`WorkService` 抽出
   `assignTask / messageTask / cancelTask / updateTaskProgress / tasks / reconcileBoardTasks / dispatchDepth`，
   `Platform` 只留一行委托（2031 → 1713 行），121 条测试逐条不变。**第 2 步已完成（D48 第 2 步）**：`assignment.ts`
   的四处方写入收敛成 Work 的转移方法（`markRunning / markSettled / markCancelled / markFailed`），位置与字段逐项不变；
   写入顺序（行 → `createTask` → 行 running → 卡片）、`depth`、`runtimeTaskId` 在 create 成功时才写，均已满足。
   **第 3 步已完成（D48 第 3 步）**：`assign:` / `report:` / `report-copy:` 收进 `src/runtime/work-ids.ts` 一处定义，
   `isHandoffRequest` 也走同一前缀常量；`grep` 证明 `src/` 里不再有手工拼的 requestId。
   `Platform.markInterruptedHandoffs` 的直写也已由 `WorkService.markInterrupted` 收编，`grep -rn "upsertTask({" src | grep -v work.ts` 为空。
   **P0-① 的三步到此结束**，下一步是 P1 的 worker 会话（`workerConversationId` 落在 Work 行上）。
   - 做什么：先建 Work（复用看板表补语义：`depth` 来自父 Work +1、`runtimeTaskId` 在 `createTask` 成功时写、`conversationId` 仍是执行 DM）；状态流转只由 Work 一处决定。
   - 依赖：无（其它 P0 项都已落地，不会被它挡住）。
   - 成本：1–2 天。风险：`assignTask` 的写入顺序（先建 Work 再 submit）。
   - 验收：看板 `depth` 由 Work 决定；第 4 跳被拒；无新增「harness 已终态、看板仍 running」。
2. **拆 `Platform` 为 `WorkService` + `ThreadQuery`**（行为不变）
   - 做什么：`WorkService`（assign / message / cancel / 对账）、`ThreadQuery`（transcript / topics / history）；`Platform` 只留 `start` + 装配；`server.ts` 路由签名不变。
   - 依赖：与 1 可同时做，但**不要和取消路径并行改同一函数**。
   - 成本：1–2 天。验收：现有 `test/*.test.ts` 全绿 + 两条 typecheck。

### P1（1–2 周）

3. **worker 会话（执行离开前台）** = 本文 §0 那一节
   - 做什么：`createConversation({ ownership: { kind:'task', taskId } })` + `background` 落在主人任务上；父 DM 只留 ack 与结果；`message_task` steer 到 `workerConversationId`；任务详情读 worker `entries()`；**回执保持 `input`**（D41 已撤回）。
   - 依赖：**P0-1（Work 字段）必须先有**，`workerConversationId` 才有地方写；D41 需先拍板。
   - 成本：1–2 周。验收：3 个长任务下父 DM ack 中位数 < 10 秒（N=3）、三个 worker 并行、父 DM `context()` 里没有工具输出、`report:<id>` 重放不产生第二条回执。

### P2（1 周，不含容器）

4. **audit 的 `initiator`**：`evaluateCall` 增加 `initiator: 'user' | 'work' | 'report'`（从当前 submission 的 entry.kind / requestId 前缀推导），写入 audit 一列；不改允许/询问/拒绝默认值。成本 1 天。
5. **shell 环境白名单 + worker `cwd` 锁定**在该 Bot 的 home（不继承整个 `process.env`）。成本 2–3 天。
6. **usage 按 Work 汇总**到看板已有的 `turns` / `cost` 列。成本 1–2 天。
   - 依赖：P1（否则隔离/归因的是整段 DM，分不清用户命令与任务命令）。容器 / gVisor 只在白名单不够时再开。

### 评审里「小时级」的三项（未排期）

- 记忆刷新点：用户消息不重冻，只在 `reset` / compaction / `PUT /memory` 重冻（Hermes 对照，§3.2）。→ **已并入下文「记忆增强（按 Hermes 对齐）」差距 b**，在这里不再单列。
- ~~chunks 保留上限，并接上已有的 `forgetConversation`~~ —— **已做（D43）**：`chunks` 每会话保留 `entry_id` 最大的 2000 条（`MemoryDb.pruneChunks`，FTS 同步删除），`bot.db` 的 `audit` 留 2000、终态 `approvals` 留 500（`pruneAudit` / `pruneTerminalApprovals`），统一在 `Platform.start()` 的 `applyRetention()` 里跑、失败只 warn；`runtime.db` 不裁（D43）。「接 `forgetConversation`」这一半作废：裁剪是"删最老的一批"，不是"删会话"。
- **待做**：`listTasks` 改成只读需要的窗口 —— 现在多处是"全表读再内存截断"（`limit: 500`）。
- ~~回执改 `write` + `narrate`~~ —— **D41 已撤回**（`write` 不唤醒，编排者会断流）。

## 合并回执（低成本，未排期）

- **做什么**：同一发起方在窗口期（建议 60–120 秒）内多个任务完成 → **合并成一条 `input`** 回执（`[任务 #a 完成] …\n[任务 #b 完成] …`），N 轮 → 1 轮。
- **动机**：每次回执轮 ≈ **3.5k–4k input tokens**，其中 **86% 是工具 schema（9,782 字符）**、回执正文只占 131 字符 —— 成本是**上下文重读**，不是正文长度，所以「写短」没用、**少开轮次**才有用；长会话线性放大（10 万 token 的 DM，每完成一个任务重读 10 万）。
- **触发条件**：等**实际痛了**再做（批量派活时轮次叠加成 N 轮）。现在优先 P0-1/P0-5。
- **不改 PRD**：PRD §7 的「reply 是 `input`，会唤醒 A」不变；合并只是把同一窗口内的多条合成一条，投递机制仍是一个 `input`。
- **依赖**：窗口/flush 需要一点调度（dirty timer 或看板扫描），最好和 **Work 聚合**（D40）一起做——回执天然属于 Work。
- **验收草案**：同一发起方 3 个任务在窗口内完成 → 只开 1 轮、收到 1 条含 3 个任务号的回执；窗口外的任务不受影响；`report:<id>` 幂等性不变。

## 记忆增强（按 Hermes 对齐）— 待做（2026-11-07）

> 用户 2026-11-07：「记忆那块按 hermes 增强」。依据：`docs/archive/research/arch-review-raw.md` §3.2、`docs/archive/memory_design.md`、D23（user 记忆全 Bot 共享）/ D37（派活前重冻）/ D43（chunks 每会话 2000）。
> **实测已回（Tester `#tmw5ufpgnskr`，2026-11-07，live 只读）**：架构师 `MEMORY.md` **0 字节 / `memory_events` 0 次**（四个 Bot 都有 memory 工具，它一次没调）；dev **13.6 小时**无新记忆（现存 8 条都是早期写的）；读取**完全无审计**；上下文层只剩 **8/127** 个任务可见、检索层跨压缩无损（这两条是设计代价，**不改**）。a、b 已有结论，见下。

| | Hermes | 我们已有 | 差距 |
|---|---|---|---|
| L1 记忆 | 两份**有上限**的文件（MEMORY 2200 / USER 1375），会话开始**冻进提示词**（为前缀缓存），写超**报错**逼模型自己合并 | `MEMORY_LIMITS`（user 2500 / bot 4500，`src/memory/store.ts`，D64）+ 冻结快照 `app.memory`（`plugins/memory.ts` 的 `frozen` 模式）+ D37 派活前重冻 + `archive_to_topic` 下沉 L3 | 见 b、d |
| L2 跨会话 | 靠 **session search**，不把旧转录塞进提示词 | `memory_search` → `chunks` + `chunks_fts`（FTS5 trigram） | 见 c |
| 学习循环 | 会话结束时才转 | 只在 Bot 主动调 `memory` 工具时落盘（TODO §10） | 见 e |

### a. `MEMORY.md` 根本没内容（**实测确认：架构师 0 条；dev 13.6h 空窗**）

- **目标**：任务跑完后，Bot 的 `MEMORY.md` 里真的留下可复用的经验（而不是永远空的）。
- **实测（`#tmw5ufpgnskr`）**：架构师 `MEMORY.md` **0 字节**、`memory_events` **0 次**；dev 的 8 条全是早期写的，之后 13.6 小时（期间踩了 SSE / 记忆 / 审批的坑）**一条没写**。
- **差距**：纪律只写在通用的 `<memory-guide>` section 里（「任务收尾最多写 1 条」），与「交报告」这个动作不相邻，模型收尾时不会回头翻那段。
- **已做（D46）**：在 `instructionsFor` 的「收尾给结论」之后加一行 `CLOSING_MEMORY_INSTRUCTION`（`threads.ts` 导出常量）——**先观察效果**，不改机制。
- **待验证**：上线后下一个任务的收尾是否真的写；配合读取审计（D46，`op='search'` 行）与 `memory_events` 的 `op='add'` 计数即可判定。
- **若仍不写**：退到平台侧步骤（任务收尾时由平台触发提炼，参考 §10）—— 1 天，与 §10 合并做。

### b. 写入时机：每条用户消息都重冻，与「整个会话冻结」的设计矛盾

- **目标**：快照冻结的目的（prompt 前缀缓存）不被自己的重冻打掉；同时"刚写的记忆下一句能看见"仍有明确答案。
- **现状**：`plugins/memory.ts:203` 注释写 *frozen when the thread was created … prompt stays byte-identical for the whole conversation*；但 `sendUserMessage` 每条都在 `platform.ts:518-527` 调 `refreshMemory`。两者互相矛盾。
- **差距**：每次用户发言 → 快照可能变化 → 系统提示变化 → 前缀缓存失效；而"冻结"的语义也变得不可描述（到底是会话级还是消息级）。
- **方案（候选，待拍板）**：用户消息**不**重冻；只在 `reset` / compaction / `PUT /memory` / **派活前（D37）** 重冻。本回合刚写的记忆靠工具返回值告诉模型（Hermes 也这么做）。
- **触发条件**：实测里能观察到"写了记忆但同一会话内看不见"或"每轮系统提示都变"。
- **实测更新**：比预想更靠前 —— 问题不是"重冻时机"，而是**根本没写入**（a 条：架构师 0 次、dev 13.6h 空窗），所以「重冻让新记忆下一句可见」这个能力当前没被用上。先做 a（D46 的提示词），再回头看 b。
- **已做（D47）**：`sendUserMessage` 不再重冻（前缀缓存优先）；重冻只剩 reset / compaction / 改设置或人设 / 用户改记忆 / 派活前（D37）。`plugins/memory.ts` 那句「整个会话冻结」已订正。测试：用户消息不重冻、`reset` 仍重冻。

### c. 检索窗口：超过 2000 条之后的老消息不可召回

- **目标**：长会话的早期内容"搜得到但不进提示词"这一条承诺在 D43 之后仍然成立。
- **现状**：D43 把 `chunks` 裁到每会话 2000 条（按 `entry_id`），更早的消息**搜不到**（正文仍在 `runtime.db`，只是没索引）。
- **差距**：超过 2000 条 entry 的会话，用户问"我们最开始怎么定的"时检索会静默落空 —— 现在没有任何提示。
- **核查方法**：实测里造一个 > 2000 条 entry 的会话，对第 1 条的内容做 `memory_search`。
- **触发条件**：有真实会话触到上限（或实测确认可达）。
- **已做（D47，第 ① 级）**：命中为空且该 Bot 有会话到上限时，`memory_search` 追加一句「更早的历史已不在检索窗口内（每会话保留最近 2000 条），需要时用 `session_read` 读原始记录」；命中非空不提。
- **仍待做（第 ② 级，2 天）**：按需回填 —— 空结果时临时扫 `runtime.db` 的 entries 补索引最近 N 条（现在不做：先把「知道自己在窗口外」这件事解决）。

### d. 前缀缓存：没有度量

- **目标**：知道"冻结"到底省了多少（否则上面 b 的取舍只能靠推理）。
- **现状**：没有任何 `cache_read_tokens` / 命中率统计；`usage` 只按 Work 汇总到看板（还要等 P2-6）。
- **差距**：无法回答"重冻一次损失多少 token"。
- **核查方法**：底座 `usage` 里若有缓存字段，先落一列到 audit/看板；否则先用「系统提示字节数 × 请求次数」估。
- **触发条件**：与 b 一起做（没有度量就无法验证 b 的效果）。
- **状态**：b 已按「用户消息不重冻」落地（D47），**但命中率仍没有度量** —— 仍待做。
- **预估成本**：1 天（取决于底座给不给缓存字段）。

### e. 是否引入 Hermes 式的「会话结束学习循环」

- **目标**：Bot 不靠"记得写"，而是在一段工作收尾时**自动**沉淀。
- **现状**：无。与 TODO §10「任务结束后自动提炼一条记忆」是同一件事，本条是它的 Hermes 依据来源。
- **差距**：现在完全依赖模型自觉。
- **触发条件**：a 的实测若证明"模型经常不写"，就做这个。
- **预估成本**：1–2 天（提炼 prompt + 去重/合并 + 上限保护）。**与 §10 合并做，不要分两次。**
- **状态**：`已完成`（D61，与 §10 合并落地：`src/memory/distill.ts` + `test/memory-distill.test.ts`）。

---

## Bot 间通信的记忆核查 — 待做（2026-11-07）

> 用户 2026-11-07：「各个 bot 通信的时候记忆核查优化」。目标：能回答"PM 发消息给别的 Bot 之后，双方各自记得什么、在哪个层看得见"。
> **实测已回（`#tmw5ufpgnskr`）**：第 1 条成立（接收方上下文 + 检索都可见）；第 2 条**确认是隔离、不是漏洞**（检索按 `bot_id` 过滤，PM 搜不到自己发出去的内容）；上下文层只剩 8/127 个任务可见、检索层跨压缩无损 —— 这两条是设计代价，**不改**。
> **读取审计已落地（D46）**：`memory_search` 每次写一行 `op='search'`（不记查询原文），所以「派活前查没查」现在可验证；第 1、4、5 条可直接用这张表复核。

| # | 条目 | 现象（代码推断） | 期望 | 核查方法 | 成本 |
|---|---|---|---|---|---|
| 1 | **接收方看得见** | 派发/消息写成目标 Bot DM 里的 entry（`bot_id = 目标`）→ 上下文层（`context()`）可见；`chunks` 按 `bot_id` 索引 → 检索层可搜 | 两层都成立；压缩后上下文里只剩摘要，**检索层仍在** | 目标 Bot 任务结束后：① 同会话 `memory_search` 搜派发原文；② 对比压缩前后 `context()` | 实测（只读） |
| 2 | **发送方记得自己说过什么** | PM 发出的内容写在**对方的** conversation 里，`chunks.bot_id = 对方` → PM 自己的 `memory_search` 按 `bot_id` 过滤，**可能搜不到自己发的话** | 需要明确：这是有意隔离，还是漏洞？（若 PM 需要，应让它写 bot 作用域记忆，而不是靠检索对方 DM） | PM 侧执行 `memory_search` 搜自己 30 分钟前发出的派发正文 | 0.5 天（设计决定 + 文档） |
| 3 | **派活前重冻（D37）三处是否都在** | `refreshBeforeDispatch` 在 `assignTask`(:1297) / `messageTask`(:1433) / `sendBotMessage`(:1623) 各一次，内部 `try/catch` 失败只 warn | 三条投递路径都覆盖；失败不阻断 | 单测已有（`test/memory-snapshot-dispatch.test.ts`，3 条）；再确认新增投递路径没有漏 | 已基本完成 |
| 4 | **跨 Bot 隔离** | `searchChunks` 带 `bot_id = ?` 过滤（`memory/db.ts:319/325/348`）；`memory` 工具的 scope 只到 `user` / `bot` | 一个 Bot 检索不到另一个 Bot 的 chunks | 双 Bot 实测：A 写入 → B 搜同一关键词 → 应为 0 命中 | 实测（只读） |
| 5 | **跨压缩 / 跨 reset** | compaction 后 `pi.compaction` entry 是摘要（进上下文），原 entry 仍在 `runtime.db` 且仍在 `chunks`（未裁） | 压缩只影响"提示词里有什么"，不影响"搜得到什么" | 实测量压缩前后同一个查询的命中数 | 实测（只读） |

**优化项（取决于上面的结论）**：
- 若第 2 条确认为"漏洞"：给派发方写一条 bot 作用域的短记忆（"我把 X 派给了 Y，任务 #id"），走现有 `memory` 工具路径，不新开机制。
- 若第 5 条显示压缩后检索也丢：检查 `chunks` 是否在 compaction 时被 `forgetConversation` 之类误删（当前没有）。

---

## Bot 模板系统 — 已完成（2026-11-07）

> 用户 2026-11-07：「bot 模板这块记到 todo」；同日又明确：「**模板只是方便用户不每次从头建，没有什么同步上游、覆盖之类的**」「从模板建 Bot 就等于复制副本，根本不需要记录上游」（→ D52 回滚了那套过度设计）。

**现状（调研时，2026-11-07 早些时候；已全部被下面 7 项改掉）**
- ~~内置模板**硬编码**在 `src/domain/templates.ts`（`BUILTIN_BOTS` 7 个：pm/dev/tester/reviewer/ops/researcher/assistant）~~ → 已搬成 `templates/bots/<id>/`。
- `PATHS.builtinTemplates`（`<data>/templates/builtin`）目录**存在但从未被写入**（`createBotFromTemplate` 还会先去那里找 SOUL，说明本来就打算让它有内容）。
- `saveAsTemplate` 写 `<data>/templates/bots/<id>/{bot.yaml,SOUL.md}`；`createBotFromTemplate` / `bootstrap.templates` 后端都在。
- **前端零使用**：`grep templates web/src` 只命中类型定义（`web/src/types/index.ts:245`）；`CreateBotModal` 只有 name/avatar/group；设置弹窗 7 个 tab 里没有模板。

**两个现存 bug（本期一起修）**
1. **静默覆盖**：`saveAsTemplate` 的 id = `slug(bot.name)`，同名 Bot 互相覆盖，无提示无备份（实测：连续两次 → 同一目录、SOUL 被替换）。
2. **id 冲突导致用户模板不可达**：内置 `dev` + 用户模板 `dev` 并存时 `findBotTemplate ?? findUserTemplate` 永远先命中内置 → 用户模板建不出来，且 UI 会出现两个 `dev`。

**本期 7 项**
1. ~~7 个内置模板搬成仓库目录~~ **已完成（D49）**：`templates/bots/<id>/{bot.yaml,SOUL.md}`，`BUILTIN_BOTS` 已删。
2. ~~`syncBuiltinTemplates()` + `<data>/templates/.seed.json`~~ **已完成（D49）**：只在缺失时写、跳过 `deleted`（tombstone）、不覆盖用户改过的副本；`deleteBuiltinTemplate` 在 store 上，5 条测试绿（`test/templates.test.ts`）。
3. ~~`listTemplates()` 读盘 + **复合 id**~~ **已完成（D50）**：`parseTemplateId` / `compositeTemplateId`，裸 id 一律报错（`ensureSeeded` 已改 `builtin:assistant`），返回 `{ id, source, … }`。
4. ~~API~~ **已完成（D50）**：四个路由都在，错误映射 400/404/409，`notify('settings')` 已接（409 那次不发）；同名保模板不再静默覆盖。
5. ~~设置弹窗第 8 个 tab~~ **已完成（D51）**：`TemplatesPanel` 两段列表，行尾「建 Bot」+ 重命名（仅用户）/ 删除（含 tombstone 说明与二次确认）。
6. ~~`CreateBotModal` 加模板下拉~~ **已完成（D51）**：默认「空白 Bot」，按 `builtin:`/`user:` 分组，预填 name/avatar，提交带复合 id；头像改过则建完补一次 PATCH。
7. ~~5 条测试~~ **已完成**：seed / tombstone / 命名空间 / 字段完好（D49，5 条）+ 复合 id 与四个 API（D50，7 条）+ 模板 UI 的纯函数（D51，5 条）；三条后端订正见 D51。

**复制字段（从模板建 Bot）**：复制 `title / avatar / thinkingLevel / plugins / security / soul`，`name` 由用户填。**不记录来源**（`BotConfig.template` 已删，D52）。**不复制** `model`（provider/凭据相关）、`overrides`、`concurrency` / `maxDepth`（走 `DEFAULTS`）、`approvalMode`、memory / skills / home（要复制请用**克隆**，`CloneBotModal` 已有）。`group` / `workspace` 由表单选，模板不带。

**二期（已划掉，不是待办）**：~~恢复出厂~~ ~~升级 diff 预览~~ ~~重新应用模板到已有 Bot~~ ~~导出/导入~~ ~~模板 `description` 可编辑~~。
**用户明确（2026-11-07）**：模板只做「建 Bot 的起点」，不做上游同步 / 覆盖提示 / 升级 diff，不要自己加需求（见 D52）。

**明确不做**：自动跟随模板更新（会静默改人设）；模板带 `model` / `group`；模板拷 memory / skills；本期做导出/导入；独立模板页面。

**与既有决策**：D22（无 team）——模板不带 group/team；D33/D34（技能是目录）——模板只带 plugins 白名单，**不**引用技能目录；D43（保留策略）——模板是文件，不进三个库；D45（全局事件）——模板变更走 `settings` 事件。

## 待决问题（需用户拍板）

以下问题在 2026-11-06 的删 team 与重构轮中被发现，**未擅自处理**，等用户决定。

1. **`sessionRead` 是否允许跨 Bot 读取**
   - 现状：仍限制"只能读自己或自己任务相关的会话"（`platform.ts` 的 `sessionRead`）。删 team 后，老任务的隐藏执行会话读不到内容。
   - 选项：A 保持现状（隐私优先）｜B 允许任意 Bot 读任意会话（协作优先）｜C 只放开"与自己有任务关系"的会话。
   - 状态：**已决（2026-11-06）** —— 选 A，保持限制。需要看别人会话时用 `send_message` 转问对方（`sendBotMessage` 走 `type:'input'`，会触发目标 Bot 跑一次），不要放开跨 Bot 读取。

2. **`ensureDmThread` 并发建出两个 dm**
   - 现状：先查后建、无锁无唯一键；用户发消息与两个 Bot 同时派活时，同一 Bot 可能出现两条 `kind:'dm'` 线程。
   - 选项：A 加唯一索引 + 冲突重试｜B 进程内互斥锁（单实例够用）｜C 维持现状（概率低）。
   - 状态：**已修（2026-11-06）** —— 选 B：`ThreadService.ensureDmThread` 进程内互斥（`dmInflight`，并发调用复用同一 dm），并在启动时归档历史重复 dm（只归档、不删会话数据）。

3. **重启后历史条目 `ts` 全部变成"现在"**
   - 成因：底座 `EntryRecord` 无时间戳，`entryTimes` 记的是"本进程首次看到"的时间 → 重启后 `memory_search` 的 `since` 与 `chunks.ts` 时间衰减失真。
   - 选项：A 用 `commitSeq`/会话 createdAt 估算｜B 忽略（接受失真）｜C 自己维护落库时间。
   - 状态：**已决（2026-11-07）** —— 选 C 的变体（`docs/archive/decisions-history.md` D28）：时间取写入侧 `data.at`，缺失即 0、不再记"本进程首次看到"；排序改用 `seq = Number(entry.id)`。它长出的一个回归（`memory_search` 的 `since` 会把无 `data.at` 的 assistant/tool chunk 全部过滤掉）已同轮修复：chunk 的 `ts` 改为**入索引时间**，回归测试 `test/memory-since.test.ts`。

4. **是否引入最小测试体系**
   - 现状：全仓 0 个测试文件。本轮"审批落库必然抛错"（`createApproval` 占位符不匹配）只能靠人肉发现。
   - 建议范围：只用 node:test + `PI_BOT_DATA=$(mktemp -d)`，覆盖 5 条关键路径（审批落库/订阅生命周期/索引 flush 与回填/迁移幂等/stop 关机顺序），**不做 E2E**。
   - 状态：**已完成（2026-11-06）** —— `npm test`（`tsx --test test/*.test.ts`），5 个文件 9 个用例，不引第三方框架、不做 E2E。

5. **`platform.ts` 是否继续拆（task-board.ts）**
   - 现状：1835 → 1216 行；剩余 `assignTask`/`messageTask`/`cancelTask`/`taskTranscript` 仍集中在一处。
   - 选项：A 再拆一个 `task-board.ts`（约 300 行，纯搬移）｜B 停在此处。

6. **`fs.read.outside` 是否恢复为 `ask`**
   - 现状：为无人值守改成 `deny`（tester/dev）。副作用：以后要读工作区外数据会被直接拒绝（需改走 API 或复制到 `scratch/`）。
   - 选项：A 保持 `deny`｜B 恢复 `ask`（有人值守时更安全）｜C 按 TODO #11 做成可配置项后再定。
   - 状态：**已恢复 `ask`（2026-11-06）** —— 选 B，tester/dev 的 `fs.read.outside` 已改回 `ask`；长期仍建议按 TODO #11 做成可配置项。

7. **`plugins/bot-comm.ts:78` 的 `ctx` 未使用**
   - 低优先，`--noUnusedParameters` 唯一残留；确认是预留参数还是应删。

---

## 运维现状（重要）

具体部署（代码目录、数据目录、端口、服务名、升级方式、自动重启）见仓库根 `AGENTS.local.md`（不入库，模板 `AGENTS.local.example.md`）。通用规则：

- 生产目录只读，必须 `git status` 干净；开发在独立工作区进行，禁止在生产目录改代码、跑 `build:web` 或重启服务。
- 改动先在本地 `npm run check`（至少 `typecheck` + `check:web`）通过再提交。验证构建用 `check:web`，不要拿 `npm run build:web` 当检查。生产只从已发布的提交启动。
- **Agent 不得自行升级或重启生产**；升级由运维者按 `AGENTS.local.md` 执行。
- 教训：**未提交的半成品代码曾把运行中的实例打挂**（`platform.ts` 用了不存在的 `harness.submissionByRequest`）。

## 看板 TODO / DOING / DONE + `waitingOn`（**暂缓**，用户 2026-11-07 决定先不做）
- 想法：看板行从现在的 `queued/running/completed/failed/cancelled/timeout` 收敛成三态，并给"在等谁"一个显式字段。
- 为什么缓：现行状态机已经够用（D48 把行写入收口到 Work，状态语义在 `docs/archive/architecture-roadmap.md` 有记录），
  改三态会牵动前端看板、`reconcileBoardTasks` 和全部转移方法，收益是"好看一点"。等有真实需求（例如面板要显示阻塞原因）再动。

## 压缩分隔线刷新后看不见（优先级低，未做）
- 现象：压缩完成后刷新页面，聊天里看不到那条压缩分隔线，看起来像"历史凭空少了"。
- 已确认不是数据问题：分隔线在 500 条窗口内，`anchorSeq` 也对，只是视口默认在底部，而那条线在 300+ 条之前。
- 可选做法：① 视口上方吸顶一个「此处以上已压缩」的提示条；② 压缩后只显示新内容（分隔线以上折叠成一条可展开的摘要）。
- 为什么缓：不影响正确性，属于"读起来有点困惑"的体验问题；等聊天窗口做分页/懒加载时一起处理更省事。

## 平台健壮性（来自豆见团队实测，2026-11-10）

另一个团队（豆见）在真机上踩到的三条平台级问题，**最初只记录、不实现**（2026-11-10）。共同背景：一次事故里某个 Bot 的脚本 busy-spin，4 个 node 进程各占 1 核烧了 **1 小时 25 分钟**，全程没有任何告警，机器 load average 到 **11**。这四条都属于「客户脚本自身也有责任，但兜底是平台的事」。#1 与 #2 的进程组部分已在 R-a 落地（见各条的「已做 / 更正」），其余仍待排期。

1. **`bash` / `remote_bash` 没有默认超时**
   - 现象：`timeout` 是可选参数，不填就一直等；脚本 busy-spin 时工具调用永不返回，Bot 那一轮既不结束也不报错。
   - 影响：一个坏脚本能吃掉整轮（以及它占的并发配额），且没有任何可见信号——上面那 1h25min 就是这么烧的。
   - 建议方向：默认超时（如 10 分钟）+ 每个 Bot / 每次调用可配 + 超时返回**明确错误**（写清「超时被杀」，不要伪装成空输出）。
   - 优先级：**P0**（唯一一条能单方面拖死整机的）。
   - **已做（R-a，2026-11-11）**：设置项 `tools.bashTimeoutSec`（默认 600s，可按 Bot 覆盖，1–86400）在模型没传 `timeout` 时生效；超时文案「超时 600s，已终止进程组」写明谁杀了什么（`remote_bash` 带 `[ssh:<machine>]` 前缀）。长任务必须自己传 `timeout`。

2. **工具超时 / 取消时连子进程组一起杀**
   - 原描述（作废）：「现在的超时与取消只终止 `sh -c` 那一层，脚本 fork 出来的孙进程会活下来继续跑」。
   - **更正（R-a，2026-11-11，读代码 + 实测）**：这条对 pi-durable **1.5.0 不成立**。`NodeExecutionEnv` 已经以 `detached: true` 建独立进程组（`dist/env/node.js:744`），超时/取消/`cleanup()` 都走 `killProcessTree()` → `process.kill(-pid, 'SIGKILL')`（`dist/env/node.js:216-239`）；pi-env 的 daemon 同样「每个命令一个新 session（进程组），timeout/abort/cleanup 用 SIGKILL 杀整组」（`pi-env/docs/semantics.md` §Commands）。`test/bash-timeout.test.ts` 把这两条当**回归保护**盯着（超时、中止两种情况下 `pgrep -f 'sleep …'` 都为空）。
   - **真正缺的**是默认超时（第 1 条），没超时就永远没有触发杀组的时机——已在 R-a 补上。
   - **杀不到的那部分**：命令自己主动脱组的进程（`setsid`、`nohup … &`、双重 fork 守护化）不在这个进程组里，**任何基于进程组的方案都杀不到**。只能在启动时用资源上限兜底（`ulimit -u` 限进程数 / `ulimit -t` 限 CPU，见第 4 条与 C5-3）；这一个 PR 不做。
   - 优先级：**P0 → 已完成（进程组部分不需要写代码）**；剩 `ulimit 兜底` 随第 4 条走。

3. **后台单轮长时间无输出要有告警**
   - 现象：worker 轮次卡住（等一个永不返回的工具、等模型、死循环）时平台完全静默，只有人肉发现。
   - 影响：任务挂到墙钟超时才收场，发起方和用户都白等；期间配额一直被占。
   - 建议方向：worker 轮次记「最后活动时间」（工具调用 / 输出 / commit 都算活动），定时巡检超过 N 分钟无活动就推一条提醒到**所属 Bot 的 DM**（而不是只写日志）。
   - 优先级：**P1**（观测，不改变正确性，但决定了下次能不能 5 分钟内发现）。

4. **（可选）单 Bot 资源上限**
   - 现象：单个 Bot 可以同时开任意多进程 / 吃满所有核。
   - 影响：一个 Bot 拖死整机（那次 load average 11），同机其它 Bot 一起变慢。
   - 建议方向：按 Bot 限 CPU 份额与并发进程数（cgroup / `ulimit` / 进程计数三选一，先量再定）。
   - 优先级：**P2**（要引入系统级资源管理，成本最高；第 1、2 条落地后大部分场景已被兜住）。
