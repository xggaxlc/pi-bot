# 02 · 核心二：记忆系统

> 代码基线 `b59d744`。【事实】=读代码验证；【推断】=未运行验证；【待测】=需实测。

## 0. 结论

1. **分层骨架是对的，保留**：L1 两份有上限的 Markdown（`USER.md` 全 Bot 共享 / `bots/<id>/memory/MEMORY.md` 私有）+ 冻结快照进提示词 + L2 会话检索（FTS5 trigram）+ L3 主题文件 + 任务后蒸馏。文件为事实来源、SQLite 为派生索引，这条原则也对。
2. **对标 Grok 的最大缺口是“没有时间维度”**：L1 条目没有日期，蒸馏只做“同主题 replace”。因此“新事实优先于旧事实”只能靠模型自己覆盖，没有 journal（带日期的历史）可查“当时为什么这么定”【事实】。建议拆成 **profile（长期事实，覆盖式）+ journal（按日追加，只检索不进提示词）**。
3. **学习循环只覆盖工单**：`app.memory.distill` 只在 `app.assignment.report` 成功时触发（assignment.ts:352-358），**用户与 Bot 的 DM 长对话、分身、定时运行都不会沉淀**【事实】。而 DM 恰恰是用户偏好最多的地方。
4. **检索结果不可定位**：`memory_search` 的会话命中只输出 `[会话 <cid>] 文本`，不含 entryId（platform.ts:2264-2271），`session_read` 又只看最近 400 条（2285）——命中后很难展开原文【事实】。
5. **性能与稳定**：~~`memory.db` 没有 `busy_timeout`（memory/db.ts:22-23）~~ → **M-a 已修**：`bot.db` / `memory.db` 统一走 `src/util/db.ts` 的 `openDb()`（WAL + `busy_timeout=5000` + `foreign_keys`，D135）；L2 索引依赖“每个会话一个进程内 watch”写入（见 01 §2.2 S6），会话未被订阅时就不会被索引【推断，见 §2.2】。

---

## 1. 现状

### 1.1 存储与分层【事实】

| 层 | 内容 | 位置 | 进提示词？ |
|---|---|---|---|
| L0 | SOUL 人设 | `bots/<id>/SOUL.md`（identity 插件 `soul` 段，identity.ts:14-19） | 是，每次请求读盘 |
| L1 user | 用户事实，全 Bot 共享 | `<data>/USER.md`（config.ts:33；store.ts:130-132） | 是（冻结快照） |
| L1 bot | Bot 自己的经验 | `bots/<id>/memory/MEMORY.md` | 是（冻结快照） |
| L2 | 会话分片 `chunks` + `chunks_fts`（trigram） | `memory.db` | 否，`memory_search` 按需 |
| L3 | 主题文件 `topics/*.md`，L1 末尾自动维护索引 | 两个作用域各自的 `topics/` | 只有索引行进提示词 |
| 审计 | `memory_events`（写入、撤销、`search` 读取审计 D46） | `memory.db` | 否 |

上限：`MEMORY_LIMITS` user 2500 / bot 4500 字符（D64，memory-system.md §3.2），超限报错、不截断。条目以独立一行 `§` 分隔。

### 1.2 数据流【事实】

```mermaid
flowchart LR
  T["memory 工具 add/replace/remove"] --> MS["MemoryStore.apply（同步写文件 + memory_events）"]
  UI["记忆管理弹窗 PUT/undo"] --> MS
  D["app.memory.distill（工单成功后）"] --> MS
  MS --> F["USER.md / MEMORY.md / topics"]
  F -->|"applyThread / refreshMemory 时冻结"| SNAP["app.memory.snapshot（每会话文档）"]
  SNAP --> SEC["user-profile / bot-memory 段"]
  W["每会话 watch（Platform.subscribe）"] --> IDX["live-view.indexEntry → chunks"]
  Q["memory_search"] --> IDX
  Q --> DOCS["memory_docs_fts"]
```

重冻时机（D47）：建会话、reset、压缩前（`beforeCompact` 钩子，plugins/memory.ts:240-254）、派活/传话前（`refreshBeforeDispatch`，platform.ts:1641-1648）、用户改记忆/人设/USER.md。**普通用户消息不重冻**。

### 1.3 检索【事实】

