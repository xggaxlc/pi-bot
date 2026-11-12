# 08 · 提示词维护与重构方案

> 作者角色：总架构师。**只出方案，不改业务代码。**
> 代码基线 `origin/master @ b59d744`（v0.2.0），pi-durable 1.5.0。目标设计以本分支 00–07 为准（含已确认的 C1-2 续用分身、C1-4 停机一次性迁移）。
> 标注：【事实】读代码 / 实测；【推断】未运行验证；【待测】需实测（给测法，不编数字）。
> 修订：第 2 轮 review——补“AGENTS.md 每次 prepare 都重渲染、但文本不变不写新 system entry”的源码事实；T-j 改 D131.2 记为 D134；T-g 必须排在 T-k 之后，T-k 因此提前到 Phase 1（见 [review-response-r2.md](review-response-r2.md)）。
> **测量方法**：在临时数据目录启动平台（`PI_BOT_NO_SERVE=1`），模型指向本机的假 OpenAI 兼容服务（`openai-completions` 流式接口），原样记录每次请求体，按场景拿到真正发给模型的 system 和 tools。脚本放在仓库外的临时目录，没有入库（**T-a 之后这套做法的固化版入库了**：`scripts/prompt-snapshot.ts`，见 §4 进度）。token 数用 tiktoken `o200k_base` 计算，**只是近似值**：不同 provider 的分词器不同，Claude / DeepSeek 等的实际数字【待测】（读 provider usage 的 input token）。

## 0. 结论（先读这里）

1. **一次请求的固定开销实测 7.6k–15.6k token。** 助理 DM：system 7,176 字符 / 约 3.7k token + 29 个工具 schema 约 3.9k token。挂了代码仓库工作目录的 Dev Bot：system 22,027 字符 / 约 11.0k token + 33 个工具约 4.6k token。**其中一半来自整份注入的 AGENTS.md（14,757 字符 / 约 7.2k token）**。
2. **5 个最大的问题**：
   - **P1 · AGENTS.md 整份注入**：占挂仓库 Bot system 的 67%。而且没有工作目录的 Bot 会“借用”全局第一个工作目录，把别人的 AGENTS.md 也带进来（实测：助理的分身会话里出现了 Dev 仓库的 AGENTS.md）。
   - **P2 · instructions 易变，缓存整段失效**：同伴列表、工作目录、近期工单、远程机器、MCP 状态都在 instructions 里。实测新建一个 Bot 后，同一 DM 的第一条 system **被原地改写**（不是追加一条增量），这条之后整段对话的前缀缓存全部失效。
   - **P3 · 同一件事写了多遍，而且互相冲突**：`<memory-guide>` 标签套了两层；静默规则写了两遍；“分身跑完自动回到这个会话”与 C1-e 的续用设计不符；工具返回值里夹带行为指令；`~/.pi-bot` 路径写死；`CLOSING_MEMORY_INSTRUCTION` 是死代码。
   - **P4 · 工具描述基本是英文，参数大多没有描述**：system 是中文、工具是英文、DM 规则又混着英文工具名。33 个工具里，只有编码和远程工具的参数有描述。
   - **P5 · 没有维护机制**：提示词散在约 10 个 TS 文件的字符串里；除 1 条“某常量不在 instructions 里”的断言外，没有快照、没有长度预算、没有版本。改一句话没人知道实际发出去的是什么。
3. **目标结构：五层 + 稳定前缀 / 易变后缀。** 平台内核（所有 Bot 相同）→ 角色模板（SOUL）→ Bot 自定义（记忆快照、技能索引）→ 部署规则（AGENTS.md 的目录 + 按需读取，可选 `AGENTS.local.md`）→ 动态上下文（时间、同伴、近期工作，放进**用户消息的包装头**或按需工具，不放 system）。提示词从 TS 字符串挪到 `prompts/*.md`，用一个极简模板函数渲染。
4. **维护流程**：改提示词和改代码一样走 PR。每次改动都要：① 4 个场景的**黄金快照**（system + tools，入库，diff 进 PR）；② **长度预算**，由 pre-push 本地脚本检查（与 P-a 同一入口，0 成本）；③ `prompts/CHANGELOG.md` 一行；④ 发版前手动跑一小套**行为评测**（≤ 20 条脚本化对话，真模型，花费【待测】）。开发者视图能看到“这一轮实际发出去的提示词”和缓存命中。
5. **落地**：12 个 PR（T-a…T-l），挂在现有 Phase 上。Phase 0 先做 0 风险的快照、预算、小修和时间头，Phase 1 做抽文件、去重、工具描述、AGENTS.md 注入上限（T-k = P-g，第 2 轮 review 后提前）、行为规范（T-g，必须在 T-k 之后）和评测集，Phase 3 跟 P-c / K-f 合并做稳定化，并在开发者视图里显示本轮提示词。决策 C8-1…C8-8 见 §7。

---

## 1. 现状清单：所有进入模型的文字

### 1.1 每次模型请求都发的部分（system + tools）

