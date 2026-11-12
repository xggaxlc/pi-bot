# M-b / M-c / M-d / M-e 实施规格 · 记忆系统

> 基线 `origin/master` @ `7ada305`。行号都是这份。只覆盖检索定位（M-b）、条目元数据（M-c）、journal（M-d）、DM 蒸馏（M-e）。
> 不做：M-f 提交观察者、M-g `MemoryService` 搬移、M-h 审计裁剪、向量检索、外部 provider。不新编号。
> 设计原文：[02 §3–§6](02-memory.md)。现状不要在本篇重述，见 [memory-system §3–§6](../../memory-system.md)。决策沿用 [00 的 C2-1 / C2-2](00-overview.md)（建议项，未被否就照做）。
> 展示不在本篇：[07 交互稿](07-web-interaction-draft.md) 写明 Phase 1 不做记忆页。日期、来源、日志页是 [07-web 的 W-l](07-web.md) 和 [07-web-ux §3.7](07-web-ux.md)，依赖 M-c / M-d，另开前端 PR。

## 0. 结论

四项都是纯后端，一个实现 PR 一个项，按 §8 的顺序。文件仍是事实来源，`memory.db` 仍是镜像；本篇不删记忆、不删 journal、不在重建时清空 `memory_events` / `index_state`。

| 项 | 改什么 | 前端 |
|---|---|---|
| M-b | 会话命中带 `c<id>#e<id>`；`session_read` 按 entry 范围读，不再先取最近 400 条 | 无。`GET /api/memory-search` 仍返回字符串 |
| M-c | 写入时附加 `<!-- m:… -->`，注入时剥掉；`bodyLength` 不计注释；非 UI 的 `add` 在 ≥80% 时拒绝 | 无。W-l 以后解析同一段注释 |
| M-d | 每 Bot `memory/journal/YYYY-MM-DD.md`，只追加，不进提示词；检索最近 90 天 | 无。日志页是 W-l |
| M-e | 仅本 Bot 的 DM，在压缩前和重置前蒸馏；默认只写 journal | 无 |

回滚：各自 revert 实现提交。M-c 回滚前先跑剥离脚本（§10）。没有 `settings.yaml` / `bot.yaml` 要改。

## 1. 现状对账

机制见 [memory-system §3–§6](../../memory-system.md)。下面只钉本基线的行，避免和那份文档各写一遍。

| 事 | 现在 | 行 |
|---|---|---|
| 写入 | `memory` 工具 `view/add/replace/remove` → `MemoryStore.apply`。超上限 `ok: false`，不截断、不抛 | 工具 `plugins/memory.ts:39-82`；拒绝 `store.ts:220-226`；落盘 `store.ts:248-266` |
| 上限 | `MEMORY_LIMITS` user 2500 / bot 4500；主题单篇 8000、最多 50 | `store.ts:74-79`。插件可覆盖，`config.ts:39-48` |
| 注入 | `<memory-guide>` 是固定段，正文 `GUIDE` 632 字符，标签由 `section()` 加，不再套第二层 | `plugins/memory.ts:17-33`、`:267` |
| 快照 | `user-profile` / `bot-memory` 读 `app.memory.snapshot`（`user` / `bot` / `takenAt`）。空则整段不渲染。`live` 才每轮读盘 | 段 `plugins/memory.ts:204-232`；文档 `docs.ts:43-61` |
| L2 | 订阅回调 `indexEntry` 入队，50ms 后 `indexChunk`。唯一键 `(conversation_id, entry_id)`，已有则返回 | `platform.ts:1443`、`:1503-1504`；`live-view.ts:707-733`；`db.ts:271-289` |
| 召回 | 文档搜 `user/global` + `bot/<id>`；会话只搜 `chunks.bot_id`。会话行是 `[会话 <cid>]`，**没有 entry id** | `platform.ts:2176-2256` |
| 展开 | `session_read` 用 `transcript(…, 400)` 再在内存里找锚点。`transcript` 只含当前话题 | `platform.ts:2270-2274`；话题范围 `platform.ts:1302-1306` |
| 四张表 | `memory_docs`（L1/L3 镜像）、`chunks`（会话分片）、`memory_events`（审计，不是镜像）、`index_state`（`distilled:<taskId>` 等） | `db.ts:35-83` |
| 启动 | 每次 `reindex()` 后 `rebuildIndexes()`。`upsertMemoryDoc` 文本没变也 `rev+1` 并改 `updated_at` | `platform.ts:515-516`；`store.ts:437-467`；`db.ts:113-134` |
| 蒸馏 | 只有工单 `completed`。`≥80%` 禁 `add` 只在蒸馏后校验和 `GUIDE` 里，**工具 `add` 不拦** | 触发 `assignment.ts:352-358`；闸门 `distill.ts:33`、`:576-578` |

