# 开发流程（pi-bot）

本文只写「一条需求从写代码到上生产」的落地动作。团队协作原则见 `AGENTS.md` §8，决策记录见 `docs/decisions/INDEX.md`（原文 `docs/archive/decisions-history.md`）。

本部署的机器、目录、端口、服务名、升级方式见仓库根 `AGENTS.local.md`（不入库；模板 `AGENTS.local.example.md`）。与本文冲突时：红线以 `AGENTS.md` 为准，事实以 `AGENTS.local.md` 为准。

## 1. 开发环境位置

开发实例与生产实例必须物理隔离：不同代码目录、不同 `PI_BOT_DATA`、不同端口。具体值只写在 `AGENTS.local.md`，不写进仓库。

- 开发数据目录空目录初始化，**绝不从生产复制**。
- **开发机上永远不要**：启动/重启生产服务、读写生产数据目录、跑生产发布。
- 生产进程不是 watch 模式。Agent 不得自行升级或重启生产；升级方式以 `AGENTS.local.md` 为准。

## 1.1 运维前置（ripgrep >= 14）

平台将 `ripgrep`（`rg`）列为全平台部署前置依赖（最低版本要求 `>= 14`），用于提供高性能文件通配检索（`glob`）与内容搜索（`grep`），并提供完整的 `.gitignore` / `.ignore` 语义（见 D244）。

- **安装命令**：
  - Ubuntu / Debian: `sudo apt-get install ripgrep`（Debian 12+ / Ubuntu 22.04+ 发行版自带 ripgrep >= 14.x）。
  - macOS: `brew install ripgrep`。
- **门禁校验**：
  - 提交前 `npm run check` 自动执行 `npm run check:rg`，缺失或低于 14 时非零退出并提示安装命令。
- **缺失时的表现**：
  - 若生产或测试环境未安装 `rg` 或低于 14，`check:rg` 与单测会直接可操作报错拦截；
  - 若在未安装 `rg` 的远端执行环境调用 `glob` / `grep`，系统将退化为纯 JS 文件遍历降级模式（仅跳过默认忽略目录与敏感文件，**不解析 `.gitignore`**，返回结果集更大，性能受限）。

## 2. 标准命令

首次准备（`<dev-workspace>` 换成 `AGENTS.local.md` 里的开发工作区）：

```bash
git clone https://github.com/xggaxlc/pi-bot.git <dev-workspace>
cd <dev-workspace> && npm ci
cd web && npm ci            # web 是独立 package，有独立 node_modules
```

日常开发（两个终端）：

```bash
# 终端 1：后端（隔离端口 + 隔离数据；端口与数据目录见 AGENTS.local.md）
cd <dev-workspace>
PI_BOT_PORT=<dev-port> PI_BOT_DATA=<dev-data-dir> npm run dev

# 终端 2：前端（dev proxy 必须指到自己的后端）
cd <dev-workspace>/web
VITE_API_TARGET=http://localhost:<dev-port> npm run dev:web
```

不设 `VITE_API_TARGET` 时，`web/vite.config.ts` 会代理到 `http://localhost:3210`（软件默认端口，常常就是生产）。必须显式设成自己的开发端口。

写接口有 Origin 闸门（D132）：dev 代理会把同源请求的 `Origin` 改写成 `VITE_API_TARGET`，本地开发不用额外配置。如果前面还有一层会改写 `Host` 的反向代理（TLS 终结、端口转发），浏览器里的写操作会被 403，此时启动后端时加 `PI_BOT_ALLOWED_ORIGINS=<浏览器地址栏里的 origin>`（逗号分隔多个，例如 `https://bot-host.example.ts.net`）。

门禁（提交前必过，一条命令跑全）：

```bash
npm run check                                      # 本地全量门禁，配方以 package.json 为准（见下）
```

拆开跑：

