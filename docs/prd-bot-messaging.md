# PRD：Bot 间消息与工作会话模型

> 状态：草案 v2（已按 Dev review 修订，见 §14 修订记录）
> 相关文档：`docs/archive/session-model-design.md`（早期调研，部分结论已被本文取代）
> 关联提交：`c732a9e`（结构化 entry 第一批）、M1 任务改造
> ⚠️ 2026-11-10 D131：§7、§8、§14.4、§14.4.1 描述的是协作 v2 之前的生命周期（DM 直跑、`continue_in_background`、`finish_task`、`awaiting`）。这几节的现行事实来源是 [`docs/bot-collaboration-v2.md`](bot-collaboration-v2.md)。下面保留原文，不静默删除。其余章节仍以本文为准。

---

## 1. 问题

当前实现里存在三个让产品"不成立"的问题：

1. **被派活的 Bot 的聊天窗口是空的。** 每个任务都在一个独立的 `kind:'task'` 会话里执行，用户点开 Dev 只能看到一个空对话 + 最近任务列表。Bot 在用户眼里不像"有对话的实体"，更像一个任务执行槽。
2. **Bot 间消息靠文本推断。** 早期用 `→ dev：标题（任务 #id）` 这类文本 + 前端正则判断"发给谁"，已两次产生错误文案（「未知智能体」「协作智能体」）。
3. **串行阻塞。** 一旦任务改在 Bot 自己的会话里执行（见 §4），同一 Bot 同时只能干一件事，长任务会把后续请求堵住。

## 2. 目标

1. **一个 Bot = 一个对话。** 用户点开任意 Bot，看到的是它的完整工作现场：收到的消息、它做的事、它发出的消息。
2. **Bot 间消息是一等公民。** 发送方与接收方都能在各自对话里看到这次交互，语义由结构化数据表达，不依赖文本解析。
3. **不阻塞。** 复杂任务不占用 Bot 的"前台"；多个 Bot 同时找它时不排队干等。
4. **尽量少改底座。** 一律映射到 pi-durable 的 conversation / entry / task 既有语义。

## 3. 非目标

- 不做多会话管理（一个 Bot 只有一个 chat 会话；「新话题」= `reset()` 清上下文，历史仍可回看）。
- 不把 `task` 会话暴露成可切换窗口。
- 不在本期做"跨 Bot 群聊"或"多方会话"。
- 不做 Bot 自主决定"要不要回复"（收到消息必处理）。

## 4. 核心概念

| 概念 | 定义 |
|---|---|
| **Bot 的 chat 会话** | 每个 Bot 唯一的一段 conversation（`kind:'dm'`）。用户与它对话、它与其他 Bot 收发消息、它的工作输出，全部发生在这里。 |
| **消息（bot-message）** | Bot 之间的一次交互，分 `request`（发起）与 `reply`（回复）。它是一条 entry，模型看纯文本，界面看结构化字段。 |
| **工作（run）** | 会话收到一条输入后启动的一次模型执行。同一会话同一时刻只有一个 run；后续输入进 `pi.inbox` 队列。 |
| **后台工作（background）** | 由 `background: true` 任务拥有的子会话，父会话不因它而忙。 |
| **子 agent** | Bot 自己创建的后台子会话，用于长任务，完成后结果投回父会话。 |

## 5. 交互规格

### 5.1 双方视角

A 给 B 发消息（含派任务）：

| 侧 | 展示 | 内容 |
|---|---|---|
| A（发送方） | 一行 `已发消息给 B` | 默认不展开；可点击回看全文 |
| B（接收方） | 一行 `收到 A 的消息` | **默认不展开**，点击展开原文 |

B 回复 A：

| 侧 | 展示 | 内容 |
|---|---|---|
| B（发送方） | 一行 `已回复 A` | 可点击回看 |
| A（接收方） | 一行 `收到 B 的消息` | **默认不展开**，点击展开 |

### 5.2 接收方随后发生什么

