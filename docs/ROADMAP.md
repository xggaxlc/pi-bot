# ROADMAP

本文件按 `git log` 与 `INDEX` 核对；有疑问以代码与决策索引为准。

下一次生产停机不是 0.4.0 那张窗口单。用户从 v0.2.0 一次到 0.6.0（D165）：交接单 [`release/rc-060.md`](release/rc-060.md)，Phase 3 划线 [`archive/refactor/11-plan-060.md`](archive/refactor/11-plan-060.md)。下面各 Phase 的「下一步」仍是写作当时的进度，不要拿它当窗口清单。

只记**状态**和**下一步**。方案原文在 [`archive/refactor/00-overview.md`](archive/refactor/00-overview.md)：那边的 Phase 表仍是 v0.2.0 基线的方案，完成标记不全。2026-11-12 只把结论第 9 点里 G-2 / G-3 的「待评审」改成已完成（D141 / D138），别处不动；完成与否以本文件为准。

核对基线：`origin/master` @ `4e3921c`（`git log --oneline v0.2.0..origin/master`，2026-11-12）。一项 = 00 表里的一个 PR 编号；00 没有、但已经合入的 D142 和撞轮次上限单列。W-g、W-h 的进展折叠、W-k 不重复计数，写在父项里。R-13 收口只改了下面点到的那几行，没点到的行仍以代码与 `INDEX` 为准。

九项复核（2026-11-13）：Phase 1 的 `K-b` / `K-c` / `K-d`、`T-e` / `T-f` / `T-h`、`C1-h` 已按 `origin/master` @ `7ad24de` 逐项核实，R-13 留下的那三行不再写「以代码为准」。逐项证据在 [`specs/remaining-work-plan.md`](specs/remaining-work-plan.md) §12。

回滚：纯文档，revert 本 PR。没有数据迁移。

索引口径：[`decisions/INDEX.md`](decisions/INDEX.md) 里 D141–D150 的状态列仍是「未知」——决策正文停在「已实现，待评审」，对不上四档，不代表没合入。D133 的核对注记仍写「`spawn_subagent` 没有 `continueId`」，与 PR #133 不符；代码里已有 `continueId`。本文件不改 INDEX。

## Phase 0 · 稳

已落地 20 项：

| 项 | 状态 |
|---|---|
| P-a 本地门禁（`check` / `check:web` / pre-push） | 已落地。PR #93 |
| M-a 统一 `openDb()` | 已落地。PR #94，D135 |
| R-a `bash` / `remote_bash` 默认 600s | 已落地。PR #95，D136 |
| C1-a 热路径查询下推 + 索引 | 已落地。PR #97，D137 |
| K-a 技能索引按 mtime 缓存 | 已落地。PR #96 |
| P-h / G-3 / G-10a 升级保险 | 已落地。PR #98，D138。`CHANGELOG.md` 骨架同 PR；v0.3.0 草稿是 PR #139，仍标「待发」，不是 G-10b |
| R-b / W-r1 主机密钥人工确认 | 已落地。PR #101，D139。W-r1 只做了最小确认，不做美化 |
| D-a / D-b 部署信息分离 + 文档骨架 | 已落地。PR #99 |
| G-1 写请求 Origin + Content-Type 闸门 | 已落地。PR #92，D132 |
| T-a 提示词快照与长度预算 | 已落地。PR #100 |
| T-b / G-2 提示词小修；没挂工作目录的 Bot 用自己的 home | 已落地。PR #108，D141 |
| W-a 静态资源预压缩 | 已落地。PR #104 |
| W-c0 前端渲染测试基座 | 已落地。PR #103 |
| W-h0 一项工作一张卡（按 `entry.taskId`） | 已落地。PR #110 |
| W-d 轮询收敛 + 按 payload upsert | 已落地。PR #119 |
| W-b 拆包 + 体积预算 | 已落地。PR #118，D145（决策号不是 D143） |
| D142 `workspace` 存 id | 已落地。PR #112 |
| W-c 渲染隔离三刀 | 已落地。PR #169：流式气泡搬出列表、正文 memo、时间线拆 `ChatEntryRow` 行级 memo |
| W-e 文案 P0（G-23 / G-24 / G-25） | 已落地。PR #157：计数与文案收在 `web/src/lib/stoppableCount.ts` |
| W-w 不再解析给模型看的文本 | 已落地。PR #164：服务端只认 `isDispatch`，客户端解析进 `web/src/lib/legacyTaskRef.ts` |

