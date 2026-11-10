# 00 · 总览：pi-bot 架构重构与优化方案

> 作者角色：总架构师。**只出方案，不改业务代码。** 代码基线 `origin/master @ b59d744`（v0.2.0），pi-durable / pi-env 1.5.0。
> 标注：【事实】读代码/类型定义验证；【推断】未运行验证；【待测】需实测（给出测法，不编数字）。
> 优先级：**体验 > 性能稳定 > 可维护**。

## 0. 结论摘要（先读这里）

1. **不推倒重来。** 底座（pi-durable 会话/任务/文档 + pi-env）和 D131 的三层协作模型（传话 / 工单会话 / 私有分身）都是对的。乱的根源是**横切链路没收口**、**同一件事写了三遍**、**文档没有事实来源**，而不是概念错。
2. **体验差距（对标 Grok Bot）集中在 5 条链路**：
   - **停**：DM 停止只停当前回合，后台工单/分身/定时运行照跑（platform.ts:1021 未带 `background:true`）→ 加“全部停止”，直接用 pi-durable 的 `abort(ctx,{background:true})`。
   - **进展**：`report_to_user` 从任何会话（含分身）直写 DM、无限频 → 换成只回父会话的 `progress` 工具 + 工作卡折叠。
   - **续用**：分身一次性，没有 `message_subagent` → 按 pi-durable 示例 22 改成持久分身。
   - **送达**：定时任务结果要 DM 再跑一轮模型才能“汇报”，且会被停止撤回 → 默认卡片直投。
   - **记住**：记忆只在工单完成后蒸馏，DM 长对话不沉淀，条目无日期 → profile + journal、DM 压缩前蒸馏。
3. **稳定性的硬伤是“状态在内存里”**：定时器、运行超时、协作深度驱动表都在进程内；`bash`/`remote_bash` 无默认超时；SQLite 无 `busy_timeout`。全部有 pi-durable 原语可替（`sleepUntil`、checkpoint）。**更正一处旧判断**：TODO P0“超时不杀进程组”在 1.5.0 已不成立（`NodeExecutionEnv` 与 pi-env daemon 都杀整个进程组），真正缺的是默认超时。
4. **性能问题都是“每轮做全量”**：每轮提示词同步扫技能目录、读 environments.yaml、读整份 AGENTS.md（24KB）；热路径 `listTasks` 全表扫描后 JS 过滤；启动订阅全部历史线程。改为缓存 + 冻结点 + SQL 下推即可，**没有实测数据**（开发数据目录为空），所有收益标【待测】并给测法。
5. **可维护性**：`platform.ts` 2490 行、`scheduler.ts` 1246 行；工单/分身/定时三套状态机 → 一个 Work 账本 `work_items` + 一个通用 `app.work` 状态机；按六大核心拆 Service。
6. **文档**：650KB 里 DECISIONS 占 362KB，重号 D65/D84、空号 5 个、三种标题格式；AGENTS.md 关于生产机位置有三种说法，且混入了个人部署信息。生产位置已由用户确认（具体值不入库）；方案把部署信息移到不入库的 `AGENTS.local.md`，仓库文档只写通用规则（C6-4）。重排为 architecture（现在是什么）/ decisions（为什么，索引 + 单文件，不重编号）/ ops / ROADMAP，AGENTS.md ≤ 8KB（附全文草稿）。
7. **路线**：Phase 0 稳（1–2 周量级【推断】）→ Phase 1 顺（体验主线）→ Phase 2 整（账本与拆分）→ Phase 3 快（提示词稳定与远程环境）。文档治理从 Phase 0 并行。**开工前需要你拍板 17 项决策（§6）；前端另有 14 项（C7，见 07）。**

---

## 1. 现状总评

| 核心 | 评价 | 一句话 | 详见 |
|---|---|---|---|
| 一 Bot / 会话 / 协作 / 分身 | 方向对，链路缺 | 停、进展、送达三条链路没收口；三套状态机重复；Platform 单体 | 01 |
| 二 记忆 | 骨架好，缺时间轴 | 冻结快照 + FTS 都对；无 journal、DM 不沉淀、检索命中不可展开 | 02 |
| 三 定时任务 | 执行模型对，调度不持久 | worker 会话 + 幂等 + 静默都对；进程定时器、超时不落盘、汇报多一轮模型 | 03 |
| 四 Skill | 只读够用，不会“长” | 每轮扫盘；无保存技能、无 helper 文件清单 | 04 |
| 五 远程机器 | 底座对，形态错 | 远程是另一套工具而不是另一台电脑；主机密钥默认自动信任；无默认超时 | 05 |
| 六 文档 | 失控 | 无事实来源、DECISIONS 过大且编号乱、AGENTS 自相矛盾并被整份注入提示词 | 06 |