1. "收到消息"这一行本身是一个事件标记，**不是**用户消息气泡。
2. 随后 B 在该会话内开始工作，其输出（助手文本、工具执行）**正常铺开在对话流里**。
3. 工作结束 → 向发起方投递 `reply`；B 侧同时出现一行 `已回复 A`。

即：**接收消息 = 触发一次工作；工作过程长在接收方自己的对话里。**

### 5.3 与用户消息的区别

| | 用户发来的消息 | Bot 发来的消息 |
|---|---|---|
| 展示 | 头像 + 气泡，内容直接可见 | 一行「收到 X 的消息」，内容折叠 |
| 对模型 | 同样是 user 输入 | 同样是 user 输入 |
| 是否触发 run | 是 | 是 |

即：**入口语义相同，只有展示方式不同。**

## 6. 数据契约

### 6.1 Entry kinds

```ts
// 用户消息（含附件）
{ kind: 'app.chat', data: { author: 'user', text: string, attachments?: ThreadAttachment[] } }

// Bot 间消息
{
  kind: 'app.bot-message',
  data: {
    from: string;            // botId
    to: string;              // botId
    text: string;            // 纯正文（不含任何前缀）
    direction: 'request' | 'reply';
    taskId?: string;         // board 任务 id（t...）
  }
}

// 任务派发卡片（发送方视图，供点开任务详情）
// ⚠️ status 是写入时快照，会过期；UI 必须用 tasks 列表里的实时状态覆盖
{ kind: 'app.task-card', data: { taskId, to, title, status } }

// 上下文重置分隔线（由 pi.reset 映射）
```

映射规则（`platform.toThreadEntry`）：

- `app.chat` → `role:'user'`
- `app.bot-message` → `role:'bot-message'`，透出 `from/to/direction/taskId`
- `app.task-card` → `role:'task-card'`，透出 `taskId/to/status`
- `pi.reset` → `role:'divider'`
- `app.note` → `role:'note'`（`level`/`proposalId` 目前被丢弃，已知）

> ⚠️ **`ThreadEntry.taskId` 是 runtime task id（`byTaskId`），不是 board 的 `t...` id。**
> M1 之后目标 Bot 的 DM 里每条 entry 都带 runtime id，前端 `findTaskForEntry` 映射不到 board 行。
> 必须建立 board ↔ runtime 双向映射（见 §14.2）。

### 6.2 模型可见内容

- 请求方向：`content` = 消息正文（或任务 spec）。**不含** `[来自 X 的消息]` 前缀时，模型不知道发送方；本期约定：任意 Bot 都可以给任意 Bot 派活（见 D22），来源已在任务上下文（`fromBotId`）中给出，故不加前缀。
- 回复方向：`content` = 结果摘要（原始回答文本）。

> 待定：是否需要统一加 `[来自 <bot> 的消息]` 前缀。见 §12 Q3。

## 7. 生命周期（已按实现校正）

> ⚠️ 已被 2026-11-10 D131 / `docs/bot-collaboration-v2.md` 取代。下面是 v2 之前的生命周期，保留作历史。

> 回执行为（2026-11-07 实测，D41 已撤回，结论不变）：A 侧是 **`input`** —— A 空闲时立即开一轮；A 忙时按 `followUp`
> **排到本轮结束后**再开一轮，**不会插入当前轮**。B 侧同时写一条 `write`（只记账、不唤醒、不进模型上下文）。

```
A.assign_task(B, spec)
   │
   ├─ 1) 写 board 行（status=queued/running）
   ├─ 2) A 会话写入 app.task-card{taskId, to, title, status}
   └─ 3) 启动 app.assignment durable task
          │
          ├─ open:   ensureDmThread(B) → 记录 board.conversationId = B 的 dm
          ├─ run:    向 B 的 dm 提交输入
          │            entry=app.bot-message{request, from=A, to=B, taskId}
          │            whenBusy='followUp'（DM 忙则排队）
          │            requestId=`assign:<taskId>`（重放幂等）
          │            等待 settle（受任务墙钟约束）
          └─ report: board 写 runtimeTaskId / result / completedAt
                     向 A 的 dm 提交 app.bot-message{reply, from=B, to=A, taskId}
                     + 向 B 自己的 dm 写一条同样的 app.bot-message{reply}，用 `write`（只记账：
                       不唤醒模型、不进 context）—— **报告的 reply entry 双方各写一条**
                     （注意：A 侧仍是 **input**，会唤醒 A 跑一轮；D41 未通过前不动发起方的 input）
```

