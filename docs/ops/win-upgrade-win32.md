# Windows 上「立即更新」的重启步骤（win32 守护启动 / 停止）

> 本文件只讲实现与验证步骤。本机的目录、端口、数据目录、服务名见仓库根 `AGENTS.local.md`（若存在；不入库）。

## 0. 为什么需要它

网页「设置 → 关于 → 立即更新」调 `POST /api/system/upgrade`（`detach: true`），后台子进程跑
`runUpgrade()` 流水线：`preflight → backup → pull → deps → typecheck → build → sync → restart → probe → rollback`。

`restart` 那一步调 `restartDaemon()`（`src/cli/daemon.ts`）。macOS / Linux 一直有原生分支
（`launchctl kickstart` / `systemctl --user restart`），Windows 之前直接返回「当前平台暂不支持自动系统守护启动」，
于是**升级必然停在 restart**：旧实例已经停了、新实例起不来，探活也没机会跑，服务就留在「停了没起来」的状态。
现在 win32 有实现：停止用 `taskkill`，启动用脱钩 spawn + 四联校验的 `/health` 探活；并且 restart 失败也会进回滚
（见 §3），不会再停在半路。

## 1. 启动（`startDaemon`，win32）

1. **幂等**：`.runtime.lock` 里的 pid 还活着 → 直接返回「服务已经在运行中」，不重复拉起。
2. **入口推断**（`resolveWin32LaunchCommand`，只认文件名是 `server.*` 的入口）：

   | 当前进程长什么样 | 用什么起 | 说明 |
   |---|---|---|
   | `argv[1] = <repo>/src/server.ts` 且 execArgv 里有 tsx loader | `node --require …/tsx/dist/preflight.cjs --import file://…/tsx/dist/loader.mjs <script>` | 逐字复用本进程的 execArgv：绝对路径 + 已转义的 file URL，仓库路径含空格也安全 |
   | `argv[1] = <repo>/dist/server.js` | `node <script>` | dist 产物 |
   | 认不出（例如升级 runner 的 `argv[1] = bin/pi-bot.mjs`），但仓库 `scripts.start` 是 `tsx <file>` 且 `node_modules/tsx` 在 | `node --require <repo>/node_modules/tsx/dist/preflight.cjs --import file://…/loader.mjs <file>` | **今天网页升级走的就是这条**：restart 发生在升级子进程里，它自己不是 server。参数与 `tsx` CLI 相同，但**不拉起 tsx CLI 那一层进程**——它会再 spawn 一个 node，那个子进程会给自己分配可见控制台窗口（弹黑窗的第二个来源） |
   | 认不出，也没有 tsx | `node <node 目录>/node_modules/npm/bin/npm-cli.js start` | npm 的 JS 入口，就是 `npm.cmd` 内部跑的那条，不经 shell |
   | 以上都不成立（npm 装在别处，如 volta / 只有 corepack） | `cmd.exe /d /s /c "npm start"` + `windowsVerbatimArguments` | 唯一需要 shell 的一条，也是唯一 `detached: false` 的一条：detached 的 cmd.exe 会给自己分配一个可见控制台窗口 |

   `--eval` / `--watch` / `--inspect` 这类参数不继承（会把脚本替换掉、无限重启、占端口），只保留
   `--require` / `--import` / `--loader` 及其值。

3. **spawn 参数**：`detached: launch.detached`（只有 `cmd.exe` 回退是 `false`）、`windowsHide: true`、
   `stdio: ['ignore', fd, fd]`、`unref()`、`cwd` = 仓库根、`env` 全量继承 + 显式覆盖 `PI_BOT_DATA` / `PI_BOT_PORT`。
   不再有 `shell: true`：`shell + detached` 正是升级时弹黑窗的原因（子进程自己分配控制台，`windowsHide` 管不到它）。

   - 日志写 `<data>/live.log`：那正是 `pi-bot logs` 在 Windows 上会读的文件（`locateLogFile` 的兜底候选）。
   - 必须是文件而不是继承父进程管道：拉起它的进程（升级子进程 / CLI）探活一过就退出，管道会随之断掉。
  - 端口从不写死：取 `DEFAULTS.port`（= `PI_BOT_PORT`，没有就是 `src/config.ts` 的默认 3210），
    并用**同一个值**覆盖子进程的 `PI_BOT_PORT`。所以「探活打的端口」与「子进程监听的端口」不可能分叉；
    实例各用各的 `PI_BOT_PORT` 也不会互相探错。
   - 起 spawn 之前的 `mkdir <data>` 与打开 `live.log` 也**包在 try 里**：数据目录不可写、日志被别的程序独占
    打开（Windows 上很常见）时返回 `{ ok: false, message: '启动失败: 无法准备日志文件 …' }`，而不是把异常抛给
    `runUpgrade`——抛出去就是升级报告停在 `finished: false`，网页一直转「升级中」。`update.ts` 那一侧也把
    `restartService` 调用包了 try，异常一律当 restart 失败处理。

