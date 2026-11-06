# Pi-Bot 架构审查与重构方案

> 目标定位：**类 Grok Bot 的个人 Bot 平台**。Bot 是一等公民，能干工程也能干日常事务；多个 Bot 可以组队协作；你主要和"负责人 Bot"对话。

---

## 0. 一句话结论

当前代码本质上是一个 **"项目管理工具 + 三个写死角色"**，而不是 **"Bot 平台"**。核心问题有三个：

1. **以 Project 为根**：Bot、消息、任务、会话、工具权限全部挂在 `projectId` 下，Bot 不是一等公民。
2. **委派是"发射后不管"**：没有取消/改口/插话能力，结果也**根本没回到 PM 的上下文里**，PM 无法统筹。
3. **配置三处来源**：`DEFAULT_BOTS`（代码）、`bots.json`、`projects.json.roles` 三份，互相覆盖。

好消息：你已经装了的 `@earendil-works/pi-durable` **原生就解决了问题 2/3 的大部分**（收件箱 + steer/followUp/abort + 子会话 + 持久化任务 + Extension），只是现在没用上。

---

## 1. 现状问题清单（按严重程度）

| # | 问题 | 位置 | 影响 |
|---|---|---|---|
| P0 | 同一个 Bot 的用户对话和后台任务**共用一个 session**，Bot 忙时再 `prompt()` 会直接抛错（pi 文档：*throws if streaming and no streamingBehavior*） | [agent-team.ts:L113-L121](file:///Users/duwei/MyProject/pi-bot/src/agent-team.ts#L113-L121), [L290](file:///Users/duwei/MyProject/pi-bot/src/agent-team.ts#L290), [L420](file:///Users/duwei/MyProject/pi-bot/src/agent-team.ts#L420) | PM 连派两个任务给 Dev、或你在 Dev 干活时找它说话 → 报错/错乱 |
| P0 | 任务完成报告只存进 `messages.json` 和推给前端，**没有投递进 PM 的会话** | [agent-team.ts:L434-L458](file:///Users/duwei/MyProject/pi-bot/src/agent-team.ts#L434-L458) | PM 根本不知道 Dev 干完了，"统筹汇报"无从谈起 |
| P0 | 没有 `cancel / steer / update` 能力；任务开始后只能等它跑完 | [tools/index.ts:L224-L259](file:///Users/duwei/MyProject/pi-bot/src/tools/index.ts#L224-L259) | 正是你吐槽 Hermes 的那个体验 |
| P1 | `delegate_task` 目标被硬编码成 `dev`/`tester` 二选一 | [tools/index.ts:L242](file:///Users/duwei/MyProject/pi-bot/src/tools/index.ts#L242) | VPS、小主机、安全审计员永远收不到任务 |
| P1 | sessionKey 包含 `modelId + thinkingLevel`，换模型 = 新会话 | [agent-team.ts:L113](file:///Users/duwei/MyProject/pi-bot/src/agent-team.ts#L113) | 临时切模型后上下文"失忆" |
| P1 | HTTP `POST /messages` 同步 `await` 整个 Agent 运行 | [server.ts:L144](file:///Users/duwei/MyProject/pi-bot/src/server.ts#L144) | 长任务时请求挂几分钟，超时/重复提交 |
| P1 | 任务状态在内存 `runningTasks` 里，重启即丢；JSON 整文件重写 | [agent-team.ts:L27](file:///Users/duwei/MyProject/pi-bot/src/agent-team.ts#L27), `storage.ts` | 不可恢复、并发写有风险 |
| P2 | 工具是 if 链硬编码，没有插件概念 | [agent-team.ts:L126-L161](file:///Users/duwei/MyProject/pi-bot/src/agent-team.ts#L126-L161) | 加一个工具要改 coordinator |
| P2 | `resolveSafePath` 实际不限制（绝对路径、`..` 都放行），README 却宣称"严格锁定" | [tools/index.ts:L10-L12](file:///Users/duwei/MyProject/pi-bot/src/tools/index.ts#L10-L12) | 文档与实现不符，安全错觉 |
| P2 | `web_search` 是假数据桩 | [tools/index.ts:L201-L222](file:///Users/duwei/MyProject/pi-bot/src/tools/index.ts#L201-L222) | Bot 会基于假结果胡说 |
| P2 | 模型选择里写死了 magpie/deepseek/GLM 启发式 | [model-runtime.ts:L58-L95](file:///Users/duwei/MyProject/pi-bot/src/model-runtime.ts#L58-L95) | 换环境就失效 |

---

## 2. 问题 1：去掉"项目"概念 —— 新领域模型

**同意你的判断。** 但"服务 A 项目"这个诉求是真实的，所以不是删掉，而是**拆解降级**为两个独立、可选的概念：

| 新概念 | 含义 | 是否必需 |
|---|---|---|
| **Bot** | 一等公民。有身份、人设、模型、插件、记忆、家目录 | ✅ |
| **Thread（会话）** | 你与 Bot（或 Bot 与 Bot）之间的一条对话线 | ✅ |
| **Team（团队）** | 一组 Bot + 共享简报 + 共享记忆 + 共享任务板。"你们都服务 A 项目" = 建一个 Team | ❌ 可选 |
| **Workspace（工作区）** | 一个被"挂载"的目录资源（代码仓库、笔记库…），可挂到 Bot 或 Team 上 | ❌ 可选 |
| **Task（任务）** | Bot 之间委派的工作单元，有 ID、状态、可取消/可改 | 协作时产生 |

```mermaid
erDiagram
    BOT ||--o{ THREAD : "participates"
    BOT }o--o| TEAM : "member of (at most one)"
    TEAM ||--o| WORKSPACE : "mounts (optional)"
    BOT ||--o| WORKSPACE : "default mount (optional)"
    TEAM ||--o{ TASK : "board"
    BOT ||--o{ TASK : "assignee"
    TASK ||--|| THREAD : "runs in its own thread"
    BOT ||--o{ PLUGIN_BINDING : "enabled plugins"
    TEAM ||--o{ PLUGIN_BINDING : "enabled plugins"
```

两个场景对照：

- **日常事务**：你直接 DM「生活助理 Bot」，没有 Team，没有 Workspace（默认 cwd = Bot 自己的家目录 `data/bots/<id>/home`）。
- **A 项目**：建 Team「A 项目」，挂载 Workspace `~/code/A`，成员 = PM(lead) / Dev / Tester，写一份 `TEAM.md` 简报。你只和 PM 对话；PM 在 Team 范围内派活。

> [!NOTE]
> Team 的 `lead` 字段决定"谁是你的默认对话对象、谁有派活权限、谁写团队记忆"。这就把 "PM 统筹" 从 prompt 约定变成了数据模型约束。

---

## 3. 问题 2：Bot 间通信 —— 从"队列"改为"Actor + 收件箱 + 每任务独立线程"

### 3.1 你遇到的 Hermes 问题的本质

Hermes 的问题是 **"每个 Bot 一个串行 FIFO 队列 + 消息只在当前任务跑完后才被读取"**。所以"改口"消息排在旧任务后面，等它读到时，旧任务已经做完了。

### 3.2 正确的模型（业界做法：Actor 模型 + 可抢占收件箱）

三条原则：

1. **Bot 之间永远异步**：没有任何 Bot 会同步阻塞等另一个 Bot（从根上杜绝 A 等 B、B 等 A 的死锁）。结果以**消息**的形式回流。
2. **每个任务一条独立线程**：Dev 的"主线程"用于聊天；每个被派的任务在 Dev 名下开一条**子线程**运行。于是：
   - 改口 = 往**那条任务线程** `steer`（在下一个工具调用边界注入，不等任务跑完）
   - 取消 = `abort` 那条任务线程（立即停止，已排队的输入撤回）
   - Dev 同时接 2 个任务也不会互相卡（可配并发上限）
3. **消息有投递语义**，而不是只有一种"排队"：

| 投递模式 | 语义 | 典型用途 |
|---|---|---|
| `steer` | 当前工具轮结束后立即插入正在运行的工作 | "改用 pnpm"、"先别动 server.ts" |
| `followUp` | 当前运行结束后再处理 | "做完顺便跑一下测试" |
| `interrupt` | abort 当前运行 + 立刻用新消息开始 | "停！需求变了" |
| `write` | 只写入记录，不触发模型 | 旁听、通知、审计 |

### 3.3 PM 需要的协作工具（替换现有 `delegate_task`）

| 工具 | 说明 |
|---|---|
| `assign_task(to, title, spec, priority?)` | 创建任务 + 在目标 Bot 名下开任务线程，立即返回 taskId |
| `message_task(taskId, text, mode=steer\|followUp)` | 对进行中的任务改口/补充 |
| `cancel_task(taskId, reason)` | 立即中止 |
| `list_tasks(filter)` / `get_task(taskId)` | 看板查询（含最近日志、进度） |
| `send_message(botId, text, mode)` | 非任务类的 Bot 间沟通 |
| `report_to_user(text, level)` | PM 主动汇报（可配推送通道） |

**结果回流**：任务结束时，系统自动向**委派者的主线程**投递一条 `followUp` 输入（`[任务 #123 完成] 摘要…`）。PM 空闲则立即被唤醒处理并向你汇报；PM 正在和你聊则排在本轮之后。—— 这是现在最缺的一环。

### 3.4 时序示例：你"改主意"的场景

```mermaid
sequenceDiagram
    participant U as 你
    participant PM as PM 主线程
    participant T as Dev 任务线程 #42
    U->>PM: 帮 A 加登录功能
    PM->>T: assign_task(dev, "登录", spec)
    PM-->>U: 已派给 Dev (#42)
    Note over T: 运行中: 读代码/改文件...
    U->>PM: 等等，改成 OAuth，不要密码登录
    PM->>T: message_task(#42, "改为 OAuth", steer)
    Note over T: 当前工具调用结束后立即看到新指令
    T-->>PM: followUp: #42 完成 (OAuth 版)
    PM-->>U: 汇报结果
```

### 3.5 防失控护栏（多 Bot 系统必备）

- **跳数/深度上限**：任务链 PM→Dev→Tester→… 最多 N 层，防止 Bot 互相踢皮球。
- **预算**：每任务 `maxTurns` + token/费用上限 + 超时；超限自动 `unanswered` 回报给委派者。
- **并发上限**：每 Bot、每 Workspace 的并行任务数；同一 Workspace 写操作可选 git worktree 隔离（Dev 并行改同一仓库时）。
- **心跳**：任务线程定期更新 `progress`，PM `get_task` 能看到"卡在哪"。

### 3.6 技术落地：直接用 `pi-durable`

你已经依赖的 `@earendil-works/pi-durable` 提供的正是这套语义（README 原文能力）：

| 需求 | pi-durable 能力 |
|---|---|
| 收件箱 / steer / followUp / reject | `conversation.submit({ whenBusy: "steer" \| ... })` |
| 取消 | `conversation.abort()`、`submission.abort()` |
| 每任务子线程 | 由 task 拥有的子 conversation（`ownership: { kind: "task" }`） |
| 不被父级 Esc 波及的长期子 Agent | `background: true` 任务；官方示例 `22-subagent-background`："spawn / message(steer 或 followUp) / wait / stop / list，完成后作为 followUp 回投父会话" |
| 重启可恢复 | 持久化存储（SQLite/JSONL），`replay: "safe"` 工具 |
| 任务看板 | `harness.watchTaskGraph()` |
| 上下文压缩 | 内置 compaction |

> [!IMPORTANT]
> **已确定**：运行时从 `pi-coding-agent` 的 `AgentSession`（面向单人 CLI）迁移到 `pi-durable` 的 `Harness`（面向多会话、持久化服务端）。先做 1–2 天 PoC 验证示例 22 的模式（`node_modules` 里没带 test/examples，需要从上游仓库看源码）。

---

## 4. 问题 3：全局插件系统

### 4.1 插件的定义

**插件 = 一组能力的打包单元**，对齐 pi-durable 的 `defineExtension`：

```
Plugin {
  id, version, description
  tools[]        // 工具
  sections[]     // 注入系统提示的片段（如 todo 使用说明）
  hooks[]        // beforeTool / afterRun / beforeRequest ...（审批、审计、自动跑测试）
  tasks[]        // 后台持久任务（定时、提醒）
  skills[]       // SKILL.md 程序性知识（兼容 Agent Skills 规范）
  configSchema   // 插件自身配置
  permissions    // 声明需要的权限：fs:read / fs:write / shell / network / messaging
}
```

### 4.2 启用作用域（你要的"全局开 / 部分开"）

解析顺序（后者覆盖前者）：

```
全局默认 (global) → Team 级 → Bot 级 → (单次消息临时覆盖，不落盘)
```

```jsonc
// data/plugins.json
{
  "todo":        { "scope": "global" },                       // 所有 Bot
  "memory":      { "scope": "global" },
  "team-comm":   { "scope": "global" },                       // 协作工具，非 lead 只有 send_message/report
  "coding":      { "scope": "selected", "bots": ["dev", "tester"] },
  "shell":       { "scope": "selected", "bots": ["dev", "vps", "minihost"], "config": { "timeoutSec": 600 } },
  "web":         { "scope": "global", "deny": ["tester"] },
  "mcp:github":  { "scope": "selected", "teams": ["team-a"] }
}
```

运行时：解析出某 Bot 的有效插件集 → `conversation.configure({ extensions: [...] })`。pi-durable 本身就支持按会话选择 extension，且"会话里只存插件名"，卸载插件后旧会话自动降级，不会崩。

### 4.3 内置插件清单（建议）

| 插件 | 内容 | 备注 |
|---|---|---|
| `core-fs` | read / write / edit / list | 用 `pi-durable/tools` 的 `CodingTools`，路径受 Workspace 约束 |
| `shell` | bash | `beforeTool` hook 做危险命令审批 |
| `web` | 真实搜索 + fetch | 替换假桩 |
| `todo` | todo_write / todo_read，状态存会话文档，UI 展示 | 类 pi / Claude Code TodoWrite |
| `team-comm` | 3.3 节的协作工具 | 按 lead/member 区分可见工具 |
| `memory` | 第 6 节的记忆工具 | |
| `scheduler` | 定时/提醒/周期任务 | 日常事务必备（"每天早上汇总…"） |
| `mcp` | 桥接任意 MCP Server | 你已装 `pi-mcp` |
| `skills` | 加载 `SKILL.md` 目录 | 与 Claude/Hermes/AGENTS 生态兼容 |

> [!TIP]
> 权限（permissions）和插件分开声明：插件说"我需要 shell"，安全策略（见 4.4）说"允许/需审批/禁止"。这样"安全审计员能读不能写"是策略，而不是靠"不给它装 write 工具"。

### 4.4 安全策略（已定：全局设置 + 单 Bot 覆盖）

**能力 × 决策** 的矩阵，每个格子取值 `allow` / `ask` / `deny`：

| 能力 | 说明 |
|---|---|
| `fs.read.inside` / `fs.read.outside` | 读 Workspace（或 Bot 家目录）内 / 外的文件 |
| `fs.write.inside` / `fs.write.outside` | 写 Workspace 内 / 外的文件 |
| `shell` | 执行命令（cwd 固定为当前 Workspace） |
| `shell.dangerous` | 命中危险规则的命令：`rm -rf`、`sudo`、`git push --force`、`docker rm`、改系统配置等（规则可编辑） |
| `network` | 网络访问类工具（web、fetch、MCP 远端） |
| `bot.message` | 给其他 Bot 发消息 / 派任务 |
| `memory.write.user` | 写全局 `USER.md`（所有预设默认 `allow`） |

**解析链**（只有两层，后者覆盖前者，未设置的项继承）：

```
全局策略 (data/security.yaml)  →  Bot 覆盖 (bot.yaml 的 security 段)
```

```yaml
# data/security.yaml —— 全局默认
preset: standard            # strict | standard | open，下面的项在 preset 之上覆盖
rules:
  fs.read.outside: ask
  fs.write.outside: deny
  shell.dangerous: ask
dangerousPatterns:
  - "rm -rf"
  - "sudo "
  - "git push --force"
askTimeoutSec: 600          # 审批超时按 deny 处理
```

```yaml
# data/bots/vps/bot.yaml —— 运维 Bot 放开 shell，但危险命令仍需确认
security:
  rules:
    fs.write.outside: allow
    shell.dangerous: ask
```

三个预设方便一键切换：

| 预设 | 内部读写 | 外部读 | 外部写 | shell | 危险命令 | 网络 |
|---|---|---|---|---|---|---|
| `strict` | allow | ask | deny | ask | deny | ask |
| `standard`（默认） | allow | ask | deny | allow | ask | allow |
| `open` | allow | allow | allow | allow | ask | allow |

**执行机制**

- 在插件层统一拦截：`security` 作为一个**始终加载、不可禁用**的系统插件，用 pi-durable 的 `beforeTool` hook 判定，所有工具（含第三方插件、MCP）都要经过它；工具自己不再做路径判断。
- 路径判定用 `realpath` 规范化后比较，杜绝 `..`、符号链接绕过（修复现在 `resolveSafePath` 的问题）。
- `ask` 的流程：工具调用挂起 → 产生一条"待审批"事件推到 UI（显示 Bot、工具、参数、所在任务）→ 你点允许 / 拒绝 / 「本次会话总是允许」→ 继续或返回拒绝结果给模型。审批期间该任务线程是挂起状态，**不影响其他 Bot 和其他线程**。
- 子线程继承委派者所在 Bot 的策略吗？**不继承**：任务在执行者名下运行，按执行者的策略判定（PM 无写权限不代表 Dev 也不能写）。
- 所有 `ask`/`deny` 决策写入审计日志，可在 UI 查看。

> [!NOTE]
> `ask` 挂起等待的具体实现（hook 内等待 vs. 包装工具 `wraps` 内做持久化等待）需要在 Phase 2 的 pi-durable PoC 中一并验证，目标是服务重启后待审批项不丢失。

---

## 5. 问题 4：Bot Profile 怎么组织

**现在**：是"有独立 profile"，但有三处来源 + 项目级 roles 覆盖，属于反模式。

**推荐：每个 Bot 一个家目录（Hermes profiles / OpenClaw agents 的通行做法），单一事实来源，文件可读可 git。**

```
data/
├── USER.md                      # 关于"你"的全局画像，所有 Bot 共享（记忆 L1）
├── plugins.json                 # 插件全局作用域配置
├── security.yaml                # 全局安全策略（Bot 可在 bot.yaml 覆盖）
├── templates/                   # 用户模板（内置模板随代码发布在 src/templates/，只读）
│   ├── bots/<name>/ { bot.yaml, SOUL.md }
│   └── teams/<name>/ { team.yaml, TEAM.md }   # 团队模板 = 一组 Bot 模板 + 简报骨架
├── bots/
│   └── <botId>/
│       ├── bot.yaml             # 身份/外观/模型/thinking/插件/权限/默认workspace
│       ├── SOUL.md              # 人设与工作方式（系统提示主体）
│       ├── memory/
│       │   ├── MEMORY.md        # Bot 自己的核心记忆（有上限）
│       │   └── *.md             # 主题记忆文件（按需读取）
│       ├── skills/              # Bot 私有技能
│       └── home/                # 无 workspace 时的默认 cwd
├── teams/
│   └── <teamId>/
│       ├── team.yaml            # 成员、lead、挂载的 workspace、团队插件
│       ├── TEAM.md              # 团队简报："你们都服务 A 项目，目标是…"
│       └── memory/MEMORY.md     # 团队共享记忆（lead 维护）
└── runtime.db                   # pi-durable 会话/任务/收件箱 + 消息 FTS 索引（SQLite）
```

**配置分层**（只有这一条覆盖链）：

```
全局默认 → bot.yaml（由模板/克隆生成后独立） → team.yaml（团队级插件、Workspace、简报） → 单次消息临时参数
```

**系统提示组装顺序**（每次新会话冻结一次，利于 prompt cache）：

```
SOUL.md → USER.md → Bot MEMORY.md → (若在 Team) TEAM.md + Team MEMORY.md
→ (若挂载 Workspace) AGENTS.md / CLAUDE.md → 已启用插件的 sections → 技能索引
```

**Bot 与 Team 的关系（已定：一个 Bot 最多属于一个 Team）**

- 每个 Bot 要么是**独立 Bot**（不属于任何 Team，干日常事务），要么**只属于一个 Team**。不支持同一个 Bot 加入多个 Team。
- 想要"A 项目一个 Dev、B 项目一个 Dev"，就从**模板创建**或**克隆**出两个 Bot。
- 好处：线程、记忆、Workspace 都只有一个归属，不需要 `(bot, team)` 这类组合作用域，实现和心智模型都简单。
- 团队内的 Bot 你仍然可以直接对话（例如绕过 PM 直接问 Dev），对话发生在该 Team 的上下文里。
- Bot 可以**移出 / 转入**另一个 Team（同一时刻仍只有一个），它的个人记忆跟着 Bot 走，原 Team 的团队记忆留在原 Team。

**Bot 模板与克隆**

| 能力 | 说明 |
|---|---|
| 内置模板 | 随代码发布、只读：PM、Dev、Tester、Reviewer、运维、生活助理、研究员……每个模板 = `bot.yaml` + `SOUL.md` + 推荐插件/安全设置 |
| 用户模板 | 任意 Bot 可「另存为模板」，保存在 `data/templates/` |
| 从模板创建 | 选模板 → 填名字 → 可选直接加入某个 Team |
| 克隆 | 复制现有 Bot 的配置与人设；**可选**复制个人记忆、技能；对话线程和任务从不复制 |
| 从模板建团队 | 团队模板 = 一组 Bot 模板 + `TEAM.md` 骨架，例如「软件项目：PM + Dev + Tester」一键创建 |

---

## 6. 问题 5：记忆系统 —— 分层、文件优先、可插拔

业界已验证的方案可以收敛为下面这套，**基本就是 Hermes + Claude Code 的并集**：

| 层 | 内容 | 来源/参照 | 何时进入上下文 | 谁写 |
|---|---|---|---|---|
| **L0 指令** | `AGENTS.md`/`CLAUDE.md`、`TEAM.md`、`SOUL.md` | AGENTS.md 标准、Claude Code `CLAUDE.md` | 会话开始，全文 | 人 |
| **L1 核心记忆** | `USER.md`（你）、Bot `MEMORY.md`、Team `MEMORY.md` | Hermes `MEMORY.md`/`USER.md`（有字符上限）、Claude Code auto memory（`MEMORY.md` 索引 ~200 行） | 会话开始，**冻结快照** | Agent 通过 `memory` 工具 |
| **L2 回忆检索** | 所有历史会话/任务的全文检索 | Hermes `session_search`（SQLite FTS5 + BM25） | 按需，工具调用 | 自动索引 |
| **L3 主题档案** | `memory/*.md` 细分主题文件，由 `MEMORY.md` 索引 | Claude Code auto memory、Claude API Memory Tool（`/memories` 目录 + view/create/str_replace/insert/delete/rename） | 按需读取 | Agent |
| **L4 程序性记忆** | 技能 `SKILL.md` | Hermes 自建技能、Agent Skills 规范 | 只注入索引，按需加载正文 | Agent/人 |
| **扩展** | 外部 Provider（mem0 / Honcho / Letta / Zep…） | Hermes `MemoryProvider` 接口 | prefetch/sync | Provider |

### 关键设计点

1. **有上限 + 溢出报错**（Hermes 做法）：L1 写超限时返回错误，逼 Agent 当场合并/删减，而不是无限膨胀。
2. **冻结快照**：L1 在会话开始注入，中途写入只落盘、下次会话生效 → 系统提示稳定，prompt cache 命中率高。
3. **作用域与权限**：
   - `USER.md`：所有 Bot 可读可写，默认无需确认（所有改动进审计历史、可撤销）。
   - Team `MEMORY.md`：成员可读，**lead（PM）写**，其他成员通过 `propose_memory` 提交给 PM。
   - Bot `MEMORY.md`：自己读写。
4. **工具接口**：`memory(action=add|replace|remove|view, scope=user|bot|team, ...)` + `memory_search(query, scope)`（L2+L3）。采用 Claude Memory Tool 那套文件命令语义，模型熟悉度最高。
5. **巩固（consolidation）**：用 pi-durable 的 `afterRun` hook 或 `scheduler` 插件，在会话结束/每日定时让 Bot 回顾并整理记忆（去重、过期、合并）。
6. **Provider 接口先留好，不急着上向量库**：`interface MemoryProvider { prefetch(turn); sync(turn); onWrite(entry) }`。文件 + FTS5 对个人场景足够，可审计、可 `grep`、可 git。

> [!WARNING]
> 不建议一开始就上"自动抽取 + 向量库"（mem0 风格）作为主记忆：不可审计、容易记错事实、难以纠正。把它作为可选 Provider 放在 L2 之后即可。

**记忆系统本身就是一个插件**（`memory`），与第 4 节统一，可全局开或对部分 Bot 关闭。

---

## 7. 目标架构总览

```mermaid
flowchart TD
    subgraph Clients["接入层"]
        Web["Web UI (唯一入口)"]
    end

    subgraph Gateway["网关层 (Hono)"]
        API["REST: 提交即返回 submissionId"]
        SSE["SSE: 会话/任务/审批事件"]
    end

    subgraph Core["核心域"]
        Registry["Bot / Team / Workspace 注册表"]
        Router["消息路由 (DM / Team / 任务线程)"]
        Policy["安全策略: 全局 + Bot 覆盖 / 审批 / 预算 / 跳数"]
        PluginMgr["插件管理: 作用域解析"]
    end

    subgraph Runtime["运行时 (pi-durable Harness)"]
        Conv["Conversations: 主线程 + 任务子线程"]
        Inbox["Inbox: steer / followUp / abort"]
        Tasks["持久化任务图"]
    end

    subgraph Plugins["插件"]
        P1["core-fs / shell / web"]
        P2["team-comm"]
        P3["todo / scheduler"]
        P4["memory"]
        P5["mcp / skills"]
    end

    Store[("runtime.db (SQLite) + data/ 文件")]

    Web --> API
    API --> Router
    SSE --> Conv
    Router --> Registry
    Router --> Inbox
    PluginMgr --> Conv
    Policy --> Conv
    Inbox --> Conv
    Conv --> Tasks
    Conv --> Plugins
    Runtime --> Store
    Registry --> Store
```

---

## 8. 迁移路线

既然已确定迁移到 pi-durable，**不再在旧的 `AgentSession` 架构上做止血修补**，直接 PoC → 重建。旧代码保留到 Phase 2 结束后删除。

| 阶段 | 内容 | 产出 | 估时 |
|---|---|---|---|
| **Phase 0 PoC** | 独立脚本验证 pi-durable：① 现有模型配置（`~/.pi/agent/models.json` / magpie）能否接入 `Models`；② 后台子线程 spawn / steer / abort；③ 子线程结果以 `followUp` 回投父线程；④ `ask` 审批挂起 + 重启后恢复；⑤ SQLite 存储与 `watchTaskGraph` | 可行性结论 + 关键代码样板 | 1–2 天 |
| **Phase 1 领域模型 + 存储** | Bot/Team/Workspace/Thread/Task（Bot ↔ Team 至多一对一）；家目录结构；配置单一来源；内置 Bot/团队模板 + 克隆；`runtime.db`；旧 `data/` 迁移脚本 | 新数据层 | 3–4 天 |
| **Phase 2 运行时 + 协作** | Harness 接管所有会话；任务子线程；`team-comm` 工具；护栏（跳数/预算/并发）；API 改为提交即返回 + SSE | 解决"卡死/改口" | 4–6 天 |
| **Phase 3 插件 + 安全** | 插件注册表与作用域解析；`security` 系统插件（全局 + Bot 覆盖、审批 UI、审计日志）；内置 core-fs / shell / web / todo | 全局/部分启用、可控权限 | 3–5 天 |
| **Phase 4 记忆** | L0–L2（文件 + 冻结快照 + FTS5），L3/L4 跟进；Provider 接口 | 跨会话记忆 | 3–5 天 |
| **Phase 5 扩展** | scheduler（定时/提醒）、MCP、技能、外部记忆 Provider | 日常事务场景 | 按需 |

> [!NOTE]
> 不接入 IM 通道（飞书/Telegram 等），Web UI 是唯一入口。网关层仍保持"提交即返回 + SSE 订阅"的形态，未来若改主意，加通道只是新增一个接入适配器。

---

## 9. 已确认的决策

| # | 决策 | 结论 | 影响章节 |
|---|---|---|---|
| 1 | 运行时 | **迁移到 `pi-durable`** | §3.6、§8 |
| 2 | Bot 与 Team 关系 | **一个 Bot 最多属于一个 Team**；多项目同角色通过内置/用户模板创建或克隆实现 | §5 |
| 3 | IM 通道 | **不接入**，仅 Web UI | §7、§8 |
| 4 | 安全边界 | **全局策略 + 单 Bot 覆盖**，`allow/ask/deny` 矩阵 + 三个预设 | §4.4 |

## 10. 下一步

开始 **Phase 0 PoC**：在 `scratch/` 下写独立验证脚本，不动现有代码，产出一份 PoC 结论（哪些能力原生满足、哪些需要自建），再进入 Phase 1。
