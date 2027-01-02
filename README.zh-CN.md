<div align="center">

# Pi-Bot

自托管的长期 AI 智能体小队平台——独立 Bot、持久化 SQLite 运行时、Swarm 多成员编排、ACP 外部编码智能体与 Cordis 插件。

[English](README.md) · **简体中文**

[![CI](https://github.com/xggaxlc/pi-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/xggaxlc/pi-bot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/xggaxlc/pi-bot)](https://github.com/xggaxlc/pi-bot/releases)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[快速开始](#快速开始) · [核心特点](#核心特点) · [安全模型](#安全模型) · [配置与运维](#配置与运维) · [开发与文档](#开发与文档)

</div>

---

Pi-Bot 在本机 Node.js 上运行长期在线的 AI 智能体（**Bot**）小队，基于 [Pi 智能体生态](https://github.com/earendil-works/pi)、[Hono](https://hono.dev)、[Cordis](https://github.com/cordiverse/cordis) 与 SQLite 构建。全部状态保存在单个本地数据目录中。

![Pi-Bot 对话界面](docs/images/chat.png)

*截图来自干净的演示工作区。*

## 核心特点

- **长期在线的多智能体小队：** 每个 Bot 拥有独立人设（`SOUL.md`）、隔离工作区、记忆、技能、模型与安全策略。协作覆盖单聊、上看板的异步任务委派、私有分身，以及带共享消息板、`@成员` 直接交接与评审结论的 **Swarm** 编排。
- **原生模型与外部编码智能体（ACP）：** 同时支持主流模型 API、OAuth/订阅登录、本地 OpenAI 兼容端点（Ollama、vLLM），以及外部 ACP 编码智能体（Codex、Claude Code、Google Antigravity、CodeBuddy 或自定义 ACP CLI），共用同一套界面与权限模型。
- **持久化运行时与三层记忆：** 会话、工具调用、审批、定时任务与回执持久化在 WAL 模式 SQLite（`@earendil-works/pi-durable`），重启后自动对账恢复。记忆结合共享/独立事实（`USER.md` / `MEMORY.md`）、SQLite FTS5 历史检索与专题笔记、每日日志。
- **超越聊天的工具能力：** 内置本地编码与 shell 工具、共享 SSH 远程机器池（命令与远程文件）、Chrome/Chromium 浏览器自动化扩展、MCP 客户端与 QuickJS `codemode` 沙箱，以及面向外部客户端的标准 `/mcp` 服务端（OAuth 2.1）。
- **Cordis 全栈插件体系：** 进程内插件同时扩展后端与 React UI。内置插件覆盖主题外观、飞书、远程桌面、性能指标、Webhook、外部 MCP 工具与 `cc-remote`；第三方插件支持 ZIP 或公开 GitHub 地址安装，也可与 Bot 直接协作编写。
- **移动优先 Web UI 与 CLI：** 三语 React 界面（English、简体中文、繁體中文），可安装为 PWA，配套守护进程与可回滚升级 CLI。

![带回执的任务卡](docs/images/tasks.png)

<img src="docs/images/mobile.png" alt="手机上的 Pi-Bot" width="360">

## 快速开始

**前置要求**

- **Node.js 24（LTS）+** 推荐（`npm run bot doctor` 校验 `>= 22.19.0`，用于 `node:sqlite`）。
- **git**（克隆与自更新）；**`sharp`** 安装时自动下载预编译二进制（若无则需 C++ 编译工具链）。
- **ripgrep（`rg >= 14`）** 推荐安装，用于带 `.gitignore` 语义的高性能检索，也是 CI 必需项。
- **macOS、Linux 或 Windows**（CI 运行在 Ubuntu Linux；Windows 建议安装 Git for Windows）。
- **模型或智能体接入：** API Key、OAuth/订阅登录、本地 OpenAI 兼容端点或外部 ACP CLI。

**安装与启动**

```bash
git clone https://github.com/xggaxlc/pi-bot.git
cd pi-bot
npm ci
npm --prefix web ci
npm run build:web
npm start
```

> 请勿对根目录 `npm ci` 传入 `--ignore-scripts`：`postinstall` 会为 `@earendil-works/pi-durable` 与 `@earendil-works/pi-env` 应用必需补丁。

浏览器打开 **http://localhost:3210**（自动初始化 `~/.pi-bot` 与默认 **Pi Bot**），随后在 **设置 → 模型厂商** 或 **设置 → ACP 智能体** 完成配置。

<details>
<summary>手动配置 <code>models.json</code> 与后台守护进程</summary>

Pi-Bot 默认读取 `~/.pi/agent/models.json`（或 `PI_MODELS_PATH`）。OpenAI / Anthropic 最小示例：

```json
{
  "providers": {
    "openai": {
      "name": "OpenAI",
      "api": "openai-responses",
      "apiKey": "$OPENAI_API_KEY",
      "baseUrl": "https://api.openai.com/v1",
      "models": [{ "id": "gpt-5", "name": "GPT-5", "contextWindow": 400000, "reasoning": true }]
    },
    "anthropic": {
      "name": "Anthropic",
      "api": "anthropic-messages",
      "apiKey": "$ANTHROPIC_API_KEY",
      "baseUrl": "https://api.anthropic.com",
      "models": [{ "id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5", "contextWindow": 200000, "reasoning": true }]
    }
  }
}
```

接入 Ollama、vLLM 等 OpenAI 兼容网关时，请设 `"api": "openai-completions"`。

后台运行可使用 `npm run bot start|stop|restart|status|logs`（macOS `launchd` 可运行 `bash scripts/setup-live-worktree.sh --print-plist` 生成模板；Linux 使用 `systemd --user`；Windows 启动受管后台进程）。

</details>

## 配置与运维

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PI_BOT_DATA` | `~/.pi-bot` | 数据库、Bot、记忆、插件、备份与回收站所在目录。 |
| `PI_BOT_PORT` | `3210` | Web UI 与 API 的 HTTP 端口。 |
| `PI_BOT_HOST` | 未设置 | 监听地址（CLI 健康探活也会读取该值）。 |
| `PI_BOT_PASSWORD` | 未设置 | 保护 UI 与 `/api/*` 的访问密码（经环境变量设置时界面只读）。 |
| `PI_MODELS_PATH` | `~/.pi/agent/models.json` | 模型厂商与模型目录配置路径。 |

反向代理场景可按需配置 `PI_BOT_ALLOWED_HOSTS`、`PI_BOT_ALLOWED_ORIGINS` 与 `PI_BOT_PUBLIC_ORIGIN`；排查插件问题时可设 `PI_BOT_SAFE_MODE=1` 跳过加载内核插件。

```bash
npm run bot status        # 查看运行时锁、数据目录与 /health 探活
npm run bot doctor        # 自检 Node.js、sharp、数据目录与端口
npm run bot -- logs -f    # 实时跟踪日志（支持 --work <id> 过滤）
npm run bot upgrade       # 检查、备份、构建、重启，失败自动回滚
```

## 安全模型

> **Pi-Bot 不是操作系统沙箱。** 它以启动用户的本地身份与权限运行；内置检查用于减少误操作，无法隔离恶意代码。如需系统级隔离，请在容器、独立用户或虚拟机中运行。

- 统一四档安全模式（`只读`、`严格`、`标准`、`YOLO`），输入框旁一键切换并在原生与 ACP Bot 间保持一致；后台会话由三态 `backgroundApproval` 控制（定时任务恒拒 `ask` 档操作）。
- 审批卡展示逐行文件 diff，操作写入 SQLite 审计日志；经平台检查的本地工具硬拒访问 `${PI_BOT_DATA}/secrets/**` 与 `auth.password`。
- 不可信内容信封隔离、出站 SSRF 防护、SSH 主机指纹人工确认，以及可选 scrypt 访问密码（`PI_BOT_PASSWORD` 或 **设置 → 安全**）。

完整信任边界见 [docs/trust-model.md](docs/trust-model.md)。发现安全漏洞请通过 GitHub 提交私密安全公告，勿开公开 issue。

## 开发与文档

```bash
npm run dev               # 后端 watch 模式（tsx watch）
npm run dev:web           # 启动 web/ Vite 开发服务器
npm run build:web         # 构建前端生产产物到 public/
npm run check:fast        # 静态检查 + 受影响测试子集
npm run bot doctor        # 检查本地运行环境
```

提 PR 请保持改动聚焦并通过 `npm run check:fast`；修改 `prompts/` 或 `bot.db` 结构时同步更新快照（`npm run prompt:snapshot -- --update` / `npm run db:schema-snapshot -- --update`）；改动 `tools/browser-extension/` 运行代码须同步 bump `manifest.json` 的 `version`。

**文档索引**

- [docs/trust-model.md](docs/trust-model.md) — 信任边界、审批链与开发者红线
- [docs/external-mcp.md](docs/external-mcp.md) — `/mcp` 外部接入（OAuth 2.1、MCP Tasks）与出站 MCP 边界
- [docs/primitives.md](docs/primitives.md) — 扩展原语清单与设计准则
- [tools/browser-extension/README.md](tools/browser-extension/README.md) — Chrome/Chromium MV3 扩展安装与约束
- [skills/plugin-author/SKILL.md](skills/plugin-author/SKILL.md) — Cordis 全栈内核插件开发与部署指南
- [CHANGELOG.md](CHANGELOG.md) — 发版说明及历史版本升级迁移指引

## 许可证

MIT，见 [LICENSE](LICENSE)。
