# 开发流程（pi-bot）

本文只写「一条需求从写代码到上生产」的落地动作。团队协作原则见 `AGENTS.md` §8，决策记录见 `docs/DECISIONS.md`。

## 1. 开发环境位置

正式开发环境在 **jp-arm**（Ubuntu 24.04 aarch64，4 核 / 23G，Node 24.x）上，与生产机完全隔离：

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

门禁（提交前必过）：

```bash
npm run typecheck                                  # tsc --noEmit
cd web && npx tsc --noEmit                         # web 侧类型检查
npm test                                           # PI_BOT_TEST=1 tsx --test test/*.test.ts
```

单文件跑测试：`PI_BOT_TEST=1 npx tsx --test test/<name>.test.ts`

探活：`curl -s http://localhost:3211/health` → `{"status":"ok",...,"version":"x.y.z"}`

前端构建验证（**必须换 outDir**）：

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
npm run typecheck && npm test
git push -u origin feat/<name>
gh pr create --base master --title "..." --body "..."
gh pr checks <num> --watch     # 等 CI 绿，红的不合并
gh pr merge <num> --squash --delete-branch
```

5. CI（`.github/workflows/ci.yml`）在 PR 与 master push 上跑：`npm ci`（根 + web）→ `npm run typecheck` → `npm test`，runner 是 `ubuntu-latest`(x86_64)，同分支新提交会取消旧运行，单次超时 15 分钟。
6. 谁写的代码谁不自己合并：由 PM / 代码负责人合并，Tester 的验收结论贴在 PR 上。
7. 不要在 PR 里顺手改无关代码；不要提交 lockfile 的无关抖动（`version` 字段之类）。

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

失败即中止，不会留下半更新状态；探活失败就回滚到上一个 tag 再排查。开发机上**不要**执行任何一条生产发布动作。
