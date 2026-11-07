# TODO / 路线图

> 用户提出的待办，按提出顺序记录。状态：`待做` / `进行中` / `待评审` / `已完成`。

## 执行顺序（用户确认，2026-11-06）

1. 当前批次：输入框卡顿（#5）、Bot 间消息弹窗（#0 的一部分）、队列来源区分
2. **#4 上下文用量圆环**（用户要求提前，改动小、可见）
3. 设置接线（schema → API → tab UI → 压缩简化 → 模型收敛）
4. ✅ 已完成的清理项：原「team 删除 P1–P5」——team 概念已整体删除（后端 + 前端，见 `DECISIONS.md` D22–D24）
5. #0 后台 subagent（串行 → 后台 → 自主判定）
6. #8 定时任务（用户标注非常重要，但不插队）
7. 其余（#1 #2 #3 #6 #7 #9）按需插入

## 0. Bot 对话的后台 subagent（进行中）
- 目标：Bot 收到消息 → 立即 ack（"正在处理"）→ 实际工作交给 `background: true` 的子会话 → reporter 投回结果。
- 前置：M1（任务改在 Bot 自己的会话执行）已完成；M2 前端渲染；M3 后台任务。
- 参考：`docs/prd-bot-messaging.md` §8、§14.4（anchor / worker / reporter 三角色）。
- 状态：`进行中`
- = **roadmap P1（worker 会话）**，同一件事的两个说法（见 `docs/architecture-roadmap.md` §4 P1、D40）

## 1. 侧边栏改为不脱离文档流
- 现状：`Sidebar` 是 `fixed`（移动端抽屉）/ `md:static`，桌面端占位但交互上仍像浮层。
- 期望：桌面端把它做成**占据内容区域的常驻栏**（不覆盖内容、可一直开着），移动端仍保持抽屉。
- 涉及：`web/src/components/Sidebar.tsx`（`aside` 的 `fixed inset-y-0` / `md:static`）、`web/src/App.tsx` 布局容器。
- 状态：`待做`

## 2. 侧边栏的"协作任务"改造成 TODO 面板
- 现状：`RightTaskPanel` + 侧边栏任务列表，信息重复且用处不大。
- 期望：换成一个需要用户处理的 TODO 面板（待办事项），先确认底座是否已有 task 列表能力可复用。
- 调研点：`harness.watchTaskGraph(context)`（README §Task Graph）、我们自己的 `bot.db` tasks 表、是否要引入独立的 todo store。
- 状态：`待做`

## 3. 思考（thinking）的展示开关
- 需求：全局设置 + Bot 级设置里，各有一个"是否显示思考过程"与"思考 UI 如何展示"的开关。
- 依赖：设置分层（`src/domain/settings.ts` SETTINGS 注册表）已就绪，加 spec 即可；thinking 内容目前在 `liveState.partial` / entry 里。
- 状态：`待做`

## 4. Chat 显示上下文用量（圆环）
- 需求：聊天窗口显示当前上下文大小 / 已用比例，用**圆环图**表示，hover 显示文字版百分比与具体 token 数。
- 数据来源：`pi.usage`（usage/spend）与模型 `contextWindow`（`/api/models` 已暴露 `contextWindow`），当前 compaction 阈值也在设置里。
- 状态：`待做`

## 5. 聊天输入框打字卡顿（性能）
- 现象：用户在 chat 输入框打字明显卡顿。
- 排查方向：`ChatArea` 输入框受 `entries` / `liveState` 高频更新影响而重渲染（每次 SSE 增量都重渲整棵树）；`handleTextareaChange` 每次改 `height` 触发重排；长会话下 `entries.map` 无虚拟化。
- 初步方案：输入框拆成独立组件 + `React.memo`；textarea 高度调整改 `requestAnimationFrame`；长列表虚拟化或分段渲染。
- 状态：`待做`

## 6. 服务端压缩/裁剪图片
- 现状：客户端降采样（webp/jpeg 候选、压不小回退原图），服务端仅做 2000px 硬拒绝。
- 需求：服务端用 `sharp` 兜底压缩/裁剪，覆盖非浏览器入口，并剥 EXIF。
- 决策记录：`docs/DECISIONS.md` D10（客户端回退原图 + 服务端 sharp 兜底，sharp 尚未实现）。
- 状态：`待做`

## 7. Bot 的内置能力提示词（capability prompt）
- 问题：Bot 不知道自己有哪些能力（创建 Bot、派活、改动设置等），也不会主动告诉用户。
- 需求：一套内置提示词，声明"你有什么工具/能做什么"，并随功能演进维护。
- 设计要点：
  - 与工具注册表联动，**自动生成**能力清单，避免手写提示词漂移。
  - 新增/修改功能时，提示词自动跟随（或在 CI 里检查提示词与工具列表是否一致）。
  - `AGENTS.md` 增加一条：新增工具必须同时更新能力提示词来源。
- 状态：`待做`

## 8. 定时任务（高优先级）
- 需求：Bot 能按 cron/间隔执行任务（例如每天检查部署、定时汇报）。
- 可行性：pi-durable 有 durable task 与 `setTimer`（`runtime.setTimer`），日志式持久化可跨重启；需要定义调度器（单进程内 tick + 持久化 next-run）。
- 注意：与后台 subagent（#0）共用任务基础设施；重启后必须恢复调度。
- 状态：`待做`（用户标注"非常非常重要"）