## 2. 目标愿景：对标体验（用户视角的验收语言）

| 场景 | 目标体验 | 主要落点 |
|---|---|---|
| 交代一件长活 | Bot 一句话确认，活转到后台，DM 可以继续聊别的 | 01 §3.1（平台保证 ack + 后台化） |
| 看进度 | DM 里一张“工作卡”，折叠显示阶段/阻塞/需要你决定的事；不刷屏 | 01 C1-d、C1-h |
| 说“停” | 一个按钮/一句话停掉这个 Bot 发起的全部工作；排队的消息不丢 | 01 C1-c |
| 追加要求 | 对同一个分身/工单说“再改一下”，它记得上下文 | 01 C1-e、C1-2 |
| Bot 之间 | 谁在为谁干活一目了然；回执合并、确定送达 | 01 C1-f、C1-h |
| 记住我 | 纠正过一次的偏好不再犯；能问“上周为什么这么定” | 02 |
| 定时 / 盯梢 | “每天 9 点给我晨报”“有变化再告诉我”；结果原样送达，不被停掉 | 03 |
| 学会新流程 | “把刚才的流程存成技能”，下次直接用 | 04 |
| 在我的机器上干活 | Bot 绑定一台机器，同一套工具直接在那台机器上跑 | 05 |

## 3. 设计原则

1. **pi-durable 原语优先**：停止用 `abort({background:true})`，等待用 `sleepUntil`，进度用 display-only `write`，幂等用 `requestId`，环境用 `HarnessOptions.env` 回调，工具暴露用 deferred tools。不自写调度器、不自写进程管理。
2. **Harness 先，投影后**：`runtime.db`（pi-durable）是状态事实；`bot.db` 的表是给 UI/查询的投影，写入顺序固定，崩溃后由投影追平而不是反过来。
3. **提示词稳定**：易变内容（记忆、技能索引、机器列表、同伴列表）只在冻结点（建会话 / reset / 压缩前 / 派活前）刷新，其余回合不变——前缀缓存命中与行为可预测同时成立。
4. **一件事一个实现**：一个工作项账本、一个执行状态机、一个停止入口、一个送达通道。
5. **不留兼容层**（AGENTS §9）：数据一次性迁移 + 迁移前备份；pi-durable 任务版本升级必须写 `migrate()`，不再让在途任务失败。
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

> PR 编号见各分册：C1-x（01）、M-x（02）、S-x（03）、K-x（04）、R-x（05）、D-x（06）、W-x（07，前端；W-api-x 为前端需要后端配合的接口，见 07-web §2.3）。P-x 为本文件定义的跨核心 PR。工期为相对量级【推断】，不作承诺。

### Phase 0 · 稳（先止血，全部低风险、可单独回滚）

| PR | 内容 | 依赖 | 风险 | 验收 |
|---|---|---|---|---|
| R-a | `bash`/`remote_bash` 默认超时 + 明确错误；更正 TODO P0#2 | — | 误杀长命令（可配） | `test/bash-timeout.test.ts` |
| M-a | 统一 `openDb()`：WAL + `busy_timeout` | — | 低 | `test/db-busy.test.ts` |
| C1-a | 热路径 SQL 下推 + 索引 | — | 低 | 现有协作测试 + 查询计划断言 |
| R-b | 主机密钥默认不自动信任（C5-2） | C5-2 | 多一步确认 | `test/environments-hostkey.test.ts` |
| P-a | CI：web typecheck + `vite build --outDir /tmp/...` | — | CI 变慢【待测】 | CI 绿 |
| K-a | 技能索引 mtime 缓存 | — | 低 | `test/skills-cache.test.ts` |
| D-a、D-b | 文档事实核对 + 部署信息分离（`AGENTS.local.md`）+ 目录骨架与归档（纯移动） | C6-4 | 链接失效 | 链接检查 |
| W-a…W-f、W-r1 | **前端（07）**：静态资源压缩、拆包（PrismLight + 懒加载）、渲染隔离、轮询收敛、文案 P0、store + 路由；指纹确认 UI（随 R-b） | R-b（仅 W-r1） | W-f 改动面大（只搬家不改行为） | 07-web §3、07-web-perf §5 |

