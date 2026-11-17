# Pi-Bot

> 📚 **文档入口**：全仓文档导航见 [`docs/README.md`](docs/README.md)；开发红线与协作约定见 [`AGENTS.md`](AGENTS.md)；现行架构与已知坑见 [`docs/architecture/README.md`](docs/architecture/README.md)；协作状态机见 [`docs/bot-collaboration-v2.md`](docs/bot-collaboration-v2.md)；决策索引见 [`docs/decisions/INDEX.md`](docs/decisions/INDEX.md)（原文 [`docs/archive/decisions-history.md`](docs/archive/decisions-history.md)）。

基于 **Pi 智能体生态（`@earendil-works/pi-*`）**、**pi-durable 持久化运行时** 与 **Hono** 构建的高性能个人智能体协作平台。

**Bot 是一等公民 · 多 Bot 组队自主协作 · 全局远程执行环境池 · MCP / Codemode 生态 · 移动优先工业体验**

---

## 🌟 核心特性

### 多智能体协作

- **Bot 是一等公民**：每个 Bot 拥有独立的人设（`SOUL.md`）、记忆、技能、模型配置（含备用模型 `fallbackModel`）与主对话，可分组管理、置顶、未读推送提醒。
- **任务委派与看板**：`assign_task` 把任务连同上下文派给另一个 Bot，主对话立刻返回、不阻塞；任务在看板上流转，可补话、打断、中止或单条停止。
- **私有分身**：耗时工作用 `spawn_subagent` 转到当前 Bot 的私有分身（可单独指定模型与思考等级），跑完自动回投父会话；分身执行中状态与进度实时同步，进程重启后自动恢复。
- **任务会话**：`assign_task` 在独立任务会话里执行，不占用对方主对话；补话与中止都打在这个会话上，可靠回执由平台自动送回。
- **对话交互与待办**：支持 `report_to_user` 进展与交互决定卡、`request_secret` 凭据安全收集卡片，以及聊天区顶部常驻的 `TodoPanel`（`todo_write` / `todo_read`）。

### 持久化运行时与扩展工具

- 基于 **pi-durable** 的持久化会话与提交模型：消息、轮次、工具调用、审批与定时任务全部落库，进程重启后可恢复。
- SSE 实时推送执行状态、token 用量、`activity` 未读提醒与工具轨迹，前端按会话订阅；事件统一采用 XML 信封（`<event name="...">`）并对不可信数据隔离（`<untrusted_data>`），任务标题协议标签自动中和防注入。
- **延迟工具与代码编排**：低频工具按需经 `tool_search` 发现（能力清单以 `capabilities.md` 为单一来源并按 `deferred` 动态分流生成延迟工具索引）；支持按 Bot/全局开关 `codemode` QuickJS 沙箱编排。

### 远程执行环境与桌面

- 机器资产集中管理（`environments.yaml`），多 Bot 动态感知。
- `remote_bash` 是远程机器的常驻命令入口（`env_list` 列出可用机器；会话绑了执行环境时，`read` / `write` / `edit` / `list_dir` / `grep` / `glob` / `bash` / `send_file` 直接在该机器上执行）。
- 一键解析本机 `~/.ssh/config` 导入主机，自动探测私钥；**首次连接必须人工核对 sha256 主机指纹**并确认后才写入隔离的 `known_hosts`。
- 支持远程桌面（RFB）实时查看与快捷键交互。

### 记忆体系

- **L1** 事实记忆（`memory`，区分用户级 `USER.md` 与 Bot 级 `MEMORY.md`）；
- **L2** 会话历史全文检索（SQLite FTS5，配合 `session_read` 按条目展开）；
- **L3** 专题记忆文件（`topics/*.md`）与只追加每日时间线（`journal/YYYY-MM-DD.md`），支持后台自动蒸馏（任务后提炼、DM 压缩/重置蒸馏）与手动管理。

### 文件与备份

- **用户上传**：图片可进入模型上下文，其余文档与压缩包落盘并在会话中展示。
- **Bot 投递（`send_file`）**：从工作区向会话发文件（图片内联预览、其他文件卡片下载），路径越界拦截、扩展名与文件头校验、随机文件名且**不写入模型上下文**。
- **每日备份与两级回收站**：每日子进程 `VACUUM INTO` 校验三库并打包 `bots/`；删除 Bot 与过期附件分别进入 `trash/` 与 `trash/uploads/` 保留 7 天，可查看与恢复。

