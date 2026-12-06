# pi-bot 记忆系统实现详解

> 本文描述 `pi-bot` **当前已落地运行**的记忆系统完整实现（截至 D232，含 D64 / D158 / D216 / D218）。
> 早期方案探索见 [memory_design.md](archive/memory_design.md)，早期补丁差异记录见 [memory_implementation_notes.md](archive/memory_implementation_notes.md)；若与本文冲突，以本文和当前源码为准。

---

## 1. 核心设计原则

1. **Markdown 文件是唯一事实来源（Source of Truth），SQLite 只是派生索引**
   - 长期记忆与主题知识全部以人类可读、可直接手改的 Markdown 文件存放在 `~/.pi-bot`（或 `PI_BOT_DATA`）下。
   - `memory.db` 只承载全文检索镜像、会话历史分片（chunks）、变更审计日志与幂等状态；即使删除 `memory.db`，服务启动时也能从磁盘 Markdown 与 `pi-durable` 会话记录重建。
2. **两级作用域：`user` 全局共享 + `bot` 私有隔离（无 `team` 层）**
   - `user`（`USER.md`）：关于用户本人的稳定事实（偏好、环境、沟通习惯），所有 Bot 共享可见。
   - `bot`（`bots/<id>/memory/MEMORY.md`）：单个 Bot 的工作经验、踩坑根因、架构约定与决策，仅该 Bot 自身可见与可搜（`team` 作用域与提议队列已在 D22/D23 移除）。
3. **三层文件记忆 + 分层召回，控制常驻上下文体积**
   - **L0（身份与工作区规则）**：`SOUL.md` + 工作区 `AGENTS.md` / `CLAUDE.md`，常驻系统提示最前部。
   - **第 1 层 · L1 核心长期记忆**：`USER.md`（默认上限 `2500` 字符）+ `bots/<id>/memory/MEMORY.md`（默认上限 `4500` 字符，见 D64），常驻系统提示但受硬字符上限约束，写满必须合并或下沉至 L3 主题文件，拒绝静默截断。每条正文后由仓库追加元数据注释 `<!-- m:YYYY-MM-DD src:… [pin] -->`（D158）；渲染提示词与计算 `bodyLength` 时均剥除注释，不占配额。
   - **第 2 层 · L3 主题知识文件**：每个作用域下的 `topics/*.md`（单篇默认上限 `8000` 字符，最多 `50` 篇），`MEMORY.md` 末尾自动维护零 L1 配额开销的 `<!-- topics -->` 标题索引，正文按需通过 `memory_files` 或 `memory_search` 读取。
   - **第 3 层 · Journal 每日时间线（`journal/YYYY-MM-DD.md`，D158 / D218）**：`bots/<id>/memory/journal/YYYY-MM-DD.md` 按**实例时区**（`locale.timezone`）切分日期并写 `HH:MM` 行首（行尾带 UTC 时间戳 `<!-- m:<ISO> src:<src> -->`，单行 ≤ `180` 字）。**只追加、绝不注入系统提示词**，通过 `memory.db` 镜像进入 `memory_search` 检索（只扫描最近 `90` 天窗口内的文件名）。
   - **L2（历史会话召回）**：所有对话消息、工具输出（截断 2000 字）与压缩摘要自动进入 `chunks` FTS5 索引（每会话保留最新 `2000` 条），按需通过 `memory_search`（返回 `[会话 c<cid>#e<eid>]` 定位符）+ `session_read` 按 `entryId` 精准展开。
4. **默认冻结快照（`frozen`），保护 Prompt Prefix Cache**
   - 会话运行期间系统提示渲染的是会话文档 `AppMemory`（`app.memory`）中的冻结快照，**普通用户消息和后台提炼绝不重冻快照**（D47 / D61 / D158），保证系统提示字节级一致、持续命中模型提供商的前缀缓存；仅在派活投递前（D37）、`reset`、`compaction` 或用户主动改记忆/人设时重冻。
5. **前景自觉 + 双后台提炼闭环（任务提炼 + DM 自动蒸馏）**
   - 前景：系统提示收尾指令引导模型先看现有条目，同主题优先 `replace` 合并、多条细节归档进 `memory_files`，仅全新主题 `add 1 条`（D46 / D64）。
   - 后台任务提炼（`app.memory.distill`）：任务 `completed` 汇报后异步运行无工具短调用（D61 / D64 / D158），自动提炼踩坑经验，支持 `replace` 合并（跳过带 `pin` 条目）与 `archive_to_topic` 下沉归档至 `topics/*.md`。
   - 后台 DM 自动蒸馏（`app.memory.distill-dm`，D158）：DM 触发压缩（`compact`）或重置（`reset`）时，在重冻快照前异步扫描当前话题窗口并默认写入 `journal/`；仅当用户明确要求记住且用量 `< 80%` 时才可写入带 `pin` 的 L1 条目。

---

## 2. 总体架构与数据流