4. **探活 = 四联校验**，不是「拿到 HTTP 200 就算起来」：
   `waitForHealth()` 打 `http://127.0.0.1:<port>/health`（默认 180 秒窗口；`Platform.reindexThreads` 在监听
   之前跑，196 个 thread 的库要 60–97 秒），拿到 200 之后还要同时成立：

   | # | 判据 | 不成立时 |
   |---|---|---|
   | ① | 运行时锁指向一个**活着的** pid | 失败 |
   | ② | 该 pid 与「启动前那把僵尸锁」的 pid **不同** | 告警（Windows 会复用 pid，等于不一定是没重启） |
   | ③ | `/health` 的 `uptime` ≤ 本次启动耗时 + 5 秒 | 失败 |
   | ④ | 只对锁里的 pid 动手、只探目标端口 | 由实现保证（见 §4 的冒烟断言） |

   为什么要这么严：没停干净的旧实例照样回 200，只看 200 会给出**假绿灯**——升级报「成功」，实际跑的还是旧代码。
   ①③ 任一失败都按启动失败处理并结束这次拉起的进程，同时把 uptime 写进结论。
   探活超时同样结束这次拉起的进程（否则它攥着运行时锁，接着的 rollback 重启要等 10 分钟锁），并给出端口与日志。

## 2. 停止（`stopDaemon`，win32）

三步升级，每一步之后都用 `waitForLockRelease()` 判定，绝不只看命令退出码：

1. `taskkill /PID <pid>`（**不带** `/F`）：只发 `WM_CLOSE`，给能响应它的进程一个机会。
   控制台进程（cmd 里的 node）会回「只能强制终止该进程(带 /F 选项)」——这是预期，不是错误。
2. `taskkill /T /F /PID <pid>`：连子进程一起收，不留 MCP / bash 残留。
   **例外：目标在「本进程的祖先链」里时跳过 `/T`，只 `/F`**（判定见 `wouldKillSelfWithTree`，两条都不额外起进程）：

   | 判据 | 覆盖的现场 |
   |---|---|
   | `rt.ppid === target` | 网页升级：restart 跑在「服务自己拉起的脱钩子进程」里，它的父进程就是被替换的服务 |
   | `PI_BOT_SERVICE_PID === target` | 更深的子孙：Bot 的 bash 工具、定时运维脚本（`服务 → bash → pi-bot restart`，`ppid` 是 bash 而不是服务） |

   `PI_BOT_SERVICE_PID` 由服务在拿到 runtime 锁时写下（`markServiceProcess()`，`src/runtime/runtime-lock.ts`），
   子孙天然继承；它**无条件覆盖**而不是 `??=`：升级 runner 继承的是「旧服务」的 pid，它拉起的新服务又从它这里
   继承，留着旧值就会把一个已经不在的 pid 当成祖先。没有这条兜底时，`/T` 会把发起 restart 的 CLI 一起杀掉，
   **服务留在停止状态且没有进程再去拉它起来**（这是加 `/T` 引入的回归，review 阻断项）。
   实测：从脱钩子进程对父进程 `/T` → 子进程自己也被结束；只 `/F` → 子进程存活。

   > 残余边界：只 `/F` 的前提是调用方**不共享被停进程的控制台**。升级 runner 是 `detached: true`（契约在
   > `launchDetachedUpgradeProcess`，重构时不要去掉）；从同一控制台里跑的 CLI 仍可能随控制台一起被带走。
3. `process.kill(pid, 'SIGTERM')`（Node 映射为 `TerminateProcess`）兜底，给没有 `taskkill` 或权限不足的情况。

