# ROADMAP

本文件按 `git log`、`CHANGELOG.md` 与 [`decisions/INDEX.md`](decisions/INDEX.md) 核对；有疑问以代码与决策索引为准。

当前主线已发布 **`v0.38.18`**（以根目录与 `web/package.json` 为准）：`v0.4.0`–`v0.8.0` 完成了 Phase 0–3 主体、`as any` 清零与 D232 `< 0.6.0` 旧三表清理；`v0.9.0`–`v0.29.0` 陆续落地了 `fallbackModel` 设置页 UI（R-14 全段收口）、可选单密码访问闸门（D236）、远程桌面、窄屏顶栏收纳（D237）、文字回复关闭决定卡（D239）、分身可指定模型/思考等级与回执副本清场（D240）、`platform` Bot/分组/工作目录管理工具、`codemode` 沙箱、`request_secret` 凭据卡片、`TodoPanel`、能力清单单一来源与动态分流（D243）、事件 XML 信封与不可信数据隔离（P2 / D235）、MCP `${VAR}` 凭据库与远程 OAuth 2.0、Webhook 与轻量跟进提醒、以及跨端已读水线与延迟审批恢复；`v0.30.0`–`v0.33.0` 完成了 v2 架构模块化重构（M1–M4）、消息引用回复与历史跳转定位。

只记**状态**和**下一步**。早期方案原文在 [`archive/refactor/00-overview.md`](archive/refactor/00-overview.md)（保持归档只读）；现行 v2 架构模块化重构方案（M1–M4）见 [`specs/refactor-v2-plan.md`](specs/refactor-v2-plan.md)；R-01…R-18 的历史拆单与实证见 [`specs/remaining-work-plan.md`](specs/remaining-work-plan.md)；所有决策索引见 [`decisions/INDEX.md`](decisions/INDEX.md)（由 `node scripts/decisions-index.mjs` 生成，不手改）。

回滚：纯文档，revert 本 PR。没有数据迁移。

## Phase 0 · 稳

**全部 21 项已落地**：

| 项 | 状态 |
|---|---|
| P-a 本地门禁（`check` / `check:web` / `check:deploy-facts` / pre-push） | 已落地。PR #93（PR #289 补 `check:deploy-facts`） |
| M-a 统一 `openDb()` | 已落地。PR #94，D135 |
| R-a `bash` / `remote_bash` 默认 600s | 已落地。PR #95，D136 |
| C1-a 热路径查询下推 + 索引 | 已落地。PR #97，D137 |
| K-a 技能索引按 mtime 缓存 | 已落地。PR #96 |
| P-h / G-3 / G-10a 升级保险 | 已落地。PR #98，D138。`CHANGELOG.md` 骨架同 PR |
| R-b / W-r1 主机密钥人工确认 | 已落地。PR #101，D139 |
| D-a / D-b 部署信息分离 + 文档骨架 | 已落地。PR #99 |
| G-1 写请求 Origin + Content-Type 闸门 | 已落地。PR #92，D132 |
| T-a 提示词快照与长度预算 | 已落地。PR #100 |
| T-b / G-2 提示词小修；没挂工作目录的 Bot 用自己的 home | 已落地。PR #108，D141 |
| T-c 用户消息带当前时间 | 已落地。PR #288 |
| W-a 静态资源预压缩 | 已落地。PR #104 |
| W-c0 前端渲染测试基座 | 已落地。PR #103 |
| W-h0 一项工作一张卡（按 `entry.taskId`） | 已落地。PR #110 |
| W-d 轮询收敛 + 按 payload upsert | 已落地。PR #119 |
| W-b 拆包（按需预加载与前端体积优化） | 已落地。PR #118，D145；PR #292；`web/budget.json` 阻塞门禁已于后续收口移除 |
| D142 `workspace` 存 id | 已落地。PR #112 |
| W-c 渲染隔离三刀 | 已落地。PR #169；PR #293 补充过程组聚合与 `LiveBubble` 等待态 |
| W-e 文案 P0（G-23 / G-24 / G-25） | 已落地。PR #157 / PR #290 |
| W-w 不再解析给模型看的文本 | 已落地。PR #164（`web/src/lib/legacyTaskRef.ts`） |

## Phase 1 · 顺

