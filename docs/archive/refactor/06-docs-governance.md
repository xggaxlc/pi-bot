# 06 · 核心六：文档与 AGENTS.md 治理

> 基线 `b59d744`。本文件所有统计均为本次在快照上实测（`wc`、`grep`）。

> **D-b 已落地（见 [`docs/README.md`](../../README.md)）**：开发流程在 `docs/ops/dev-workflow.md`；早期调研与旧架构稿在 `docs/archive/`。下面的现状清单和迁移表仍是基线快照里的旧路径，不要按旧路径再移动一次。`docs/refactor/` 本轮不归档。

## 0. 结论

1. **`docs/` 总量 623,159 字节 / 5,741 行，其中 `DECISIONS.md` 一份就 362,464 字节 / 2,479 行**（58%；r1 按 `b59d744` 复测更正，原“650KB / 5854 行”口径不清，作废）。它既是“为什么”，又被当成“现在是什么”来查，读者（人和 Bot）都无法在合理 token 内读完。
2. **同一主题多份文档、事实来源靠口头约定**：记忆 3 份、架构 3 份、协作 3 份（PRD + 会话模型调研 + 协作 v2）；AGENTS.md §5 用“§7/§8/§14.4 已被取代”这种句子维护优先级。
3. **AGENTS.md 自相矛盾且太长**：24KB；**生产机位置有三种说法**（红线 0：“本机 Linux 的 `~/pi-bot`”；dev-workflow.md §1：“生产实例在另一台机器上”；TODO.md:333：“live 实例 `~/pi-bot-live`”）——生产位置已由用户确认，但**这类个人部署信息本就不该写进入库文档**（见 §3.4）；红线 3“不要读工作区外的文件 / 临时文件放 `scratch/`”与 §7“构建验证一律 `--outDir /tmp/...`”冲突；红线 6“远端更新由用户自己点”与 §8“合并后由 PM 在生产机执行 `pi-bot update`”冲突。更关键：**`identity` 插件会把工作目录下的 AGENTS.md 整份注入每个 Bot 的每轮提示词**（plugins/identity.ts:21-31），挂在本仓库工作区上的 Bot 每轮多 24KB。
4. **DECISIONS 编号已失控**：重号 D65（1244、1274 行）、D84（1594、1627 行）；空号 D78（第 89 行仍被引用）、D93、D94、D96、D97；标题格式至少三种（`### D1.`、`## D54 ·`、按日期分节 `## 2026-11-07`）；无编号条目“D47 之后的两条边界补记”（583 行）；顺序乱（D75→D76→D77→D74；D104 降序到 D98）；D53–D60、D112、D114、D117、D120、D125、D130 已被 D131 取代但仍全文保留在主文件里。
5. **方案**：文档按“**现在是什么（architecture/）/ 为什么（decisions/）/ 怎么干活（AGENTS.md + ops/）/ 要做什么（ROADMAP）**”四类重排；DECISIONS 改为**索引 + 单文件 ADR + 原文归档**，**不重编号**（旧号是代码注释和测试里的引用键）；AGENTS.md 压到 ≤ 8KB，并让工作区规则注入有上限。

---

## 1. 现状清单

