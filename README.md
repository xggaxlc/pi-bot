# Pi-Bot

> 📚 **文档索引**：协作约定见 [AGENTS.md](AGENTS.md)；Bot 间消息与会话模型见 [docs/prd-bot-messaging.md](docs/prd-bot-messaging.md)；系统设计与决策见 [docs/DECISIONS.md](docs/DECISIONS.md)；定时任务设计见 [docs/scheduled-tasks.md](docs/scheduled-tasks.md)。

基于 **Pi 智能体生态（`@earendil-works/pi-*`）**、**pi-durable 持久化运行时** 与 **Hono** 构建的高性能个人智能体协作平台。

**Bot 是一等公民 · 多 Bot 组队自主协作 · 全局远程执行环境池 · MCP 插件生态 · 极致移动端工业体验**

---

## 🌟 核心特性（v0.1.13）

1. **多智能体异步非阻塞协作（Non-blocking Delegation & Subagents）**：
   - 彻底告别主会话转圈卡死。PM、Dev、Tester 各自拥有独立的执行会话与后台 Worker（`continue_in_background`）。
   - 派发任务后主会话秒回反馈，后台任务在独立会话中并行执行代码、构建、测试与推理，完成后自动汇报闭环。
   - **回执可靠**：后台轮次号以单条 SQL 原子领取，同一轮并行开多个 Worker 也各有一条回执；审计发现「子任务已终态但唤醒事件未写入」会自动补发（标注「回执丢失，补发」），不再出现子任务干完了却一直显示「进行中」。
2. **全局远程执行环境池（Remote Environments Pool）**：
   - 机器资产集中管理于 `~/.pi-bot/environments.yaml`，多 Bot 动态环境感知。
   - 专属远程执行工具族（`remote_bash`, `remote_read`, `remote_write`, `remote_edit`, `remote_list_dir`），支持严格的沙箱工作目录（`cwd`）越界刚性拦截。
   - **极简极速导入**：一键安全解析本机 `~/.ssh/config`，点选 Host 别名自动回填参数并智能探测默认私钥（`id_ed25519` / `id_rsa`）。
   - **Hermes 风格实例管理**：卡片即时开关（Switch）、在线状态指示（🟢 在线 / ⚪ 停用 / 🔴 异常）、首次添加全自动指纹信任写入与 4 阶段部署就绪流水线。
3. **Model Context Protocol (MCP) 客户端生态与可视化管理**：
   - 原生支持本地子进程（`Stdio`，如 `npx` / `uvx` / `docker`）与远程端点（`HTTP / SSE`）双协议。
   - 平台设置可视化面板：卡片化查看服务连接状态、一键展开挂载的原生动态工具芯片（`mcp_<server>_<tool>`）。
   - 支持表单填写与 Claude Desktop / Cursor 格式 JSON 快捷粘贴导入。
   - Bot 系统提示词动态感知活跃 MCP 环境，支持会话内协助代配。
4. **品牌识别与统一 Squircle 头像体系**：
   - 专属矢量 Pi-Bot LOGO、Favicon 与 PWA 移动端图标。
   - 全站统一 Squircle（圆角方）头像容器，提供 20 款职能矢量图标与 10 款主题色，新建与编辑完全打通。
5. **极致移动端工业美感（Mobile-First Refinement）**：
   - 彻底消除横向滚动条，卡片胶囊与按钮全面锁死防折行（D80）；
   - 表单控件字号按平台分层：桌面 12–13px 紧凑工业风，移动端统一 **13px** 与表单标签协调；仅 iOS 通过 `@supports (-webkit-touch-callout: none)` 保留 16px，避免聚焦时页面自动缩放；
   - 弹窗多行输入框（SOUL / Memory）标准三段式弹性布局与防切字加固（D86）；
   - 模型思考深度选择器纵向内联手风琴折叠展开（Inline Accordion），根除向右悬浮溢出（D88）；
   - **切换 Bot 的加载态**：切换瞬间清空旧记录并显示骨架屏，弱网下不再误显示上一个 Bot 的对话；加载失败给出错误文案与重试入口；
   - **输入草稿与待发附件按 Bot 独立**：切换 Bot 不串草稿、不串附件，草稿刷新后仍在（仅本设备）。
6. **三层记忆与语义检索体系（AppMemory）**：
   - L1 短记忆事实（`memory` 工具，`user` / `bot` 作用域）；
   - L2 会话历史持久化检索（SQLite FTS5 全文索引）；
   - L3 专题记忆文件（`memory_files`，`topics/*.md`）。