```bash
npm run check:deploy-facts                         # 部署事实防泄漏扫描
npm run check:rg                                   # 校验部署前置 ripgrep（>= 14）是否存在且可用
npm run check:decisions-index                      # 决策索引与生成结果对拍（不要手改 INDEX.md）
npm run check:docs-links                           # 仓库文档相对链接
npm run check:source-guards                        # 库内禁 console.*（阻断）、SecretInput / type=password 白名单（阻断）；测试禁写死 web/src 运行时路径（当前 report-only）
npm run check:import-layers                        # import 分层：部分规则已阻断，其余 report + 允许清单（见下）
npm run typecheck                                  # tsc --noEmit（只覆盖 src/，不含 test/ 与 web/）
npm run check:test-types                           # test/ 的独立 tsc（tsconfig.test.json）；历史错误走允许清单，只阻断新增
npm run check:web                                  # 前端 tsc --noEmit + vite build 到唯一临时目录 + 预压缩校验（约 5 秒）
npm run lint                                       # oxlint 全仓扫描（约 0.2 秒）；warning 只报，error 才非零退出
npm test                                           # PI_BOT_TEST=1 tsx --test test/*.test.ts
```

**单 PR 门禁 = `npm run check`**（D224、D244），现行配方以 `package.json` 为准：`check:deploy-facts` + `check:rg` + `check:decisions-index` + `check:docs-links` + `check:source-guards` + `check:import-layers` + 根 `typecheck` + `check:test-types` + `check:web` + `lint` + `npm test`。不要在文档里另写一份过时清单，也不要把根 `typecheck` 写成已经覆盖 `test/`。

`check:import-layers` 已是可执行分层门禁（不再永远 exit 0）。已阻断：`routes` 不得 import `server.ts`；`contracts` 不得引 runtime / routes / plugins / cli / server（不扩展成不得引 domain / util / db）；`domain` 不得值导入 routes / runtime；`memory` 不得导入 `plugins`。仍是 report + 允许清单（新增边失败，清零留给后续搬家批）：`runtime` 值导入 `plugins`（20）、`db` → `runtime`（9）、`domain` 值导入 `plugins`（1）。

- `npm run test:empty-home` 与 `npm run prompt:snapshot`（**不带** `--update`）**不再「每单必跑」**，改成**合并到 `master` 前由 PM 跑一次**（有夜间门禁的机器上顺带每天跑）。理由是两条都慢（empty-home 会整套重跑一遍测试），而它们防的是「测试偷偷依赖了本机状态」和「提示词快照漂了」——这两类问题在合并点拦一次就够，没必要每个 PR 都付一遍时间。合并人发现红了照常打回，只是不再由单个 PR 的门禁兜。
- 提示词改动仍然要 `npm run prompt:snapshot -- --update` 并提交快照 diff（见下），这条没变。

**改 `web/` 必须跑 `npm run check:web`**：根目录 `npm run typecheck` 不覆盖 `web/`，前端类型检查只能靠这条。`check:web` 的实现是 `web/scripts/check-web.mjs`：每次用 `mkdtemp` 拿一个**唯一**临时目录（`/tmp/pi-bot-web-check-XXXXXX`），成功即删、失败保留并打印路径（`--keep` 强制保留）。构建产物只落 `/tmp`，**不碰仓库的 `public/`**，同机多个 worktree / Bot 同时跑也互不干扰（以前是固定的 `/tmp/pi-bot-web-check`，后启动的会把前一个的产物删掉，QA 验收时被别的 gate 清空过）。

**改了提示词或工具描述，必须跑 `npm run prompt:snapshot -- --update` 并把快照 diff 提进 PR**：这条用假 provider（不调真模型、不花钱）跑 5 个场景，把实际发给模型的 system（按段）与 tools 写进 `test/__snapshots__/prompts/*.txt`。reviewer 靠这份 diff 看「到底改了哪句话、长了多少字符」；长度超 `prompts/budget.json` 的上限脚本直接失败（口径见 `docs/archive/refactor/08-prompts.md` §4）。提示词没改时 `npm test` 里的 `test/prompt-snapshot.test.ts` 会替你确认快照没漂。

单文件跑测试：`PI_BOT_TEST=1 npx tsx --test test/<name>.test.ts`

**前端组件测试**（要断言真实渲染，不是源码字符串）走 `test/helpers/web.ts`：