### Phase 1 · 顺（体验主线）

| PR | 内容 | 依赖 | 风险 | 验收 |
|---|---|---|---|---|
| C1-c | 全部停止（API + 按钮 + 可选工具） | C1-1、C1-1b | 停掉不想停的 → 语义拍板 | `test/stop-all.test.ts` |
| C1-d | `progress` 取代 `report_to_user` + 工作卡 | — | 模型习惯改变 | `test/progress-tool.test.ts` |
| C1-b | 截止时间持久化（`app.assignment` v3 + migrate） | — | 任务版本回滚难 | `test/deadline-restart.test.ts` |
| C1-e | 持久分身 + `message_subagent` + 空闲回收 | C1-b、C1-2 | 资源占用 | `test/subagent-reuse.test.ts` |
| S-a、S-b | routine 全局并发闸门；卡片直投（现有计划保持 wake） | C3-1 | 失去 Bot 转述 | scheduler 测试 |
| M-b、M-c、M-d | 检索定位符；条目日期/来源；journal | C2-2 | 低 | 02 §6 |
| M-e | DM 压缩前/重置前蒸馏 | C2-1 | 写入噪音 | `test/memory-distill.test.ts` |
| K-b、K-c、K-d | helper 清单；frontmatter 兼容；`skill_save` | C4-1（K-d） | Bot 写可执行内容 | 04 §6 |
| C1-h | 送达账本 + 合并回执 | C1-d | 低 | 01 §6 |
| D-c | DECISIONS 索引 + 归档 | — | 校对量 | INDEX 覆盖 138 条 |
| W-g…W-n | **前端（07）**：两档停止、工作卡、工作详情与续用、决定卡、定时结果卡 + 全局定时任务页、侧栏状态与“需要你处理”、记忆页、技能页 | C1-c、C1-d、C1-e、S-b、M-c/M-d、K-b/K-d/K-e + W-api-1/2/3/6/7/8 | 历史数据靠只读旧版渲染器（C7-14） | 07-web §3 |

### Phase 2 · 整（可维护：账本与拆分）

| PR | 内容 | 依赖 | 风险 | 验收 |
|---|---|---|---|---|
| C1-f | `work_items` 账本 + 三表一次性迁移（备份） | C1-a、C1-4 | **迁移不可逆**，需空闲窗口 | 迁移测试（新旧行数一致、树一致） |
| C1-g | 通用 `app.work`；旧任务定义 drain 一个版本后删 | C1-f | 版本兼容 | 全量协作测试 |
| S-c、S-d | routine 超时持久化；`app.routine` + `sleepUntil` 替代进程定时器 | C1-g、C3-2 | 升级瞬间重复/漏触发 | `test/routine-durable.test.ts` |
| C1-i、M-g、S-h | 拆 `platform.ts` / `MemoryService` / `scheduler.ts`（纯搬移） | C1-g | 低 | 方法清单 diff 为空 |
| P-b | `AppThreadIndex` 改 SQL 投影 / 按 Bot 分片；线程订阅按需（M-f 合并做） | C1-i | 中 | 启动耗时、内存【待测】 |
| D-d | architecture/ 合并精简、ROADMAP | — | 丢信息 | 06 §6 可查性 |
| W-o、W-p、W-q | **前端（07）**：工作树（谁在为谁干活）、统一 work 状态枚举并删除旧组件、SSE 断点续传 | C1-f、C1-g、P-b（W-api-4） | 低 | 07-web §3 |

### Phase 3 · 快（提示词稳定、远程环境）

