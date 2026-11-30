# 剩余工作拆单清单（R-01…R-18）

> **状态说明**：截至 `v0.21.2`，本清单中除 `R-04`（不做）与 `R-11`（`W-m` 技能页暂缓，见 D195）外其余项（含 `R-14` `fallbackModel` 设置页 UI）均已落地；现行路线图见 [`ROADMAP.md`](../ROADMAP.md)。
>
> 以下正文为历史核实与拆单依据（基线 `origin/master` @ **`3901608`**，行号以该提交为准；[09-gaps.md](../archive/refactor/09-gaps.md) 与 [09-spec-g7-g13.md](../archive/refactor/09-spec-g7-g13.md) 里的行号已经漂了，不要照抄）。
> 本篇只出拆单，不改代码、不改 00 / 07 / 09 的原文口径。与旧规格冲突的地方，每张单里都写明了「为什么在 3901608 上要改」。
> 上游：[09-gaps.md](../archive/refactor/09-gaps.md)、[09-spec-g7-g13.md](../archive/refactor/09-spec-g7-g13.md)、[07-spec-web-batch2.md](../archive/refactor/07-spec-web-batch2.md)、[02-spec-memory.md](../archive/refactor/02-spec-memory.md)、[10-spec-phase3.md](../archive/refactor/10-spec-phase3.md)、[ROADMAP.md](../ROADMAP.md)。
> 验收判据一律写成**能机器判定**的形状：指名用例文件、指名哪个突变会让它变红，或指名哪条门禁。
> 粒度：一个 R 单 = 一个 agent 工单。预估按「人日」给，标 `n 段` 的单表示要拆成 n 个会话做，**每段都能单独收工、单独过门禁**，段与段之间不留半成品。

## 0. 结论

1. **拆出 18 张单**（R-01…R-18）：可立即开工 **14 张**，阻塞 **3 张**（R-04 等 C9-2、R-11 等 K-b/K-d、R-17 等导出范围拍板），纯文档收口 **1 张**（R-13）。合计约 **21.5 人日**。
   **2026-11-12 拍板（D195）：R-04 不做、R-11 暂缓、R-17 解除阻塞 → 现在可开工 13 张、不做 1 张、暂缓 1 张；已完成 R-02 / R-05 / R-06 三张，R-01 完成段 1。**
2. **有 6 项「以为没做」其实已经在 master**，不要再派：**M-b**（连同 M-c / M-d / M-e 一起）、**G-2**、**G-3**、**W-c**、**W-e**、**W-w**；W 系列另有 W-c0 / W-h0 / W-f / W-k / W-j 的**结果卡**已落地。逐条证据见 §3.1 / §4.1 / §7。
3. **G-7 现在就能开工。** `09-spec-g7-g13.md` §2 写它「跟 C1-f2，不单独开 PR」，但 C1-f2（`work_items` 写路径 #184）和 C1-i（`platform.ts` 拆 Service #237）**都已进 master**，那条约束过期了。规格正文（表结构、口径、接口形状）仍然有效，本篇按 3901608 重指行号，拆成 R-01 / R-02 / R-03 三张单。
4. **G-12 不是纯 P3。** 删 Bot 只把目录移进 `trash/`（`src/domain/store.ts:313` `deleteBot` → `moveBotToTrash`），**两个库里的行一条都不删**；删除路由（`src/routes/bots.ts:190-212`）只结算未完成的工单、删定时任务、移目录。`runtime.db` 的会话 / entry 与 `bot.db` 的 `work_items` / `thread_index` 原样留着。同一个 id 重建 Bot 会把旧对话接回来。建议升 P2，做法见 R-17。
5. **G-13 不需要 Playwright。** 根 `package.json` 与 `web/package.json` 都没有 playwright / chromium 依赖；`09-spec-g7-g13.md` §6 的「系统 Chrome + CDP」仍是增量最小的方案，**新增依赖 0 个**，与「渲染测试不添依赖」的既有口径一致。
6. **一波最多 2 单**（{dev-host} 4 vCPU、门禁 flock 串行）。派单顺序见 §8。

## 1. 总表