**状态与失败语义**：

| 结果 | board 状态 | 是否投递 reply |
|---|---|---|
| 正常完成 | `completed` | ✅ 摘要 |
| 超时 | `timeout` | ✅ 说明超时 |
| 模型报错 / `turn_limit` | `failed` | ✅ 说明原因 |
| 会话被 `reset` 打断 | `failed`（原因：被 reset） | ✅ 说明 |
| 用户 `cancel_task` | `cancelled` | 走 abort handler 写 `app.note`，**不经 report** |

**硬约束（M1 修复项）**：
- 单任务超时/取消**不得 abort 共享 DM**，只能用 `submission.abort()` 撤排队项；已开始执行的 run 允许跑完（结果无人消费）。
- `cancel` 的语义是**止损**，不是撤销：已 placed 的输入无法撤回。

## 8. 并发与阻塞策略（三阶段演进）

> ⚠️ 已被 2026-11-10 D131 / `docs/bot-collaboration-v2.md` 取代。工单一律在工单会话里执行，分身走 `spawn_subagent`。下面保留原文。

| 阶段 | 做法 | 效果 | 代价 |
|---|---|---|---|
| **① 串行**（本期） | 任务直接投递到 B 的 chat | B 有真实对话；并发退化为会话内排队 | 长任务阻塞后续请求 |
| **② 后台任务** | B 收到后立即 ack（`正在处理`），把实际工作交给 `background:true` 的子会话；完成后 reporter 投回 | 前台 run 从"几分钟~2 小时"缩短到"几秒" | 多一跳延迟；需要幂等（`requestId`） |
| **③ 子 agent** | B 自主判断长任务并派子 agent；判定顺序：显式标记 → 启发式（spec 长度/关键词/历史耗时）→ 模型判断 | 长任务并行 | 模型判断不可靠需兜底；UI 需要嵌套展示 |

**串行可接受的前提**：③ 上线前，靠"多派几个 Bot"分散压力。实测单任务通常秒级到分钟级。

## 9. UI 规格

### 9.1 渲染

| role | 渲染 |
|---|---|
| `bot-message`（request，我方发出） | 一行 `已发消息给 <name>`，可点击展开 `text` |
| `bot-message`（request，收到） | 一行 `收到 <name> 的消息`，**默认折叠**，点击展开 |
| `bot-message`（reply，收到） | 一行 `收到 <name> 的消息`，默认折叠 |
| `bot-message`（reply，我方发出） | 一行 `已回复 <name>`，可点击展开 |
| `task-card` | 标题 + 状态徽标；点击打开任务详情；找不到任务时不可点 |
| `divider` | 水平线 + 居中说明文字 |

- 名字解析：`allBots.find(id)`；解析不到**直接显示 id**，禁止编造（如「未知智能体」「协作智能体」）。
- 展开内容：`whitespace-pre-wrap`，最大高度 60vh，内部滚动。
- 折叠阈值：**本期不设**（整条内容折叠/展开，不做行数截断）。若后续发现长 spec 影响阅读，再加"超过 12 行折叠"。

### 9.2 空态

Bot 从未有过消息时：一行说明「这是与 X 的对话，还没有消息」+ 最近协作任务列表（最多 5 条，点击查看详情）。**该列表只是兜底**，正常情况下对话流本身已足够说明它的工作。

### 9.3 可观测性

顶部栏显示当前 run 的工具轮次 `⚡ turns/maxTurns`（仅 running 时），≥80% 变黄。

## 10. 边界情况

