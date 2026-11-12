# 00 · 总览：pi-bot 架构重构与优化方案

> 作者角色：总架构师。**只出方案，不改业务代码。** 代码基线 `origin/master @ b59d744`（v0.2.0），pi-durable / pi-env 1.5.0。
> 标注：【事实】读代码/类型定义验证；【推断】未运行验证；【待测】需实测（给出测法，不编数字）。
> 优先级：**体验 > 性能稳定 > 可维护**。
> 修订：**r1**（2026-11-10）。PR #91 的 review 已逐条对照代码和 pi-durable 源码核实，结论与证据见 [review-response-r1.md](review-response-r1.md)。**r2**（2026-11-10）：新增 [08 提示词](08-prompts.md) 和 [09 方案外的缺口](09-gaps.md)。**第 2 轮 review 修订**（2026-11-10）：前端补工作量并重排（第一张工作卡提前到第 4 人日，W-f 降到 Phase 2）；新增决策 D133（分身可续用，改 D131.3）、D134（近期工作摘要搬出 DM 提示词，改 D131.2）；T-k 提前到 Phase 1、T-g 排在它之后；升级空闲检查放进 `runUpgrade()`；G-1 已由 PR #92 修复（D132）。逐条处理见 [review-response-r2.md](review-response-r2.md)。

## 0. 结论摘要（先读这里）

1. **不推倒重来。** 底座（pi-durable 会话/任务/文档 + pi-env）和 D131 的三层协作模型（传话 / 工单会话 / 私有分身）都是对的。乱的根源是**横切链路没收口**、**同一件事写了三遍**、**文档没有事实来源**，而不是概念错。
2. **体验差距（对标 Grok Bot）集中在 5 条链路**：
   - **停**：DM 上的停止只停当前回合，这是 D131.4 有意的设计（不误伤后台工单），保留为“停这一轮”。**缺的是“全部停止”这个入口** → 新增：先停 DM 当前回合，再按工作树逐项取消该 Bot 发起的工单（含下游）和分身，默认不停定时运行（C1-1）。不直接用整树 `abort({background:true})`，因为它会连带停掉挂在 DM 上的定时运行，也不更新看板行（01 §3.6）。
   - **进展**：`report_to_user` 从任何会话（含分身）直写 DM、不限频 → **保留工具名，只改实现**：分身和工单会话里调用时只写父会话的工作卡，限频，加可选 `kind`。
   - **续用**：分身是一次性的，不能接着用，也不能在运行中插话 → `spawn_subagent` 加 `continueId`：分身已结束就在原分身会话里开新一轮短任务，还在跑就插话。不加新工具，不做常驻分身（C1-2）。这推翻 D131.3，已记为 **D133**；分身要补 `drain` 阶段，“父会话 abort 能否打到终态后新开的一轮”未证实，落地前先写测试。
   - **送达**：定时任务结果要 DM 再跑一轮模型才能“汇报”，且会被停止撤回 → 默认卡片直投。
   - **记住**：记忆只在工单完成后蒸馏，DM 长对话不沉淀，条目无日期 → profile + journal、DM 压缩前蒸馏。
3. **稳定性的硬伤是“重启后续不上”**：**工单运行和定时运行的超时**在重启后从零计时（assignment.ts:182、scheduler.ts:1119），分身版本带了 `startedAt`，没有这个问题。定时器叫醒靠进程内 `setTimeout`，但 `next_run_at` 落了库、重启有对账，所以只是不优雅，不会丢；协作深度 Map 丢了会回退扫看板，只是变慢。另外 `bash`/`remote_bash` 没有默认超时，SQLite 没有 `busy_timeout`。这些都有 pi-durable 原语可以替代（`sleepUntil`、checkpoint）。**更正一处旧判断**：TODO P0“超时不杀进程组”在 1.5.0 已不成立（`NodeExecutionEnv` 与 pi-env daemon 都杀整个进程组），真正缺的是默认超时。
4. **性能问题都是“反复做全量”**：
   - 每次**模型请求**都同步扫一遍技能目录，并读整份 AGENTS.md（工作目录里有这个文件时，24KB）。
   - 每次**运行开始**都同步读一遍 environments.yaml，并重算 instructions；instructions 里还带着会变的工单摘要，工单状态一变，提示词前缀缓存就失效。
   - 热路径 `listTasks` 全表扫描后在 JS 里过滤。
   - 启动时订阅几乎全部历史线程：只删掉没人引用的旧线程，被引用的集合覆盖全部看板行。

   改为缓存 + 冻结点 + SQL 下推即可，**没有实测数据**（开发数据目录为空），所有收益标【待测】并给测法。
