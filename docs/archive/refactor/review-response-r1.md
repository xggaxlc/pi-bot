# Review 回应 · 第 1 轮（r1）

> 对象：PR #91 上的评论「【Review】架构重构方案（文档 PR）」（2026-11-10 16:30，UTC+8）。只有这一条，没有行内评论。
> 做法：每条意见都对照代码基线 `b59d744` 和 `node_modules/@earendil-works/pi-durable` 1.5.0 源码（`dist/`、`README.md`）核实。判断顺序沿用总原则：体验（对标 Grok Bot，包括“同一工作流可续用同一个后台子 agent、可向运行中的子 agent 插话”）> 性能稳定 > 可维护。review 只作参考；D131 是既有决策，但不是不可推翻。
> 结论分四类：**采纳**、**部分采纳**、**不采纳**、**需用户拍板**。review 给出的部署具体值没有写进任何入库文件。

## 0. 统计

| 结论 | 条数 | 编号 |
|---|---|---|
| 采纳 | 13 | R1-2、R1-4、R1-5、R2-1a、R2-2、R2-3a、R2-3c、R3-1、R4-A、R4-B、R4-C、R5、R6 |
| 部分采纳 | 4 | R1-1、R1-3、R3-2、R3-3 |
| 不采纳 | 2 | R2-1c、R2-3b |
| 需用户拍板 | 2 | R2-1b（→ C1-2）、R2-3d（→ C1-4），**两条都已由用户拍板**，见 §4 |

## 1. 逐条

### 一、事实类

| # | review 意见 | 结论 | 理由 / 证据 | 改了哪里 |
|---|---|---|---|---|
| R1-1 | “每轮读 environments.yaml”不成立；只在 `instructionsFor` 里、DM 交出去时比较一次，不是每个请求 | **部分采纳** | “不是每次模型请求”说得对。但“DM 交出去”就是每次运行开始：`openDmThread` 每次都调 `ensureMaxTurns`（threads.ts:384-386），后者重算 `instructionsFor`（threads.ts:333），其中同步 `loadEnvironments()`（threads.ts:255）。用户发话、传话、派活回执、`report_to_user` 都走 `ensureDmThread`（platform.ts:886、1682、1707、1733）；按 id 打开的线程走 platform.ts:891；工单每次运行走 work.ts:272。技能索引和 AGENTS.md 是 prompt section，**每次模型请求**都重新渲染（pi-durable `dist/harness/generation.js:84` 在每次 prepare 里调 `renderSections`；skills.ts:77-88，identity.ts:21-31），频率比 environments.yaml 还高。AGENTS.md 只在工作目录里有这个文件时才注入，这点 review 说得对。另外发现：DM 的 instructions 里带 `recentWorkDigest`（threads.ts:237-239），工单状态一变 instructions 就变，`ensureMaxTurns` 随即 `configure`，提示词前缀缓存失效（已在 P-c 里，本次补写理由） | 00 §0-4；01 §2.2 新增 S8 |
| R1-2 | “定时器、运行超时、协作深度表都在进程内存”不能捆成一条；真正续不上的是工单 run 和定时运行 | **采纳** | 叫醒是 `setTimeout`（scheduler.ts:201），但 `next_run_at` 落 SQLite，重启有对账；分身超时用 checkpoint 里的 `startedAt`（subagent.ts:69、103、260-263）；深度 Map 空了会回退扫看板（work.ts:92-103），只是变慢，不丢。重启后从零计时的只有 `app.assignment.run`（assignment.ts:182，`waitBounded` 不带 `startedAt`）和定时运行（scheduler.ts:1119 `runtime.setTimer`）。01 S3/S7、03 S2 本来就写得准，问题出在 00 的总结把几件事捆在了一起 | 00 §0-3；01 S7 补一句 |
| R1-3 | “启动订阅全部历史线程”说过头了：未引用的 `kind: task` 线程先删掉 | **部分采纳** | 删除动作确实存在（threads.ts:523-556，启动时 platform.ts:489-499 调用），01 S5 写的“从不删除”不对，已改。但“被引用”的集合是全部看板行、全部分身行、最近 5000 次定时运行（platform.ts:471-484，`listTasks({ limit: 100_000 })` 不按状态过滤），实际删掉的只有 D131 以前的孤儿线程；之后订阅的是其余全部，含归档（platform.ts:1534-1540，threads.ts:438-444 不过滤 archived）。所以“启动订阅量随历史线性增长”依然成立，只是措辞改准 | 00 §0-4；01 S5、S6 |
| R1-4 | 文档体量是 623159 字节 / 5741 行，不是 650KB / 5854 行 | **采纳** | 在 `b59d744` 上复测：`docs/` 下全部文件合计 623,159 字节 / 5,741 行；`docs/DECISIONS.md` 362,464 字节 / 2,479 行（占 58%）。原数字口径不清（推断是把 AGENTS.md 算了进去），作废 | 00 §0-6；06 §0-1 |
| R1-5 | platform.ts:1021 不带 `background:true` 是 D131.4 的有意决定；真正的缺口是没有“全部停止”入口 | **采纳** | AGENTS.md:115（`b59d744`）：“DM 上的停止不杀掉工单会话和分身”；DECISIONS D131.4 同。方案本来就保留“停这一轮”、另加“全部停止”，但 00/01 的措辞把它写成了病根。改成：现状是有意设计，缺的是入口 | 00 §0-2；01 §0-2、E1 |