| 文件 | 大小 | 角色（实际） | 问题 |
|---|---|---|---|
| `AGENTS.md` | 24KB / 179 行 | 约定 + 红线 + 技术细节 + 坑 + 工作流 | 矛盾、过长、被整份注入提示词 |
| `README.md` | 13KB | 对外介绍 | 写 React 19（实际 `web/package.json` 为 ^18.3.1）、仍列 `continue_in_background`（D131 已删）（README.md:17、69） |
| `docs/DECISIONS.md` | 362KB / 2479 行 / 138 个 D 标题 | 决策日志 | 见结论 4 |
| `docs/TODO.md` | 40KB / 374 行 | 待办 + 已完成记录 + 运维说明 | 运维段过时（`~/pi-bot-live`）；✅ 条目与待办混排 |
| `docs/prd-bot-messaging.md` | 22KB | “核心 PRD” | §7/§8/§14.4 已被取代 |
| `docs/bot-collaboration-v2.md` | 26KB | 协作事实来源（D131） | 文中仍写“待合并” |
| `docs/session-model-design.md` | 9KB | 早期调研 | 部分被 PRD 取代 |
| `docs/architecture_review.md` | 25KB | “总体架构” | 与 roadmap / v0.1-review 重叠 |
| `docs/architecture-roadmap.md` | 26KB | 路线图 | 与本次 refactor 方案重叠 |
| `docs/architecture-v0.1-review.md` | 5KB | 历史评审 | 应归档 |
| `docs/memory-system.md` | 26KB | 记忆现状（AGENTS 指定为准） | — |
| `docs/memory_design.md` | 21KB | 记忆设计稿 | 与上重叠 |
| `docs/memory_implementation_notes.md` | 6KB | 实现笔记 | 与上重叠 |
| `docs/scheduled-tasks.md` | 17KB | 定时任务 | 调研 + 现状混写 |
| `docs/dev-workflow.md` | 8KB | 开发流程 | 与当时的 AGENTS 工作流一节重复 |
| `docs/research/arch-review-raw.md`、`d41-report-input-vs-write.md` | 28KB | 原始调研 | 应归档 |

---

## 2. 问题（按读者）

| 读者 | 问题 | 证据 |
|---|---|---|
| 新来的 Dev Bot | 不知道先读哪份；读 AGENTS 就吃掉 24KB 且遇到矛盾 | 结论 3 |
| 修 Bug 的人 | 想知道“现在的工单状态机是什么”只能在 DECISIONS 里拼 D48/D53/D57/D112/D131 | D131 取代列表 |
| 用户（拍板的人） | 决策被推翻后，旧条目没有统一的“状态”字段，只能读正文里的“⚠️ 已被取代” | DECISIONS 无状态列 |
| 运行中的 Bot | 每轮提示词含整份 AGENTS.md | identity.ts:21-31 |
| CI | 文档里的命令（web typecheck）CI 不跑 | `.github/workflows/ci.yml` 只有根 typecheck + test |

---

## 3. 目标结构

```
AGENTS.md                      ≤ 8KB：给在仓库里干活的智能体；只放红线、命令、工作流、必读链接
README.md                      对外：是什么、怎么装、怎么跑（修正 React/工具名）
docs/
  README.md                    文档地图：每类文档一句话 + 何时更新（替代当时的 AGENTS 文档地图）
  product/
    experience.md              体验目标（对标 Grok：立即回应、后台长活、随时停止、进度、记忆、routine）
  architecture/                “现在是什么”——与代码一致，改代码必须同 PR 改这里
    overview.md                六大核心边界与依赖图（来自 refactor/00）
    collab.md                  会话 / 传话 / 工单 / 分身（合并 bot-collaboration-v2 + PRD 仍有效部分 + 当时的 AGENTS 任务行一节）
    data-model.md              entry kinds（当时的 AGENTS entry kinds 一节）、bot.db/memory.db 表、pi-durable 文档与任务清单
    memory.md                  = memory-system.md（精简）
    scheduler.md               = scheduled-tasks.md 的现状部分
    skills.md                  D32–D34 现行结论
    remote-env.md              environments、host key、remote 工具
    backend-structure.md       routes 约定（当时的 AGENTS 路由层）、settings 注册表、uploads 规则
    pitfalls.md                当时的 AGENTS 已知坑全表（AGENTS 只留前 5 条最致命的）
  ops/
    dev-workflow.md            开发机、worktree、端口分配、门禁
    release.md                 生产升级（pi-bot update）、回滚、禁止事项
  decisions/
    INDEX.md                   一行一条：编号 | 日期 | 标题 | 状态 | 取代/被取代 | 文件
    D131-collab-v3.md …        仅“现行有效”的决策拆成单文件（逐步迁，不强求一次）
  refactor/                    本方案（00–06），落地完成后并入 architecture/ 并归档
  ROADMAP.md                   要做什么（来自 TODO 的未完成项 + refactor 路线图）
  archive/                     原样搬运、只读：DECISIONS-full-2026-11.md、旧架构/记忆设计/调研/PRD 原文
```

