# ROADMAP

本文件按 `git log`、`CHANGELOG.md` 与 `INDEX` 核对；有疑问以代码与决策索引为准。

当前主线已发布 **`v0.8.0` 并完成 D227–D232 收口**（`master` 基线 2026-11-13，`v0.4.0`–`v0.8.0` 均已发布；PR #288–#315 落地 Phase 4 `as any` 清零与 G-15/G-16/G-17 修复、Phase 5 备份与主机密钥安全补漏 G-19/G-37/G-38、工具链升级 D224、AST 测试 D226、提示词与术语规范 D227/D228、定时执行会话禁派任务/禁补话 D230/D231；分支 `feat/d232-post-080-cleanup` 进一步完成 **D232** 审计修复、移除 `< 0.6.0` 旧三表迁移代码及三个运行时大文件拆分；`0.6.0` 停机迁移交接单见 [`release/rc-060.md`](release/rc-060.md)，Phase 3 划线见 [`archive/refactor/11-plan-060.md`](archive/refactor/11-plan-060.md)）。下面各节已按现行代码同步，不再保留旧基线 `4e3921c` 的过期「未开始」表述。

只记**状态**和**下一步**。方案原文在 [`archive/refactor/00-overview.md`](archive/refactor/00-overview.md)：那边的 Phase 表仍是 v0.2.0 基线的方案，完成标记不全（2026-11-12 只更新了结论第 9 点里的 G-2 / G-3，其余保持归档只读）；完成与否以本文件为准。

历史口径：W-g、W-h 的进展折叠、W-k 不重复计数，写在父项里；R-01…R-18 的细粒度拆单与实证见 [`specs/remaining-work-plan.md`](specs/remaining-work-plan.md) §11 / §12；所有决策索引见 [`decisions/INDEX.md`](decisions/INDEX.md)（已收录至 D232，不手改 INDEX，由脚本生成）。

回滚：纯文档，revert 本 PR。没有数据迁移。

## Phase 0 · 稳

**全部 21 项已落地**（含原未开始的 `T-c`，已于 PR #288 合入）：

| 项 | 状态 |
|---|---|
| P-a 本地门禁（`check` / `check:web` / pre-push） | 已落地。PR #93 |
| M-a 统一 `openDb()` | 已落地。PR #94，D135 |
| R-a `bash` / `remote_bash` 默认 600s | 已落地。PR #95，D136 |
| C1-a 热路径查询下推 + 索引 | 已落地。PR #97，D137 |
| K-a 技能索引按 mtime 缓存 | 已落地。PR #96 |
| P-h / G-3 / G-10a 升级保险 | 已落地。PR #98，D138。`CHANGELOG.md` 骨架同 PR |
| R-b / W-r1 主机密钥人工确认 | 已落地。PR #101，D139。W-r1 只做了最小确认，不做美化 |
| D-a / D-b 部署信息分离 + 文档骨架 | 已落地。PR #99；PR #289 补充 `check:deploy-facts` 门禁 |
| G-1 写请求 Origin + Content-Type 闸门 | 已落地。PR #92，D132 |
| T-a 提示词快照与长度预算 | 已落地。PR #100 |
| T-b / G-2 提示词小修；没挂工作目录的 Bot 用自己的 home | 已落地。PR #108，D141 |
| T-c 用户消息带当前时间 | 已落地。**PR #288**：私聊用户消息开头补当前时间（星期 + 时区，取 `locale.timezone`，留空跟随系统） |
| W-a 静态资源预压缩 | 已落地。PR #104 |
| W-c0 前端渲染测试基座 | 已落地。PR #103 |
| W-h0 一项工作一张卡（按 `entry.taskId`） | 已落地。PR #110 |
| W-d 轮询收敛 + 按 payload upsert | 已落地。PR #119 |
| W-b 拆包 + 体积预算 | 已落地。PR #118，D145；**PR #292** 补 markdown / 代码高亮按需预加载并校准 `web/budget.json` |
| D142 `workspace` 存 id | 已落地。PR #112 |
| W-c 渲染隔离三刀 | 已落地。PR #169；**PR #293** 补充过程组聚合与 `LiveBubble` 等待态 |
| W-e 文案 P0（G-23 / G-24 / G-25） | 已落地。PR #157：计数与文案收在 `web/src/lib/stoppableCount.ts`；**PR #290** 统一面向用户的「任务 / 分身」文案 |
| W-w 不再解析给模型看的文本 | 已落地。PR #164：服务端只认 `isDispatch`，客户端解析进 `web/src/lib/legacyTaskRef.ts` |

## Phase 1 · 顺

已落地 22 项：