5. **可维护性**：`platform.ts` 2490 行、`scheduler.ts` 1246 行；工单/分身/定时三套状态机 → 一个 Work 账本 `work_items` + 一个通用 `app.work` 状态机；按六大核心拆 Service。
6. **文档**：`docs/` 共 623KB / 5,741 行，其中 DECISIONS 占 362KB / 2,479 行，重号 D65/D84、空号 5 个、三种标题格式；AGENTS.md 关于生产机位置有三种说法，且混入了个人部署信息。生产位置已由用户确认（具体值不入库）；方案把部署信息移到不入库的 `AGENTS.local.md`，仓库文档只写通用规则（C6-4）。重排为 architecture（现在是什么）/ decisions（为什么，索引 + 单文件，不重编号）/ ops / ROADMAP，AGENTS.md ≤ 8KB（附全文草稿）。
7. **路线**：Phase 0 稳（1–2 周量级【推断】）→ Phase 1 顺（体验主线）→ Phase 2 整（账本与拆分）→ Phase 3 快（提示词稳定与远程环境）。文档治理从 Phase 0 并行。前端工作量约 41.5 人日（07 §3，含口径），用户第一张可见的工作卡在第 4 人日末出现。**§6 共 17 项决策：3 项你已确认（C1-2 续用分身放 Phase 1、C1-4 停机一次性迁移、C6-1 部署事实），14 项 review 与方案建议一致（默认照此执行，你可以推翻）；后端没有剩下的待拍板项。前端另有 14 项（C7，见 07）待拍板；r2 新增提示词 8 项（C8，见 08）和缺口 3 项（C9，见 09），其中 C9-3 你已确认（维持监听所有网卡，D132）。本 PR 写入 DECISIONS 的新决策：D133、D134。**
8. **提示词（08）**：一次请求的固定开销实测约 7.6k（助理 DM）到 15.6k token（挂代码仓库的 Bot，o200k 近似），一半是整份注入的 AGENTS.md；instructions 里的易变内容一变就整条改写 system，整段对话的缓存失效。方案：五层结构 + 稳定前缀 / 易变后缀，提示词搬到 `prompts/*.md`，黄金快照 + 长度预算进本地检查脚本，发版前手动跑行为评测（T-a…T-l）。
9. **方案外的缺口（09）**：最紧急的 3 项都在 Phase 0。其中本地 API 接受跨站请求（G-1）**已由 PR #92 修复**（D132，合并提交 `91ed0ad`）；遗留的 DNS rebinding、局域网内 GET 可读、无 Origin 调用不鉴权记为后续项 G-1a/b/c。另外两项（G-2 / G-3）都已合入 master，不再是缺口：没挂工作目录的 Bot 借用别人的工作目录（**G-2 已完成**，PR #108，D141，`test/resolve-cwd.test.ts`）；升级不装依赖、探活失败不回滚（**G-3 已完成**，并入 P-h，PR #98，D138，见下面 Phase 0 表与 `test/upgrade-guard.test.ts`）。其余项里，提示注入隔离、定期备份、进程兜底（G-4 / G-5 / G-6）已落地，2026-11-12 复核为不做（D184，见 [g4-g6-review.md](../../specs/g4-g6-review.md)）。成本、备用模型等仍排在后面的阶段。

---

## 1. 现状总评

| 核心 | 评价 | 一句话 | 详见 |
|---|---|---|---|
| 一 Bot / 会话 / 协作 / 分身 | 方向对，链路缺 | 停、进展、送达三条链路没收口；三套状态机重复；Platform 单体 | 01 |
| 二 记忆 | 骨架好，缺时间轴 | 冻结快照 + FTS 都对；无 journal、DM 不沉淀、检索命中不可展开 | 02 |
| 三 定时任务 | 执行模型对，调度不持久 | worker 会话 + 幂等 + 静默都对；进程定时器、超时不落盘、汇报多一轮模型 | 03 |
| 四 Skill | 只读够用，不会“长” | 每轮扫盘；无保存技能、无 helper 文件清单 | 04 |
| 五 远程机器 | 底座对，形态错 | 远程是另一套工具而不是另一台电脑；主机密钥默认自动信任（**R-b 已修**，D139）；无默认超时（**R-a 已修**，D136） | 05 |
| 六 文档 | 失控 | 无事实来源、DECISIONS 过大且编号乱、AGENTS 自相矛盾并被整份注入提示词 | 06 |

## 2. 目标愿景：对标体验（用户视角的验收语言）

| 场景 | 目标体验 | 主要落点 |
|---|---|---|
| 交代一件长活 | Bot 一句话确认，活转到后台，DM 可以继续聊别的 | 01 §3.1（平台保证 ack + 后台化） |
| 看进度 | DM 里一张“工作卡”，折叠显示阶段/阻塞/需要你决定的事；不刷屏 | 01 C1-d、C1-h |
| 说“停” | 一个按钮/一句话停掉这个 Bot 发起的全部工作；排队的消息不丢 | 01 C1-c |
| 追加要求 | 对同一个分身/工单说“再改一下”，它记得上下文；还在跑的也能插话 | 01 C1-e（`continueId`）、C1-2 |
| Bot 之间 | 谁在为谁干活一目了然；回执合并、确定送达 | 01 C1-f、C1-h |
| 记住我 | 纠正过一次的偏好不再犯；能问“上周为什么这么定” | 02 |
| 定时 / 盯梢 | “每天 9 点给我晨报”“有变化再告诉我”；结果原样送达，不被停掉 | 03 |
| 学会新流程 | “把刚才的流程存成技能”，下次直接用 | 04 |
| 在我的机器上干活 | Bot 绑定一台机器，同一套工具直接在那台机器上跑 | 05 |