- `searchMemory`（platform.ts:2191-2252）：L1/L3 文档检索 owners = `user/global` + `bot/<id>`；会话检索只搜本 Bot 的 `chunks`（`bot_id = ?`）。每次写一行审计。
- `chunks` 每会话保留最新 2000 条（D43，`CHUNKS_PER_CONVERSATION`，memory/db.ts:10）；超窗时空结果会提示（D47）。
- `session_read`：只能读本 Bot 的会话，取 `transcript(…, 400)` 后在内存里按 entryId 找锚点（platform.ts:2274-2291）。

---

## 2. 问题

### 2.1 体验

| # | 问题 | 证据 |
|---|---|---|
| E1 | **没有 journal**：条目无日期；“上周定的方案后来改了吗？”只能去 L2 碰运气 | `splitEntries` 只按 `§` 切（store.ts:498）；条目格式无时间字段（memory-system.md §3.2） |
| E2 | **新旧事实冲突无规则**：两条矛盾的 L1 条目会同时进提示词，模型自己判断 | 无 supersede 机制【事实】 |
| E3 | **DM 对话不沉淀**：用户在 DM 里纠正 Bot 的偏好，只有模型自觉调用 `memory` 才会记住；团队实测过“架构师 0 次写入、dev 13.6h 空窗”（TODO.md:183，**旧实测**） | `scheduleTaskMemoryDistill` 唯一调用点 assignment.ts:354 |
| E4 | **检索命中无法展开**：会话命中不带 entryId；`session_read` 只看最近 400 条，更早的命中展开不了 | platform.ts:2270、2285 |
| E5 | **“刚写的记忆”何时生效不透明**：写入后当前会话提示词不变（冻结），要等下次 reset/压缩/派活；模型靠工具返回值知道（Hermes 做法），用户不知道 | D47；plugins/memory.ts:203-212 注释 |
| E6 | **共享用户记忆没有来源**：哪个 Bot、哪次对话写进 `USER.md` 的，只在 `memory_events` 里，提示词与 UI 列表看不到 | store.ts `persist`（248） |

### 2.2 性能与稳定

| # | 问题 | 证据 |
|---|---|---|
| S1 | ~~`memory.db` 无 `busy_timeout`；`bot.db` 同~~ → **M-a 已修（D135）** | memory/db.ts:22-23；db.ts:28-29【事实，M-a 前】。单进程同步 `node:sqlite` 下锁冲突概率低，但 CLI `doctor`/外部只读脚本与服务并发时会直接 `SQLITE_BUSY`【推断】 |
| S2 | **L2 索引绑在 UI 订阅上**：索引在 `Platform.subscribe` 的 watch 回调里写（platform.ts:1459-1463、1482）；启动时 `reindexThreads` 订阅全部线程兜底（1534-1540）。新建的工单/分身会话如果没人 `subscribe`，其 entry 只在下次重启补索引【推断：需确认所有建会话路径都调了 subscribe；定时会话显式调了（scheduler.ts:1026），工单/分身会话未见显式调用（assignment.ts、subagent.ts 中无 `subscribe`），仅 UI 打开或用户发消息时（platform.ts:889）才订阅】 | 【待测】：派一个工单，不打开 UI，完成后立刻 `memory_search` 工单里的独特字符串 |
| S3 | `searchMemory` 每次写审计行，没有裁剪上限以外的限制；`memory_events` 的 `search` 行会随检索频率增长 | D43 只裁 chunks/audit/approvals；`memory_events` 未见裁剪【事实：applyRetention platform.ts:2402-2445】 |
| S4 | 冻结快照的收益没有度量（TODO“d. 前缀缓存没有度量”） | 【待测】：读 `pi.usage` 里 provider 返回的 cache 读写 token（字段名以 pi-ai `Usage` 为准），按会话统计命中率 |

### 2.3 可维护

| # | 问题 | 证据 |
|---|---|---|
| M1 | 记忆相关逻辑分散在 4 处：`memory/store.ts`、`memory/distill.ts`（857 行）、`plugins/memory.ts`、`platform.ts`（`searchMemory/sessionRead/refreshMemory/saveUserProfile`） | 【事实】 |
| M2 | 三份文档（`memory-system.md` / `docs/archive/memory_design.md` / `docs/archive/memory_implementation_notes.md`）+ TODO 两大节 + D37/D43/D46/D47/D61/D64 | 见 06 |
| M3 | `GUIDE` 提示词（plugins/memory.ts:10-29）里写了“若这条坑对所有 Bot 都成立，在报告里写一句「应进入架构坑表（docs/architecture/pitfalls.md）」”，把记忆系统和文档流程耦合 | 【事实】 |

