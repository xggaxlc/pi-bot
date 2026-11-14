# Pi-Bot

> 📚 **文档索引**：协作约定见 [AGENTS.md](AGENTS.md)；Bot 间消息与会话模型见 [docs/prd-bot-messaging.md](docs/prd-bot-messaging.md)；决策索引见 [docs/decisions/INDEX.md](docs/decisions/INDEX.md)（原文 [docs/archive/decisions-history.md](docs/archive/decisions-history.md)）；定时任务设计见 [docs/scheduled-tasks.md](docs/scheduled-tasks.md)。

基于 **Pi 智能体生态（`@earendil-works/pi-*`）**、**pi-durable 持久化运行时** 与 **Hono** 构建的高性能个人智能体协作平台。

**Bot 是一等公民 · 多 Bot 组队自主协作 · 全局远程执行环境池 · MCP 插件生态 · 极致移动端工业体验**

---

## 🌟 核心特性

### 多智能体协作

- **Bot 是一等公民**：每个 Bot 拥有独立的人设（SOUL）、记忆、技能、模型配置与主会话，可分组管理、置顶、未读提醒。
- **任务委派与看板**：`assign_task` 把任务连同上下文派给另一个 Bot，主会话立刻返回、不阻塞；任务在看板上流转，可补话、打断、中止。
- **私有分身**：耗时工作用 `spawn_subagent` 转到当前 Bot 的私有分身里做，前台只留一句说明；跑完自动回投父会话。
- **工单会话**：`assign_task` 在独立工单会话里执行，不占用对方主会话；补话与中止都打在这张工单上。一个工单只有一个执行会话，并行的是私有分身，不是多个 worker。
- **可靠回执**：工单跑完由执行方把结果报回派单方，不靠人工宣布完成。

### 持久化运行时

- 基于 **pi-durable** 的持久化会话与提交模型：消息、轮次、工具调用、审批全部落库，进程重启后可恢复。
- SSE 实时推送执行状态、token 用量与工具轨迹，前端按会话订阅。

### 远程执行环境池

- 机器资产集中管理（`environments.yaml`），多个 Bot 动态感知。
- `remote_bash` 是远程机器的唯一常驻入口（R-e / D179 之后远程只剩它和 `env_list`；会话绑了执行环境时，`read` / `write` / `edit` / `list_dir` 直接在那台机器上跑），工作目录（`cwd`）越界硬拦截。
- 一键解析本机 `~/.ssh/config` 导入主机，自动探测私钥；**首次连接需要人工核对主机指纹**（展示 sha256 指纹，确认后才写入隔离的 `known_hosts`）。

### 模型与协议生态

- 多厂商模型接入与统一选择器，支持按 Bot 指定模型、思考深度与上下文压缩策略。
- **MCP 客户端**：本地子进程（stdio）与远程（HTTP / SSE）双协议，可视化查看连接状态与挂载的动态工具。
- 多模态输入：图片附件可进入模型上下文。

### 记忆体系

- **L1** 事实记忆（`memory`，区分用户级与 Bot 级）；
- **L2** 会话历史全文检索（SQLite FTS5）；
- **L3** 专题记忆文件（`topics/*.md`），按需加载、不占上下文。

### 文件与附件

- **用户上传**：图片可进入模型上下文，其他文件落盘并在会话中展示。
- **Bot 投递（`send_file`）**：Bot 可把工作区里的文件发到会话——图片内联预览，文档、压缩包、源码等以文件卡片下载；路径限定在工作区内，扩展名与文件头双重校验，副本使用随机文件名，且**不写入模型上下文**。
- 可在设置中控制附件保留时长与磁盘配额，过期文件自动清理。

### 界面与移动端

- 桌面与移动端同一套界面、移动优先：无横向滚动，长文本与按钮自动折行。
- 统一 Squircle 头像体系与品牌图标（含 PWA）。
- 切换 Bot 时清空旧内容并显示加载态；草稿与待发附件按 Bot 隔离。

### 运维与质量

- CLI：`pi-bot start` / `status` / `logs` / `doctor` / `update`。
- **一键平滑升级**：类型门禁 → 前端构建 → 重启 → 探活；前端资源按内容 hash 寻址，浏览器无需手动清缓存。
- GitHub Actions 在每个 PR 上运行类型检查与全量测试。