## 3. 设计原则

1. **pi-durable 原语优先**：等待用 `sleepUntil`，进度用 display-only `write`，幂等用 `requestId`，环境用 `HarnessOptions.env` 回调，工具暴露用 deferred tools。不自写调度器、不自写进程管理。只有一个例外是有意的：“全部停止”按工作树显式逐项取消，不用整树 `abort({background:true})`（理由见 01 §3.6）。
2. **Harness 先，投影后**：`runtime.db`（pi-durable）是状态事实；`bot.db` 的表是给 UI/查询的投影，写入顺序固定，崩溃后由投影追平而不是反过来。
3. **提示词稳定**：易变内容（记忆、技能索引、机器列表、同伴列表）只在冻结点（建会话 / reset / 压缩前 / 派活前）刷新，其余回合不变——前缀缓存命中与行为可预测同时成立。
4. **一件事一个实现**：一个工作项账本、一个执行状态机、一个停止入口、一个送达通道。
5. **不留兼容层**（AGENTS.md 红线「不留兼容层」）：数据迁移前备份 `bot.db` 和 `runtime.db`；pi-durable 任务版本升级必须写 `migrate()`，不再让在途任务失败。一次性例外只有一处：C3-2 调度引擎过渡开关。账本迁移**不破例**：不双写，停机一次性迁移（C1-4，已确认）。
6. **每个 PR 可单独回滚、可验收**：纯搬移 PR 用“方法清单 diff 为空 + 测试基线不变”证明（沿用 D129）。

## 4. 六大核心的边界与依赖

```mermaid
flowchart TB
  subgraph UX["用户入口：Web UI / HTTP routes / SSE"]
  end
  subgraph C1["核心一 ConversationService + CollabService"]
    CS["ConversationService<br/>DM·输入队列·停止·订阅"]
    WS["CollabService<br/>work_items·app.work·送达账本"]
  end
  subgraph C2["核心二 MemoryService"]
    MS["profile·journal·snapshot·search·distill"]
  end
  subgraph C3["核心三 RoutineService"]
    RS["app.routine(sleepUntil)·routine_run=app.work"]
  end
  subgraph C4["核心四 SkillService"]
    SS["index cache·read·save·promote"]
  end
  subgraph C5["核心五 EnvironmentService"]
    ES["env 路由·SSH 池·host key·超时"]
  end
  PD[("pi-durable Harness<br/>runtime.db")]
  DB[("bot.db 投影")]
  MDB[("memory.db")]
  UX --> CS & WS & RS & MS & SS & ES
  CS --> WS
  RS --> WS
  WS --> MS
  CS --> MS
  CS --> SS
  CS --> ES
  WS --> ES
  CS & WS & RS --> PD
  WS & RS --> DB
  MS --> MDB
  C6["核心六 文档：AGENTS.md / docs/architecture / decisions"] -.约束.-> C1 & C2 & C3 & C4 & C5
```

依赖规则：**插件（工具/提示词段）只依赖 Service 的窄接口**；Service 之间单向（Collab → Memory/Env，Routine → Collab），不反向；只有 ConversationService 和 CollabService 直接调 Harness 的会话写操作。

## 5. 分阶段路线图

> PR 编号见各分册：C1-x（01）、M-x（02）、S-x（03）、K-x（04）、R-x（05）、D-x（06）、W-x（07，前端；W-api-x 为前端需要后端配合的接口，见 07-web §2.3）、T-x（08，提示词）、G-x（09，方案外的缺口）。P-x 为本文件定义的跨核心 PR。工期为相对量级【推断】，不作承诺。

### Phase 0 · 稳（先止血，全部低风险、可单独回滚）