| 场景 | 期望行为 |
|---|---|
| B 正在工作时 A 又发消息 | 入 `pi.inbox` 队列（`whenBusy: followUp`），当前 run 结束后依序处理 |
| A 想立刻改主意 | `steer`：在当前工具轮结束后插入 |
| B 崩溃/进程重启 | 任务由 durable task 重放；`requestId` 保证不重复投递 |
| 任务超时（默认 180 分钟） | abort 会话当前 run，向 A 投递失败 reply，board 置 `timeout` |
| 用户取消任务 | `cancel_task`；向 A 投递取消 reply |
| 消息发送方 Bot 被删除 | 名字显示 id；reply 仍投递到原会话（若存在） |
| `reset` 后 | 模型看不到旧上下文；聊天窗口只留当前话题（reset 那条 entry 是窗口起点，但主窗口不画它——divider 只在 `app.compaction` 时渲染），旧话题从侧边栏「话题」列表点开，在只读视图里看（见 D25）。**压缩不影响主窗口的可见范围**：压缩只缩短模型上下文，压缩前的消息照常显示（见 D39） |
| 同一 Bot 被多个 Bot 同时派活 | 依次排队；② 上线后应变为"快速 ack + 后台并行" |

## 11. 里程碑与验收

| 里程碑 | 内容 | 验收标准 |
|---|---|---|
| **M1** | 任务改在 Bot 自己的 chat 会话执行 | 派活后 Dev 窗口出现「收到 PM 的消息」+ 它的工作输出 + 「已回复 PM」；PM 窗口出现「收到 Dev 的消息」 |
| **M2** | 前端渲染规格落地（§9.1） | Tester 在真实浏览器断言四类文案、默认折叠、点击展开、无编造名字 |
| **M3** | 后台任务 + ack | B 侧 run 时长 P50 < 10s；同时 3 个请求时，ack 全部在 10s 内出现 |
| **M4** | 子 agent | 长任务（spec > 2k 字 或 命中关键词）自动转后台；结果回投；UI 可展开子会话 |
| **M5** | 话题分段 + 只读历史视图 | 侧边栏按 reset 分段列出话题（时间/条数/首句）；点开进入只读视图（移动端全屏覆盖 + 关闭按钮）；主窗口只显示当前话题 |

## 12. 待定问题

1. **`app.task-card` 与 `app.bot-message(request)` 是否重复？** 派活时两者都写会让 A 侧出现两行。倾向：派活只写 `task-card`（含标题与状态），不写 request；`send_message` 才写 request。
2. **回复内容是否包含完整答案？** 若答案很长，A 侧折叠行展开后会很占空间。倾向：完整保留，靠折叠控制。
3. **模型是否应知道发送方？** 倾向：任务路径不加前缀；`send_message` 路径加 `[来自 X 的消息]`，两者语义不同。
4. **`kind:'task'` 的历史会话如何处理？** 倾向：保留只读可查，不迁移、不合并，逐步退出新流程。
5. **子 agent 的结果投回后，父 Bot 是否要"再说一句"？** 倾向：要（否则父会话里只有一个结果条目，缺少上下文衔接）。

## 13. 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 单会话上下文累积 | 长跑后频繁压缩，甚至影响回答质量 | 已有压缩；配合话题分段（M5） |
| 串行阻塞 | 长任务堵住后续请求 | M3 后台任务 |
| 答案提取取错（拿到上一轮回复） | 回复给发起方错误内容 | 提交前记录 entry 位置，只取其后内容；M1 验收必须覆盖 |
| 子 agent 判断失误 | 该后台的没后台 / 不该后台的乱开 | §8 判定顺序，显式信号优先 |
| 旧数据/旧 entry 混用 | 出现两种渲染风格并存 | 兼容只读，不做迁移 |

---

## 14. Review 修订记录（2026-11-06，Dev 评审结论）

> 本节补充/修正前文，**冲突时以本节为准**。

### 14.1 阻塞项（M1 必须先修）