## 2. M-b 检索定位

改前：`searchChunks` 不选出 `entry_id`（`db.ts:323-355`），模型无法把命中交给 `session_read`。改后：会话行变成 `· [会话 c<id>#e<id>] <一行，最多 400 字>`。`c` / `e` 后面就是现有的 conversation id 和 entry id，不加新前缀体系。

文档行维持 `· [<scope>] <文件名>`。journal 行由 M-d 写成 `· [journal YYYY-MM-DD] <该行>`；M-b 先认识这个前缀，目录空则没有这种命中。

`session_read` 不再调用 `transcript`。锚点用已经在用的范围读法（`platform.ts:1929` 的 `entries({ order: 'ascending', minEntryId })`）：

1. 没有 `entryId`：降序取 `window` 条（仍须 `thread.botId === bot.id`，`platform.ts:2272`）。
2. 有 `entryId`：数字不合法就回「没有找到该条目」。从 `max(1, id - half)` 升序读 `window + half` 条，切到 `id + half`。`window` 仍是 2–60，默认 12（`plugins/memory.ts:199`）。
3. 锚点不在这一页：回「没有找到该条目」，不要退回「最近 400 条」。

工具描述各加一句定位符，让模型会把 `c…#e…` 拆进 `conversationId` / `entryId`。只动 `memory_search` 和 `session_read` 的 `description`（`plugins/memory.ts:186`、`:195`）。`GUIDE` 不动。快照因此有 diff，只允许这两处；`prompts/budget.json` 不改，除非某个场景越过现有上限——那就算描述写长了，缩短，不要抬预算。

不改 `since`、审计行、跨 Bot 拒绝。命中仍不把查询词写入 `memory_events`。

## 3. M-c 条目元数据

改前：条目是纯正文，`splitEntries` 按 `§` 切（`store.ts:498`）。改后每条正文后接一个注释，模型看不见：

```
偏好中文回复，时间用 UTC+8。 <!-- m:2026-11-10 src:tool pin -->
```

| 字段 | 规则 |
|---|---|
| `m:` | 写入日，`YYYY-MM-DD`（UTC） |
| `src:` | `ui` / `tool` / `review` / `dm` / `task/<id>` / `subagent/<id>` / `routine/<id>` |
| `pin` | 可缺。有则自动蒸馏不得改这条 |

写入前删掉正文里自带的 `<!-- … -->`，再由仓库补一条。模型不能自己写 `pin`。

`bodyLength`（`store.ts:518`）在去掉 `<!-- topics -->` 之外，再去掉这些注释。加注释不改变已用字数。冻结文档 `AppMemory` 仍存带注释的原文；`memorySection` 渲染前剥掉注释，所以只改注释不会改发给模型的字节，前缀缓存还在。用量尾注 `(已用/上限 字符)` 照旧，用剥过注释的 `bodyLength`。

`replace` / `remove` 的 `oldText` 按剥注释后的正文匹配。`replaceAll`（UI 整篇保存，`store.ts:231`）：剥注释后正文没变的条目，留原注释；新正文或改过的正文写成 `src:ui pin`。避免一次保存把 pin 冲掉。

**pin 什么时候加上。** `source=ui` 的新增或改写：加。`source=tool` 的 `add` / `replace`：仅当本轮用户消息命中 `/记住|记一下|以后都|别忘了|请记得|remember that|don't forget/i` 才加。蒸馏写的条目不加。旧条目没有注释 = 没有 pin。

