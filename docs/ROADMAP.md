# ROADMAP

本文件按 `git log` 与 `INDEX` 核对；有疑问以代码与决策索引为准。

下一次生产停机不是 0.4.0 那张窗口单。用户从 v0.2.0 一次到 0.6.0（D165）：交接单 [`release/rc-060.md`](release/rc-060.md)，Phase 3 划线 [`archive/refactor/11-plan-060.md`](archive/refactor/11-plan-060.md)。下面各 Phase 的「下一步」仍是写作当时的进度，不要拿它当窗口清单。

只记**状态**和**下一步**。方案原文在 [`archive/refactor/00-overview.md`](archive/refactor/00-overview.md)：那边的 Phase 表仍是 v0.2.0 基线的方案，完成标记不全（例如结论第 9 点还写 G-2 / G-3「待评审」）。本轮不改那张表，完成与否以本文件为准。

核对基线：`origin/master` @ `4f03c7c`（`git log --oneline v0.2.0..origin/master`，2026-11）。一项 = 00 表里的一个 PR 编号；00 没有、但已经合入的 D142 和撞轮次上限单列。W-g、W-h 的进展折叠、W-k 不重复计数，写在父项里。

回滚：纯文档，revert 本 PR。没有数据迁移。

索引口径：[`decisions/INDEX.md`](decisions/INDEX.md) 里 D141–D150 的状态列仍是「未知」——决策正文停在「已实现，待评审」，对不上四档，不代表没合入。D133 的核对注记仍写「`spawn_subagent` 没有 `continueId`」，与 PR #133 不符；代码里已有 `continueId`。本文件不改 INDEX。

## Phase 0 · 稳

已落地 17 项：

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

未开始 4 项（00 / 07 有方案行，没有 `*-spec-*.md`，`v0.2.0..4f03c7c` 没有对应实现提交）：

| 项 | 状态 |
|---|---|
| W-c 渲染隔离三刀 | 未开始。方案 [`archive/refactor/07-web.md`](archive/refactor/07-web.md) Phase 0 |
| W-e 文案 P0 | 未开始。同上。G-23 / G-24 / G-25 归这项，不单独立项 |
| W-w 不再解析给模型看的文本 | 未开始。同上 |
| T-c 用户消息带当前时间 | 未开始。方案在 00 的 Phase 0 表。`src/runtime/threads.ts` 没有这个头 |

## Phase 1 · 顺

已落地 8 项：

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

规格已就绪、实现未开始：

| 项 | 规格 |
|---|---|
| S-a / S-b 定时结果直投、并发与错过 | [`archive/refactor/03-spec-scheduler.md`](archive/refactor/03-spec-scheduler.md)（文档 PR #120）。本篇 S-a = 直投，S-b = 并发；00 把字母对调了 |
| M-b / M-c / M-d / M-e | [`archive/refactor/02-spec-memory.md`](archive/refactor/02-spec-memory.md)（文档 PR #122） |
| K-b / K-c / K-d | [`archive/refactor/04-spec-skills.md`](archive/refactor/04-spec-skills.md)（文档 PR #124） |
| T-d 提示词搬家 | [`archive/refactor/08-spec-prompt-move.md`](archive/refactor/08-spec-prompt-move.md)（文档 PR #114）。master 上没有 `src/prompts/` |
| T-e / T-f / T-h | [`archive/refactor/08-spec-prompt-dedup.md`](archive/refactor/08-spec-prompt-dedup.md)（文档 PR #129） |
| C1-h 送达账本 | [`archive/refactor/01-spec-workitems-ledger.md`](archive/refactor/01-spec-workitems-ledger.md)（文档 PR #131，与 C1-g / C1-i 同一份）。排在 C1-f2 之后，不进当前这一刀 |
| G-5 / G-6 / G-14 | [`archive/refactor/09-spec-g4-g14.md`](archive/refactor/09-spec-g4-g14.md)（文档 PR #125）。同文件里的 G-4 / G-9 已落地，不要把整份规格当成没做 |

未开始（没有 `*-spec-*.md`）：

| 项 | 状态 |
|---|---|
| C1-b 截止时间落盘 | 未开始。00 有这项；迁移规格只提到列，没有单独的实施规格 |
| T-g 行为规范与术语 | 未开始。T-k 已交付，顺序上可以写，但没有实施规格。去重规格写明不做 T-g |
| W-i 继续交代 | **已落地**（R-05 / R-06，D190 / D192）：卡片与详情只消费 `continueAffordance()` —— 运行中给「插话」、`failed + turn_limit` 给「继续交代」。`completed` 的续跑（`continueId` / D133）仍未做 |
| W-j 定时结果卡与全局页 | 未开始。依赖 S-a / S-b |
| W-l 记忆页 | 未开始。依赖 M-c / M-d |
| W-m 技能页 | 未开始。依赖 K-b / K-d |
| W-n 侧栏状态 | 未开始 |

## Phase 2 · 整