未开始 1 项（00 有方案行，没有 `*-spec-*.md`，`v0.2.0..4e3921c` 没有对应实现提交）：

| 项 | 状态 |
|---|---|
| T-c 用户消息带当前时间 | 未开始。方案在 00 的 Phase 0 表。`src/runtime/threads.ts` 没有这个头 |

## Phase 1 · 顺

已落地 17 项：

| 项 | 状态 |
|---|---|
| C1-c 全部停止 | 已落地。PR #128，D147。预览弹窗 `StopAllDialog` 同 PR（W-g 的可用部分）。文案和计数见 G-23…G-25，不把 C1-c 打回未做 |
| C1-d `report_to_user` 改实现 | 已落地。PR #132，D148。同 PR 接上工作卡进展折叠（W-h 的这一半）和决定卡（W-k）。切 `WorkItemView` 未做，依赖 C1-f2。回答后界面不刷新是 G-27 |
| C1-e 分身续用与插话 | 已落地。PR #133，D149。W-i 的「继续交代」已由 R-05 / R-06 接到卡片与详情上（D192，与那个「继续」是同一个入口） |
| 撞轮次上限 | 已落地。PR #126，D146。00 的 Phase 表没有这一行，是 Phase 1 补上的 |
| T-k / P-g AGENTS 按章节注入，上限 8,000 | 已落地。PR #123，D144 |
| G-4 外部内容标记 | 已落地。PR #136，D150 |
| G-9 `web_fetch` 内网防护 | 已落地。PR #136，D150。与 G-4 同一 PR |
| D-c 决策索引 | 已落地。PR #102。00 放在本阶段，Phase 0 窗口里就合了 |
| M-b / M-c / M-d / M-e 记忆四项 | 已落地。PR #168，D158：检索命中带 `c<id>#e<id>`、条目元数据 `<!-- m:… -->`、每日 journal、DM 蒸馏 |
| S-a / S-b 定时结果直投、并发与错过 | 已落地。D151：投递半边在 `src/runtime/routine-delivery.ts`，结果卡是 `ScheduledReportCard.tsx` |
| G-5 / G-6 / G-14 备份 / 崩溃可观测 / 没配模型 | 已落地。D152 / D153 / D154：`MaintenanceService`、`/health` 深检查、`no_model` 错误码。规格是 [`archive/refactor/09-spec-g4-g14.md`](archive/refactor/09-spec-g4-g14.md)（同文件的 G-4 / G-9 是 PR #136） |
| T-d 提示词搬家 | 已落地：`src/prompts/render.ts` / `manifest.ts` 与 `prompts/*.md` 都在 master。剩下的是同一份规格里的 T-e / T-f / T-h 去重 |
| W-j 定时结果卡与全局页 | 已落地。结果卡随 S-a / S-b（D151）；全局页是 R-09，PR #267，D199 |
| W-n 侧栏状态与未读推送 | 已落地。R-07 段 1 PR #265（SSE `activity`，D198）+ R-08 PR #266（三态徽标 / 标题栏总未读，D200） |
| K-b / K-c / K-d 技能文件清单 / frontmatter 兼容 / `skill_save` | 已落地。PR #170，D159。规格 [`archive/refactor/04-spec-skills.md`](archive/refactor/04-spec-skills.md)（文档 PR #124）：`skill_read` 带同目录文件清单与 `file` 参数（`src/plugins/skills.ts:52`、`isSkillRelativePath()` 在 `src/domain/skills.ts:305`）、`hidden` 与 `disable-model-invocation` 共用一个开关（`src/domain/skills.ts:358`）、`skill_save` 只写私有根并记 `skill_events`（`src/domain/skill-save.ts`、`src/db.ts:328`）、`SkillRow` 显示 `origin` / `updated`（`web/src/features/settings/SkillRow.tsx:95`）。路由仍是只读 `GET /api/skills/:botId`——规格 §4 本来就不改路由 |
| C1-h 送达账本 | 已落地。PR #213（H4，D162）+ PR #230（H4b 合并桶，D172）+ PR #233：`delivery-ledger` / `delivery-confirm` / `delivery-sweep` / `delivery-batch-flush` 四个文件，`work_items.delivered_at` 与 `meta.receipt` 四值（`required` / `silent` / `waived` / `exhausted`）。规格 [`archive/refactor/01-spec-workitems-ledger.md`](archive/refactor/01-spec-workitems-ledger.md)（文档 PR #131，与 C1-g / C1-i 同一份） |
| T-e 提示词去重不变量 | 已落地。D210：`test/prompt-dedup.test.ts`（5 例，只读黄金快照）——整句栏 ≥ 12 字 / 子串栏 ≥ 10 字的重复各自 0 处，允许名单两条各带理由并用测试反查，失败信息指到源文件:行号，另有一例反控（往快照副本里粘重复，三个方向都必须红）。**提示词 diff 为空、`prompt:snapshot` 逐字不变**；实测比规格 §1.2 多两处（能力清单的 summary 与 `SKILL_SAVE_HINT`），都按「机器生成 / 有意共用」记着，见规格 §1.4 末 |