| PR | 内容 | 依赖 | 风险 | 验收 |
|---|---|---|---|---|
| P-c | 易变 instructions（同伴列表、recentWorkDigest、MCP 状态、机器列表）移到冻结点 / 工具按需取（含 R-c） | M-g | 模型少看到实时信息 | `test/prompt-stability.test.ts` |
| P-d | deferred tools + `tool_search`：低频工具默认延迟加载 | P-c | 模型找不到工具 | 工具调用成功率【待测】 |
| K-f、K-g | 技能索引冻结；技能多时只列名字 | P-c | 新技能需 reset 才进索引 | 04 §6 |
| P-g | `workspace-rules` 注入上限（8000 字符）+ mtime 缓存 + 存在时追加注入 `AGENTS.local.md`（06 §3.4） | D-e、C6-4 | 低 | 注入长度断言 |
| P-e | 保留策略覆盖 tasks/subagent_runs/定时 worker 会话索引/`memory_events` search 行（含 M-h、S-a 后半） | C1-f | 删除不可逆（只删审计/已终态） | 保留测试 |
| R-d、R-e、R-f | Bot/会话绑定执行环境；删冗余 remote 工具；远程 `send_file` | C5-1 | 心智变化 | `test/env-routing.test.ts` |
| S-e、S-f、S-g | routine `continue` 上下文、`watch` 触发、工具拆分 | S-d | 成本 | 03 §6 |
| D-e、D-f | AGENTS.md 重写落地；refactor 并入 architecture | 全部 | — | 06 §6 |
| W-r2、W-s、W-t、W-u | **前端（07）**：会话执行环境徽标与切换、watch 定时任务表单、开发者视图收口、长列表虚拟化（视实测） | R-d、R-f、S-f（W-api-9） | 心智变化 | 07-web §3 |

**生产升级影响汇总**：只有 C1-f（账本迁移）和 S-d（调度引擎切换）需要升级窗口（无 running 工作项）；C1-b、C1-e、C1-g、S-c 涉及 pi-durable 任务版本，必须带 `migrate()` 并在测试数据目录演练“升级→重启→再升级”；其余为普通发布。

## 6. 需要你拍板的决策清单

| # | 问题 | 选项 | 建议 |
|---|---|---|---|
| C1-1 | “全部停止”是否连带停掉该 Bot 正在跑的定时运行？ | A 停（实现最简单，owner 就是 DM）/ B 不停（routine 改挂专用锚点会话） | **B**：停闲聊不该停晨报 |
| C1-1b | 用户在 DM 说“停”时怎么触发？ | A 只有按钮 / B 平台拦截关键词 / C 给 Bot `stop_all_work` 工具由模型判断 | **A + C**（B 误伤“别停”这类句子） |
| C1-2 | 已完成的工单 / 分身能否续用？分身空闲多久回收？ | 工单：`continueId` 续用 / 每次新工单；分身空闲 TTL | 工单可续用；分身 TTL 30 分钟【推断，待测成本】 |
| C1-3 | 是否增加 `ask_bot`（问答式，复用问答会话）？ | 加 / 不加（继续用 `assign_task`） | 先不加，Phase 2 后看使用数据 |
| C1-4 | `work_items` 迁移时在途工作怎么办？ | A 等空闲再升级 / B 在途行一并迁移 | **A**（升级脚本检查） |
| C2-1 | DM 自动蒸馏默认开还是关？ | 开 / 关 | 开，只写 journal，profile 只允许 replace 或用户明确纠正时 add |
| C2-2 | 是否引入 journal？保留多久进检索？ | 引入 + 90 天 / 不引入 | 引入，90 天 |
| C3-1 | 定时任务结果默认投递方式 | `card`（直投，不叫醒）/ `wake`（现状） | 新建默认 `card`，**现有计划保持 `wake`** |
| C3-2 | 调度引擎切换是否允许一个过渡开关（违反“不留兼容层”一次）？ | 允许，下一版本删 / 不允许，回滚靠备份 | 允许一次 |
| C4-1 | 共享技能写到哪里？是否允许 Bot 保存技能？ | `~/.agents/skills` / `<PI_BOT_DATA>/skills`；`skill_save` 开 / 关 | 读两处、写 `<PI_BOT_DATA>/skills`；开 `skill_save`（私有），`promote` 需审批 |
| C5-1 | 远程机器是否升级为“会话执行环境”并删掉 4 个 `remote_*` 工具？ | 是 / 维持现状 | 是（Phase 3，opt-in） |
| C5-2 | 主机密钥是否继续自动信任（TOFU）？ | 自动 / 必须人工核对指纹 | 人工核对 |
| C5-3 | 是否给 Bot 加资源上限（ulimit）？默认超时多少？ | 默认 600s；ulimit 开/关 | 600s；ulimit 默认关 |
| C6-1 | 部署事实：~~生产在哪~~ 已确认（写入 `AGENTS.local.md`，不入库）；~~升级由谁执行~~ **已确认：运维者本人通过网页 UI 升级**（通用规则：Agent 不得升级/重启生产）。**仍待确认**：生产实例的代码目录与数据目录、临时文件放 `/tmp` 还是 `scratch/` | — | 剩余项需你给事实，写进 `AGENTS.local.md` |
| C6-2 | DECISIONS 是否重编号？ | 重编号 / 不重编号 + 索引别名 | **不重编号** |
| C6-3 | TypeScript 版本是否对齐（根 TS7 / web TS5）？ | 对齐 / 维持 | 维持，CI 两边都跑（P-a） |
| C6-4 | 是否采用“通用规则 / 部署信息分离”：AGENTS.md 与 docs/ 只写通用规则，部署信息放不入库的 `AGENTS.local.md`（入库模板 `AGENTS.local.example.md`） | 采用 / 不采用 | **采用**（项目以后可能给其他人用） |
| C7-1…C7-14 | **前端**：停止分档、检查器改抽屉、开发者视图、路由与状态管理选型、长列表、代码高亮、用户可见术语、通知、决定卡回答方式、定时任务入口、移动端、文案管理、旧卡片兼容 | 见 [07-web.md §6](07-web.md) | 最影响后续的 3 项：**C7-1**（输入框按钮只停这一轮，全部停止放在菜单里）、**C7-3**（开发者视图总开关）、**C7-8**（采用术语表） |