| PR | 内容 | 依赖 | 风险 | 验收 |
|---|---|---|---|---|
| R-a | `bash`/`remote_bash` 默认超时 + 明确错误；更正 TODO P0#2 | — | 误杀长命令（可配） | `test/bash-timeout.test.ts` |
| M-a | 统一 `openDb()`：WAL + `busy_timeout` | — | 低 | `test/db-busy.test.ts` |
| C1-a | 热路径 SQL 下推 + 索引 | — | 低 | 现有协作测试 + 查询计划断言 |
| R-b | 主机密钥默认不自动信任（C5-2）**已完成，D139** | C5-2 | 多一步确认 | `test/environments-hostkey.test.ts` |
| P-a | 本地检查脚本 `npm run check:web`（web typecheck + `vite build --outDir /tmp/...`），由 pre-push 调用；CI 也跑同一个脚本。**保留的理由不是“加 CI”，而是根目录 `npm run typecheck`（package.json:16）不覆盖 `web/`**，web 的类型检查只在 `web/package.json:8` 的 build 里 | — | Actions 额度不稳定，不能用时只能靠本地脚本 | 本地脚本通过；CI 能跑时为绿 |
| P-h（**已完成**，D138） | **升级保险，放在 `runUpgrade()` 本身**（cli/update.ts:284；网页 `POST /api/system/upgrade` 和命令行 `pi-bot upgrade` 都调它，只挂在路由上 CLI 会绕过）：先做在途检查（在途 = harness 任务非终态，含 running / waiting / sleeping（D131.10）），有在途工作就**拒绝升级**并返回清单；检查通过后自动备份 `bot.db` 和 `runtime.db`（带时间戳，保留最近 N 份）再升级；网页升级对话框和 CLI 输出都显示检查结果和备份位置 | — | 拒绝过多影响升级节奏 → 列表里给“去取消”入口 | `test/upgrade-guard.test.ts`（有 sleeping 任务时拒绝，路由和直接调 `runUpgrade()` 各测一次；无在途时生成两份备份） |
| K-a | 技能索引 mtime 缓存 | — | 低 | `test/skills-cache.test.ts` |
| D-a、D-b | 文档事实核对 + 部署信息分离（`AGENTS.local.md`）+ 目录骨架与归档（纯移动） | C6-4 | 链接失效 | 链接检查 |
| W-a、W-c0、W-h0、W-b、W-c、W-d、W-e、W-w、W-r1 | **前端（07，约 11.5 人日）**：静态资源压缩（`.gz/.br` 写进 build 脚本）→ 渲染测试基座 → **一项工作一张卡（按现有 `entry.taskId` 聚合，第 4 人日末可见）**；拆包（PrismLight + 懒加载）、渲染隔离三刀、轮询收敛、文案 P0、不再解析给模型看的文本；指纹确认 UI（随 R-b）。store + 路由（W-f）降到 Phase 2 | R-b（仅 W-r1）；W-api-6a（仅 W-w） | 低 | 07-web §3、07-web-perf §5 |
| ~~G-1~~ | **已完成**：PR #92（D132，`91ed0ad`）——写请求 Origin 与 Host 一致校验 + 只收 `application/json`；维持监听所有网卡（C9-3 你已确认）。遗留 G-1a/b/c 见 09 §1 | — | — | `test/server-write-guard.test.ts`（已合入） |
| T-a、T-b（含 **G-2 已完成**，D141）、T-c | **提示词（08）**：快照 + 长度预算脚本（并入 P-a 的本地检查）；5 处小修，含 **G-2**：没挂工作目录的 Bot 不再借用别人的（同时修好审批文件根和 `send_file` 根；**已完成**，PR #108 / D141）；DM 用户消息带当前时间（T-c 仍未做） | P-a；C8-4、C8-7 | 依赖“借用”行为的 Bot 不在仓库里了 | 快照 diff；`test/resolve-cwd.test.ts` |
| G-3、G-10a（**已完成**，并入 P-h，D138） | 升级 lockfile 变化时 `npm ci`、探活失败自动回滚（**并入 P-h，同样改在 `runUpgrade()` 里**）；`CHANGELOG.md` + 升级须知 | P-h | 回滚本身失败 → 保留手动步骤 | 模拟“新版本起不来”自动回滚测试 |

### Phase 1 · 顺（体验主线）

