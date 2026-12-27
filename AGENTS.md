# AGENTS.md

> 若根存在 `AGENTS.local.md`，先读它（模板 `AGENTS.local.example.md`，不入库），以其中机器、目录与端口为准。

## 1. 【必读】基础红线与工作流

- **生产只读**：生产目录与数据严禁修改、构建、`npm install`、`commit` 或重启（`git status` 必须保持干净），除非**本会话**用户明确要求。禁止 `git push --force`、`reset --hard`、`clean -fd`、连接 `~/.ssh/config` 主机。
- **隔离测试**：起实例用 `PI_BOT_DATA=$(mktemp -d)` 与 `PI_BOT_PORT>=3400`；只 kill 自己 PID，禁止 `pkill`；临时文件放 `scratch/`，禁止写或读工作区外文件（过期边界测试一律注入时钟，禁止赌墙钟）。
- **安全边界**：平台不是沙箱，它跑在启动它的用户身份下；我们防的是什么、不防什么、后台会话怎么自动放行，见 `docs/trust-model.md`（改安全/审批/路径判定前必读）。
- **协作与门禁**：单任务独立 worktree + 分支 + PR；谁写不自合 PR。日常开发与提 PR 交付前只跑**相关测试**和 **`npm run check:fast`**（静态全检 + 改动相关测试）及新增专项；**本地不跑全量 `npm test` / `npm run check`；PR 的 CI 跑全部快测试 + 相关慢测试，合入 master 后 CI 自动跑全量（快 + 全部慢）；测试分 6 组（`test (1/6..6/6)`，本地 `--check-partition` 默认也校验 6 组），固定汇总门禁 `test-gate`（`if: always()`，任一分组失败/取消/跳过都失败）与 `static-checks` 是分支保护只需要求的两个必过项**，正式发版用 `scripts/release-prepare.sh` 默认复用基线提交的 master 全量 CI（CI 在全新空 HOME 下跑测试），仅显式 `--full-gate` 才在本地跑全量 `npm run check`（CI 失败只在本地跑失败的那一个测试文件（`node scripts/run-test-tier.mjs --files=test/xxx.test.ts`），修好再推；写任务书、swarm goal、brief 也不写「本地跑全量」，除非任务本身就是排查测试或发版；任何测试命令都要设超时（脚本默认单文件 600s / 总 900s，自写命令加 `timeout`），超时先查卡在哪个文件或子进程、不要原样重跑。改前端单独验证用 `npm run check:web`，禁用 `build:web` 作检查；改提示词/工具描述跑 `npm run prompt:snapshot -- --update`；改 `bot.db` 结构须 bump `BOT_DB_SCHEMA_VERSION` 并跑 `npm run db:schema-snapshot -- --update`）。改浏览器扩展的运行代码（`tools/browser-extension/` 下 `sw/`、`content/`、`lib/`、`sw.js`、`content.js`、`popup.*`、`manifest.json`）必须**同时 bump `manifest.json` 的 `version`**（能力新增 minor、修 bug patch；纯文档不用），否则 `check:fast` 里的扩展版本守卫直接红，用户也无从知道该更新。
- **加功能先归原语**：新能力先问「这是不是已有原语（工具 / 提示词段 / 钩子 / 包装 / 任务 / 命名空间）的一个用法」，不新增扩展槽位、不另建平行的工具分类表或第二套审批通道，见 `docs/primitives.md`。

## 2. CHANGELOG 写法

- 发版时的 CHANGELOG 只留「更新内容」。上面几句中文只写这一版新增的功能和废弃的东西，bug 不重复。下面每条提交标题也写成 `- ` 列表（第一行，可带 PR 号）。不要写「（下列提交标题）」这种纯文本，关于页原样渲染 Markdown，单独换行会粘成一段。不要写「升级须知」和「技术细节」。平时 PR 不改 CHANGELOG。不要写发版门禁行。