### 二、与 D131 的冲突

| # | review 意见 | 结论 | 理由 / 证据 | 改了哪里 |
|---|---|---|---|---|
| R2-1a | 不加持久分身和 `message_subagent`；续用做成 `continueId` 再开一张短任务（同一执行会话） | **采纳** | 从体验看两者等价：用户关心的是“同一个分身记得上一步”，`continueId` 在原分身会话里接着跑，上下文一样在。它反而更简单、更稳：没有一直挂着的 idle anchor 任务；任务定义升版时只影响正在跑的那一轮，不会把所有等待中的分身一起变成 `blocked`；身份由 `runId` 明确指定，不会重演 `message_worker` 当年的“多 worker 单指针”歧义（D114）。可行性：pi-durable 允许 owner 任务终态之后再往它的会话里提交新任务（README:801“once a subagent's owner task is terminal, a later task in its conversation is a top-level node”）。**补一条 review 没覆盖的体验要求**：分身还在跑的时候带 `continueId` 等于插话（steer / followUp 打进分身会话，与 `message_task` 对工单的做法一致），不新增工具名。插话后要等排空再回报，分身需要像工单一样有 `drain` 阶段（D131.5），否则回报可能落在插话之前【推断，C1-e 测试覆盖】 | 00 §0-2、Phase 1；01 §0-3、§3.1、§3.3-3.5、§4 C1-e、§5、§6；07 联动 |
| R2-1b | 续用放到 Phase 2 末尾，看 usage 数据再定 | **需用户拍板（C1-2）→ 用户选 Phase 1，改写 D131.3** | 不同意后置。用户把“同一工作流可续用、可向运行中的子 agent 插话”列为第一优先级的体验目标；`continueId` 方案不依赖 `work_items` 账本，Phase 1 就能做，风险也低（新增参数，不加工具，不改在途任务）。建议放在 Phase 1，排在 C1-c/C1-d 之后。它改的是 D131.3“分身是一次性自包含子任务”这一句，需要你确认后补一条新决策 | 00 §6 C1-2 |
| R2-1c | pi-durable 示例 22（background anchor + `abort({background:true})`）与“全部停止要能级联”互斥，anchor 会把子会话从 owner 子树里摘出去 | **不采纳** | 与源码不符。README:750：“A task created with `{ background: true }` is a boundary … `root.abort(context, { background: true })` aborts it too”。`abortConversation`（`dist/harness/scheduler.js:449-473`）在 `background=true` 时用 `#walkDown(..., { crossBackground: true })`（1433-1455）往下遍历，后台任务、它们拥有的会话、会话里的任务都会被标记中止。anchor 只是挡住普通 Esc，没有把子会话移出子树。这条不影响结论：R2-1a 已经不用 anchor 了 | 本文件；01 §1.3 补源码证据 |
| R2-2 | 保留 `report_to_user` 这个名字，只改实现：限流、禁止从子会话直写 DM、输出折叠进工作卡 | **采纳** | 行为收益相同，省掉一轮模型习惯、提示词和测试的变动。实现落点 platform.ts:1730-1739。原 `progress(kind, …)` 的分类改成 `report_to_user` 的可选参数 `kind`（不传就当普通进展），旧调用照常工作。07 早就按“不绑定工具名”设计，前端不受影响 | 00 §0-2、Phase 1；01 §0-4、§3.1、§3.5、§4 C1-d、§6；07 联动（内部名统一写成“进展 entry”） |
| R2-3a | `work_items` 迁移只备份了 `bot.db`，没备份 `runtime.db` | **采纳** | D131“上线须知”第 2 条本来就要求“连同 `runtime.db`”一起备份。两库之间没有事务（01 §1.4），只回滚一边一定对不上 | 01 §4 C1-f2 |
| R2-3b | 空闲检查接不上 Web UI 里的升级动作（升级是运维者在网页上点的，脚本拦不住） | **不采纳** | 前提不成立。网页上的“升级”调的是本服务自己的 `POST /api/system/upgrade`（server.ts:136-139 → `runUpgrade({ detach: true })`），检查可以直接放在这个接口里：有在途工作时返回清单，前端弹确认框，用户确认后才执行。不需要拦外部脚本。双写仍然要做（见 R2-3d），这里只是说明空闲检查本身可以做到。**第 2 轮更正**：只放在路由上不够，命令行 `pi-bot upgrade` 直接调 `runUpgrade()`（cli/index.ts:213-230）会绕过；检查改放进 `runUpgrade()` 本身（见 [review-response-r2.md](review-response-r2.md)） | 00 §5 升级影响汇总；01 §4 C1-f2 |
| R2-3c | “无 running”漏了 `sleeping` | **采纳** | D131.10 记录过：v1→v2 对账时，`sleeping` 的旧任务因为还没被 resume 标成 `blocked` 而漏掉。在途判定改成“harness 任务非终态”（pending / running / waiting / sleeping / completing 都算），不再按看板行的 running 判断 | 00 §5；01 §4 C1-f2 |
| R2-3d | 先做双写投影（旧表写，新表同时写，读还走旧表），跑一个版本再切；一次性迁移放在确认无差异之后 | **需用户拍板（C1-4）→ 用户选停机一次性迁移，不双写（与 review 建议不同）** | 技术上同意，风险最低。但双写一个版本违反了用户自己定的“不留兼容层”（AGENTS.md 红线「不留兼容层」），和 C3-2 一样是一次性例外，所以列出来请你确认。建议：同意例外，期限一个版本，C1-f2 切换时删掉旧写入路径 | 00 §3 原则 5、Phase 2、§6 C1-4；01 §3.3、§4 |