- `renderUi(element)`：`react-dom/server` 的 `renderToStaticMarkup` 渲染组件树（已包 `TooltipProvider`）——**零新依赖**，不需要 jsdom / 浏览器 / 起服务 / 联网，单文件 3 秒内跑完。只做静态渲染：不跑 effect、不处理点击，所以折叠态内容（点开才渲染的）断言不到。
- `h(type, props, ...children)`：`React.createElement`。测试文件是 `.ts`（`npm test` 的 glob 是 `test/*.test.ts`，根 node_modules 没有 `react/jsx-runtime`），不要为写 JSX 去改包或加依赖。
- `importWeb('lib/xxx')` / `readWebSource('components/X.tsx')`：**统一解析 `web/src/**` 路径**，从仓库根算、扩展名可省。新测试**不要**再硬编码 `../web/src/...` 或 `fs.readFileSync(path.join(process.cwd(), 'web/src', …))`：W-f 重排目录时只改 `test/helpers/web.ts` 一处（还剩 17 个测试文件要迁，清单见 W-c0 的 PR）。

样例：`test/web-render.test.ts`（工具卡 / `app.task-card` / 报告块 / `report_to_user` 的 `app.note` / MessageRenderer）。

### 2.1 本地 git 钩子（`check` 的更快子集，不等于全量 check）

仓库带 `.githooks/pre-commit` 与 `.githooks/pre-push`。钩子可以比全量 `npm run check` 更快，但必须写明实际命令，不得写成「等于 check」却漏步。

- **pre-commit**：根 `typecheck` + `lint` + 全量 `npm test`（约 4.5 分钟）。不含 `check:deploy-facts`、`check:rg`、`check:decisions-index`、`check:docs-links`、`check:source-guards`、`check:import-layers`、`check:test-types`、`check:web`。不要把 pre-commit 扩成全量 `check`。
- **pre-push**：`check:deploy-facts` + `check:rg` + `check:import-layers` + `check:web`（失败即阻断），最后跑一次 `npm run lint`（**只报告、不阻断**；全量 `check` 里的 lint 是阻断的）。同样不等于全量 check。`check:import-layers` 约 1 秒，所以进了 pre-push，没有进更长的 pre-commit。

**每个 clone / worktree 各配一次**：

```bash
cd <worktree-root>/<slug> && git config core.hooksPath .githooks
```

**这一条配置同时启用两个钩子**：上面列出的 `pre-commit` 与 `pre-push` 子集。

- `core.hooksPath` 写在共享的 `.git/config` 里，对同一个仓库的所有 worktree 生效；配之前确认这个工作区已经 `npm ci && (cd web && npm ci)`，否则钩子会以「web/ 依赖没装」阻断 push。
- 缺 `npm` / 缺 `web/node_modules` 时钩子只打印安装提示并退出 1，不会崩。
- 确认无碍时可临时跳过：`git push --no-verify`。纯文档改动、工作区没装 web 依赖时可以用；回执里要写明原因。
- `npm run lint`（oxlint）在 **pre-push 里故意不阻断**（全量 `npm run check` 里 lint 仍是阻断步骤，但当前也不加 `--deny-warnings`）。不要在本波把钩子或 check 改成 deny-warnings。
- 门禁以本地 `npm run check` 为准。`.github/workflows/ci.yml` 里仍定义了与本地同类的步骤（含 `Web typecheck and build (check:web)`），yaml 对 `master` 的 PR / push 触发器也还在；但该工作流远程开关目前是 `disabled_manually`，这些触发器现在不会实际跑，重新打开不必先改 yaml。最近一次运行：2026-11-11T15:24:51Z（Asia/Shanghai **2026-11-11 23:24:51**），`conclusion=failure`，`event=pull_request`，`head_branch=feat/wf-store`。本波不改 CI yaml、不擅自重新启用。

### 2.2 空 HOME 跑一遍（防「靠机器状态绿」）——**合并前跑，不是每单跑**

当初引入这条，是因为 GitHub Actions 的 `ubuntu-latest` runner 上 `HOME` 是个干净目录，开发机上却不是：任何**读 `$HOME` 下文件**的测试都会「本地绿、远程红」。模型目录就是这么中枪的——`resolveModelsJsonPath()` 缺省读 `~/.pi/agent/models.json`，D152（G-14）之后「一个厂商都没配」是**产品正确行为**（目录为空、发送前抛 `NoModelConfiguredError`），于是当时远程 CI 上 4 条用例红、开发机上全绿。该工作流远程目前为 `disabled_manually`（见 §2.1），但这个检查本身仍然有用：合并到 `master` 前由维护者跑一次，不依赖远程 CI 是否启用。