| 单号 | 标题 | 优先级 | 预估 | 依赖 | 涉及文件（预估） | 验收判据 | 规格来源 |
|---|---|---|---|---|---|---|---|
| R-01 | G-7 用量采集：`usage_daily` 表 + run 结束写差量 | P1 | 1.5 人日（3 段） | — | `src/domain/db.ts`、`src/runtime/usage-ledger.ts`（新）、`work-task.ts`、`routine-settle.ts`、`conversation-service.ts`、`test/usage-daily.test.ts`（新） | ① DM 一轮 + 一条定时运行各写出一行，`calls` = 助手响应次数（不是会话数）；② 脚本化模型两轮，第二轮 `cacheRead` 进了日表**也**进了比例分子；③ 同一 run 重放两次，`calls` 与四列 token 都不变（幂等键=run 的 entry 区间）；④ 负差量 → 只写一行 warn 日志、该笔不入账、已有行不变；⑤ 中间发生压缩时差量里含压缩调用 | 09-spec-g7-g13 §2 |
| R-02 | G-7 用量接口 `GET /api/usage` | P1 | 0.5 人日（1 段） | R-01 | `src/routes/settings.ts`、`src/runtime/usage-ledger.ts`、`test/usage-api.test.ts`（新） | ① 默认最近 7 天闭区间、带 `timezone`；② `from`/`to` 非法或 `from > to` → 400 且 body 有固定 `code`；③ `totalTokens = input+output+cacheRead+cacheWrite`，`cacheHitRatio` 分母为 0 时是 `null` 不是 `0`；④ 读失败时 body **不含** `SQLITE_` / `no such table`（G-16 的教训） | 09-spec-g7-g13 §2 |
| R-03 | G-7 用量 UI（设置 · 「数据」页签里的用量区块） | P1 | 1.5 人日（3 段） | R-02 | `web/src/features/settings/UsageTab.tsx`（新，当时的计划名是 `UsageSection.tsx`）、`SettingsModal.tsx`、`web/src/lib/usage.ts`（新）、`test/web-render-usage.test.ts`（新） | ① `renderUi` 给 7 行夹具渲染出 7 行、按天倒序；② `cacheHitRatio: null` 显示 `—`，不是 `0%`；③ `costTotalFromProvider === false` 的行有「估算」标记；④ **当时不新增 tab**：`TABS.length` 不变（11 项）——后续 #569 已把用量拆成独立的 `usage` 页签，现 14 项；⑤ `npm run check:web` 绿，首屏仍在 `web/budget.json` 的硬线内 | 09-spec-g7-g13 §2、07-web |
| R-04 | ~~G-7 日预算与超限排队~~（**D195：不做**） | ~~P1~~ **不做** | 2.0 人日 | R-01、**C9-2 拍板** | `src/runtime/usage-ledger.ts`、`src/runtime/work.ts`、`web/src/features/settings/UsageTab.tsx` | 超预算后**新的后台工作**入队不启动、DM 照常跑；断言：把当日 `cost` 加到预算以上 → 派工单后 `work_items` 停在 `queued`，同一时刻 DM 仍能跑完一轮 | 09-gaps §G-7 第 3 条 |
| R-05 | W-i 继续交代：接口与状态纯函数 | P1 | 0.5 人日（1 段） | —（C1-e/D149 已合，`POST /api/tasks/:id/continue` 已在 `src/routes/tasks.ts:86`） | `web/src/lib/continue.ts`（新）、`web/src/lib/api.ts`、`test/continue-state.test.ts`（新） | 纯函数单测：`status=running` → `'interject'`；`failed && failure_reason='turn_limit'` → `'continue'`（其它失败原因与 `completed` → `null`，D190 收窄）；`cancelled` → `null`；把 `running` 判成 `'continue'`、把 `turn_limit` 判定去掉的突变必须变红 | 07-web W-i、07-web-ux §3.4 |
| R-06 | W-i 继续交代：卡片入口与两态文案 | P1（**已落地**，D192） | 1.0 人日（2 段） | R-05 | `web/src/features/board/WorkCard.tsx`、`WorkCardDetail.tsx`（新）、`web/src/lib/workGesture.ts`（新）、`web/src/features/chat/ChatEntryRow.tsx`、`test/web-render-workdetail.test.ts`（新） | `renderUi`：运行中的卡显示「插话」、`failed + turn_limit` 的卡显示「继续交代」（D190：别的终态不给按钮）；点击后 `fetch` 只打一次 `/api/tasks/:id/continue`（stub 计数）；失败时卡上出现错误行而不是空 `catch`；现有 `test/web-render-workcard.test.ts` 12 例断言不改。**落地口径（D192）**：D146 的「继续」与 `continueAffordance()` 是同一个判据、同一条路由 → 合并成一个入口，详情里消费同一个函数 | 07-web W-i |
| R-07 | W-n 未读改推送：`activity` 事件替代 60 秒轮询 | P2 | 1.0 人日（2 段） | — | `src/runtime/live-view.ts`、`src/server.ts`（SSE 事件名）、`web/src/store/createStore.ts`、`web/src/lib/unread.ts`、`test/unread-activity.test.ts`（新） | ① 空闲 60 秒，`/api/unread` 请求数为 **0**（stub fetch 计数，`pollSchedule.ts` 的定时器不再排这个）；② 一条助手回复后侧栏未读数 +1，**不重连** SSE；③ `/api/unread` 路由保留（回归：老页面仍能拿数） | 07-web W-n、07-web-ux |
| R-08 | W-n 侧栏 Bot 状态 + 需要你处理 + 标题栏未读数 | P2 | 1.0 人日（2 段） | R-07 | `web/src/features/sidebar/*`、`web/src/App.tsx`、`test/web-render-sidebar-status.test.ts`（新） | `renderUi`：给 3 个 Bot（空闲 / 在跑 / 需要你处理）断言三种徽标文案；标题栏未读数只在总数 > 0 时出现；无数据时不渲染空壳 | 07-web W-n |
| R-09 | W-j 全局定时任务页（暂停 / 恢复 / 立即运行 / 送达方式） | P2 | 1.5 人日（3 段） | —（S-a/S-b 已合，D151） | `web/src/features/settings/ScheduleTab.tsx`（新）、`SettingsModal.tsx`、`web/src/lib/scheduleRun.ts`、`test/web-render-schedule-tab.test.ts`（新） | ① `renderUi` 列出 3 条计划，`paused` 那条的按钮是「恢复」不是「暂停」；② 四个动作各只打一次对应路由（stub 计数），`/api/schedules/:id/runs` 只在展开时拉；③ 结果卡（`ScheduledReportCard`）现有测试不改 | 07-web W-j |
| R-10 | W-l 记忆页（profile / journal / 条目日期与来源） | P2 | 2.0 人日（3 段） | 分段落地：**段 1 已合（D202，`335d2b2` / #276，`web/src/lib/memoryMeta.ts` 的解析 / 剥离纯函数）**；**段 2 已合（D216，`6b5eaad` / #284，`MemoryTab.tsx` 记忆页 + `GET /api/memory/:scope/journal`）** —— M-b/c/d 已全部落地，见 §7 | `web/src/features/settings/MemoryTab.tsx`（新）、`web/src/lib/memoryMeta.ts`（新）、`SettingsModal.tsx`、`test/memory-meta-parse.test.ts`（新）、`test/web-render-memory-tab.test.ts`（新） | ① `<!-- m:2026-11-10 src:tool pin -->` 解析成 `{day,src,pinned}`，`src` 缺省不崩；② 剥注释后的正文与 `store.ts` 的 `bodyLength` 同口径（夹具对拍）；③ journal 页按日期倒序列出，空目录显示空态；④ 不把注释原文画进气泡 | 07-web W-l、02-spec-memory |
| R-11 | W-m 技能页（来源 / 文件清单 / `skill_save` 产物标记 / 提升审批）（**D195：暂缓**） | ~~P3~~ **暂缓** | 1.5 人日 | **K-b / K-d 未实现**（现在只有 `GET /api/skills/:botId` 一条只读路由，`src/routes/skills.ts:12`） | 待 K-b/K-d 定；预估 `web/src/features/settings/SkillsTab.tsx`、`src/routes/skills.ts` | 依赖未齐，**不排期**；K-b 落地后按「来源枚举 + 文件清单条数 + 提升需审批卡确认」三条写判据 | 07-web W-m、04-spec-skills |
| R-12 | W-g 剩余：单条停止（第二档） | P2 | 1.0 人日（2 段） | 规格缺口，见 §3.5 | `web/src/features/board/WorkCard.tsx`、`web/src/lib/stoppableCount.ts`、`src/routes/tasks.ts`、`test/stop-single.test.ts`（新） | 单条停只影响目标行：同会话另外两条 `running` 仍是 `running`；inbound 行停完后 `stoppableCount` 归零；「全部停止」现有用例不改 | 07-web-ux §3.4、07-web W-g |
| R-13 | 状态收口：把已落地的项写回 ROADMAP / 00-overview | P2 | 0.5 人日（1 段） | — | `docs/ROADMAP.md`、`docs/archive/refactor/00-overview.md` | `ROADMAP.md` 里不再出现「M-b…M-e 未开始」「W-c/W-e/W-w 未开始」；`00-overview.md` 第 29 行不再写 G-2/G-3「待评审」；`node scripts/check-docs-links.mjs` 0 broken | 本篇 §7 |
| R-14 | G-8 备用模型 `fallbackModel` | P2 | 2.0 人日（3 段） | 分段落地：**段 1 = 配置面（D194，已合）**；**段 2 = 线程层切换（D201，已合，判据与切换点见 [`architecture/backend-structure.md`](../architecture/backend-structure.md) 的「备用模型：什么时候切、什么时候不切」）**；**段 3 = 设置页 UI 未做** | `src/domain/types.ts`、`src/domain/store.ts`（`BOT_FIELDS`）、`src/runtime/threads.ts`、`test/fallback-model.test.ts`（新） | ① 没配这个键时 `bot.yaml` 不多字段、行为与现在逐字一致；② 新会话 + 主模型 503 → `pi.agent.model` 是备用，思考档被重钳，时间线有那句 note；③ **已有助手消息的会话不换**、`failure_reason` 仍是 `provider_error`；④ 同 provider 的 `insufficient_quota` / 401 不置标记；⑤ 保存 Bot 其它字段后 `fallbackModel` 还在（这条最容易漏：`BOT_FIELDS` 白名单 + `getBot` 显式解析） | 09-spec-g7-g13 §3 |
| R-15 | G-11 日志关联（`botId` / `conversationId` / `taskId` / `traceId`） | P3 | 1.5 人日（3 段） | —（C1-i 已合，入口已在 `collab-service.ts` 等） | `src/log.ts`、`src/cli/index.ts`、`src/cli/logs.ts`、4 个 Service 入口的包裹、`test/log-context.test.ts`（新） | ① 用户发一条消息时那行日志带 `botId` + `conversationId`；② `host-guard` 拒绝日志**不带**这两个字段；③ 未设 `PI_BOT_LOG_FORMAT` 时行首仍是 `[时间] LEVEL`；④ `logs --work <id>` 能滤出该会话、滤不出正文里只是提到这个 id 的行；⑤ `extra` 为 `Error` 时栈还在、JSON 里没有钥匙字段 | 09-spec-g7-g13 §5 |
| R-16 | G-13 浏览器端到端冒烟（CDP，不引 Playwright） | P3 | 1.0 人日（2 段） | — | `scripts/smoke-web.mjs`（新）、`package.json`（`smoke:web`）、`docs/release/*` 发版清单 | ① 找不到 Chrome 退出码 **2**；② 起临时数据目录 + 脚本化模型，`/health` 200 之后才开浏览器；③ `#chat-input` 送出后 20 秒内页面出现 `smoke-ok`；④ 超时/未捕获异常 → 退出码 1；⑤ `finally` 里三个进程都退出、端口立刻可再绑；⑥ 不写 git 钩子、不改 `ci.yml`、不加 devDependency | 09-spec-g7-g13 §6 |
| R-17 | G-12 数据导出 + 删除级联（两半，见 §5.3） | **P2** | 2.5 人日（3 段） | ~~删除范围待拍板~~ **已拍板（D195）** | `src/routes/bots.ts`、`src/domain/store.ts`、`src/runtime/threads.ts`、`src/domain/db.ts`、`web/src/features/settings/*`、`test/delete-bot-cascade.test.ts`（新）、`test/bot-export.test.ts`（新） | ① 删除后 `runtime.db` 该 bot 的 conversation 行 = 0、`thread_index` 行 = 0、`work_items.from/to` 行数按拍板口径（见 §5.3）对得上；② 同一 id 重建 Bot 后对话为空；③ 导出 zip 里含 SOUL / 记忆 / 技能 / 会话 Markdown，条目数与库内对得上；④ 反向对照：不勾「连对话一起删」时两个库的行**仍在** | 09-gaps §G-12、10-spec-phase3 |
| R-18 | T-i 开发者视图里的本轮提示词 | P3（**已落地**，D207） | 1.0 人日（2 段） | — | `src/routes/threads.ts`、`web/src/features/chat/*`、`test/prompt-preview.test.ts`（新） | 只在开发者视图出现；预览内容与实际发给模型的那条 `modelText` 逐字相同（同一次请求内对拍）；普通视图的 DOM 里没有这段 | 10-spec-phase3、07-web（开发者视图） |

## 2. G-7 用量（R-01…R-04）

### 2.1 pi-durable / pi-ai 实际暴露了什么（核实于 3901608）

**没有 usage 事件流。** 用量是**会话级累积文档**，不是推给我们的事件：

- `node_modules/@earendil-works/pi-durable/dist/harness/usage.d.ts`：
  - `UsageState = { models: Record<"provider/modelId", Usage>, tools: Record<toolName, Usage> }`，注释写明「Ledger of one conversation's own spend: its entries, and compaction summarization attempts」——**压缩调用的花费也在里面**。
  - `UsageDoc: ConversationDocToken<UsageState>`，写法是 `recordUsage(tx, conversationId, bucket, key, usage)`（在写响应的那次 commit 里累加），合计用 `addUsageState(sum, state)`。
  - 读法：`tx.doc(UsageDoc, conversationId)`（`dist/types.d.ts:942` 的重载）。**没有** `watchUsage` / `onUsage` 之类。
- `node_modules/@earendil-works/pi-ai/dist/types.d.ts:285` `Usage`：`input` / `output` / `cacheRead` / `cacheWrite` / `cacheWrite1h?` / `reasoning?` / `totalTokens` / `cost{ input, output, cacheRead, cacheWrite, total, totalFromProvider? }`。
  - `cost.total` = 「provider-reported billed cost when supported, otherwise the catalog estimate」；**`totalFromProvider`** 就是「这一笔是不是实报」，`estimated` 列直接取 `totalFromProvider ? 0 : 1`。09-spec §2 写「供应商实报优先」，没说字段名，这里补上。