### 3.1 合并 / 归档 / 删除清单

| 原文件 | 动作 | 去向 |
|---|---|---|
| `docs/bot-collaboration-v2.md` | 合并 | `architecture/collab.md`（删去“待合并”等过程性文字） |
| `docs/prd-bot-messaging.md` | 拆分 | 仍有效的产品行为 → `product/experience.md` 与 `architecture/collab.md`；原文 → `archive/` |
| `docs/session-model-design.md` | 归档 | `archive/` |
| `docs/architecture_review.md`、`architecture-roadmap.md`、`architecture-v0.1-review.md` | 归档 | `archive/`；有效结论由 `architecture/overview.md` 与 `ROADMAP.md` 承接 |
| `docs/memory-system.md` | 移动 + 精简 | `architecture/memory.md` |
| `docs/memory_design.md`、`memory_implementation_notes.md` | 归档 | `archive/` |
| `docs/scheduled-tasks.md` | 拆分 | 现状 → `architecture/scheduler.md`；调研对比 → `archive/` |
| `docs/dev-workflow.md` | 移动 | `ops/dev-workflow.md`；AGENTS 工作流只留链接 |
| `docs/research/*` | 归档 | `archive/research/` |
| `docs/TODO.md` | 拆分 | 未完成项 → `ROADMAP.md`；✅ 已完成段删除（git 历史可查）；运维段 → 通用部分进 `ops/release.md`，本部署的具体值进 `AGENTS.local.md`（§3.4） |
| `docs/DECISIONS.md` | 归档 + 索引 | 原文整份 → `archive/DECISIONS-full-2026-11.md`；新建 `decisions/INDEX.md` |
| **删除** | — | 无。本方案不删除任何内容，只移动与归档（可逆、可审计） |

> 移动文件会让代码注释里的路径失效：迁移 PR 里用 `rg -n "docs/(memory|scheduled|bot-collab|prd|DECISIONS)"` 全量替换，并在 CI 加一条“文档内相对链接可解析”检查（§4 D-e）。

### 3.2 DECISIONS 规则

1. **编号永不重用、永不重排**。D 号是代码注释、测试名、PR 描述里的引用键（例如 AGENTS 中 D131、D113、D129）；重编号会让所有引用静默错指。
2. **历史问题的处理**：
   - 重号：保留首次出现者原号；后出现者在 INDEX 记为 `D65b` / `D84b`（只在索引与新引用里用，原文不改）。
   - 空号 D78/D93/D94/D96/D97：INDEX 标 `空号`；D78 在第 89 行被引用 → 查明指代后在 INDEX 备注【待查】。
   - 无编号条目（“D47 之后的两条边界补记”等）：INDEX 记为 `D47-x1`、`D47-x2`。
   - 同号多段补充（D39 补充、D48 第 2/3 步、D53 第 2/3 步、D57 补充）：视为同一决策的修订，INDEX 一行，状态取最后一段。
3. **新决策格式**（单文件 `decisions/D<号>-<slug>.md`，号接着 `docs/DECISIONS.md` 里当前最大的号顺延；写这一版时已用到 D134：D132 是 PR #92 的写请求闸门，D133、D134 是本方案第 2 轮 review 后写入的两条。D-c 落地前新决策仍追加在 `docs/DECISIONS.md` 末尾）：

```markdown
# D1xx · <一句话标题>
- 日期：2026-11-xx　状态：提议 | 采纳 | 被 D1xx 取代 | 废弃
- 取代：D1xx（可空）　相关：D1xx
## 背景（≤5 行）
## 决定（可执行的条目）
## 理由与放弃的选项
## 影响（代码位置 / 数据迁移 / 用户可见变化）
## 验收（测试名）
```