硬杀之后锁文件会残留（`TerminateProcess` 没有清理机会），下一次启动的 `acquireRuntimeLock` 会把它当僵尸锁
接管，不需要人工删；`pi-bot status` 在那之前显示「僵尸锁」是正常的。

## 3. 重启（`restartDaemon`）

Linux 有 systemd 用户服务时走原子 restart，其余平台一律 stop → 500ms → start，win32 也走这条。
失败信息会区分「旧实例停不下来」和「旧实例停了但新实例没起来」，并把下面两步的原文带上。

**失败结果带 `stage`**（`RestartResult`，`stage: 'stop' | 'start'`，只在失败时出现）：这两种现场**不是一回事**，
调用方必须分开处理。

| `stage` | 现场 | `update.ts` 第 8 步怎么做 |
|---|---|---|
| `'stop'` | 旧实例**还在跑**（提权进程 / `taskkill` 被拒 / 权限不足），锁都没释放 | **不回滚**：保留现状，报告「守护进程停止失败 + 请人工排查」并给出备份路径与手动步骤。活服务上做 `git reset --hard` / `npm ci` / 覆写 `runtime.db` 比什么都不做更糟 |
| `'start'` | 旧实例已停，新实例没起来 | 回滚（见下）：和「探活失败」同一条路 |
| 未设置 | 调用方注入了自己的 `restartService`（老形状） | 按 `'start'` 处理（保守：服务多半是停的） |

回滚路径（`stage='start'` 或探活失败）：`git reset --hard <升级前 commit>` → 用备份恢复数据库 → 再 stop/start
一次 → 再探活，报告里写清 rollback 的结果。两个平台都适用（失败路径才变，成功路径的逻辑一字未动）；
唯一不进回滚的情况是这次根本没动过 git（`skipPull` 或目标不是 git 仓库），那时没有「旧版本」可退，按原来的手动
步骤报告。

回滚里还有一道防御：`executeUpgradeRollback` 在 `stopService` 失败时**跳过数据库覆写**（只记 problem + note）。
活进程还攥着 `runtime.db` 的句柄，覆写只会换来半个事务的库或者 `EBUSY`；报告如实写「自动回滚未完全成功」。

## 4. 沙箱验证配方（同机第二实例，不碰生产）

前提：生产实例在它自己的端口和数据目录上（见 `AGENTS.local.md`，若存在；`PI_BOT_PORT` 没设时端口就是
`src/config.ts` 的默认 3210）。验证用**另一个端口（如 3401）+ 仓库 `scratch/` 下的独立数据目录**，两条都必须是
显式值；3210 与 3400 在冒烟脚本里是硬性拒绝的。

```bash
cd <repo>
export PI_BOT_DATA="$PWD/scratch/qa/upgrade-win32/data"   # 只许在 scratch/ 下
export PI_BOT_PORT=3401                                   # 别用生产端口
rm -rf "$PI_BOT_DATA" && mkdir -p "$PI_BOT_DATA"

node bin/pi-bot.mjs start      # 期望 ✅ 已通过 tsx 运行时（node src/server.ts） 启动服务 (PID …)，探活通过（端口 3401 …）
node bin/pi-bot.mjs status     # 期望 运行时锁 🟢 + HTTP探活 🟢 (端口: 3401)
node bin/pi-bot.mjs restart    # 期望 重启完成：… taskkill /T /F … + 新 PID + 探活通过
node bin/pi-bot.mjs stop       # 期望 服务已停止（taskkill /T /F 强制结束进程树），运行时锁已释放
node bin/pi-bot.mjs status     # 期望 HTTP探活 🔴（端口已释放）；锁文件是僵尸锁，正常
```

冒烟脚本 `scripts/daemon-win32-smoke.ts` 会把这些判据直接断言成「四联」，并额外读一眼生产实例的 uptime：

```bash
npx tsx scripts/daemon-win32-smoke.ts        # 成功时打印 ✅ start / restart / stop 三步全部通过（四联：…）
```

- ①②③：新 PID 存在、结论里的 PID 与运行时锁一致、`/health` 的 uptime 归零（是刚起的进程）。
- ④：验证前后各读一次生产端口（默认 3210，可用 `E2E_PROD_PORT` 指过去）：`/api/system/version`（或退一步
  `/health`）给 pid 与 uptime，**pid 必须不变、uptime 只许增长**；pid 变了或 uptime 归零就是「生产被重启了」，
  直接判失败。生产端口没实例时跳过并写明。