### 运维与质量

- CLI：`pi-bot start` / `status` / `logs` / `doctor` / `update` / `restart`。
- **一键平滑升级**：类型门禁 → 前端构建 → 重启 → 探活（失败自动回滚）；前端产物内容 hash 寻址，无需手动清缓存。
- 门禁全本地串行（CI 当前停用），在提交与合并前运行安全扫描、类型检查、lint、前端构建验证与全量测试。

---

## 🏗️ 架构概览

```
pi-bot/                               # 核心源码仓
├── bin/pi-bot.mjs                    # CLI 入口（start / stop / status / logs / doctor / update）
├── prompts/                          # 提示词唯一数据源（kernel / thread / tools / events / security / memory + budget.json）
├── public/                           # Web 静态产物目录（由 npm run build:web 生成，不入库）
├── web/                              # 前端源码（React 18 + Vite/rolldown + Tailwind + Radix UI）
│   └── src/
│       ├── app/                      # 应用壳层、bootstrap、SSE 与操作 hooks
│       ├── features/                 # auth / board / chat / desktop / dialogs / inspector / settings / sidebar
│       ├── components/               # 通用与弹窗组件
│       ├── copy/ / types/            # 静态文案映射与前端类型定义
│       ├── lib/                      # API 客户端、渲染辅助、状态纯函数与模型映射
│       ├── shell/ / store/ / ui/     # 命令面板、状态存储与基础 UI 原语
├── src/                              # 后端服务源码
│   ├── cli/                          # CLI 子命令与升级/回滚检查
│   ├── contracts/                    # 前后端共享纯 TS DTO 与常量（无 node/hono 依赖）
│   ├── db/ / domain/                 # SQLite 仓储与核心业务模型（store, environments, settings, security）
│   ├── memory/                       # 记忆引擎、journal、蒸馏与 SQLite FTS5 索引
│   ├── plugins/                      # 工具与扩展能力（bot-comm, coding, shell, mcp, codemode, web, skills, remote-tools, schedule, security）
│   ├── prompts/                      # 提示词清单与模板渲染引擎
│   ├── routes/                       # 按域拆分的 Hono 路由模块
│   ├── runtime/                      # 持久化运行时（platform, threads, work, receipts, scheduler, desktop, retention）
│   └── server.ts                     # Hono HTTP API + SSE 事件流与进程启动入口
├── docs/                             # 文档体系（索引见 docs/README.md）
├── .githooks/                        # 本地 git 钩子（pre-push：部署事实扫描 + check:web + lint）
├── .github/workflows/ci.yml          # GitHub Actions CI
├── test/                             # 自动化测试套件
└── scripts/                          # 门禁与运维脚本（check-deploy-facts, check-docs-links, prompt-snapshot/eval, rollback-check 等）

~/.pi-bot/                            # 运行时数据目录（与代码仓物理隔离，支持 PI_BOT_DATA 自定义）
├── bot.db / runtime.db / memory.db   # 业务/看板库、Durable 运行时库、记忆索引库
├── USER.md / settings.yaml / groups.yaml
├── environments.yaml                 # 全局远程机器资产池（0o600 权限）
├── mcp.json                          # MCP 服务客户端配置
├── ssh/known_hosts                   # 隔离的主机指纹信任库（独立于宿主 ~/.ssh）
├── backups/ / trash/                 # 升级前备份、每日备份（daily/）与 Bot/附件两级回收站
└── bots/{id}/                        # Bot 人设 SOUL.md、bot.yaml、memory/、skills/、uploads/、home/
```

---

## 📦 安装与首次部署

### 1. 系统要求
- **操作系统**：macOS 或 Linux（x64 / arm64）
- **Node.js**：`>= 20.0.0`（CI 与推荐版本 `24.x`）
- **Git**：用于版本同步与代码追踪