4. **状态必须在 INDEX 维护**：新决策取代旧决策时，同一 PR 里改 INDEX 两行（新增 + 旧的状态改为“被 Dxxx 取代”）。
5. **INDEX 生成**：写一个只读脚本 `scripts/decisions-index.ts` 从归档原文抽取标题、日期生成初稿，人工校对状态列；以后手工维护。

### 3.3 AGENTS.md 精简与注入上限

- `identity` 的 `workspace-rules` 段：注入上限默认 8000 字符，**按章节边界截断，不按字符数硬切**：按 `##`/`###` 切成小节，依次放入完整的小节，放不下的小节只保留标题行，最后附一行“全文见 AGENTS.md”。红线章节（现 §3）和协作约定（现 §6.4）必须完整保留，超限时宁可整体超出也不截断。r1 更正：`b59d744` 的 AGENTS.md 共 14,743 字符，前 8,000 字符正好切在 §6.4“DM 上的停止不杀掉工单会话和分身。”这一句，后面的解释全部丢失（见 [review-response-r1.md](review-response-r1.md) R3-1）。并与技能/记忆一样按 mtime 缓存（见 04 §3.3）。这条是代码改动，归入 P-g（= 08 的 T-k；第 2 轮 review 后从 Phase 3 提前到 Phase 1，因为 T-g 必须排在它之后），不在文档 PR 里做。
- 内容规则：AGENTS 只写“**不知道就会闯祸**”的东西；“知道了更好”的东西放 `docs/architecture/`，AGENTS 里给链接。

---

### 3.4 部署相关信息与通用规则分离（C6-4）

**问题**：现在的 AGENTS.md / dev-workflow.md / TODO.md 写着具体机器、目录、端口和“谁来升级”（见结论 3）。项目以后可能给其他人用，这些信息对别人是错的、对自己是隐私，而且每换一次部署就要改入库文档。

**方案**：

| 文件 | 入库？ | 内容 |
|---|---|---|
| `AGENTS.md` | 入库 | 只写通用规则：红线、命令、工作流、写代码规则。开头一句：**“若仓库根存在 `AGENTS.local.md`，必须先读它；它描述本部署的具体环境，与本文冲突时以本文的红线为准、以它的事实为准。”** |
| `AGENTS.local.example.md` | 入库 | 模板，全部是占位符（附录 B） |
| `AGENTS.local.md` | **不入库**（`.gitignore`） | 本部署事实：生产实例所在机器与端口、代码/数据目录、谁负责升级及方式、哪些主机禁止连接、开发/QA 实例位置与端口分配、临时文件位置、其他本机特有的坑 |
| `docs/ops/*.md` | 入库 | 同样泛化：写“生产实例”“开发/QA 实例”“`<PI_BOT_DATA>`”“`<prod-host>`”，具体值一律“见 `AGENTS.local.md`” |

**Bot 运行时注入（按现有代码）**：`identity` 插件的 `workspace-rules` 段（plugins/identity.ts:21-31）在 Bot 的工作目录（`input.agent.cwd`）下依次找 `AGENTS.md`、`CLAUDE.md`，**取第一个存在且非空的文件整份注入**，不读其他文件【事实】。因此：

1. 现状下 `AGENTS.local.md` **不会被自动注入**；挂在仓库工作区上的 Bot 只能靠 AGENTS.md 那句“必须先读”自己用 `read` 去读（是否每次都会读【推断：不保证】）。
2. 建议在 P-g（注入上限）里一并改：存在 `AGENTS.local.md` 时，追加注入在 AGENTS.md 之后，标题 `（来自 AGENTS.local.md）`；两者合计受同一上限（默认 8000 字符），同样按章节边界截断，超限时优先保留 local 文件的完整小节【建议】。是否也读 `CLAUDE.local.md` 等变体 → 不做，保持一个约定。
3. 外部编码工具（Cursor、Claude Code 等）是否会自动读取 `AGENTS.local.md`【待确认，各工具行为不同】——所以 AGENTS.md 里那句“必须先读”是必需的兜底。
4. `AGENTS.local.md` 可能含内网地址等敏感信息：它只进本机 Bot 的提示词，不进仓库、不进 PR；`send_file` 等出站路径不做特殊处理（与其他工作区文件一致）。