要点：

- `bin/pi-bot.mjs` 是 CLI 入口，restart 时认不出服务入口 → 走「仓库自带 tsx + `scripts.start`」回退，
  **和生产网页升级同一条路径**（日志里是 `✅ 已通过 tsx 运行时（node src/server.ts） 启动服务`，不再有 npm/cmd 包装进程）。
  想一并验「按当前 tsx 实例重启」那条推断，跑 `npx tsx scripts/daemon-win32-smoke.ts`：它把 `self.argv` 换成
  「当前实例就是 `tsx src/server.ts`」，其余（execPath / execArgv / env / cwd）全是真的，脚本自带
  「数据目录必须在 `scratch/` 下、端口不许是生产端口」的护栏，成功打印 `✅ start / restart / stop 三步全部通过`。
- `start` / `restart` 报出的是**持锁的服务进程** pid；回退路径现在是一个 node 进程直接当服务，括号里不会再出现包装进程 pid
  （只有最后的 `cmd.exe` 回退才有包装进程，那时两个 pid 都正常）。
- 收尾：`stop` 之后确认端口没在监听
  （`powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 3401 -State Listen"` 输出为空），
  再删 `scratch/qa/upgrade-win32`。残留的 node 只能按锁里的 pid 或上面的端口反查去杀，别用通配符杀 node。
- 想验整条升级流水线而不只是 restart：把第二实例的 `git remote` 指向测试仓库、`PI_BOT_DATA` / `PI_BOT_PORT`
  指向第二套，再 `node bin/pi-bot.mjs upgrade --target master`；**绝不要**在生产目录、生产数据目录上跑。

## 5. 风险与回滚

- **端口**：探活端口与子进程的 `PI_BOT_PORT` 都取「`PI_BOT_PORT`，没有则 `src/config.ts` 的默认 3210」。
  本机生产正是没设 `PI_BOT_PORT`、走默认 3210，所以重启后仍是 3210。若哪天端口改成由别处注入
  （自定义启动脚本、改了默认值），这里就会「起来了但探错端口」，被判失败并把刚拉起的进程收掉——换端口时同步看这段。
- **npm 不再必需**：回退优先用仓库自带的 tsx，其次用 `node <node 目录>/node_modules/npm/bin/npm-cli.js`，两条都不查 PATH；
  只有最后那档 `cmd.exe /d /s /c "npm start"` 才要求 `npm` 在 PATH 里（升级子进程继承服务进程的 PATH，正常都有）。
- **跳过 `/T` 的场景**：旧服务遗留的 MCP / bash 子进程不会被清（它们不是锁持有者）。要彻底清，在服务外部
  （cmd 窗口）对旧 pid 再补一次 `taskkill /T /F`。
- **`PI_BOT_SERVICE_PID` 是运行期约定**：由服务启动时写进自己的环境（`markServiceProcess()`），子孙继承。
  启动**早于**这个改动、或者手工 `node src/server.ts` 之外的包装脚本把它清掉了，就退化成只看 `ppid` —— 也就是
  只挡住「直接父进程」，孙进程那次 `/T` 会再次变成自杀。改这条链路时先看 `wouldKillSelfWithTree`。
- **权限**：`taskkill` 对提权进程无效（exit 5 / EPERM），失败信息会带上每一步的退出码。
- **restart 失败的处理分两种**（见 §3）：旧实例确实停了而新实例没起来 → 自动回滚；旧实例停不下来 →
  **不回滚**，报告「停止失败 + 人工排查」，并写明磁盘上是新 commit、进程里可能还是旧代码。若机器上「任何实例都
  起不来」（端口被别的程序占了、磁盘满、数据库损坏），回滚也救不回来——报告会明确写「自动回滚未完全成功」并给
  手动步骤，不会谎报成功。
- **本机做不了端到端升级**：这台机器的 `git fetch` 会卡在 SSH 公钥鉴权（`Permission denied (publickey)`），
  所以「网页立即更新」的唯一可行验证是 §4 的沙箱模拟：先验 restart 三步，再用注入的假 `restartService` /
  `probeHealth` 验整条流水线（`test/upgrade-guard.test.ts`）。