pi-durable 在**每次 prepare（每次模型请求前）**都重新渲染各 prompt section（`dist/harness/generation.js:84` `renderSections`），包括读 AGENTS.md 的 `workspace-rules`（identity.ts:14-31）；`instructions` 固定排在最后（pi-durable README 第 378 行）。**但重渲染不等于重写**：`planSystemEntries` 拿渲染结果和对话里已有的段逐个比较，（`dist/harness/prompt.js:56` 调 `planSections`，`:100-118`），文本完全一样时返回空 patch（`:118` `Object.keys(patch).length === 0 ? [] : [patch]`），不写新的 system entry，前缀缓存不受影响【事实：读 pi-durable 1.5.0 源码】。所以“每轮都读 AGENTS.md”的代价是一次磁盘读，不是一次缓存失效；真正击穿缓存的是文本**内容**变化（§1.3）。下表按实际出现的顺序排列。长度取自 Dev DM 实测（请求 #3）。【事实】

| # | 段 | 位置 | 内容来源与刷新时机 | 字符 / token（实测） | 稳定性 |
|---|---|---|---|---|---|
| 1 | `soul` | src/plugins/identity.ts:14-31 | `bots/<id>/SOUL.md`，每次请求读 | 170 / 118（模板 7 份 402–876 字节） | 稳定，用户改 SOUL 才变 |
| 2 | `workspace-rules` | src/plugins/identity.ts:14-31 | **整份** `AGENTS.md`（没有就 `CLAUDE.md`），从 agent 的 cwd 读，每次请求读 | 14,757 / 7,243 | 文件内容变了才写新的 system entry（文本不变时 patch 为空）；**没有工作目录的 Bot 也会读到全局第一个工作目录的文件**（§2 P1） |
| 3 | `memory-guide` | src/plugins/memory.ts:11-29 | 常量 | 647 / 398 | 稳定；**标签套了两层**（P3） |
| 4 | `user-profile` / `bot-memory` | src/plugins/memory.ts:257 起 | 冻结快照（`injection: frozen`），带 “(已用/上限 字符)” | 61 / 42（测试数据几乎为空；生产规模【待测】） | 冻结点之间稳定 |
| 5 | `skills` | src/plugins/skills.ts:77-88 | 技能索引：私有 `bots/<id>/skills` + 共享 `~/.agents/skills`，每次请求扫盘 | 4,519 / 2,174（测试机上 35 个技能；生产数量【待测】） | 装或删技能就变（K-a / K-f 已计划） |
| 6 | `instructions` | src/runtime/threads.ts:201-273 `instructionsFor` | 身份行、**同伴列表**、**工作目录**、会话类型规则（219-239）、**近期工单摘要**（238，db.ts:377-396）、能力清单 + 刚性规则（capabilities.ts:131、138）、send_file 段、**远程机器**（255，每次运行读 environments.yaml）、**MCP 状态**（261）、“对话对象”段（266-271） | 1,628 / 913（助理 DM） | **易变**：每次 `ensureDmThread` / 每次运行重算（threads.ts:324-352、384-386；work.ts:272），变了就 `configure` |
| 7 | tools | 各插件 `description` + `parameters` | 每次请求 | 助理 29 个 14,985 / 3,929；Dev 33 个 17,717 / 4,593 | 稳定，MCP 连上或断开时变 |

**分场景合计（system + tools，近似 token）**【事实】

| 请求 | 场景 | system 字符 / token | 工具数 | 工具字符 / token | 合计 token |
|---|---|---|---|---|---|
| #1 | 助理 DM | 7,176 / 3,684 | 29 | 14,985 / 3,929 | 7,613 |
| #3 | Dev DM（工作目录有 AGENTS.md） | 22,027 / 10,975 | 33（多 read / list_dir / write / edit） | 17,717 / 4,593 | 15,568 |
| #6 | 助理的分身会话 | 21,795 / 10,841 | — | — | 14,770 |
| #10 | Dev 的工单会话 | 21,931 / — | — | — | 15,522 |

最大的工具 schema（字符）：edit 1,219、send_file 1,203、schedule_task 1,056、spawn_subagent 1,029、platform 798、memory_files 763。

### 1.2 平台按事件写进对话的文字（不在 system 里）