**落地**（D-a）：新建模板 + `.gitignore` 条目 + AGENTS.md/ops 文档泛化；用户按附录 C 的提示自己创建 `AGENTS.local.md`。本次方案 PR 不建这些文件。

## 4. 迁移步骤（全部是文档 PR，可与代码 PR 并行，Phase 0 开始）

| PR | 内容 | 回滚 | 风险 |
|---|---|---|---|
| D-a | **事实核对 + 部署信息分离 PR**：AGENTS 红线 0、dev-workflow §1、TODO 运维段里的具体主机/目录全部移出，改为通用规则 + “见 `AGENTS.local.md`”；新增入库模板 `AGENTS.local.example.md`、`.gitignore` 加 `AGENTS.local.md`；修正 README（React 18、去掉 `continue_in_background`）（C6-4） | revert | 低 |
| D-b | 建目录骨架 + `docs/README.md` 文档地图 + 移动 / 归档（纯 `git mv`，内容不改） | revert | 链接失效 → 同 PR 内 `rg` 替换 |
| D-c | `decisions/INDEX.md`（脚本生成 + 人工校对状态）+ 原文移入 `archive/` | revert | 校对工作量（138 条） |
| D-d | 合并与精简：`architecture/collab.md`、`memory.md`、`scheduler.md`、`data-model.md`、`backend-structure.md`、`pitfalls.md`；`ROADMAP.md` | revert | 合并时丢信息 → 只删“已被取代”的段落，其余照搬 |
| D-e | AGENTS.md 重写（§5 草稿）+ 检查脚本增加：web typecheck、`vite build --outDir /tmp/…`、markdown 相对链接检查。放在本地 `npm run check` 里，由 pre-push 调用，CI 也跑同一个脚本（Actions 额度曾经出现 jobs = 0 的失败，不能只靠 CI，见 P-a） | revert | CI 时长增加【待测】 |
| D-f | refactor 方案落地后，把 `docs/refactor/` 的现行部分并入 `architecture/`，原文归档 | revert | — |

依赖：D-a 可先做（通用规则不依赖部署事实；部署事实由用户写进自己的 `AGENTS.local.md`）；D-b→D-c→D-d→D-e 顺序；D-e 的检查脚本部分可以单独先合。

---

## 5. 风险与取舍

1. **单文件 ADR vs 继续一个大文件**：大文件便于 grep、改动少；单文件便于按需读取、状态清晰。折中：**只把现行有效的决策**（估计 30–40 条【推断】）拆成单文件，其余留在归档原文里，靠 INDEX 跳转。
2. **移动文件打断外部链接**（PR 描述、聊天记录里的路径）：归档目录保持原文件名，`docs/README.md` 写“旧路径 → 新路径”对照表。
3. **AGENTS.md 变短后约束丢失**：每条被移出的内容在 `pitfalls.md` / `architecture/*` 有落点，D-e PR 描述里附“旧条目 → 新位置”对照表供审阅。
4. 文档 PR 不触碰任何代码与生产，可随时合并，不影响运行实例。

---

## 6. 验收标准

| 项 | 标准 |
|---|---|
| 体积 | AGENTS.md ≤ 8KB；`docs/` 根目录（不含 archive）≤ 12 个文件 |
| 一致性 | `rg -n "pi-bot-live|React 19|continue_in_background" -g '!docs/archive/**'` 无结果；生产位置只有一种说法 |
| 链接 | 检查脚本里的相对链接检查通过（本地 pre-push；CI 能跑时也跑） |
| 决策索引 | INDEX 覆盖原文全部 138 个 D 标题 + 无编号条目；每行有状态；D131 取代的条目状态为“被 D131 取代” |
| 可查性 | 抽 5 个问题（“工单状态机现在是什么”“记忆何时重冻”“定时任务怎么投递”“远程主机密钥怎么信任”“技能放哪”），每个能在 `architecture/` 的一份文件里找到答案，不需要读 DECISIONS |
| 注入 | （代码 PR P-g 后）挂在本仓库的 Bot 提示词中 workspace-rules 段 ≤ 8000 字符 |