## 4. M-d journal

改前：没有按日文件。改后只追加，路径 `bots/<id>/memory/journal/YYYY-MM-DD.md`（UTC 日期）。不进 `user-profile` / `bot-memory` / `<memory-guide>`。用户作用域不另开共享 journal；谁写的，记在谁的文件里。

一行一条，不使用 `§`：

```
14:08 完成任务「标题」：结论第一句 <!-- m:2026-11-10T14:08:08Z src:task/<id> -->
```

正文压成一行，最多 180 字。注释不进检索摘要。

| 触发 | 谁写 | `src` |
|---|---|---|
| L1 `add` / `replace` / `remove` 成功 | 同一 `persist` 之后 | 与这次写入的 `source` 相同 |
| 工单完成 | `assignment.ts:352` 旁，不调模型 | `task/<id>` |
| 分身完成且有正文 | `subagent.ts:126` 判定 `completed` 之后 | `subagent/<id>` |
| 定时结果会送达 | `shouldDeliverRunResult` 为真（`scheduler.ts:137`）之后 | `routine/<id>` |

journal 追加失败只打日志，不回滚已经写上的 L1。同一 `add` 命中「已存在」（`store.ts:196`）时不追加第二行。

检索：M-b 的 journal 行只扫文件名日期 ≥ now−90 天的文件（按文件名，不按 `updated_at`）。更早的留在磁盘上，不删。`reindex` 会走到这些 `.md`（`store.ts:445` 递归），镜像进 `memory_docs`，`scope=bot`。

## 5. M-e DM 蒸馏

改前：DM 压缩和重置只重冻快照（`plugins/memory.ts:240-254`，`platform.ts:849-855`），不沉淀。改后在这两处、**重冻之前**跑蒸馏。失败吞掉，压缩和重置照旧（与现在 refresh 的 `catch` 同一条）。

只处理本 Bot 的 DM。工单会话、分身、定时运行不进这里（工单仍走现有 `app.memory.distill`）。`autoReview` 不是 `review` / `both`，或记忆插件没开：不调模型（`distill.ts:753` 的同一判断）。

幂等键 `distilled:dm:<conversationId>:<headEntryId>`，放进现有 `index_state`。同一个 head 只跑一次。

新任务 `app.memory.distill-dm`，入参 `{ conversationId, reason: 'compact' | 'reset', headEntryId }`。不复用 `app.memory.distill` 的 `{ taskId }`（`distill.ts:105` 的键就是 taskId）。模型调用和无工具短输出复用现有助手函数。

窗口里没有用户消息：写 `index_state`，不调模型。有用户消息：调一次。结果只允许 `none` 或一条 journal。profile 只在下面两种情况动，并且仍走 §6 的闸门：

- `replace` 一条**没有 pin** 的现有条目；
- `add`，且窗口里的用户原文命中 §3 的短语，并且当前 <80%。这条加上 pin。

DM 蒸馏没有 `archive_to_topic`，也不得 `remove`。工单蒸馏从 M-c 起就拒绝碰带 pin 的条目（`remove` / `replace` / `archive` 都跳过，原因 `pinned`）。先写主题文件、再删 L1 的顺序保持（`distill.ts:547-560`）；主题没写上就不删。

不调 `refreshMemory`。和现在的工单蒸馏一样，这条 DM 要等下次压缩、重置或派活才进快照。工具返回值在成功写入后加一句「本会话提示词要到下次重置或压缩才更新」（现在只有用量，`plugins/memory.ts:79`）。这一句在工具结果里，不在 `GUIDE`。

## 6. 容量与淘汰

数字不变：user 2500、bot 4500、主题 8000 × 50。80% 线是 `Math.floor(limit * 0.8)`（user 2000、bot 3600），与 `distill.ts:33` 相同。

