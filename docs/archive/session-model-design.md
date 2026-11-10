# Bot 会话模型设计（session / bot 间消息）

> ⚠️ 本文是早期调研稿。**权威文档已迁移到 [prd-bot-messaging.md](../prd-bot-messaging.md)**（PRD）与 [decisions-history.md](decisions-history.md)（决策日志）。
> 与 PRD 冲突时**以 PRD 为准**。本文保留作为调研过程与取舍记录。

> 目标：每个 Bot 只有一个 **active chat session**（点开 Bot 看到的那个）；「新话题」= 新开一个 session 并成为 active；Bot 之间发消息在双方窗口都可见可点开。
> 约束：以 `@earendil-works/pi-durable` 的既有语义为准，**不自造 session 系统**。

---

## 1. 现状（代码事实）

| 事项 | 现状 | 位置 |
|---|---|---|
| Bot 的会话种类 | `dm`（懒创建，通常为空）与 `task`（每个任务一个） | `src/domain/types.ts:96`（`ThreadKind`） |
| 一个 Bot 的 dm | 至多一个非归档 dm | `src/runtime/threads.ts:152-169`（`ensureDmThread`） |
| 「新话题」 | 同一个 conversation 内 `reset()`：模型看不到旧 entries，但存储保留 | `src/server.ts:380-388` → `threads.refreshMemory` + `conversation.reset` |
| 派活 | 在**派发方**会话写 `app.note`：`→ dev：标题（任务 #id）` | `src/runtime/platform.ts:821-829` |
| 任务执行 | 每个任务 `createConversation({ownership:{kind:'task'}})`，`kind:'task'`，后台执行 | `src/runtime/assignment.ts:57-62`、`platform.ts:800-806` |
| 任务回执 | 完成后向**父（派发方）会话** `submit` 结果 | `src/runtime/assignment.ts:164-181` |
| Bot 间消息 | `sendBotMessage` 用 `entry:{kind:'app.chat', data:{author}}` 投递到目标 dm | `src/runtime/platform.ts:894-911` |
| 前端判定"发给谁" | 正则解析文本 `已发消息给|派给|我让|→`（**脆弱，已两次出错**） | `web/src/components/ChatArea.tsx:348-381` |

**核心问题**：底座已经提供了结构化 entry 能力，但我们仍在用"文本 + 正则"表达 Bot 间关系；而「新话题 = reset」与用户心智中的"新会话"不是一回事。

---

## 2. 底座能力（pi-durable README 原文结论）

| 能力 | 语义 | 出处 |
|---|---|---|
| conversation = session | 一个 conversation 就是一段上下文，entries 全部持久化 | README §Concepts |
| `reset(handoff?)` | **同一 conversation 内**开新上下文；旧 entries 仍在存储，模型不再看到；忙时排队 | §Reset and Handoff |
| `harness.createConversation()` | 真正新建会话 | §More Conversations and Forks |
| `conversation.fork(entryId)` | 从某条 entry 分叉，继承到该点的上下文，独立演进 | §More Conversations and Forks |
| `submit({type:'input', content, entry:{kind,data}})` | **模型看 `content`，界面看 `entry`**；自定义 kind 不得以 `pi.` 开头 | §Busy Conversations 末段 |
| 跨会话投递 | tool 内 `api.conversation(id).submit(...)`；`ownership:{kind:'task'|'conversation'|'ownerless'}` | §Abort and Subagents |
| 后台任务 | `createTask({background:true})` 不被父 abort 波及 | §Abort and Subagents |
| 子 agent 参考实现 | `test/examples/21-subagent-foreground.ts`、`22-subagent-background.ts`：子会话 + reporter task 把结果作为 follow-up 投回父会话，`requestId` 保证重启不重发 | §Abort and Subagents、§Child Tasks |
| 队列/干预 | `pi.inbox` 中的排队项，`whenBusy: steer|followUp|reject` | §Busy Conversations |

**结论**：用户描述的"理想状态"在底座上**已有对应模式**（22-subagent-background 的 reporter + requestId），不需要发明新机制。

---

## 3. 差距清单

1. **「新话题」语义不符**：现在是 `reset`（清上下文），用户期望"新开一个 session 并成为 active"。
2. **没有显式 active 标记**：UI 曾靠 `createdAt` 取第一个，已引发"历史消失"。现在靠"取 `kind==='dm'` 的第一个"，仍是隐式契约。
3. **Bot 间消息缺结构化表达**：`app.note` + 文本 + 前端正则，"发给谁"无法可靠还原。
4. **接收方没有卡片**：B 侧看到的是原始 user 消息（`[来自 pm 的消息]` 前缀），不是"收到 X 的消息"可点开的卡片。
5. **task 会话没有阅读入口**：只能从「传话流」弹窗看单次任务。
6. **回执方向单一**：任务结果回到派发方会话，但"B 主动发消息给 A"没有对应的可见表达（只有 note 文本）。

