# Pi-Bot

> 📚 **文档索引**：协作约定见 [AGENTS.md](AGENTS.md)；Bot 间消息与会话模型见 [docs/prd-bot-messaging.md](docs/prd-bot-messaging.md)；系统设计与决策见 [docs/DECISIONS.md](docs/DECISIONS.md)；定时任务设计见 [docs/scheduled-tasks.md](docs/scheduled-tasks.md)。

基于 **Pi 智能体生态（`@earendil-works/pi-*`）**、**pi-durable 持久化运行时** 与 **Hono** 构建的高性能个人智能体协作平台。

**Bot 是一等公民 · 多 Bot 组队自主协作 · 全局远程执行环境池 · MCP 插件生态 · 极致移动端工业体验**

---

## 🌟 核心特性（v0.1.0）

1. **多智能体异步非阻塞协作（Non-blocking Delegation & Subagents）**：
   - 彻底告别主会话转圈卡死。PM、Dev、Tester 各自拥有独立的执行会话与后台 Worker（`continue_in_background`）。
   - 派发任务后主会话秒回反馈，后台任务在独立会话中并行执行代码、构建、测试与推理，完成后自动汇报闭环。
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
   - 全站下拉选择框 Select 字号严格收敛至 12px 紧凑工业美感（D84）；
   - 弹窗多行输入框（SOUL / Memory）标准三段式弹性布局与防切字加固（D86）；
   - 模型思考深度选择器纵向内联手风琴折叠展开（Inline Accordion），根除向右悬浮溢出（D88）。
6. **三层记忆与语义检索体系（AppMemory）**：
   - L1 短记忆事实（`memory` 工具，`user` / `bot` 作用域）；
   - L2 会话历史持久化检索（SQLite FTS5 全文索引）；
   - L3 专题记忆文件（`memory_files`，`topics/*.md`）。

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
├── test/                             # 自动化测试套件（335+ 项全绿单元测试）
└── scripts/                          # 发布与运维脚本（release.sh 零宕机热重载）

~/.pi-bot/                            # 运行时数据目录（与代码仓物理隔离，支持 PI_BOT_DATA 自定义）
├── bot.db / runtime.db / memory.db   # 智能体元数据、Durable 运行时状态、记忆与检索数据库
├── environments.yaml                 # 全局远程机器资产池（0o600 权限保护）
├── mcp.json                          # MCP 服务客户端配置（标准生态格式）
├── settings.yaml / groups.yaml       # 全局设置与 Bot 团队分组
├── ssh/known_hosts                   # 隔离的主机指纹信任库（独立于宿主 ~/.ssh）
└── bots/{id}/                        # Bot 私有人设 SOUL.md、bot.yaml、私有技能与记忆
```

---

## 🚀 快速启动

### 1. 安装依赖
```bash
npm install
npm --prefix web install              # 前端是独立 package
```

### 2. 构建前端
```bash
npm run build:web                     # 构建产物输出到 public/
```

### 3. 运行环境诊断
```bash
node bin/pi-bot.mjs doctor            # 检查 Node 版本、sharp 原生库、核心依赖与端口占用
```

### 4. 启动服务
```bash
npm start                             # 启动服务（默认端口 3210）
# 或者使用开发模式（带文件 watch）：
npm run dev
```

打开浏览器访问：`http://localhost:3210`

---

## 🛠️ 常用命令

| 命令 | 用途 | 说明 |
|---|---|---|
| `npm run typecheck` | 后端类型检查 | 覆盖 `src/` 与测试代码 |
| `cd web && npx tsc --noEmit` | 前端类型检查 | 前端独立 TypeScript 检查 |
| `npm test` | 全量自动化测试 | 自动带 `PI_BOT_TEST=1` 物理防护隔离生产目录 |
| `npm run build:web` | 前端生产构建 | 编译产物写入 `public/`，热更新 Live 实例刷新即生效 |
| `node bin/pi-bot.mjs status` | 探活与状态检测 | 查看运行时 PID 锁状态、端口占用与运行时间 |
| `node bin/pi-bot.mjs logs -f` | 实时日志追踪 | 实时查看运行时日志流 |
| `bash scripts/release.sh --detach` | 生产平滑热发布 | 自动执行双端校验、构建、Fast-Forward 合入并 Kickstart Live 守护进程 |

---

## 🔒 安全与隔离规范

1. **生产实例物理隔离**：Live 生产实例运行于专用目录 `/Users/duwei/MyProject/pi-bot-master-run`，端口 `3210`，由 `launchd`（`com.pibot.live`）常驻守护；日常开发在工作区分支执行，禁止在主工作区直接启动生产服务。
2. **最高安全红线 5（真实主机保护）**：开发与自动化测试严禁向用户 `~/.ssh/config` 中的真实生产主机发起未授权网络连接，研发与测试一律采用本地纯 Mock 夹具。
3. **远端沙箱越权拦截**：专用远程工具（`remote_*`）执行路径被物理锁死在配置的 `cwd` 目录之下，任何绝对或相对越界访问直接抛错阻断。
4. **密钥防泄漏与脱敏**：私钥明文绝不写入配置、绝不注入模型提示词；所有 SSH 错误回显与日志均自动清洗物理文件路径。
5. **代码协作规范**：全员遵循「分支提 PR -> 独立代码审查与自动化单测（双通道 Typecheck + npm test）-> 合并 master -> 阶段发布 Release」规范。

---

## 📄 许可证

ISC