- **回滚**：本批改动在 `src/cli/daemon.ts`、`src/cli/update.ts`、`src/cli/update-runner.ts`、`src/cli/index.ts`
  （一行帮助文案）、`src/cli/changelog-notes.ts`（CRLF）、`src/runtime/runtime-lock.ts` 与
  `src/runtime/platform-boot.ts`（`PI_BOT_SERVICE_PID`），外加 `scripts/daemon-win32-smoke.ts` 与测试；
  darwin / linux 分支逻辑未动，回归用例在 `test/daemon.test.ts` / `test/daemon-win32.test.ts`。
  要退回「Windows 不支持」的旧行为，`git checkout -- src/cli/daemon.ts src/cli/index.ts` 即可；无数据结构变化、
  无迁移。

## 6. 已知遗留（不在本次范围）

- ~~`CHANGELOG.md` 的段落解析在 CRLF 检出下失效~~ **已修（本批）**：`/^##\s+(.+)$/` 的 `.` 不吃 `\r`，CRLF 检出
  下所有段落版本号都变 `null`（`readUpgradeNotes()` 返回空、G-10a 在 Windows 必红）。`splitChangelogSections()`
  现在先 `markdown.replace(/\r\n/g, '\n')` 再切段，段尾也不再带 `\r`；用例
  `test/changelog-sections.test.ts` 里加了 CRLF 夹具（LF / CRLF 读出来必须是同一份内容）。
- `test/cli-update.test.ts` 的 detach 用例在 Windows 上偶发 `EBUSY`：它 spawn 的真子进程还占着临时目录 cwd
  就 `rmSync`，与 daemon 无关。
- `deploy-facts` 的 CLI 用例在 Windows 上必红：临时目录在 C: 而仓库在 D:，`path.relative` 跨盘返回绝对路径，
  `path.join(repoRoot, 绝对路径)` 拼不出原文件 → 脚本「没扫到」→ 该抛的错没抛。与 daemon 无关。

## 7. 本轮 review 修复清单（终审 2 阻断 + 2 必改 + 1 建议）

| # | 位置 | 改了什么 | 验证 |
|---|---|---|---|
| 阻断① | `update.ts` 第 8 步 | `restartDaemon` 失败带 `stage`；只有 `stage !== 'stop'` 才回滚，`'stop'` 走「保留现状 + 人工排查」；`restartService` 调用包 try | 单测 `d-②`（`stage:'start'` 仍回滚）/ `d-③`（`stage:'stop'` 不回滚、`stopCalls=0`、HEAD 停在升级后）+ 真流水线场景 E |
| 阻断② | `daemon.ts` `stopWin32Process` | `/T` 安全阀从「只看 `ppid`」扩到 `wouldKillSelfWithTree`：`ppid` 或 `PI_BOT_SERVICE_PID` 命中即跳过 `/T`；服务启动时 `markServiceProcess()` 写该变量 | 单测「孙进程（服务→bash→CLI）」+ 变异回退到只看 `ppid` 时该用例必红 |
| 必改③ | `daemon.ts` `startDaemonWin32` | `mkdir` / `openLogFd` 包进 try → 结构化失败（不再把异常抛给 `runUpgrade`） | 单测「日志文件开不了 → ok:false 且不 spawn」 |
| 必改④ | `test/daemon-win32.test.ts` | win32 restart 组合用例 3 条（顺序 / `stage:'stop'` / `stage:'start'`）+ 僵尸锁补「合法但已死 pid」+ 日志 fd + 孙进程 | `27/27` 全绿（原 21 条不退化） |
| 建议⑤ | `changelog-notes.ts` | `splitChangelogSections()` 先归一 `\r\n` → `readUpgradeNotes()` 在 CRLF 检出下不再为空 | `test/changelog-sections.test.ts` 的 CRLF 夹具；`upgrade-guard.test.ts` G-10a 在 Windows 由红转绿 |