| PR | 内容 | 依赖 | 风险 | 验收 |
|---|---|---|---|---|
| C1-c | 全部停止（API + 按钮 + 可选工具）：先停 DM 当前回合 → 按工作树逐项 `cancelTask` / `cancelSubagent` → 再扫一遍；默认跳过定时运行，先预览再执行。不用整树 abort 的三条理由见 01 §3.6 | C1-1、C1-1b | 漏掉中止期间新建的工作 → 结尾再扫一遍 | `test/stop-all.test.ts`（A→B→C 三层） |
| C1-d | `report_to_user` **保留名字只改实现**（子会话只写父会话工作卡、限频、可选 `kind`）+ 工作卡 | — | 用户不再直接看到分身原话 | `test/report-to-user.test.ts` |
| C1-b | 截止时间持久化（`app.assignment` v3 + migrate） | — | 任务版本回滚难 | `test/deadline-restart.test.ts` |
| C1-e | 分身续用：`spawn_subagent` 加 `continueId`（已结束就在原会话开新一轮，在跑就插话）；分身加 `drain`（现在没有）。按 **D133** 执行（已写入 DECISIONS，改 D131.3“分身一次性”） | C1-2（已确认：Phase 1）、D133 | 插话和回报的先后；父 abort 能否打到终态后新开的一轮（未证实，先写测试） | `test/subagent-continue.test.ts` |
| S-a、S-b | routine 全局并发闸门；卡片直投（现有计划保持 wake） | C3-1 | 失去 Bot 转述 | scheduler 测试 |
| M-b、M-c、M-d | 检索定位符；条目日期/来源；journal | C2-2 | 低 | 02 §6 |
| M-e | DM 压缩前/重置前蒸馏 | C2-1 | 写入噪音 | `test/memory-distill.test.ts` |
| K-b、K-c、K-d | helper 清单；frontmatter 兼容；`skill_save` | C4-1（K-d） | Bot 写可执行内容 | 04 §6 |
| C1-h | 送达账本 + 合并回执 | C1-d | 低 | 01 §6 |
| D-c | DECISIONS 索引 + 归档 | — | 校对量 | INDEX 覆盖 138 条 |
| T-d…T-h、T-k | **提示词（08）**：搬到 `prompts/*.md`（只搬家）→ 去重 → 工具描述规范（与 C1-d、C1-e 同步）→ **AGENTS.md 注入上限 T-k（= P-g，从 Phase 3 提前）→ 行为规范与术语 T-g（必须在 T-k 之后）** → 行为评测集 | T-a、C1-d、C1-e、C7-8；C8-1、C8-2、C8-3、C8-5、C6-4 | 模型行为变化 → 改 L0 必须贴评测结果 | 08 §5 |
| P-g（= T-k） | **从 Phase 3 提前（第 2 轮 review：T-g 必须在它之后）**：`workspace-rules` 注入上限（默认 8000 字符，按 C8-3：目录 + 红线章节全文 + 按需 read；没有红线标记时**按章节边界截断**：只保留完整的小节，红线章节必须完整，放不下的小节只列标题）+ mtime 缓存 + 存在时追加注入 `AGENTS.local.md`（06 §3.4）。先在现有 AGENTS.md 上加红线标记，不等 D-e 重写 | T-d、C6-4、C8-3 | 低 | 注入长度断言 |
| G-4、G-9 | 外部内容隔离（`<external>` 包装 + 内核规则）；`web_fetch` 重定向与 DNS 逐跳检查 | T-g；C9-1 | 低 | 行为评测注入用例；SSRF 测试。G-4 标记已落地，内核规则与 C9-1 复核不做（D184） |
| G-5、G-6、G-14 | 每日备份 + 删 Bot 进回收站；`unhandledRejection` 兜底、`/health?deep=1`（自动重启只写进部署文档建议项，仓库里没有服务单元）；没配模型时的引导 | P-h（共用备份函数） | 磁盘占用 → 保留 7 份 | 09 §2。G-5 / G-6 已落地，复核不做（D184）；G-14 另见 D154 |
| W-g…W-n | **前端（07，约 15 人日）**：两档停止、工作卡正式版（在 W-h0 上接进展）、工作详情与“继续交代”（续用和插话）、决定卡、定时结果卡 + 全局定时任务页、侧栏状态与“需要你处理”、记忆页、技能页；**不依赖 W-f** | C1-c、C1-d、C1-e、S-b、M-c/M-d、K-b/K-d/K-e + W-api-1/2/3/6/7/8 | 历史数据靠只读旧版渲染器（C7-14） | 07-web §3 |

### Phase 2 · 整（可维护：账本与拆分）

| PR | 内容 | 依赖 | 风险 | 验收 |
|---|---|---|---|---|
| C1-f | `work_items` **迁移脚本 + 演练工具**：迁移函数（幂等，带 dry-run）；只读演练命令，对一份**生产数据副本**跑迁移，逐表输出迁移前后数量和状态对照。本 PR 不在启动时调用迁移，线上行为不变 | C1-a、C1-4 | 低（不改线上行为） | 迁移测试 + 演练报告格式测试 |
| C1-f2 | **切换（停机一次性迁移）**：启动时执行一次迁移，读写都改走 `work_items`，同一 PR 删除旧三表和旧写入路径，**没有双写阶段** | C1-f、P-h；发版前用生产数据副本演练通过 | **不可逆**；回滚 = 恢复两份备份 + 装回旧版本 | 演练报告逐表数量、状态一致；迁移跑两次结果不变 |
| C1-g | 通用 `app.work`；旧任务定义 drain 一个版本后删 | C1-f2 | 版本兼容 | 全量协作测试 |
| S-c、S-d | routine 超时持久化；`app.routine` + `sleepUntil` 替代进程定时器 | C1-g、C3-2 | 升级瞬间重复/漏触发 | `test/routine-durable.test.ts` |
| C1-i、M-g、S-h | 拆 `platform.ts` / `MemoryService` / `scheduler.ts`（纯搬移） | C1-g | 低 | 方法清单 diff 为空 |
| P-b | `AppThreadIndex` 改 SQL 投影 / 按 Bot 分片；线程订阅按需（M-f 合并做） | C1-i | 中 | 启动耗时、内存【待测】 |
| D-d | architecture/ 合并精简、ROADMAP | — | 丢信息 | 06 §6 可查性 |
| G-7、G-8、G-10b、G-11、G-13 | 用量统计（按 Bot / 模型 / 天，含缓存命中）；备用模型；依赖大版本升级流程；日志关联字段；浏览器冒烟 | C1-f2（G-7）、C1-i（G-11）、W-c0（G-13）；C9-2 | 低 | 09 §2 |
| G-1a | DNS rebinding 防护：`Host` 白名单（IP 字面量 + 配置的主机名） | D132 | 改了访问方式的用户要加白名单 | 09 §1 |
| W-f、W-o、W-p、W-q | **前端（07，约 9.5 人日）**：store + 路由 + 目录重排（**从 Phase 0 降下来**；同 PR 迁移 20 个按路径引用前端的测试）、工作树（谁在为谁干活）、统一 work 状态枚举并删除旧组件、SSE 断点续传 | W-c0、C1-f2、C1-g、P-b（W-api-4） | W-f 改动面大、零用户可见收益 | 07-web §3 |

