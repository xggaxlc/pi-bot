# 开发流程（pi-bot）

本文只写「一条需求从写代码到上生产」的落地动作。团队协作原则见 `AGENTS.md` §8，决策记录见 `docs/DECISIONS.md`。

## 1. 开发环境位置

正式开发环境在 **开发机**（Ubuntu 24.04 aarch64，4 核 / 23G，Node 24.x）上，与生产机完全隔离：

| 用途 | 路径 |
| --- | --- |
| 代码 | `/home/ubuntu/pi-bot-dev` |
| 运行数据 | `/home/ubuntu/pi-bot-dev-data`（空目录初始化，**绝不从生产复制**） |
| 后端端口 | `3211` |
| 前端 dev 端口 | `5173` |

生产实例在另一台机器上（端口 `3210`，数据 `~/.pi-bot`，systemd `pi-bot.service`）。
**开发机上永远不要**：启动/重启生产服务、读写生产数据目录、跑生产发布。

## 2. 标准命令

首次准备：

```bash
git clone https://github.com/xggaxlc/pi-bot.git /home/ubuntu/pi-bot-dev
cd /home/ubuntu/pi-bot-dev && npm ci
cd web && npm ci            # web 是独立 package，有独立 node_modules
```

日常开发（两个终端）：

```bash
# 终端 1：后端（隔离端口 + 隔离数据）
cd /home/ubuntu/pi-bot-dev
PI_BOT_PORT=3211 PI_BOT_DATA=/home/ubuntu/pi-bot-dev-data npm run dev

# 终端 2：前端（dev proxy 指到 3211，不设则落到生产 3210）
cd /home/ubuntu/pi-bot-dev/web
VITE_API_TARGET=http://localhost:3211 npm run dev:web
```

写接口有 Origin 闸门（D132）：dev 代理会把同源请求的 `Origin` 改写成 `VITE_API_TARGET`，本地开发不用额外配置。如果前面还有一层会改写 `Host` 的反向代理（TLS 终结、端口转发），浏览器里的写操作会被 403，此时启动后端时加 `PI_BOT_ALLOWED_ORIGINS=<浏览器地址栏里的 origin>`（逗号分隔多个，例如 `https://bot-host.example.ts.net`）。

门禁（提交前必过，一条命令跑全）：

```bash
npm run check                                      # = typecheck + check:web + test
```

拆开跑：

```bash
npm run typecheck                                  # tsc --noEmit（只覆盖 src/，不含 web/）
npm run check:web                                  # 前端 tsc --noEmit + vite build 到 /tmp/pi-bot-web-check（约 20 秒）
npm test                                           # PI_BOT_TEST=1 tsx --test test/*.test.ts
```

**改 `web/` 必须跑 `npm run check:web`**：根目录 `npm run typecheck` 不覆盖 `web/`，前端类型检查只能靠这条。`check:web` 每次先清空 `/tmp/pi-bot-web-check`，构建产物只落 `/tmp`，**不碰仓库的 `public/`**。

单文件跑测试：`PI_BOT_TEST=1 npx tsx --test test/<name>.test.ts`

### 2.1 pre-push 钩子（本地门禁）

仓库带一个 `.githooks/pre-push`：push 前跑 `npm run check:web`，失败即阻断 push（约 20 秒）。**每个 clone / worktree 各配一次**：

```bash
cd /home/ubuntu/pi-bot-wt/<slug> && git config core.hooksPath .githooks
```

- `core.hooksPath` 写在共享的 `.git/config` 里，对同一个仓库的所有 worktree 生效；配之前确认这个工作区已经 `npm ci && (cd web && npm ci)`，否则钩子会以「web/ 依赖没装」阻断 push。
- 缺 `npm` / 缺 `web/node_modules` 时钩子只打印安装提示并退出 1，不会崩。
- 确认无碍时可临时跳过：`git push --no-verify`。
- CI 跑同一个脚本（`.github/workflows/ci.yml` 的 `Web typecheck and build (check:web)` 步骤），本地与 CI 口径一致；但 Actions 免费额度不稳（出现过 jobs = 0 的假失败），**门禁以本地为准**。