| 项 | 状态 |
|---|---|
| C1-c 全部停止 | 已落地。PR #128，D147；G-60 自调用防死锁 PR #228，D177；真实 cron 不误杀测试 `test/stop-all-scheduled.test.ts` |
| C1-d `report_to_user` 改实现 | 已落地。PR #132，D148。同 PR 接上工作卡进展折叠（W-h 的这一半）和决定卡（W-k） |
| C1-e 分身续用与插话 | 已落地。PR #133，D149。W-i 的「继续交代」已由 R-05 / R-06 接到卡片与详情上（D192） |
| 撞轮次上限 | 已落地。PR #126，D146 |
| T-k / P-g AGENTS 按章节注入，上限 8,000 | 已落地。PR #123，D144 |
| G-4 外部内容标记 | 已落地。PR #136，D150；D184 复核维持现状 |
| G-9 `web_fetch` 内网防护 | 已落地。PR #136，D150 |
| D-c 决策索引 | 已落地。PR #102，持续由 `scripts/decisions-index.mjs` 维护（已至 D232） |
| M-b / M-c / M-d / M-e 记忆四项 | 已落地。PR #168，D158；**PR #291**（D218）修正 journal 按实例时区切天与检索 |
| S-a / S-b 定时结果直投、并发与错过 | 已落地。D151；**PR #299**（D220）改为 `routine_complete` 结构化收尾、删除 `[SILENT]`、新增 `if_needed`（「有问题才通知」）送达；**PR #309 / #312 / #314**（D227 / D230 / D231）划分巡检/执行两类并在 `sched:` 会话代码拒 `assign_task` / `message_task` |
| G-5 / G-6 / G-14 备份 / 崩溃可观测 / 没配模型 | 已落地。D152 / D153 / D154（[`archive/refactor/09-spec-g4-g14.md`](archive/refactor/09-spec-g4-g14.md)）；D184 复核维持现状 |
| T-d 提示词搬家 | 已落地。PR #160+，提示词集中于 `prompts/*.md` 与 `src/prompts/` |
| T-e 提示词去重不变量 | 已落地。PR #279，D210（`test/prompt-dedup.test.ts`） |
| T-f 工具描述 ≤ 90 字、补参数描述与提示词抽离收尾 | 已落地。PR #280 / #283（D212 / D215）、**PR #295**（DM 提炼器与其余工具描述抽入 `prompts/`）、**PR #309 / #310 / #313**（D227 / D228 术语表唯一数据源、`test/prompt-terms.test.ts` 门禁、规则去重与事件进快照） |
| T-h 提示词行为评测 | 已落地。PR #171 / #172 / #285 / #286（D213 / D217：`blocking` 7–13 卡门禁、`observational` 1–6 只看趋势） |
| W-i 继续交代 | 已落地。PR #255 / #256 / #259（R-05 / R-06，D190 / D192）；仅运行中插话与 `failed + turn_limit` 可继续，`completed` 的 `continueId` 续跑未做 |
| W-j 定时结果卡与全局页 | 已落地。结果卡随 S-a / S-b（D151）；全局页 PR #267，D199 |
| W-l 记忆页 | 已落地。PR #276 / #284（R-10，D202 / D216） |
| W-n 侧栏状态与未读推送 | 已落地。PR #265（R-07，D198）+ PR #266（R-08，D200） |
| K-b / K-c / K-d 技能文件清单 / frontmatter 兼容 / `skill_save` | 已落地。PR #170，D159（[`archive/refactor/04-spec-skills.md`](archive/refactor/04-spec-skills.md)） |
| K-e 私有技能提升为实例共享（`skill_promote`） | 已落地。**PR #297**，D219（每次触发 `skill.promote` 审批，显式 deny 仍拒绝） |
| C1-h 送达账本 | 已落地。PR #213（H4，D162）+ PR #230（H4b 合并桶，D172）+ PR #233（[`archive/refactor/01-spec-workitems-ledger.md`](archive/refactor/01-spec-workitems-ledger.md)） |

未开始 / 不做 / 暂缓（3 项）：

| 项 | 状态 |
|---|---|
| C1-b 截止时间落盘 | 未开始。00 有这项；迁移规格只提到列，没有单独的实施规格 |
| T-g 行为规范与术语 | 不做。去重规格（[`archive/refactor/08-spec-prompt-dedup.md`](archive/refactor/08-spec-prompt-dedup.md)）写明不做 T-g |
| W-m 技能页 | 暂缓（D195：用户没有需求，不做半成品页面）。依赖的 K-b / K-d / K-e 均已落地 |

## Phase 2 · 整

已落地（含主线与本批收尾）：