---

## 3. 目标设计

### 3.1 记忆模型（对标 + 取舍）

| 对标项 | 采纳方式 |
|---|---|
| 每 Bot 自己的 **profile**（长期事实） | = 现 `MEMORY.md` L1，覆盖式，有上限，进提示词（冻结） |
| 每 Bot 的 **journal**（带日期历史） | **新增（需拍板 C2-2：是否引入 journal、保留天数）** `bots/<id>/memory/journal/YYYY-MM-DD.md`，只追加，每条带时间、来源会话 id；**不进提示词**，只被检索 |
| 所有 Bot 共享的**用户记忆** | = 现 `USER.md`，保留；条目加来源标注（见 3.2） |
| 检索工具按需召回 | = `memory_search`，扩展为同时搜 profile / journal / topics / 会话分片，结果带可展开的定位符 |
| 新事实优先 | journal 天然有序；profile 条目带 `updated` 日期；冲突时 `memory replace` 是唯一合法修改方式；检索结果按时间倒序且标注“已被 <日期> 条目取代” |

### 3.2 条目格式（向后兼容的增量）

```markdown
用户偏好中文回复，时间一律用 UTC+8 标注。 <!-- m:2026-11-10 src:dm/c123 -->
§
pi-durable 涉及 API 先读 d.ts 再写代码。 <!-- m:2026-11-08 src:task/t9x -->
```

- 用 HTML 注释携带元数据：渲染给模型时**剥掉**（不占字符、不破坏前缀缓存稳定性），检索与 UI 显示时保留。`bodyLength` 不计注释（与 `<!-- topics -->` 同理）。
- 旧条目无注释 = 日期未知，照常工作；不写迁移（不留兼容层原则针对代码分支，此处是格式可选字段，不需要分支）。

### 3.3 写路径

| 路径 | 现状 | 目标 |
|---|---|---|
| 模型主动 `memory` | 有 | 不变；`add/replace` 自动写元数据注释；同时向 journal 追加一行“改了什么” |
| 工单后蒸馏 | 有（只 bot 作用域） | 不变，泛化为“工作项结束后蒸馏”（work_items 的 assignment / subagent 都适用；routine_run 默认关闭） |
| **DM 蒸馏（新）** | 无 | 触发点：DM **压缩前**（`beforeCompact` 钩子已存在）与 **reset 前**（`resetThread` 已先刷快照）——这两处恰好是“这段对话要从上下文里消失”的时刻；复用 `app.memory.distill` 的无工具短调用、配额与去重规则；输出写 journal，必要时 replace profile |
| journal 自动行 | 无 | 工作项完成（标题 + 一句结论 + workId）、定时任务非静默结果，自动追加到执行方 journal（**不调模型**，零成本） |

### 3.4 读路径

- 提示词：只放 profile（user + bot）冻结快照 + topics 索引行，**不放 journal**。
- `memory_search(query, scope?, since?)` 输出改为带定位符：`[journal 2026-11-08] …`、`[会话 c123#e456] …`；`session_read(conversationId, entryId)` 改为直接用 `entries({ minEntryId, maxEntryId })` 取窗口，不再先读 400 条（pi-durable `Conversation.entries` 支持按 entry id 范围查询【事实：README afterRun 示例用法】）。
- 刚写入的记忆：工具返回值里明确写“本会话提示词在下次重置/压缩后更新”（现返回值只有用量，plugins/memory.ts:72-76）。

### 3.5 索引与 pi-durable 的映射

- **L2 索引从“UI 订阅副作用”改为“提交观察者”**：pi-durable 的 Session 提供 `observeCommits()`（`dist/types.d.ts:1079`）与 Harness 的 `observeConversation()`；目标是一个进程级观察者拿到每个存储后的提交，按 entry 写 `chunks`，与有没有人打开窗口无关。Harness 层是否直接暴露 `observeCommits` 需核实【待测：读 `dist/harness/*.d.ts`，若只有 per-conversation 观察，则在“建会话的统一入口”里登记观察】。
- `app.memory.snapshot` 文档保留（会话级、`checkpointWhen: () => true`）。

### 3.6 模块边界

`MemoryService`（新，`src/memory/service.ts`）统一对外：`read / apply / snapshot / search / readSession / distill(workId|conversationId)`；`platform.ts` 中的 `searchMemory / sessionRead / memoryView / saveUserProfile` 迁入；插件只依赖 `MemoryService` 窄接口。