| 文本 | 位置 | 时机 | 备注 |
|---|---|---|---|
| 用户消息包装 `[来自系统真实用户本人]：\n…` | platform.ts:979-981（加）；live-view.ts:33（展示时去掉） | 每条用户消息 | 没有时间 |
| 分身任务书 `[私有分身 #id] 标题 … 做完把结论写在最后一条回复里。不要再开分身…` | subagent.ts:84-85 | 开分身 | 与 instructions 226-227 重复 |
| 工单任务书 `[来自同伴智能体 <botId> 的委派任务 #id]：… 回合结束即交付。` | assignment.ts:162-163 | 派工单 | 用 botId，不是名字；与 229-230 重复 |
| 分身回执 `[分身 #id 完成] 标题 … 请据此向用户汇总，或决定下一步。` | subagent.ts:164-172 | 分身结束 | 与工单回执措辞不同 |
| 工单回执 `[任务 #id 完成] … 请据此向用户汇报或决定下一步。` | assignment.ts:293-302 | 工单结束 | |
| 追加要求 `[任务 #id 追加要求]：` | work.ts:273 | 追加 | |
| 工具返回值：`已启动分身 #… 现在收尾：对用户说一句「已转到后台，完成后会回来」，然后停止——不要接着做，也不要再调用工具。` | work.ts:677 | `spawn_subagent` 返回 | **工具结果里夹带行为指令** |
| 工具返回值：派单成功说明 | work.ts:247 | `assign_task` 返回 | 同上 |
| 定时任务执行提示（当前时间、时区、静默规则） | scheduler.ts:1080-1096 | 每次定时运行 | **只有定时任务知道现在几点**；静默规则与 threads.ts:224 重复 |
| 记忆蒸馏 system | memory/distill.ts:282-307（363 组装） | 工单完成后蒸馏 | 中文，提到内部代号“Hermes 学习循环” |
| 压缩摘要提示 | pi-durable 默认 | 自动压缩 | pi-bot 只调参数（domain/compaction.ts），不改提示词【事实】 |

### 1.3 已经验证的事实（问题的证据）

- **instructions 改动会原地改写第一条 system**：同一 DM 的 #1、#2 两次请求 system 哈希相同；在 #3 前新建了一个 Bot 和一个工作目录，#4 的 system 哈希变了，消息列表里仍然**只有一条 system**，没有追加增量。pi-durable README 说“段和工具的变化以位置化 system entry 存在对话里，只重发变化部分”，但 instructions 走的是 `configure`，实测是整条替换。【事实：哈希对比；机制：推断】
- **cwd 行与真实 cwd 不一致**：#4 的 instructions 写“当前工作目录：<Dev 的仓库>”，但这个 DM 的 agent cwd 是建会话时定的，仍是助理自己的 home，`workspace-rules` 也就没出现。原因是 `instructionsFor` 每次重算 `resolveCwd`（threads.ts:213），agent 的 cwd 只在建会话时设一次（threads.ts:163）。【事实】
- **没有工作目录的 Bot 会借用别人的**：`resolveCwd` 在 Bot 没挂工作目录时取 `listWorkspaces()[0]`（store.ts:622-627），注释却写“否则用它自己的 home”。助理后开的分身（#6）因此带上了 Dev 仓库的 AGENTS.md，平白多了约 7.2k token。审批的文件根（approvals.ts:159、175）和 send_file 的根（platform.ts:1771）用的也是它，这一点放到 09 当安全问题处理。【事实】
- DM 的 system **没有当前日期和时间**；只有定时任务的执行提示里有（scheduler.ts:1084）。【事实：grep】

## 2. 问题清单（带证据）

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| P1 | **AGENTS.md 整份注入**，按 cwd 读，没有上限 | identity.ts:14-31；实测 14,757 字符 / 7.2k token，占 Dev system 的 67% | 每次请求都多花约 7k token；AGENTS.md 是写给开发者的，大部分对 Bot 无用；06 计划把它压到 ≤ 8KB，但仍是整份注入 |
| P1b | **没有工作目录的 Bot 借用全局第一个工作目录** | store.ts:622-627 与注释矛盾；#6 实测 | 助理的分身读到 Dev 仓库规则；建第一个工作目录会悄悄改变所有未挂工作目录 Bot 的行为 |
| P2 | **instructions 易变，而且改了是整条替换** | §1.3 哈希对比；threads.ts:208-264 | 新建 Bot、工单状态变化、MCP 掉线，都会让所有 Bot 的 DM 在下一轮缓存全失效；对话越长代价越大（成本数字【待测】） |
| P2b | **cwd 行可能是错的** | §1.3 | 模型以为自己在 A 目录，工具实际在 B 目录跑 |
| P3 | 重复与冲突 | ① `<memory-guide>` 双层（memory.ts:11-29 常量自带标签，`section()` 再包一层）；② 静默规则 threads.ts:224 与 scheduler.ts:1080-1096 各写一遍；③ 分身 / 工单规则在 instructions 和任务书里各写一遍（threads.ts:226-231 vs subagent.ts:85、assignment.ts:163）；④ 回执措辞两套（“汇总”vs“汇报”）；⑤ `CLOSING_MEMORY_INSTRUCTION`（threads.ts:36）是死代码，测试还在断言它“不在 instructions 里”（test/memory-closing-audit.test.ts:43）；⑥ `~/.pi-bot` 写死在刚性规则里（capabilities.ts:132），实际数据目录可由 `PI_BOT_DATA` 改 | 改一处忘一处；模型看到两种说法 |
| P4 | **工具结果里夹带行为指令** | work.ts:677 “现在收尾：对用户说一句…然后停止”；work.ts:247 | 行为规则藏在返回值里，改规则要改业务代码；C1-e 续用以后“停止”不一定对 |
| P5 | **与新设计冲突的描述** | bot-comm.ts:229-231 `report_to_user` 写着 “Push a short progress note to the user”（C1-d 后在子会话里只写父会话工作卡）；threads.ts:236 “spawn_subagent … 跑完自动回到这个会话”（没有 `continueId`）；没有“全部停止”和决定卡的说明 | Phase 1 上线后模型照旧理解 |
| P6 | **语言混用，参数没描述** | 工具描述几乎都是英文，spawn_subagent、send_file 中英混；bot-comm.ts:98 英文 “After calling it, say one line…”；33 个工具里只有编码和远程工具有参数描述 | 中文用户场景下模型回复时偶尔夹英文【推断】；参数含义靠猜 |
| P7 | **用户可见回复会带内部术语** | instructions 里有“工单”“分身”“worker 会话”“委派深度”；任务书用 botId；distill 提到“Hermes 学习循环” | 模型会把这些词原样说给用户（07-web-copy 的术语表管不到模型输出） |
| P8 | **没有当前时间** | §1.3 | “明天”“下周一”“今天几号”算错；定时任务创建时容易用错时区【推断】 |
| P9 | **技能索引随全局目录增长** | skills.ts:77-88；35 个技能 4.5k 字符 | 装得越多越贵，所有 Bot 都付（K-f/K-g 已计划） |
| P10 | **没有维护机制** | 提示词散在 threads.ts、capabilities.ts、memory.ts、identity.ts、skills.ts、subagent.ts、assignment.ts、work.ts、bot-comm.ts、scheduler.ts、distill.ts 等约 10 个文件；无快照、无预算、无版本 | 改动看不到效果；回归靠用户投诉 |