```mermaid
flowchart TD
  subgraph Disk["磁盘文件层（唯一事实来源）"]
    UserMd["USER.md + topics/*.md<br/>（user 作用域，全局共享）"]
    BotMd["bots/&lt;id&gt;/memory/MEMORY.md + topics/*.md<br/>（bot 作用域，Bot 私有）"]
    JournalMd["bots/&lt;id&gt;/memory/journal/YYYY-MM-DD.md<br/>（只追加时间线，不进提示词）"]
  end

  subgraph Sqlite["memory.db（SQLite WAL 派生索引与审计）"]
    DocsTable["memory_docs + memory_docs_fts<br/>（Markdown 镜像与 trigram FTS5）"]
    ChunksTable["chunks + chunks_fts<br/>（每会话最新 2000 条历史索引）"]
    EventsTable["memory_events<br/>（写入前后快照 / undo / search 审计）"]
    StateTable["index_state<br/>（distilled:&lt;taskId&gt; / distilled:dm:... / journaled:...）"]
  end

  subgraph Runtime["pi-durable 会话与运行时"]
    AppMem["AppMemory 会话文档（app.memory）<br/>{ user, bot, takenAt } 冻结快照"]
    Prompt["系统提示 Sections<br/>memory-guide → user-profile → bot-memory"]
    LiveView["LiveView.indexEntry<br/>（50ms 批处理异步入库）"]
    Distill["app.memory.distill（任务后后台提炼）<br/>app.memory.distill-dm（DM 压缩/重置蒸馏）"]
  end

  UserMd -->|"MemoryStore.snapshot / refreshMemory"| AppMem
  BotMd -->|"MemoryStore.snapshot / refreshMemory"| AppMem
  AppMem -->|"frozen 模式（默认）"| Prompt
  UserMd -.->|"live 模式直读"| Prompt
  BotMd -.->|"live 模式直读"| Prompt

  Prompt -->|"memory / memory_files 工具写入"| Store["MemoryStore（容量/密钥/pin 校验 + 原子落盘）"]
  Distill -->|"source='review' | 'dm' 只写 bot 作用域"| Store
  Distill -->|"追加时间线（src='dm'）"| JournalMd
  Store -->|"L1 变更同步记一行"| JournalMd
  Store --> UserMd
  Store --> BotMd
  Store --> DocsTable
  JournalMd -->|"reindex 镜像（90 天窗口检索）"| DocsTable
  Store --> EventsTable

  LiveView --> ChunksTable
  DocsTable -->|"memory_search（L3/L1/journal 检索）"| Search["MemoryService.searchMemory"]
  ChunksTable -->|"memory_search（L2 会话检索）"| Search
  Search -->|"记录 op='search' 审计"| EventsTable
```

---

## 3. 存储布局与数据结构

### 3.1 磁盘目录布局

默认数据根目录为 `~/.pi-bot`（可通过环境变量 `PI_BOT_DATA` 覆盖，见 `src/config.ts`）：

```text
<PI_BOT_DATA>/
├── USER.md                         # user 作用域 L1 核心记忆（所有 Bot 共享）
├── topics/                         # user 作用域 L3 主题文件目录（*.md）
├── memory.db                       # 记忆专用 SQLite 数据库（独立于 runtime.db 与 bot.db）
├── plugins.json                    # 全局插件开关与 memory.config 默认配置
└── bots/
    └── <botId>/
        ├── bot.yaml                # Bot 配置（可含 plugins.config.memory 覆盖项）
        ├── SOUL.md                 # L0 人设与职责
        └── memory/
            ├── MEMORY.md           # bot 作用域 L1 核心记忆（仅该 Bot 可见）
            ├── topics/             # bot 作用域 L3 主题文件目录（*.md）
            └── journal/            # 按实例时区切天的只追加日志（YYYY-MM-DD.md）
```

> **三层记忆文件分工（D158 / D218）**：
> - **`MEMORY.md`（L1）**：常驻提示词的高密度稳定事实，每条末尾由仓库写入 `<!-- m:YYYY-MM-DD src:… [pin] -->`；
> - **`topics/*.md`（L3）**：可读写、可从 L1 自动下沉的长篇专题知识，通过 `MEMORY.md` 末尾 `<!-- topics -->` 索引按需加载；
> - **`journal/YYYY-MM-DD.md`**：只追加时间线（单行 ≤ `180` 字，`HH:MM <正文> <!-- m:<ISO> src:<src> -->`），写入口为 L1 增改删、工单完成（`task/<id>`）、分身完成（`subagent/<id>`）、定时结果送达（`routine/<id>`）与 DM 蒸馏（`dm`）。它不进提示词，仅在 `memory_search` 时检索最近 `90` 天文件，写失败只记日志不回滚 L1。

### 3.2 `MEMORY.md` / `USER.md` 内部格式

核心记忆文件由两部分拼装而成（`src/memory/store.ts`）：

1. **正文条目区**：多条独立记忆之间以 `\n§\n`（独立一行的 `§`）分隔。
   - **容量计费口径**：`bodyLength(text)` **只计算正文条目区字符数（完全剔除末尾 `<!-- topics -->` 索引段）**；超限写入直接报错返回（如 `超过上限：当前 4410/4500，这次会变成 4560`），迫使调用方合并或下沉至 L3 主题文件，绝不静默截断。前端记忆页（W-l）的 `memoryBodyLength` / `parseMemoryMeta` 与它**同源**（`web/src/lib/memoryMeta.ts` 直接 import `src/contracts/memory.ts` 的 `ENTRY_META_SOURCE`，流水线一致），`test/memory-meta-parse.test.ts` 按长度对拍。
   - **分隔符防注入**：任何写入在落盘前都会将内容中夹带的 `\n+§\n+` 归一化为普通换行，防止单次 `add`/`replace` 偷渡多条记录。
