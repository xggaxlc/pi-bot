# Pi-Bot 记忆系统接入方案

> 前置：本方案基于 [architecture_review.md](file:///Users/duwei/.gemini/antigravity/brain/60e06419-9923-46f2-ad8b-78f7979f7697/architecture_review.md) 的已定决策——运行时为 `pi-durable`、Bot 至多属于一个 Team、记忆以**插件**形式接入、安全策略为"全局 + Bot 覆盖"。

---

## 0. 目标与非目标

**目标**
- Bot 跨会话记住：**你是谁**（偏好/习惯）、**它自己学到的经验**、**团队/项目的事实与决策**。
- 能找回过去聊过的内容（"上周我们为什么放弃了方案 B？"）。
- 可审计、可手改、可撤销：记忆是你能直接打开看的 Markdown 文件。
- 不破坏 prompt cache，不让上下文无限膨胀。
- 留好接口，以后可接 mem0 / Honcho / Letta 等外部记忆。

**非目标（本期不做）**
- 不以向量库作为主记忆；不做自动抽取全部对话的"黑盒记忆"。
- 不做跨 Bot 的私有记忆互读（Bot 只能读自己的 + 所在 Team 的 + 你的 `USER.md`）。

---

## 1. 业界方案对标与取舍

| 方案 | 核心做法 | 我们采纳的点 |
|---|---|---|
| **Hermes Agent** | `MEMORY.md` + `USER.md`，**字符上限**，会话开始**冻结注入**；`memory` 工具 add/replace/remove，超限报错逼迫整理；SQLite **FTS5** 会话检索；可插拔 `MemoryProvider`（一次只启用一个外部 Provider） | 核心记忆格式、上限策略、冻结快照、FTS5 回忆、Provider 接口 |
| **Claude Code** | 人写的 `CLAUDE.md`（全文加载）+ 自动记忆目录：`MEMORY.md` 作索引（约 200 行上限）+ 主题文件按需读取 | 指令与记忆分离；"索引 + 主题文件"两级结构 |
| **Claude API Memory Tool** | 客户端实现的 `/memories` 虚拟目录，命令 `view/create/str_replace/insert/delete/rename` | 主题文件的工具语义（模型对这套命令熟悉度高） |
| **OpenClaw** | 上下文压缩前触发一次"记忆冲刷"，把即将被摘要掉的信息写入记忆 | 压缩前冲刷（用 pi-durable 的 `beforeCompact` hook 实现） |
| **AGENTS.md 标准** | 仓库根目录放给 Agent 看的指令文件 | Workspace 挂载时自动加载 `AGENTS.md` / `CLAUDE.md` |
| mem0 / Letta | 自动抽取 + 向量检索 / 分层记忆块 | 仅作为可选外部 Provider |

---

## 2. 记忆模型：作用域 × 分层

### 2.1 三个可写作用域

| 作用域 | 文件 | 谁能读 | 谁能写 | 内容 |
|---|---|---|---|---|
| `user` | `data/USER.md` | 所有 Bot | 所有 Bot 直接写入，无需确认（受安全策略 `memory.write.user` 控制，默认 `allow`；事后可在历史中查看、撤销） | 你的身份、偏好、沟通风格、常用环境 |
| `bot` | `data/bots/<id>/memory/` | 该 Bot | 该 Bot | 个人经验、工作习惯、踩过的坑 |
| `team` | `data/teams/<id>/memory/` | 团队成员 | **lead 直接写**；成员提交**提议**由 lead 审核（可配置为自动通过） | 项目事实、架构决策、约定、进度里程碑 |

> [!NOTE]
> 因为 Bot 至多属于一个 Team，一个会话的记忆上下文永远是确定的：`user` + 自己的 `bot` + （若有）唯一的 `team`。不需要组合作用域。

### 2.2 五个层次

| 层 | 内容 | 存储 | 进入上下文的方式 | 写入者 |
|---|---|---|---|---|
| **L0 指令** | `SOUL.md`、`TEAM.md`、Workspace 的 `AGENTS.md`/`CLAUDE.md` | 文件 | 会话开始全文注入 | 人（本插件只读） |
| **L1 核心记忆** | 各作用域的 `MEMORY.md`、`USER.md` | 文件，**有字符上限** | 会话开始**冻结快照**注入 | Agent（`memory` 工具）/ 人 |
| **L2 回忆** | 全部历史会话与任务记录 | `memory.db` FTS5 | 按需：`memory_search` / `session_read` 工具 | 自动索引 |
| **L3 主题档案** | `memory/topics/*.md`，由 `MEMORY.md` 末尾的索引列出 | 文件，单文件有上限 | 按需：`memory_files` 工具读取 | Agent / 人 |
| **L4 程序性记忆** | `skills/<name>/SKILL.md` | 文件 | 只注入技能索引（名称+描述），按需加载正文 | Agent / 人（属 skills 插件，本方案只定接口） |

### 2.3 目录结构

```
data/
├── USER.md
├── bots/<botId>/memory/
│   ├── MEMORY.md                 # L1（含主题索引段）
│   └── topics/*.md               # L3
├── teams/<teamId>/memory/
│   ├── MEMORY.md
│   ├── topics/*.md
│   └── proposals.jsonl           # 成员提交的待审记忆提议
└── memory.db                     # L2 索引 + 记忆变更审计（独立于 runtime.db）
```

`memory.db` 与 pi-durable 的 `runtime.db` **分开**：pi-durable 要求一个进程独占其存储，分库避免耦合，也方便单独重建索引。

---

## 3. L1 核心记忆格式与上限

### 3.1 文件格式

条目式 Markdown，条目之间用独占一行的 `§` 分隔（Hermes 格式，便于按条增删、计数），文件末尾可有一个主题索引段：

```markdown
用户偏好中文回答，代码注释用英文。
§
用户的主力机是 macOS，包管理用 pnpm，不要用 npm。
§
用户不喜欢长篇总结，汇报要先给结论。

<!-- topics -->
- [deploy-notes](topics/deploy-notes.md): 生产部署步骤与回滚注意事项
- [api-conventions](topics/api-conventions.md): 接口命名与错误码约定
```

### 3.2 上限（可在插件配置中调整）

| 文件 | 默认上限 | 参照 |
|---|---|---|
| `USER.md` | 1,500 字符 | Hermes USER.md ≈ 1,375 |
| Bot `MEMORY.md` | 2,500 字符 | Hermes MEMORY.md ≈ 2,200 |
| Team `MEMORY.md` | 4,000 字符 | 团队信息更多 |
| 单个主题文件 | 8,000 字符 | 按需读取，可更大 |
| 主题文件数 / 作用域 | 50 | |

**超限策略**：写入后若超限，**写入失败**并返回错误："当前 2,480/2,500，本次需要 +180。请先合并或删除条目后重试，或把细节移入主题文件。" 模型会当场整理。不静默截断、不自动丢弃。

---

## 4. 读路径：记忆如何进入上下文

### 4.1 冻结快照

- 会话**创建时**（`HarnessOptions.conversationCreated`）读取 `USER.md`、Bot/Team `MEMORY.md`，写入会话文档 `app.memory.snapshot`（`scope: "conversation"`）。
- 记忆的 `section` 只渲染这个快照文档，因此会话期间系统提示稳定，prompt cache 持续命中。
- 会话中途写入的记忆：立即落盘，模型通过工具结果知道自己写了什么；**快照不变**。
- 快照刷新时机：新会话、`reset()`/handoff、压缩完成之后（这些时刻上下文本来就变了，不损失缓存）。UI 也提供手动"刷新记忆"。

> [!NOTE]
> pi-durable 的 section 每次请求前渲染，但只重发变化的部分（作为位置化的 system 条目）。如果以后想要"实时记忆"模式，只需让 section 直接读文件而不是读快照——这里做成插件配置项 `injection: "frozen" | "live"`，默认 `frozen`。

### 4.2 系统提示中的位置与格式

记忆插件贡献的 section（插在 L0 指令之后、其他插件 section 之前）：

```
<memory-guide>    何时写、写哪个作用域、不该写什么（固定文本，见 §5.1）
<user-profile>    USER.md 快照，附 "1,180/1,500 chars"
<bot-memory>      Bot MEMORY.md 快照，附用量
<team-memory>     Team MEMORY.md 快照，附用量（不在 Team 时省略）
```

带上用量数字，模型能自己判断何时该整理。

### 4.3 按需检索（L2 / L3）

模型通过工具主动查（§6），默认**不做**每轮自动检索注入。外部 Provider 启用时可在 `beforeRequest` 中做 prefetch（§8），只作用于当次请求、不写入会话记录。

---

## 5. 写路径

### 5.1 主路径：Agent 通过工具显式写入

`memory-guide` 中写给模型的规则（要点）：

- **该记**：你纠正过它的事；稳定偏好；环境事实（路径、命令、版本）；团队决策及原因；反复出现的问题的解法。
- **不该记**：一次性任务进度（那属于 Task/todo）；能从代码或文档直接查到的内容；**任何密钥/令牌/密码**；未经确认的猜测。
- **作用域选择**：关于你本人 → `user`；关于这个项目/团队 → `team`；关于它自己的工作方式 → `bot`。在 Team 里不确定时默认 `team`。
- 短而具体，一条一个事实；详细内容放主题文件，`MEMORY.md` 里只留索引。

### 5.2 用户主动

- 对话中说"记住……/忘掉……"：模型调用 `memory` 工具执行。
- UI 记忆面板直接编辑文件（§10），保存时同样走 `MemoryStore`，记录审计。

### 5.3 后台回顾（防止"忘了记"）

两个后台任务，默认使用该 Bot 自己的模型（可全局指定统一模型，见下），都以 pi-durable 持久任务实现（崩溃可恢复、可取消）：

| 任务 | 触发 | 做什么 |
|---|---|---|
| `MemoryReviewTask` | `GenerationTask.afterRun` hook 计数，每 N 次运行（默认 8）或会话空闲 10 分钟 | 读取上次回顾以来的对话片段 + 当前记忆，输出增删改操作，经 `MemoryStore` 应用 |
| `MemoryFlushTask` | `CompactionTask.beforeCompact` hook（拿到即将被摘要的 `messages`） | 在这些内容离开上下文前提取值得长期保存的信息（OpenClaw 做法） |

关键约束：
- 这两个任务**不阻塞**会话：`afterRun` 默认不把它们作为 run-end task 挂起（否则会话会一直显示忙），而是创建 `background: true` 的独立任务。`beforeCompact` 中只登记待处理范围，返回 `undefined` 让压缩照常进行。
- 后台写入与 Agent 显式写入走同一套校验（上限、密钥扫描、作用域权限、安全策略）。若用户把某作用域的写入策略改为 `ask`，后台任务的写入会转为待确认项，不直接写。
- 插件配置 `autoReview: off | review | flush | both`，默认 `both`，可对单个 Bot 关闭。
- 回顾/冲刷使用的模型：全局配置 `reviewModel`，**默认不设置 = 跟随该 Bot 自己的模型**；设置后所有 Bot 统一使用该模型（例如指定一个便宜模型省钱）。单个 Bot 也可在 `bot.yaml` 覆盖。

### 5.4 团队记忆的提议与审核

- 成员 Bot 调用 `memory(action="add", scope="team", ...)` 时，若自己不是 lead，写入 `proposals.jsonl`，返回"已提交给 PM 审核"。
- 系统向 lead 主线程投递一条 `write` 条目（不触发模型），lead 下次运行时在上下文中看到；同时 lead 拥有 `memory_proposals(list|accept|reject)` 工具。
- 团队配置 `memoryProposals: review | auto`，`auto` 时直接写入并通知 lead。

### 5.5 `MemoryStore`：所有写入的唯一入口

```ts
interface MemoryStore {
  read(scope: Scope): Promise<{ text: string; entries: string[]; used: number; limit: number; rev: number }>;
  apply(scope: Scope, op: MemoryOp, actor: Actor): Promise<MemoryResult>; // add / replace / remove / file ops
  history(scope: Scope, limit?: number): Promise<MemoryEvent[]>;
  undo(eventId: string, actor: Actor): Promise<MemoryResult>;
}
```

- **并发**：每个文件一把进程内互斥锁；写入采用"写临时文件 + rename"原子替换；文件带 `rev`（存 `memory.db`），外部手改后 mtime 变化会被检测并重新读取。
- **校验链**：作用域权限 → 安全策略（`memory.write.user` 等）→ 密钥扫描（常见 key/token 正则，命中即拒绝）→ 上限检查 → 写入。
- **审计**：每次变更写一条 `memory_events`（时间、作用域、操作、前后内容、执行者 Bot、来源会话/任务、来源类型 `tool|review|flush|ui`），支撑 UI 历史与一键撤销。

---

## 6. 工具接口（提供给模型）

| 工具 | 参数 | 说明 |
|---|---|---|
| `memory` | `action: add \| replace \| remove`，`scope: user \| bot \| team`，`content?`，`old_text?` | L1 条目操作。`replace/remove` 用 `old_text` 子串匹配唯一条目（Hermes 语义）；匹配不到或多处匹配都返回错误并列出候选 |
| `memory_files` | `command: view \| create \| str_replace \| insert \| delete \| rename`，`scope`，`path`，… | L3 主题文件操作，语义对齐 Claude Memory Tool；`create/delete/rename` 自动维护 `MEMORY.md` 的主题索引段 |
| `memory_search` | `query`，`scope?: conversations \| memory \| all`，`limit?`，`since?` | L2 + L3 检索，返回片段、来源会话、时间 |
| `session_read` | `conversationId`，`aroundEntryId?`，`window?` | 展开某条检索结果的上下文 |
| `memory_proposals` | `action: list \| accept \| reject`，`id?` | 仅 Team lead 可见 |

可见性由插件按 Bot 身份决定：不在 Team 的 Bot 看不到 `scope: team`；非 lead 看不到 `memory_proposals`。

---

## 7. L2 回忆索引

### 7.1 数据来源

索引器订阅 `harness.observeCommits()`，对已持久化的条目增量建索引：

| 条目 | 是否索引 | 处理 |
|---|---|---|
| 用户输入、Bot 回答 | ✅ | 全文 |
| Bot 间消息、任务派发/汇报 | ✅ | 全文，标记 `kind` |
| 工具调用结果 | 部分 | 只截取前 2,000 字符，标记 `kind=tool` |
| 思考过程（thinking） | ❌ | 不索引 |
| 压缩摘要 | ✅ | 便于检索长对话的早期内容 |

启动时根据 `memory.db` 中记录的最后已索引 `seq` 补齐；索引可随时整体重建。

### 7.2 表结构（`node:sqlite`）

```sql
CREATE TABLE chunks (
  id INTEGER PRIMARY KEY,
  conversation_id TEXT, entry_id TEXT, task_id TEXT,
  bot_id TEXT, team_id TEXT, kind TEXT, ts INTEGER, text TEXT
);
CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='chunks', content_rowid='id', tokenize='trigram');
CREATE TABLE memory_docs (scope TEXT, path TEXT, rev INTEGER, text TEXT, PRIMARY KEY (scope, path));
CREATE VIRTUAL TABLE memory_docs_fts USING fts5(text, content='memory_docs', tokenize='trigram');
CREATE TABLE memory_events (...);   -- §5.5 审计
CREATE TABLE index_state (key TEXT PRIMARY KEY, value TEXT);
```

### 7.3 中文分词

- 使用 FTS5 **trigram** 分词器：无需额外依赖，中英文混合可用。已在本机 Node v24.16 验证 `node:sqlite` 内置 FTS5 + trigram 可用。
- 已知限制：少于 3 个字符的查询（如"登录"）trigram 无法匹配 → 对短词回退到 `LIKE '%词%'`，并把多个短词拆开求交。
- 排序：BM25 + 时间衰减（近期优先）。
- 以后若效果不够，可替换为 jieba 分词或加向量检索（作为 Provider，见 §8），表结构不变。

### 7.4 检索权限

Bot 只能检索：它参与过的会话（包括它名下的任务线程）+ 所在 Team 的全部会话。Team lead 额外可检索成员的任务线程。

---

## 8. 外部 Provider 接口（预留）

```ts
interface MemoryProvider {
  id: string;
  /** 每次模型请求前，返回要临时附加到本次请求的上下文（不写入会话记录） */
  prefetch?(input: { botId: string; teamId?: string; query: string }, ctx: Context): Promise<string | undefined>;
  /** 每次运行结束后，异步同步本轮对话 */
  sync?(turn: { botId: string; teamId?: string; messages: Message[] }, ctx: Context): Promise<void>;
  /** 内置记忆发生写入时镜像 */
  onMemoryWrite?(event: MemoryEvent, ctx: Context): Promise<void>;
  /** 作为 memory_search 的附加检索源，结果与 FTS 合并 */
  search?(query: string, opts: SearchOptions, ctx: Context): Promise<SearchHit[]>;
}
```

- 与 Hermes 一致：内置文件记忆**始终开启**，外部 Provider **同一时刻最多一个**，作为增强。
- 挂接点：`prefetch` → `GenerationTask.beforeRequest`；`sync` → `afterRun`（后台任务）；`onMemoryWrite` → `MemoryStore` 写入后；`search` → `memory_search` 合并结果。
- 本期只实现内置 `FileMemoryProvider`（即上文全部内容），接口先定死。

---

## 9. pi-durable 接入点

记忆作为一个 extension 安装进 registry，再按插件作用域选给各会话：

```ts
// 伪代码：API 名称以 pi-durable 实际导出为准，在 Phase 0 PoC 中核对
export function createMemoryExtension(deps: { store: MemoryStore; index: RecallIndex; config: MemoryConfig }) {
  return defineExtension({
    name: "memory",
    tools: [memoryTool(deps), memoryFilesTool(deps), memorySearchTool(deps), sessionReadTool(deps), memoryProposalsTool(deps)],
    sections: [
      section("memory-guide", () => MEMORY_GUIDE, { tag: true }),
      section("user-profile", (input) => renderSnapshot(input, "user")),
      section("bot-memory", (input) => renderSnapshot(input, "bot")),
      section("team-memory", (input) => renderSnapshot(input, "team")), // 不在 Team 时返回 undefined
    ],
    hooks: [
      hook(GenerationTask, {
        afterRun: (run, api, ctx) => maybeScheduleReview(run, api, ctx),       // 后台 MemoryReviewTask
        beforeRequest: deps.config.provider ? (req, api, ctx) => providerPrefetch(req, api, ctx) : undefined,
      }),
      hook(CompactionTask, {
        beforeCompact: (c, api, ctx) => scheduleFlush(c, api, ctx),            // 登记待冲刷范围，不阻塞
      }),
    ],
    tasks: [MemoryReviewTask, MemoryFlushTask],
  });
}

// 快照文档
export const MemorySnapshot = defineDoc<{ user?: string; bot?: string; team?: string; takenAt: number }>({
  kind: "app.memory.snapshot", version: 1, scope: "conversation",
  history: "latest", fork: "current", initial: () => ({ takenAt: 0 }),
  checkpointWhen: () => true,
});
// HarnessOptions.conversationCreated(tx, conv) 中写入快照；压缩完成/reset 后刷新
```

会话 → Bot/Team 的映射由领域层维护（会话创建时写入 `app.thread` 文档：`botId`、`teamId`、`role`），记忆插件从中读取当前作用域。

---

## 10. 配置、安全与 UI

### 10.1 插件配置

```jsonc
// data/plugins.json
"memory": {
  "scope": "global",
  "config": {
    "injection": "frozen",
    "limits": { "user": 1500, "bot": 2500, "team": 4000, "topicFile": 8000 },
    "autoReview": "both",            // off | review | flush | both
    "reviewEvery": 8,
    "reviewModel": null,             // null = 跟随各 Bot 自己的模型；填模型 id 则全局统一使用
    "provider": null
  }
}
```

单个 Bot 可在 `bot.yaml` 的 `plugins.memory` 下覆盖（例如某个一次性工具 Bot 关闭 `autoReview`）。

### 10.2 与安全策略的关系

| 能力 | 默认（standard 预设） |
|---|---|
| `memory.write.user` | `allow`（直接写入，事后可在历史中查看、撤销） |
| `memory.write.bot` | `allow` |
| `memory.write.team` | `allow`（lead）/ 走提议（成员） |

### 10.3 UI：记忆面板

- 三个标签：**我的画像** / **Bot 记忆** / **团队记忆**；显示用量条。
- 直接编辑 L1 文件与主题文件；保存经 `MemoryStore` 校验。
- **历史**：按时间列出变更（来源：工具 / 后台回顾 / 压缩冲刷 / 手动），可一键撤销。
- **待审**：团队记忆提议、需确认的 `USER.md` 修改。
- **搜索**：直接调用 L2 检索，结果可跳转到原会话位置。

---

## 11. 实施阶段与验收

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| **M1 核心记忆** | `MemoryStore`（锁、原子写、上限、密钥扫描、审计）；`memory` 工具；快照文档 + 4 个 section；`memory-guide` | 说"记住我用 pnpm" → 新会话中 Bot 主动使用 pnpm；超限写入返回明确错误；写入包含 `sk-...` 被拒绝 |
| **M2 回忆检索** | `memory.db`；`observeCommits` 增量索引与补齐；`memory_search`、`session_read`；trigram + 短词回退 | 能检索到一周前会话中的决策并给出原会话链接；删除 `memory.db` 后重启能完整重建；中文 2 字查询有结果 |
| **M3 自动化与团队** | `MemoryReviewTask`、`MemoryFlushTask`；团队提议流程；`memory_files` 主题文件 | 长对话触发压缩后，被摘要掉的关键决策出现在团队记忆中；成员提议在 lead 处可见并可接受；后台任务不使会话变忙 |
| **M4 UI 与扩展** | 记忆面板（编辑/历史/撤销/待审/搜索）；`MemoryProvider` 接口与 Provider 注册 | UI 改动即时生效于下一个新会话；撤销能恢复到任意历史版本 |

建议的测试：`MemoryStore` 单元测试（并发写、上限、匹配歧义、外部手改检测）；索引器用 pi-durable `MemoryStorage` 构造会话后断言检索结果；后台任务用崩溃重启场景验证不重复写入（`requestId` 去重）。

---

## 12. 风险与待定

| 风险 | 应对 |
|---|---|
| 后台回顾写入低质量/错误记忆 | 默认只做"增"和"改"，删除需显式工具调用；所有自动写入可在 UI 历史中一键撤销；可按 Bot 关闭 |
| trigram 对中文召回不够 | 先上线观察；不够再引入 jieba 或向量 Provider，接口不变 |
| `beforeCompact` / `afterRun` 中创建后台任务的具体 API | 在架构 Phase 0 的 pi-durable PoC 中一并验证 |
| 用户手改文件与 Bot 同时写入冲突 | mtime + `rev` 检测；冲突时以磁盘为准重读并让本次写入失败重试 |

**已确认的决策**

| # | 决策 | 结论 |
|---|---|---|
| 1 | `USER.md` 写入是否需要确认 | **不需要**：默认 `allow`，所有改动进审计历史、可撤销；用户可在安全策略中自行改为 `ask` |
| 2 | 后台回顾/冲刷用的模型 | **可全局设置**（`reviewModel`），**默认跟随各 Bot 自己的模型**；单个 Bot 可覆盖 |