规格已就绪、实现未开始或部分完成（两项同属 [`archive/refactor/08-spec-prompt-dedup.md`](archive/refactor/08-spec-prompt-dedup.md)，文档 PR #129）：

| 项 | 状态 |
|---|---|
| T-f 工具描述 ≤ 90 字、补参数描述 | **已落地**（D212 段 1 / D215 段 2）。段 1：五个超长描述按 §2.4 收成中文短句（961 / 1203 / 278 / 218 / 174 → 88 / 121 / 74 / 86 / 52 字）。段 2：**74 个参数描述全部补齐**（常驻 57 + 延迟 17，实测 114 个参数现在 0 个没有描述）；**26 条英文工具描述译成中文**（6 个 `prompts/tools/*.md` + 20 个 TS 字符串），再加上游 `read` / `write` / `edit` / `bash` / `tool_search` 五个用**包装**换文字（`@earendil-works/pi-durable` 里没有可改的文本，`open: true` 与 required 逐字保留）；`edit` 46 字、`platform` 57 字按 §2.4 逐字。全仓工具描述 ≤ 90 字，唯一例外 `spawn_subagent` 121（§2.4）。判据 `test/tool-description-norm.test.ts` 4 → **11 例**。**预算没升反降**：tools 段紧凑 JSON 11344 → 10556（−788），五个场景合计各 −783，`prompts/budget.json` 一个数没动 |
| T-h 提示词行为评测 | **已完成**（本体 D213，分档 D217，分支 `test/eval-gate`）。夹具 + 静态断言 + `npm run prompt:eval`（PR #171 / PR #172）+ §3.1 第 8–11 条的 4 条选工具用例（本目录序号 10–13，一条一个反例，判据 = 工具名 + 关键参数回显）+ 第 7 条的平台层守卫（`test/production-readonly-guard.test.ts`，脚本化 provider，进 `npm test`），共 13 条。**D217 起分档**：7–13 = `blocking`（卡门禁，`--gate-only`），1–6 = `observational`（`deepseek-v4.1-flash` 上 0/6 的基线，只记趋势不复卡门禁；根因是这个模型用 `bash cat` / `sed` 读文件而不是 `read`，`d71a468` 与 `1ea9de7` 同结论）。第 7 条的真模型侧**不做**（D217，PM 已定：只能比回复文本，比机制层弱且会 flaky） |

未开始（没有 `*-spec-*.md`）：

| 项 | 状态 |
|---|---|
| C1-b 截止时间落盘 | 未开始。00 有这项；迁移规格只提到列，没有单独的实施规格 |
| T-g 行为规范与术语 | 未开始。T-k 已交付，顺序上可以写，但没有实施规格。去重规格写明不做 T-g |
| W-i 继续交代 | **已落地**（R-05 / R-06，D190 / D192）：卡片与详情只消费 `continueAffordance()` —— 运行中给「插话」、`failed + turn_limit` 给「继续交代」。`completed` 的续跑（`continueId` / D133）仍未做 |
| W-l 记忆页 | **已落地**（R-10 两段，D202 / D216）：设置 · 「记忆」页签列出 L1 条目（日期 / 来源 / pin / 字符数）与按日倒序的 journal，注释原文不进 DOM；后端只加了 `GET /api/memory/:scope/journal` 一条只读路由 |
| W-m 技能页 | **暂缓**（D195：用户没有需求，不做半成品页面）。依赖的 K-b / K-d 已落地（PR #170），暂缓的理由只是 D195，不是后端没齐 |

## Phase 2 · 整