2. **主题文件自动索引区（`<!-- topics -->`）**：当 `topics/` 下存在 `.md` 文件时，`MemoryStore.syncTopicIndex()` 自动在文件末尾维护索引段（不计入 L1 字符配额）：

```markdown
pi-durable 的 tx.createTask 返回 Promise，在 harness.commit 回调内必须 await（src/runtime/platform.ts）。
§
前端 tsc 不被根目录 npm run typecheck 覆盖，交付前必须进 web/ 单独跑 npx tsc --noEmit。

<!-- topics -->
- [sqlite-fts.md](topics/sqlite-fts.md): SQLite FTS5 外置内容表维护约定
```

### 3.3 `memory.db` 四张表结构（`src/memory/db.ts`）

| 表名 | 用途 | 关键字段与索引约定 |
|---|---|---|
| `memory_docs` + `memory_docs_fts` | L1/L3 Markdown 文件全文镜像 | 主键 `(scope, owner, path)`，维护递增 `rev` 与 `updated_at`。`memory_docs_fts` 为 `content='memory_docs'`、`tokenize='trigram'` 的外置内容虚表；更新时先执行 FTS `'delete'` 命令删旧行再插入新行，避免外置索引损坏 |
| `chunks` + `chunks_fts` | L2 历史会话分片索引 | 唯一键 `(conversation_id, entry_id)`，含 `bot_id`、`kind`（`user` / `assistant` / `tool` / `bot-message` / `note` / `summary`）、`ts`（入索引时间）、`text`。按 `chunks_scope(bot_id)` 建索引隔离各 Bot 检索域 |
| `memory_events` | 写入历史、撤销快照与检索审计 | 记录 `ts`、`scope`、`owner`、`op`（`add` / `replace` / `remove` / `edit` / `undo` / `topic:*` / `topic-delete:*` / `search`）、`before`、`after`、`actor`、`source`（`tool` / `ui` / `review` / `flush` / `memory_search ...`）、`conversation_id` |
| `index_state` | 轻量持久化键值状态 | `key PRIMARY KEY, value TEXT`，用于记录后台任务幂等标记（`distilled:<taskId>`、`distilled:dm:<conversationId>:<headEntryId>`、`journaled:task\|subagent\|routine:<id>`） |

---

## 4. 系统提示注入与快照生命周期

### 4.1 Section 渲染顺序

`pi-durable` 按 `PLUGIN_META`（`src/plugins/index.ts`）注册顺序拼装系统提示各段落，保证稳定指令在前、记忆紧随其后、工具能力与技能索引在末尾：

1. `soul`（Bot `SOUL.md`）
2. `workspace-rules`（工作区 `AGENTS.md` / `CLAUDE.md` + 收尾记忆一行提醒 `CLOSING_MEMORY_INSTRUCTION`）
3. `memory-guide`（固定写作与沉淀纪律说明 `<memory-guide>`）
4. `user-profile`（`USER.md` 内容 + `(used/limit 字符)` 用量尾注；空文件时不渲染）
5. `bot-memory`（当前 Bot `MEMORY.md` 内容 + `(used/limit 字符)` 用量尾注；空文件时不渲染）
6. 其他能力插件段落与 `skills`（L4 技能目录索引）

### 4.2 冻结快照（`frozen`）与重冻时机

默认配置 `injection: "frozen"` 下，`user-profile` 与 `bot-memory` 读取会话级文档 `AppMemory`（`src/domain/docs.ts`），而非每次模型请求重读磁盘文件：

| 事件 | 是否重冻 `AppMemory` | 原因与代码位置 |
|---|---|---|
| 新建会话（DM / Worker） | **是**（初始冻结） | `ThreadService.applyThread()` 写入初始 `memory.snapshot(bot)` |
| **普通用户发消息聊天** | **否（严禁重冻）** | 保持系统提示前缀字节级不变，命中提供商 Prompt Cache（D47） |
| **任务完成后自动提炼（`app.memory.distill`）** | **否（严禁重冻）** | 后台静默落盘，不打断当前对话缓存，留待下次派活/`reset`/压缩生效（D61） |
| **DM 压缩/重置自动蒸馏（`app.memory.distill-dm`）** | **否（蒸馏自身不重冻）** | 由压缩 hook / `resetThread` 在重冻之前入队，后台写入 `journal/` 或 `MEMORY.md`，下次重冻时才进提示词（D158） |
| 跨 Bot 派活 / 发消息 / 追发任务指令 | **是**（投递前重冻目标会话） | `Platform.refreshBeforeDispatch()`（`assignTask` / `sendBotMessage` / `messageTask`，D37），确保新派任务立刻看到此前沉淀的记忆 |
| 上下文压缩（Compaction） | **是** | `src/plugins/memory.ts` 的 `CompactionTask.beforeCompact` 钩子（提示词结构本就会变） |
| 重置上下文（Reset 新话题） | **是** | `Platform.resetThread()`（`POST /api/threads/:id/reset`）先刷快照再 `reset()` |
| 用户通过 UI 修改记忆 / 撤销变更 / 修改 `USER.md` 或 Bot 配置 | **是** | `PUT /api/memory/:scope`（`scope = user` 即 `USER.md` 的唯一写入口）、`POST /api/memory/undo`、`PATCH /api/bots/:id` |

> 若某个 Bot 配置了 `injection: "live"`，则每次请求直接读磁盘 `MemoryStore.read()`，写入下一轮立即可见，但代价是每次记忆变化都会使该会话的 Prompt Cache 失效。