---

## 🏗️ 架构概览

```
pi-bot/                               # 核心源码仓
├── public/                           # Web 静态产物目录（由 npm run build:web 生成，不入库）
├── web/                              # 前端源码（React 18 + Vite + Tailwind + Radix UI）
│   ├── src/components/               # 聊天视窗、任务看板、侧边栏、检查器、统一设置面板
│   │   └── settings/                 # 模型厂商、远程机器、MCP服务、通用、安全、上下文等
│   └── src/lib/                      # API 客户端、模型思考深度映射、Bot 图标库
├── src/                              # 后端服务源码
│   ├── domain/                       # 核心业务模型与存储（store, environments, settings, types）
│   ├── runtime/                      # 持久化运行时（platform, threads, assignment, work, environments-pool）
│   ├── plugins/                      # 扩展能力插件（remote-tools, mcp, memory, skills, schedule, security）
│   ├── memory/                       # 记忆引擎与 SQLite FTS5 数据库
│   └── server.ts                     # Hono HTTP API + SSE 事件流推流服务
├── .githooks/                        # 本地 git 钩子（pre-push 跑 npm run check:web）
├── .github/workflows/                # GitHub Actions CI（ubuntu-latest + Node 24：npm ci → typecheck → check:web → npm test）
├── test/                             # 自动化测试套件（类型检查 + 单元测试，CI 上全量运行）
└── scripts/                          # 运维脚本（dev-env.sh / setup-live-worktree.sh；release.sh 是 macOS launchd 遗留，Linux 生产用 `pi-bot update`）

~/.pi-bot/                            # 运行时数据目录（与代码仓物理隔离，支持 PI_BOT_DATA 自定义）
├── bot.db / runtime.db / memory.db   # 智能体元数据、Durable 运行时状态、记忆与检索数据库
├── environments.yaml                 # 全局远程机器资产池（0o600 权限保护）
├── mcp.json                          # MCP 服务客户端配置（标准生态格式）
├── settings.yaml / groups.yaml       # 全局设置与 Bot 团队分组
├── ssh/known_hosts                   # 隔离的主机指纹信任库（独立于宿主 ~/.ssh）
└── bots/{id}/                        # Bot 私有人设 SOUL.md、bot.yaml、私有技能与记忆
```

---

## 📦 安装与首次部署（Installation）

### 1. 系统要求
- **操作系统**：macOS（推荐）或 Linux（x64 / arm64）；
- **Node.js**：`>= 20.0.0`（推荐 `22.x` 或 `24.x`）；
- **Git**：用于版本同步与代码追踪。

### 2. 克隆与依赖安装
```bash
git clone https://github.com/xggaxlc/pi-bot.git
cd pi-bot

# 1. 安装后端与核心依赖（有 lockfile 时用 ci，保证与 CI / 生产一致）
npm ci

# 2. 安装前端独立依赖
npm --prefix web ci

# 3. 构建 Web 静态产物（首次启动必做）
npm run build:web
```

> 💡 **CLI 命令行使用方式（遵循业界最佳实践）**：
> - **免全局安装（推荐，零污染）**：在仓库目录下直接通过 `npm run bot <command>` 或 `./bin/pi-bot.mjs <command>` 运行；
> - **安装为全局命令**：如需在系统任意路径执行 `pi-bot`，在仓库根目录执行 `npm install -g .`（通过 npm 规范打包生成全局可执行程序，非脆弱的本地软链）；
> - **私有仓库一键全局安装**：配置好 GitHub SSH 权限后，可在任意机器直接运行：
>   ```bash
>   npm install -g git+ssh://git@github.com/xggaxlc/pi-bot.git
>   ```

### 3. 运行环境诊断
```bash
npm run bot doctor                    # 自动检测 Node、sharp 原生库、核心数据库与环境权限
```

### 4. 启动服务

- **方式 A：前台直接启动（适合调试与体验）**
  ```bash
  npm start                           # 启动服务（默认监听端口 3210）
  # 或开发 watch 模式：npm run dev
  ```