已落地 22 项：

| 项 | 状态 |
|---|---|
| C1-c 全部停止 | 已落地。PR #128，D147；PR #228，D177；`test/stop-all-scheduled.test.ts` |
| C1-d `report_to_user` 改实现 | 已落地。PR #132，D148；PR #351 增加交互决定卡、D239 支持文字回复收起 |
| C1-e 分身续用与插话 | 已落地。PR #133，D149；W-i 继续交代 PR #255 / #256 / #259 |
| 撞轮次上限 | 已落地。PR #126，D146 |
| T-k / P-g AGENTS 按章节注入，上限 8,000 | 已落地。PR #123，D144 |
| G-4 外部内容标记 | 已落地。PR #136，D150；D184 复核维持现状 |
| G-9 `web_fetch` 内网防护 | 已落地。PR #136，D150 |
| D-c 决策索引 | 已落地。PR #102，持续由 `scripts/decisions-index.mjs` 维护（索引进度以 `docs/decisions/INDEX.md` 为准，撰写对照时最大编号 D266） |
| M-b / M-c / M-d / M-e 记忆四项 | 已落地。PR #168，D158；PR #291（D218）；后续补齐的跨会话自动整理（D238）已于 D253 下线 |
| S-a / S-b 定时结果直投、并发与错过 | 已落地。D151；PR #299（D220）`routine_complete` + `if_needed`；PR #309 / #312 / #314（D227 / D230 / D231） |
| G-5 / G-6 / G-14 备份 / 崩溃可观测 / 没配模型 | 已落地。D152 / D153 / D154；D184 复核维持现状 |
| T-d 提示词搬家 | 已落地。PR #160+，提示词集中于 `prompts/*.md` 与 `src/prompts/` |
| T-e 提示词去重不变量 | 已落地。PR #279，D210（`test/prompt-dedup.test.ts`） |
| T-f 工具描述规范与抽离收尾 | 已落地。PR #280 / #283 / #295 / #309 / #310 / #313（D212 / D215 / D227 / D228），`test/prompt-terms.test.ts` |
| T-h 提示词行为评测 | 已落地。PR #171 / #172 / #285 / #286（D213 / D217：`blocking` 7–13、`observational` 1–6） |
| W-i 继续交代 | 已落地。PR #255 / #256 / #259（D190 / D192）；`completed` 的 `continueId` 续跑未做 |
| W-j 定时结果卡与全局页 | 已落地。D151 / PR #267（D199） |
| W-l 记忆页 | 已落地。PR #276 / #284（D202 / D216） |
| W-n 侧栏状态与未读推送 | 已落地。PR #265（D198）+ PR #266（D200） |
| K-b / K-c / K-d 技能文件清单 / frontmatter 兼容 / `skill_save` | 已落地。PR #170，D159 |
| K-e 私有技能提升为实例共享（`skill_promote`） | 已落地。PR #297，D219 |
| C1-h 送达账本 | 已落地。PR #213（D162）+ PR #230（D172）+ PR #233；D240 回执副本清场；D249 取消 60s 合批延迟改为完成即直投 |

未开始 / 不做 / 暂缓（3 项）：

| 项 | 状态 |
|---|---|
| C1-b 截止时间落盘 | 未开始。`00-overview.md` 有这项；目前尚无单独实施规格 |
| T-g 行为规范与术语 | 不做。去重规格（[`archive/refactor/08-spec-prompt-dedup.md`](archive/refactor/08-spec-prompt-dedup.md)）写明不做 |
| W-m 技能页 | 暂缓（D195：用户暂无需求，不做半成品页面）。依赖的 K-b / K-d / K-e 均已落地 |

## Phase 2 · 整

已落地：