**什么时候跑**（D224 从「每单必跑」降级）：合并到 `master` 前由 PM 跑一次，另在有夜间门禁的机器上每天跑；单个 PR 不再强制。改过 `test/` 或 `src/runtime/models.ts` / `src/domain/providers.ts` 的 PR，作者建议自己先跑一遍，省得在合并点才发现：

```bash
npm run test:empty-home                                                         # 全量，等价于 CI 的 HOME（每次 mkdtemp）
HOME=/tmp/emptyhome-test PI_BOT_TEST=1 npx tsx --test test/<name>.test.ts        # 单文件
```

- **不要**把这个 `HOME` 写进 `npm test` 的默认值：那会掩盖「测试依赖了机器状态」这条信息。依赖得由**测试自己声明**，而不是门禁统一喂一个空 HOME。
- 依赖模型目录的测试写法：在 `await import('../src/server.js')` **之前**加一行 `import './helpers/hermetic-models.js'`——它把 `PI_MODELS_PATH` 钉到 `test/fixtures/models.json` 的**进程私有副本**（纯本地假厂商，不可达 baseUrl；副本是为了让 pi-coding-agent 的 `models-store.json` 落在临时目录而不是仓库里）；已经自己设置 `PI_MODELS_PATH` 的用例（`no-model-guidance` / `providers-api` / `trash` 等）不受影响，因为夹具只填**默认值**。
- `test/models-hermetic.test.ts` 守着这条：它自己把 `HOME` 换成空目录再断言目录解析到夹具，并静态检查「凡是启动 app 又看模型目录的测试文件都必须显式给出目录」。新写的用例忘了带目录，普通 `npm test` 在开发机上就会红，不必等远程 CI。

### 2.3 工具链（D224）

三件跟「快」有关的工具，都是 2026-11 D223 调研后落地的（调研结论：**并发才是第一大时间口子，工具链不是**——先加了 `--test-concurrency=8`，一轮 464s → 322s；工具链把剩下的固定开销削到零头）：

| 工具 | 现状 | 注意 |
| --- | --- | --- |
| TypeScript **7.0.2**（Go 原生版） | 根与 `web/` 都**钉死具体版本**（不写 `^`） | 根 `typecheck` 7.8s → 1.2s，`web/` 9.4s → 1.2s。`web/src/types/react-syntax-highlighter-types.d.ts` 是给 `react-syntax-highlighter/dist/esm/**` 深路径用的 shim：那些路径的类型只存在于 `@types` 的 ambient `declare module` 里，TS7 解析到真实 `.js` 后不再回落，会报 15 处 TS7016。**不许**用关 `noImplicitAny` 或 `declare module '…: any'` 来消灭它 |
| `rolldown-vite` **7.3.1**（`vite` 走 npm alias） | `vite build` 6.65s → 1.80s，`check:web` 18.6s → 5.5s | vendor 分组用 **`advancedChunks`**，不是 `manualChunks`：rolldown 的 `manualChunks` 兼容层会把 `vendor-markdown` / `vendor-highlight` 变成入口的**静态 import**（首屏 JS 216 KiB，预算直接红），按需加载的 markdown/高亮被拖回首屏。改 `web/vite.config.ts` 之后必须看 `.vite/manifest.json` 里入口的 `imports` 只有 `vendor-react` / `vendor-radix` / `vendor-misc` + `rolldown-runtime` |
| `oxlint` **1.93.0** | `npm run lint`，全仓 618 文件约 0.2 秒，pre-push 与 CI 都跑（**只报不拦**） | 见下 |

**oxlint 替代不了这些，它们继续留着**：

- `npm run check:deploy-facts`：真实主机名 / 部署路径 / 内网地址不许入库，是**仓库内容**的约定，跟 AST 无关。
- `node scripts/check-docs-links.mjs`：文档里的相对链接必须存在，oxlint 不看 markdown。
- 源码正则类测试（`test/web-*.test.ts` 里大量 `readWebSource` + 正则）：它们钉的是**接线**（谁 import 谁、边界包没包、文案措辞），oxlint 的规则集里没有这些约定。

