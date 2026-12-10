# Pi-Bot

[English](README.md) · **简体中文**

一个自托管的智能体平台：在你自己的机器上跑一支长期存在的 AI 小队。

Pi-Bot 不是又一个带系统提示词的聊天窗口。每个智能体（**Bot**）都有自己的 人设、记忆、技能、模型和工作区，而且你可以让它们同时干活：把任务派给某个 Bot，把慢活拆进一个私有分身，或者让另一个 Bot 在你等待时先回答。全部跑在持久化运行时之上——进程重启不会丢掉正在跑的任务、待审批的请求，或者一次执行到一半的工具调用。

基于 [Pi 智能体生态](https://github.com/earendil-works/pi)（`@earendil-works/pi-*`）、[Hono](https://hono.dev) 与 SQLite 构建。跑在 Node.js 上，所有数据都放在一个本地目录里，对外提供移动优先的 Web UI 和一个小巧的 CLI。

![Pi-Bot 对话界面：左侧 Bot 列表，中间对话](docs/images/chat.png)

*截图来自一个干净的演示工作区。*

---

## 为什么再造一个智能体界面

多数「AI 聊天」项目是一个助手、很多会话。Pi-Bot 围绕的是一群会长期存在、并且能把活交给彼此的智能体。

**Bot 是一等公民，不是一个会话。** 每个 Bot 都拥有自己的 soul（`SOUL.md`）、记忆、技能、模型（外加可选的备用模型）和一块私有工作区目录。Bot 可以分组、置顶，各自跟你保持一条独立对话。

**活能离开聊天窗口。** `assign_task` 把任务交给另一个 Bot 后立刻返回；任务在独立会话里执行，在任务列表上变成一张卡片，做完自动回报。执行中可以补一句话、打断，或单独停掉某个任务。`spawn_subagent` 把当前 Bot 复制成一个私有分身，可以单独指定模型与思考等级。

**持久化在运行时里，不是贴上去的。** 消息、轮次、工具调用、审批、定时任务与回执，全都是 SQLite 里的行，由 `pi-durable` 运行时管理。进程重启时，进行中的工作从数据库里对账恢复，而不是凭空消失。

**记忆分三层。** 要长期记住的事实（`USER.md`、`MEMORY.md`）、对全部历史会话的全文检索（SQLite FTS5）、以及专题文件加每日时间线——Bot 可以自己写，也在后台自动提炼。

**工具能伸手到浏览器之外。** 远程机器池、MCP 服务、用于代码编排的 QuickJS 沙箱、通过 ACP 接入的外部智能体，以及一套可以自己加工具与卡片的小型扩展系统。

## 功能

**多智能体**

- 每个 Bot 独立的人设、记忆、技能、模型与备用模型。
- 分组、置顶、未读提醒，以及每个 Bot 自己的私有工作区。
- 任务委派与看板：派单、补话、打断、单条停止或全部停止。
- 私有分身：可单独指定模型与思考等级，进程重启后可以接着跑。
- 决定卡与凭据卡（`report_to_user`、`request_secret`），后台任务也能回头问你一句。

**运行时**

- 持久化的会话、轮次、工具调用、审批与定时任务（SQLite，WAL 模式）。
- 服务端事件推送：流式输出、token 用量、工具轨迹与 activity 未读提醒。
- 定时任务（cron 风格）、跟进提醒、后台 shell 任务。
- 分层提示词带 token 预算，并有快照测试拦住提示词漂移。

**记忆**

- L1 事实：所有 Bot 共享的 `USER.md`，以及每个 Bot 自己的 `MEMORY.md`。
- L2 检索：对历史会话做全文检索，可按条目展开原文。
- L3 专题：`topics/*.md` 加只追加的 `journal/YYYY-MM-DD.md`。
- 后台提炼（任务结束后、会话压缩或重置时）与手动整理、撤销。

**模型与厂商**

- 任意 OpenAI 兼容端点，以及 Anthropic、Google、Bedrock、Azure 等预设。
- 厂商预设、模型目录刷新、按模型区分的上下文窗口与思考等级。
- 支持的厂商可以直接 OAuth 登录，其余用 API Key；密钥不落数据库。
- 主模型持续失败时，可切到备用模型。

**工具与集成**

- 文件工具（`read`、`write`、`edit`、`glob`、`grep`）、shell、后台任务、网页抓取。
- 远程机器：共享机器池、`remote_bash`、会话级的远端执行、SSH 主机指纹校验、以及远程桌面视图（RFB）。
- MCP 服务（含 OAuth 登录），以及用于多步脚本编排的 QuickJS `codemode` 沙箱。
- 通过 ACP 接入外部编码智能体，外加一套可自定义工具、卡片与侧栏面板的扩展系统。
- 延迟工具：低频工具走 `tool_search` 按需发现，不占用提示词。

**文件与数据**

- 图片与文档上传；`send_file` 把 Bot 工作区里的文件投递回会话。
- 每日备份，Bot 与过期附件两级回收站。
- 访问密码（scrypt 哈希，可选）、每个 Bot 独立的凭据库、审计日志、保留期清理。

**运维**

- CLI：`start`、`stop`、`restart`、`status`、`logs`、`doctor`、`update`、`upgrade`。
- 升级是一条流水线：检查在途工作 → 拉取 → 构建 → 重启 → 探活，失败自动回滚。
- 前端产物内容哈希寻址，浏览器永远不需要手动清缓存。

### 手机上

界面是移动优先的，也可以当 PWA 装上：同一批 Bot、同一批任务，侧栏收进抽屉，输入框单手就能够到。

<img src="docs/images/mobile.png" alt="手机上的 Pi-Bot" width="360">

---

## 快速开始

### 1. 前置要求

| 要求 | 说明 |
|---|---|
| **Node.js 24（LTS）或更新** | `node -v` 应输出 `v24.x` 或更高。CI 与发版用的就是这个版本。 |
| **npm** | 随 Node 自带，`npm -v` 可验证。 |
| **git** | CLI 的更新功能要用它，`git --version` 可验证。 |
| **macOS 或 Linux** | x64 / arm64。Windows 未测试。 |

```bash
node -v      # v24.x 或更新
git --version
```

其余都是 npm 依赖。`sharp`（图片处理）会装预编译二进制；如果你的平台没有预编译包，npm 会尝试本地编译，那时需要 C++ 工具链。

### 2. 克隆仓库

```bash
git clone https://github.com/xggaxlc/pi-bot.git
cd pi-bot
```

### 3. 安装依赖

先根目录，再前端（前端有自己的 lockfile）：

```bash
npm ci
npm --prefix web ci
```

`npm ci` 会跑一次 `postinstall`，给两个 Pi 包打上小补丁并校验结果。这一步失败就是安装失败，不要跳过它。

### 4. 构建前端

```bash
npm run build:web
```

产物写入 `public/`。服务端直接托管 `public/`，所以首次启动前必须做这一步；拉到涉及 `web/` 的代码后也要重跑。

### 5. 配置一个模型厂商

Bot 要能回答，至少得有一个模型。你可以先启动应用（第 6 步）再用 **设置 → 厂商**，也可以直接改配置文件。

厂商与模型目录是 `models.json`——默认 `~/.pi/agent/models.json`，可以用 `$PI_MODELS_PATH` 改。设置页编辑的就是这个文件。

**通过界面（推荐）**：设置 → **厂商** → 添加厂商 → 选一个预设 → 粘贴 API Key → 保存 → **刷新模型** 导入模型列表。

**手写配置**，OpenAI 与 Anthropic 两个最小示例：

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
      "baseUrl": "https://api.anthropic.com/v1",
      "models": [
        { "id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5", "contextWindow": 200000, "reasoning": true }
      ]
    }
  }
}
```

Key 从哪来：[platform.openai.com](https://platform.openai.com/api-keys)、[console.anthropic.com](https://console.anthropic.com/settings/keys)。任意 OpenAI 兼容端点也能用——把 `baseUrl` 指过去，`"api"` 保持 `openai-completions`。

`thinkingLevels` 是可选的，不写就用厂商自己报的能力。

### 6. 启动

```bash
# 前台启动——日志打在终端，Ctrl-C 停止
npm start
```

```bash
# 后台常驻（macOS 走 launchd，Linux 走 systemd）
npm run bot start
npm run bot status
npm run bot logs -f
```

然后打开 **http://localhost:3210**。

端口被占用的话，见下面的常见问题。

### 7. 最初五分钟

1. **创建一个 Bot。** 点侧栏 **Bots** 旁的 `+`，给它起名、写一句职位说明，把人设粘进 soul 字段，再选一个模型。这个 Bot 会得到 `~/.pi-bot/bots/<id>/`，里面有 `SOUL.md`、`bot.yaml` 和一个空工作区。
2. **发一条消息。** 在输入框里输入后回车，回复会流式返回；右侧面板会显示上下文用量、工具调用与 token 计数。
3. **再加一个 Bot，试着派活。** 新建第二个 Bot，然后让第一个把活交出去——比如「让 Ops Bot 审一遍备份覆盖情况，然后回报」。对话里会出现一张任务卡，它自己跑完；执行期间侧栏会把目标 Bot 标成忙碌。

![带回报的任务卡](docs/images/tasks.png)

---

## 配置

### 环境变量

| 变量 | 默认值 | 作用 |
|---|---|---|
| `PI_BOT_DATA` | `~/.pi-bot` | 数据目录：数据库、Bot、记忆、上传件、备份、回收站。 |
| `PI_BOT_PORT` | `3210` | UI 与 API 的 HTTP 端口。 |
| `PI_BOT_PASSWORD` | 未设置 | UI 与 `/api/*` 的访问密码，由部署方管理，应用侧只读。 |
| `PI_MODELS_PATH` | `~/.pi/agent/models.json` | 厂商与模型目录。 |

```bash
PI_BOT_DATA=/srv/pi-bot PI_BOT_PORT=3300 npm start
```

### 数据目录结构

```
~/.pi-bot/
├── bot.db  runtime.db  memory.db  extensions.db   # 看板 / 持久化运行时 / 记忆索引 / 扩展
├── USER.md  settings.yaml  groups.yaml
├── environments.yaml    # 远程机器池（0600）
├── mcp.json  acp.json   # MCP 服务与外部智能体
├── security.yaml        # 全局安全预设
├── secrets/             # 每个 Bot 的凭据库（0700）
├── ssh/known_hosts      # 主机指纹信任库，与 ~/.ssh 分离
├── bots/<id>/           # SOUL.md、bot.yaml、memory/、skills/、uploads/、home/
├── backups/  trash/     # 每日归档、被删除的 Bot 与过期上传件
└── skills/              # 本实例所有 Bot 共享的技能
```

### 访问密码

默认关闭。在 **设置 → 安全** 里设置，或者启动时带上 `PI_BOT_PASSWORD`。

密码以 scrypt 哈希写进 `<数据目录>/auth.password`，不保存明文。设置或修改后，**所有现存会话（包括你正在用的这个浏览器）都会失效**。没有「从界面关掉密码」的按钮：去宿主机删掉环境变量或那个文件。密码不能以 `scrypt$` 开头，该前缀保留给哈希格式。登录限流按真实连接地址分桶，只有请求来自回环地址时才采信 `X-Forwarded-For`。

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
│   ├── memory/          # 记忆引擎、时间线、提炼、FTS5 检索索引
│   ├── plugins/         # 智能体工具：bot-comm、shell、coding、mcp、codemode、skills、remote、schedule…
│   ├── prompts/         # 提示词清单与模板渲染
│   ├── routes/          # 按域拆分的 Hono 路由（bots、threads、tasks、memory、providers…）
│   ├── runtime/         # 持久化运行时：platform、threads、work、receipts、scheduler、desktop
│   ├── security/        # 网络守卫、路径边界、风险分级
│   └── server.ts        # HTTP API、SSE 事件流、进程入口
├── web/                 # React 18 + Vite（rolldown）+ Tailwind + Radix UI
├── test/                # node:test 测试套件，含真浏览器 CDP 辅助
├── scripts/             # 构建与门禁脚本
├── extensions/  skills/  templates/   # 内置扩展、技能与 Bot 模板
└── .github/workflows/   # CI
```

请求从 HTTP 进来，落到 Hono 路由，再经运行时层进入平台。持久化会话状态归运行时所有；前端每个会话订阅一条 SSE 流，从条目重建界面——所以刷新页面只是把状态重放一遍。

---

## 开发与测试

| 命令 | 作用 |
|---|---|
| `npm run dev` | 后端 watch 模式（tsx）。 |
| `npm run dev:web` | 前端的 Vite 开发服务器。 |
| `npm run build:web` | 生产构建，产物写进 `public/`。 |
| `npm test` | 全量测试（`node:test`），使用隔离的数据目录。 |
| `npm run test:unit` / `test:integration` | 按层跑测试。 |
| `npm run typecheck` | `src/` 与 `test/` 的类型检查（不含 `web/`）。 |
| `npm run check:web` | 前端类型检查 + 构建到 mkdtemp 临时目录（check-web.mjs），不会写 public/。 |
| `npm run lint` | `oxlint` 全仓扫描。 |
| `npm run check:arch` | 架构守卫：值循环、跨层导入、单文件行数棘轮。 |
| `npm run check:deploy-facts` | 真实主机名、家目录路径、私网地址混进仓库就报错。 |
| `npm run check` | 以上全部加全量测试。提 PR 前跑这个。 |

`.github/workflows/ci.yml` 定义了同一套静态检查与三分片测试（GitHub Actions）；本地等价门禁是 `npm run check`。

另外两个常用命令：

```bash
npm run prompt:snapshot                 # 提示词黄金快照与 token 预算
npm run prompt:snapshot -- --update     # 改了提示词后重新生成
npm run bot doctor                      # Node、原生依赖、数据目录权限、三个数据库
```

---

## 安全设计

- **数据目录在仓库之外。** 运行态数据从不和源码混在一起；工作树不干净时，CLI 会拒绝升级。
- **数据文件最小权限。** 凭据库是 `0700`、文件 `0600`；SSH 信任库与你个人的 `~/.ssh` 分开。
- **危险命令先审批。** 会动到宿主机的工具调用要过一遍风险分级和你配置的审批策略（每个 Bot 或全局）。
- **不可信内容始终不可信。** 网页、搜索结果、MCP 输出、远程命令输出都会先包进不可信数据信封再进模型，HTTP 客户端拒绝内网地址（SSRF 守卫）。
- **主机指纹必须人工核对。** 从 `~/.ssh/config` 导入主机是一键的，首次连接不是：指纹得你自己确认过才会被信任。
- **文件访问有边界。** 文件工具会校验路径没有跑出给定工作区，`send_file` 在文件离开机器前还会复核扩展名与文件头。

发现安全问题？请在 GitHub 上开一个私密安全公告，不要开公开 issue。

---

## 常见问题

**端口被占用了。**
换个端口：`PI_BOT_PORT=3300 npm start`。用守护进程的话，把变量写进服务环境（launchd plist 或 systemd unit）后 `npm run bot restart`。

**数据存在哪里？**
不设 `PI_BOT_DATA` 就是 `~/.pi-bot`。数据库、每个 Bot、记忆文件、上传件、备份与回收站都在里面。复制这个目录就是完整备份——它不在仓库里正是设计的一部分。

**访问密码忘了。**
没有重置链接。去宿主机删掉 `<数据目录>/auth.password`（或去掉 `PI_BOT_PASSWORD`）然后重启，界面就重新开放了。密码文件是 scrypt 哈希，手改不现实。

**`git pull` 之后界面白屏。**
前端是构建产物：跑一次 `npm run build:web` 再刷新。`npm run bot upgrade` 会自动做这件事。

**到底要求哪个 Node 版本？**
CI 与发版跑的是 24.x。`package.json` 目前还没有 `engines` 字段，所以没有硬拦截；更老的版本只是没测过。

**能放在反向代理后面吗？**
可以。TLS 在代理上终止，转发到 `PI_BOT_PORT`。只有代理从回环地址连过来时才会采信 `X-Forwarded-For`，所以让它和本服务在同一台机器上。

---

## 参与贡献

欢迎 issue 与 PR。动手之前：

1. 跑 `npm run check`——它涵盖类型检查、lint、架构守卫、前端构建与全量测试。
2. 一次只做一件事。改提示词要带 `npm run prompt:snapshot -- --update` 生成的 diff。
3. UI 改动配上截图或一小段录屏会好审很多。

---

## 许可证

MIT，见 [LICENSE](LICENSE)。

Copyright (c) 2026 xggaxlc.
