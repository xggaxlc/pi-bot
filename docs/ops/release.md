# 发版

一版发布 = **两条命令**：`release-prepare.sh` 把版本、CHANGELOG、全量门禁、commit 一次做完；
`release-publish.sh` 校验纯快进后推 master、打 annotated tag、抽 CHANGELOG 当 Release notes 并创建 Release。

以前的八步手工流程（见文末「紧急手动回退路径」）全部收进这两个脚本，任何一步错了就红着退出，不会往下带。

```
准备机（开发用 mac，跑门禁）             发布机（有 gh 凭证的那台，几十秒）
┌──────────────────────────────┐        ┌──────────────────────────────┐
│ bash scripts/release-prepare │  ───▶  │ bash scripts/release-publish │
│   --version X.Y.Z            │  branch│   --version X.Y.Z --source …  │
│   --notes /tmp/notes-X.md    │        │                              │
└──────────────────────────────┘        └──────────────────────────────┘
```

> 名字容易混：`scripts/release.sh` 是 macOS/launchd 时代**遗留**的「打到 live 实例并重启」脚本，
> 与发版（GitHub tag + Release）无关，不要跑。发版只用本文的 `release-prepare.sh` + `release-publish.sh`。

---

## 0. 发版节奏

**默认一天最多发一次**。攒一批改动一起发，不要为单个小改动单独起一版——每一版都要跑一次全量门禁（分钟级），
发版本身不产生用户价值，只是在把已合的改动送到生产。

### 什么可以等（攒到当天下一次发版）

- 纯样式 / 排版 / 文案调整
- 内部重构、测试补充、脚本与门禁改动
- 新增能力、可选设置项、性能优化
- 只影响开发流程或少量用户的边缘修复

### 什么不等（立即发）

- **升级本身不可用**：升级报错、卡死、回滚失败
- **数据安全**：丢数据、写坏数据、迁移不可逆的缺陷
- **核心功能不可用**：收发消息、Bot 运行、审批、记忆读写这类主路径坏了
- 已对外宣称发布但实际没生效的功能（说明已经误导用户了）

判断标准是「用户能不能正常用」。拿不准时按「等」处理，并在当天发版时一并带上。

### 为什么

- 全量门禁一次要几分钟，单发一版的时间成本基本固定，合并批量发摊薄了这部分。
- 频繁发版让「更新说明」变成噪音，用户不再看版本差异。
- 但**不要为了攒而压着真问题**：上面「什么不等」里的几类，晚一版就是让用户多忍一轮故障。

### 和 PR 的关系

**写 PR 时不要求改 \`CHANGELOG.md\`**（仓库里没有这条规则，\`AGENTS.md\`、\`docs/ops/dev-workflow.md\` 都不要求）。
CHANGELOG 只在发版时写：\`release-prepare.sh\` 用 \`--notes\` 文件把当版三段插进去。

> 历史坑：\`## 未发布\` 段（2026-11-28 引入）原本设想让各 PR 先写进去、发版时搬走，但脚本从来只插不清，
> 于是从 v0.40.28 起逐版重复累积。该段已于 v0.40.32 整段删除，\`release-prepare.sh\` 现在会拒绝任何残留。
> **不要再往 CHANGELOG 顶部加暂存段**：git 合并时「一侧删段、另一侧改段」会静默丢弃后者（#618 的 4 条说明就这样丢过一次）。

---

## 0.1 前提

- **准备机**：mac（门禁最快的那台），node 24，根目录与 `web/` 都装好依赖（脚本自己会 `npm ci`）。
- **发布机**：装好 `gh` 并已登录（`gh auth status`），能 ssh 到准备机与 GitHub。
- **中转 bare 仓（relay）**：默认 `$PI_BOT_RELEASE_RELAY`，否则 `~/pi-bot-relay.git`。
  它里面要有一个指向准备机仓库的 remote，一次性配置：

  ```bash
  git -C ~/pi-bot-relay.git remote add mac <user>@<准备机>:<仓库绝对路径>
  git -C ~/pi-bot-relay.git remote -v      # origin → GitHub，mac → 准备机
  ```

  发布机只从 relay 取 release 分支、只往 relay 的 `origin`（或 `--remote`）推，relay 里的 release 分支用完即删。

---

## 1. 准备：`scripts/release-prepare.sh`（在准备机上，前台阻塞跑完）

```bash
bash scripts/release-prepare.sh --version 0.40.25 --notes /tmp/notes-0.40.25.md
```

做的事（顺序不能换）：

1. 校验当前仓库工作区干净（只用已提交内容发版）。
2. `git fetch origin master`，取基线 commit；`--version` 必须**严格大于**基线 `package.json` 的版本。
3. 校验 notes（三段齐全、没有 `## vX` 标题行、占位符只有 `{{COMMIT}}` / `{{GATE}}`）。
4. 建 detached worktree：`<repo>/.worktrees/release-v<version>`，基线是 `origin/master`。
5. 根目录与 `web/` 各 `npm ci`。
6. 把 `package.json` / `web/package.json` 的 `version` 改成目标版本。
7. 在 `CHANGELOG.md` 的第一条 `## v…` 之前插入 `## v<version> — <当天日期>` + notes 三段。
8. `flock /tmp/pi-gate.lock` 串行跑三条门禁（别和别的 worktree 抢）：
   `npm run check`、`npm run test:empty-home:all`、`npm run prompt:snapshot`。
   日志落 `/tmp/release-gate-<version>-{check,empty-home,prompt}.log`。