**不允许**为了让 lint 数字好看而关整类规则。要保留一条 finding，就在那一行写 `// oxlint-disable-next-line <plugin>/<rule>` 并在上一行写清原因（现有 4 处：2 处 `no-this-alias`、1 处遍历中会删 key 的 `no-useless-spread`、3 处有意匹配控制字符的 `no-control-regex`）。

探活：`curl -s http://localhost:<dev-port>/health` → `{"status":"ok",...,"version":"x.y.z"}`

前端构建验证：**日常直接 `npm run check:web`**（产物落在一个唯一临时目录，成功即清理；要留着看就 `--keep`）。需要一份单独产物时再手写 outDir：

```bash
cd <dev-workspace>/web
npx vite build --outDir /tmp/pi-bot-web-verify
```

> `web/vite.config.ts` 里 `build.outDir` 是 `../public` 且 `emptyOutDir: true`。直接 `npm run build` / `npm run build:web` 会清空仓库的 `public/`。**`build:web` 只属于发布链路，不是验证手段。** 验证一律 `npm run check:web`。

> **构建产物必须带 `.gz` / `.br`**：`vite build` 之后跑 `web/scripts/precompress.mjs <outDir>`（`build:web` 与 `check:web` 都已接上），它给 `assets/*.js|css` 和 `index.html` 生成预压缩文件，并校验齐全——缺一个 `.gz` 就以非零码退出。原因是 `serveStatic({ precompressed: true })` 找不到预压缩文件时会**静默回退到未压缩**、不报错（线上只会悄悄变慢）。脚本只认参数里的 outDir（`check:web` 传它自己 `mkdtemp` 出来的目录，`build` 传 `../public`），不要硬编码路径；只想校验不生成时加 `--verify`。

> **体积预算（原 W-b，已被取代）**：阻塞构建的 `web/scripts/budget.mjs` 与 `web/budget.json` 门禁已移除；`build:web` 与 `check:web` 在 `vite build` 后仅保留 `precompress.mjs` 预压缩校验。

开发数据目录可随时重置（里面只有 dev 的 Bot / 记忆 / SQLite）。目录以 `AGENTS.local.md` 为准，**不要**对生产数据目录执行：

```bash
rm -rf <dev-data-dir>
```

### 2.2 前端轮询与事件的约定

**轮询必须带可见性守卫 + 展开条件。** `document.visibilityState !== 'visible'` 时不排期（切回前台立刻补一次）；折叠的抽屉 / 分区不拉数据；展开且可见时才用保守间隔（有东西在动 15 秒、全空闲 60 秒，见 `web/src/lib/pollSchedule.ts`）。判断分支写进纯函数并配单测，组件只负责接定时器——**不要**在组件里直接 `setInterval`。

**有事件就别全量重拉。** SSE 的 `task` / `approval` 事件带完整行，按 id 合并进本地状态（`web/src/lib/boardUpsert.ts`）；`/api/tasks`、`/api/approvals` 的全量拉只留给首屏、断线重连后的对齐和清空之后。

## 3. 分支与 PR 规范

1. **master 只接受 PR**（禁直推、禁强推、要求线性历史，门禁全本地串行跑通）。
2. 分支命名：`feat/<name>`、`fix/<name>`、`chore/<name>`、`docs/<name>`。
3. 提交信息用 Conventional Commits：`feat(web): ...`、`fix(unread): ...`、`chore(ci): ...`、`docs: ...`，中英文均可，跟随现有风格。
4. 流程：

```bash
git checkout -b feat/<name> origin/master
# ...改代码...
npm run check          # 以 package.json 的 check 脚本为准；必须全绿
git push -u origin feat/<name>
gh pr create --base master --title "..." --body "..."
# 门禁以本地 npm run check 为准。GitHub Actions 工作流 CI 远程为 disabled_manually（yaml 触发器仍在）
gh pr merge <num> --squash --delete-branch
```

