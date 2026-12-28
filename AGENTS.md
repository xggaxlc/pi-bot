# AGENTS.md

> 若根存在 `AGENTS.local.md`，先读它（模板 `AGENTS.local.example.md`，不入库），以其中机器、目录与端口为准。

## 1. 【必读】基础红线与工作流

- **生产只读**：生产目录与数据严禁修改、构建、`npm install`、`commit` 或重启（`git status` 必须保持干净），除非**本会话**用户明确要求。禁止 `git push --force`、`reset --hard`、`clean -fd`、连接 `~/.ssh/config` 主机。
- **隔离测试**：起实例用 `PI_BOT_DATA=$(mktemp -d)` 与 `PI_BOT_PORT>=3400`；只 kill 自己 PID，禁止 `pkill`；临时文件放 `scratch/`，禁止写或读工作区外文件（过期边界测试一律注入时钟，禁止赌墙钟）。
- **安全边界**：平台不是沙箱，跑在启动用户身份下；防什么、不防什么、后台会话怎么自动放行，见 `docs/trust-model.md`（改安全/审批/路径判定前必读）。
- **分支与合并**：单任务独立 worktree + 分支 + PR；谁写不自合 PR。
- **测试范围与超时**：日常开发与交付只跑相关测试、`npm run check:fast` 与新增专项，**不跑本地全量 `npm test` / `npm run check`**（写任务书/goal/brief 也不写，除非排查测试或发版）；任何测试命令都必须设超时，超时先查卡在哪个文件或子进程、不要原样重跑。
- **CI 必过项**：分支保护只看 `static-checks` 与 `test-gate`；CI 失败只在本地跑失败的那一个测试文件（`node scripts/run-test-tier.mjs --files=test/xxx.test.ts`），修好再推。
- **专项检查与快照**：改前端单独验证用 `npm run check:web`（禁 `build:web` 作检查）；改提示词/工具描述跑 `npm run prompt:snapshot -- --update`；改 `bot.db` 结构须 bump `BOT_DB_SCHEMA_VERSION` 并跑 `npm run db:schema-snapshot -- --update`；改浏览器扩展运行代码须同时 bump `manifest.json` 的 `version`（纯文档不用）。
- **发版**：使用 `scripts/release-prepare.sh`（默认复用基线 master 全量 CI，仅显式 `--full-gate` 才在本地跑全量）。
- **加功能先归原语**：新能力先问「这是不是已有原语的一个用法」，不新增扩展槽位、不另建平行工具分类表或第二套审批通道，见 `docs/primitives.md`。
- **文档原则**：文档只写代码和测试表达不了的东西：为什么这样定、边界、红线。能用测试守住的写测试；参数、清单、数值不抄进文档；功能删除时同一个 PR 删掉对应文档。

## 2. CHANGELOG 写法

- 发版时的 CHANGELOG 只留「更新内容」。上面几句中文只写这一版新增的功能和废弃的东西，bug 不重复。下面每条提交标题也写成 `- ` 列表（第一行，可带 PR 号）。不要写「（下列提交标题）」这种纯文本，关于页原样渲染 Markdown，单独换行会粘成一段。不要写「升级须知」和「技术细节」。平时 PR 不改 CHANGELOG。不要写发版门禁行。