9. 从日志里**正则抽真实数字**（tests / pass / fail / skipped、`prompt:snapshot` 的场景数），
   回填 CHANGELOG 的「发版门禁」行；抽不到数字就报错，绝不退化成 0 或空。fail 不为 0 直接退出。
10. 回填后重新校验 CHANGELOG 无残留 `{{…}}` 占位符。
11. `git commit --no-verify -m "chore(release): v<version>"`（`--no-verify` 是因为第 8 步刚跑过全量）。
12. 在仓库里建分支 `release-v<version>` 指向该 commit，打印：

```
PREPARE_OK version=0.40.25 sha=<40 位 sha> branch=release-v0.40.25 gate=3347/3335/0/12
```

### 顺序硬约束：先 bump + 写 CHANGELOG，再跑门禁

`test/upgrade-guard.test.ts` 的 G-10a 会拿 `package.json` 的 `version` 去 CHANGELOG 找对应段落，
找不到直接红。所以门禁必须跑在「版本已 bump、CHANGELOG 段落已写」之后——脚本已经按这个顺序排好，
手工补跑时别把顺序弄反。

### 演练开关（**仅演练**）

```bash
bash scripts/release-prepare.sh --version 0.99.1 --notes /tmp/drill.md \
  --skip-gate --gate-numbers "3347/3335/0/12"
```

`--skip-gate` 跳过三条门禁也跳过 `npm ci`，门禁数字用 `--gate-numbers` 给的假值（格式
`tests/pass/fail/skipped[/scenes]`，`scenes` 默认 5）。真实发版绝不允许用这两个开关。

### `--dry-run`

只打印将执行的每一步、将插入 CHANGELOG 的整段内容、将跑的门禁命令与 commit message，
不建 worktree、不改文件、不跑门禁。发版前先看一眼很划算。

---

## 2. notes 文件格式与占位符

notes 只写三段正文，**不含** `## v<version> — 日期` 标题行（脚本加）：

```markdown
### 更新内容

- **用户能感知的变化**：一两句说清改了什么。
- 第二点…

### 升级须知

- 有在途工作不能升级；升级会杀掉在途任务，超过 10 分钟的命令会被杀，在途任务不会自动恢复。
- 无数据库结构变更、无配置迁移。
- 前端有改动，升级后请强制刷新页面（Ctrl/Cmd+Shift+R）再用。

### 技术细节

- #123：改了哪些文件、关键实现与取舍。
- 测试：新增/改了哪些用例，负对照怎么验的。
- 发版门禁（{{COMMIT}}）：{{GATE}}
```

占位符只有两个，都由 prepare 回填：

| 占位符 | 回填成什么 |
| --- | --- |
| `{{COMMIT}}` | 门禁所跑的**基线提交**短 sha（`origin/master` 的头，8 位） |
| `{{GATE}}` | 真实门禁数字整句，例如：`` `npm run check` 3347 tests / 3335 pass / 0 fail / 12 skipped；`test:empty-home:all` 同数；`prompt:snapshot` 5 个场景与快照一致。`` |

规则：

- 任何位置都**不许残留占位符**（`{{GATE}}`、`{{COMMIT}}` 之外的 `{{…}}` 也直接报错），
  prepare 回填后会再查一遍，publish 也会对 release commit 里的 CHANGELOG 再查一遍。
- 门禁数字**禁止手填**、禁止留 `TODO`／`…`／`0`。`test:empty-home:all` 数字与 `npm run check` 完全相同时写成「同数」。
- 写完 notes，prepare 拷进去；之后不要手改 CHANGELOG 再让人猜——重跑一遍 prepare 更省事。
- **说明里的界面名词要对着最终代码核，别把中间 commit 当交付**：这一批里同一个东西被改过几次时（改名的主题预设、
  重做两轮的配色、先加后删的按钮），notes 要写**合并到 `master` 后的最终形态**，不要写某个中间提交的样子。
  具体的坑 v0.40.34 踩过（issue #640）：`cool-slate` 这个预设先被重做成无彩石墨（#633）、又被改名「极简纯白」并重做
  配色（#636），发版说明却写成「新增『工作室白』主题」，并把 #633 那版中间色值当成交付描述——用户升级后在主题列表里
  根本找不到这个名字。写完 notes 至少核一遍：
  1. 提到的主题 / 预设名能在 `web/src/lib/theme.ts` 的 `THEME_PRESETS[].label` 里找到（改名就写成「旧名 → 新名」）；
  2. 提到的颜色能在 `web/src` 里 `grep` 到；
  3. 拿 `git log <上个 tag>..origin/master --oneline` 一条条对：每条提交要么在说明里有一句，要么能说清为什么不用写。
  `test/changelog-theme-labels.test.ts` 会自动咬住第 1、2 条（只看最新版本段），第 3 条只能人工对。