5. 门禁以本地 `npm run check` 为准（配方见 `package.json`，不要在文档里另写一份过时清单）。GitHub Actions 工作流 `CI` 远程开关目前是 `disabled_manually`；yaml 对 `master` 的 PR / push 触发器仍在，重新打开不必先改 yaml。不要写成「每个 PR 都跑 CI」，也不要把「当前停用」说成 yaml 已被删或改掉。本波不改 CI yaml、不擅自重新启用。
6. 谁写的代码谁不自己合并：由 PM / 代码负责人合并，Tester 的验收结论贴在 PR 上。
7. 不要在 PR 里顺手改无关代码。
8. **依赖安装一律用 `npm ci`，不要用 `npm install`**：npm 11 的 `npm install` 会把 `package-lock.json` 顶层的 `"version"` 从 `1.0.0` 刷成 `package.json` 的版本号（两个 lock 都是），工作区因此变脏；`npm ci` 实测不会改动 lock。只有新增/升级依赖时才用 `npm install <pkg>`，并把它改动的 lock 一起提交。bump 版本时顺手把两个 lock 的 `"version"` 字段对齐（`package.json` 的版本），一次做对，避免之后每次安装都产生噪音。

## 3.2 并行开发：一个任务一个 worktree

**默认每个任务开一个独立 worktree**，不要共用 `AGENTS.local.md` 里的常驻开发工作区。共用工作区会互相踩分支、`npm ci` 会打断别人正在跑的测试、切分支会把别人的改动一起带走。

```bash
cd <dev-workspace> && git fetch --all --prune
git worktree add <worktree-root>/<slug> -b feat/<slug> origin/master
cd <worktree-root>/<slug> && npm ci && (cd web && npm ci)
```

同一台机上资源必须唯一。下面的占位符全部对照 `AGENTS.local.md` 填写，开工前先确认没有撞车：

| 用途 | 代码路径 | 数据目录 | 端口 |
| --- | --- | --- | --- |
| 生产 | `<prod-code-dir>` | `<prod-data-dir>` | `<prod-port>` |
| 常驻 dev 实例 | `<dev-workspace>` | `<dev-data-dir>` | `<dev-port>` |
| QA 验收 | `<qa-workspace>` | `<qa-data-dir>` | `<qa-port>` |
| 并行开发任务 | `<worktree-root>/<slug>` | `<worktree-data>/<slug>` | `<task-port-start>` 起递增，先 `ss -ltn` 确认空闲 |

约定：

- 一个 worktree 只服务一个分支/一个任务；分支合并后 `git worktree remove <worktree-root>/<slug>`（先确认里面没有未提交改动）。
- 开工回执里写清**分支名 / worktree 路径 / 数据目录 / 端口**，避免两条线撞车。
- 同时在跑的任务超过 4 条先跟 PM 报一声（机器规格见 `AGENTS.local.md`；全量测试会占满一核数分钟）。
- 收工必须 kill 掉自己起的实例、释放端口；数据目录可以留，但不要在里面存唯一副本。

## 3.5 PR 验收套路（Tester 与 PM 都按这个来）

验收**不看 master、不在 dev 工作区切分支**，用独立 worktree + 独立数据 + 独立端口（路径与端口见 `AGENTS.local.md`）：

```bash
# 1. 从最新 master 建验收 worktree（只读用途，不要在里面开发）
cd <dev-workspace>
git fetch --all --prune
git worktree add <qa-workspace> origin/<pr-branch>

# 2. 装依赖（npm ci，不写 lock）
cd <qa-workspace> && npm ci && (cd web && npm ci)

# 3. 起隔离实例：独立数据 + QA 端口（避开 dev 和生产）
PI_BOT_PORT=<qa-port> PI_BOT_DATA=<qa-data-dir> npm run dev

# 4. 跑门禁（三条都跑）
npm run typecheck && npm run check:web && npm test

# 5. 探活与收尾
curl -s http://localhost:<qa-port>/health   # 期望 {"status":"ok",...}
# 验收完 kill 进程、释放端口；worktree 可保留，但不要在里面积累改动
```

要点：
- 数据目录必须是独立的 QA 数据目录。需要造脏数据/老形态数据时复制副本再改，**不动**常驻 dev 数据目录原件，更不动生产数据。
- 兼容性验收用 `md5sum` 记录 yaml 前后指纹，确认「只读不写回」：除用户实际操作过的 bot/分组外，文件不得变化。
- 验收结论（PASS/FAIL + 命令与输出证据）贴在 PR 上，不写在别处。