## 9. 插件系统 / MCP
- 需求：按需安装插件给 Bot 增加能力（如 web 搜索）。
- 现状：已有 `src/plugins/*`（coding / shell / web / memory / skills / todo / bot-comm / identity / security），插件清单见 `docs/plugins.json` 与 `src/domain/plugins.ts`。
- 方向：插件声明式加载 + 能力开关（全局/Bot 级），后续考虑兼容 MCP server。
- 状态：`待做`

## 10. Bot 的记忆自动提炼（任务结束后）
- 现状：Bot **不会**自动把任务中学到的东西写进记忆 —— 记忆只在它主动调用 memory 工具时才落盘。上下文（entries）在 reset 后消失，仅靠 compaction 摘要保留。
- 后果：每个任务都像"从零开始"，重复踩同样的坑不会沉淀。
- 需求：任务完成时自动提炼一条记忆（平台触发，比提示词要求更可靠）。
- 设计要点：
  - 触发点：`assignment` 的 `report` 阶段，任务成功且耗时/复杂度超过阈值时。
  - 提炼内容：任务结论 + 踩过的坑 + 关键文件路径；限制字数，避免记忆膨胀。
  - 存储：`~/.pi-bot/bots/<id>/memory/`，走现有 memory store；写入后按需刷新快照（注意快照是冻结的，下一次 reset/压缩才进 prompt）。
  - 去重：同一主题的旧记忆要合并/覆盖，不能每次任务追加一条。
- 相关代码：`src/memory/store.ts`、`src/runtime/assignment.ts`、`docs/memory_design.md`
- 状态：`待做`

---

## 11. 审批策略改成可配置（安全能力按 Bot / 全局设置）
- 现状：能力决策写死在 `src/domain/security.ts` 的默认表里（如 `fs.read.outside: 'ask'`、`shell: 'ask'`），只有 `bot.yaml` 的 `security.rules` 能逐 Bot 覆盖，界面上没有入口。
- 实际踩到的问题：无人值守（用户离开/夜里跑任务）时 `ask` 等于"静默挂死" —— 审批卡片没人点，任务等到超时才失败，还可能重复重试。当时只能手工把 tester/dev 的 `fs.read.outside` 改成 `deny` 应急。
- 需求：把每个能力的决策做成**可配置**：
  - 全局默认（`settings.yaml` 新设置项，或在「安全」tab 里按能力列出 dropdown：allow / ask / deny）
  - Bot 级覆盖（`bot.yaml` 的 `security.rules`，界面上可编辑）
  - 额外需要一个「无人值守模式」开关：打开后所有 `ask` 降级为 `deny`（或按配置批量降级），避免挂死。
- 相关代码：`src/domain/security.ts`（`CAPABILITIES` / 默认表）、`src/domain/settings.ts`（新增设置项）、`src/components/SettingsModal.tsx`（安全 tab 目前是「即将上线」占位）、`EditBotModal.tsx`（安全规则编辑）。
- 状态：`待做`

---

## 全局变更实时刷新 —— 已做（D45）

- 服务端：`global` 事件（`{what, revision}`）+ 注入式发布点（store 的 `onChange` + settings 的 platform 包装），复用现有 `/api/events`（无参即全局流），未加 endpoint / 未加第二条连接。
- 前端：现有 SSE 连接上监听 `global`（250ms 去抖 → `loadBootstrap()`）与 `connected`（重连补偿，首条跳过）。
- 不做：按连接过滤、多标签页去重、弹窗冲突合并、skills/models/memory 的磁盘热同步（理由见 D45）。

## 架构路线（来自 2026-11-07 第二轮评审）

来源：`docs/research/arch-review-raw.md`（原文）→ `docs/architecture-roadmap.md`（整理稿）→ `DECISIONS.md` D40 / D41。
**P0 里 ②启动对账（`72dbf95`）、③取消（`afffef0`）已落地；①④⑤ 见下。**

### P0（剩下两项，2–4 天）

1. **Work 聚合**（`work` 是聚合根，看板行只是投影）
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

- 记忆刷新点：用户消息不重冻，只在 `reset` / compaction / `PUT /memory` 重冻（Hermes 对照，§3.2）。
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
   - 状态：**已决（2026-11-07）** —— 选 C 的变体（`DECISIONS.md` D28）：时间取写入侧 `data.at`，缺失即 0、不再记"本进程首次看到"；排序改用 `seq = Number(entry.id)`。它长出的一个回归（`memory_search` 的 `since` 会把无 `data.at` 的 assistant/tool chunk 全部过滤掉）已同轮修复：chunk 的 `ts` 改为**入索引时间**，回归测试 `test/memory-since.test.ts`。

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

- **live 实例**：`/Users/duwei/MyProject/pi-bot-master-run`（commit `89659f9`），端口 **3210**，数据 `~/.pi-bot`。
- **开发工作区**：`/Users/duwei/MyProject/pi-bot`（本仓库），改动完成并 push 后，需要在 live 目录 `git pull` + `npm run build:web` + 重启才能生效。
- 教训：**未提交的半成品代码曾把 live 打挂**（`platform.ts` 用了不存在的 `harness.submissionByRequest`）。今后：改动先在本地 `npm run typecheck` 通过再提交；live 只从已提交的 commit 启动。