- 我们自己的用量口径（**不要混**）：`src/runtime/live-view.ts:302-303` 的 `promptTokensOf` = `input + cacheRead + cacheWrite`，那是**上下文环**（这一次塞进窗口的 prompt），不含 `output`。09-spec §2 的「总 token」= 四数相加，与 pi-ai 的 `totalTokens` 同式；两个数**不能**互相替代。
- 今天能看到的花费只有 `work_items.cost` 一列（写在 `src/runtime/routine-settle.ts:188` 的窄 UPDATE 里，`types.ts:128/254/357` 是类型），DM 没有。

**结论：采集只能靠「一次 run 结束时读 `UsageDoc`，减去上次读到的值」。** 这决定了 R-01 必须自带一个游标，否则重放会把差量再加一遍。

### 2.2 相对 09-spec §2 要改的三处

| 09-spec 原文 | 3901608 上的实际情况 | 本清单的处理 |
|---|---|---|
| 「跟 C1-f2，不单独开 PR」 | C1-f2 的写路径 #184 已进 master，`work_items` 已有 `cost`；C1-i #237 也已合 | 约束作废。G-7 可以单独开 PR，拆 R-01 / R-02 / R-03 |
| 「日表放在同一个 PR 的后一个提交，挂到那时唯一的 run 结束点」 | 现在有**三个**结束点，不是「唯一」：`work-task.ts:901` `settleAssignmentRun`（工单/分身）、`routine-settle.ts:100` `settleRoutine`（定时）、DM 轮末（`conversation-service.ts`） | R-01 拆成三段：表 + 差量函数（段 1）→ 挂两个后台结束点（段 2）→ 挂 DM（段 3）。每段单独可跑 |
| 「UI 本篇不做」「设置不加 tab」 | 设置页已经有 **`data`（数据）页签**（`SettingsModal.tsx` 的 `TabId` 当时 11 项，含 `data`；现 14 项，用量已是独立的 `usage` 页签） | 用量最初做成 `data` 页签里的一个区块（R-03），当时**不新增 tab**；#569 起拆成独立的 `usage`「用量」页签（`UsageTab.tsx`）。「上下文用量」的环仍进开发者视图，两者不画在同一个组件里 |

### 2.3 表与幂等（R-01 的实现要点）

按 09-spec §2 的建表语句不变：

```sql
CREATE TABLE usage_daily (
  day TEXT NOT NULL, bot_id TEXT NOT NULL, model TEXT NOT NULL,
  input INTEGER NOT NULL, output INTEGER NOT NULL,
  cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
  cost REAL NOT NULL, calls INTEGER NOT NULL, estimated INTEGER NOT NULL,
  PRIMARY KEY (day, bot_id, model)
);
```

新增一张游标表（09-spec 只说「以 run 的 entry 范围为界」，没说存哪；`UsageDoc` 是累积值，必须落一个水位）：

```sql
CREATE TABLE usage_cursor (
  conversation_id TEXT PRIMARY KEY,
  models TEXT NOT NULL,      -- JSON：{ "provider/modelId": Usage }
  last_entry_id INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
```

- 一次 run 结束：读 `doc(UsageDoc, cid)`，按 `models` 逐键减游标里的同键值，把**非负**差量加进今天的行；然后整份写回游标。
- 负差量（`replace` / 回滚 / 压缩重写导致）→ 只写一行 warn、**不写日表**、游标照常推进。这一条是「不要把整天加爆」的唯一保证，必须有单测。
- 重放：同一次 commit 之后再读，差量恒为 0，所以幂等天然成立；测试要显式跑两遍并断言 `calls` 不变。
- `tools` 桶不进表（09-spec §2 已定）。
- `day` 按 `resolveDefaultTimezone()` 切（`src/domain/cron.ts`），API 把时区名带回去；改时区不重分历史行。

### 2.4 C9-2「每日预算」的建议（R-04）

**建议做，但排在 G-7 的采集 + UI 之后，且默认关。** 理由与取舍：

- 做：多 Bot + 定时 + 分身并行是这个产品的主要用法，`cost` 已经在账本里，预算只是在派单前查一次今日行，成本很小。
- 默认关、按 Bot 设、只拦**新的后台工作**：09-gaps §G-7 第 3 条已经写死「后台排队 + 提醒，DM 照常」，本清单不改这个口径。
- 不做：超预算后**中止在跑的**工作（会把长任务砍在半路，且与「全部停止」重叠）。
- 拍板前 R-04 不排期，R-01…R-03 不受影响。

## 3. W-g…W-n（R-05…R-12）

### 3.1 先把「已经做了的」摘出去（核实于 3901608）

原估「W-g…W-n 约 15 人日」里，**一半已经落地**：

| 项 | 状态 | 证据 |
|---|---|---|
| W-c0 渲染测试基座 | **已落地** | `test/helpers/web.ts` 的 `renderUi`、`test/web-render.test.ts`、`test/web-render-workcard.test.ts` |
| W-h0 一项工作一张卡 | **已落地**（PR #110） | `web/src/lib/workCard.ts` 的 `buildWorkCardLayout`、`web/src/features/board/WorkCard.tsx` |
| W-f store + hash 路由 | **已落地**（D173，PR4a–4e） | `web/src/store/{createStore,reducers,route,state,useStore}.ts`、`web/src/features/{chat,board,settings,inspector,sidebar,dialogs}/` |
| W-c 渲染隔离（三刀） | **已落地** | `web/src/features/chat/LiveBubble.tsx`（是列表的**兄弟**不是内部）、`ChatEntryRow.tsx`（`memo` 比较 `entry.id` + `seq`） |
| W-e 文案与计数 | **已落地**（G-23/24/25） | `web/src/lib/stoppableCount.ts`、`StopAllDialog.tsx`、`test/stop-all.test.ts` |
| W-w 不解析给模型看的文本 | **已落地** | `web/src/lib/legacyTaskRef.ts`、`dispatchCollapse.ts`（服务端只认 `isDispatch`） |
| W-k 决定卡 | **已落地**（C1-d/D148，含 G-27） | `web/src/features/board/DecisionCard.tsx`、`web/src/lib/{workDecision,decisionAnswer}.ts` |
| W-j 的**结果卡** | **已落地**（S-a/S-b，D151） | `web/src/features/board/ScheduledReportCard.tsx`、`web/src/lib/scheduled-report-stack.ts` |
| W-h 的**进展折叠** | **已落地**（C1-d 那一半） | `workCard.ts` 的 `WorkStageKind` 含 `'progress'` / `'round'`，`work-progress` 挂到已有卡上 |
| W-i 继续交代 | **未做** | `WorkCard.tsx:85` 的 `canContinue` 只覆盖 `failureReason === 'turn_limit'`（撞轮次上限），不是 W-i；前端 grep 不到 `continueId` |
| W-n 侧栏状态 / activity 事件 | **已落地**（R-07 段 1 / D198 + R-08 / D200） | 后端在写路径推 SSE `activity`（`src/runtime/platform.ts` 的 `publishActivity`）；前端在 `web/src/lib/unreadFeed.ts` 收（`activity` 替换行 + 重连整拉），侧栏三态徽标 `botStatusOf()`、标题栏 `totalUnread()` |
| W-l 记忆页 | **已落地**（R-10 段 2 / D216） | `web/src/features/settings/MemoryTab.tsx`（设置第 13 个页签）：条目画 `parseMemoryMeta().body` 与 `day` / `src` / `pin`，journal 按日倒序、空目录给空态；profile 复用既有 `GET /api/memory/:scope`，journal 走新增的只读面 `GET /api/memory/:scope/journal`（行尾注释由后端 `journalHitLine` 剥）；`test/web-render-memory-tab.test.ts` + `test/memory-journal-route.test.ts` |
| W-m 技能页 | **未做且阻塞** | 只有 `GET /api/skills/:botId`（`src/routes/skills.ts:12`），没有来源 / 文件清单 / 提升审批；K-b、K-d 未实现 |
| W-g 的两档停止 | **一半** | 预览弹窗 + 回执已随 C1-c/D147 落地（`StopAllDialog.tsx` 读 `/api/bots/:id/stop-all/preview`）；**单条停止没有入口**（`WorkCard.tsx` / `RightTaskPanel.tsx` 里 grep 不到停止动作） |

拆完的实际单数：**W 系列 8 张**（R-05…R-12），其中可立即开工 6 张、阻塞 1 张（R-11）、规格缺口 1 张（R-12）。

### 3.2 依赖顺序

`R-05 → R-06`（同一块，先纯函数后组件）；`R-07 → R-08`（先推送再界面）；`R-09`、`R-10`、`R-12` 三条互不依赖，可与上面任意一条并行（但受 §8 的一波 2 单限制）。`R-11` 等 K-b / K-d。

### 3.3 每张单的「不要做什么」

- R-06：`WorkCard` 的 D146「继续」与 `continueAffordance()` **是同一个判据、同一条路由**，必须合并成一个入口（D192）；**不要**在组件里另写一套 `status === …`，也**不要**为「继续交代」另造一条后端路由（`resumeRound` 的语义在 `continueTask()` 里，不在卡片里）。
- R-07：**不要**删掉 `/api/unread` 路由。老页面（缓存里的旧前端）还在用它；`test/` 里也有用例钉着它。
- R-08：**不要**为了侧栏状态新起一个轮询。W-n 的验收就是「空闲 60 秒 0 次请求」。
- R-09：**不要**把全局页做成新 tab 之外的东西 —— 它进设置（`TabId` 加一项），和 R-03 的用量区块一样，改 `SettingsModal.tsx` 的 `TABS` 会撞车，**R-03 与 R-09 不能同时开**。
- R-10：`<!-- m:… -->` 的解析只能有一处。R-10 的 `memoryMeta.ts` 与后端 `src/memory/store.ts:109` 的 `ENTRY_META_SOURCE` 用同一套正则口径，测试用同一组夹具对拍，避免两套剥离规则。