探活：`curl -s http://localhost:3211/health` → `{"status":"ok",...,"version":"x.y.z"}`

前端构建验证（**必须换 outDir**）：日常直接 `npm run check:web`（产物落 `/tmp/pi-bot-web-check`）。需要一份单独产物时：

```bash
cd /home/ubuntu/pi-bot-dev/web
npx vite build --outDir /tmp/pi-bot-web-verify
```

> `web/vite.config.ts` 里 `build.outDir` 是 `../public` 且 `emptyOutDir: true`，直接 `npm run build` 会清空仓库的 `public/`（生产前端产物目录）。在开发机上验证构建一律用 `/tmp` 作为输出目录。

开发数据目录可随时重置（里面只有 dev 的 Bot / 记忆 / SQLite）：

```bash
rm -rf /home/ubuntu/pi-bot-dev-data
```

## 3. 分支与 PR 规范

1. **master 只接受 PR**（已开启分支保护：禁直推、禁强推、禁删除、要求线性历史、要求 CI 通过）。
2. 分支命名：`feat/<name>`、`fix/<name>`、`chore/<name>`、`docs/<name>`。
3. 提交信息用 Conventional Commits：`feat(web): ...`、`fix(unread): ...`、`chore(ci): ...`、`docs: ...`，中英文均可，跟随现有风格。
4. 流程：

```bash
git checkout -b feat/<name> origin/master
# ...改代码...
npm run check          # typecheck + check:web + test
git push -u origin feat/<name>
gh pr create --base master --title "..." --body "..."
gh pr checks <num> --watch     # 等 CI 绿，红的不合并
gh pr merge <num> --squash --delete-branch
```

5. CI（`.github/workflows/ci.yml`）在 PR 与 master push 上跑：`npm ci`（根 + web）→ `npm run typecheck` → `npm run check:web` → `npm test`，runner 是 `ubuntu-latest`(x86_64)，同分支新提交会取消旧运行，单次超时 15 分钟。
6. 谁写的代码谁不自己合并：由 PM / 代码负责人合并，Tester 的验收结论贴在 PR 上。
7. 不要在 PR 里顺手改无关代码。
8. **依赖安装一律用 `npm ci`，不要用 `npm install`**：npm 11 的 `npm install` 会把 `package-lock.json` 顶层的 `"version"` 从 `1.0.0` 刷成 `package.json` 的版本号（两个 lock 都是），工作区因此变脏；`npm ci` 实测不会改动 lock。只有新增/升级依赖时才用 `npm install <pkg>`，并把它改动的 lock 一起提交。bump 版本时顺手把两个 lock 的 `"version"` 字段对齐（`package.json` 的版本），一次做对，避免之后每次安装都产生噪音。

## 3.2 并行开发：一个任务一个 worktree

**默认每个任务开一个独立 worktree**，不要共用 `/home/ubuntu/pi-bot-dev`。共用工作区会互相踩分支、`npm ci` 会打断别人正在跑的测试、切分支会把别人的改动一起带走。

```bash
cd /home/ubuntu/pi-bot-dev && git fetch --all --prune
git worktree add /home/ubuntu/pi-bot-wt/<slug> -b feat/<slug> origin/master
cd /home/ubuntu/pi-bot-wt/<slug> && npm ci && (cd web && npm ci)
```

同一台机上资源必须唯一，开工前先确认：

| 用途 | 代码路径 | 数据目录 | 端口 |
| --- | --- | --- | --- |
| 生产 | 生产机 `~/pi-bot` | `~/.pi-bot` | `3210` |
| 常驻 dev 实例 | `/home/ubuntu/pi-bot-dev` | `/home/ubuntu/pi-bot-dev-data` | `3211` |
| QA 验收 | `/home/ubuntu/pi-bot-verify` | `/home/ubuntu/pi-bot-verify-data` | `3212` |
| 并行开发任务 | `/home/ubuntu/pi-bot-wt/<slug>` | `/home/ubuntu/pi-bot-wt-data/<slug>` | `3213` 起递增，先 `ss -ltn` 确认空闲 |