| # | 问题 | 修法 |
|---|---|---|
| B1 | 超时/取消 `handle.abort()` 会撤掉共享 DM 里其他输入与用户 run | 只 `submission.abort()`；已 placed 允许跑完，board 标注"可能仍在后台跑完" |
| B2 | `ensureDmThread` 无并发去重，两个 Bot 同时派活可能建出两个 DM | 加互斥/索引；归档后策略需明确（见 14.3） |
| B3 | 答案提取回退路径用 `context()`，受 head 截断 | 改 `conversation.entries({minEntryId: settled.entry})` 翻页 |
| B4 | DM 的系统提示无任务上下文，`depth` 恒为 1 → 递归防护失效 | `threads.ts` 需要能感知"当前 run 由哪个任务触发"并传入 depth |
| B5 | `ThreadEntry.taskId` = runtime id ≠ board id，前端映射失败 | 建 board ↔ runtime 双向映射，并给任务视图加过滤 |

### 14.2 board ↔ runtime 映射（B5）

- board 行已有 `runtimeTaskId` 字段（`assignment.ts` report 阶段写入）。
- 前端需要：`runtimeTaskId → board.id` 的查找表（从 `tasks` 列表构建），`findTaskForEntry` 先按 `entry.taskId` 查 `runtimeTaskId`，再回退 board id。
- 任务视图（传话流）：`GET /api/threads/:cid?taskId=<boardId>` 或服务端直接提供 `entries({minEntryId})` 区间，禁止把整段 DM 当成任务记录展示。

### 14.3 边界补充（前文 §10 未覆盖）

| 场景 | 期望行为 |
|---|---|
| DM 内 `reset` 时任务正在跑 | 该 submission 结算 `unanswered: reset`；board 记 `failed`，原因"被 reset 打断"，**不要**记成"未产出结果" |
| 用户在 B 窗口点 interrupt | 会 abort B 的 dm 并撤回排队任务 → 必须**显式提示**"这会中断正在执行的任务"，避免静默丢单 |
| DM 被归档 | `ensureDmThread` 会新建 dm，导致任务投到新会话 → 归档 dm 必须有明确语义（要么禁止归档，要么归档即新建并提示） |
| `cancel_task` | 只能撤排队中（`submission.abort()`）；已 placed 无法撤销，语义为"止损" |
| 删除 Bot 时仍有任务在跑 | 需 abort 该 bot 的运行中任务并收敛成明确终态，不能继续烧 token；实现（D119）选 `failed` + 「执行方已删除」并告知派单方（不是 `cancelled`：没有人做「不做了」的决定，是工作做不下去、可能要换 Bot 重派） |

### 14.4 阶段 ② 的正确形态（修正 §8）

> ⚠️ 已被 2026-11-10 D131 / `docs/bot-collaboration-v2.md` 取代。没有 anchor / worker / reporter 三角色，也没有 `continue_in_background`。下面保留原文。

原 §8 的"ack 后后台干活"必须拆成两个任务角色：

```
anchor 任务：立刻 ack（父会话写一句"正在处理"，run 结束 → 父会话 idle）
worker 子会话：background:true，真正干活
reporter 任务：等 worker settle → 以 follow-up 投回父会话（report:<taskId> 幂等）
```

- **代价**：`message_task` 的 steer/followUp 不能打到父会话（会开新 run 而非送给 worker），必须打到 **worker 子会话**，因此 board 需存"工作子会话 id"，与 `conversationId`（父会话）区分。
- **与 §5.2 的矛盾**：②上线后，B 的 dm 里只能看到 ack 与最终结果，中间过程在子会话里。UI 需要能展开子会话（M4 的嵌套展示），否则用户会觉得"看不到它干活"。

### 14.4.1 主对话自建后台子 Agent（D66）

用户在 Bot 主对话（DM）中给出的多步重任务，Bot 可直接调用 `continue_in_background`，由运行时自动创建 `app.self_run` 任务与独立 worker 会话：
- **看板行**：`fromBotId === toBotId === bot.id`，`conversationId === dmId`，`depth: 1`，`status: 'running'`；
- **所有权**：挂在 DM 上且 `background: true`，用户在 DM 打断（`abortThread`）不会杀掉后台执行；`cancel_task` 沿子树连同 worker 一起中止；
- **交付回执**：worker 执行完毕后，以 `requestId: self-report:<taskId>` 作为 follow-up 输入送达主对话唤醒 Bot 向用户交代结论，中间执行细节与思考卡片停留在 worker 会话中，不污染主对话上下文。