## 3. 目标设计

### 3.1 分层

| 层 | 内容 | 谁维护 | 变化频率 | 放哪 |
|---|---|---|---|---|
| L0 平台内核 | 身份框架、对话对象、行为规范（§3.5）、工作方式（三种协作 + 停止 + 续用 + 决定卡）、刚性规则 | 平台开发者，PR 审 | 发版 | `prompts/kernel/*.md`，所有 Bot 相同 |
| L1 角色模板 | SOUL（说话风格、职责） | 模板随版本；用户可改 | 很少 | `templates/bots/*/SOUL.md`（现状） |
| L2 Bot 自定义 | 记忆快照、技能索引、该 Bot 的能力清单 | 运行时生成 | 冻结点 | 现有 section，改为冻结 |
| L3 部署规则 | 工作目录的 AGENTS.md：**目录 + 摘要 + 按需 read**；可选 `AGENTS.local.md` | 仓库维护者 | 文件改动 | `workspace-rules` section，加上限（P-g） |
| L4 动态上下文 | 当前时间、同伴列表、近期工作、机器 / MCP 状态 | 运行时 | 每轮 | **不进 system**：时间放用户消息包装头；同伴 / 近期工作 / 机器在冻结点刷新，其余按需工具取（P-c） |

**顺序 = 稳定在前，易变在后**：tools → L0 → L1 → L3 → L2 → instructions（只剩会话类型规则和冻结点内容）→ 对话。L4 的“每轮变”部分跟着用户消息走，只影响最后一条消息，不破坏前缀。

### 3.2 稳定前缀的规则

1. instructions 只在冻结点重算：建会话、reset、压缩后、用户在设置里改了 Bot（00 原则 3，P-c）。
2. 同伴列表只列 id 和名字，排序固定；新建 Bot 不触发已有会话重算，下一个冻结点再进（模型要最新名单就调 `list_bots` 之类的工具）。
3. 近期工单摘要从 instructions 移出：由“回执”带到对话里（C1-h 送达账本已经保证），或按需 `list_tasks` / `get_task`。**这改的是 D131 第 2 点**（“DM 提示里附最近 5 条工单微摘要”），已单独记为 **D134**：行为差异是模型不再自动看到最近工作摘要，要问“最近在干什么”时得主动查；D134 落地前 D131.2 仍然有效。
4. cwd 行与 agent 真实 cwd 用同一个值；没有工作目录的 Bot 用自己的 home（修 P1b）。
5. 测试 `test/prompt-stability.test.ts`：同一会话连续两轮、中间新建 Bot / 改工单状态 / MCP 断开，system 哈希不变（P-c 已列）。

### 3.3 工具描述规范