| 项 | 状态 |
|---|---|
| C1-f / C1-f2 `work_items` 迁移、停机切换与清理 | **已落地（`v0.8.0` 过渡完成，D232 清理旧迁移代码）**。A/B/C/D 四张（#175 / #177 / #179 / #184）、`skipped`（#178）、`--allow-pruned-source`（#281，D214）已随 `0.4.0`–`0.6.0` 上线；**PR #296**（`v0.8.0`）将新装升至 `BOT_DB_SCHEMA_VERSION = 2` 并接入启动自动步骤 7；**D232** 确认实例已升级至 `v0.8.0` 后整块移除 `< 0.6.0` 旧三表回填/对账/迁移 CLI 与 `src/db-legacy-board.ts`（残留无 `work_items` 的旧库启动以 exit=5 拒绝，需先经 `v0.8.0` 过渡）。历史规格与交接单见 [`archive/refactor/01-spec-workitems-migration.md`](archive/refactor/01-spec-workitems-migration.md)、[`release/rc-040.md`](release/rc-040.md) / [`release/rc-060.md`](release/rc-060.md) |
| C1-g 通用 `app.work` | **已落地**。G1–G4b（#186 / #188 / #200 / v0.5.0 G4b-wire）全部切换完毕，5 处 `createTask` 指向 `app.work`（[`archive/refactor/c1g-g4b-plan.md`](archive/refactor/c1g-g4b-plan.md)）。注册表里仍保留 4 个旧定义服务在途旧任务收尾 |
| C1-i 拆 `platform.ts` 与运行时模块化 | **已落地**。PR #234 / #235 / #237 拆出 `uploads-service.ts` / `conversation-service.ts` / `collab-service.ts`；**PR #294** 拆出 `platform-boot.ts` / `work-runtime.ts` / `work-receipts.ts` / `stop-all.ts` / `compaction-gate.ts` / `retention-service.ts`；**PR #300 / #301 / #305** 开启 `strict: true` 并拆分 `db/*`、`memory/distill-*.ts`、`runtime/session-probe.ts`、`contracts/*`；**D232** 继续拆解 `work-task-phases.ts` → `work-phase-routine.ts`、`upgrade-guard.ts` → `upgrade-backup.ts`、`platform.ts` → `platform-facets.ts`（`Platform` 111 个公开方法面一字不变）；D232 补充把相位共用件与契约类型再抽成 `work-phase-common.ts` / `work-task-types.ts`，断掉拆分带来的两条环 |
| S-c / S-d / M-g / S-h | **已落地**（[`archive/refactor/03-spec-phase2-rest.md`](archive/refactor/03-spec-phase2-rest.md)）：S-c 超时落盘（`app.work` / `routine-task.ts`）、S-d `app.routine`（PR #227 / #229，D175）+ `routine_complete`（PR #299，D220）、M-g `MemoryService`（PR #239）、S-h `scheduler.ts` 拆分（PR #243） |
| P-b 线程索引改 SQL | **SQL 半边已落地**：`bot.db.thread_index` 投影表（PR #232，D178）。按需订阅那半边仍未做 |
| D-d 文档治理 | **部分已落地**：PR #116 建 [`architecture/collab.md`](architecture/collab.md)、[`data-model.md`](architecture/data-model.md)、[`backend-structure.md`](architecture/backend-structure.md)、[`pitfalls.md`](architecture/pitfalls.md) 与本文件（见 [`architecture/README.md`](architecture/README.md)）；`memory-system.md` 等不独立搬家，随代码 PR 就地更新 |
| G-1a Host 白名单闸门 | **已落地**。PR #250，D185（`src/routes/host-guard.ts`） |
| G-7 用量三件套 | **已落地**。R-01 / R-02 / R-03（PR #254 / #258 / #261 / #264；D188 / D191 / D193 / D197）。R-04 日预算已由 D195 定为**不做** |
| G-8 备用模型 `fallbackModel` | **已落地**。PR #262 / #268 / #278（D194 / D201 / D208） |
| G-11 日志关联 | **已落地**。PR #273，D205（`botId` / `conversationId` / `taskId` / `traceId` + `logs --work`） |
| G-13 浏览器冒烟 | **已落地**。PR #275，D206（`npm run smoke:web`） |
| W-f 前端 store + 路由 + 测试路径 | **已落地**（D173，[`archive/refactor/07-spec-web-store.md`](archive/refactor/07-spec-web-store.md)）；**PR #300** 及本批继续拆解重弹窗与聊天壳层 |
| W-q SSE 增量补拉 | **主问题已修复**：首屏只增不删 + `connected` 按 `seq` 增量补拉（PR #282，D211） |

未开始：

| 项 | 说明 |
|---|---|
| P-b 剩余（按需订阅） | `reindexThreads` 仍全量订阅已知线程，按需订阅未做 |
| G-10b 依赖大版本升级流程 | [`archive/refactor/09-spec-g7-g13.md`](archive/refactor/09-spec-g7-g13.md) §4 |
| W-o 工作树、W-p 统一状态枚举 | 见 [`archive/refactor/07-web.md`](archive/refactor/07-web.md) Phase 2 |