---

## 5. 三条写入路径与防污染机制

所有记忆写入统一收敛在 `MemoryStore`（`src/memory/store.ts`），走同一套**原子写盘（`writeMemoryFile` → `writeTextAtomic`）→ `memory_docs` FTS 同步 → `memory_events` 审计 → 密钥正则拦截**流水线。

### 5.1 密钥拦截（硬拒绝）

无论来自模型工具、后台提炼还是 UI 手改，只要文本命中以下任一模式（`SECRET_PATTERNS`），写入立即拒绝且不落盘：
- OpenAI / Anthropic Key（`sk-...` / `sk-ant-...` / `sk-proj-...`）
- GitHub Token（`ghp_` / `gho_` / `ghu_` / `ghs_` / `ghr_`）
- AWS Access Key（`AKIA...`）
- 私钥块（`-----BEGIN ... PRIVATE KEY-----`）
- Bearer Token 与显式赋值密钥（`api_key=...` / `secret:...` / `password=...` / `token=...`）

### 5.2 路径一：模型主动调用工具（`source = 'tool'`）

- **`memory` 工具（L1 核心记忆）**：支持 `action = view | add | replace | remove`，`scope = bot | user`（默认 `bot`）。
  - **精确优先匹配（`matchEntries`）**：`replace` / `remove` 先尝试与现有条目做**整条精确匹配**，唯一命中时直接定位（解决某短条目恰好是另一长条目子串时的歧义问题）；否则回退子串 `includes` 唯一匹配，匹配 0 条或多条均报错列出候选。
  - **重复与无变化短路**：`add` 已存在条目或 `replace` 前后内容一致时直接幂等返回成功，不写冗余事件。
- **`memory_files` 工具（L3 主题文件）**：支持 `view | create | str_replace | insert | delete | rename`，操作 `<scope>/topics/<name>.md`（文件名经 `safeTopicName` 清洗防路径穿越），写删后自动同步 `MEMORY.md` 尾部的 `<!-- topics -->` 索引。
- **安全策略门控（`src/runtime/approvals.ts`）**：
  - 写 `bot` 作用域免审批；
  - 写 `user` 作用域（`scope = 'user'` 且非只读动作）映射为安全能力 `memory.write.user`，受全局与 Bot 级安全策略（`allow` / `ask` / `deny` 及无人值守模式自动拒绝）管控。

### 5.3 路径二：任务结束后的自动提炼（`source = 'review'`，D61 / D158）

当模型专注于复杂排障或交付回执而忘记调 `memory` 工具时，平台在任务结算阶段通过 `MemoryService.scheduleTaskMemoryDistill(taskId)` 异步调度后台沉淀（`src/memory/distill.ts` + `src/memory/distill-trace.ts`）：

```mermaid
sequenceDiagram
  participant Work as WorkRuntime (completed)
  participant MemSvc as MemoryService
  participant Distill as app.memory.distill (后台任务)
  participant LLM as Review Model (completeSimple)
  participant Store as MemoryStore (bot MEMORY.md)

  Work->>MemSvc: status === 'completed' 时调用 scheduleTaskMemoryDistill(taskId)
  Note over Work: 不等待提炼完成，立即提交完成态并送达回执
  MemSvc->>Distill: tx.createTask(..., { background: true })
  Distill->>Distill: 5 道前置零成本门控<br/>1. index_state 已存在?<br/>2. 任务非 completed?<br/>3. memory 插件关闭或 autoReview 非 review/both?<br/>4. 任务内已主动调过 memory 写 bot 记忆?<br/>5. 工单会话全文（或历史行的 DM 区间）+ 挂在该会话下的分身，实质工具调用数 === 0?
  alt 任一门控命中
    Distill-->>Distill: 写入 index_state(distilled:taskId) 并跳过（0 模型请求）
  else 通过门控
    Distill->>LLM: 发送紧凑工具轨迹 + 编号条目 [1]..[N] + 现有 L3 主题索引（不带任何工具 schema）
    LLM-->>Distill: 单一 JSON：none / add / replace(index) / archive_to_topic(indices)
    Distill->>Distill: 后置硬校验（>=80% 禁 add、禁改 pin 条目、禁含 #t... 任务号、禁跨出 bot 作用域、防覆盖已有主题笔记）
    Distill->>Store: apply('bot', add | replace) 或 writeTopic + remove(indices) [+ summary]
    Note over Store: 落盘 MEMORY.md / topics/*.md + FTS + memory_events(source='review')<br/>不调 refreshMemory()，保持 AppMemory 快照稳定
  end
```