- **语言**：描述用中文，工具名、参数名保持英文标识符（C8-2）。
- **结构**：第一句“做什么”；第二句“什么时候用 / 不该用”；需要时一句“返回什么”。**硬目标 ≤ 90 字**（`spawn_subagent` 例外 121 字：要塞下「spec 必须自包含」与唯一被允许的行为句，见 [`08-spec-prompt-dedup.md`](08-spec-prompt-dedup.md) §2.4）；300 字是硬顶，超过要在 PR 里说明。
- **只说何时用**：描述只回答“什么时候用它、什么时候别用它”。不举长例子（例子进文档或参数说明），不复述参数，不写行为指令。
- **参数交给 schema**：路径、类型、大小、枚举取值这些约束写在对应参数的 `description` 里，描述里最多留一句“见参数”（没补的参数按 [`08-spec-prompt-dedup.md`](08-spec-prompt-dedup.md) §2.2 第 4 条补，T-f 段 2）。
- **参数**：每个参数都有 `description`；枚举写明每个值的含义；必填 / 默认值写清。
- **不在返回值里下指令**：返回值只陈述事实（“分身 #12 已在后台开始，完成后结果会回到这个会话”）；“说一句话然后停”这类行为写进 L0 的工作方式段。
- **与设计一致**：`report_to_user` 描述改为“报告进展：在 DM 里写给用户；在工单或分身会话里写到父会话的工作卡”（C1-d）；`spawn_subagent` 的 `continueId` 写进参数说明，不占描述（[`08-spec-prompt-dedup.md`](08-spec-prompt-dedup.md) §2.4 定稿）。
- 低频工具延迟加载走 P-d（deferred tools + `tool_search`）。
- **落地（T-f 段 1，D212）**：五个超长描述已按本节改写（961 / 1203 / 278 / 218 / 174 → 88 / 121 / 74 / 86 / 52 字），字数、中文与“不再下指令”的判据在 `test/tool-description-norm.test.ts`。

### 3.4 从 TS 字符串挪到文件

```
prompts/
  kernel/identity.md        # 你是 {{bot.name}}（id: {{bot.id}}）…
  kernel/conversation.md    # 对话对象、行为规范（§3.5）
  kernel/work.md            # 三种协作、停止、续用、决定卡
  kernel/rigid.md           # 刚性规则（数据目录用 {{paths.data}}）
  thread/dm.md  thread/task.md  thread/subagent.md  thread/routine.md
  events/subagent-spec.md  events/task-spec.md  events/receipt.md  events/append.md
  memory/guide.md  memory/distill-system.md
  tools/<tool>.md           # 可选：长描述单独放
  CHANGELOG.md
```

- 渲染：一个 `renderPrompt(name, vars)`，只支持 `{{a.b}}` 替换和 `{{#if x}}…{{/if}}`，不引模板库（C8-1）。缺变量直接抛错，测试能发现。
- 打包：`prompts/` 随包发布（`package.json files`），启动时读一次并缓存。
- 任务书、回执、静默规则只写一处；instructions 与任务书不再重复同一句话。

### 3.5 语言与行为规范（写进 L0 `conversation.md`）

参照 Grok Bot 的做法，一条一句：

1. **先回一句再做**：收到要花时间的请求，第一句话说明“我要做什么”，然后再调工具。
2. **长活转后台**：预计超过 1 分钟或要多步的活，用 `spawn_subagent` / `assign_task`，DM 里只说一句“已转到后台，完成后回来”。（平台保证 ack + 工作卡，见 01 §3.1；提示词只负责说话方式。）
3. **按里程碑报进展**：只在阶段完成、遇到阻塞、需要用户决定时调用 `report_to_user`，不逐步播报。
4. **结果必须送达**：结论写在最后一条回复里；文件用 `send_file`，发成功才能说“见附件”（现有 send_file 段保留）。
5. **需要用户拍板时用决定卡**（`report_to_user(kind: "decision")`，C1-d / W-k），给 2–4 个选项和推荐，不在正文里连问好几个问题。
6. **不说内部术语**：对用户说“后台任务”“交给 Dev”，不说“工单 #t12”“分身”“worker 会话”“委派深度”；id 只在用户问起时给。术语对照与 07-web-copy 的术语表共用一份。
7. **语言**：用用户的语言回答（默认中文），代码、命令、专有名词保持原文。
8. **如实**：没做的不说做了；工具报错就说失败和原因。

### 3.6 当前时间（C8-4）

用户消息包装头加上时间：`[来自系统真实用户本人 · 2026-11-10 周二 14:05 UTC+8]：`。时区取设置里的用户时区（缺省用机器时区）。理由：放在 system 里每分钟都会变，破坏前缀；放在用户消息里只影响最新一条。live-view.ts:33 去前缀的正则同步改。

### 3.7 AGENTS.md 注入（C8-3，与 P-g 合并）

默认注入“**目录 + 红线章节全文 + 其余章节标题**”，总长 ≤ 8,000 字符；末尾一句“完整规则在 `<path>`，涉及某章时用 read 读全文”。红线章节由 AGENTS.md 里的标记指定（比如章节标题带 `【必读】`），没有标记就按章节边界截断（P-g 现方案）。存在 `AGENTS.local.md` 时追加（06 §3.4）。

**已落地**（T-k，D144，PR #123）：实现 `src/domain/agents-md.ts`，数字与降级顺序见 §4「进度」。

## 4. 维护流程

