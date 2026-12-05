# 提示词术语表与规则归属（D228）

进模型的文字（`prompts/**/*.md`、工具描述与参数说明、工具返回给模型的提示）只用下面的叫法。模型会把提示词里的词原样说给用户，所以一个概念只许有一个名字。

**术语表是唯一来源**：`test/prompt-terms.test.ts` 直接解析下面「禁用写法」表里「门禁 = 是」的行，扫 `prompts/**/*.md`、真注册表里每个工具的描述与参数说明、五个场景快照里渲染后的 system 段，以及 `src/**/*.ts` 里的每个字符串字面量与模板字符串片段（工具返回值、拒绝提示、抛出的错误、日志、运维 CLI 输出都在内）。加一个禁用词 = 在表里加一行，不用改测试。注释和 `web/src` 的界面文案不在门禁范围内（界面另有用语约定）。

## 规范叫法

| 叫法 | 指什么 | 不要写成 |
|---|---|---|
| 主对话 | Bot 与用户的那条直接对话（`kind: dm` 的会话） | DM、主会话、主窗口、私聊、直接对话线程 |
| 任务 | `assign_task` 派给另一个 Bot 的一件活，在对方的**任务会话**里执行 | 工单 |
| 分身 | `spawn_subagent` 开的、自己名下的后台副本，在**分身会话**里执行 | 后台任务、子 agent |
| 定时任务 | 一条定时的安排（`routine_*` 管理的对象）。每触发一次叫「一次执行」，在定时任务的**执行会话**里跑，留下**执行记录** | 定时计划、定时运行、定时执行、routine 会话、worker 会话 |
| 巡检类 / 执行类 | 定时任务的两种（D227）：巡检类只检查和汇报，执行类当轮做完。「巡检」只用于这一种含义 | — |
| 交付 | 任务或分身做完时，把结论写在最后一条回复里（回合结束即交付）。对派任务的一方来说，就是它收到的结果 | 交差 |
| 回执 | 平台把交付自动送回发起方会话的那条消息（`[任务 #id 完成]`、`[分身 #id 完成]`、`[本窗口 N 项回执]`） | — |
| 汇报 | 你对**用户**说明结果或进展（主对话里的回复、`report_to_user`） | 汇总（作「向用户说明」讲时） |

工具名（`assign_task` 等）只出现在给模型看的说明里，不要求模型对用户说；内部 id 同理（见 `prompts/kernel/conversation.md`）。

## 禁用写法（门禁的数据源）

| 禁用写法 | 改用 | 门禁 |
|---|---|---|
| 工单 | 任务 | 是 |
| 定时计划 | 定时任务 | 是 |
| 定时运行 | 定时任务（的一次执行） | 是 |
| 定时执行 | 定时任务（的一次执行） | 是 |
| worker 会话 | 执行会话 | 是 |
| 主会话 | 主对话 | 是 |
| 主窗口 | 主对话 | 是 |
| 私聊 | 主对话 | 是 |
| 后台任务 | 分身（或派任务） | 是 |
| DM | 主对话 | 是（只认独立的大写词，`DMs`、`dm:` 这类标识不算） |

想加一个词但它在别的地方有正当用法（例如「执行」既是定时任务的一次执行、也是普通动词），就**不要**进门禁，只写进上面的规范叫法表。

## 规则归属：每条规则只说一次

| 会话 | 规则放在哪 | 事件（每轮送进来的那条消息）只带什么 |
|---|---|---|
| 任务会话 | `prompts/thread/task.md` | `events/task-spec.md`：`<event kind="task_spec" id="…" from="…">` + 任务内容 |
| 分身会话 | `prompts/thread/subagent.md` | `events/subagent-spec.md`：`<event kind="subagent_spec" id="…" title="…">` + 说明 |
| 定时任务执行会话 | `prompts/thread/routine.md`（巡检 / 执行两类、防叠、`routine_complete` 收尾） | `events/routine.md`：`<event kind="routine_trigger" title="…" trigger="…" time="…" timezone="…">` + 任务内容 |
| 主对话 | `prompts/thread/dm.md` | 回执 / 叫醒使用 `<event kind="work_receipt\|work_batch\|routine_wake\|followup_wake\|webhook_inbox" sender="system">` 包裹，只带非用户声明、结果与 `<note>` 引导句；`app.task-card` 被动知情使用 `<event kind="task_card" sender="system">` 包裹，只带简短背景记录与按需 `get_task` 提示 |

- **模型边界与 UI 解耦（P2）**：进模型上下文的输入消息统一用 `<event kind="..." ...>` XML 信封标明来源（真实用户消息带 `sender="human_user"`，系统自动投递的回执 / 定时唤醒 / 跟进提醒 / Webhook 事件统一带 `sender="system"` 并显式声明非用户发言）；外部第三方数据（网页、搜索、MCP、远端命令、Webhook）统一用 `<untrusted_data source="..." ...>` + 英文安全声明包裹（`src/security/external-content.ts`），写入前用 `neutralizeProtocolTags` / `neutralizeIdentityPrefixes` 降级正文里手写的协议标签和历史 `[来自…]` 伪造前缀。UI 展示的 `entry.data.text` 保持可读标题（`[任务 #id 完成]`、`[本窗口 N 项回执]` 等），不受 XML 信封影响。
- **能力清单单一来源（P1）**：内置工具分类与一句话介绍只在 `prompts/kernel/capabilities.md` 维护一份；`prompts/kernel/conversation.md` 说明 `<event>` 与 `<untrusted_data>` 语义并禁止向用户泄露工具名、XML 事件标签或内部 id。
- 工具自己的用法写在工具描述里（例如「调用后说一句『已转到后台，完成后会回来』」只在 `spawn_subagent` 的描述里），`thread/*.md` 不复述。
- 回执页脚只有一份：`events/receipt-footer.md`（任务、分身、批量回执共用）。
- 数字门槛从代码常量代入，不在 md 里写死：记忆容量的「只许合并」阈值是 `{{memory.replaceOnlyPct}}`，取自 `CAPACITY_REPLACE_ONLY_RATIO`，口径是「达到」（`>=`）。
- 门禁：`test/prompt-dedup.test.ts`（同一句话不许在同一个请求里出现两次，事件样本也一起扫）。
