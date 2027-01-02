<div align="center">

# Pi-Bot

自托管的长期 AI 智能体小队平台——独立 Bot、持久化 SQLite 运行时、Swarm 多成员编排、ACP 外部编码智能体与 Cordis 内核插件。

[English](README.md) · **简体中文**

[![CI](https://github.com/xggaxlc/pi-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/xggaxlc/pi-bot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/xggaxlc/pi-bot)](https://github.com/xggaxlc/pi-bot/releases)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[快速开始](#快速开始) · [核心功能](#核心功能) · [内核插件](#内核插件) · [架构](#架构) · [安全模型](#安全模型) · [配置与运维](#配置与运维) · [开发与贡献](#开发与贡献) · [常见问题](#常见问题)

</div>

---

Pi-Bot 在你自己的机器上用 Node.js 运行一支长期在线的 AI 智能体（**Bot**）小队，基于 [Pi 智能体生态](https://github.com/earendil-works/pi)（`@earendil-works/pi-*`）、[Hono](https://hono.dev)、[Cordis](https://github.com/cordiverse/cordis) 与 SQLite 构建。全部状态保存在单个本地数据目录中，提供移动优先的 React Web UI 与轻量的运维 CLI。

![Pi-Bot 对话界面](docs/images/chat.png)

*截图来自干净的演示工作区。*

## 为什么选择 Pi-Bot

多数 AI 聊天界面围绕一个助手和多条一次性对话展开；Pi-Bot 建模的是长期存在、各自保存上下文、并能通过结构化任务互相协作的智能体。

- **Bot 是一等公民，而不是聊天线程。** 每个 Bot 拥有独立人设（`SOUL.md`）、隔离工作区（`home/`）、记忆、技能、主/备用模型与安全策略。
- **协作从单聊扩展到 Swarm。** 日常问答用直聊，异步委派用 `assign_task` 上看板，独立并行子任务用 `spawn_subagent`，规模更大的多角色协作则用 **Swarm** 共享消息板与 `@成员` 直接交接。
- **持久化内建于运行时。** 会话、轮次、工具调用、审批、定时任务与交付回执全部写入 WAL 模式 SQLite（`@earendil-works/pi-durable`），进程重启后会从数据库对账恢复在途工作。
- **原生模型与外部编码智能体（ACP）统一管理。** API、OAuth 或本地 OpenAI 兼容模型可与外部 ACP 智能体（Codex、Claude Code / `cc-remote`、Google Antigravity、CodeBuddy 或自定义 ACP CLI）共用同一套界面、看板与安全模型。
- **无需改核心即可扩展。** 进程内 Cordis 全栈内核插件支持后端服务、工具、HTTP/WebSocket 路由、外部渠道与 React UI 插槽，同时提供 Chrome/Chromium 浏览器扩展与标准 `/mcp` 服务端。

## 快速开始

### 前置要求

| 要求 | 说明 |
| --- | --- |
| **Node.js 24（LTS）+** | 推荐使用；CI 与发版运行在 24.x（`npm run bot doctor` 校验 `>= 22.19.0`，用于 `node:sqlite`）。 |
| **npm** | 随 Node.js 自带。 |
| **git** | 用于克隆仓库与 CLI 自更新。 |
| **ripgrep（`rg >= 14`）** | 推荐安装，用于带 `.gitignore` 语义的高性能 `grep`/`glob`（缺失时降级为不解析 `.gitignore` 的纯 JS 检索）；`npm run check:static` 与 CI 必须安装。 |
| **操作系统** | macOS、Linux 或 Windows。CI 测试运行在 Ubuntu Linux；Windows 下建议安装 Git for Windows 以支持 shell 与 git 操作。 |
| **模型或智能体接入** | API Key、本地 OpenAI 兼容端点（Ollama、vLLM）、支持的 OAuth/订阅账号，或外部 ACP 编码智能体 CLI。 |

安装期间 `sharp`（图片处理）会下载预编译二进制；若当前平台没有预编译包，npm 会回退到本地源码编译，需要 C++ 编译工具链。

### 安装与启动

```bash
git clone https://github.com/xggaxlc/pi-bot.git
cd pi-bot
npm ci
npm --prefix web ci
npm run build:web
npm start
```

> **请勿对根目录 `npm ci` 传入 `--ignore-scripts`。** `postinstall` 脚本会为 `@earendil-works/pi-durable` 与 `@earendil-works/pi-env` 应用并校验必需补丁；若 `postinstall` 报错，说明安装未完成。

在浏览器打开 **http://localhost:3210**。首次启动时会自动初始化 `~/.pi-bot` 并创建默认的 **Pi Bot**。

### 配置模型厂商或 ACP 智能体

- **通过 Web UI（推荐）：** 打开 **设置 → 模型厂商**（英文界面 **Settings → Providers**），选择内置预设、登录支持的 OAuth/订阅账号，或添加自定义 OpenAI 兼容 / Ollama 端点，保存后热加载生效，无需重启。若要接入外部编码智能体 CLI，打开 **设置 → ACP 智能体**。

<details>
<summary>手动配置模型厂商（<code>models.json</code>）</summary>

Pi-Bot 默认读取 `~/.pi/agent/models.json`（可通过 `PI_MODELS_PATH` 覆盖）。OpenAI 与 Anthropic 最小示例：

```json
{
  "providers": {
    "openai": {
      "name": "OpenAI",
      "api": "openai-responses",
      "apiKey": "$OPENAI_API_KEY",
      "baseUrl": "https://api.openai.com/v1",
      "models": [
        { "id": "gpt-5", "name": "GPT-5", "contextWindow": 400000, "reasoning": true }
      ]
    },
    "anthropic": {
      "name": "Anthropic",
      "api": "anthropic-messages",
      "apiKey": "$ANTHROPIC_API_KEY",
      "baseUrl": "https://api.anthropic.com",
      "models": [
        { "id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5", "contextWindow": 200000, "reasoning": true }
      ]
    }
  }
}
```

- 可直接填 API Key，也支持写成 `"$OPENAI_API_KEY"` 引用环境变量。
- 接入 OpenAI 兼容网关或本地服务（Ollama、vLLM、OneAPI）时，将 `baseUrl` 指向对应地址并设 `"api": "openai-completions"`。
- `thinkingLevels` 可选；省略时使用厂商上报的能力。

</details>

<details>
<summary>作为后台守护进程运行</summary>

`npm run bot start|stop|restart|status|logs` 封装了操作系统服务管理器：

- **macOS：** `launchd`（`com.pibot.live`）。可运行 `bash scripts/setup-live-worktree.sh --print-plist` 输出 plist 模板供参考配置。
- **Linux：** `systemd --user`（`pi-bot`），需提前注册服务单元。
- **Windows：** 通过 CLI 启动的受管后台进程。

首次体验或本地评估直接用 `npm start` 前台运行即可，日志会直接输出到终端。

</details>

### 最初五分钟

1. **发送第一条消息。** 在默认 **Pi Bot** 的输入框中选择已配置的模型，输入内容并回车。回复会流式输出，右侧面板实时展示上下文用量、活动任务与运行状态。
2. **创建第二个 Bot 并委派任务。** 点击侧栏底部 `+`，可选 7 个内置模板之一，填入名称与人设（`SOUL.md`）后创建。接着让 **Pi Bot** 派活，例如：*「让 Ops Bot 审一遍备份覆盖情况，然后回报」*。对话中的任务卡会跟踪进度并在完成后投递回执。

![带回执的任务卡](docs/images/tasks.png)

## 核心功能

### 多智能体协作与 Swarm

| 模式 | 适用场景 | 关键行为 |
| --- | --- | --- |
| **直聊** | 一对一问答与迭代协作 | SSE 流式输出、会话待办（`todo_*`）、跟进提醒、文件投递（`send_file`）与工作区卡片（`share_workspace`）。 |
| **任务委派**（`assign_task`） | Bot 之间的异步交接 | 在实时看板上生成任务卡，在目标 Bot 独立会话中运行，支持中途补话（`message_task`）、打断/停止、自动回报回执，以及决定卡/凭据卡（`report_to_user`、`request_secret`）。 |
| **私有分身**（`spawn_subagent`） | 独立的并行子任务 | 派生带独立模型与思考等级的后台分身，进程重启后可恢复。 |
| **Swarm** | 规模更大的多角色或并行流程 | 独立协调者会话、共享消息板、`@成员` 直接交接、评审通过/退回结论、实时协作流程图、受控分裂下级、复用待命成员、防循环熔断护栏，并支持原生与 ACP 成员混编。 |

其他 Bot 管理能力：

- 按 Bot 隔离 `SOUL.md`、`home/` 工作区、记忆、技能与安全策略覆写。
- 7 个内置模板：`assistant`、`dev`、`ops`、`pm`、`researcher`、`reviewer`、`tester`。
- 侧栏分组、置顶，以及 **全部 / 动态** 面板切换（待处理 / 运行中 / 最近活跃）。
- 支持克隆 Bot 以及跨实例批量 ZIP 导出/导入。

### 模型与外部编码智能体（ACP）

- **原生模型厂商：** 内置 40+ 厂商预设（Anthropic、OpenAI、OpenAI Codex、Google Gemini、Vertex AI、Amazon Bedrock、Azure OpenAI、DeepSeek、OpenRouter、xAI、Groq、Mistral、Moonshot/Kimi、Qwen、MiniMax、GitHub Copilot 等），同时支持任意 OpenAI 兼容或 Ollama 端点。支持厂商提供的 OAuth/订阅登录、模型目录刷新、按模型配置思考等级，以及主模型持续失败时自动切换备用模型。
- **外部 ACP 智能体：** 可将外部编码智能体直接绑定为 Bot 后端（覆盖直聊、任务、分身、定时任务与 Swarm），也可通过 `acp_run` 按需调用。内置预设包含 **Google Antigravity**（`agy`）、**OpenAI Codex**（内置 `@agentclientprotocol/codex-acp`）与 **CodeBuddy Code**（`codebuddy`）；**Claude Code** 可通过 `claude-agent-acp` 或内置 `cc-remote` 插件接入，也可在 `acp.json` 中添加自定义 ACP CLI。
- **统一接入能力：** ACP Bot 共用四档安全模式、审批卡、订阅额度展示（若 ACP 代理上报该能力），以及覆盖后台作业、待办、浏览器工具、远程文件工具、记忆、平台管理与 MCP 的平台工具桥。

### 工具、远程机器、浏览器与 MCP

- **本地编码与 shell：** `read`、`write`、`edit`、`list_dir`、`glob`、`grep`（ripgrep 快路径，缺失时降级为纯 JS 检索）、`bash`（超长截断时保留首尾并将完整输出落盘到临时文件）、受管后台 shell 作业（`bg_job_*`）、`web_fetch` 与会话待办。
- **远程 SSH 机器池：** 共享 `environments.yaml`、`remote_bash` 与远程文件工具（`remote_read`、`remote_edit`、`remote_write`、`remote_grep`、`remote_glob`），使用独立 `ssh/known_hosts` 并要求首次连接人工确认主机指纹。
- **浏览器自动化扩展：** Chrome/Chromium MV3 扩展（[tools/browser-extension/README.md](tools/browser-extension/README.md)），经 WebSocket 配对连接。按对话隔离 `pi-bot` 标签组，支持快照、语义查找（`browser_find`）、点击/填写/选择/上传、控制台与网络抓包、HAR 导出、视口/设备模拟以及可选开启的 `browser_eval`。
- **MCP 客户端、Codemode 与延迟加载：** 接入外部 MCP 服务（支持 OAuth 与 `2026-07-28` 无状态兼容），在 QuickJS `codemode` 沙箱中用 JS 批量编排多步工具调用，并通过 `tool_search` 按需发现低频工具。
- **外部 MCP 服务端（`/mcp`）：** 通过 OAuth 2.1（PKCE `S256`、DCR、CIMD）与 MCP Tasks 扩展把 Pi-Bot 暴露给 Claude Code、Codex 等外部客户端（[docs/external-mcp.md](docs/external-mcp.md)），支持列出 Bot、发消息与管理委派任务。

### 三层记忆与持久化运行时

- **L1 事实记忆：** 所有 Bot 共享 `USER.md`，每个 Bot 拥有独立 `MEMORY.md`。
- **L2 历史检索：** 基于 SQLite FTS5 的全量对话全文检索，支持逐条展开上下文。
- **L3 专题与日志：** `topics/*.md` 专题笔记与只追加的 `journal/YYYY-MM-DD.md` 每日日志，支持任务/压缩/重置后后台自动提炼，以及界面手动编辑与撤销。
- **持久化执行：** 通过 `pi-durable` 写入 WAL 模式 SQLite，SSE 流式推送并在刷新时完整回放状态；支持 cron 定时任务（可按任务独立指定模型与思考等级）和跟进提醒。

### Web UI、主题与手机 PWA

- 基于 React 18、Vite（Rolldown）、Tailwind CSS 与 Radix UI 构建。
- 三语界面：**English**、**简体中文**、**繁體中文**。
- 提供命令面板、token 用量统计与备份管理界面。
- 移动优先响应式布局，可安装为 PWA。

<img src="docs/images/mobile.png" alt="手机上的 Pi-Bot" width="360">

## 内核插件

Pi-Bot 采用进程内 **Cordis** 全栈内核插件架构（已取代旧版子进程扩展）。后端入口（`pi-bot/kernel`）组合平台服务、原生 + ACP 双栖工具、HTTP/WebSocket 路由与外部渠道；前端入口（`pi-bot/client`）向 React UI 插槽注册组件。

### 内置内核插件

| 插件 ID | 默认状态 | 功能 |
| --- | --- | --- |
| `app-skins` | 启用 | 主题与外观中心：8 套精选皮肤 + 浅色/深色/自动明暗切换、头像风格与微动效、首屏零闪烁。 |
| `feishu` | 启用 | 飞书群聊接入：扫码创建/选择应用、群绑定、成员准入控制、图片收发、引用识别与 `feishu_send`。 |
| `desktop` | 启用 | 内置远程桌面视图（Linux Xvnc/x11vnc、macOS 屏幕共享），经 WebSocket 推送 WebP 脏矩形帧并回传键鼠事件。 |
| `perf-metrics` | 启用 | 工作台运行指标卡（缓存命中率、首字耗时 TTFT、输出速度 TPS）与可选消息底栏性能标签。 |
| `webhooks` | 停用 | 按 Bot 创建 Webhook 收件箱，支持 GitHub HMAC 签名校验、事件过滤与通用 JSON 推送。 |
| `external-mcp-tools` | 停用 | 向 `/mcp` 开放可配置的平台读写工具（浏览器、技能、记忆、历史对话、文件、shell），支持逐项开关与目录白名单。 |
| `cc-remote` | 停用 | 安装、配置并自检 `cc-remote`，经 SSH/ACP 连接远端 Claude Code，同时在本机执行文件与命令。 |

### 安装与开发插件

- **在 设置 → 扩展 中安装：** 支持上传插件 ZIP，或填公开 **GitHub 地址** 安装（仓库首页、指定分支/tag/commit 或仓库子目录）。从 GitHub 安装的插件支持按最新 tag 检查更新，以及带自动备份/回滚的一键更新。
- **与 Bot 一起编写（Creator Mode）：** Bot 可通过 `ext_inspect`、`ext_save`、`ext_test`、`ext_apply`、`ext_manage` 查看服务与插槽、编写草稿、静态校验、隔离试挂载、热发布与回滚内核插件。详见 [skills/plugin-author/SKILL.md](skills/plugin-author/SKILL.md)。

## 架构

```mermaid
flowchart LR
    subgraph Clients["客户端与渠道"]
        UI["Web UI / PWA"]
        Feishu["飞书"]
        ExtMCP["外部 MCP 客户端"]
        BrowserExt["浏览器扩展"]
    end

    Server["Hono 服务 (HTTP / SSE / WebSocket)"]

    subgraph Core["平台核心"]
        Runtime["持久化运行时 (pi-durable)"]
        Kernel["Cordis 内核插件"]
        Security["统一安全闸门"]
    end

    subgraph Backends["状态、模型与执行"]
        SQLite["SQLite (WAL + FTS5)"]
        Models["模型厂商与 ACP 智能体"]
        Tools["本地 / SSH / MCP / Codemode 工具"]
    end

    UI --> Server
    Feishu --> Server
    ExtMCP --> Server
    BrowserExt --> Server
    Server --> Runtime
    Server --> Kernel
    Runtime --> Security
    Kernel --> Security
    Runtime --> SQLite
    Security --> Models
    Security --> Tools
```

```text
pi-bot/
├── bin/                      # CLI 入口（pi-bot.mjs）
├── src/
│   ├── cli/                  # CLI 子命令、守护进程控制、doctor、update/upgrade
│   ├── contracts/            # 与前端共享的 DTO（不依赖 Node/Hono）
│   ├── db/  domain/          # SQLite 仓储与领域模型
│   ├── kernel/               # Cordis 插件宿主、清单校验、Creator Mode、内核服务
│   ├── media/                # 图片与媒体处理辅助
│   ├── memory/               # 记忆引擎、日志、提炼与 FTS5 检索索引
│   ├── ops/                  # 服务控制、备份与升级流水线
│   ├── plugins/              # 内置智能体工具与运行时扩展
│   ├── prompts/              # 提示词清单与模板渲染
│   ├── routes/               # 按域拆分的 Hono HTTP/SSE/WS 路由
│   ├── runtime/              # 持久化运行时、任务、Swarm、ACP 桥接与调度器
│   ├── security/             # SSRF 防护、外部内容包裹与路径校验
│   ├── server/               # 应用装配、中间件与路由注册
│   └── server.ts             # 进程入口
├── kernel-plugins/           # 7 个内置 Cordis 全栈内核插件
├── prompts/                  # 提示词源文件与能力清单
├── skills/  templates/       # 内置技能与 7 个 Bot 模板
├── tools/browser-extension/  # Chrome/Chromium MV3 浏览器自动化扩展
├── web/                      # React 18 + Vite (Rolldown) + Tailwind CSS + Radix UI
├── public/                   # 前端构建产物（不入库，由 npm run build:web 生成）
├── test/  scripts/           # node:test 测试套件、构建脚本与架构守卫
├── docs/  examples/          # 设计文档与内核插件范本
└── .github/workflows/        # CI 工作流
```

## 安全模型

> **Pi-Bot 不是操作系统沙箱。** 它跑在启动进程的用户身份下，文件、命令与网络都使用你的权限。内建检查用于减少误操作（误删、误泄密、无人值守误放行），不能隔离恶意代码。若需系统级隔离，请将其运行在容器、独立用户或虚拟机中。

- **统一四档安全模式：** `只读`（`readonly`）、`严格`（`strict`）、`标准`（`standard`，默认）与 `YOLO`（`open`），输入框旁可一键切换，原生与 ACP Bot 统一对齐。
- **后台会话审批策略（`backgroundApproval`）：** 三档取值（默认 `auto_allow`，以及 `ask`、`deny`）控制任务、分身与 Swarm 中原本需要审批（`ask`）的调用；定时任务恒拒 `ask` 档操作。
- **审批透明与审计：** 文件写入/编辑审批卡直接展示逐行 diff；每次自动放行与拒绝都会写入 SQLite 审计日志。
- **凭据保护：** 每个 Bot 的凭据库使用 `0700` 目录与 `0600` 文件，不落入 SQLite 或导出包。经平台检查的本地工具对 `${PI_BOT_DATA}/secrets/**` 与 `auth.password` 执行硬拒，`YOLO` 档也不豁免（外部 ACP 引擎下的边界说明见 [docs/trust-model.md](docs/trust-model.md)）。
- **不可信输入与网络边界：** 网页、MCP 返回与远程命令输出在送入模型前会包裹不可信数据信封；平台发起的 HTTP 抓取默认启用 SSRF 防护；SSH 连接要求首次手动确认主机指纹。
- **可选访问密码：** 可在 **设置 → 安全** 中配置（以 scrypt 哈希存于 `<数据目录>/auth.password`）或通过 `PI_BOT_PASSWORD` 传入。设置或修改密码会使所有已登录会话失效。登录请求按客户端 IP 限流，仅在回环反代下采信 `X-Forwarded-For`。

完整的保护范围、不防什么及开发者红线见 [docs/trust-model.md](docs/trust-model.md)。发现安全漏洞请通过 GitHub 提交私密安全公告（Security Advisory），勿开公开 issue。

## 配置与运维

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PI_BOT_DATA` | `~/.pi-bot` | 数据目录：存放数据库、Bot、记忆、插件、上传件、备份与回收站。 |
| `PI_BOT_PORT` | `3210` | Web UI 与 API 的 HTTP 监听端口。 |
| `PI_BOT_HOST` | 未设置（全部地址） | 监听地址；`pi-bot` CLI 健康探活也会读取该值。 |
| `PI_BOT_PASSWORD` | 未设置 | 保护 UI 与 `/api/*` 的访问密码；经环境变量设置时界面侧只读。 |
| `PI_BOT_ALLOWED_HOSTS` | 未设置 | 反向代理场景下额外放行的 `Host` 域名列表。 |
| `PI_BOT_ALLOWED_ORIGINS` | 未设置 | 跨站检查涉及代理域名时额外放行的 `Origin` 列表。 |
| `PI_BOT_PUBLIC_ORIGIN` | 未设置 | 反向代理下显式覆盖 OAuth 发现与同意页使用的公网 Origin。 |
| `PI_MODELS_PATH` | `~/.pi/agent/models.json` | 模型厂商与模型目录配置文件路径。 |
| `PI_BOT_SAFE_MODE` | 未设置 | 设为 `1` 时跳过加载所有内核插件并禁止插件试挂载。 |

```bash
PI_BOT_DATA=/srv/pi-bot PI_BOT_PORT=3300 npm start
```

### CLI 与运维命令

通过 `npm run bot <command>` 调用（若全局安装则直接用 `pi-bot`）：

| 命令 | 说明 |
| --- | --- |
| `start` / `stop` / `restart` | 管理操作系统守护进程（macOS `launchd`、Linux `systemd --user`、Windows 后台进程）。 |
| `status` | 查看运行时锁、数据目录与 `/health` 探活状态。 |
| `logs [-f] [-n <N>] [--work <id>]` | 查看或跟踪运行日志，可按任务/会话 ID 过滤。 |
| `doctor` | 自检 Node.js 版本、`sharp`、数据目录权限、核心数据库与端口可用性。 |
| `update [--target latest\|master\|vX.Y.Z]` | 检查最新稳定发版 tag（默认）或指定目标 ref 是否有更新。 |
| `upgrade [--detach] [--target ...]` | 可回滚升级流水线：磁盘空间备份守卫 → 拉取 → 安装/构建 → 重启 → `/health` 探活，失败自动回滚。 |
| `bot list \| create <name>` | 从命令行列出或创建 Bot。 |

Web 界面 **设置 → 数据** 提供每日备份与升级备份的保留份数管理及清理；删除的 Bot、插件与过期上传件会进入两级回收站保留。

<details>
<summary>数据目录结构（<code>~/.pi-bot/</code>）</summary>

```text
~/.pi-bot/
├── bot.db  runtime.db  memory.db  kernel-plugins.db  entry-telemetry.db
├── USER.md  settings.yaml  groups.yaml  security.yaml
├── environments.yaml           # 远程 SSH 机器池（0600）
├── mcp.json  acp.json          # 外部 MCP 服务与 ACP 智能体
├── plugins.json                # 插件注册表配置
├── browser-ext-tokens.json     # 浏览器扩展哈希令牌
├── external-mcp-oauth.json     # /mcp 的 OAuth 2.1 客户端、授权与令牌
├── secrets/                    # 按 Bot 隔离的凭据库（0700）
├── ssh/known_hosts             # 独立 SSH 主机指纹信任库
├── bots/<id>/                  # SOUL.md、bot.yaml、memory/、skills/、uploads/、home/
├── kernel-plugins/             # 已安装的第三方 Cordis 插件
├── plugin-data/                # 按插件隔离的持久化数据
├── backups/  trash/            # 每日/升级备份归档与两级回收站
└── skills/  templates/         # 实例级共享技能与 Bot 模板
```

</details>

## 开发与贡献

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | 后端 watch 模式（`tsx watch`）。 |
| `npm run dev:web` | 启动 `web/` 的 Vite 开发服务器。 |
| `npm run build:web` | 构建前端生产产物至 `public/`。 |
| `npm run check:fast` | 运行全部静态检查与受影响的测试子集（本地快检门禁）。 |
| `npm run check:static` | 运行 typecheck、`check:web`、`oxlint`、`check:arch`、`check:deploy-facts`、`check:docs-links`、`check:rg`、补丁检查与扩展版本守卫。 |
| `npm run check:web` | 前端类型检查、隔离临时目录 Vite 构建与预压缩校验（不改写 `public/`）。 |
| `npm run test:unit` / `test:integration` / `test` | 在隔离临时数据目录中运行单元、集成或全量 `node:test` 测试套件。 |
| `npm run prompt:snapshot` | 校验提示词黄金快照与 token 预算（`-- --update` 重新生成）。 |
| `npm run db:schema-snapshot` | 校验 `bot.db` 结构快照（`-- --update` 重新生成）。 |

`.github/workflows/ci.yml` 在 Ubuntu Linux 的全新空 `HOME` 与隔离 `PI_BOT_DATA` 中运行 `static-checks` 与 6 分片 `test-gate`。

### 参与贡献

1. 每个 PR 尽量聚焦单一改动。
2. 提交 PR 前先跑 `npm run check:fast`；改了提示词或 `bot.db` 结构时，记得运行 `npm run prompt:snapshot -- --update` 或 `npm run db:schema-snapshot -- --update`。
3. 改动 `tools/browser-extension/` 运行代码时，必须同步 bump `tools/browser-extension/manifest.json` 的 `version`（`check:browser-ext-version` 会校验）。
4. 涉及 UI 改动时附上截图或短录屏。

### 文档索引

| 文档 | 内容 |
| --- | --- |
| [docs/trust-model.md](docs/trust-model.md) | 信任边界、防什么与不防什么、审批链与开发者红线 |
| [docs/external-mcp.md](docs/external-mcp.md) | `/mcp` 外部接入（OAuth 2.1、MCP Tasks）与出站 MCP 边界 |
| [docs/primitives.md](docs/primitives.md) | 扩展原语清单以及新能力如何映射到已有 hook / tool / task |
| [tools/browser-extension/README.md](tools/browser-extension/README.md) | Chrome/Chromium MV3 扩展安装、配对、隔离与工具约束 |
| [skills/plugin-author/SKILL.md](skills/plugin-author/SKILL.md) | Cordis 全栈内核插件开发、测试与部署指南 |
| [CHANGELOG.md](CHANGELOG.md) | 发版说明及各版本的升级迁移指引 |

## 常见问题

<details>
<summary>端口已被占用（<code>EADDRINUSE</code>）。</summary>

换一个端口启动：`PI_BOT_PORT=3300 npm start`。若以守护进程运行，在服务配置（`launchd` plist 或 `systemd` unit）中设置 `PI_BOT_PORT` 后执行 `npm run bot restart`。

</details>

<details>
<summary><code>npm ci</code> 在 <code>postinstall</code> 或编译 <code>sharp</code> 时失败。</summary>

确认 `node -v` 为 `v24.x`（或 `>= 22.19.0`），且不要传 `--ignore-scripts`。`postinstall` 负责为 `@earendil-works/pi-durable` 与 `@earendil-works/pi-env` 打补丁并校验。若当前平台缺少 `sharp` 预编译包，请先安装 C++ 编译工具链（macOS 运行 `xcode-select --install`，Linux 安装 `build-essential` 与 Python）后重试 `npm ci`。

</details>

<details>
<summary><code>git pull</code> 之后或首次打开界面白屏。</summary>

前端静态资源由 `public/` 提供，执行一次 `npm run build:web` 后刷新页面即可（`npm run bot upgrade` 会自动构建）。

</details>

<details>
<summary>模型厂商连不通或没有可用模型。</summary>

打开 **设置 → 模型厂商** 点击对应厂商卡片上的 **测试**，或检查 `~/.pi/agent/models.json`（及 `PI_MODELS_PATH`）。Anthropic 的 `baseUrl` 应为 `https://api.anthropic.com`（不带 `/v1`）；OpenAI 兼容端点（Ollama、vLLM、OneAPI）需设 `"api": "openai-completions"`。

</details>

<details>
<summary>忘记了访问密码。</summary>

没有自助重置链接。在宿主机删除 `<数据目录>/auth.password`（或取消 `PI_BOT_PASSWORD`）并重启服务。界面设置的密码保存为 scrypt 哈希，无法通过编辑文件恢复。

</details>

<details>
<summary>可以部署在反向代理后面吗？</summary>

可以。在同机反向代理终止 TLS 并转发至 `PI_BOT_PORT`。若使用自定义域名，请加入 `PI_BOT_ALLOWED_HOSTS`（若请求 `Origin` 或对外 OAuth URL 与代理后 `Host` 不同，同时配置 `PI_BOT_ALLOWED_ORIGINS` / `PI_BOT_PUBLIC_ORIGIN`）。只有代理从回环地址接入时才会采信 `X-Forwarded-For`，并取最右侧非回环地址；若前端还有一层代理或 CDN，请由本机代理还原真实客户端 IP。

</details>

<details>
<summary>从旧版本升级时的迁移说明在哪里看？</summary>

请查阅 [CHANGELOG.md](CHANGELOG.md) 中对应版本的升级说明——例如旧版 Webhook 收件箱迁为默认停用内置插件 `webhooks` 时的端点、密钥与待处理事件自动迁移规则及新回调路径 `/api/webhooks/p/webhooks/in/<id>`。

</details>

## 许可证

MIT，见 [LICENSE](LICENSE)。

Copyright (c) 2026 xggaxlc.