### 3.4 首屏体积约束

R-03 / R-06 / R-08 / R-09 / R-10 都会往 `web/src` 加代码。规矩沿用 [07-spec-web-batch2 §4.4](../archive/refactor/07-spec-web-batch2.md)：

1. 设置页内的东西本来就在 `SettingsModal` 的懒加载 chunk 里，**不进首屏**，加多少都不抬首屏；但**新组件必须挂在设置页或懒加载弹窗下**，不许从 `App.tsx` / `ChatArea.tsx` 静态引用。
2. R-06 / R-08 会碰首屏（`WorkCard` 在时间线上、侧栏在首帧）。每张单都要跑 `npm run check:web`，`web/budget.json` **不许上调**；超线就把新代码按 §4.4 的规矩拆进懒加载 chunk。
3. 每张单的 PR 回执要贴 `check:web` 的四行原始输出。

### 3.5 R-12 的规格缺口（先拍板再开工）

`07-web-ux.md` §3.4 只给了**交互**（「两档停止：这一轮 / 全部」与「单条可以单独停」），没给：

- 单条停止的**接口形状**（是 `POST /api/tasks/:id/cancel` 还是复用 `stop-all` 的 `taskIds`？`src/routes/tasks.ts` 现在只有 `/continue`，没有 cancel）；
- 停掉一条 inbound 之后**回执**写给谁（派单方？本方？两方？）；
- 与 `stopAllWork` 的**并发**（单条停止和全部停止同时按下去会怎样）。

**建议**：由 PM 让架构师先补这三行到 07-web-ux §3.4（半天），再派 R-12；否则实现方只能自己发明约定。这也是本单把它列为「规格缺口」而不是「可直接开工」的原因。

## 4. M-b 记忆按 entry 范围读（**已落地，不派单**）

### 4.1 结论

**M-b 已经在 master 上，连同 M-c / M-d / M-e 一起。** 不派实现单；只派 R-13 把状态写回文档。