### Phase 3 · 快（提示词稳定、远程环境）

| PR | 内容 | 依赖 | 风险 | 验收 |
|---|---|---|---|---|
| P-c（= T-j） | 易变 instructions（同伴列表、recentWorkDigest、MCP 状态、机器列表）移到冻结点 / 工具按需取（含 R-c）；cwd 行与真实 cwd 一致（08 §3.2）。`recentWorkDigest` 搬出 DM 提示词改的是 D131.2，按 **D134** 执行 | M-g、D134 | 模型少看到实时信息（不再自动看到最近工作摘要） | `test/prompt-stability.test.ts` |
| P-d | deferred tools + `tool_search`：低频工具默认延迟加载 | P-c | 模型找不到工具 | 工具调用成功率【待测】 |
| K-f、K-g（含 T-l） | 技能索引冻结；技能多时只列名字；技能段长度预算 | P-c | 新技能需 reset 才进索引 | 04 §6 |
| P-e | 保留策略覆盖 tasks/subagent_runs/定时 worker 会话索引/`memory_events` search 行（含 M-h、S-a 后半） | C1-f2 | 删除不可逆（只删审计/已终态） | 保留测试 |
| R-d、R-e、R-f | Bot/会话绑定执行环境；删冗余 remote 工具；远程 `send_file` | C5-1 | 心智变化 | `test/env-routing.test.ts` |
| S-e、S-f、S-g | routine `continue` 上下文、`watch` 触发、工具拆分 | S-d | 成本 | 03 §6 |
| D-e、D-f | AGENTS.md 重写落地；refactor 并入 architecture | 全部 | — | 06 §6 |
| T-i、G-12 | 开发者视图“本轮提示词”（各段长度、本轮是否变化、缓存读写 token）；Bot 导出与“连同对话一起删除” | W-t | 低 | 08 §5、09 §2 |
| W-r2、W-s、W-t、W-u | **前端（07）**：会话执行环境徽标与切换、watch 定时任务表单、开发者视图收口、长列表虚拟化（视实测） | R-d、R-f、S-f（W-api-9） | 心智变化 | 07-web §3 |

**生产升级影响汇总**：只有 C1-f2（账本停机迁移）和 S-d（调度引擎切换）需要升级窗口，条件是没有在途工作：harness 任务非终态都算在途，**包括 `waiting` / `sleeping`**（D131.10 的教训），不只看 running。网页上的“升级”走本服务的 `POST /api/system/upgrade`，命令行 `pi-bot upgrade` 直接调 `runUpgrade()`，两条路都进同一个函数；P-h 把在途检查和自动备份放在 **`runUpgrade()` 本身**（只放在路由上会被 CLI 绕过）：有在途工作就拒绝升级并列出是哪些；没有在途工作时，先备份 `bot.db` 和 `runtime.db` 再升级。C1-f2 发版前还要用生产数据副本在测试环境演练一次迁移，逐表核对数量和状态。回滚 = 恢复备份 + 装回旧版本。C1-b、C1-e（分身加 drain）涉及既有任务升版，必须带 `migrate()`。C1-g 是新 kind `app.work` v1，没有旧版可迁，不写 `migrate()`；四个旧定义版本不动（D162，见 [c1g-h-i-plan.md](c1g-h-i-plan.md)）。S-c 已在 `app.scheduled_run` v1 落地（#180），不升版。这些项都要在测试数据目录演练“升级→重启→再升级”；其余为普通发布。

## 6. 需要你拍板的决策清单

> 状态：**已确认** = 事实已给出；**建议（review 同意）** = 方案建议与 review 一致，默认照此执行，你可以推翻；**待你拍板** = 有分歧，或要破例；**你已确认** = 你已拍板。r1 的依据见 [review-response-r1.md](review-response-r1.md)。