- **方式 B：系统级守护常驻启动（推荐生产与自托管）**
  ```bash
  npm run bot start                   # 或已全局安装时直接执行: pi-bot start
  npm run bot status                  # 查看运行状态、PID 锁与探活
  npm run bot logs -f                 # 实时追踪运行日志
  ```

打开浏览器访问：`http://localhost:3210`（局域网手机访问：`http://<电脑局域网IP>:3210`）。

---

## 🔄 如何更新（How to Update）

Pi-Bot 支持**零停机、无感知的平滑热重载更新**，前端构建产物具备 Hash 内容寻址，服务端更新无需中断历史数据。

升级后浏览器**不需要手动清缓存**：`index.html` 返回 `Cache-Control: no-cache`（每次回源校验，命中走 304），`/assets/*` 因文件名带内容 hash 走一年长缓存；`/api/*` 与 `/health` 不注入缓存头。

### 方式一：Web 网页端一键更新（最推荐，纯小白友好）
1. 在浏览器打开 Pi-Bot；
2. 点击侧边栏左下角常驻的 **`v0.1.x` 版本号**，或点击左侧导航「平台设置」➔ 选择 **【关于】** 面板；
   - 有新版本时版本号旁会出现一个**琥珀色小圆点**（侧栏每 12 分钟问一次服务端，页面在后台时不问）。那只是提示：点它等于点版本号，是否升级始终由你在「关于」面板里决定。
3. 点击 **「检查更新」** 按钮：系统将自动与 GitHub 远程比对当前版本与最新 Commit 日志；
4. 若有新版本，点击高亮的 **「立即一键平滑升级」**：
   - 系统在后台全自动拉取最新代码、执行编译、平滑热重载并重连探活；
   - 升级完毕后，浏览器页面将自动倒计时无缝刷新，立即可用！

### 方式二：CLI 命令行全自动更新（开发者与自托管常用）
如果你有终端权限，可以使用原生 CLI 工具一键完成全流程升级：
```bash
# 1. 检查是否有新版本或未合并提交
pi-bot update --check

# 2. 执行全自动平滑更新流水线（门禁检查 -> 前端编译 -> 生产同步 -> 独立会话热重载 -> 探活确认）
pi-bot update
```

### 方式三：手动分步更新
```bash
git pull origin master
npm run build:web                     # 编译最新前端
pi-bot restart                        # 重启服务进程
```

---

## 🛠️ 常用运维命令


| 命令 | 用途 | 说明 |
|---|---|---|
| `pi-bot update` | 全自动平滑更新 | 自动执行类型门禁、前端构建、代码同步与无缝热重载 |
| `pi-bot status` | 探活与状态检测 | 查看运行时 PID 锁状态、端口占用与运行时间 |
| `pi-bot doctor` | 系统依赖自检 | 自动检测 Node、sharp 原生库、核心数据库与环境权限 |
| `pi-bot logs -f` | 实时日志追踪 | 实时追踪后台服务日志流 |
| `pi-bot logs --work <id>` | 按工单 / 会话筛日志 | 只留日志行里 `taskId` / `conversationId` 等于该 id 的行（`-n` 先切片再过滤；不匹配消息正文） |
| `pi-bot restart` | 优雅重启服务 | 自动向系统守护发送平滑重启信号 |
| `npm test` | 全量自动化测试 | 自动带 `PI_BOT_TEST=1` 物理防护隔离生产目录 |
| `npm run typecheck` | 后端类型检查 | 覆盖 `src/` 与测试代码，**不覆盖 `web/`** |
| `npm run check:web` | 前端类型检查 + 构建验证 | web typecheck + vite build 到**每次 mkdtemp 的唯一临时目录**（`web/scripts/check-web.mjs`，跑完清理）+ 预压缩校验 + 体积预算，不写 `public/`；同机并发跑互不干扰 |
| `npm run check` | 本地全量门禁 | `typecheck` + `check:web` + `test`；本地 pre-push 只跑 `check:web` |
| `npm run build:web` | 前端生产构建 | 编译产物写入 `public/`。只用于首次部署和发布链路；验证构建用 `npm run check:web`，不要拿 `build:web` 当检查（会清空 `public/`） |
| `npm run prompt:eval` | 提示词行为评测（真模型） | 6 条「非必读章节只剩标题时会不会去 `read` AGENTS.md」的用例；缺 `PROMPT_EVAL_BASE_URL` / `PROMPT_EVAL_MODEL` 时**明确跳过**（退出码 0，不是通过），配置与判据见 `docs/ops/prompt-eval.md` |
| `gh release create vX.Y.Z` | 发布 GitHub Release | 打 tag 后必须同步创建 Release，仓库 Releases 页是用户直接查看的入口 |