| 项 | 状态 |
|---|---|
| C1-f / C1-f2 `work_items` 迁移、停机切换与清理 | **已落地**。`v0.8.0` 完成过渡后，D232 整块移除 `< 0.6.0` 旧三表回填/对账/迁移 CLI（`BOT_DB_SCHEMA_VERSION = 2`）。历史交接单见 [`release/rc-040.md`](release/rc-040.md) / [`release/rc-060.md`](release/rc-060.md) |
| C1-g 通用 `app.work` | **已落地**。5 处 `createTask` 全部指向 `app.work`（[`archive/refactor/c1g-g4b-plan.md`](archive/refactor/c1g-g4b-plan.md)）；4 个遗留 drain-only 旧定义在 v2 M1（[`specs/refactor-v2-plan.md`](specs/refactor-v2-plan.md)）中整体退役 |
| C1-i 拆 `platform.ts` 与运行时/仓储/前端模块化 | **已落地**。PR #234–#305、D232 拆出 `platform-boot.ts` / `work-runtime.ts` / `work-phase-*.ts` / `src/contracts/*` / `src/db/*` 及前端壳层与聊天/设置子模块 |
| S-c / S-d / M-g / S-h | **已落地**。`app.routine`（D175）、`routine_complete`（D220）、`MemoryService`、调度器拆分 |
| P-b 线程索引改 SQL | **SQL 半边已落地**：`bot.db.thread_index` 投影表（D178）。按需订阅那半边仍未做 |
| D-d 文档治理 | **已落地**：现行文档归入 `architecture/`、`ops/`、根主题文档，历史文件统一归档 `archive/` |
| G-1a Host 白名单闸门 | **已落地**。PR #250，D185（`src/routes/host-guard.ts`） |
| G-7 用量三件套 | **已落地**。R-01 / R-02 / R-03（D188 / D191 / D193 / D197）。R-04 日预算按 D195 不做 |
| G-8 备用模型 `fallbackModel` | **已落地**。配置面（D194）、线程切换（D201）、设置页 `FallbackModelField`（R-14 全段完成） |
| G-11 日志关联 | **已落地**。PR #273，D205（`logs --work`） |
| G-13 浏览器冒烟 | **已落地**。PR #275，D206（`npm run smoke:web`） |
| W-f 前端 store + 路由 + 测试路径 | **已落地**（D173） |
| W-q SSE 增量补拉 | **已落地**：首屏只增不删 + `connected` 按 `seq` 增量补拉（PR #282，D211）+ SSE `?sinceSeq=` 增量重连（PR #439） |
| P-b 剩余（按需订阅） | **已落地**：全局 commit 观察器接管召回索引与未读推送，取消 `ensureDmThread` 常驻 watch，SSE 按需订阅（PR #439） |

未开始（2 项）：

| 项 | 说明 |
|---|---|
| G-10b 依赖大版本升级流程 | [`archive/refactor/09-spec-g7-g13.md`](archive/refactor/09-spec-g7-g13.md) §4 |
| W-o 工作树、W-p 统一状态枚举 | 见 [`archive/refactor/07-web.md`](archive/refactor/07-web.md) Phase 2 |

## Phase 3 · 快 与近期演进（至 v0.22.0）

- **Phase 3**：D-e / D-f、P-c / T-j、P-d / D241 / D243（延迟工具按 `deferred` 动态分流生成索引）、K-f / K-g / T-l、P-e 两级回收站、R-d / R-e / R-f（仅留 `remote_bash` / `env_list` + 会话绑定环境）、S-e / S-f / S-g、G-12 导出与删除级联、T-i 开发者视图提示词预览均已落地；仅 `W-r2 / W-s / W-t / W-u` 尚未排期。
- **v0.9.0 – v0.22.0 新增交付**（详见 [`CHANGELOG.md`](../CHANGELOG.md)）：
  - **安全与访问**：可选局域网单密码闸门 `auth.password` / `PI_BOT_PASSWORD`（D236）；凭据安全收集 `request_secret`（与 `list_secrets`）；事件统一改用 XML 信封（`<event name="...">`）与不可信数据隔离（`<untrusted_data>`），任务标题中和协议标签（防伪造用户消息）；`platform` Bot/分组/工作目录管理工具与路径/权限加固。
  - **交互与能力**：`report_to_user` 交互决定卡与文字回复自动收起（D239）；聊天区常驻待办进度 `TodoPanel`（`todo_write` / `todo_read`）；可选 `codemode` JS 编排沙箱（默认关闭）；远程桌面实时交互视图；瞬时贴底滚动与窄屏顶栏收纳（D237）；能力清单改为单一来源（`prompts/kernel/capabilities.md`）并按 `deferred` 动态分流生成延迟工具索引（D243 取代 D241 静态索引）。
  - **记忆与协作**：分身独立指定模型与思考等级；分身回执副本清场（D240）；分身执行中状态实时同步（修复过去一直显示「排队中」）；MCP 服务名与会话快照对齐（D242）。