| # | 问题 | 选项 | 建议 | 状态 |
|---|---|---|---|---|
| C1-1 | “全部停止”是否连带停掉该 Bot 正在跑的定时运行？ | A 停 / B 不停 | **B**：停闲聊不该停晨报。全部停止是显式遍历、跳过 routine_run，所以**不需要**给 routine 换 owner | 建议（review 同意） |
| C1-1b | 用户在 DM 说“停”时怎么触发？ | A 只有按钮 / B 平台拦截关键词 / C 给 Bot `stop_all_work` 工具由模型判断 | **A + C**（B 会误伤“别停”这类句子） | 建议（review 同意） |
| C1-2 | 分身/工单能否续用？什么时候做？ | 续用方式：`continueId`（不加新工具）/ 常驻分身 + `message_subagent`；时间点：Phase 1 / Phase 2 末尾看数据 | **`continueId`，放 Phase 1**：工单带 `continueId` 续用；分身 `spawn_subagent(continueId)`，已结束就开新一轮，还在跑就插话。改写 D131.3“分身一次性”，已记为 **D133**（本 PR 写入 DECISIONS；review 原建议放到 Phase 2 末尾） | **你已确认** |
| C1-3 | 是否增加 `ask_bot`（问答式，复用问答会话）？ | 加 / 不加（继续用 `assign_task`） | 先不加，Phase 2 后看使用数据 | 建议（review 同意） |
| C1-4 | `work_items` 怎么上线？在途工作怎么办？ | 双写一个版本再切 / 停机一次性迁移 | **停机一次性迁移，不双写**（不破例“不留兼容层”）。三道保险：① 升级前自动备份 `bot.db` 和 `runtime.db`（P-h）；② 升级接口先查在途工作（running/waiting/sleeping），有就拒绝并列出（P-h）；③ 发版前用生产数据副本在测试环境演练迁移，逐表核对数量和状态（C1-f 的演练工具）。回滚 = 恢复备份 + 装回旧版本。理由：单用户、数据量小、升级时机由运维者自己掌握，双写的收益抵不过兼容代码的成本（与 review 建议的“先双写”不同） | **你已确认** |
| C2-1 | DM 自动蒸馏默认开还是关？ | 开 / 关 | 开，只写 journal，profile 只允许 replace 或用户明确纠正时 add | 建议（review 同意） |
| C2-2 | 是否引入 journal？保留多久进检索？ | 引入 + 90 天 / 不引入 | 引入，90 天 | 建议（review 同意） |
| C3-1 | 定时任务结果默认投递方式 | `card`（直投，不叫醒）/ `wake`（现状） | 新建默认 `card`，**现有计划保持 `wake`** | 建议（review 同意） |
| C3-2 | 调度引擎切换是否允许一个过渡开关（违反“不留兼容层”一次）？ | 允许，下一版本删 / 不允许，回滚靠备份 | 允许一次 | 建议（review 同意） |
| C4-1 | 共享技能写到哪里？是否允许 Bot 保存技能？ | `~/.agents/skills` / `<PI_BOT_DATA>/skills`；`skill_save` 开 / 关 | 读两处、写 `<PI_BOT_DATA>/skills`；开 `skill_save`（私有），`promote` 需审批 | 建议（review 同意） |
| C5-1 | 远程机器是否升级为“会话执行环境”并删掉 4 个 `remote_*` 工具？ | 是 / 维持现状 | 是（Phase 3，opt-in） | 建议（review 同意，到 Phase 3 再定） |
| C5-2 | 主机密钥是否继续自动信任（TOFU）？ | 自动 / 必须人工核对指纹 | 人工核对；**已经在 known_hosts 里的主机不打扰**，只对新主机要求确认 | 建议（review 同意） |
| C5-3 | 是否给 Bot 加资源上限（ulimit）？默认超时多少？ | 默认 600s；ulimit 开/关 | 600s；ulimit 默认关 | 建议（review 同意） |
| C6-1 | 部署事实：生产位置、代码目录、数据目录、临时文件位置、升级方式 | — | **全部已确认**，具体值写进不入库的 `AGENTS.local.md`。通用规则：Agent 不得升级或重启生产，升级由运维者本人在网页上操作 | **已确认** |
| C6-2 | DECISIONS 是否重编号？ | 重编号 / 不重编号 + 索引别名 | **不重编号** | 建议（review 同意） |
| C6-3 | TypeScript 版本是否对齐（根 TS7 / web TS5）？ | 对齐 / 维持 | 维持，两边都检查：本地 `check:web` 脚本，CI 跑同一脚本（P-a） | 建议（review 同意） |
| C6-4 | 是否采用“通用规则 / 部署信息分离”：AGENTS.md 与 docs/ 只写通用规则，部署信息放不入库的 `AGENTS.local.md`（入库模板 `AGENTS.local.example.md`） | 采用 / 不采用 | **采用**（项目以后可能给其他人用） | 建议（review 同意） |
| C8-1…C8-8 | **提示词**：放 `prompts/*.md`、工具描述用中文、AGENTS.md 注入方式、当前时间放用户消息头、行为评测手动跑、CHANGELOG + 哈希、不借用工作目录、固定开销预算 | 见 [08 §7](08-prompts.md) | 最影响后续的 2 项：**C8-3**（AGENTS.md 目录 + 红线全文 + 按需 read）、**C8-7**（没挂工作目录的 Bot 不借用别人的） | 待你拍板 |
| C9-1…C9-3 | **缺口**：读外部内容后是否收紧 shell 审批、是否做每日预算、默认监听地址 | 见 [09 §4](09-gaps.md) | **C9-3 你已确认：维持监听所有网卡**，只加写请求闸门（D132，PR #92 已合并）；C9-1、C9-2 先做轻量版 | C9-3 你已确认；C9-1、C9-2 待你拍板 |
| C7-1…C7-14 | **前端**：停止分档、检查器改抽屉、开发者视图、路由与状态管理选型、长列表、代码高亮、用户可见术语、通知、决定卡回答方式、定时任务入口、移动端、文案管理、旧卡片兼容 | 见 [07-web.md §6](07-web.md) | 最影响后续的 3 项：**C7-1**（输入框按钮只停这一轮，全部停止放在菜单里）、**C7-3**（开发者视图总开关）、**C7-8**（采用术语表） | 待你拍板（review 未涉及） |