## Phase 3 · 快

[`archive/refactor/10-spec-phase3.md`](archive/refactor/10-spec-phase3.md) 覆盖项已基本落地：

| 项 | 状态 |
|---|---|
| D-e / D-f 文档压短与归档 | **已落地**。PR #115 / #116（`【必读】` + 8,000 上限）+ PR #245（`docs/refactor/` 归档至 `docs/archive/refactor/`） |
| P-c / T-j 提示词稳定化（移除近期工单摘要） | **已落地**。PR #215，D168（落地 D134） |
| P-d 低频工具延迟载入 | **已落地**。PR #226，D174（`tool_search` 常驻） |
| K-f / K-g（含 T-l）技能索引冻结与查询 | **已落地**。D171（`app.skills.snapshot`、>30 只列名字、`skill_list` 支持 `query`） |
| P-e 保留策略与两级回收站 | **已落地**。PR #224 / #236，D176 / D180（`work_items_trash` + `trash/uploads/`） |
| R-d / R-e / R-f 会话绑定远程环境 | **已落地**。D169 / D179（删 4 个远程文件工具，保留 `remote_bash`） |
| S-e / S-f / S-g `continue` / `watch` / `routine_*` | **已落地**。PR #238 / #240 / #241（D181 / D182 / D183）+ PR #299（D220 `routine_complete`） |
| G-12 导出与删除级联 | **已落地**。PR #263 / #271 / #277（R-17，D196 / D204 / D209） |
| T-i 开发者视图本轮提示词 | **已落地**。PR #272（R-18，D207） |
| W-r2 / W-s / W-t / W-u | **未开始**。方案见 [`archive/refactor/00-overview.md`](archive/refactor/00-overview.md) 与 [`archive/refactor/07-web.md`](archive/refactor/07-web.md)（PR #298 已顺手清理误提交的 `web/node_modules` 符号链接） |

## 已知缺口

历史全表见 [`archive/refactor/09-gaps.md`](archive/refactor/09-gaps.md)（G-1…G-60）。到 **`v0.8.0` 与 D232 收口**为止，关键体验与稳定性缺口（G-1a、G-15、G-16 / G-17、G-19、G-20、G-23…G-28、G-30 / G-31、G-37 / G-38、G-54 / G-57、G-59、G-60）均已修复并有回归测试守卫（G-18 以测试锁定为契约；G-58 `--cleanup` 新行闸已随 D232 移除 `< 0.6.0` 迁移 CLI 一并退役）。仍待按需处理的小项：

| 项 | 级别 | 说明 |
|---|---|---|
| G-1b / G-1c 局域网 GET / 无 Origin 调用不鉴权 | P3 | 局域网个人场景当前可接受，需要收紧时再加可选访问令牌 |
| G-21 / G-22 首屏体积余量与统计口径 | P2 / P3 | `web/budget.json` 已于 PR #292 校准；随前端拆包继续降载 |
| G-44 / G-45 日志统计 / 文案分散 | P3 | 不影响运行正确性 |

## 下一步

1. **已完成（`v0.8.0` & D227–D232）**：`v0.8.0` 正式发布（D224–D231 全部合入 `master`），**D232** 完成 v0.8.0 审计修复（`runAssignment` 墙钟超时续算、`continueTask` 并发检查与 `abort` 回滚、`work_item_events` 多轮事件键防碰撞、删除死函数、`work-kind.ts <-> scheduler.ts` 解耦、`ModelManager` `models.json` 缓存、`ConversationService.subscribe` `pinned` 监听区分、MCP 并行超时初始化与实时 client 解析）、移除 `< 0.6.0` 旧三表迁移代码，并拆分 `work-task-phases.ts` / `upgrade-guard.ts` / `platform.ts`。
2. **清理窗口到期后的遗留移除**：确认生产无在途旧任务后，在下一大版本按 [`archive/refactor/c1g-g4b-plan.md`](archive/refactor/c1g-g4b-plan.md) 移除注册表里保留的 4 个旧任务定义（`assignmentTask` / `assignmentResumeTask` / `subagentTask` / `scheduler.runTask`）。
3. **暂缓 / 不再排期**：`T-g`（规格写明不做）、`R-04` 日预算（D195 不做）、`W-m` 技能页（D195 暂缓）、`G-1b / G-1c`（按需）。
4. **后续按需排期**：`C1-b`（截止时间落盘，需先补实施规格）、`completed` 任务的 `continueId` 续跑、`P-b` 按需线程订阅、`G-10b`（依赖大版本升级流程），以及前端 `W-o` / `W-p` / `W-r2`–`W-u`。
