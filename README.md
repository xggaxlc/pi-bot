# Pi-Bot (Team Edition)

> 📚 **文档索引**：协作约定见 [AGENTS.md](AGENTS.md)；Bot 间消息与会话模型见 [docs/prd-bot-messaging.md](docs/prd-bot-messaging.md)；设计与实现决策见 [docs/DECISIONS.md](docs/DECISIONS.md)。
> 本 README 描述产品愿景，若与 PRD 冲突以 PRD 为准。

基于 **Pi 智能体生态（`@earendil-works/pi-*`）** 与 **Hono** 构建的多项目、多角色智能体协同平台。

专为开发者打造：**本地运行 + 多项目隔离 + 专属 Bot 团队（PM / Dev / Tester）+ 异步非阻塞委派 + 类 Pi TUI 极客 Web 界面**。

---

## 🌟 核心特性与解决的痛点

1. **彻底解决 Agent 阻塞与卡死排队（Non-blocking Delegation）**：
   - 传统多 Agent 框架在 PM 调 Dev 写代码时，主线程或会话会同步等待几分钟，用户想继续说话全在排队转圈。
   - **Pi-Bot 方案**：PM、Dev、Tester 拥有独立的会话与任务状态机。PM 在分析拆解后调用 `delegate_task`，任务以后台 Worker 独立运行，PM 立即秒回用户汇报进度，用户无需等待，可随时继续与 PM 交流。
2. **多项目独立隔离（Workspace & CWD Isolation）**：
   - 支持同时维护并快速切换多个本地项目。
   - Dev 与 Tester 的文件读写（`read_file`, `write_file`, `edit_file`）和命令行执行（`run_command`）被**严格锁定在当前项目物理工作区内**，互不干扰，安全可靠。
3. **原生无缝接入 Pi 生态（Pi AI & Durable Harness）**：
   - 自动发现并加载本地已配置的模型网关（如 `magpie`、OpenAI、DeepSeek、Gemini、Claude 等）。
   - 沿用 Pi 的 Tool / Extension 扩展机制，未来可随时加载各类社区插件。
4. **精美暗色极客 Web 端（Pi TUI 质感）**：
   - 三栏布局：左侧多项目列表与团队概况、中间多角色对话与工具调用追踪、右侧异步任务实时看板。
   - 支持 SSE（Server-Sent Events）毫秒级实时流式推流、思考流折叠与工具执行日志展开。

---

## 👥 专属 Bot 团队分工

| 角色 | 核心职责 | 默认挂载工具 | 运行模式 |
| :--- | :--- | :--- | :--- |
| 👔 **PM (产品经理/架构师)** | 需求澄清、系统架构设计、任务拆解与全局调度 | `delegate_task`, `read_file`, `list_dir`, `web_search` | 前台与用户直接交流，秒级响应 |
| 💻 **Dev (研发工程师)** | 代码阅读、文件读写、指令执行与 Bug 修复 | `read_file`, `write_file`, `edit_file`, `list_dir`, `run_command` | 支持后台异步消费任务，或前台直连 |
| 🧪 **Tester (测试工程师)** | 自动化测试套件执行、代码静态检查、质量验收 | `run_command`, `read_file`, `list_dir` | 验证交付成果，确保 0 缺陷 |

---

## 🚀 快速启动

### 1. 安装依赖（已就绪）
```bash
npm install
npm --prefix web install   # 前端是独立 package，需单独安装
```

### 2. 构建前端（首次运行必做）
```bash
npm run build:web
# 产物输出到 public/（assets/ + index.html），该目录不入库
# 跳过这步直接启动会导致页面 404
```

### 3. 启动服务
```bash
npm start
# 或者开发热重载模式：
npm run dev
```

### 4. 打开浏览器访问
```
http://localhost:3210
```

> 运行时状态（用户档案、Bot/团队/工作区、记忆、SQLite）默认放在 `~/.pi-bot`，与代码仓彻底分离；
> 可用 `PI_BOT_DATA` 指向其他目录。首次启动只创建一个「助理」Bot，团队与工作区按需自建。

---

## 📁 目录结构

```
pi-bot/                         # 代码仓（与运行时状态完全分离）
├── public/                    # Web 前端静态目录（构建产物，不入库，由 npm run build:web 生成）
│   └── index.html             # Vite 构建入口页（引用 assets/ 下带 hash 的资源）
├── web/                       # 前端源码（React + Vite + Tailwind）
├── src/                       # 后端核心源码
│   ├── types.ts               # 核心数据结构与接口定义
│   ├── storage.ts             # 项目与任务持久化引擎
│   ├── model-runtime.ts       # Pi-AI 模型网关加载与角色分配
│   ├── agent-team.ts          # PM/Dev/Tester 状态机与异步委派协调器
│   ├── tools/                 # 安全工具集（读写、编辑、命令执行、任务委派）
│   │   └── index.ts
│   ├── health.ts              # 健康检查模块（由 Dev Bot 自动编写交付）
│   └── server.ts              # Hono HTTP API 与 SSE 事件推流服务
├── package.json
└── tsconfig.json

~/.pi-bot/                      # 运行时状态（用户目录，不入库，首次启动自动生成）
├── USER.md                     # 全局用户档案
├── bots/{id}/                  # Bot 配置 bot.yaml + 人格 SOUL.md + 记忆 + 技能 + 上传件
├── teams/{id}/                 # 团队 TEAM.md、team.yaml 与团队记忆
├── workspaces/                 # 已注册项目工作区
├── *.yaml / plugins.json       # 全局设置、安全策略、Bot 分组、插件开关
└── *.db                        # 会话 / 任务 / 记忆索引（SQLite）
                                # 换位置用环境变量 PI_BOT_DATA 指向其他目录
```

---

## ⚡ 异步非阻塞工作流演示

1. 用户在 Web 界面向 **PM** 提出需求：“*请创建一个健康检查模块 src/health.ts 并集成到服务中*”。
2. **PM** 理解需求并调用 `delegate_task` 委派给 **Dev**。
3. **PM 立即向用户汇报**：“*任务已成功派发给 Dev，Dev 正在后台编写与执行代码，您可以继续与我交流其他事项*”（耗时仅 2 秒）。
4. **Dev 在后台独立接单**：自动读取目录、检查项目结构、编写代码并运行 `npm run typecheck`。
5. **右侧任务看板与聊天流实时更新**：Dev 完成后自动向团队广播交付报告，展示完整的修改日志与验收测试结果。