关键防膨胀与防误改机制：
1. **无实质工具调用不提炼**：剔除 `spawn_subagent`、`cancel_subagent`、`report_to_user`、`memory`、`memory_files` 后，实质工具调用为 `0` 的简单问答直接跳过（D131）。
2. **工单会话整段纳入**：`taskConversationId` 与执行方 DM 不同时，读工单会话全文，并带上父会话是该工单会话的私有分身。历史行（会话 id 仍等于 DM）仍只取 DM 里该任务的区间，避免把无关聊天写进记忆。
3. **单条同主题合并（`replace`）与 `pin` 保护**：现有记忆按 `[1]..[N]` 编号送审，带 `pin` 标记（用户明确要求记住或 UI 写入）的条目**强制跳过**，提炼器不能替换或归档它们（D158）；普通条目输出 `{"action":"replace","index":k,"content":"..."}` 时，代码将 `k` 映射回快照原文做精确匹配。
4. **多条同模块自动下沉至 L3 主题文件（`archive_to_topic`，D64）**：当现有非 `pin` 条目中已有 ≥ 2 条属于同一子系统/专题（或容量 ≥ 80% 时某专题细节过多），提炼器可输出 `archive_to_topic` 将多条细碎经验连同新发现整合写入 `topics/<slug>.md`（若同名文件已存在则保留旧文追加 `---` 新章节，绝不盲目覆盖未读原文），随后移除被归档的 L1 条目（可选保留一句 ≤180 字高频摘要），利用零配额开销的 `<!-- topics -->` 索引自动为 L1 腾出空间。
5. **容量 80% 闸门与格式护栏**：当 `used >= floor(limit * 0.8)` 时，提示词与代码双层禁止 `add`（只许 `replace`、`archive_to_topic` 或 `none`）；单条 L1 超 `300` 字符或含 `[任务 #...]` / `#t...` 交付流水账的一律拦截丢弃。

### 5.4 DM 对话压缩/重置自动蒸馏（`app.memory.distill-dm`，M-e / D158）

普通主对话（DM）在触发上下文压缩（`compact`）或重置话题（`reset`）时，原有对话上下文即将离开模型视野。平台通过独立后台任务 **`app.memory.distill-dm`**（`src/memory/distill-dm.ts`，复用 `src/memory/distill-trace.ts` 工具与 `prompts/memory/distill-dm-*.md` 提示词）在片段丢失前完成静默沉淀：

1. **触发入口与隔离范围**：
   - `CompactionTask.beforeCompact`（`src/plugins/memory.ts`）传入 `reason: 'compact'`；
   - `ConversationService.resetThread`（`src/runtime/conversation-service/`，`src/runtime/conversation-service.ts` 保留重导出）传入 `reason: 'reset'`。
   - 两处均在重冻 `AppMemory` 快照前调用 `Platform.enqueueDmDistill(conversationId, reason)`，以 `ownership: { kind: 'conversation' }` + `background: true` 异步入队。**只处理 `kind === 'dm'` 的会话**，工单、分身与定时任务会话不进入此路径。
2. **幂等键与提取窗口**：
   - 幂等键写在 `index_state`：`distilled:dm:<conversationId>:<headEntryId>`（配合进程内 `inFlightDmDistills` 单飞去重）。
   - 窗口只取 `entryId <= headEntryId` 且位于最近一条 `pi.reset` / `pi.compaction` 之后的当前话题正文（剔除工具噪音，上限 `DM_WINDOW_ENTRIES = 200` 条），避免重复蒸馏旧话题。若窗口内没有用户消息，直接写入幂等标记并返回 `no_user_message`（0 模型请求）。
3. **落点与硬约束（`applyDmDistillDecision`）**：
   - **默认落盘到 `journal/`**：`decision.journal` 通过 `appendJournalLine({ botId, text, src: 'dm' })` 写入 `bots/<id>/memory/journal/YYYY-MM-DD.md`，**不消耗任何 L1 配额**。
   - **L1 `profile` 严格受限**：仅支持 `none`、`replace`（同样受 `collectPinnedIndices` 保护，**禁止覆盖带 `pin` 的条目**）和 `add`（代码层强校验：`windowUserText` 必须命中 `PIN_REQUEST` 记住短语 **且** L1 容量 `< 80%`，写入时自动标记 `pin: true`）。DM 蒸馏**不支持** `archive_to_topic` 与 `remove`。
   - **绝不重冻快照**：与任务后提炼一致，不调用 `refreshMemory()`，避免在后台打断缓存；新写入的记忆在下次压缩、重置或派活时进入提示词（因此工具写提示中也写明「本会话提示词要到下次重置或压缩才更新」）。

### 5.5 UI 可视化管理与 `undo` 撤销（`source = 'ui'`，D64）

- `POST /api/memory/:scope/op` 支持在界面对单条 L1 记忆执行结构化 `add | replace | remove`，`PUT /api/memory/:scope` 支持整篇保存；`GET / PUT / DELETE /api/memory/:scope/topics/:name` 支持在界面直接读写删 L3 `topics/*.md` 专题文件；所有修改完成后立即重冻对应会话快照（`user` 作用域广播重冻所有会话）。
- `POST /api/memory/undo` 按 `eventId` 将目标 L1 文件或 L3 `topics/*.md` 文件回滚到该事件的 `before` 状态并自动同步 `<!-- topics -->` 索引，同时追加一条 `op = 'undo'` 的新审计事件（注：`op = 'search'` 等只读审计行拒绝撤销，防止误把记忆清空，见 D47）。
- **`USER.md` 只有这一个写入口**：`PUT /api/memory/user`（内部走 `MemoryStore.replaceAll`）。历史上还有一条 `GET / PUT /api/user-profile`，它直接 `writeTextAtomic(PATHS.user)` + `notify('settings')`，绕开了 FTS 索引、`memory_events` 审计、`undo`、密钥扫描与长度上限（前端一次都没调用过），已随 #655 删除；`test/memory-user-single-write-path.test.ts` 钉住「路由层不碰 `PATHS.user`、对它的写调用一处都没有」。