| 环节 | 做法 | 成本 | 何时跑 |
|---|---|---|---|
| PR 审查 | 改 `prompts/` 或工具描述的 PR 必须附黄金快照 diff；PR 模板加一项“提示词影响：token 变化 / 行为变化 / 缓存影响” | 0 | 每个 PR |
| 黄金快照 | `npm run prompt:snapshot`：用 faux provider 跑 4 个场景（助理 DM、挂仓库的 Dev DM、分身、工单）+ 1 个定时运行，把 system 和 tools 序列化写到 `test/__snapshots__/prompts/*.txt`（把路径、id、时间换成占位符）；`npm test` 里比对 | 0（不调真模型） | 每次 `npm test` |
| 长度预算 | 快照脚本同时输出字符数和近似 token 数；`prompts/budget.json` 写每个场景的上限（建议：助理 DM ≤ 8k、挂仓库 Bot ≤ 10k、单个工具 ≤ 1,200 字符）；超了脚本失败 | 0 | pre-push（并入 P-a 的本地检查脚本） |
| 版本 | `prompts/CHANGELOG.md` 每次改动一行（日期、改了什么、为什么）；运行时把 `prompts/` 的内容哈希写进每次运行的元数据，出问题时能对上版本 | 0 | 每个 PR |
| 行为评测 | `npm run prompt:eval`：≤ 20 条脚本化对话（长活是否先回一句并转后台、停的说法、术语泄漏、时间计算、决定卡、文件送达），用真模型跑，规则判分（正则 / 工具调用断言），不用模型打分 | 一次全量的花费【待测：跑一次读 usage】；推断在几十万 token 量级 | **发版前手动**；改 L0 的 PR 由作者手动跑并贴结果；不进 pre-push |
| 开发者视图 | 07 的开发者视图加“本轮提示词”：按段列出名称、长度、本轮是否变化、provider 返回的缓存读写 token；可展开看原文 | 开发量 | 运行时 |

**进度**

- **T-a 已落地**（2026-11-10）：`npm run prompt:snapshot`（`scripts/prompt-snapshot.ts`）跑 **5 个场景**（助理 DM、挂仓库的 Dev DM、分身会话、工单会话、定时运行），用假 provider 截**真实请求体**，把 system（按段拆开）与 tools 写到 `test/__snapshots__/prompts/<场景>.txt`；路径 / Bot id / 工单 id / 分身 id / 定时任务 id / 时间统一换占位符（`<WORKSPACE>` `<DATA>` `<BOT_DEV>` `<TASK_ID>` `<TS>` …），所以快照与机器、时刻无关。默认**只比对**（不一致退出码非 0 + 可读 diff），`npm run prompt:snapshot -- --update` 重写快照。
- 长度预算在 `prompts/budget.json`：键 = 场景名，值 = **该场景 system + tools 的字符数上限**，口径「现状 +10%」；超了脚本退出码非 0。
- 门禁：`test/prompt-snapshot.test.ts` 在 `npm test` 里覆盖「快照一致」「改提示词没更新快照 → 非 0」「超预算 → 非 0」；`npm run check`（P-a）自然带上。
- **没有 token 数**：仓库没有 tiktoken 依赖，不为快照引新依赖；§1.1 的近似 token 仍来自一次性测量脚本，脚本只报字符数。落地时基线（归一化后）：system 2,770–3,054 字符 / tools 16,830 字符（33 个），合计 19,600–19,898 字符——比 §1.1 的机器实测小，因为这个环境不装本机技能、记忆是首启默认值；绝对值以脚本输出为准。
- **T-b 已落地**（2026-11-10，PR #108，`fix/prompt-small-fixes`，D141）：5 处小修，快照 diff 只有三类变化。
  - ① `<memory-guide>` 只留**外层**标签（`section()` 包的那层，pi-durable 拆段靠它），插件正文不再自带；
  - ② 删死代码 `CLOSING_MEMORY_INSTRUCTION` 及那条「它不在 instructions 里」的断言——那句话从未真正进过提示词，实际生效的是 `memory-guide` 的「沉淀纪律」；
  - ③ 刚性规则的数据目录改成 `PATHS.data`（原来是字面 `~/.pi-bot`，`PI_BOT_DATA` 一换就是假话）；实现上用 `rigidBehaviorGuidelines(dataDir)` 让路径从调用方传入，`capabilities.ts` 不 import `config.ts`（那个模块 import 时就解析 `PATHS`，`PI_BOT_TEST=1` 下没数据目录会直接抛）；
  - ④ `agentChangeFor` 只 `resolveCwd` 一次、同时喂给 agent 的 `cwd` 和提示词的「当前工作目录」行；`ensureMaxTurns` → **`ensureAgentChange`**，把 cwd 与 maxTurns / instructions 一起比对重配。**改 Bot 工作目录在下一次运行开始时生效**（下一条消息 / 下一次拿 DM / 下一条工单补话），不重启、不重建会话、不影响正在跑的那一轮——就是 `runtime.maxTurns` 原本的约定；
  - ⑤ **G-2**：没挂工作目录的 Bot 用自己的 home，不再借 `listWorkspaces()[0]`；四处消费者（会话 cwd、instructions 行、审批根、`send_file` 根）本来就都调同一个 `resolveCwd`，一处改对、四处一致，`test/resolve-cwd.test.ts` 逐条锁住。
  - 快照 diff：5 个文件、16 增 54 删，只有「标签少一层」「`~/.pi-bot` → `<DATA>`」「subagent 场景的 cwd 行 + 少掉整段 `workspace-rules`（约 330 字符）」三类；`prompts/budget.json` 没动（改动只会变短，不借机调松）。