### 三、方案自身的坑

| # | review 意见 | 结论 | 理由 / 证据 | 改了哪里 |
|---|---|---|---|---|
| R3-1 | P-g 把 AGENTS.md 硬截 8000 字符，会切在 §6.4 半截，正好切掉“停 DM 不杀工单” | **采纳** | 实测：`b59d744` 的 AGENTS.md 共 14,743 字符，§6.4 从第 7,215 个字符开始，前 8,000 个字符的结尾正好停在“**DM 上的停止不杀掉工单会话和分身。**”这一句，下一句解释被切掉。截断改成按章节边界：只保留完整的小节，放不下的小节只列标题和“全文见 AGENTS.md”；红线章节（§3）必须完整保留 | 00 Phase 3 P-g（第 2 轮后提前到 Phase 1）；06 §3.3、§3.4 |
| R3-2 | GitHub Actions 额度已耗尽（run 约 50 秒失败、jobs = 0），P-a 现在做没意义，应改成本地 pre-push 脚本 | **部分采纳** | 用 `gh run list` / `gh api` 查过：run 42672120743（2026-11-10 02:13 UTC+8）确实约 51 秒失败、jobs = 0；但之后的 run 都正常，例如 42756984475（12:36 UTC+8）success，本分支 42780480682（16:09 UTC+8）success，42784499519（16:40 UTC+8）jobs = 1 运行中。所以“现在耗尽”这个事实已经过时，额度是不是还会再断无法确认。P-a 仍然有价值：根目录的 `npm run typecheck` 不覆盖 web（package.json:16；web 的类型检查只在 `web/package.json:8` 的 build 里）。做法：写一个本地脚本 `npm run check:web`，pre-push 调用；CI 也调用同一个脚本。Actions 不能用时，本地脚本照样兜底 | 00 Phase 0 P-a、§6 C6-3、§7；06 §4 D-e；07 W-a/W-b 的依赖说明 |
| R3-3 | `abort({background:true})` 整树级联未被证实；“全部停止”应显式遍历子树（D131.2 的 `cancelTask` 递归 + `seen`） | **部分采纳** | “未被证实”不对：源码证明 `Conversation.abort({background:true})` 会遍历整棵所有权树（见 R2-1c 的证据）。另一种中止 `abortTask` 的取消意图确实**不跨**后台边界（scheduler.js:1541-1563 `#cancellingOwner` 遇到 background owner 就停），这正是 D131.2 要显式级联的原因，两件事别混。结论仍然采纳“显式遍历”，理由换成这三条：① 定时运行也挂在 DM 上、也是 `background:true`（scheduler.ts:658-663），整树 abort 会连带停掉，而 C1-1 建议不停；② 看板行、分身行要写“已取消”和原因，得走 `cancelTask` / `cancelSubagent` 的收尾路径；③ 中止开始之后才新建的后台工作不会被标记（types.d.ts:94-101）。所以“全部停止”= 先停 DM 当前回合（现有做法），再按工作树逐项取消（跳过 routine_run），最后再扫一遍兜住新出现的项 | 00 §0-2、§3 原则 1、§7；01 §0-2、§1.3、§3.1、§3.6、§5-1；03 §3.2 |