### 5.6 写入通知（SSE `memory` 事件）只有一个发布点（#643）

工作台「记忆与能力」卡片靠 `/api/events` 上的 `memory` 事件自动重取用量。这条事件**只**在
`MemoryStore.withWriteNotice()` 里发布，五个写入口（`apply` / `replaceAll` / `undo` / `writeTopic` /
`deleteTopic`）都把自己的正文交给它 —— 新增第 6 个写路径时不需要（也不应该）记得手写通知：

- **判定依据是「真落盘了没有」**：`writeMemoryFile` / `removeMemoryFile` 是仅有的两个改记忆文件的地方，它们会
  给正在进行的这次写入记账；被拒绝、早退、幂等短路（重复 `add`、`replace` 内容未变）都不记账 → 不发事件。
- **一次写入每个 `(scope, owner)` 恰好一条**：嵌套写（`MemoryProvider.onMemoryWrite` 里再写同一份记忆、写主题
  文件时顺带改 `MEMORY.md` 的 `<!-- topics -->` 索引）算作外层那一条，不会翻倍。不同 scope 各一条。
- **监听器自己在回调里写记忆，那次写入自己发一条**：`publishWriteNotices()` 遍历前先把在途账本交出去，所以
  重入写入看到的是「没有在途写入」，自己成为最外层、自己发布。这与重构前一致（通知是每个写路径的最后一句）。
  今天 `writeListener` 只接 SSE、不会写记忆，但把它接成镜像 / 联动写入时漏发就是静默退化，有用例钉住。
- **事件体形状不变**：`{ scope: 'bot', botId }` / `{ scope: 'user' }`（共享记忆不带 `botId`，见 `MemoryWriteNotice`）。
- 未注入 `setWriteListener` 的裸 `new MemoryStore(db)`（测试、reindex 工具）不发布任何东西。

改动若绕过这两个私有入口（直接 `writeTextAtomic` / `fs.rmSync`，或在写入口里手写 `notifyWrite`），
`test/memory-write-notices.test.ts` 会红：它既有「入口 → 事件条数」的清单用例，也有守形状的源码断言。

---

## 6. 召回、检索与淘汰（L2 + L3）

### 6.1 会话实时增量索引（`src/runtime/live-view/index-queue.ts`）

- 每当订阅会话收到新 `EntryRecord`，`LiveView.indexEntry()` 将其转换为可展示文本推入内存队列 `memoryIndexQueue`，由 `50ms` 定时器批量写入 `chunks` + `chunks_fts`，绝不阻塞事务提交。
- **索引范围**：用户消息、助手回复（不含 `thinking` 推理块）、Bot 间消息、系统通知、工具结果（`role === 'tool'` 截断前 `2000` 字符，标记 `kind = 'tool'`）以及上下文压缩摘要（标记 `kind = 'summary'`）；少于 3 个字符的极短碎片忽略。
- **时间戳规则**：底座 `assistant` / `tool` 条目不带 `data.at`，入索引时使用 `entry.ts || Date.now()` 作为 `chunks.ts` 以支持 `since` 时间过滤；因 `(conversation_id, entry_id)` 幂等去重，重复扫描不会刷新旧条目的时间。
- **关停与启动自愈**：`Platform.stop()` 在关闭 SQLite 前强制 `flushIndexNow()` 刷空待写队列；`Platform.start()` 执行 `backfillMissingBotIds()` 补齐早期缺失 `bot_id` 的孤儿分片，并执行 `memory.reindex()` + `memoryDb.rebuildIndexes()` 确保磁盘 Markdown 与 FTS 一致。

### 6.2 `trigram` FTS5 + `LIKE` 双层检索

SQLite FTS5 `trigram` 分词器天然支持中英文子串匹配，但**对少于 3 个字符的查询词（如「登录」「端口」）不会抛错，而是直接返回 0 行**。因此 `searchDocs()` 与 `searchChunks()` 均采用两级检索：
1. 先走 `memory_docs_fts MATCH ?` / `chunks_fts MATCH ?`（带 `since` 时间下界过滤）；
2. 若抛语法异常或返回 `0` 行，自动回退参数化 `LIKE` 查询（按空白切分最多 3 个关键词求 `AND` 交集），彻底消除两字中文词漏检。

### 6.3 跨 Bot 隐私隔离与读取审计

- **严格按 Bot 隔离**：`memory_search` 搜索记忆文件时仅查 `user(global)` + `bot(当前 botId)`；搜索会话历史时仅查 `chunks.bot_id = 当前 botId`。`session_read` 展开上下文窗口前强制校验 `thread.botId === bot.id`，禁止跨 Bot 偷看他人对话历史。
- **检索审计（D46 / D47）**：每次调用 `Platform.searchMemory()` 都会在 `memory_events` 写一行 `op = 'search'`，在 `source` 中记录调用入口（`via=tool|http`）、命中总数与作用域分布，**`before`/`after` 留空不落盘查询原文**，既能核查「Bot 派活前有没有查记忆」，又不把用户隐私查询词写进审计表。

### 6.4 分片淘汰（Retention，D43）