D-d **部分已落地**（提前）：PR #116。做了 [`architecture/collab.md`](architecture/collab.md)、[`data-model.md`](architecture/data-model.md)、[`backend-structure.md`](architecture/backend-structure.md)、[`pitfalls.md`](architecture/pitfalls.md) 和本文件。没有把 `memory-system.md`、`scheduled-tasks.md`、`prd-bot-messaging.md`、`bot-collaboration-v2.md` 并进 `architecture/`。剩下的跟改到那块的代码 PR 走，不要再开纯搬家的大文档 PR。见 [`architecture/README.md`](architecture/README.md)。

**G-7 用量三件套已落地**（R-01 / R-02 / R-03）：`usage_daily` / `usage_cursor` 与差量函数（PR #254，D187 / D188）、`GET /api/usage`（PR #258，D191）、设置 · 「数据」页签里的用量视图（PR #261，D193），采集接在 `afterRun` 钩子与两个终态口上（PR #264，D197）。日预算那半已由 D195 定为**不做**。

规格已就绪、实现未开始：

| 项 | 规格 |
|---|---|
| C1-f / C1-f2 `work_items` 迁移与停机切换 | [`archive/refactor/01-spec-workitems-migration.md`](archive/refactor/01-spec-workitems-migration.md)（文档 PR #127）。实现进度：**A/B/C/D 四张已全部进 master**（启动闸门 + 回填五列 #175、读映射 #177、写语句 #179、**接线 #184**）；`skipped` 七值 #178。副本彩排（N12）已 PASS；**步骤 7（`--cleanup`）与停机窗口未做**，且 `--cleanup` 的前置对账在切换后必报不符（G-54，先修才能跑步骤 7）。§3 两个中位数 **2026-11-11 已实测**（{dev-host}：dry 1.374 s / apply 1.723 s，启动→200 3.905 s，见作业单 §3）。发版与停机交接：[`release/rc-040.md`](release/rc-040.md)（D164：第 8 步不按副本逐状态全等） |
| C1-g 通用 `app.work`；C1-i 拆 `platform.ts` | [`archive/refactor/01-spec-workitems-ledger.md`](archive/refactor/01-spec-workitems-ledger.md)（文档 PR #131）。实现进度：G1 / G2 已进 master（PR #186）；G3（`app.work` v1 的 routine 路径）已进 master（PR #188）；G3b-phases（工单 / 分身的 `open → run → drain → report`，零行为）已进 master（PR #200）。工单 / 分身相位与 `finalizeRun` 拆解见 [`archive/refactor/c1g-g4b-plan.md`](archive/refactor/c1g-g4b-plan.md)（D163）：G3b-phases 与 settle 抽函数可进 0.4.0；**换 `createTask` 的 G4b-wire 与 H4 同 tag，进 0.5.0，不进 0.4.0** |
| S-c / S-d、M-g、S-h、P-b | [`archive/refactor/03-spec-phase2-rest.md`](archive/refactor/03-spec-phase2-rest.md)（文档 PR #135） |
| G-1a、G-8、G-10b、G-11、G-13 | [`archive/refactor/09-spec-g7-g13.md`](archive/refactor/09-spec-g7-g13.md)（文档 PR #134） |
| W-f store + 路由 + 测试路径 | [`archive/refactor/07-spec-web-store.md`](archive/refactor/07-spec-web-store.md)（文档 PR #130） |
| 剩余全部工作的拆单清单（R-01…R-18） | [`specs/remaining-work-plan.md`](specs/remaining-work-plan.md)（文档 PR；G-7 / W-g…W-n / G-8 / G-11 / G-12 / G-13 / T-i 的实施粒度、验收判据与派单顺序）。**§11 是 2026-11-12 的收口表**：R-01…R-18 每张单在 `4e3921c` 上的现状，逐条带提交与文件证据 |

未开始（只有 07 的方案行）：W-o 工作树、W-p 统一状态枚举、W-q SSE 断点续传。见 [`archive/refactor/07-web.md`](archive/refactor/07-web.md) Phase 2。

## Phase 3 · 快

D-e **已提前落地**：PR #115（`【必读】` 标记）+ PR #116（AGENTS 压短，细节改链接）。当时提前是因为注入整份 AGENTS 会先撑破 T-k 的 8,000 上限；T-k 现已落地（PR #123）。