## 已知缺口

历史全表见 [`archive/refactor/09-gaps.md`](archive/refactor/09-gaps.md)（G-1…G-60）。到 `v0.8.0` 与 D232 收口为止，关键体验与稳定性缺口均已修复并有回归测试守卫。仍待按需处理的小项：

| 项 | 级别 | 说明 |
|---|---|---|
| G-1b / G-1c 局域网 GET / 无 Origin 调用不鉴权 | P3 | 局域网个人场景当前可接受，需要收紧时再加可选访问令牌 |
| G-21 / G-22 首屏体积余量与统计口径 | P2 / P3 | 体验优先；随前端拆包继续按需降载 |
| G-44 / G-45 日志统计 / 文案分散 | P3 | 不影响运行正确性 |

## v2 架构模块化重构（M1–M4，已于 v0.30.0 落地）

围绕去历史包袱与单一职责模块化拆分，见详细规格 [`specs/refactor-v2-plan.md`](specs/refactor-v2-plan.md)（已落地并清理全部过渡 barrel）：

| 里程碑 | 状态 | 核心内容 |
| --- | --- | --- |
| **M1** | **已落地** | 退役 `assignment.ts` / `subagent.ts` / `scheduler.ts` `defineRunTask` 等 4 个旧任务定义；`waitBounded` 迁入 `session-probe.ts`；`live-view-entries.ts` 拆出 `stream-timing.ts`、`live-view-tombstones.ts` 与 `live-view-text.ts`（零运行时循环依赖）；桌面模块收拢至 `src/runtime/desktop/`；收口 `CollabService` → `WorkService` 冗余透传；移除 `Platform` 上 `webhooks` / `approvals` WeakMap 旁路 |
| **M2** | **已落地** | 新增编译期穷举 `src/domain/bot-schema.ts`（`Record<keyof BotConfig, ...>`）取代 `store.ts` 人工同步；`src/db.ts` 拆出 `src/db/{schema,query-types,health-probe,watermarks,work-board}.ts`；根级媒体模块整合入 `src/media/` |
| **M3** | **已落地** | `src/plugins/coding.ts` 拆为 `src/plugins/coding/{image-read,secrets-guard,glob-tool,grep-tool,file-tools}.ts`；`src/plugins/platform.ts` 拆为 `src/plugins/platform/{types,validators,bot-actions,group-actions,workspace-actions}.ts` |
| **M4** | **已落地** | 拆解 `EditBotModal.tsx`、`AboutTab.tsx`、`DecisionCard.tsx`、`Sidebar.tsx`；`useAppEvents.ts` 与 `web/src/lib/api/` 按域模块化并与 `src/contracts/` 共享 DTO 对齐 |

## v3 性能、安全与工程优化（M5，已于 PR #439 落地）

- **热路径与实时链路**：前端流式渲染全链隔离（`App` 仅订阅 `isLiveRunning`、`Sidebar` `React.memo`、`ChatMessageList` 消除 $O(N^2)$ 扫描）；`P-b` 全局 commit 观察器 + SSE 按需订阅；`W-q` SSE `?sinceSeq=` 增量重连；`bot.db` v6 部分索引与异步级联清理；密码缓存与生命周期收口。
- **模块拆解（M5）与安全硬化**：消除 `routes/runtime -> plugins` 反向依赖（MCP / 远程机器拆入 `src/domain/` + `src/runtime/`）；删除 4 个根级过渡 barrel；前端拆解 `Composer` / `notifications` / `ProviderAccountsTab` / `EditMcpModal`；CI 3 路分片与 `static-checks` 拆分；MCP 宿主环境变量隔离与凭据脱敏。

## 下一步

1. **暂缓 / 不再排期**：`T-g`、`R-04` 日预算（D195）、`W-m` 技能页（D195）、`G-1b / G-1c`（按需）。
2. **后续按需排期**：`C1-b`（截止时间落盘）、`completed` 任务的 `continueId` 续跑、`G-10b`、以及前端 `W-o` / `W-p` / `W-r2`–`W-u`。