## 7. 未验证事项（实现前必须补测）

| 项 | 为什么重要 | 测法 |
|---|---|---|
| 所有性能收益（技能扫盘、listTasks、启动订阅、提示词缓存命中率） | 本次无生产数据，开发数据目录为空 | 各分册 §6 的基准脚本；缓存命中率读 provider usage 的 cache 读写 token |
| `abort({background:true})` 级联到下游 Bot 工单会话的深度 | 全部停止的核心假设 | 3 层派活链测试：A→B→C，A 全部停止后 C 的任务终态 |
| `setsid`/守护化进程能否逃逸 | 默认超时是否“真停” | `bash -c 'setsid sleep 600 &'` 后 abort，`pgrep sleep` |
| 工单/分身会话未被 `subscribe` 时是否进入 L2 索引 | 记忆检索覆盖面 | 不开 UI 派一个工单，完成后 `memory_search` 其中独特字符串 |
| Harness 是否暴露进程级提交观察（`observeCommits`） | M-f 方案选型 | 读 `dist/harness/*.d.ts` + 写最小样例 |
| 旧代码遇到新版本 pi-durable 任务时的行为 | 回滚策略 | 测试数据目录：v2 任务在途时用旧代码启动 |
| 100 个 sleeping `app.routine` 任务的启动耗时 | S-d 可行性 | 基准测试 |
| `RemoteExecutionEnv` 单连接并发 exec 表现 | R-d 可行性 | 对 mock/测试机并发 10 个 exec |
| 生产数据规模（线程数、工单数、chunks 行数） | 迁移窗口与保留策略参数 | 由运维者在**生产实例**所在机器上执行只读 `sqlite3 … "SELECT COUNT(*) …"`（机器见 `AGENTS.local.md`；智能体不连生产） |
| 前端细节（工作卡、停止按钮交互） | 本次只读了后端 | Phase 1 前出交互稿 |

## 8. 分册索引

- [01 · Bot / 会话 / 协作 / 分身](01-bot-session-collab.md)
- [02 · 记忆系统](02-memory.md)
- [03 · 定时任务系统](03-scheduler.md)
- [04 · Skill 系统](04-skills.md)
- [05 · 远程机器系统（pi-env）](05-remote-env.md)
- [06 · 文档与 AGENTS.md 治理](06-docs-governance.md)
- [07 · 前端 Web（入口）](07-web.md)：[UI/UX](07-web-ux.md) · [文案](07-web-copy.md) · [性能](07-web-perf.md)