| 写入 | ≥80% 且已有条目 | 越过硬上限 |
|---|---|---|
| `add`，`source` 为 `tool` / `review` / `dm` | 拒绝。`ok: false`，不抛。文案沿用「超过上限」那条的口吻，写明只能 `replace`，或先写入主题文件再删掉被合并的条目 | 拒绝，不截断 |
| `add`，`source=ui` | 允许，直到硬上限 | 拒绝 |
| `replace` 不增长，或增长后仍 ≤ 硬上限 | 允许 | — |
| 带 pin 的条目 | 蒸馏不能动。模型 `memory remove` 和 UI 删除仍可以，记 `memory_events`，可 undo | — |

接近上限时没有自动删。顺序只存在于蒸馏的选择，不存在于写入器：先 `replace` 同主题，再把没有 pin 的多条归档到已有主题（内容留在 L3，不算丢），做不到就 `none`。禁止按时间丢掉最旧的一条。

用户明确要求记住的事实 = 带 pin 的条目。自动路径碰不到它。没有 pin 的旧条目可以被归档，但必须先落在主题文件里；这是搬移，不是删除。journal 只追加，不占 L1 配额，本篇不淘汰 journal 文件。

注入降级：记忆段不截断。文件超限在写入时已经被拒绝，所以 `user-profile` / `bot-memory` 的正文不会超过上限；主题索引今天就在这段里、不计入 `bodyLength`，本篇不把 journal 再塞进去。空文件整段省略（已是这样）。`<memory-guide>` 永远全文，没有降级。

## 7. 一致性

`memory_docs` 和 `chunks` 是镜像，删了能从 Markdown 和转录建回来。`memory_events` 和 `index_state` 不是镜像：前者是撤销，后者是蒸馏去重。实现不准「删掉 `memory.db` 再重建」当迁移步骤。重建函数只 upsert 文档和补 chunk，不清这两张表。

今天的风险：每次启动 `reindex()` 对每个文件调用 `upsertMemoryDoc`，文本相同也把 `rev` 和 `updated_at` 改掉（`db.ts:113-134`）。`since` 会把没改过的文件当成刚写的。

改法，幂等键沿用现有的：

| 对象 | 键 | 文本或条目未变 |
|---|---|---|
| 文档 | `(scope, owner, path)` | 不增 `rev`，不改 `updated_at`，不重写 FTS 行 |
| chunk | `(conversation_id, entry_id)` | 已是直接返回（`db.ts:280-283`），保持，不要刷新 `ts` |
| 蒸馏 | `index_state` 的 `distilled:…` | 已有则不再调模型 |

`rebuildIndexes()`（`db.ts:153-155`）只在这次 `reindex` 改过行，或自愈时调用。启动不再无条件跑。

自愈：`searchDocs` / `searchChunks` 走 FTS 得到 0 行，但内容表的 LIKE 能命中时，对那一张 FTS `rebuild` 一次再查。一次搜索最多重建一次。幻影行（内容表已删、FTS 还在）靠现有的 JOIN 滤掉；自愈测的是「FTS 空、内容表有」。

## 8. 顺序与 T-d / T-k

M-b 与 M-c 可并行。M-d 依赖 M-c 的注释格式。M-e 依赖 M-d 的追加函数，并依赖 M-c 的 pin 拒绝。

不依赖 T-k，也不依赖 T-d。T-k 截的是 `workspace-rules`（AGENTS.md），不搬 `<memory-guide>`。段顺序仍是 `PLUGIN_META`：`identity` 然后 `memory`（`plugins/index.ts:36-37`），memory 插件内部是 guide → user-profile → bot-memory（`plugins/memory.ts:267`）。T-k 之后这段的位置不变。