- **T-k 已落地**（2026-11-10，PR #123，`feat/prompt-agents-sections`，D144）：`workspace-rules` 不再整份注入 `AGENTS.md`，改走 `src/domain/agents-md.ts` —— 导语全文 + `【必读】` 章节全文 + 其余章节只留标题，存在 `AGENTS.local.md` 时整份追加（不支持 `【必读】`，它是部署事实清单），合计上限 **8,000 字符**。超限按「丢其余标题与 local → 按顺序截红线（导语优先级低于红线）→ 硬截」降级并 `log.warn` 一次；缓存按 `mtimeMs:size`，另有 1 秒探测窗口（窗口内零 syscall，缺文件也一样），新建 `AGENTS.local.md` 不会被记成永久缺失。
  - 本仓库实测：注入 **3,190 字符**（导语 301 + 红线 2,838 + 其余标题 28 + `#` 标题行 11 + 分隔 12），不含 `（来自 AGENTS.md）` 标签；全文 5,022 字符。加那句「上限 8,000 字符」之前是 **3,142**（与 ROADMAP 记的一致）。
  - 快照：fixture 工作目录加了 `AGENTS.local.md`，`dev-dm` / `work-order` / `routine` 三个场景的 `workspace-rules` 段变成「导语 + 红线 + 其余标题 + local」，`dev-dm` system 3,034 → 2,979 字符（合计 19,864 → 19,809）。`prompts/budget.json` 按「新现状 +10%」收紧（21,523 / 21,790 / 21,333 / 21,681 / 21,775）。
  - 验收：`test/agents-sections.test.ts` 7 例（形态、兜底、三级降级与只 warn 一次、local 共用上限、缓存命中与失效、真实 AGENTS.md 的字符数与完整性）。

## 5. 迁移 PR（挂到现有 Phase）

| PR | Phase | 内容 | 依赖 | 风险 | 验收 |
|---|---|---|---|---|---|
| T-a | 0 | 提示词快照 + 长度预算脚本（§4），先记录现状数字，预算先设成“现状 +10%” | P-a | 快照里有路径和时间 → 统一换占位符 | 快照测试通过；预算超了脚本失败 |
| T-b | 0 | 5 处小修：去掉 `<memory-guide>` 双层标签；删 `CLOSING_MEMORY_INSTRUCTION` 和对应断言；刚性规则的数据目录改用 `PATHS.data`；cwd 行与 agent 真实 cwd 一致；**没有工作目录的 Bot 用自己的 home，不借用 `listWorkspaces()[0]`** | T-a | 依赖“借用”行为的用户会看到 Bot 不在仓库里了 → 发版说明写清楚，设置里可挂工作目录 | 快照 diff 只有这几处；`test/resolve-cwd.test.ts` |
| T-c | 0 | DM 用户消息包装头加当前时间（§3.6） | C8-4 | 历史消息显示要同步去前缀 | 快照 + live-view 测试 |
| T-d | 1 | 提示词抽到 `prompts/`（§3.4），**只搬家不改字**：快照必须完全一致 | T-a | 打包漏文件 → 启动检查缺文件就报错 | 快照 diff 为空；打包后的安装包能启动 |
| T-e | 1 | 去重：任务书、回执、静默规则各留一处；回执措辞统一 | T-d | 低 | 快照 diff 可读；行为评测不退步 |
| T-f | 1 | 工具描述规范（§3.3）：中文描述 + 参数描述 + 返回值不下指令；同 PR 更新 `report_to_user` / `spawn_subagent` 描述（与 C1-d、C1-e 同步合入） | T-d、C1-d、C1-e | 描述改了模型选工具的习惯会变 → 跑行为评测 | 工具总长不超预算；行为评测通过 |
| T-k | 1（第 2 轮 review 从 3 提前） | AGENTS.md 注入策略（§3.7，**就是 P-g，合并做**）：先在现有 AGENTS.md 上加红线章节标记，不等 D-e 重写 | T-d、C6-4、C8-3 | 模型漏读规则 → 红线章节全文 | 注入长度断言；红线章节完整 |
| T-g | 1（**必须在 T-k 之后**） | L0 行为规范（§3.5）+ 用户可见术语（与 07-web-copy 术语表共用） | T-d、**T-k**、C7-8 | 模型风格变化 | 行为评测“术语泄漏”“先回一句”项通过 |
| T-h | 1 | `prompt:eval` 行为评测集（§4） | T-d | 花钱 → 只手动跑 | 能跑出逐条结果表 |
| T-i | 3 | 开发者视图“本轮提示词”（需要一个只读接口返回本轮各段和 usage） | W-t（开发者视图） | 低 | 手工验收 |
| T-j | 3 | 稳定化：instructions 只在冻结点重算、近期工单移出 instructions（**就是 P-c，合并做**）。**改 D131.2，按 D134 执行**，同一 PR 更新 `docs/bot-collaboration-v2.md` 的对应描述 | M-g、C1-h、D134 | 模型看到的同伴 / 工单不是最新 → 按需工具 | `test/prompt-stability.test.ts`；行为评测加一条“问最近在干什么时会主动查” |
| T-l | 3 | 技能索引冻结 + 预算（与 K-f / K-g 合并） | K-a | 新技能要到下一个冻结点才看到 | 技能段 ≤ 预算 |