### 四、决策分档

| # | review 意见 | 结论 | 理由 | 改了哪里 |
|---|---|---|---|---|
| R4-A | A 档：C1-1 B、C1-1b A+C、C1-2 用 continueId、C1-4 A + 双写、C5-2 人工核对且已在 known_hosts 的不打扰、C5-3 600s / ulimit 关、C6-2 不重编号、C6-4 采用 | **采纳**（C1-2 时间点和 C1-4 双写例外另见 R2-1b、R2-3d） | 与方案原建议一致或更准。C1-1 选 B 后不再需要 03 里的“routine 专用锚点会话”，因为全部停止是显式遍历、跳过 routine_run，省了一次 owner 迁移。C5-2 的“已在 known_hosts 的不打扰”在 05 R-b 里本来就写了（“已信任的 known_hosts 不变”），这次写进决策表 | 00 §6；03 §3.2 |
| R4-B | B 档确认：C2-1、C2-2、C3-1、C3-2、C4-1、C6-3 | **采纳** | 与方案建议一致。C6-3 的“两边都跑”从“CI 跑”改成“本地脚本 + CI 跑同一脚本”（见 R3-2） | 00 §6 |
| R4-C | C 档推后：C1-3（`ask_bot` 先不加）、C5-1（Phase 3 opt-in） | **采纳** | 与方案建议一致 | 00 §6 |

### 五、部署事实

| # | review 意见 | 结论 | 理由 | 改了哪里 |
|---|---|---|---|---|
| R5 | 给出生产代码目录、数据目录、临时文件位置和升级方式，并要求只写进不入库的 `AGENTS.local.md` | **采纳** | 与 C6-4 一致。具体值**没有**写进任何入库文件，只在 00 §6 的 C6-1 一行里标“已确认（值在 `AGENTS.local.md`）”。通用规则“Agent 不得升级或重启生产服务”本来就在方案里 | 00 §6 C6-1 |

### 六、各阶段批准结论