---

## 4. 建议方案（三期，优先不动底座）

### P0 — 结构化 Bot 间消息（改动最小，先止血）
- 新增 entry kind：
  - `app.bot-message`：`{ from: botId, to: botId, text, taskId?, kind: 'request'|'reply' }`
  - `app.task-card`：`{ taskId, to: botId, title, status }`
- `platform.assignTask` / `sendBotMessage` / 任务回执 全部改为携带上述 entry（模型仍看 `content` 原文）。
- `platform.toThreadEntry` 增加映射：`app.bot-message` → `role:'bot-message'`，把 `from/to/text/taskId` 透出。
- 前端按 role 渲染：
  - 发送方：「已发消息给 **Dev**」卡片（点击展开原文）
  - 接收方：「收到 **PM** 的消息」卡片（默认折叠，点击展开原文；不自动展开，避免刷屏）
- **删除** `findHandoffTarget` 正则与"未知智能体/协作智能体"兜底逻辑。

### P1 — 单会话 + 历史可回看（**取代早先的 active session 方案，已否决多会话**）

> ⚠️ 已被 PRD / DECISIONS D1 确认：一个 Bot 一个 conversation，不做 active 概念，不做多会话管理。下方为实现细节。

结论：**一个 Bot 固定一个 conversation，不引入 active 概念，不做多会话管理。**
「新话题」= 现有 `reset()`，只影响模型可见上下文；旧记录靠换读取接口即可回看。

依据：
- `conversation.context()` 只给**模型可见**的段落（最新 reset 之后）。
- `conversation.entries(query, limit, cursor)` 给**全部 entries**，包括被 reset / compaction 隐藏的（README §Watching a Conversation L497；`dist/types.d.ts:284-288` 原文 "every entry, also those a reset or compaction hides"）。
- 现状：`src/runtime/platform.ts:495-503` 的 `transcript()` 用的是 `context()` → 拿不到旧记录；`web/src/App.tsx:408-416` 在 reset 成功后直接 `setEntries([])` → 前端也清空。

要做：
1. 新增 `GET /api/threads/:cid/entries?limit=50&cursor=...`，内部用 `conversation.entries()` 走**原始历史**，映射仍用 `toThreadEntry`；返回 `{ entries, nextCursor }` 供分页。
2. `toThreadEntry` 增加 `pi.reset` 映射 → `role:'divider'`（带 handoff 文本若有），前端渲染成「上下文已重置（模型不再看到以上内容）」分隔线。
3. 前端：reset 后**不再** `setEntries([])`，改为重新拉取该接口；消息区顶部加「加载更早」，滚动到顶自动触发。
4. 检索：消息区加搜索框，先在已加载 entries 内做前端过滤（关键词/时间）；若需要全库搜索，再加服务端 `?q=` 走同一 entries 接口扫描（二期）。
5. 「新话题」按钮支持可选 handoff 摘要输入（底座 `reset(handoff)` 已支持，当前 UI 传的是空 body）：填了就带着摘要开新上下文，不填就是纯清空。

### P2 — 双向回执与任务卡片
- 任务完成后：向**派发方 active 会话**投递 `app.bot-message { kind:'reply', from: 执行方 }`，正文为结果摘要，`taskId` 供"查看完整执行过程"。
- Bot 主动发消息给其他 bot：同样用 `app.bot-message { kind:'request' }`，走 reporter 模式保证 `requestId` 幂等（参考 example 22）。
- 任务执行会话保持独立（`kind:'task'`，background），UI 通过卡片 → 详情弹窗阅读，**不**并入聊天时间线。

### P3 — 子 agent（后续）
- 直接采用底座语义：`ownership:{kind:'task'}` 创建子会话，`api.conversation(childId)` 驱动，`api.details({conversationId})` 让 UI 挂载；reporter 任务负责把结果投回。
- 无需新增运行时概念，只增加一层 UI 展示（缩进在父调用下）。

---

## 5. 明确不做

- 不引入新的 "session 表/概念"，一律映射到 pi-durable 的 conversation。
- **不做多会话 / active session 管理**：一个 Bot 一个 conversation，「新话题」就是 `reset()`。
- 不把 `task` 会话暴露为可切换聊天窗口（用户已否决）。
- 不在前端解析消息文本判断路由（P0 后彻底移除）。

---

## 6. 待用户确认

1. 「加载更早」的默认页大小（建议 50 条/页）。
2. 搜索先在已加载范围内做，还是直接做服务端全库搜索（建议先本地）。
3. 「新话题」是否提供 handoff 摘要输入框（建议提供，可选填）。
4. 接收方消息卡片默认折叠还是展开（建议折叠 + 点击展开）。