- 每次 `Platform.start()` 启动时，`applyRetention()` 调用 `MemoryDb.pruneChunks()`，**每个会话按 `CAST(entry_id AS INTEGER) DESC` 仅保留最新 `2000` 条 chunk**（按单调递增 `entry_id` 而非入库时间排序，避免重索引打乱新旧顺序）。
- 删除旧 `chunks` 行时，同步在事务内向无触发器的外置虚表执行 `INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', ?, ?)`，防止出现悬空幻影命中。
- 当 `memory_search` 返回 0 条且该 Bot 已有会话触及 `2000` 条窗口上限时，返回结果会自动附带窗口截断提示，引导模型必要时改用 `session_read` 查阅更早的原始记录（D47）。

---

## 7. 配置项、工具与接口速查

### 7.1 插件配置（`src/memory/config.ts`）

配置按 `data/plugins.json`（全局 `memory.config`）→ `bots/<id>/bot.yaml`（`plugins.config.memory` 按 Bot 覆盖）分层实时解析，修改文件无需重启：

```json
{
  "memory": {
    "scope": "global",
    "config": {
      "injection": "frozen",
      "limits": {
        "user": 2500,
        "bot": 4500,
        "topicFile": 8000,
        "maxTopics": 50
      },
      "autoReview": "both",
      "reviewEvery": 8,
      "reviewModel": null,
      "provider": null
    }
  }
}
```

- `injection`：`"frozen"`（默认，走 `AppMemory` 快照保缓存）| `"live"`（每轮直读磁盘）。
- `autoReview`：`'review'` 或 `'both'`（默认）时启用任务后提炼（`app.memory.distill`）与 DM 压缩/重置自动蒸馏（`app.memory.distill-dm`）；设为 `'off'` 或 `'flush'` 时关闭这两项后台蒸馏。
- `reviewModel`：`{ provider, modelId }` 指定统一的小模型跑后台提炼；为 `null`（默认）时复用执行方 Bot 自己的模型（缺省再回退全局默认模型）。
- **自动跨会话记忆整理已于 D253 下线**：后台定期整理任务、它的四项全局设置（周期 / 开关 / 模型 / 思考级别）与手动触发接口都已从代码里删除；`memory.db` 里既有的历史游标不清理、代码也不再读写。`reviewModel` 仍然管任务后提炼、DM 蒸馏与风险分类器；手动记忆管理（查看 / 编辑 / `undo` / `topics`）不受影响。后续是否引入按需触发的整理，见 D253 的待定项。

### 7.2 模型工具一览（`src/plugins/memory.ts`）

| 工具名 | 层级 | 核心参数 | 说明 |
|---|---|---|---|
| `memory` | L1 | `action`(`view\|add\|replace\|remove`), `scope?`(`bot\|user`), `content?`, `oldText?` | 读写 `MEMORY.md` / `USER.md` 单条记忆，返回最新字符用量 |
| `memory_files` | L3 | `command`(`view\|create\|str_replace\|insert\|delete\|rename`), `path`, `scope?`, `oldText?`, `newText?`, `insertLine?`, `newPath?`, `fileText?` | 管理 `topics/*.md` 专题文件并自动同步 `MEMORY.md` 末尾目录 |
| `memory_search` | L2+L3 | `query`, `scope?`(`all\|memory\|conversations`), `limit?`, `since?` | 跨记忆文件与自身历史会话检索，支持 ISO 日期或毫秒时间戳过滤 |
| `session_read` | L2 | `conversationId`, `entryId?`, `window?`(2..60，默认 12) | 围绕命中条目展开会话上下文原文 |

### 7.3 HTTP API 与前端入口

| 接口 / 组件 | 说明 |
|---|---|
| `GET /api/memory/:scope?conversationId=...` | 读取指定会话视角下的 `user` 或 `bot` 记忆详情、用量、主题文件列表与最近变更历史 `history` |
| `GET /api/memory/:scope/journal?conversationId=...` | 记忆页的 journal 只读面（D216）：按天列出 `journal/*.md`（升序返回，倒序由页面决定），行尾注释已由 `journalHitLine` 剥掉；空目录返回 `days: []`，不建目录 |
| `POST /api/memory/:scope/op` | UI 对单条 L1 记忆执行结构化 `add \| replace \| remove`（`source = 'ui'`），立即重冻对应会话快照 |
| `PUT /api/memory/:scope` | UI 整篇编辑保存（`source = 'ui'`），自动同步 `<!-- topics -->` 索引并重冻快照；`scope = user` 时它是 `USER.md` 的**唯一写入口** |
| `GET / PUT / DELETE /api/memory/:scope/topics/:name` | UI 读取、创建/修改、删除 L3 `topics/*.md` 主题文件，同步 FTS 与 `<!-- topics -->` 索引 |
| `POST /api/memory/undo` | 按 `eventId` 撤销一次 L1 或 L3 主题文件变更，并重冻会话快照 |
| `GET /api/memory-search?conversationId=...&query=...` | 前端触发检索（审计标记 `via=http`） |
| `POST /api/threads/:id/refresh-memory` | 手动强制重冻单个会话的 `AppMemory` 快照 |
| `web/src/features/inspector/CapabilitiesSection.tsx` | 右侧检查器「记忆与能力」面板，实时展示当前 Bot 的 L1 记忆字符进度条、条目数与 L3 主题数，点击打开管理弹窗 |
| `web/src/features/dialogs/MemoryManagerModal.tsx` | 长期记忆可视化管理弹窗：支持 `Bot 记忆 / 用户档案` 切换、L1 卡片增删改与整篇编辑、L3 `topics/*.md` 编辑管理、变更历史一键回滚 |
| `web/src/features/settings/MemoryTab.tsx` | 设置 · 「记忆」页签（R-10 段 2 / D216）：**只读**页面 —— L1 条目显示 `day` / `src` / `pin` 与字符数（正文一律是剥掉注释后的文本，注释原文不进 DOM），journal 按日期倒序、空目录给空态。编辑仍然只在 `MemoryManagerModal` 里 |