- **守卫只看最新版本段，而且只认三个词**：`test/changelog-theme-labels.test.ts` 不查历史段落，只看最新那一段里
  含 `主题` / `预设` / `配色` 的行。这种行里，**紧贴这三个词的引号内容**会被当成主题名，行内**任何** `#rrggbb`
  会被当成主题色值，两者都拿去和 `web/src` 对账。这三个词在中文里太常用，所以写界面改名和普通名词时能绕就绕：
  `- **「项目」改叫「工作区」**` 不会被抽（整行没有主题词）；但 `- 设置里的预设改叫「主题」`、`- 会话主题「周报模板」`
  这类写法里「主题 / 预设」正好紧贴着引号，就会被当成主题名报「不存在」。红了先核对再决定：名字确实是主题名，
  就改成最终代码里的 label（或写成「旧名 → 新名」）；只是普通名词，就换个措辞把这三个词让开。
  已知边界：**不带主题词的纯改名句（`改叫「X」`）不会被检查**，所以哪怕是「说明先宣称一个代码里还没有的主题名」，
  只有**主动**写成 `预设改名「X」` / `「X」主题` 这种带主题词的形式，才咬得住。

---

## 3. 发布：`scripts/release-publish.sh`（在发布机上，几十秒）

```bash
bash scripts/release-publish.sh --version 0.40.25 --source mac
# 演练/自定目标：
bash scripts/release-publish.sh --version 0.40.25 --source mac --dry-run
```

| 参数 | 说明 |
| --- | --- |
| `--version X.Y.Z` | 必填，对应 `release-v<version>` 分支与 `v<version>` tag |
| `--source <名\|路径>` | 从哪取 release 分支：relay 里的 remote 名（`mac` / `jparm`…）或任意 git URL / 路径，默认 `mac` |
| `--relay <路径>` | 中转 bare 仓，默认 `$PI_BOT_RELEASE_RELAY` 或 `~/pi-bot-relay.git` |
| `--remote <路径\|URL>` | 推送目标，默认 relay 里配置的 `origin`（GitHub） |
| `--title <一句话>` | Release 标题，默认从「更新内容」首条要点的 `**粗体**` 自动生成 |
| `--no-release` | 只推 master + tag，不创建 GitHub Release |
| `--dry-run` | 只做只读校验 + 打印将执行的命令，不 push、不打 tag、不发 Release |

做的事：

1. 从 `--source` 把 `release-v<version>` 取进 relay。
2. 前置校验（缺一个就退出）：两个 `package.json` 都是该版本、CHANGELOG 有该版本三段、
   段落里无残留占位符、tag 在 relay 与远端都还不存在。
3. 取目标 `master`，`git merge-base --is-ancestor <目标 master> <release commit>` 校验**纯快进**；
   目标还没有 master（首次推送）时打印提示后继续。
4. `git push <目标> <sha>:refs/heads/master`（显式 sha，永不 `--force`）。
5. `git tag -a v<version> -m v<version> <sha>`（**annotated**，不是轻量 tag），push tag。
6. 用 `git show <sha>:CHANGELOG.md` 抽该版本三段（去掉标题行）写成 `/tmp/release-notes-v<version>.md`。
7. 目标是 GitHub 时 `gh release create --latest --verify-tag --notes-file …`，打印 Release URL。
8. 清理 relay：删临时 release 分支、临时基线 ref、本地 tag（远端 tag 已推上去，留着会挡住重跑）。

**绝不 `--force`**：脚本直接拒绝 `--force`／`-f` 参数；非快进一律报错退出，一个 ref 都不推。

发布成功后回准备机清理现场：

```bash
git -C <repo> worktree remove --force <repo>/.worktrees/release-v<version>
git -C <repo> branch -d release-v<version>
rm -f /tmp/release-gate-<version>-*.log /tmp/release-deps-<version>-*.log
```

---

## 4. 为什么 prepare 必须在准备机上一次性跑完

- 三条门禁串起来是全仓库最慢的一步（全量 test + 另一份 HOME 下再跑一遍 + 提示词快照），
  中间还夹着 `npm ci`。