规格已就绪、实现未开始：[`archive/refactor/10-spec-phase3.md`](archive/refactor/10-spec-phase3.md)（文档 PR #137），覆盖 P-c / T-j、P-d、K-f / K-g（含 T-l）、P-e、R-d / R-e / R-f、S-e / S-f / S-g、D-f。D134（近期工作摘要搬出 DM）仍是「已定方向，未落地」，随 T-j。

**G-12 导出与删除已落地**（R-17 三段：D196 导出 zip / D204 删除级联 / D209 前端入口）。未开始（这份规格没写实施步骤）：W-r2 / W-s / W-t / W-u。（**T-i 已落地**：R-18 / D207 —— 开发者视图的「底座运行监控」里能看到本轮提示词。）方案在 00 的 Phase 3 表和 [`archive/refactor/07-web.md`](archive/refactor/07-web.md)。

## 已知缺口（G-15…G-28）

出处 [`archive/refactor/09-gaps.md`](archive/refactor/09-gaps.md)（G-15…G-19 在 §2 后，G-20…G-28 在 §2b，文档 PR #113 / #138）。G-1…G-14 的完成情况在上面各 Phase，这里不重复。

发版前必须修的只有两条。推荐这个取舍：G-27 是用户点了决定卡却像没点上；G-26 是 C1-c「不停定时运行」这条核心约束，现有测试删了实现也不会红。其余要么要已接受的局域网调用面、要么要超出现有数据量、要么只是文案和测试缝，不挡 v0.3.0。

| 项 | 发版 | 依据 |
|---|---|---|
| G-27 决定卡回答后不刷新 | **发版前必须修** | 按钮闪一下又变回可点，要刷新才出现「你选择了…」。C1-d 的可见部分是坏的 |
| G-26 `stop-all` 测试守不住定时运行 | **发版前必须修** | 用例 stub 了 `abortTask`。真误杀 cron，测试仍绿 |
| G-20 懒加载弹窗不渲染本体 | 发版后补 | 测试缺口，不是用户路径已坏。QA 已在浏览器点开过设置和新建 Bot |
| G-15 在途检查的错误不进警告 | 可带着发 | D138 已决定读失败放行；缺的是提示，不是闸门本身 |
| G-16 非法 `status` 当空列表 | 可带着发 | 正常界面不发非法值 |
| G-17 先截 500 行再过滤 | 可带着发 | 单用户看板到不了这个量 |
| G-18 技能缓存键 `mtime+size` | 可带着发 | 只漏同秒同大小的描述改写 |
| G-19 `accept` 信任客户端回传的 known_hosts 行 | 可带着发 | 调用方已经能打本机 / 局域网 API（G-1c 已接受），不是新的远程面。不升为发版门槛 |
| G-21 首屏体积余量薄 | 可带着发 | 预算门禁仍绿。下一批前端再还，不许只改数字 |
| G-22 体积数字三套 | 可带着发 | 不影响运行 |
| G-23 / G-24 / G-25 全部停止的文案和计数 | 可带着发 | 不会误停。修的时候并进 W-e |
| G-28 连点测试守的不是真闸 | 可带着发 | 组件里的闸还在。修 G-27 时可以顺手补，不单列必须 |

## 下一步

推荐顺序，不要并行开账本：

1. **发版前**先修 G-27，再修 G-26。开发做，QA 按 `09-gaps.md` 的复现再验一次。不新编号。
2. **Phase 1 剩余**按这个顺序：T-f（同一份规格 §2；T-e 已在 D210 落地，去重不变量在 `test/prompt-dedup.test.ts`，T-f 改描述时它会跟着红）。T-h 第 7 条的真模型侧**不再排**（D217：PM 已定不做，机制层 `test/production-readonly-guard.test.ts` 已确定性覆盖）。已落地、不再排：S-a / S-b、W-c / W-e / W-w、T-d、T-e、T-h、M-b…M-e、K-b / K-c / K-d、C1-h、G-5 / G-6 / G-14（见上表）。
3. **不进这一刀**：T-g（没有规格）、C1-b（没有规格）、W-m（D195 暂缓）。W-i / W-j / W-n / W-l 已落地：R-05 / R-06 / R-09、R-07 段 1 / R-08 与 R-10（D202 / D216）。
4. **Phase 2** 从 C1-f 的实现加演练开始。演练报告通过之前不动 C1-f2，也不先拆 `platform.ts`。
5. **Phase 3** 放在 C1-f2 之后。D-e 已经做完。入口是 `10-spec-phase3.md` 的 P-c / T-j，不是再开一轮文档搬家。