### 14.5 里程碑判据（可测化，替代 §11 的笼统描述）

- **M1**：B 的 dm 中恰有 1 条 `app.bot-message{taskId}`；其后 ≥1 条 `byTaskId == runtimeTaskId` 的 assistant entry；board 状态 `queued → running → completed`；`result` 等于该区间最后一条 assistant 文本；A 的 dm 恰有 1 条 reply；任务重放后不产生重复 reply。
- **M2**：真实浏览器断言四类文案；`未知智能体`/`协作智能体` 计数为 0；折叠行点击后文本长度增加。
- **M3**：并发 3 个请求时，3 条 ack 全部在 10s 内出现（N=3，重复 5 次取中位数）；worker 完成时间不计入。
- **M4**：spec 字数 > 2000 或命中词表 `[重构, 调研, 跑测试, 全量, 端到端]` 时转后台；同一 bot 连续 3 个此类任务应并行而非串行。
- **M5**：`GET /api/threads/:cid/topics` 返回按 reset 派生的分段；`GET /api/threads/:cid/entries?limit=50&around=` 能定位任一段并读到被 reset 隐藏的 entries；主窗口 `scrollTop` 不需要上滚即可看完全部历史话题；侧边栏点段 → 只读视图打开且内容属于该段。

### 14.6 新增 API 清单

| 接口 | 用途 |
|---|---|
| `GET /api/threads/:cid/entries?limit&cursor&around` | 历史分页（读 `conversation.entries`，含被 reset 隐藏的）；返回 `{ entries, nextCursor, prevCursor }`，`entries` **按 id 序**（旧→新；即 `seq`，跨重启稳定），`nextCursor` 指向更旧、`prevCursor` 指向更新，`limit` 默认 50 上限 200；`around=<entryId>` 以该 entry 为页首向后取一页（不存在 → `400 entry_not_found`）。**只读回看，返回范围不影响模型上下文**（D26） |
| `GET /api/threads/:cid/topics` | 话题分段（由 reset entry 派生）：返回 `{ topics: Topic[], truncated }`，`Topic = { id, index, startedAt, entryCount, preview, isCurrent }`（D27）。按 `pi.reset` 切段：**reset 属于它开启的新段**；只含 reset 的段并入下一段（连续 reset 不产生空段）；首个 reset 之前的第一段也返回（`index` 从 1 起，最新一段在数组末尾且 `isCurrent: true`）。`id` = 该段第一条 entry 的 id，可直接喂给 `/entries?around=`；`entryCount` = 经 `toThreadEntry` 后可展示条数；`startedAt` = 该段第一条带 `data.at` 的可展示 entry 的时间，**没有就是 `null`**（老数据不补写，前端显示为空，D28）；`preview` = 首条 user 文本去换行截 40 字（divider 不供 preview）。扫描**从最新往回**（页 500），总数超 5000 条时停扫并返回 `truncated: true` —— 丢的是**更旧**的话题，`isCurrent` 永远正确（D29）。**只读，返回范围不影响模型上下文**；会话不存在 → 404 `conversation_not_found` |
| `GET /api/settings`（改造） | 返回 `{ values, schema }` |
| `GET/PUT /api/bots/:id/settings` | Bot 覆盖值的读写（`null` = 清除覆盖） |

### 14.7 错误分类与用户可见文案

| 原因 | board 状态 | 用户可见文案 |
|---|---|---|
| `turn_limit` | failed | 已达工具轮次上限（200），可继续 |
| 超时 | timeout | 超过 N 分钟未完成（任务可能仍在后台跑完） |
| `reset` | failed | 会话被重置打断 |
| 模型报错 / `no_model` | failed | 模型不可用：<原因> |
| 目标 Bot 被删 | failed | 目标 Bot 已不存在 |
| 用户取消 | cancelled | 已取消（止损，已开始的执行无法撤销） |

### 14.8 回滚开关

M2 完成后、M3 开始前，保留"任务使用独立 `kind:'task'` 会话"的开关（环境变量或设置项），出问题可一键切回。M4 之后再删除该开关与旧代码路径。