- 门禁读的是**工作区当前状态**：一旦拆成「A 机 bump、B 机跑门禁」，两边的 `node_modules`、node 版本、
  `package-lock.json`、时区都可能不同，红绿结论不可信，`G-10a` 也可能因为版本/CHANGELOG 不同步而假红。
- 回填门禁数字需要门禁日志，日志跟着 worktree 走；跨机搬运只会把「哪份日志对应哪个 commit」搞乱。
- 拆开还有个实际代价：每一步都要重新等一次 shell、worktree、依赖缓存和 `flock` 排队，总耗时反而更长。

结论：prepare 在准备机上一次跑完（前台阻塞，几分钟），publish 在发布机上几十秒。

---

## 5. 失败怎么恢复

prepare 任何一步失败：**脚本不删 worktree、不删分支**，把改动和日志留在原地给你看。

| 现场 | 处理 |
| --- | --- |
| worktree 还在（`.worktrees/release-v<version>`） | 看完日志，确认要重跑：`git worktree remove --force <path>` 后再跑一次 prepare（同名目录会被拒绝） |
| 分支 `release-v<version>` 已建 | 本机分支没推远端，重跑前 `git branch -D release-v<version>` |
| 门禁红了 | 看 `/tmp/release-gate-<version>-check.log` 尾部；修在 worktree 里、重新 commit 后不能直接发——得回到主分支修、然后重跑 prepare |
| `/tmp/pi-gate.lock` 一直等 | 别的 worktree 正在跑门禁；`ls -l /tmp/pi-gate.lock`、`ps aux \| grep -c "npm run"` 看谁在跑，别强杀别人的门禁 |
| `npm ci` 失败 | 日志 `/tmp/release-deps-<version>-{root,web}.log`；常见是 lock 与 `node_modules` 不一致或网络 |
| 版本比较报「必须严格大于」 | 目标版本已存在或写小了，检查 `git show origin/master:package.json` |

publish 任何一步失败：脚本会打印该手工清的三条 relay ref。

| 现场 | 处理 |
| --- | --- |
| 非快进报错 | master 已经往前走（别的 PR 合了）。回准备机重新 prepare（基线拉最新）再发布，**不要**强推 |
| relay 里残留 `release-v<version>` 分支 | `git -C <relay> branch -D release-v<version>`，然后重跑 publish |
| relay 里残留本地 tag | `git -C <relay> tag -d v<version>`，然后重跑 |
| master 已推、tag 推失败 | `git -C <relay> push <目标> refs/tags/v<version>` 补一次（tag 还在 relay 里就直接推） |
| master + tag 都推了，Release 没建 | `gh release create v<version> --repo <owner/repo> --latest --verify-tag --title "…" --notes-file /tmp/release-notes-v<version>.md` |
| tag 已经推错 | tag 已发布就不改；确认要重来的话 `git push <目标> :refs/tags/v<version>` 后重打（这是唯一需要显式删远端 ref 的场景，删之前先确认 Release 也没了） |

---

## 6. 紧急手动回退路径（脚本坏了就照这个手工做一遍）

准备机（mac）：

1. `git fetch origin master`，确认工作区干净。
2. `git worktree add --detach .worktrees/release-v<version> origin/master`，进目录后根与 `web/` 各 `npm ci`。
3. 改 `package.json` 与 `web/package.json` 的 `version`。
4. 在 `CHANGELOG.md` 顶部插 `## v<version> — <当天日期>` + 三段正文。
5. `flock /tmp/pi-gate.lock -c 'npm run check && npm run test:empty-home && npm run prompt:snapshot'`，
   把日志留着（`tee /tmp/release-gate.log`）。
6. 从日志里抄 tests / pass / fail / skipped 与 prompt 场景数，回填「发版门禁」那一行（`{{COMMIT}}` 用基线短 sha）。
7. `git -c user.name=<作者> -c user.email=<邮箱> commit --no-verify -am "chore(release): v<version>"`。
8. `git branch release-v<version> <该 commit>`。

发布机：

9. `git -C <relay> fetch <source> "+refs/heads/release-v<version>:refs/heads/release-v<version>"`。
10. `git -C <relay> merge-base --is-ancestor <relay 里的 origin/master> <sha>`——不是 0 就**停**。
11. `git -C <relay> push origin <sha>:refs/heads/master`（别加 `--force`）。
12. `git -C <relay> tag -a v<version> -m v<version> <sha>`，`git -C <relay> push origin refs/tags/v<version>`。
13. `git -C <relay> show <sha>:CHANGELOG.md`，抽该版本三段（去掉 `## v…` 标题行）写成 notes 文件。
14. `gh release create v<version> --latest --title "v<version> — 一句话" --notes-file <notes>`。
15. 清理：删 relay 的 release 分支、准备机的 worktree 与分支；别人的分支别动。