### 2. 克隆与依赖安装
```bash
git clone https://github.com/xggaxlc/pi-bot.git
cd pi-bot

# 1. 安装后端与核心依赖（有 lockfile 时一律用 npm ci）
npm ci

# 2. 安装前端独立依赖
npm --prefix web ci

# 3. 构建 Web 静态产物（首次启动必做）
npm run build:web
```

> 💡 **CLI 命令行使用方式**：
> - **免全局安装（推荐，零污染）**：在仓库目录下通过 `npm run bot <command>` 或 `node bin/pi-bot.mjs <command>` 运行；
> - **安装为全局命令**：在仓库根目录执行 `npm install -g .`（或在有权限的环境中 `npm install -g git+ssh://git@github.com/xggaxlc/pi-bot.git`）。

### 3. 运行环境诊断与启动
```bash
npm run bot doctor                    # 自动检测 Node、sharp 原生库、核心数据库与环境权限

# 方式 A：前台启动（适合调试）
npm start                             # 默认端口 3210（开发 watch 模式：npm run dev）

# 方式 B：后台常驻启动（推荐生产与自托管）
npm run bot start                     # 或 pi-bot start
npm run bot status                    # 查看运行状态、PID 锁与探活
npm run bot logs -f                   # 实时追踪运行日志
```

打开浏览器访问：`http://localhost:3210`（局域网访问：`http://<电脑局域网IP>:3210`）。

### 使用 ChatGPT / Codex 订阅

在使用 systemd 的个人 Linux 实例中，安装依赖后，从运行 Bot 的系统账号执行一次：

```bash
sudo ./scripts/install-subscription-broker.sh "$(node -p 'process.execPath')"
```

在 Bot 服务环境中设置 `PI_BOT_SUBSCRIPTION_ENABLED=1` 和 `PI_BOT_SUBSCRIPTION_SOCKET=/run/pi-bot-subscription.sock`。启动命令用 `node --disable-sigusr1 --import tsx src/server.ts`。Bot 监听 `127.0.0.1`，远端浏览器可通过受保护的同源入口访问。

1. 打开「平台与模型设置 → 模型厂商 → ChatGPT / Codex 订阅」，点「使用 ChatGPT 继续」，再点「打开 ChatGPT 登录页」。
2. 在 OpenAI 页面选择账号并同意使用 ChatGPT 套餐。浏览器最后会跳转到一个 `127.0.0.1` 回调地址。通过 SSH 使用时，即使该页显示无法连接，也可以从地址栏复制完整地址。
3. 将地址填入原设置页的「完整回调地址」，点「确认授权」。看到「已连接」后，在对话的模型菜单选择「ChatGPT / Codex 订阅」分组中的模型，开启新话题并试发一条消息。