---

## 🧪 持续集成（CI）

`.github/workflows/ci.yml` 在**每个 PR 与 master push** 上运行，runner 为 `ubuntu-latest`（x86_64，补非 x86_64 开发机的架构盲区），Node 24，一次约 7 分钟：

```bash
npm ci                     # 根依赖
cd web && npm ci           # 前端依赖
npm run typecheck          # 后端类型检查
npm run check:web          # 前端类型检查 + 构建到 /tmp（与本地 pre-push 同一个脚本）
npm test                   # 全量测试（自带 PI_BOT_TEST 数据隔离）
```

check 名为 `typecheck-and-test`。

本地等价门禁：`npm run check`（= `typecheck` + `check:web` + `test`）。想把 `check:web` 挂到 push 前：在仓库里 `git config core.hooksPath .githooks`（钩子失败即阻断 push，用法见 `docs/ops/dev-workflow.md` §2.1）。

> ⚠️ **限制**：GitHub Free 计划的**私有仓库不支持分支保护 / ruleset**（API 返回 403）。在升级 GitHub Pro 或仓库转公开之前，CI 状态不具强制力，合并前需人工确认其为绿。

---

## 🔒 安全与隔离规范

1. **生产实例与开发环境物理隔离**：生产代码目录、数据目录、端口与进程托管见仓库根 `AGENTS.local.md`（不入库；模板 `AGENTS.local.example.md`）。**生产目录只读**：日常开发在独立工作区进行（见 `docs/ops/dev-workflow.md`），禁止在生产目录改代码、跑构建或启动服务。发布由运维者按 `AGENTS.local.md` 执行（`pi-bot update`：ff-only 拉取 → typecheck → `build:web` → 重启 → `/health` 探活）；Agent 不得自行升级或重启生产。开发时的构建验证用 `npm run check:web`，不要拿 `npm run build:web` 当检查。
2. **最高安全红线 5（真实主机保护）**：开发与自动化测试严禁向用户 `~/.ssh/config` 中的真实生产主机发起未授权网络连接，研发与测试一律采用本地纯 Mock 夹具。
3. **远端沙箱越权拦截**：专用远程工具（`remote_*`）执行路径被物理锁死在配置的 `cwd` 目录之下，任何绝对或相对越界访问直接抛错阻断。
4. **密钥防泄漏与脱敏**：私钥明文绝不写入配置、绝不注入模型提示词；所有 SSH 错误回显与日志均自动清洗物理文件路径。
5. **代码协作规范**：全员遵循「独立 worktree 开分支 → PR（CI 自动跑 `typecheck-and-test`）→ 合并 master → bump 版本 + 打 tag + 创建 GitHub Release」流程。开发不自行合并 PR、不 bump 版本、不打 tag；发布由 PM 执行。

6. **局域网访问密码（可选，默认关闭）**：想在 Tailscale / 局域网里给 Web UI 加一道「只问密码、不问用户名」的门，把密码写进 `<数据目录>/auth.password` 首行（`chmod 600`），或用环境变量 `PI_BOT_PASSWORD` 启动服务；未配置时行为与以前完全一致。登录后签发 365 天 `HttpOnly` Cookie，满 24 小时访问自动续期；改密码（文件首行即时生效，环境变量需重启）会让所有设备重新登录，忘记密码直接改文件首行。命令面板有「锁定工作区（退出登录）」，脚本可用 `Authorization: Bearer <密码>`。**它挡的是没登录的浏览器，不是能跑 bash 的 Bot**——访问密码对 Bot 的 shell 可见，只靠输出脱敏；要防 Bot 读密码得另行设计（见 D236）。

---

## 📄 许可证

ISC