7. **Bot 主动投递文件（`send_file`）**：
   - Bot 可把工作区内的文件投递到当前会话：**图片**内联预览 + 灯箱；**markdown / pdf / zip / 文本与常见源码**统一为文件卡片（图标 + 文件名 + 大小 + 下载）；
   - 安全边界：路径只能落在 Bot 工作区根内（`realpath` 判定 + 拒绝软链接 + `O_NOFOLLOW` 读取，无 check-then-copy 窗口），扩展名必须与文件头魔数一致；拒绝 svg / html（XSS）、office 文档、tar·gz·7z、脚本与可执行文件、`.env`/`.pem`/`.key` 等密钥文件、空文件；
   - 限额：图片 15MB、文本 8MB、zip·pdf 30MB，单轮最多 8 个、合计 40MB；
   - 出站副本使用 32 位随机文件名（展示名只存在于消息里，下载时由浏览器还原），且**不写入模型上下文**——发图不会消耗 token。

---

## 🏗️ 架构概览

```
pi-bot/                               # 核心源码仓
├── public/                           # Web 静态产物目录（由 npm run build:web 生成，不入库）
├── web/                              # 前端源码（React 19 + Vite + Tailwind + Radix UI）
│   ├── src/components/               # 聊天视窗、任务看板、侧边栏、检查器、统一设置面板
│   │   └── settings/                 # 模型厂商、远程机器、MCP服务、通用、安全、上下文等
│   └── src/lib/                      # API 客户端、模型思考深度映射、Bot 图标库
├── src/                              # 后端服务源码
│   ├── domain/                       # 核心业务模型与存储（store, environments, settings, types）
│   ├── runtime/                      # 持久化运行时（platform, threads, assignment, work, environments-pool）
│   ├── plugins/                      # 扩展能力插件（remote-tools, mcp, memory, skills, schedule, security）
│   ├── memory/                       # 记忆引擎与 SQLite FTS5 数据库
│   └── server.ts                     # Hono HTTP API + SSE 事件流推流服务
├── .github/workflows/                # GitHub Actions CI（ubuntu-latest + Node 24：npm ci → typecheck → npm test）
├── test/                             # 自动化测试套件（535+ 项全绿单元测试）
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
| `pi-bot restart` | 优雅重启服务 | 自动向系统守护发送平滑重启信号 |
| `npm test` | 全量自动化测试 | 自动带 `PI_BOT_TEST=1` 物理防护隔离生产目录 |
| `npm run typecheck` | 后端类型检查 | 覆盖 `src/` 与测试代码 |
| `cd web && npx tsc --noEmit` | 前端类型检查 | 前端独立 TypeScript 检查 |
| `npm run build:web` | 前端生产构建 | 编译产物写入 `public/`，热更新 Live 实例刷新即生效 |
| `gh release create vX.Y.Z` | 发布 GitHub Release | 打 tag 后必须同步创建 Release，仓库 Releases 页是用户直接查看的入口 |

---

## 🧪 持续集成（CI）

`.github/workflows/ci.yml` 在**每个 PR 与 master push** 上运行，runner 为 `ubuntu-latest`（x86_64，正好补 arm64 开发机的架构盲区），Node 24，一次约 7 分钟：

```bash
npm ci                     # 根依赖
cd web && npm ci           # 前端依赖
npm run typecheck          # 后端类型检查
npm test                   # 全量测试（自带 PI_BOT_TEST 数据隔离）
```

check 名为 `typecheck-and-test`。

> ⚠️ **限制**：GitHub Free 计划的**私有仓库不支持分支保护 / ruleset**（API 返回 403）。在升级 GitHub Pro 或仓库转公开之前，CI 状态不具强制力，合并前需人工确认其为绿。

---

## 🔒 安全与隔离规范

1. **生产实例与开发环境物理隔离**：生产实例运行于独立代码目录（如 `/home/duwei/pi-bot`），端口 `3210`，Linux 下由 systemd 用户级 `pi-bot.service` 托管（macOS 下为 launchd `com.pibot.live`），数据目录 `~/.pi-bot`。**生产目录只读**：日常开发在独立机器/工作区进行（当前为 jp-arm 的 `~/pi-bot-dev`，见 `docs/dev-workflow.md`），禁止在生产目录改代码、跑构建或启动服务；发布只走 `pi-bot update`（ff-only 拉取 → typecheck → build:web → 重启 → `/health` 探活 30s）。
2. **最高安全红线 5（真实主机保护）**：开发与自动化测试严禁向用户 `~/.ssh/config` 中的真实生产主机发起未授权网络连接，研发与测试一律采用本地纯 Mock 夹具。
3. **远端沙箱越权拦截**：专用远程工具（`remote_*`）执行路径被物理锁死在配置的 `cwd` 目录之下，任何绝对或相对越界访问直接抛错阻断。
4. **密钥防泄漏与脱敏**：私钥明文绝不写入配置、绝不注入模型提示词；所有 SSH 错误回显与日志均自动清洗物理文件路径。
5. **代码协作规范**：全员遵循「独立 worktree 开分支 → PR（CI 自动跑 `typecheck-and-test`）→ 合并 master → bump 版本 + 打 tag + 创建 GitHub Release」流程。开发不自行合并 PR、不 bump 版本、不打 tag；发布由 PM 执行。

---

## 📄 许可证

ISC