D-d **部分已落地**（提前）：PR #116。做了 [`architecture/collab.md`](architecture/collab.md)、[`data-model.md`](architecture/data-model.md)、[`backend-structure.md`](architecture/backend-structure.md)、[`pitfalls.md`](architecture/pitfalls.md) 和本文件。没有把 `memory-system.md`、`scheduled-tasks.md`、`prd-bot-messaging.md`、`bot-collaboration-v2.md` 并进 `architecture/`。剩下的跟改到那块的代码 PR 走，不要再开纯搬家的大文档 PR。见 [`architecture/README.md`](architecture/README.md)。

规格已就绪、实现未开始：

| 项 | 规格 |
|---|---|
| C1-f / C1-f2 `work_items` 迁移与停机切换 | [`archive/refactor/01-spec-workitems-migration.md`](archive/refactor/01-spec-workitems-migration.md)（文档 PR #127）。实现进度：**A/B/C/D 四张已全部进 master**（启动闸门 + 回填五列 #175、读映射 #177、写语句 #179、**接线 #184**）；`skipped` 七值 #178。副本彩排（N12）已 PASS；**步骤 7（`--cleanup`）与停机窗口未做**，且 `--cleanup` 的前置对账在切换后必报不符（G-54，先修才能跑步骤 7）。§3 两个中位数 **2026-11-11 已实测**（jp-arm：dry 1.374 s / apply 1.723 s，启动→200 3.905 s，见作业单 §3）。发版与停机交接：[`release/rc-040.md`](release/rc-040.md)（D164：第 8 步不按副本逐状态全等） |
| C1-g 通用 `app.work`；C1-i 拆 `platform.ts` | [`archive/refactor/01-spec-workitems-ledger.md`](archive/refactor/01-spec-workitems-ledger.md)（文档 PR #131）。实现进度：G1 / G2 已进 master（PR #186）；G3（`app.work` v1 的 routine 路径）已进 master（PR #188）；G3b-phases（工单 / 分身的 `open → run → drain → report`，零行为）已进 master（PR #200）。工单 / 分身相位与 `finalizeRun` 拆解见 [`archive/refactor/c1g-g4b-plan.md`](archive/refactor/c1g-g4b-plan.md)（D163）：G3b-phases 与 settle 抽函数可进 0.4.0；**换 `createTask` 的 G4b-wire 与 H4 同 tag，进 0.5.0，不进 0.4.0** |
| S-c / S-d、M-g、S-h、P-b | [`archive/refactor/03-spec-phase2-rest.md`](archive/refactor/03-spec-phase2-rest.md)（文档 PR #135） |
| G-1a、G-7、G-8、G-10b、G-11、G-13 | [`archive/refactor/09-spec-g7-g13.md`](archive/refactor/09-spec-g7-g13.md)（文档 PR #134） |
| W-f store + 路由 + 测试路径 | [`archive/refactor/07-spec-web-store.md`](archive/refactor/07-spec-web-store.md)（文档 PR #130） |
| 剩余全部工作的拆单清单（R-01…R-18） | [`specs/remaining-work-plan.md`](specs/remaining-work-plan.md)（文档 PR；基线 3901608。G-7 / W-g…W-n / G-8 / G-11 / G-12 / G-13 / T-i 的实施粒度、验收判据与派单顺序） |

未开始（只有 07 的方案行）：W-o 工作树、W-p 统一状态枚举、W-q SSE 断点续传。见 [`archive/refactor/07-web.md`](archive/refactor/07-web.md) Phase 2。

## Phase 3 · 快

D-e **已提前落地**：PR #115（`【必读】` 标记）+ PR #116（AGENTS 压短，细节改链接）。当时提前是因为注入整份 AGENTS 会先撑破 T-k 的 8,000 上限；T-k 现已落地（PR #123）。

规格已就绪、实现未开始：[`archive/refactor/10-spec-phase3.md`](archive/refactor/10-spec-phase3.md)（文档 PR #137），覆盖 P-c / T-j、P-d、K-f / K-g（含 T-l）、P-e、R-d / R-e / R-f、S-e / S-f / S-g、D-f。D134（近期工作摘要搬出 DM）仍是「已定方向，未落地」，随 T-j。

未开始（这份规格没写实施步骤）：T-i 开发者视图里的本轮提示词、G-12 导出与删除、W-r2 / W-s / W-t / W-u。方案在 00 的 Phase 3 表和 [`archive/refactor/07-web.md`](archive/refactor/07-web.md)。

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
2. **Phase 1 剩余**按这个顺序：S-a / S-b → W-c、W-e、W-w（Phase 0 剩的前端，不挡后端）→ T-d → T-f（T-e、T-h 跟 T-f 同一份规格，一起做）→ M-b…M-e、K-b…K-d → G-5 / G-6 / G-14。
3. **不进这一刀**：T-g（没有规格）、C1-b（没有规格）、C1-h（等 C1-f2）、W-i / W-j / W-l / W-m / W-n（后端还没齐，或没有规格）。W-i 的后端已经在，想做可以排在 S-a 之后，不挡发版。
4. **Phase 2** 从 C1-f 的实现加演练开始。演练报告通过之前不动 C1-f2，也不先拆 `platform.ts`。
5. **Phase 3** 放在 C1-f2 之后。D-e 已经做完。入口是 `10-spec-phase3.md` 的 P-c / T-j，不是再开一轮文档搬家。