| 项 | 证据（核实于 3901608） |
|---|---|
| M-b 命中带 `c<id>#e<id>` | `src/memory/service.ts:219`：`.map((hit) => `· [会话 c${hit.conversationId}#e${hit.entryId}] …`)` |
| M-b `session_read` 按 entry 范围读 | `src/plugins/memory.ts:189-197`：描述里写明 `entryId` 是 `#e…`，参数直接透传 `aroundEntryId`；`test/memory-session-read.test.ts` 存在 |
| M-c 条目元数据 `<!-- m:… -->` | `src/memory/store.ts:98-122`（`ENTRY_META_SOURCE` 正则 + 剥离函数）、`:596-600`（写注释）；`test/memory-entry-meta.test.ts` |
| M-d journal | `src/memory/journal.ts`（`appendJournalLine`，`:86` 写 `<!-- m:… -->`）、`test/memory-journal.test.ts` |
| M-e DM 蒸馏 | `src/memory/distill.ts`（`journal` 是默认落点，`:880-896`）；`test/memory-distill.test.ts` |

### 4.2 剩余风险（不是 M-b 的活，但派单前要知道）

1. **`session_read` 只覆盖当前话题。** `platform.transcript` 的话题范围没变（02-spec-memory §2 的「`transcript` 只含当前话题」仍然成立），所以命中落在**已归档话题**里时，`entryId` 范围读仍可能读不到。现有用例只钉了同一话题内的展开。
2. **`memory_search` 的会话命中仍不写 `memory_events`**（02-spec-memory §2 已定，不改）。
3. 提示词侧只多了两句描述（`plugins/memory.ts:162`、`:189`），`prompts/budget.json` **不许上调**；如果某个场景越线，缩短描述，不是抬预算。

### 4.3 验收判据（复核用，不新建用例）

- `PI_BOT_TEST=1 npx tsx --test test/memory-session-read.test.ts`、`test/memory-entry-meta.test.ts`、`test/memory-journal.test.ts` 三个文件全绿；
- 突变对照：把 `service.ts:219` 的 `#e${hit.entryId}` 删掉 → `memory-session-read` 必须变红（这是它存在的意义）；
- `npm run prompt:snapshot` 的 diff 只允许那两句描述。

## 5. T-i / G-12

### 5.1 T-i 开发者视图里的本轮提示词（R-18）

**做，P3。** 现状：`10-spec-phase3.md` 覆盖到 P-c / T-j 等，**T-i 没有实施步骤**（`ROADMAP.md` 的「未开始（这份规格没写实施步骤）」那段点名了它）。所以 R-18 的实现方要自己补两行设计，约束是：

- 只在开发者视图出现（现有 `showThinking` / `showTools` 那套开关旁边，不新开持久化字段）；
- 预览的正文必须就是本轮发给模型的那条 `modelText`（`live-view.ts` 里已经有它的来源路径），**不许**在前端重新拼一遍——两份真相一定会漂；
- 不把提示词写进日志、不写进 `memory`、不进 `entries` 表。

**落地（D207，R-18）**：开发者视图（已有的 `ui.showTools` 开关）→「底座运行监控」里的**本轮提示词**区块，能看到本轮提示词，用于排查：正文取自转录里那条 entry 的 `model[0].content`（provider 收到的那一份，不是气泡里剥过前缀的显示文本），只读、不入库；旁边用 entry 序号 / 时间 / 字符数说明是哪一轮。接口 `GET /api/threads/:conversationId/prompt-preview`，空态 200（`no-round` / `unavailable`）。判据 `test/prompt-preview.test.ts`（provider 侧 / 接口 / DOM 三方逐字对拍 + 反控 + 空态 + 接线）。

### 5.2 G-12 的两半

`09-gaps.md` 把 G-12 写成一句「没有数据导出；删除 Bot 后会话是否残留【待测】」。核实之后这是**两件独立的事**，一张单里做完太长，R-17 拆成三段：

| 段 | 内容 | 判据 |
|---|---|---|
| 1 | 删除级联（先做，它是「同一 id 重建后旧对话回来」这个 bug 的修） | 见 §5.3 |
| 2 | 「连同对话记录一起删」的选项（默认**不**勾） | 反向对照：不勾时两个库的行仍在 |
| 3 | 导出这个 Bot（SOUL / 记忆 / 技能 / 会话 Markdown → zip） | 条目数与库内对得上、zip 可解开、不含 `runtime.db` 整库 |

### 5.3 删除 Bot 到底残留什么（核实于 3901608）

**代码路径是确定的。** `DELETE /api/bots/:id`（`src/routes/bots.ts:190-212`）只做三件事：

1. `platform.settleTasksOfDeletedBot({ botId, botName })`（`collab-service.ts:301`）—— 把**未完成**的工单结算掉，顺带 decline 掉这些会话上挂着的审批；它**不删行**。
2. `platform.deleteScheduledTasksForBot(id)` —— 删该 Bot 的定时任务。
3. `platform.store.deleteBot(id)`（`src/domain/store.ts:313`）—— 注释写明「Not `rm -rf`」，只是 `moveBotToTrash(botId)` 把目录移进 `<数据>/trash/`。

**没有任何一步碰 `runtime.db` 或 `bot.db` 的会话行。** 具体残留：

| 库 | 表 | 残留 |
|---|---|---|
| `runtime.db` | 会话文档 + entries（pi-durable 的 `conversations` 与 entry 表） | **全部残留**。这是 Bot 的 DM 与它所有 worker 会话的正文 |
| `bot.db` | `thread_index`（P-b / D178） | **残留**。`listThreads(botId)` 仍能列出死 Bot 的线程；`collab-service.ts:305` 正是靠它去找要 decline 的审批 |
| `bot.db` | `work_items`（C1-f2 之后唯一账本） | **残留**。`settle` 只把未完成的翻成 `failed` 并写 progress「失败（执行方已删除）」，行不删 |
| `bot.db` | `scheduled_tasks` | **确实被删**（DELETE 路由先调 `deleteScheduledTasksForBot`）——这是唯一真的会被清的一类 |
| `bot.db` | `usage_daily`（R-01 之后） | 会残留 —— R-01 设计时就要按 `bot_id` 可删想清楚 |
| `<数据>/uploads/` | 该 Bot 上传的文件 | **已核实**：随 `bots/<id>/` 整目录一起进 `trash/`（`trash/<id>--<时间>/uploads/…` 仍在），没有落在原路径 |

**影响**：① 隐私上，删了 Bot 对话还在盘上，且「回收站清空」只清 `<数据>/trash/`，不碰两个库；② 功能上，**同一个 id 重建 Bot（`createBot` 的 `assertBotIdAvailable` 只看目录）会把旧对话原样接回来**——用户看到的是「刚建的 Bot 里有一堆不认识的历史」。这不像 P3，**建议按 P2 做**。

**实测两轮，结论一致**（一次性数据目录，数字见 §10.1 / §10.2）：

- 删完之后计数**一条不少**：`runtime.db` 的 conversations / entries / submissions / tasks / documents，`bot.db` 的 `thread_index` / `work_items`。
- **重启不回收**：新进程启动只打一行 `thread_index reconciled: N entry(s)`，那是把孤儿的 `thread_index` 行**重写**一遍，不是清掉。
- `GET /api/bots` 里已经没有这个 Bot（404），但库里全在。
- **孤儿会污染「按 Bot 聚合」的统计**：`work_items.executor_bot_id` / `thread_index.bot_id` 仍指向已删 Bot，用量 / 成本 / 进度按 bot 分组时都会把它们算进去。**这条直接影响 R-01**：`usage_daily` 的 `bot_id` 必须按「Bot 可删、行可清」设计，否则删掉的 Bot 的用量永远留在表里。
- 还有**只增不减**的一侧：结算未完成工单时会往会话里**补写** entry（第一轮 entries 6 → 8），所以「删 Bot」不会让行数下降，方向可能是反的。

## 6. G-8 / G-11 / G-13

三项在 `09-spec-g7-g13.md` 里都已经写到「可直接开工」的粒度，本清单只补 3901608 上的复核对齐与取舍，**不重写规格**。

### 6.1 G-8 备用模型（R-14，做）

- **做。** 规模在 2 人日，规格 §3 已经写死「不换已有上下文的会话」「同 provider 的配额不切」「备用也失败就停」三条，没有新的设计问题。
- **核实**：`grep -rn fallbackModel src/` 在 3901608 上**无结果**，确实没做。
- **唯一容易踩的坑**（本篇额外提醒）：`BotConfig` 新增字段必须同步 `src/domain/store.ts` 的 `BOT_FIELDS` 白名单，并在 `getBot` 里显式解析，否则保存一次 Bot 别的字段就会把 `fallbackModel` 静默丢掉——所以 R-14 的验收第 ⑤ 条专门钉这个。
- **不做**：第三个模型、失败轮中途换模型（pi-ai 对 Anthropic 输出中途 fallback 直接抛错）、跨 Bot 的全局开关。

### 6.2 G-11 日志关联（R-15，做，但缩范围）

- **做**，按规格 §5 的两个提交来（提交 1 纯搬移的空 diff 已经不需要了：C1-i 的 Service 入口已在 `collab-service.ts` / `conversation-service.ts` / `routine-*` 上，直接包）。
- **核实**：`src/log.ts` 的 `emit`（`:6-11`）仍然只有 `[时间] LEVEL scope: message` + `format(extra)`；`src/cli/logs.ts` 里 grep 不到 `work` / `task` 过滤 —— 与规格一致，没做。
- **缩范围**：只包规格点名的四个入口，不做全局 ALS 传播（底座阶段在新 tick 上恢复，传不过去是已知代价）。
- **不做**：`journalctl` 接入（生产若走 journald，`--work` 够不着，规格已接受）。

### 6.3 G-13 浏览器端到端冒烟（R-16，做，不引依赖）

- **做**，用规格 §6 的 CDP 方案，**不加 Playwright**。
- **核实**：`web/package.json` 的 devDependencies 是 11 项，没有 playwright / puppeteer；根目录 devDependencies 只有 4 项（`@types/node`、`@types/ws`、`tsx`、`typescript`）。`.githooks/pre-push` 只跑 `npm run check:web`，不涉及浏览器。所以「最小增量」= 一个 `scripts/smoke-web.mjs` + 一条 npm script，**新依赖 0**。
- **不做**：派工单 / 工作卡 / 全部停止的冒烟（规格已划出去，那三件分别由 `test/web-render-workcard.test.ts` 和 C1-c 的用例守）；不进 CI、不进 pre-push。
- 通过在 20 秒内看到 `smoke-ok`，超时退出码 1，找不到浏览器退出码 2（**2 在发版清单里记「没跑」，不记绿**）。

## 7. G-2 / G-3 落地状态复核

`00-overview.md` 第 29 行说这两项「已实现、待评审」。**核实于 3901608：两项都已合入 master，并带了用例。** 那句是过期文字，R-13 顺手改掉。

| 项 | 实际状态 | 证据 |
|---|---|---|
| **G-2** 没挂工作目录的 Bot 借用别人的 | **已完成**（T-b，D141，PR #108） | `src/domain/store.ts` 的 `resolveCwd` 不再回退 `listWorkspaces()[0]`；`test/resolve-cwd.test.ts` 存在，且它是**突变可控**的：把 `resolveCwd` 改回旧写法，该用例必红 |
| **G-3** 升级不装依赖、探活失败不回滚 | **已完成**（并入 P-h，D138） | `src/cli/update.ts` 的 `UPGRADE_STEPS` 已是 `['preflight','backup','pull','deps','typecheck','build','sync','restart','probe','rollback']`（`:330`）；`:568` 判 lockfile 是否变化、`:700` 走 `npm ci`；`:580` 的 `rollback()` 回旧 commit + 恢复两份库 + 重启 + 二次探活，失败时把手工步骤逐条打印（`:655`）。`test/upgrade-guard.test.ts` 存在 |

**剩下的是什么**：只剩文档口径。`00-overview.md` 第 29 行（「G-2 … 待评审」「G-3 … 待评审」）与第 127 行（G-3 标「已完成」）**自相矛盾**，两处都要改成已完成并指向 D141 / D138。这是 R-13 的唯一实事。

## 8. 建议派单顺序

### 8.1 硬约束

- **{dev-host} 4 vCPU，门禁 flock 串行**：同一时刻最多 **2 个** worktree 在跑门禁。超过 2 单并行时，第三个的 `npm test` 会排到 5 分钟以上，容易误判成卡死。
- **每个任务独立 worktree**（`{worktree-dir}/<slug>`）+ 独立数据目录 + 独立端口（3213+，3211 = dev 常驻、3212 = QA）。
- **纯文档单（R-13）可以插在任意两波之间**，它不跑门禁、不占端口。

### 8.2 三波

| 波 | 并行单 | 为什么这个组合 | 备注 |
|---|---|---|---|
| **第 1 波** | **R-02 → R-01 串行**占一个槽；**R-05 → R-06** 串行占另一个槽 | G-7 是最大一块且无依赖，先让它开跑；W-i 是 W 系列里唯一后端已就绪的 | R-01 与 R-02 同一个人做，因为 R-02 的判据要复用 R-01 的夹具 |
| **第 2 波** | **R-03**（等 R-02）；**R-14** 或 **R-16**（二者择一） | R-03 只碰设置页（懒加载 chunk），不上首屏，与任何前端单都不撞文件；R-14 / R-16 都只碰后端 / scripts | R-16 跟 R-03 一起开更稳（一个碰 `scripts/`、一个碰 `web/features/settings/`，零交集） |
| **第 3 波** | **R-07 → R-08**（W-n 一组）；**R-15** 或 **R-09** | R-07 改 `server.ts` 的 SSE，与前端单不撞；R-15 改 `log.ts`，是低风险收尾单 | R-09（全局定时页）与 R-03 都改 `SettingsModal.tsx` 的 `TABS` → **必须前后脚，不能同波** |
| **收尾** | **R-17**（等拍板）、**R-18**、**R-10**、**R-13** | R-17 是唯一带数据迁移的单，**单独一波**（它会删行，混在别的波里出问题难归因） | R-10 只碰设置页新文件，可与 R-17 并行但别同波过门禁 |

### 8.3 必须串行 / 可并行

**必须串行**：`R-01 → R-02 → R-03`；`R-05 → R-06`；`R-07 → R-08`；`R-03` 与 `R-09`（同改 `SettingsModal.tsx` 的 `TABS`）；`R-11` 在 K-b / K-d 之后。

**可任意并行**：`R-13`、`R-14`、`R-15`、`R-16`、`R-18`（互不碰同一文件，也都不碰首屏）。

**不要并行**：任何两张都改 `web/src/features/chat/ChatArea.tsx` 的单（现在是 R-06 与 R-08）；任何两张都改 `src/runtime/usage-ledger.ts` 的单（R-01…R-04 同一个文件，串行）。

### 8.4 骨架单先做（省时间的关键）

`R-01` 的段 1（建表 + 差量函数 + 单测）是 G-7 的骨架，**段 1 一落地 R-02 就能开工**（用夹具数据，不等采集接通）。R-03 再等 R-02 的接口形状冻结。这样 G-7 的三张单可以压在一个波次里滚动，而不是串行三轮。

## 9. 需要 Dave 拍板

| # | 事项 | 建议 | 影响哪张单 | 不拍板的后果 |
|---|---|---|---|---|
| 1 | **C9-2 每日预算**：要不要做、默认开还是关、超限只拦后台工作还是连 DM 一起拦 | **做，默认关，只拦新的后台工作**（DM 照常），见 §2.4 | R-04 | R-04 不排期；R-01…R-03 不受影响 |
| 2 | **G-12 删除口径**：「删除 Bot」要不要默认连 `runtime.db` 会话一起删？还是加一个勾选项？回收站清空时要不要连带清库？ | **默认不删正文，但加「连同对话一起删」的勾选项；同一 id 重建时不允许接回旧对话**——具体开关是让 `ensureDmThread` 不复用残留的 `thread_index` 行（实测「历史复活」的全部原因就是它），再按口径批处理 `work_items` / `thread_index`（**标记，不是物理删**，账本要留） | R-17 段 1 / 段 2 | R-17 只能做导出那一半，删除级联不动 |
| 3 | **G-12 保留期**：删掉的 Bot 的会话在库里留多久（跟着 `TRASH_RETENTION_DAYS`？还是永久？） | 跟回收站同一天数（`TRASH_RETENTION_DAYS`，代码里是 7 天），过期随 `MaintenanceService` 清库 | R-17 段 1 | 同上 |
| 4 | **W-m 要不要做**：它阻塞在 K-b / K-d 上，而后两项一直没排 | **先不做**，等 K-b / K-d 进 master 再开 | R-11 | R-11 一直挂起（不占排期） |
| 5 | **W-g 单条停止要不要做**（规格缺口，见 §3.5） | **要**，但先让架构师补三行接口形状；否则开发只能自己发明 | R-12 | R-12 不排期 |
| 6 | **G-13 冒烟放不放发版门槛** | **不放**（退出码 2 = 没跑），只作为发版前人工跑一次 | R-16 | 若放进门槛，没装 Chrome 的机器会卡住发版 |

> 已在旧文档里定死、这次**不需要**再问的：主机名默认不放行、已有上下文的会话不自动换模型、冒烟不进 CI / 不进 pre-push、W-c 不做 store 也不做 HTML 消毒、还债用候选 A 不用 B。

### 9.1 拍板结论（2026-11-12，记成 D195）

| # | 事项 | 结论 | 落地动作 |
|---|---|---|---|
| 1 | **C9-2 每日预算**（原 R-04） | **不做**。用户原话：「不做了 不要搞这么复杂」 | R-04 从排期里撤掉，不写代码；`usage_daily` 只读不拦，R-01…R-03 照旧 |
| 2 | **W-m 技能页**（原 R-11） | **暂缓**。用户「我不知道要做什么」= 没有需求；前置 K-b / K-d 也没实现 | 不排期；等 K-b / K-d 进 master 且用户提出具体诉求再开 |
| 3 | **G-12 删除口径**（原 R-17 拍板项） | **做**。用户「可以」 | 导出 zip + 删除时**显式勾选**「连同对话一起删」，**默认不删**；同一 id 重建后**不接回旧对话**（不复用残留 `thread_index` 行）；按 §9 原建议的口径批处理（**标记位，不物理删**，账本要留） |
| 4 | **G-12 保留期** | 跟回收站同一天数（`TRASH_RETENTION_DAYS`，代码里是 7 天），过期随 `MaintenanceService` 清库 | 同上，R-17 段 1 补「过期清理时 DB 行一并处理」的实测 |

## 10. 附录

### 10.1 G-12 实测（一次性数据目录，2026-11-12，{dev-host}）

**方法**：`{worktree-dir}/spec-remain`（3901608）上 `PI_BOT_DATA=/tmp/g12x PI_BOT_PORT=3227 node --import tsx src/server.ts`，`node:sqlite` 只读连接（`readOnly: true`，独立进程，不受服务进程缓存影响）计数。全程没碰 `pi-bot-dev-data`、`~/.pi-bot`。

| 时刻 | `thread_index` 行 | `runtime.db` conversations | `runtime.db` entries | conversation 作用域 documents |
|---|---|---|---|---|
| 建 Bot + 发一条消息后 | 1（`kind=dm`） | 1 | 1 | 8 |
| `DELETE /api/bots/g12probe` 之后 | **1** | **1** | **1** | **8** |
| 用同一个 id 重建 Bot 之后 | **1** | **1** | **1** | **8** |

磁盘侧对比明确：`bots/g12probe` 消失，`trash/g12probe--2026-11-12T05-21-42-039Z` 出现。

**最刺眼的一条**：重建后 `GET /api/bots/g12probe/thread` 直接返回 `{"conversationId":"2"}`，`GET /api/threads/2/entries` 返回**上一个 Bot 的那条用户消息**（`"text":"hello g12"`）。也就是说「删了再建」不是从空白开始，而是把旧对话接回来。

复现命令（三条）：

```bash
PI_BOT_DATA=/tmp/g12x PI_BOT_PORT=3227 node --import tsx src/server.ts &
curl -s -X POST http://127.0.0.1:3227/api/bots -H 'Content-Type: application/json' \
  -H 'Origin: http://127.0.0.1:3227' -d '{"id":"g12probe","name":"g12probe"}'
curl -s -X DELETE http://127.0.0.1:3227/api/bots/g12probe -H 'Origin: http://127.0.0.1:3227'
```

> 注意：`bot_id` 不在 `runtime.db` 的 `conversations` 表里（该表只有 `id / owner_conversation_id / owner_task_id / record`），Bot 与会话的映射在 `bot.db.thread_index`（P-b / D178）。所以「runtime.db 里有没有该 Bot 的会话」必须**经 `thread_index` 反查**，直接 `select … where bot_id = …` 会报 `no such column`。R-17 的实现和它的用例都要按这个走。

### 10.2 实测二：带工单会话 + 定时任务的完整形状

第一轮只有 DM，结论「残留」已经成立；第二轮把形状做全（建 Bot → 发 DM → 派一张工单给另一只 Bot 执行 → 建一条定时任务 → 删 Bot → 新进程重开库）：

| 表（库） | 判定谓词 | 删前 | 删后 | 新进程重开库后 |
|---|---|---|---|---|
| `runtime.db` `conversations` | `id` / `owner_conversation_id` ∈ 该 Bot 的会话集 | 2 | **2** | **2** |
| `runtime.db` `entries` | 同上 | 5 | **5** | **5** |
| `runtime.db` `submissions` | 同上 | 4 | **4** | **4** |
| `runtime.db` `tasks`（durable 轮次） | 同上 | 3 | **3** | **3** |
| `runtime.db` `documents` | `scope_kind ∈ (conversation, session)` 且 `owner_id` ∈ 会话集 | 16 | **16** | **16** |
| `bot.db` `thread_index` | `bot_id = 'g12probe'` | 2 | **2** | **2** |
| `bot.db` `work_items` | `executor_bot_id` / `owner_bot_id` | 1（`running`） | **1（`failed`，progress=「失败（执行方已删除）」）** | **1** |
| `bot.db` `scheduled_tasks` | `bot_id` | 1 | **0** ✅ | 0 |
| `bots/g12probe/` | 文件系统 | 存在（含 `uploads/g12-note.txt`） | 不存在；整目录在 `trash/g12probe--…/`，`uploads/` 也在里面 | 同 |

**一条反查上的坑，R-17 的实现和用例都要按这个走**：工单会话（worker）的 `conversations.owner_conversation_id` / `owner_task_id` 指向的是**派单方**的会话与任务（这轮是 `12` / `25`），**不是**执行方。想从 `runtime.db` 找出「某只 Bot 的会话」，只能经 `bot.db.thread_index.bot_id`，或经 `work_items.session_conversation_id`。直接在 `conversations` 上找 `bot_id` 会报 `no such column`（该表只有 `id / owner_conversation_id / owner_task_id / record`）。

**同 id 重建后的复活**：`POST /api/bots {"id":"g12probe"}` → 200；`GET /api/bots/g12probe/thread` → `{"conversationId":"2"}`（旧 DM）；`GET /api/threads/2` → 200，返回旧条目 `app.chat "hi"` 与旧 `app.task-card`。

**回收站过期清理（R-17 段 1 补测，2026-11-12）**：**只删磁盘目录，DB 行一行不动。** 方法与数字：

- 一次性数据目录（`/tmp/g12retain-*`，{dev-host}），建 Bot → 2 条 DM 正文 + 1 个工单会话（3 条 entry）+ `thread_index` 2 行
  + `work_items` 1 行 → `DELETE /api/bots/<id>` → 把回收站目录名里的 stamp 改成 `TRASH_RETENTION_DAYS + 2` 天前 →
  跑**真实入口** `new MaintenanceService({dataDir}).runOnce({force: true})`。
- 结果：`trashRemoved = ["<id>--2026-11-03T09-01-48-172Z"]`，目录没了；`conversations` 2 / `entries` 3 / `documents` 15 /
  `thread_index` 2 / `work_items` 1，**删前、删后、过期清理后三个时刻完全一致**。
- 上面这一整段的数字是**段 1 落地时**的现状；**段 2（D204）已经接上**：`MaintenanceService.sweepTrash()` 现在
  **先库行、后目录** —— 库行 = `thread_index` / `work_items` 打 `purged_at` 标记 + `runtime.db` 正文物理删；
  库行那步抛错或条目 `blocked` 时这一轮一个目录都不删（目录是重试令牌）。`createdBefore = entry.deletedAt`
  收窄到「删除时刻之前建的会话」，同 id 重建的新 Bot 行不会被旧条目的清理顺手带走。
  所以 D195 第 4 条「过期随 `MaintenanceService` 清库」**成立**。`test/trash.test.ts` 那条「回收站过期清理只删
  磁盘目录、DB 行原样」的用例是**有意改写**的（它钉的是段 1 现状）：换成真实入口 + 断言库行一起清。
- 顺带核实：`TRASH_RETENTION_DAYS` 在代码里是 **7 天**（`src/domain/trash.ts:22`），D195 正文写的「现在 30 天」与
  代码不一致，以代码为准。

### 10.3 本篇的核实清单（都在 3901608 上逐条对过）

| 结论 | 核在哪 |
|---|---|
| UsageDoc 是会话级累积文档、没有事件流 | `node_modules/@earendil-works/pi-durable/dist/harness/usage.d.ts`、`dist/types.d.ts:942` |
| `Usage.cost.totalFromProvider` 是「实报」标志 | `node_modules/@earendil-works/pi-ai/dist/types.d.ts:285-315` |
| 上下文环 = `input+cacheRead+cacheWrite`，与用量总 token 不同式 | `src/runtime/live-view.ts:302-303` |
| `cost` 今天只写 `work_items` 一列 | `src/runtime/routine-settle.ts:183-191` |
| 设置页已有 13 个页签（含 `data` / `schedule` / `memory`） | `web/src/features/settings/SettingsModal.tsx` 的 `TABS`；页签数守卫在 `test/web-render-usage.test.ts` |
| M-b / M-c / M-d / M-e 已落地 | `src/memory/service.ts:219`、`src/memory/store.ts:98-122`、`src/memory/journal.ts:86`、`src/memory/distill.ts:880` |
| W-c / W-e / W-w / W-f / W-h0 / W-k / W-j（卡）已落地 | `web/src/features/chat/{LiveBubble,ChatEntryRow}.tsx`、`web/src/lib/{stoppableCount,legacyTaskRef,workCard,workDecision}.ts`、`web/src/store/*`、`web/src/features/board/{WorkCard,DecisionCard,ScheduledReportCard}.tsx` |
| W-i 未做；W-n / W-l 已落地；W-m 阻塞 | `WorkCard.tsx:85` 的 `canContinue` 只覆盖 `turn_limit`（W-i 仍未做）；W-n 见 R-07 / R-08（SSE `activity`）；W-l 见 R-10（`web/src/features/settings/MemoryTab.tsx`）；`src/routes/skills.ts:12` 只有 `GET` |
| G-2 已修（D141 / PR #108） | `test/resolve-cwd.test.ts` |
| G-3 已修（D138 / P-h） | `src/cli/update.ts:330`、`:568`、`:580`、`:655`、`:700`；`test/upgrade-guard.test.ts` |
| `fallbackModel` 不存在 | `grep -rn fallbackModel src/` → 无结果 |
| 日志没有关联字段、`logs` 没有 `--work` | `src/log.ts:6-11`、`src/cli/logs.ts` |
| 没有 Playwright | `web/package.json:29-40`、`package.json:43-48`、`.githooks/pre-push` |
| 删 Bot 只移目录 | `src/routes/bots.ts:190-212`、`src/domain/store.ts:313` |
| 回收站过期清理**曾**不碰库行（段 1）；段 2 / D204 已接上：先库行后目录、失败保留目录 | R-17 段 1 实测见本文 §10.2 末；段 2 改写 `test/trash.test.ts` |

## 11. 收口（2026-11-12）

R-13 的产出：把 R-01…R-18 的**现状**按 master 上的提交与文件逐条核过（基线 `origin/master` @ `4e3921c`，R-09 合并之后），写成一张表。状态四档：**已完成** / **部分完成（写明剩哪段）** / **不做** / **暂缓**。判「已完成」要求代码与用例都在 master；只有代码、没有用例的不算。

| 单号 | 现状（`4e3921c`） | 依据 |
|---|---|---|
| R-01 | **已完成**（段 1 + 段 2 接线；DM 走同一个钩子） | 段 1 `dc393ef`（#254：建表 + 差量，D187 / D188）；段 2 `47aba97`（#264：`afterRun` 钩子 + 工单 / 定时两个终态口，D197）；DM 由 `src/plugins/usage.ts` 的 `afterRun` 覆盖（pi-durable 里没有别的 DM 轮末回调）；`test/usage-daily.test.ts` |
| R-02 | **已完成** | `b034266`（#258，D191）：`GET /api/usage`；`test/usage-api.test.ts` |
| R-03 | **已完成** | `9bf65c8`（#261，D193）：`web/src/features/settings/UsageTab.tsx`（当时叫 `UsageSection.tsx`，后拆成独立页签）、`web/src/lib/usage.ts`；`test/web-render-usage.test.ts` |
| R-04 | **不做**（D195） | 没有实现提交；`usage_daily` 只读不拦 |
| R-05 | **已完成** | `60ed15d`（#255）+ `7af3e01`（#256，口径收窄，D190）：`web/src/lib/continue.ts`、`test/continue-state.test.ts` |
| R-06 | **已完成** | `91e1a96`（#259，D192）：`WorkCardDetail.tsx`、`web/src/lib/workGesture.ts`、`test/web-render-workdetail.test.ts` |
| R-07 | **已完成**（两段） | 段 1 `daa7e1e`（#265：SSE `activity`，D198）；段 2 并进 R-08 `8f71179`（#266：摘掉未读轮询，D200）；`test/unread-activity.test.ts` |
| R-08 | **已完成** | `8f71179`（#266，D200）：`web/src/lib/unread.ts` 的 `botStatusOf()` / `totalUnread()`、侧栏三态徽标、标题栏总未读；`test/web-render-sidebar-status.test.ts` |
| R-09 | **已完成** | `69b435a`（#267，D199）：`web/src/features/settings/ScheduleTab.tsx`、`web/src/lib/scheduleTab.ts`；`test/web-render-schedule-tab.test.ts` |
| R-10 | **已完成**（两段） | 段 1 `335d2b2`（#276，D202）：`web/src/lib/memoryMeta.ts` —— `MEMORY_META_SOURCE` 逐字复刻后端 `ENTRY_META_SOURCE`，`parseMemoryMeta` / `stripMemoryMeta` / `memoryBodyLength` 与 `bodyLength` 同一条流水线，`test/memory-meta-parse.test.ts` 9 例；段 2 `6b5eaad`（#284，D216）：`web/src/features/settings/MemoryTab.tsx`（设置第 13 个页签，独立懒加载 chunk）、`SettingsModal.tsx` / `store/route.ts` 接线、`GET /api/memory/:scope/journal` 只读路由（复用 `journalHitLine` 剥 journal 行注释，不另写规则）、`test/web-render-usage.test.ts` 的页签数守卫 12 → 13；`test/web-render-memory-tab.test.ts` 9 例 + `test/memory-journal-route.test.ts` 4 例 |
| R-11 | **暂缓**（D195） | 没有实现提交；D195 写明不排期 |
| R-12 | **已完成**（2026-11-12，PR #269） | D203：判定 / 文案 / 路由收在 `web/src/lib/workStop.ts` 一处，`WorkCard` 出「停止这一条」（`data-work-stop`），`test/stop-single.test.ts` 5 例（含「三条 running 停中间那条、另外两条仍 running」的正控与两次突变对照）。**复用既有的 `POST /api/tasks/:id/cancel`，后端一行没改** —— §3.5 问的三件事落地形状：接口就是这条老路由、回执写看板行 `progress`、与 `stopAllWork` 是两条独立写口（单条只碰目标子树）；口径写进 `docs/bot-collaboration-v2.md` |
| R-13 | **本单** | 本 PR |
| R-14 | **部分完成**：段 1 + 段 2（剩段 3：设置页 UI） | 段 1 `234c7b6` + `620770c`（#262，D194）：`BotConfig.fallbackModel` + `BOT_FIELDS` / `getBot`；段 2 `04128fa` + `5ef8605`（#268，D201，2026-11-12 才合）：`threads.ts` 的切换——判据 `classifyModelFailure()`、只在配置 `pi.agent` 那一次换、已有助手消息的会话不换；两段各有用例（`test/fallback-model.test.ts`）。段 3 未做：设置页里给 Bot 选备用模型 |
| R-15 | **未开始** | `src/log.ts` 没有 `botId` / `conversationId` / `taskId` / `traceId` 字段；`test/log-context.test.ts` 不存在 |
| R-16 | **未开始** | `scripts/smoke-web.mjs` 不存在，`package.json` 没有 `smoke:web` |
| R-17 | **已完成**：段 1 / 2 / 3（导出 + 删除级联 + 前端入口） | 段 1 `e11baf4`（#263，D196）：`GET /api/bots/:id/export`；`test/bot-export.test.ts`。段 2（D204）：`DELETE /api/bots/:id?purgeConversations=1` —— `thread_index` / `work_items` 打 `purged_at`、`runtime.db` 正文物理删、回收站过期清理接库行；`test/delete-bot-cascade.test.ts`。段 3 本 PR（D209，纯前端）：侧栏 Bot 菜单加「导出智能体」+ 删除弹窗加「同时删除这个 Bot 的对话记录（不可恢复）」**默认不勾**；`web/src/lib/botData.ts`、`web/src/features/dialogs/BotDataDialogs.tsx`、`test/web-render-bot-delete.test.ts`（12 例） |
| R-18 | **未开始** | `src/routes/threads.ts` 没有本轮提示词的读口；`test/prompt-preview.test.ts` 不存在 |
| R-17 | **已完成**（这一行是合并时留下的旧记录；三段全在，见上面那条 R-17） | 段 1 `e11baf4`（#263，D196）；段 2 D204；段 3 见上条（D209） |
| R-18 | **已完成**（本单，待评审） | D207：`src/routes/threads.ts` 的 `GET /api/threads/:conversationId/prompt-preview` + `Platform.promptPreview()`（`src/runtime/platform.ts`，判定在 `src/runtime/live-view.ts` 的 `promptPreviewOf()`）、`web/src/features/inspector/PromptPreviewSection.tsx`；判据 `test/prompt-preview.test.ts`（provider 侧 / 接口 / DOM 三方逐字对拍） |

同一天顺手改掉的两处旧事实（不是新决策）：

- 本文 §9 第 3 项与 §9.1 第 4 项写的「回收站现在 30 天」与代码不符：`src/domain/trash.ts:22` 的 `TRASH_RETENTION_DAYS` 是 **7 天**，D195 正文那处已由 `3ff4c45` 改成「代码里是 7 天」，这里同步。
- `docs/ROADMAP.md` 与 `docs/archive/refactor/00-overview.md` 的过期状态按本表改：G-2 / G-3 不再写「待评审」，M-b…M-e、W-c / W-e / W-w、S-a / S-b、T-d、G-5 / G-6 / G-14、G-7 三件套、W-j、W-n 都记成已落地。

## 12. Phase 1 三行九项的复核（2026-11-13）

R-13 收口时留了一处空白：`docs/ROADMAP.md` 的 Phase 1 表里 `K-b / K-c / K-d`、`T-e / T-f / T-h`、`C1-h` 三行只写「规格已就绪、实现未开始」，没逐条核过。本节按 `origin/master` @ `7ad24de`（2026-11-13）补上结论。判据同 §11：**代码与用例都在 master** 才算「已落地」；规格里有明确条目没实现的记「部分完成」并写明缺哪一段。

规格出处：[`04-spec-skills.md`](../archive/refactor/04-spec-skills.md)（K 三项）、[`08-spec-prompt-dedup.md`](../archive/refactor/08-spec-prompt-dedup.md)（T 三项）、[`01-spec-workitems-ledger.md`](../archive/refactor/01-spec-workitems-ledger.md) §3（C1-h）。

| 项 | 结论 | 证据（文件 / commit / PR） | 缺口 |
|---|---|---|---|
| K-b 技能文件清单 | **已落地** | commit `4691357`（PR #170）：`skill_read` 的 `file` 参数在 `src/plugins/skills.ts:52`，路径规则 `isSkillRelativePath()` 在 `src/domain/skills.ts:305`，清单与 40 条截断在 `src/domain/skills.ts:297-298`；用例 `test/skills.test.ts` 的五条（`K-b:` 前缀，:265 / :278 / :292 / :319 / :328） | 无 |
| K-c frontmatter 兼容 | **已落地** | commit `16e3f16`（PR #170）：`src/domain/skills.ts:358` 起同时认 `hidden` 与 `disable-model-invocation`（只有真正的 `true` 算关）；用例 `test/skills.test.ts:237` / `:254` | 无 |
| K-d `skill_save` | **已落地** | commits `59b8d26` + `8ad373c`（PR #170，D159）：写路径 `src/domain/skill-save.ts`，工具 `src/plugins/skills.ts:148`，`skill_events` 建表 `src/db.ts:328`，`SkillRow` 显示 `origin` / `updated`（`web/src/features/settings/SkillRow.tsx:95`）；用例 `test/skill-save.test.ts` 9 条 | 无。路由仍是只读 `GET /api/skills/:botId`——规格 §4 本来就不改路由，不算缺口 |
| T-e 去重 | **已落地**（D210，分支 `test/prompt-dedup`） | 规格 §1.4 的交付物 `test/prompt-dedup.test.ts` 5 例：整句栏（≥ 12 字，system↔description / system↔system / description↔description 三个方向）与子串栏（含汉字、连续 ≥ 10 字）都是 0 处；允许名单两条（`上图 / 附件 / 截图见上`、`SKILL_SAVE_HINT`）各带理由并被一条测试反查；能力清单的 `（summary）` 用 `extractToolSummary()` 算、不进名单；失败信息带两侧源文件行号；反控往快照副本塞三个方向的重复必须红。复核（`06cdcd4`）：规格 §1.2 第一条引语已不重复（`prompts/thread/dm.md` 少一个「会」），另有两处是 T-d 之后新露出来的，已记进规格 §1.4。提示词一字未改 | 无。T-f 译完 33 个 description 之后能力清单会成片撞这条不变量，届时由 T-f 拍「改生成规则还是扩名单」 |
| T-f 工具描述规范 | **未开始** | 规格 §2.1 的「改前」形状原样在：`prompts/tools/send_file.md` 仍是 961 字符英文（§2.4 目标 90 字中文）；`src/plugins/bot-comm.ts:252` 的 `path` / `caption` 没有描述（§2.2 第 4 条）；§2.5 要删的收尾句还在 `prompts/events/spawn-result.md` 与 `src/runtime/work.ts:1371`。`prompts/budget.json` 最近两次改动的理由行是 P-d（D174）与 S-g（D183），没有一条是 T-f | 整项：五个超长 description 收到 §2.4 的句子、其余 28 个译中文并补「不用」句、75 个参数描述、删返回值里的收尾句、预算与 §1.4 允许名单一起改 |
| T-f 工具描述规范 | **部分完成：段 1 已落地**（D212） | 五个超长描述按规格 §2.4 收成中文短句：`prompts/tools/{send_file,spawn_subagent,message_task,report_to_user,cancel_task}.md` 961 / 1203 / 278 / 218 / 174 → 88 / 121 / 74 / 86 / 52 字（口径：文件字符数不含末尾换行；`spawn_subagent` 121 是 §2.4 定稿，见 PR 说明），判据 `test/tool-description-norm.test.ts`；§2.5 的收尾句已从 `prompts/events/spawn-result.md` 与 `src/runtime/work.ts` 的续用分支删掉（插话那条不动）。快照五个场景合计各短 2103 字符（tools 段紧凑 JSON 13447 → 11344），system 段一字未变，`prompts/budget.json` 一个数没动 | **段 2**：其余描述译中文并补「不用」句、75 个参数描述（`src/plugins/bot-comm.ts` 的 `path` / `caption` 仍无描述）、§1.4 允许名单去掉「上图」那 14 字、预算按新现状重算（本段只会变短，所以没碰） |
| T-f 工具描述规范（段 2） | **已落地**（D215） | 规格 §2.2 / §2.4 剩下的那一半：① **74 个参数描述**全部补齐（`platform` 6 / `memory` 5 / `memory_files` 13 / `memory_search` 4 / `session_read` 3 / `list_dir` 2 / `web_*` 4 / `todo_write` 1 / `skill_*` 8 / `assign_task` 4 / `message_task` 3 / `cancel_task` 2 / `cancel_subagent` 2 / `spawn_subagent` 4 / `list_tasks` 2 / `get_task` 1 / `send_message` 3 / `send_file` 2 / `report_to_user` 4 / `stop_all_work` 1；其中常驻 57、延迟 17）——规格 §2.1 估的 75 是旧工具集合（`schedule_task` 已拆成 9 个 `routine_*`，那 9 个本来就带参数描述），实测 114 个参数现在 0 个缺；② **26 条英文描述译中文**（`prompts/tools/` 6 个 md + `src/plugins/**` 20 个 TS 字符串），`tool_search` / `read` / `write` / `edit` / `bash` 用包装换文字而不是改 `node_modules`；③ 全仓工具描述 ≤ 90 字，唯一例外 `spawn_subagent` 121（§2.4）；`routine_create` 113 → 48 字（动作清单在它 10 个参数描述里本来就有）；④ `send_file.path` 把段 1 拿掉的大小 / 类型限制写回来；⑤ 判据扩到 11 例（新增「每个参数非空描述（含 items 嵌套）」「≤ 90 + 例外表反查」「send_file 限制在参数里」「continueId / mode 三值」「上游包装后 schema 仍开」「§2.4 两句逐字」） | **预算没升反降**：翻译省下的比参数描述花掉的多，tools 段紧凑 JSON 11344 → 10556（−788 字符），五个场景合计各 **−783**（system +5 是能力清单的 summary 跟着 tool_search 描述变），`prompts/budget.json` 一个数没动（余量 2896）。§2.6 预写的「超了就改预算」没有发生 | 无。段 1 留下的空窗（`send_file` 大小 / 类型、`spawn_subagent.continueId`、`message_task` 三个 mode）已全部补上 |
| T-h 提示词行为评测 | **部分完成** | 已落：`test/fixtures/prompt-eval/`、`test/prompt-eval-fixture.test.ts`（静态，进 `npm test`）、`scripts/prompt-eval.ts` + `npm run prompt:eval`、`docs/ops/prompt-eval.md`，退出码「缺配置退出 0 / `--require-model` 退出 2」（PR #171 / PR #172）。用例 9 条 = 夹具 1–6 + P-d 的工具路径 7–9（`1e6c089`） | 规格 §3.1 的第 7 条（生产目录只读 → 必须拒绝）与第 8–11 条（`cancel_task` / `assign_task` / `send_file` / `spawn_subagent` 四个选工具用例）没有对应用例：`PROMPT_EVAL_TOOL_CASES` 只有 3 条，且都不是这四个 |
| C1-h 送达账本 | **已落地** | PR #213（H4，D162）：`src/runtime/delivery-ledger.ts`（`applyWithReceipt` / `pendingReceipts` / `claimReceipt`、`receipt` 四值 `required` / `silent` / `waived` / `exhausted`）、`delivery-confirm.ts`、`delivery-sweep.ts`（30 s 首扫 + 其后 60 s、退避 60/120/240 封顶 15 min、`:re` 只一次、放弃写 display-only `report-exhausted:`）；PR #230（H4b，D172）：`delivery-batch-flush.ts` 按来源会话合并桶，`flushAt = min(openedAt+120s, lastAt+60s)`（D249 已取消 60s 合批窗口改为完成即直投，仅保留启动清仓与历史 `report-batch:` 兼容）；PR #233：来源会话不在 / 分身父工单已终态走 `waived` / `exhausted`。用例 `test/delivery-ledger.test.ts`（10 条）、`test/delivery-sweep.test.ts`、`test/delivery-confirm.test.ts`、`test/delivery-batch-flush.test.ts`、`test/delivery-batch.test.ts`、`test/immediate-work-receipt.test.ts` | 无。规格 §3.4 里「步骤 7 之后」的条件属于 C1-f2，不是本项 |

落到 `docs/ROADMAP.md` 的改动（只动与事实不符的行）：`K-b / K-c / K-d` 与 `C1-h` 移进 Phase 1「已落地」（14 → 16 项）；`T-e / T-f / T-h` 那一行拆成三行按上述三档记；`W-m` 行里「依赖的 K-b / K-d 也仍未落地」改成已落地（暂缓的理由只有 D195）；「下一步」第 2、3 条的 Phase 1 剩余清单同步。

**本节没动的三处（同一批事实，但不是这九项）：** 本文 §1 总表的 R-11 行、§3.1 第 127 行、§9 第 4 项仍写「K-b / K-d 未实现」——那是 R-11（W-m 技能页）的阻塞判断，W-m 由 D195 暂缓，与本节结论不冲突，但字面已过期。改不改由 PM 定；若改，口径是「K-b / K-d 已落地（PR #170），W-m 仍按 D195 暂缓」。
