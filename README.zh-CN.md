# Pi-Bot

[English](README.md) · **简体中文**

一个自托管的智能体平台：在你自己的机器上运行一支长期在线的 AI 小队。

Pi-Bot 不是又一个套着系统提示词的聊天窗口。每个智能体（**Bot**）都拥有独立的人设、记忆、技能、模型和工作区，你可以让多个 Bot 并行工作：把任务派给某个 Bot，把耗时工作拆进私有分身，或者在一个 Bot 思考时继续和另一个对话。所有执行都运行在持久化运行时之上，进程重启不会丢失进行中的任务、待审批的请求或执行到一半的工具调用。

基于 [Pi 智能体生态](https://github.com/earendil-works/pi)（`@earendil-works/pi-*`）、[Hono](https://hono.dev) 与 SQLite 构建。运行在 Node.js 上，所有状态保存在单个本地数据目录中，提供移动优先的 Web UI 与轻量的 CLI。

![Pi-Bot 对话界面：左侧 Bot 列表，中间对话](docs/images/chat.png)

*截图来自干净的演示工作区。*

---

## 为什么再造一个智能体界面

多数「AI 聊天」项目围绕一个助手和多条对话展开；Pi-Bot 围绕的是长期存在、彼此协作的智能体团队。

- **Bot 是一等公民，而不是聊天线程。** 每个 Bot 都拥有独立的人设（`SOUL.md`）、记忆、技能、主模型与可选备用模型，以及隔离的工作区目录。你可以对 Bot 分组、置顶，并各自保持独立对话。
- **任务不卡在当前对话里。** `assign_task` 把任务派给另一个 Bot 后立刻返回；任务在独立会话中执行，在看板上生成一张卡片，完成后自动回报。执行过程中可以随时补充说明、打断，或单独停掉某个任务。`spawn_subagent` 则将当前 Bot 拆成私有分身，并可单独指定模型与思考等级。
- **持久化内建于运行时，而非事后补丁。** 消息、轮次、工具调用、审批、定时任务与交付回执全部作为记录存放在 SQLite 中，由 `pi-durable` 运行时统一管理。进程重启后，在途工作会从数据库对账恢复，而不是凭空消失。
- **三层记忆体系。** 全局共享与按 Bot 隔离的事实（`USER.md`、`MEMORY.md`）、跨全部历史会话的全文检索（SQLite FTS5），以及由 Bot 写入并在后台自动提炼的专题笔记与每日日志（`journal/YYYY-MM-DD.md`）。
- **工具能力延伸到浏览器之外。** 通过 SSH 接入的共享远程机器池、MCP 服务、用于脚本编排的 QuickJS 沙箱（`codemode`）、通过 ACP 接入的外部编码智能体，以及支持自定义工具与 UI 卡片的扩展系统。

---

## 快速开始

### 1. 前置要求

| 要求 | 说明 |
|---|---|
| **Node.js 24（LTS）或更新** | 推荐使用（`v24.x`+）；CI 与发版均运行在 24.x（`npm run bot doctor` 校验 `>= 22.19.0`，更低版本未经测试）。 |
| **npm** | 随 Node.js 自带（`npm -v` 可验证）。 |
| **git** | 用于克隆仓库与 CLI 自更新（`git --version` 可验证）。 |
| **macOS 或 Linux** | `x64` 或 `arm64`。Windows 未经测试。 |
| **模型访问凭据** | 至少需要一个 API Key（OpenAI、Anthropic、DeepSeek、Gemini 等）、本地 OpenAI 兼容端点（Ollama、vLLM），或已支持的订阅/OAuth 账号。 |

```bash
node -v      # 建议 v24.x 或更新
git --version
```

其余依赖均通过 npm 安装。`sharp`（图片处理）会自动下载预编译二进制；若你的平台缺少对应预编译包，npm 会回退到本地源码编译，届时需要 C++ 编译工具链。

### 2. 克隆仓库

```bash
git clone https://github.com/xggaxlc/pi-bot.git
cd pi-bot
```

### 3. 安装依赖

先安装根目录依赖，再安装前端依赖（`web/` 拥有独立的 `package-lock.json`）：

```bash
npm ci
npm --prefix web ci
```

根目录的 `npm ci` 会执行 `postinstall` 脚本，为两个 Pi 包（`@earendil-works/pi-durable` 与 `@earendil-works/pi-env`）打补丁并校验。请勿传入 `--ignore-scripts`；若 `postinstall` 报错，说明安装未成功。

### 4. 构建前端

```bash
npm run build:web
```

该命令会把前端生产产物写入 `public/`，由后端直接托管。首次启动前必须运行，之后每次拉取涉及 `web/` 的更新后也需重新构建。

### 5. 启动服务

```bash
# 前台启动——日志直接输出到终端，按 Ctrl-C 停止
npm start
```

随后在浏览器打开 **http://localhost:3210**。首次启动时，Pi-Bot 会自动初始化 `~/.pi-bot` 并创建一个默认的 **Pi Bot**，方便你直接开始使用。

> **后台守护进程：** `npm run bot start|stop|restart|status|logs` 对接操作系统服务管理器（macOS 上为 `launchd` 服务 `com.pibot.live`，Linux 上为 `systemd --user` 服务 `pi-bot`），前提是已预先注册对应的服务单元（macOS 可运行 `bash scripts/setup-live-worktree.sh --print-plist` 输出 `launchd` plist 模板供参考配置）。首次体验或本地运行只需 `npm start`。

如果 `3210` 端口被占用，请查看下方[常见问题](#常见问题)。

### 6. 配置模型厂商

Bot 需要至少一个可用模型才能开始回复。

**通过界面配置（推荐）：**

1. 在 Web UI 中打开 **平台设置 → 模型厂商**（英文界面为 **Settings → Providers**）。
2. 点击 **添加厂商**，选择预设（OpenAI、Anthropic、DeepSeek、Gemini 等）或 **自定义端点 / Ollama**，填入 API Key 后保存；支持的订阅或 OAuth 账号也可以在同一页面顶部直接登录授权。
3. 内置预设会自动带出模型目录；点击厂商卡片上的 **刷新模型**（自定义端点里为 **从接口拉取模型**）即可从服务端拉取模型列表。配置保存后热加载生效，无需重启。

**手动编辑 `models.json`：**

Pi-Bot 默认读取 `~/.pi/agent/models.json`（可通过 `PI_MODELS_PATH` 覆盖）。OpenAI 与 Anthropic 的最小配置示例：

```json
{
  "providers": {
    "openai": {
      "name": "OpenAI",
      "api": "openai-responses",
      "apiKey": "sk-...",
      "baseUrl": "https://api.openai.com/v1",
      "models": [
        { "id": "gpt-5", "name": "GPT-5", "contextWindow": 400000, "reasoning": true }
      ]
    },
    "anthropic": {
      "name": "Anthropic",
      "api": "anthropic-messages",
      "apiKey": "sk-ant-...",
      "baseUrl": "https://api.anthropic.com",
      "models": [
        { "id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5", "contextWindow": 200000, "reasoning": true }
      ]
    }
  }
}
```

- API Key 可在 [platform.openai.com](https://platform.openai.com/api-keys) 或 [console.anthropic.com](https://console.anthropic.com/settings/keys) 获取，也支持写成 `"apiKey": "$OPENAI_API_KEY"` 引用环境变量。
- 如需接入 OpenAI 兼容网关或本地服务（Ollama、vLLM、OneAPI），将 `baseUrl` 指向对应地址并把 `"api"` 设为 `"openai-completions"`。
- `thinkingLevels` 为可选项；省略时会自动使用厂商接口上报的能力。

### 7. 最初五分钟

1. **发送第一条消息。** 在默认 **Pi Bot** 的对话输入框选择刚配好的模型，输入内容并回车。回复会流式输出，右侧检查面板会实时展示上下文用量、活动任务与运行状态。
2. **创建第二个 Bot 并尝试派活。** 点击侧栏底部的 `+`（**新建智能体**），可选模板或从空白开始，填写名称（如 `Ops Bot`）与人设（`SOUL.md`）后创建——每个 Bot 都会在 `~/.pi-bot/bots/<id>/` 下生成独立的 `SOUL.md`、`bot.yaml` 与工作区（`home/`）。接着让第一个 Bot 把活派出去，例如：*「让 Ops Bot 审一遍备份覆盖情况，然后回报」*。对话里会出现一张任务卡并自动推进完成，执行期间侧栏会把目标 Bot 标为忙碌。

![带回报的任务卡](docs/images/tasks.png)

---

## 功能

### 多智能体协作

- 每个 Bot 独立的人设（`SOUL.md`）、记忆、技能、主模型、备用模型与隔离工作区。
- 侧栏分组、置顶与未读活动提醒。
- 任务委派与实时看板：派单、补充说明、打断、单条停止或全部停止。
- 支持独立模型与思考等级的私有分身，进程重启后可恢复执行。
- 决定卡与凭据卡（`report_to_user`、`request_secret`），后台任务也能向你发起交互确认。

### 持久化运行时

- 会话、轮次、工具调用、审批与定时任务全部持久化至 SQLite（WAL 模式）。
- 基于 SSE 推送流式输出、token 用量、工具调用轨迹与活动提醒。
- 支持 cron 风格定时任务、跟进提醒以及受管的后台 shell 作业。
- 分层提示词体系带有 token 预算控制，并通过快照测试防止提示词漂移。

### 三层记忆

- **L1 事实记忆：** 所有 Bot 共享 `USER.md`，每个 Bot 拥有独立的 `MEMORY.md`。
- **L2 历史检索：** 基于 SQLite FTS5 的全量对话全文检索，支持逐条展开上下文。
- **L3 专题与日志：** `topics/*.md` 专题文档加上只追加的 `journal/YYYY-MM-DD.md` 每日日志。
- 任务结束、会话压缩或重置时在后台自动提炼，也支持界面手动整理与撤销。

### 模型与厂商

- 内置 Anthropic、OpenAI、Google、Bedrock、Azure、DeepSeek 等厂商预设，同时支持任意 OpenAI 兼容端点。
- 支持同步/刷新模型目录、按模型配置上下文窗口与思考等级。
- 支持的厂商可直接使用 OAuth/订阅登录，其余使用 API Key；密钥不落入 SQLite 数据库。
- 主模型持续失败时，可自动切换至备用模型。

### 工具与集成

- 内置编码与文件工具（`read`、`write`、`edit`、`list_dir`、`glob`、`grep`）、shell 执行、后台作业与网页抓取（`web_fetch`）。
- 远程机器池：共享 SSH 主机池、`remote_bash`、会话级远端执行、SSH 主机指纹核验与远程桌面视图（RFB/VNC）。
- 支持 MCP 服务（含 OAuth 登录；仅支持 stateless 协议的服务端可在 `mcp.json` 或界面配置中设 `protocol: "2026-07-28"`，默认 `auto` 也会在 `-32601` 时自动尝试回退）与 QuickJS `codemode` 沙箱，用于多步工具脚本编排。
- 通过 ACP 接入外部编码智能体，并提供支持自定义工具、UI 卡片与检查面板的扩展系统。
- 外部接入（MCP）：把平台作为标准 MCP 服务端（`/mcp`，基于 OAuth 2.1 + PKCE / DCR / CIMD 授权）开放给 Claude Code、Codex 等外部客户端，只暴露 `list_bots`、`get_bot`、`send_message`、`assign_task`、`get_task`、`wait_task`、`cancel_task`、`message_task` 八个工具，并支持 MCP Tasks 扩展（详见 [docs/external-mcp.md](docs/external-mcp.md)）。
- 延迟工具加载：低频工具通过 `tool_search` 按需发现，避免挤占每轮提示词上下文。

### 文件与数据

- 支持图片与文档上传；`send_file` 可将 Bot 工作区内的文件直接投递回对话。
- 每日自动备份，以及面向已删除 Bot、扩展和过期上传文件的两级回收站保留策略。
- 可选 scrypt 访问密码、按 Bot 隔离的凭据库、审计日志与定时清理任务。

### 运维管理

- 内置 CLI（`npm run bot ...`）：`start`、`stop`、`restart`、`status`、`logs`、`doctor`、`update`、`upgrade`。
- 原子化自升级流水线：检查在途任务 → 拉取代码 → 构建前端 → 重启 → `/health` 探活，失败自动回滚。
- 前端资源按内容哈希命名，更新后浏览器无需手动清缓存。

### 手机端体验

Web UI 采用移动优先设计，并可安装为 PWA：同一批 Bot 与任务看板在小屏设备上会自动适配，侧栏收进抽屉，输入框保持在单手可及位置。

<img src="docs/images/mobile.png" alt="手机上的 Pi-Bot" width="360">

---

## 配置

### 环境变量

| 变量 | 默认值 | 作用 |
|---|---|---|
| `PI_BOT_DATA` | `~/.pi-bot` | 数据目录：存放数据库、Bot、记忆、上传件、备份与回收站。 |
| `PI_BOT_PORT` | `3210` | Web UI 与 API 的 HTTP 监听端口。 |
| `PI_BOT_HOST` | 未设置（监听全部地址） | 监听地址。在命令行运行 `pi-bot` 命令时也要设置同样的值，探活才能连到服务。 |
| `PI_BOT_PASSWORD` | 未设置 | 保护 UI 与 `/api/*` 的访问密码；通过环境变量设置时界面侧只读。 |
| `PI_MODELS_PATH` | `~/.pi/agent/models.json` | 模型厂商与模型目录配置文件路径。 |

```bash
PI_BOT_DATA=/srv/pi-bot PI_BOT_PORT=3300 npm start
```

### 数据目录结构

```
~/.pi-bot/
├── bot.db  runtime.db  memory.db  kernel-plugins.db  entry-telemetry.db   # 看板 / 持久化运行时 / 记忆索引 / 内核插件 / 性能指标
├── USER.md  settings.yaml  groups.yaml  plugins.json
├── environments.yaml    # 远程机器池（0600）
├── mcp.json  acp.json   # MCP 服务与外部 ACP 智能体
├── security.yaml        # 全局安全预设
├── secrets/             # 每个 Bot 独立的凭据库（0700）
├── ssh/known_hosts      # SSH 主机指纹信任库，与个人 ~/.ssh 分离
├── bots/<id>/           # SOUL.md、bot.yaml、memory/、skills/、uploads/、home/
├── backups/  trash/     # 每日及升级归档、被删除的 Bot / 扩展与过期上传件
└── skills/  templates/  # 本实例所有 Bot 共享的技能与 Bot 模板
```

### 访问密码

默认关闭。可在 **平台设置 → 安全** 中设置，或在启动时传入 `PI_BOT_PASSWORD`。

通过界面设置的密码会以 scrypt 哈希保存在 `<数据目录>/auth.password` 中，从不存储明文。设置或修改密码后，**所有已登录的浏览器会话（包括当前会话）都会失效**。密码长度须为 8–200 个字符、首尾不能有空白，且不能以保留前缀 `scrypt$` 开头。界面不提供直接关闭密码的开关：需在宿主机取消 `PI_BOT_PASSWORD` 或删除 `<数据目录>/auth.password` 后重启服务。登录请求按真实连接 IP 限流，只有代理从回环地址接入时才会采信 `X-Forwarded-For`。

---

## 架构

```
pi-bot/
├── bin/                 # CLI 入口（pi-bot start|stop|status|logs|doctor|update|upgrade）
├── prompts/             # 提示词源文件：kernel、thread、tools、events、security、memory、budget
├── public/              # 前端构建产物（不入库，由 npm run build:web 生成）
├── src/
│   ├── cli/             # CLI 子命令、守护进程控制、升级流水线、doctor
│   ├── contracts/       # 与前端共享的 DTO（不依赖 node/hono）
│   ├── db/  domain/     # SQLite 仓储与领域模型：Bot、分组、设置、安全
│   ├── memory/          # 记忆引擎、日志、提炼、FTS5 检索索引
│   ├── plugins/         # 智能体工具：bot-comm、shell、coding、mcp、codemode、skills、remote、schedule…
│   ├── prompts/         # 提示词清单与模板渲染
│   ├── routes/          # 按域拆分的 Hono 路由（bots、threads、tasks、memory、providers…）
│   ├── runtime/         # 持久化运行时：platform、threads、work、receipts、scheduler、desktop
│   ├── security/        # 网络守卫、路径边界、风险分级
│   └── server.ts        # HTTP API、SSE 事件流、进程入口
├── web/                 # React 18 + Vite（rolldown）+ Tailwind + Radix UI
├── test/                # node:test 测试套件，含真浏览器 CDP 辅助
├── scripts/             # 构建与门禁脚本
├── kernel-plugins/  skills/  templates/   # 内置内核插件、技能与 Bot 模板
└── .github/workflows/   # CI 工作流
```

请求经 HTTP 进入 Hono 路由，再通过运行时层调度执行。持久化会话状态由运行时统一管理；前端为每个对话订阅一条 SSE 流并按条目重建界面，因此刷新页面本质上就是重新回放状态。

---

## 开发与测试

| 命令 | 作用 |
|---|---|
| `npm run dev` | 后端 watch 模式（`tsx watch`）。 |
| `npm run dev:web` | 前端的 Vite 开发服务器。 |
| `npm run build:web` | 前端生产构建，产物输出到 `public/`。 |
| `npm test` | 在隔离临时数据目录中运行全量 `node:test` 测试套件。 |
| `npm run test:unit` / `test:integration` | 按单元测试或集成测试分层运行。 |
| `npm run typecheck` | 对 `src/` 与 `test/` 执行 TypeScript 类型检查（不含 `web/`）。 |
| `npm run check:web` | 前端类型检查、隔离临时目录 Vite 构建与预压缩校验（不改写 `public/`）。 |
| `npm run lint` | `oxlint` 全仓静态扫描。 |
| `npm run check:arch` | 架构守卫：检测值循环依赖、禁止的跨层导入与单文件行数棘轮。 |
| `npm run check:deploy-facts` | 扫描跟踪文件，若出现真实主机名、个人家目录路径或私网地址则报错。 |
| `npm run check` | 运行以上全部静态检查与全量测试。提 PR 前请先通过此门禁。 |

`.github/workflows/ci.yml` 在 GitHub Actions 中运行相同的静态检查、六分片测试矩阵（`test (1/6..6/6)`）与固定名称汇总门禁 `test-gate`（`if: always()`，任一分组失败、取消或跳过都会失败；分支保护只需 `static-checks` 与 `test-gate`）。ripgrep（>= 14，固定版本并校验 SHA-256）走 `actions/cache` 缓存，不再每次 `apt-get` 现装。测试在全新空 `HOME`、独立 `PI_BOT_DATA` 与 `PI_BOT_TEST=1` 下运行；本地等价全量门禁为 `npm run check`。`scripts/release-prepare.sh` 默认按基线 master push CI 整个 run 的 `conclusion` 复用结果，仅显式 `--full-gate` 才在本机跑三条全量门禁。

其他常用命令：

```bash
npm run prompt:snapshot                 # 校验提示词黄金快照与 token 预算
npm run prompt:snapshot -- --update     # 修改提示词后重新生成快照
npm run bot doctor                      # 检查 Node.js 版本、sharp、数据目录权限与核心数据库
```

---

## 安全设计

- **运行数据与源码分离。** 运行态数据不进代码仓库；工作树存在未提交改动时，`npm run bot upgrade` 会拒绝执行。
- **本地文件最小权限。** 凭据库目录采用 `0700`、文件采用 `0600` 权限；SSH 主机信任库与个人 `~/.ssh` 完全隔离。
- **高风险命令先审批。** 涉及宿主机的工具调用需经过风险分级，并按全局或单 Bot 的审批策略放行。
- **不可信内容显式隔离。** 网页、搜索结果、MCP 输出与远程命令输出在送入模型前都会包裹不可信数据信封；HTTP 客户端默认拦截内网地址（SSRF 防护）。
- **SSH 主机指纹人工确认。** 可一键从 `~/.ssh/config` 导入主机，但首次连接必须经人核对并确认指纹后才会写入信任库。
- **文件访问边界校验。** 文件工具严格校验路径不越出指定工作区，`send_file` 在将文件投递回对话前还会复核扩展名与文件头。

完整的信任模型——保护什么、不防什么、审批策略在后台会话与定时任务里怎么生效——见 [docs/trust-model.md](docs/trust-model.md)。

发现安全问题？请在 GitHub 上提交私密安全公告（Security Advisory），勿开公开 issue。

---

## 常见问题

**端口被占用了（`EADDRINUSE`）。**
换一个端口启动：`PI_BOT_PORT=3300 npm start`。若以守护进程运行，请在服务环境（`launchd` plist 或 `systemd` unit）中配置 `PI_BOT_PORT` 后执行 `npm run bot restart`。

**`npm ci` 在 `postinstall` 或编译 `sharp` 时失败。**
确认 `node -v` 为 `v24.x`（或 `>= 22.19.0`），且不要使用 `--ignore-scripts`。`postinstall` 负责为 `@earendil-works/pi-durable` 和 `@earendil-works/pi-env` 打补丁并校验。若当前平台缺少 `sharp` 预编译包，请先安装 C++ 编译工具链（macOS 运行 `xcode-select --install`，Linux 安装 `build-essential` 与 Python）后重试 `npm ci`。

**`git pull` 之后或首次打开界面白屏。**
前端静态资源由 `public/` 提供：执行一次 `npm run build:web` 后刷新页面即可（`npm run bot upgrade` 会自动完成构建）。

**模型厂商连不通或界面里没有可用模型。**
打开 **平台设置 → 模型厂商** 点击对应厂商上的 **测试**，或检查 `~/.pi/agent/models.json`（及 `PI_MODELS_PATH`）。注意 Anthropic 的 `baseUrl` 应为 `https://api.anthropic.com`（不带 `/v1`）；OpenAI 兼容端点（Ollama、vLLM、OneAPI）请将 `"api"` 设为 `"openai-completions"`。

**从 v0.48.x 升级后找不到旧 Webhook 端点怎么办？**
自 v0.49.0 起，Webhook 收件箱已迁为默认停用的内置内核插件 `webhooks`（独立存储于 `plugin-data/webhooks/webhooks.db` 与 `secrets/plugins/webhooks.json`）。在界面启用插件（若升级前已启用则在首次启动时自动触发）：当 `webhooks.db` 内尚无端点且核心 `bot.db` 仍存在非空旧 `webhook_endpoints` 表时，插件会执行一次幂等迁移：
- 将旧端点逐条迁入 `webhooks.db`（保留 ID、所属 Bot、名称、来源、启用状态、时间戳、`last_event_at`、`secret_hash` 与 `secret_prefix`，并将事件过滤 `events` 置为 `[]` 表示接收全部事件）。
- 在校验 `sha256` 与 `secret_hash` 一致后，将 `<PI_BOT_DATA>/webhook-secrets.json` 中匹配的 HMAC 密钥迁入 `secrets/plugins/webhooks.json`（`0600`）。若旧文件缺失、不可读、为符号链接、损坏或某条密钥缺失/不匹配，端点记录仍会迁入（令牌鉴权不受影响，如需 HMAC 验签可在界面轮换密钥）。
- 将旧 `bot.db` `webhook_events` 表中状态为 `pending` 的待处理事件一并迁入 `webhooks.db` 并在启动后自动投递（插件未对其启用的 Bot，事件保持 `pending`，启用后随该 Bot 的下一个事件或插件下次启动投递）；`processing`（在途）以及 `processed` / `failed`（历史）事件**不会**迁入，以避免重复投递或混入历史记录。
- 旧 `bot.db` 表与 `<PI_BOT_DATA>/webhook-secrets.json` 不会被修改或删除。
- 若 `webhooks.db` 已有端点或 `webhook_meta` 已标记迁移完成则自动跳过；失败只记告警日志不阻塞启动，临时性读写失败会在下次启动重试。

旧版核心入口 `/api/webhooks/in/<id>` 已随插件化移除；请将外部发送方的回调地址改为 `/api/webhooks/p/webhooks/in/<id>`（沿用原端点 ID 与密钥）。

**数据存在哪里？**
默认在 `~/.pi-bot`（可通过 `PI_BOT_DATA` 修改）。数据库、所有 Bot、记忆文件、上传附件、备份与回收站均位于该目录，完整复制它即可完成实例备份。

**访问密码忘了怎么办？**
没有找回重置链接。在宿主机删除 `<数据目录>/auth.password`（或取消 `PI_BOT_PASSWORD`）并重启服务，即可重新开放界面。密码文件保存的是 scrypt 哈希，无法手动编辑恢复。

**要求哪个 Node.js 版本？**
建议使用 Node.js 24（LTS），这也是 CI 与发版使用的版本。`npm run bot doctor` 校验下限为 `>= 22.19.0`（用于内置 `node:sqlite`）。`package.json` 暂未设置 `engines` 字段，更老版本未经测试。

**可以部署在反向代理后面吗？**
可以。在反向代理层终止 TLS 并转发到 `PI_BOT_PORT`。若通过自定义域名（而非 `localhost` 或 IP）访问，请将该域名加入 `PI_BOT_ALLOWED_HOSTS`（若请求 `Origin` 与代理后的 `Host` 不一致，同时配置 `PI_BOT_ALLOWED_ORIGINS`），以免被 Host/Origin 守卫拦截。只有代理通过回环地址连接时才会采信 `X-Forwarded-For`，因此请将代理部署在同一台宿主机上。客户端地址取最右侧的非回环地址；若前面还有一层代理或 CDN，请让本机代理还原真实客户端 IP。

---

## 参与贡献

欢迎提交 issue 与 PR。发起 PR 之前：

1. 运行 `npm run check`——涵盖类型检查、lint、架构守卫、前端构建与全量测试。
2. 每个 PR 尽量聚焦单一改动。修改 `prompts/` 下的文件后，需执行 `npm run prompt:snapshot -- --update` 并附带生成的快照变更。
3. 涉及 UI 改动时，附上截图或短录屏会更便于评审。

---

## 许可证

MIT，见 [LICENSE](LICENSE)。

Copyright (c) 2026 xggaxlc.