授权由独立系统服务持久保存并自动续期，正常重启或更新后可继续使用。首次从内存授权版本升级时需要重新授权一次。可用模型由授权账号的套餐决定。需要继续使用 API Key 时，在对话中切回「OpenAI API」分组即可。[OpenAI 订阅授权说明](https://developers.openai.com/siwc/token-sharing-open-source)

---

## 🔄 如何更新

Pi-Bot 支持平滑热重载更新，前端构建产物具备内容 Hash 寻址：`index.html` 返回 `Cache-Control: no-cache`（命中走 304），`/assets/*` 长期缓存，浏览器无需手动清缓存。

### 方式一：Web 网页端一键更新（推荐）
1. 点击侧边栏左下角的**版本号（如 `v0.22.x`）**，或打开「平台设置 → **关于**」（有新版本时版本号旁显示琥珀色圆点）；
2. 点击 **「检查更新」**，确认远端最新变更与升级须知；
3. 点击 **「立即一键平滑升级」**，后台自动完成在途检查、拉取、构建、重启与探活。

### 方式二：CLI 命令行更新
```bash
pi-bot update --check                 # 检查是否有新版本与在途状态
pi-bot update                         # 自动执行平滑升级流水线
```

### 方式三：手动分步更新
```bash
git pull origin master
npm run build:web
pi-bot restart
```

---

## 🛠️ 常用运维与校验命令

| 命令 | 用途 | 说明 |
|---|---|---|
| `pi-bot update` | 全自动平滑更新 | 在途检查 → ff-only 拉取 → typecheck → `build:web` → 重启 → `/health` 探活 |
| `pi-bot status` / `doctor` / `restart` | 运行态诊断与重启 | 查看 PID 锁与端口占用、依赖与三库自检、平滑重启 |
| `pi-bot logs -f` / `--work <id>` | 日志追踪与过滤 | `--work <id>` 按 `taskId` / `conversationId` 过滤日志 |
| `npm run check` | 本地全量门禁 | 依次运行 `check:deploy-facts` + `typecheck` + `check:web` + `lint` + `npm test` |
| `npm run check:deploy-facts` | 部署事实扫描 | 拦截真实主机名、个人家目录路径与非示例私网 IP |
| `npm run typecheck` | 后端与测试类型检查 | 覆盖 `src/` 与 `test/`，**不覆盖 `web/`** |
| `npm run check:web` | 前端类型检查与构建验证 | `web/scripts/check-web.mjs`（web `tsc --noEmit` + `vite build` 到 `mkdtemp` 唯一临时目录 + `.gz/.br` 预压缩校验，不写 `public/`） |
| `npm run lint` | 代码静态检查 | `oxlint` 全仓快速扫描 |
| `npm test` | 全量自动化测试 | 自带 `PI_BOT_TEST=1` 隔离，禁止触碰生产数据目录 |
| `npm run prompt:snapshot` | 提示词黄金快照与预算校验 | 改了提示词或工具描述后加 `-- --update` 重生成并提交 diff |
| `npm run prompt:eval` | 提示词行为评测（真模型） | 13 条用例（7 条 `blocking` 工具路径 + 6 条 `observational` AGENTS 查阅）；`--gate-only` 只跑门禁档，缺模型配置跳过退 0，详见 [`docs/ops/prompt-eval.md`](docs/ops/prompt-eval.md) |
| `npm run upgrade:rollback-check` | 回滚前在途闸门 | 手工退回旧版本前检查是否存在不可被旧版识别的在途工作，详见 [`docs/ops/dev-workflow.md`](docs/ops/dev-workflow.md) |
| `npm run build:web` | 前端生产构建 | 编译产物写入 `public/`；仅用于首次部署与发布，不用作验证 |

---

## 🧪 持续集成（CI）

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) 在每个 PR 与 `master` push 上运行（`ubuntu-latest` / Node 24）：

```bash
npm ci && cd web && npm ci && cd ..
npm run check:deploy-facts
npm run typecheck
npm run lint
npm run check:web
npm test
```

本地等价门禁为 `npm run check`。如需在本地 `git push` 前自动运行检查，可执行 `git config core.hooksPath .githooks`（用法见 [`docs/ops/dev-workflow.md`](docs/ops/dev-workflow.md) §2.1）。

---

## 🔒 安全与隔离规范

1. **生产与开发环境物理隔离**：生产位置与运维负责人写在根目录 `AGENTS.local.md`（不入库；模板 [`AGENTS.local.example.md`](AGENTS.local.example.md)）。日常开发在独立 worktree 与隔离 `PI_BOT_PORT` / `PI_BOT_DATA` 进行，禁止在生产目录修改或构建；Agent 不得自行升级或重启生产。
2. **真实主机与凭证隔离**：研发与测试严禁向 `~/.ssh/config` 中的真实主机发起未授权连接；私钥明文绝不写入配置或注入模型提示词，SSH 报错与日志自动脱敏。
3. **远端路径与边界控制**：`remote_bash` 及会话绑定环境后的读写工具均校验工作目录边界；外部网页/搜索/MCP/远端命令输出统一标记不可信边界，防提示注入与 SSRF（详见 [`docs/architecture/backend-structure.md`](docs/architecture/backend-structure.md)）。
4. **代码协作规范**：独立 worktree 开分支 → 过 `npm run check` → 发 PR → 经 review 与 CI 通过后由维护者合并并按节奏发版。
5. **局域网访问密码（可选，默认关闭）**：将密码写入 `<数据目录>/auth.password` 首行（`chmod 600`），或通过环境变量 `PI_BOT_PASSWORD` 启动服务，即可为 Web UI 与 `/api/*` 开启基于 `HttpOnly` Cookie / Bearer Token 的访问控制（详见 D236）。

---

## 📄 许可证

ISC