---

## 4. 迁移步骤

| PR | 内容 | 数据迁移 | 回滚 | 生产影响 |
|---|---|---|---|---|
| M-a | `memory.db` / `bot.db` 统一 `openDb()`：`journal_mode=WAL` + `busy_timeout=5000` + `foreign_keys` | 无 | 回退 | 无 |
| M-b | 检索定位符 + `session_read` 按 entry 范围读 | 无 | 回退 | 模型看到的检索格式变化（需同步工具描述） |
| M-c | L1 条目元数据注释（写入时附加、渲染时剥离、`bodyLength` 不计） | 无（旧条目原样） | 回退后注释会作为正文显示给模型【推断】→ 回滚前跑一次剥离脚本 | 记忆管理 UI 显示日期与来源 |
| M-d | journal：目录、自动行、检索纳入、UI 只读页签 | 新目录 | 回退后 journal 文件闲置，无害 | 新能力 |
| M-e | DM 蒸馏（压缩前 / reset 前），设置开关 `memory.autoReview`（复用现有开关语义；默认开或关 → **需拍板 C2-1**） | 无 | 关开关 | 每次压缩多一次无工具短调用（成本【待测】） |
| M-f | L2 索引改为提交观察者；`reindexThreads` 只做启动补漏，不再长期订阅全部线程 | 无 | 回退 | 启动更快、内存更低【待测】 |
| M-g | `MemoryService` 收口（纯搬移） | 无 | 回退 | 无 |
| M-h | `memory_events` 的 `search` 行纳入保留策略（例如 5000 行） | 删除旧审计行 | 不可逆（只是审计） | 无 |

依赖：M-a 独立先做；M-b、M-c 可并行；M-d 依赖 M-c；M-e 依赖 M-d；M-f 依赖 01 的线程目录改造（C1-i）或单独做。

进度：**M-a 已落地**（D135）：`src/util/db.ts` 的 `openDb()` 是唯一的 SQLite 打开点，`bot.db` / `memory.db` 都改走它；回归在 `test/db-busy.test.ts`。其余未开始。

---

## 5. 风险与取舍

1. **DM 蒸馏会不会把闲聊写成记忆？** 复用 D61 的守卫（≥80% 容量禁 add、禁止流水账、同主题 replace），并且 DM 蒸馏默认**只写 journal**，profile 只允许 replace 已有条目或在用户明确纠正时 add——这条规则写进蒸馏提示词并加单测。
2. **元数据注释会被模型看到吗？** 渲染时剥离，模型看不到；用户手改文件时可能误删注释——无害，只是丢日期。
3. **journal 无上限增长**：按天分文件，检索只扫最近 N 天（默认 90 天，可配）；更早的进 L2 FTS 索引仍可搜。
4. **跨 Bot 记忆隔离不变**：会话检索仍按 `bot_id` 过滤；journal 只对本 Bot 可见；用户记忆共享。TODO“Bot 间通信的记忆核查”第 2 条（发送方搜不到自己发出的内容）的结论“有意隔离”保留，由 journal 自动行补足（“我把 X 派给了 Y #id”）。
5. **不做**：向量检索（无实测痛点，引入新依赖）；外部记忆 provider（`memory/provider.ts` 预留接口保持未接线）。

---

## 6. 验收标准

| 项 | 标准 | 测试 |
|---|---|---|
| 元数据 | add/replace 后文件含注释；冻结快照渲染不含注释；`bodyLength` 与加注释前相同 | 扩展 `test/memory-capacity.test.ts` |
| journal | 工单完成后执行方 journal 当天文件多一行，含 workId；`memory_search` 能命中且带 `[journal 日期]` | `test/memory-journal.test.ts` |
| DM 蒸馏 | 手动 `compact` 一个含“用户纠正偏好”的 DM → journal 增 1 行；闲聊 DM 压缩 → 0 行 | 扩展 `test/memory-distill.test.ts`（faux provider 返回固定决策） |
| 定位符 | 会话命中带 `c<id>#e<id>`；`session_read` 能展开第 1 条 entry（会话 > 400 条时） | `test/memory-session-read.test.ts` |
| 索引不依赖 UI | 不调用 `subscribe` 的会话写入 entry 后，`chunks` 出现对应行 | `test/index-observer.test.ts` |
| busy_timeout | 另一连接持写锁 1 秒期间写入成功（不抛 `SQLITE_BUSY`） | `test/db-busy.test.ts` |