T-d 把 `GUIDE` 原样搬到 `prompts/memory/guide.md`（[08-spec #4](08-spec-prompt-move.md)），标签仍由 `section()` 加。本篇四项都不改这段文字。谁先合都行；冲突时以「guide 正文与 `7ada305` 的 `GUIDE` 逐字相同」为准，渲染剥离和工具描述留在调用点。

## 9. 测试

| # | 用例 | 期望 |
|---|---|---|
| 1 | bot 已用 ≥3600 时 `source=tool` 的 `add` | `ok: false`，文件字节不变，无新 `memory_events` |
| 2 | 同一水位 `replace` 成更短的一条 | 成功，`bodyLength` ≤ 4500，注释不计入 |
| 3 | 删光 `chunks_fts` 行、留下 `chunks`，再搜索 | 第一次自愈重建后命中；第二次不再重建 |
| 4 | 连续两次 `reindex()`，文件没变 | 第二次 `rev` 与 `updated_at` 不变；搜索命中同一行。再跑一次 `indexChunk` 仍是一行 |
| 5 | 渲染 `<memory-guide>` 的正文 | 长度 = 632，与今天的 `GUIDE` 逐字相同。四项都不许把它变长 |
| 6 | 会话 >400 条，命中第 1 条 | 结果含 `c…#e…`；`session_read` 能展开它，且不调用 `transcript` |
| 7 | UI 保存整篇，其中一条正文未改 | 这条的 `pin` 还在。带 pin 的条目被工单蒸馏 `archive` 时跳过，L1 还在 |
| 8 | 工单完成；同一天再完成一次 | journal 当天文件有对应行。蒸馏重放不追加第二行 profile，journal 也不重复同一 task id |
| 9 | DM 压缩，用户说过「记住」；另一次压缩没有用户消息 | 前者 journal 增行，且 profile 那条带 pin。后者不调模型，profile 字节不变。有用户消息但没有 §3 的短语时，模型即使返回 `add` 也不改 profile |

1–2 扩 `test/memory-capacity.test.ts`。3–4 新文件 `test/memory-reindex.test.ts`。6 用 02 §6 已点名的 `test/memory-session-read.test.ts`。8–9 扩 `test/memory-distill.test.ts` 与 `test/memory-journal.test.ts`。5 放进现有提示词快照测试：除 M-b 那两句描述外 diff 为空。

## 10. 回滚

| 项 | 做法 | 数据 |
|---|---|---|
| M-b | revert。命中变回没有 entry id 的旧格式 | 无。`chunks.entry_id` 本来就有 |
| M-c | revert 之前跑 `scripts/strip-memory-meta.mjs`（默认 dry-run，`--write` 才改 `USER.md` / `MEMORY.md`）。不剥的话，旧渲染会把注释当成正文 | 剥注释不删事实。不删 `memory_events` |
| M-d | revert。停止再写 journal | **不要删** `journal/`。留下无害，旧代码不读。删除才是不可逆 |
| M-e | revert，或把该 Bot 的 `autoReview` 设为 `off` | 已写入的 journal 行留着。profile 改动仍可按现有 `POST /api/memory/undo` 逐条撤销 |

四项都不做不可逆迁移。重建索引不是不可逆。显式 `memory remove` 和 UI 删除今天就能丢记忆，本篇不新增这种路径；自动路径不能删带 pin 的条目。

## 11. 差异

1. 02 §3.3 写「复用 `app.memory.distill`」。本篇新开 `app.memory.distill-dm`，因为现有任务的状态键是 `distilled:<taskId>`，入参没有会话。
2. 02 §3.2 的注释没有 pin。本篇用可选的 `pin` 落实「不许丢掉用户明确要求记住的事实」，不另加列。
3. `GUIDE` 里的 80% 纪律，工具路径今天不执行。本篇在 `apply` 里对非 UI 的 `add` 拒绝，而不是只写在提示词里。
4. 交互稿没有记忆小节。本篇不改前端；W-l 读的就是这份注释和 journal 文件，不另做 HTTP 资源。
   > 后记（D216 / W-l 段 2）：SPA 读不到磁盘上的 `journal/*.md`，所以补了一条**只读**的 `GET /api/memory/:scope/journal`。profile 那半仍然只用既有的 `GET /api/memory/:scope` —— 「不另做 HTTP 资源」在 journal 这一处不成立。
5. 启动时无条件 `rebuildIndexes()` 改为有变化或自愈才做。这是修镜像，不是 M-f。

## 12. 待拍板

无。C2-1（DM 蒸馏默认开，只写 journal）和 C2-2（要 journal，检索 90 天）仍以 00 的建议项为准。若其中一条被否，对应的 M-e 或 M-d 作废，实现不要开工；M-b 与 M-c 仍可做。