---

## 8. 代码地图与未接线预留项

### 8.1 核心源码与测试文件

| 文件 | 职责 |
|---|---|
| `src/memory/store.ts` | `MemoryStore`：L1/L3 读写唯一入口、条目元数据注释（`m:`/`src:`/`pin`）、精确/子串匹配、零配额 `<!-- topics -->` 索引、容量与密钥校验、审计与 `undo` |
| `src/memory/journal.ts` | `appendJournalLine` / `journalWithinWindow` / `journalHitLine`：按实例时区写 `journal/YYYY-MM-DD.md`、90 天检索窗口与注释剥离 |
| `src/memory/db.ts` | `MemoryDb`：`memory.db` schema 迁移、`trigram` FTS5 + `LIKE` 检索与文档清理、会话分片写入与 2000 条淘汰、`index_state` |
| `src/memory/config.ts` | `resolveMemoryConfig`：按 `plugins.json → bot.yaml` 实时解析记忆配置 |
| `src/memory/distill.ts` | `app.memory.distill`：任务完成后的后台记忆自动提炼（门控、轨迹抽取、`replace` 合并、`archive_to_topic` L3 归档与容量护栏） |
| `src/memory/distill-dm.ts` | `app.memory.distill-dm`：DM 压缩/重置前的后台自动蒸馏（默认写 `journal/`，`PIN_REQUEST` + `<80%` 才写入带 `pin` 的 L1） |
| `src/memory/distill-trace.ts` | 任务/DM 两条蒸馏流水线共用的门控、轨迹抽取、单飞去重与 `prompts/memory/` 渲染 |
| `src/memory/provider.ts` | 外部记忆扩展接口 `MemoryProvider` 类型定义 |
| `src/memory/service.ts` | `MemoryService`：检索（`searchMemory` 含 `D46` 审计行）、展开（`sessionRead`）、任务后提炼入队（`scheduleTaskMemoryDistill`）；`USER.md` 的写路径不在这里（只剩 `PUT /api/memory/user` → `MemoryStore.replaceAll`） |
| `src/plugins/memory.ts` | 4 个记忆工具、3 个系统提示 Section、压缩前自动入队 DM 蒸馏与重冻快照 Hook |
| `src/runtime/live-view/index-queue.ts` | `indexEntry` / `flushIndexQueue` / `flushIndexNow`：对话流异步增量写入 `chunks`（由 `live-view.ts` 统一构造暴露） |
| `src/runtime/platform.ts` | `refreshBeforeDispatch`、`applyRetention`、`refreshMemory`、`enqueueDmDistill`，以及 `memoryView` / `searchMemory` / `sessionRead` / `scheduleTaskMemoryDistill` 的转发（核心实现在 `src/memory/service.ts` 与 `src/runtime/platform-facets.ts`） |
| `test/memory-distill.test.ts` | 任务后提炼与 DM 自动蒸馏单测及集成测试 |
| `test/memory-journal.test.ts` / `test/memory-journal-timezone.test.ts` / `test/memory-journal-route.test.ts` | journal 写入、实例时区切天、90 天窗口与只读路由测试 |
| `test/memory-entry-meta.test.ts` / `test/memory-meta-parse.test.ts` | 条目元数据 `m:`/`src:`/`pin`、80% 写入闸门与前后端同源解析对拍测试 |
| `test/memory-capacity.test.ts` | D64 扩容迁移、零配额主题索引与密钥/FTS 清理、`archive_to_topic` 下沉防覆盖、UI 记忆路由回归测试 |
| `test/memory-snapshot-dispatch.test.ts` | 跨 Bot 派活/发消息/追发指令前重冻快照回归测试 |
| `test/memory-closing-audit.test.ts` | 收尾提醒、`memory_search` 读取审计与 `undo` 保护回归测试 |
| `test/memory-events.test.ts` / `test/memory-write-notices.test.ts` | `memory` SSE 事件：事件体作用域、失败不发；以及「每个写入口 → 恰好一条」的清单型守卫（#643） |

### 8.2 当前有意未接线的预留项

以下字段/接口已在配置或类型层预留，但当前版本有意未接线，阅读代码时勿误判为隐式生效：
1. **旧 `MemoryFlushTask`（`autoReview: 'flush'` 独立分支）**：DM 压缩与重置前的后台抢救已由 `app.memory.distill-dm`（受 `autoReview: 'review' | 'both'` 控制）落地，`'flush'` 本身不再单独触发旧 flush 流程。
2. **普通长对话按轮次触发提炼（`MemoryConfig.reviewEvery`）**：目前后台自动提炼分别绑定在任务 `completed` 边界（`app.memory.distill`）与 DM 压缩/重置边界（`app.memory.distill-dm`），普通自由对话尚未按每 N 轮触发后台回顾。
3. **外部 `MemoryProvider`（`MemoryConfig.provider`）**：`MemoryStore.setProvider()` 与 `onMemoryWrite` 钩子已就位，但尚未接入 mem0 / Zep 等外部实现，`provider` 目前保持 `null`。