---

## 附录 A · AGENTS.md 重写全文草稿

> 通用版：不含任何具体主机、目录或个人信息；部署事实一律指向 `AGENTS.local.md`（§3.4）。

````markdown
# AGENTS.md

在本仓库干活的智能体（PM / Dev / Tester）**动手前读完这份**（≤ 8KB）。细节在 `docs/README.md` 的文档地图里。

> **若仓库根存在 `AGENTS.local.md`，必须先读它。** 它记录本部署的具体环境（生产在哪、目录、端口、禁止连接的主机、临时文件位置）；事实以它为准，红线以本文为准。

## 1. 项目一句话

pi-bot：多 Bot 协作平台。后端 Node + TypeScript（ESM）+ Hono，运行时 `@earendil-works/pi-durable`（conversation / entry / task）；前端 `web/`（Vite + React 18 + Tailwind），构建到 `public/`（不入库）。数据目录 `PI_BOT_DATA`（默认 `~/.pi-bot`），端口 `PI_BOT_PORT`（默认 3210）。

## 2. 红线（违反 = 用户失联或数据损坏）

1. **生产实例只读，位置见 `AGENTS.local.md`**：不碰它的进程、目录、数据；不在生产目录改代码、构建、`npm install`、commit（生产目录必须 `git status` 干净，否则 `pi-bot update` 的 ff-only 会失败）。
2. **Agent 不得升级/重启生产**：升级由运维者通过网页 UI 或 `pi-bot update` 执行；除非运维者在当前会话明确要求，否则不 `git pull`、不 build、不 restart。
3. **共用工作区**（位置见 `AGENTS.local.md`）：不切分支、不 pull、不 `npm ci`、不构建。干活一律开 worktree：`git worktree add <worktree-root>/<slug> -b <feat|fix|docs>/<name> origin/master`。
4. **起实例验证**：`PI_BOT_DATA=$(mktemp -d)`，`PI_BOT_PORT` 用 3400 以上空闲端口；只 kill 自己记下的 PID，不 `pkill`。
5. **Git**：不 `push --force`、不 `reset --hard`、不 `clean -fd`；不直接改 `master`；不自己合并自己的 PR。
6. **SSH / 外部主机**：不连 `AGENTS.local.md` 列为禁止的主机（未列出时默认不连 `~/.ssh/config` 里的任何主机）；远程相关测试一律 mock + 隔离 known_hosts。
7. **前端构建验证**：`npx vite build --outDir <临时目录>/pi-bot-web-verify`（默认 outDir 会清空 `public/`）。临时文件位置见 `AGENTS.local.md`（未指定时用仓库内 `scratch/`）。
8. **底座 API 不许猜**：用到 pi-durable / pi-env 的 API，先读 `node_modules/@earendil-works/*/dist/**/*.d.ts`。

## 3. 命令与门禁

```bash
npm ci && (cd web && npm ci)        # 只在自己的 worktree 里
npm run typecheck                   # src/
(cd web && npx tsc --noEmit)        # web/（根 typecheck 不覆盖）
npm test                            # PI_BOT_TEST=1，禁止指向生产数据
PI_BOT_TEST=1 npx tsx --test test/<name>.test.ts
```

交付前三条都过（两条 typecheck + test）。

## 4. 工作流

- 一个任务一个 worktree、一个分支、一个 PR；PR 描述写：改了什么、为什么（引用 D 号）、怎么验证。
- Dev 任务颗粒度：一个可验证的点。Tester：审 PR 冻结快照 + 跑全量测试，不起整站 E2E。
- 撞 `turn_limit`：`continue` 续跑，不重派。
- 详细流程：`docs/ops/dev-workflow.md`；发布：`docs/ops/release.md`；本部署的端口分配、机器：`AGENTS.local.md`。