约定：

- 一个 worktree 只服务一个分支/一个任务；分支合并后 `git worktree remove /home/ubuntu/pi-bot-wt/<slug>`（先确认里面没有未提交改动）。
- 开工回执里写清**分支名 / worktree 路径 / 数据目录 / 端口**，避免两条线撞车。
- 同时在跑的任务超过 4 条先跟 PM 报一声（开发机是 4 核 / 23G，全量测试单条就占满一核 2 分钟）。
- 收工必须 kill 掉自己起的实例、释放端口；数据目录可以留，但不要在里面存唯一副本。

## 3.5 PR 验收套路（Tester 与 PM 都按这个来）

验收**不看 master、不在 dev 工作区切分支**，用独立 worktree + 独立数据 + 独立端口：

```bash
# 1. 从最新 master 建验收 worktree（只读用途，不要在里面开发）
cd /home/ubuntu/pi-bot-dev
git fetch --all --prune
git worktree add /home/ubuntu/pi-bot-verify origin/<pr-branch>

# 2. 装依赖（npm ci，不写 lock）
cd /home/ubuntu/pi-bot-verify && npm ci && (cd web && npm ci)

# 3. 起隔离实例：独立数据 + 3212 端口（避开 dev 的 3211 和生产 3210）
PI_BOT_PORT=3212 PI_BOT_DATA=/home/ubuntu/pi-bot-verify-data npm run dev

# 4. 跑门禁（三条都跑）
npm run typecheck && npm run check:web && npm test

# 5. 探活与收尾
curl -s http://localhost:3212/health   # 期望 {"status":"ok",...}
# 验收完 kill 进程、释放端口；worktree 可保留，但不要在里面积累改动
```

要点：
- 数据目录必须是独立的 `pi-bot-verify-data`，需要造脏数据/老形态数据时复制副本再改，**不动** `pi-bot-dev-data` 原件。
- 兼容性验收用 `md5sum` 记录 yaml 前后指纹，确认「只读不写回」：除用户实际操作过的 bot/分组外，文件不得变化。
- 验收结论（PASS/FAIL + 命令与输出证据）贴在 PR 上，不写在别处。

## 4. Release 规范

- 日常改动记在 commit 里，不频繁打 tag。
- 一个完整模块或里程碑完成时才发版，由 **PM 决定**版本号与发版时点：
  1. 合并 PR 到 master 后，bump `package.json`（必要时同步 `web/package.json`）版本号，提交 `chore: bump version to x.y.z`；
  2. `git tag vX.Y.Z && git push origin vX.Y.Z`；
  3. `gh release create vX.Y.Z --notes "..."` 写发版说明。
- 版本号以 `package.json` 为准，`/health` 返回的 `version` 就是它。

## 5. 生产发布

生产发布**只走** `pi-bot update`（在生产的运行实例上执行），它按顺序做：

1. `git fetch` + `git merge --ff-only`（拉 master，不做非线性合并）
2. `npm run typecheck`（不过就停下，不动进程）
3. `npm run build:web`（生成 `public/` 前端产物）
4. 重启守护进程
5. 轮询 `:3210/health` 最多 30 秒做探活

失败即中止，不会留下半更新状态。**注意：`pi-bot update` 不做自动回滚**——探活失败时进程保持在新代码上（或已由 systemd 拉起），需要人工判断：`git log --oneline -5` 定位、`git reset --hard <上一个 tag>` 回到已知良好提交、再跑一次 `pi-bot update`（或直接重启服务）并复核 `/health`。开发机上**不要**执行任何一条生产发布动作。