## 4. Release 规范

- 日常改动记在 commit 里，不频繁打 tag。
- 一个完整模块或里程碑完成时才发版，由 **PM 决定**版本号与发版时点：
  1. 合并 PR 到 master 后，bump `package.json`（必要时同步 `web/package.json`）版本号，提交 `chore: bump version to x.y.z`；
  2. `git tag vX.Y.Z && git push origin vX.Y.Z`；
  3. `gh release create vX.Y.Z --notes "..."` 写发版说明。
- 版本号以 `package.json` 为准，`/health` 返回的 `version` 就是它。
- 打 tag 与 GitHub Release 不等于生产已升级。生产升级由运维者按 `AGENTS.local.md` 执行，Agent 不做。

## 5. 生产发布

生产发布**只走** `pi-bot update`（在生产运行实例上、由 `AGENTS.local.md` 写明的负责人执行），它按顺序做：

1. `git fetch --tags` + `git merge --ff-only <最新稳定 tag>`（D262：默认目标是最新的 `vMAJOR.MINOR.PATCH` 发版 tag，不是分支尖）。显式 `--remote` / `--branch` 或 `--target master` 才跟踪分支（高级路径，未发布提交可能仍是同一版本号）。检查更新与执行升级使用同一目标；仅当目标 tag / 分支是 HEAD 的严格后代时才提示可更新。HEAD 已超前最新发版时稳定通道没有更新，也绝不回退。不能快进、工作树不干净或找不到稳定 tag 则拒绝，不自动切分支、不丢弃本地定制，不做非线性合并。定制部署须由维护者先核对并配置已审核的跟踪分支，不能靠生产 merge/rebase/reset 消除告警。
2. `npm run typecheck`（不过就停下，不动进程）
3. `npm run build:web`（生成 `public/` 前端产物。这是发布步骤，**不是**开发者的验证手段；验证用 `npm run check:web`）
4. 按 `AGENTS.local.md` 的服务名重启守护进程
5. 轮询该实例的 `/health` 最多 30 秒做探活

失败即中止，不会留下半更新状态。**`pi-bot update` 现在会自动回滚**（D138 / P-h）：在途检查不过就不动手；探活失败时自动退回升级前的 commit、恢复 `VACUUM INTO` 备份、重启并再探一次活，回滚没成功时给出可照做的手动步骤。手动步骤（自动回滚也失败时）：`git log --oneline -5` 定位、回到上一个已知良好的 tag、再跑一次 `pi-bot update`（或按 `AGENTS.local.md` 重启服务）并复核 `/health`。

**回滚/降级有额外前置**：手工退回旧版本时，`runtime.db` 里 `status <> 'terminal'` 必须为空（含 `waiting`/`sleeping`），否则旧版本会把在途分身判失败并丢掉结果（G-29/G-30）。**怎么查**（与升级 preflight 共用同一个判据，不另写一套）：

```bash
npm run upgrade:rollback-check                 # 数据目录默认 PI_BOT_DATA，再默认 ~/.pi-bot
npm run upgrade:rollback-check -- --data DIR   # 多实例 / 演练副本显式给
```

退出码 `0` 可以回滚；`1` 有在途工作（逐条列 id + 工单/分身/定时运行 + status + Bot + 标题，并给「取消还是等结束」）；`2` **无法确认**（`runtime.db` 缺失或读不出来）。第 2 种在升级方向会放行（D138：还有 `VACUUM INTO` 备份兜底），回滚没有保险，所以这里拒绝——`runtime.db` 读不到时不要回滚。顺序是**先停服务 → 再跑本命令 → 再回退代码 → 起旧版本**：停着不会有新工作进来，先查后停会把结论漏掉。别处用同一道判据的地方：`pi-bot update` / 网页升级（`runUpgrade()`）以及本命令；`pi-bot doctor` 还没接（要接就调同一个函数，别再列状态）。

**Agent 不得执行本节的任何动作**，包括在开发机上代跑。`scripts/release.sh` 是 macOS/launchd 时代遗留，未在 `AGENTS.local.md` 写明适用时不要跑。