## 7. 未验证事项（实现前必须补测）

| 项 | 为什么重要 | 测法 |
|---|---|---|
| 所有性能收益（技能扫盘、listTasks、启动订阅、提示词缓存命中率） | 本次无生产数据，开发数据目录为空 | 各分册 §6 的基准脚本；缓存命中率读 provider usage 的 cache 读写 token |
| 全部停止的显式遍历是否覆盖 A→B→C 三层、中止期间新建的工作 | C1-c 的正确性（pi-durable 整树 abort 已从源码确认会跨后台边界，但方案不用它，见 01 §3.6） | 3 层派活链测试：A 全部停止后 B、C 的任务都终态、看板 `cancelled`；A 的定时运行不受影响 |
| `continueId` 的新一轮进入“owner 已终态”的分身会话后，父会话的 abort 能否到达（review 读源码的结论是只有“链已加载时”才穿过终态节点，未证实） | C1-e / D133：**落地前必须先有这条测试**；不管结果如何，全部停止都按 `subagent_runs` 显式取消，不依赖整树 abort | 集成测试：分身完成 → 续用开新一轮 → 父会话 abort / 全部停止 → 新一轮终态、`subagent_runs` 为 `cancelled` |
| GitHub Actions 额度是否还会耗尽 | P-a 走 CI 还是只靠本地脚本 | 看不到账单（token 没有 `user` scope）；历史上有一次 jobs = 0 失败，之后的 run 正常 |
| `setsid`/守护化进程能否逃逸 | 默认超时是否“真停” | `bash -c 'setsid sleep 600 &'` 后 abort，`pgrep sleep` |
| 工单/分身会话未被 `subscribe` 时是否进入 L2 索引 | 记忆检索覆盖面 | 不开 UI 派一个工单，完成后 `memory_search` 其中独特字符串 |
| Harness 是否暴露进程级提交观察（`observeCommits`） | M-f 方案选型 | 读 `dist/harness/*.d.ts` + 写最小样例 |
| 旧代码遇到新版本 pi-durable 任务时的行为 | 回滚策略 | 测试数据目录：v2 任务在途时用旧代码启动 |
| 100 个 sleeping `app.routine` 任务的启动耗时 | S-d 可行性 | 基准测试 |
| `RemoteExecutionEnv` 单连接并发 exec 表现 | R-d 可行性 | 对 mock/测试机并发 10 个 exec |
| 生产数据规模（线程数、工单数、chunks 行数） | 迁移窗口与保留策略参数 | 由运维者在**生产实例**所在机器上执行只读 `sqlite3 … "SELECT COUNT(*) …"`（机器见 `AGENTS.local.md`；智能体不连生产） |
| 前端细节（工作卡、停止按钮交互） | 本次只读了后端 | Phase 1 前出交互稿 |
| 提示词的真实 token 数和缓存命中基线 | 08 的数字是 o200k 近似，生产的技能数、AGENTS.md 长度未知 | provider usage 的 input / cacheRead；运维者在生产实例只读统计 |
| 服务是否崩溃后自动重启 | G-6 | 你已确认生产在局域网（含 Tailscale）直连；自动重启仓库里无法核实（没有服务单元文件），由运维者确认并写进 `AGENTS.local.md` |

## 8. 分册索引

- [01 · Bot / 会话 / 协作 / 分身](01-bot-session-collab.md)
- [C1-g / C1-h / C1-i 实施方案](c1g-h-i-plan.md)（D162）
- [02 · 记忆系统](02-memory.md)
- [03 · 定时任务系统](03-scheduler.md)
- [04 · Skill 系统](04-skills.md)
- [05 · 远程机器系统（pi-env）](05-remote-env.md)
- [06 · 文档与 AGENTS.md 治理](06-docs-governance.md)
- [07 · 前端 Web（入口）](07-web.md)：[UI/UX](07-web-ux.md) · [交互稿（Phase 1）](07-web-interaction-draft.md) · [文案](07-web-copy.md) · [性能](07-web-perf.md)
- [08 · 提示词维护与重构](08-prompts.md)
- [09 · 方案外的缺口](09-gaps.md)
- [Review 回应 r1](review-response-r1.md)：PR #91 第一轮 review 的逐条核实与结论
- [Review 回应 r2](review-response-r2.md)：第 2 轮 review（07 / 08 / 09 与 r1 确认）的逐条处理