## 5. 写代码的硬规则

- **不留兼容层**：旧字段直接删、旧数据一次性迁移（迁移前备份），不写 fallback（D24）。不主动删用户数据。
- **durable 日志只追加**：不改历史 entry；删除用 tombstone，渲染时过滤（D115/D116）。
- **结构化字段优先**：前端不许用正则从文本推断“发给谁 / 是什么消息”。
- **拿执行会话走 `executionConversationId(task)`**；`conversationId` 永远是执行方 DM（D131）。
- **新增设置 = `SETTINGS` 注册表加一条 spec**（`src/domain/settings.ts`）。
- 详细约定：`docs/architecture/data-model.md`、`docs/architecture/backend-structure.md`、`docs/architecture/collab.md`。

## 6. 最致命的 5 个坑（全表见 `docs/architecture/pitfalls.md`）

| 坑 | 处理 |
|---|---|
| 开发实例指到生产端口 / 数据 | 显式 `PI_BOT_PORT` + 独立 `PI_BOT_DATA`；前端 dev 设 `VITE_API_TARGET` |
| `npm install` 刷脏 lockfile | 一律 `npm ci`；增删依赖才 `npm install <pkg>` 并提交 lock |
| 共用工作区装依赖打断别人的测试 | 只在自己 worktree 装 |
| 出站文件走 `storeAttachments` | 出站只用 `send_file`（`app.bot-file` 只显示 write） |
| uploads 文件名当可信输入 | 一律随机 storedName（`randomStoredName`） |

## 7. 文档

- 地图与“改了什么更新哪份”：`docs/README.md`。
- 定下会影响实现的决策：同 PR 新建 `docs/decisions/D<号>-<slug>.md` 并更新 `docs/decisions/INDEX.md`（规则见 INDEX 顶部）。
- 改了行为：同 PR 更新 `docs/architecture/` 对应文件。
````

## 附录 B · `AGENTS.local.example.md` 草稿（入库模板）

````markdown
# AGENTS.local.md（本部署专用，不入库）

> 复制为仓库根的 `AGENTS.local.md` 后填写。本文件已在 `.gitignore` 中。事实以本文件为准，红线以 AGENTS.md 为准。

## 生产实例
- 机器：`<prod-host>`（`<prod-ip-or-dns>`）
- 端口：`<prod-port>`（默认 3210）
- 代码目录：`<prod-code-dir>`　数据目录（PI_BOT_DATA）：`<prod-data-dir>`
- 进程托管：`<systemd 单元名 / launchd / 其他>`
- 升级方式与负责人：`<谁>` 通过 `<网页 UI / pi-bot update>` 执行；Agent 不得升级/重启

## 开发 / QA 实例
- 机器：`<dev-host>`　共用工作区：`<shared-workspace-dir>`（只读使用）
- worktree 根目录：`<worktree-root>`
- 端口分配：`<常驻 dev 端口>`；临时实例用 `<端口段，如 3400+>`
- 开发数据目录：`<dev-data-dir>`（绝不从生产复制）

## 禁止连接的主机
- `<host-a>`：`<原因>`
- 未列出的 `~/.ssh/config` 主机：`<默认禁止 / 允许>`

## 临时文件
- 位置：`<scratch/ 或 /tmp/...>`

## 本机特有的坑
- `<可选>`
````

## 附录 C · 本部署的 `AGENTS.local.md` 建议内容

> **不入库**：本部署的具体值（生产机器名与地址、开发/QA 机器、升级方式）按“仓库文档不写个人部署信息”的要求，**没有写进本文件**，已在 PR 之外单独交给用户；用户落地时按附录 B 模板自行创建 `AGENTS.local.md`。r1：生产实例的代码/数据目录和临时文件位置也已确认（C6-1），具体值同样只交给用户，没有写进入库文件。