回归口径：`test/daemon-win32.test.ts` 27/27、`test/upgrade-guard.test.ts` 26/26、`test/changelog-sections.test.ts` 3/3、
`test/runtime-lock.test.ts` 7/7、`test/daemon.test.ts` 6/6；`tsc --noEmit` 0；`oxlint` 无新增告警。
全量 `npm test`（Windows 上按 50 个文件分批跑，389 个文件超命令行长度）：2912 → **2921** 例（+9 条新用例）、
失败 189 → **186**，与上一轮基线日志做失败集合差集 **0 新增**；少掉的 3 条是 G-10a、`changelog-sections` 的
`## ` 重号用例（都是 CRLF 修好后转绿）和 1 条既有的 detach `EBUSY` 抖动。

真实冒烟：`scripts/daemon-win32-smoke.ts`（3401 + `scratch/`）四联全绿，生产 3210 的 pid/uptime 全程不变。
真流水线场景（stage 分流 E / 真 daemon F）用的脚本在本机
`~/.pi-bot/bots/win-dev/home/scratch/stage-split-scenario.mts`，复用 tester 绿灯轮的 git fixture 与 3405 沙箱
（跑之前先 `g6-prep.mts`，并 `export PI_BOT_PORT=3405`，否则 restart 会回退默认 3210）。

## 8. `node_modules` 被挪走后没恢复怎么办（升级中断）

Windows 的 `deps` 步骤会先把 `node_modules` 改名到 `.tmp-pibot-parked-<stamp>/node_modules`，再让 `npm ci` 装进空目录。正常路径会自动挪回（装失败）或清理（探活通过后）；只有「升级进程在 park 之后、`npm ci` 结束之前被强杀或断电」会留下现场：

1. 仓库根或 `web/` 下出现 `.tmp-pibot-parked-<stamp>/`，而同级 `node_modules` 缺失或残缺 → 服务起不来；
2. 手工恢复：停服务后，把最新的 `.tmp-pibot-parked-*/node_modules` 改名回同级 `node_modules`（`web/` 同理），再启动；
3. 确认新代码已经合并、只是依赖没装好时，也可以直接 `npm ci`（root 与 `web/`）；
4. 残留的空容器 / 旧副本可以直接删；下一次升级的 `deps` 步骤也会清理 6 小时以上的残留。

判断「文件是否被占用」不要用改名探针：Windows 允许 rename 一个被映射的文件，只禁止删除。权威判据是 `unlink` 得到 `EPERM`（或看进程模块列表）。

**磁盘空间**：park 期间旧树和新树同时存在，`deps` 步骤需要约 **2 倍 `node_modules`** 的空间（实测根 369 MB + `web/` 184 MB，峰值多占约 550 MB）。空间不足时 `npm ci` 会失败，回滚把旧树改名挪回（rename 不需要额外空间），降级是干净的；但升级前最好确认系统盘有足够余量，尤其是 `node_modules` 装在系统盘的小机器。

## 9. 「检查更新」显示 `spawnSync git ENOENT`

**现象**：设置 → 关于 → 版本状态显示「检查更新失败: spawnSync git ENOENT」；服务本身在跑，`/health` 正常。

**原因**：Windows 进程的环境变量（含 `PATH`）是**启动那一刻**的快照。Git 是装好之后才加进 PATH、或服务在 PATH 改动之前就被登录项拉起时，pi-bot 进程里根本没有 `git.exe` 的目录，`spawnSync('git')` 只能回 ENOENT。

**处理**（按顺序）：
1. 先确认 Git 本身可用：`where git` 能打出 `...\Git\cmd\git.exe`。
2. 重启一次服务（`stop-pi-bot.cmd` → `start-pi-bot.cmd`）让进程拿到新 PATH；这是最直接的办法。
3. 下一版起代码会自己兜底：`git` 不在进程 PATH 时，再查注册表里的 PATH（HKLM 机器级 + HKCU 用户级）与 Git for Windows / Scoop / Chocolatey 的默认目录，所以「装完 Git 没重启」不再需要手工处理；注册表里的值按控制台代码页解码，中文用户名目录也能正确解析（D276）。
4. 非标准安装位置（例如装在别的盘符的自定义目录）用环境变量 `PI_BOT_GIT` 指到 `git.exe`，再重启服务。
5. 真没装 Git：装 Git for Windows 后重启服务。Git 只用于「检查更新 / 升级」，不影响其他功能。

**排查时不要再手工 `git` 一下就算完**：`git` 在交互式 shell 里可用、在服务进程里不可用，正是这条坑的典型形态——两边 PATH 不是同一份。