| # | review 意见 | 结论 | 理由 | 改了哪里 |
|---|---|---|---|---|
| R6 | Phase 0 批准（删 P-a 的 CI 项，R-a 的 TODO 口径改为“真正缺的是默认超时”）；Phase 1 批准（进展只改语义不改名）；Phase 2 有条件批准（先双写，拆分按 D129“方法清单 diff 为空”验收）；Phase 3 批准（截断按章节边界）；持久分身不批准 | **采纳**（P-a 按 R3-2 处理，持久分身按 R2-1a/b 处理） | R-a 的 TODO 口径在 00 §0-3 和 05 里本来就是这么写的；拆分 PR 的验收（C1-i、M-g、S-h）本来就是“方法清单 diff 为空” | 00 Phase 0–3 |

## 2. 这一轮带来的方案变化（摘要）

1. **停**：“停这一轮”保持 D131.4 原样；“全部停止”显式遍历工作树、默认不停定时运行（C1-1 B），不再依赖整树 abort，也不再需要给 routine 迁 owner。
2. **续用**：去掉持久分身、anchor 和 `message_subagent`；改成 `spawn_subagent` 加 `continueId`。分身已结束就在原会话开新一轮；还在跑就插话。建议放在 Phase 1（C1-2 待你拍板）。
3. **进展**：保留 `report_to_user`，改实现，加可选 `kind`。
4. **账本**：停机一次性迁移，不双写（用户拍板，见 §4）。C1-f 交付迁移脚本和演练工具，C1-f2 负责切换并删旧表；P-h 在 `runUpgrade()` 里先做在途检查（含 `sleeping`；第 2 轮更正：原写“升级接口”，CLI 会绕过），通过后再自动备份两个库。
5. **其他**：事实措辞改准（environments.yaml 的读取频率、内存状态、启动订阅、文档体量）；P-g 按章节截断；P-a 改为本地脚本加 CI 跑同一脚本。

## 3. 未核实

- GitHub Actions 额度以后还会不会耗尽：只能看到历史 run，看不到账单：仓库是私有的，`gh api users/<owner>/settings/billing/actions` 需要 `user` scope，当前 token 没有这个权限。
- 带 `continueId` 的新一轮任务放进“owner 已终态”的分身会话后，从父会话 `abort({background:true})` 时能否被遍历到：源码推断能（`#walkDown` 会经过已结束的节点），需要 C1-e 的集成测试证明。
- 分身加 `drain` 阶段后，插话和回报的先后顺序：C1-e 测试覆盖。

## 4. 用户最终选择（2026-11-10）

| 决策 | review 建议 | 方案 r1 建议 | **用户最终选择** | 说明 |
|---|---|---|---|---|
| C1-2 | `continueId`，Phase 2 末尾 | `continueId`，Phase 1 | **`continueId`，Phase 1**；确认改写 D131.3“分身一次性” | C1-e 放在 Phase 1，同一 PR 在 DECISIONS 补一条新决策 |
| C1-4 | 先双写一个版本，再一次性迁移 | 同意 review（作为“不留兼容层”的例外） | **不双写，停机一次性迁移**，不破例“不留兼容层” | **与 review 建议不同。** 理由：单用户、数据量小、升级时机由运维者自己掌握，双写的收益抵不过兼容代码的成本。用三道保险代替双写：① 升级前自动备份 `bot.db` 和 `runtime.db`；② `runUpgrade()` 先查在途工作（running/waiting/sleeping），有就拒绝升级并列出（第 2 轮更正：原写 `POST /api/system/upgrade`，网页和 CLI 都要覆盖）；③ 发版前用生产数据副本在测试环境演练迁移，逐表核对迁移前后数量和状态。回滚 = 恢复备份 + 装回旧版本 |

路线图相应调整：
- 新增 Phase 0 的 **P-h 升级保险**（在途检查 + 自动备份；第 2 轮更正为落在 `runUpgrade()` 里，网页和 CLI 都覆盖）。
- C1-f 改为“迁移脚本 + 演练工具”，不改线上行为。
- C1-f2 改为“停机一次性迁移 + 删旧表”，依赖 P-h 和演练通过。
- 删除双写阶段。R2-3b 的“空闲检查可以放进升级接口”现在由 P-h 落地，并且从“提示后确认”改为“直接拒绝”；第 2 轮更正为放进 `runUpgrade()`。
