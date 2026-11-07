# 记忆系统实现补充说明

> 对应 [memory_design.md](memory_design.md)。本文只记录**实现**层面的取舍与偏差，不改设计决策。
>
> ⚠️ 已被 D22/D23 取代：本文写于 team 记忆与「记忆提议」还在的年代。现在记忆只有 `user` / `bot` 两级，`team` 作用域、`team-brief` / `team-memory` section、`MemoryStore.setProposalHook()` / `Platform.notifyProposal()` / `memory_proposals` 工具与表、`/api/proposals` 路由、`PluginServices.memoryProposals` 都已删除。下表相关行保留为当时的实测记录。

## 1. 本次补齐的 6 处差距

| # | 设计 | 实现 |
|---|---|---|
| 1 | §4.2 记忆 section 在 L0 之后、其他插件之前 | `src/plugins/index.ts` 的 `PLUGIN_META` 顺序改为 `identity → memory → security → coding …`；section 的渲染顺序由 extension 顺序决定，实测为 `soul → workspace-rules → memory-guide → user-profile → bot-memory → skills`（当时还含 `team-brief` / `team-memory` 两段，已随 team 删除）。L4 技能索引原本在 identity 里、会插到记忆之前，已挪进 `skills` 插件（`src/plugins/skills.ts`），因此排在最后 |
| 2 | §7.1 工具结果也索引，截断 2000、`kind=tool` | `platform.indexEntry()` 不再跳过 tool 条目，截断 2000 字符；压缩摘要单独标 `kind=summary`；thinking 仍不索引 |
| 3 | §10.1 `limits` / `autoReview` / `reviewEvery` / `reviewModel` 可配 | 新增 `src/memory/config.ts`：`resolveMemoryConfig(bot)` 走 `pluginConfig('memory', …)`（`data/plugins.json` → `bot.yaml` 覆盖），每次调用重新解析。`MemoryStore` 的上限改为**按 bot 解析**（`setLimitResolver` / 构造参数），不再固定常量 |
| 4 | §4.1 `injection: "frozen" \| "live"` | `src/plugins/memory.ts` 的 section 按 bot 配置分支：`frozen` 读 `app.memory.snapshot`（默认，保 prompt cache），`live` 直接读磁盘文件 |
| 5 | §5.4 成员提议后向 lead 投递 `write` 条目（**已删**，见文首标注） | 当时用 `MemoryStore.setProposalHook()` + `Platform.notifyProposal()` 写进 lead 主线程；随 D22/D23 整条链路删除 |
| 6 | §6 `since` 过滤；§4.1 压缩/reset 后刷新快照 | `memory_search` 增加 `since`（ISO 日期或 epoch ms，参数化 SQL）；`memoryProposals` 之外的 `searchDocs/searchChunks` 都支持时间下界。压缩：`hook(CompactionTask, { beforeCompact })` 里刷新快照；reset：`Platform.resetThread()`（新增 `POST /api/threads/:id/reset`）先刷新快照再 `reset()` |

## 2. 顺带修掉的一个真实缺陷

`chunks`/`memory_docs` 的短词检索：**trigram 分词器对少于 3 个字符的查询不抛异常、只返回 0 行**，所以原来「catch 到异常才回退 LIKE」的逻辑永远不会触发，查「登录」这类两字词会静默失败（正是设计 §7.3 点出的坑）。
现在两个检索函数在 *抛异常或返回空集* 时都回退到 `LIKE`，并把查询按空白拆成最多 3 个 token 求交（AND）。SQL 为字面量 + 参数绑定，不拼接用户输入；超过 3 个 token 的部分忽略。

## 3. 未实现 / 有意为之

> ⚠️ 已被 D61（2026-11-07）部分取代：任务收尾后的后台提炼任务 `app.memory.distill`（`src/memory/distill.ts`）已实现，消费 `autoReview`（`'review' | 'both'` 启用）与 `reviewModel`；仅压缩前 `MemoryFlushTask` 与普通聊天按轮次计数的 `reviewEvery` 仍未接线。

- **§5.3 两个后台任务（`MemoryReviewTask` / `MemoryFlushTask`）未实现**。`autoReview` / `reviewEvery` / `reviewModel` 已能解析并暴露（`MemoryConfig`），但没有任何代码消费它们——目前设置为任何值都不会产生行为差异。这是设计里的 M3 阶段，属于已知未完成项，不是"半成品"。
- **`provider` 字段未接线**：`MemoryProvider` 接口（§8）已定死，`MemoryStore.setProvider()` 已存在，但没有注册入口，也没有 `prefetch`/`sync` 挂载点。
- **快照刷新时机是 `beforeCompact` 而不是"压缩完成后"**：pi-durable 的 `CompactionHooks` 只有 `beforeCompact`，没有 after 钩子。在压缩前刷新等价于"压缩后的第一个请求看到新快照"（压缩后必然是新请求），因此行为上满足 §4.1 的意图，但严格说时机在摘要之前。
- **reset 必须走新增的 `POST /api/threads/:id/reset`**：`Conversation.reset()` 没有 hook，无法捕获"别处发起的 reset"。如果将来加了别的 reset 路径，必须同样先调用 `refreshMemory`，否则快照会落后。
- **历史 chunk 的 `ts` 是"首次被观察到的时间"**，不是真实消息时间（pi-durable 的 entry 不带时间戳）。因此对**旧会话**用 `since` 过滤会偏宽/偏严；新消息的 `ts` 是准的。
- 工具结果的 `toThreadEntry` 先截 4000 字符给 UI，索引再截 2000，符合 §7.1。

## 4. 验证

```bash
# 类型检查（两个 program 都要干净）
npx tsc --noEmit -p tsconfig.json     # src/
npx tsc -p scratch/tsconfig.json      # scratch/ 里的 PoC/验证脚本

# 全链路：起临时服务 → 让 PM 调 todo_write → 查索引
PI_BOT_DATA=/tmp/pi-bot-smoke PI_BOT_PORT=3211 npx tsx src/server.ts
```

已实测通过：

- `/api/bootstrap`、`/api/threads`、发消息→`user/tool/assistant` 三轮条目完整。
- `memory.db` 的 `chunks` 表出现 `kind=tool`（`Todo list updated: …`）且可被 FTS 命中。
- `/api/memory/user` 返回配置过的上限（1500）与文件路径；调试期把上限改成 80/40 时，写入确实按 per-bot 值拒绝并给出该值。
- `/api/threads/:id/refresh-memory`、`/api/threads/:id/reset` 均返回 ok，无告警日志。
- 检索：`部署方案`（4 字）命中 2 条；`部署`（2 字）经 LIKE 回退同样命中；`since` 只返回更晚的 chunk。

## 5. 风险

- `resolveMemoryConfig()` 每次 section 渲染都会读 `data/plugins.json` + `bot.yaml`（同步文件读）。个人规模可接受；若要降低开销可加 mtime 缓存。
- `injection: "live"` 会随记忆变化改写系统提示，**主动放弃 prompt cache**；只在确实需要即时性时开启。
- ~~提议通知是"投递即忘"，lead 可能漏看一条提议~~ —— 提议机制已删除（D22/D23），该风险不再存在。