依赖顺序：T-a → T-b / T-c → T-d → T-e / T-f / T-h，以及 **T-d → T-k → T-g**；Phase 3 的 T-i（跟 W-t 开发者视图一起）、T-j / T-l 依赖 T-d（改的是文件不是字符串）。

**为什么 T-g 必须在 T-k 之后**：T-g 往 L0 内核里加行为规范和红线条款，system 会变长。如果它先上，AGENTS.md 还是整份注入（挂仓库 Bot 约 7.2k token），① T-a 设的“现状 +10%”预算会先被打破；② 新加的红线条款和整份 AGENTS.md 里的大段规则混在一起，红线被稀释、甚至互相重复，等于短暂违反“红线必须完整且醒目”的要求。先做 T-k（截到 ≤ 8,000 字符、红线章节全文保留），再加 T-g。

## 6. 风险与验收

- **最大风险：改了说法，行为变了没人发现。** 对策：快照让“改了什么”可见，行为评测让“效果变了没有”可测；改 L0 必须贴评测结果。
- **抽文件后打包漏文件**：T-d 加启动自检和打包测试。
- **时间进用户消息**：模型可能把时间头当成用户说的话来回应【推断】→ 行为评测加一条。
- **整体验收**：挂仓库 Bot 的固定开销从约 15.6k token 降到 ≤ 10k（以 T-a 的脚本测）；同一 DM 连续多轮中间发生建 Bot、工单状态变化，system 哈希不变；行为评测全过；provider usage 里的缓存读比例提高（基线【待测】）。

## 7. 决策清单 C8

| # | 问题 | 选项 | 建议 | 状态 |
|---|---|---|---|---|
| C8-1 | 提示词放哪、什么格式？ | `prompts/*.md` + 极简模板 / 留在 TS 里但集中到 `src/prompts/` | **`prompts/*.md`**：能直接看 diff，非开发者也能改 | 待你拍板 |
| C8-2 | 工具描述用什么语言？ | 中文 / 英文 / 维持现状 | **中文**（工具名、参数名不变），与 system 一致 | 待你拍板 |
| C8-3 | AGENTS.md 怎么注入？ | 整份 / 按章节截断（P-g 现方案）/ 目录 + 红线全文 + 按需 read | **目录 + 红线全文 + 按需 read**，≤ 8,000 字符 | 待你拍板 |
| C8-4 | 当前时间放哪？ | 用户消息包装头 / system / 不放 | **用户消息包装头**，精确到分钟，带时区 | 待你拍板 |
| C8-5 | 行为评测怎么跑？ | pre-push 自动 / 发版前手动 + 改 L0 时手动 / 不做 | **发版前手动 + 改 L0 时手动**；pre-push 只跑快照和预算（0 成本） | 待你拍板 |
| C8-6 | 提示词版本怎么记？ | CHANGELOG + 运行元数据记哈希 / 只靠 git | **CHANGELOG + 哈希** | 待你拍板 |
| C8-7 | 没有工作目录的 Bot 是否还借用第一个工作目录？ | 不借用，用自己的 home / 维持 | **不借用**（注释原本就是这个意思；也是 09 的安全项） | 待你拍板 |
| C8-8 | 固定开销预算 | 助理 DM ≤ 8k、挂仓库 Bot ≤ 10k token / 其他数字 | 按建议，T-a 先记录现状，T-k 后收紧（T-k 已提前到 Phase 1） | 待你拍板 |

## 8. 未验证事项

| 项 | 测法 |
|---|---|
| 真实 provider 的 token 数（本文是 o200k 近似） | 跑一轮读 provider usage 的 input token |
| 缓存命中率基线与 P2 的实际损失 | 生产实例连续对话，读 usage 的 cacheRead / cacheWrite；建 Bot 前后对比 |
| 生产实例的技能数量、AGENTS.md 实际长度、记忆快照长度 | 运维者在生产实例只读统计（智能体不连生产） |
| instructions 整条替换的机制（是 `configure` 还是 section 位置化失效） | 读 pi-durable `prompt.js` 的 `planSystemEntries` + 最小样例 |
| 时间头对模型行为的影响 | 行为评测加用例 |
| 行为评测一次全量的花费 | 实跑一次 |
