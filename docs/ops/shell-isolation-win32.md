# Windows shell HOME 隔离（P6，默认关）

Windows 上 `bash` 工具曾经把 `HOME` 改指会话工作区（P6）。**现在这是一项可选开关，默认关闭**：不设
`PI_BOT_SHELL_ISOLATION` 时，Windows 的 shell 行为与 Linux/macOS 逐字节一致 —— `HOME` 继承真实用户主目录、不 seed
任何文件、不额外弹审批卡。本文写清开关的两侧各是什么、怎么开、开了要自己付出什么代价，以及历史上已经落在工作区里的
种子文件怎么清理。

相关代码：`src/domain/path-normalize.ts`（`shellIsolationEnabled()` 与 `isolatedShellHome()`）、
`src/runtime/shell-isolation.ts`（`HOME` 改写与 seed）、`src/domain/security.ts`（6C：工作区外路径门禁）、
`src/runtime/approvals.ts`（shell 能力判定）、`src/plugins/shell.ts`（每次 bash 调用前接线）。

## 1. 为什么默认关

P6 不是免费的：

- 隔离后的 `~/.ssh` 是工作区里新建的空目录，宿主机上**已经可用**的密钥读不到 —— `git ls-remote`、`ssh`、
  `gh` 一律 `Permission denied (publickey)`（本机实测）。
- 隔离后会往工作区里写 `.gitconfig`、`.ssh/`、`.npm-cache/`，并把它们追加进 `.git/info/exclude`。
- 它顺带把「引用工作区外路径」的 6C 门禁打开，而 Linux 端从来不做这些事。

而这项工作的验收基线是「Windows 行为与 Linux 对齐」，所以默认必须是**没有这层改写**的那一侧（safe-by-default 的
含义在这里是「默认不改用户环境」）。要隔离的人应当显式选择它。

## 2. 开关

| 值 | 平台 | 行为 |
| --- | --- | --- |
| 未设 / `0` / 其它任何值 | 任意 | **默认**：`HOME` 继承、不 seed、6C 关闭（与 Linux 一致） |
| `1` | win32 | P6 生效：`HOME` → 工作区的 MSYS 形态、npm cache 重定向、seed、6C 生效 |
| `1` | linux / darwin | 仍是 no-op：POSIX 上没有这项改写 |

只认字面量 `1`（`true` / `yes` 都算关闭）。一个开关、三个结果（`HOME` 改写、seed、6C）都由同一个
`shellIsolationEnabled()` 决定，所以三者不可能互相矛盾。

**开启方式**（启动平台**之前**设环境变量，改了要重启进程；`tsx watch` 不会重读环境变量）：

```powershell
# 当前会话
$env:PI_BOT_SHELL_ISOLATION = "1"
node bin/pi-bot.mjs
```

```bash
# 服务/守护进程的启动单元里
PI_BOT_SHELL_ISOLATION=1 node bin/pi-bot.mjs
```

## 3. 默认关时（不设开关）

**取舍（一句话）**：默认关就等于「6C 门禁不存在」—— 宿主密钥（`~/.ssh/id_*`、`.gitconfig`）与
`%USERPROFILE%` 下的文件都能被 `bash` **无审批直读**，与 Linux 上的行为完全一致。要挡住这类读取只有两种选择：打开本开关，
或者上 OS 级沙箱（见 §5）。

- `echo $HOME` → 真实用户主目录（`/c/Users/<user>`），`cd ~` 进的是真实主目录。
- 文件工具（`read`/`write`/`edit`/`glob`）里的 `~` 本来就是宿主主目录 —— 现在 bash 与它们口径一致了。
- 工作区不会出现 `.gitconfig` / `.ssh` / `.npm-cache`；`.git/info/exclude` 不会被追加。
- `npm config get cache` 仍是 `%LocalAppData%/npm-cache`。
- `git` / `ssh` 直接使用宿主机已有的配置与密钥。
- 6C 关闭：`cat C:/Users/<user>/NTUSER.DAT`、`cd ~`、`git commit -m 'fix /c/foo'` 这类命令**不再**因为「引用工作区外路径」被判
  `shell.dangerous`，与 Linux 同判（危险命令本身仍然照旧拦：`rm -rf /`、管道进 shell 等规则一条没动）。

## 4. 打开开关后（`PI_BOT_SHELL_ISOLATION=1`，Windows）

- `HOME` → 工作区的 POSIX 形态（`/c/Users/<user>/.pi-bot/bots/<bot>/home`），`cd ~` 落在工作区里；
  没有盘符的路径（UNC 共享）没有 MSYS 写法，这种情况不改 `HOME`。
- `npm_config_cache` → `<workspace>/.npm-cache`（Windows 上 npm 的 cache 来自 `%LocalAppData%`，不改名就谈不上隔离）。
- 第一次 bash 调用后在工作区落盘并加进 `.git/info/exclude`：`.gitconfig`（复制宿主的，**删掉所有 `[credential …]`
  段**；已存在则不覆盖）、`.ssh/`（建目录 + 复制 `known_hosts`，**不复制宿主私钥**，附一份
  `README.shell-isolation`）、`.npm-cache/`。
- 6C 生效：引用工作区外路径的命令在 `standard` 下变成 `shell.dangerous`（弹卡），`strict` 直接拒。触发面：
  `%USERPROFILE%` / `%HOMEDRIVE%` / `%HOMEPATH%`、`~user`、`C:/Users/…`、`C:\Users\…` 及带通配的盘符路径、
  `/c/…`、`/cygdrive/c/…`、`/mnt/c/…`、`cd /c` / `cd C:/`、`..` 上跳、命令替换后接路径分隔符。裸 `~` / `$HOME` 
  **不**触发（那时它们已经是工作区）。
- **git / ssh 要自己配**：私钥不会自动复制。二选一：
  - 在工作区生成一把专用密钥：`ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519`，再把公钥加到远端；
  - 或者 `PI_BOT_SEED_SSH=1`（配合本开关使用）让平台把宿主 `id_*` 与 `config` 复制进工作区 `.ssh`；
  - 或者在工作区 `.gitconfig` / `.ssh/config` 里给远端显式写 `IdentityFile`。

## 5. P6 不是沙箱

即便开关打开，`cd /`、绝对路径（`/c/Users/…`）、`~user`、以及自己读 `%USERPROFILE%` 的程序仍然能到达宿主机。
6C 是「停一下问一句」，静态判不了变量拼接（`A=/c; cat $A/Users/…`）、别名和程序内部解析的路径。真隔离需要 OS 级
沙箱（AppContainer / 受限令牌 / 独立用户），本期不做。

**已知半开（开关=1 且调用方预置 `execution.env.HOME`）**：`applyShellIsolation()` 让调用方显式给的 `HOME` 优先，
不覆盖它；但审批层的 `homeIsWorkspace` 只看开关与 scopeRoot，看不到 `execution.env`。这时 `HOME` 仍是宿主主目录，6C 却把
`~` 当成工作区 —— `cat ~/.ssh/id_rsa` 不会弹卡。今天没有可达路径：`src/plugins/shell.ts` 是唯一调用点，它的
`execution.env` 由上游继承、没有预置 `HOME`（`test/shell-isolation.test.ts` 第 6 条钉住了「不覆盖」这一侧）。以后谁要在
`execution.env` 里预置 `HOME`，必须同时让 `homeIsWorkspace` 为假（例如把「HOME 是否被改写」一起传进 `ShellRiskOptions`），
否则宁可先关掉开关，也别留下「HOME 是宿主、6C 当工作区」的组合。

## 6. 清理历史 seed 产物

默认关之后不会再生成，但**已经存在的不会自动删**（可能是用户自己放的密钥，代码不许猜）。要清就手动来，先看清：

```bash
ls -a <bot-home> | grep -E '^\.(gitconfig|ssh|npm-cache)$'
ls -a <bot-home>/.ssh      # 里面有 id_* 就是你自己放的，别删
```

（`<bot-home>` 例如 `C:/Users/<user>/.pi-bot/bots/<bot>/home`。）

确认要清（PowerShell，路径按实际的 Bot 主目录替换）：

```powershell
$botHome = 'C:/Users/<user>/.pi-bot/bots/<bot>/home'
Remove-Item -Recurse -Force "$botHome/.npm-cache"
Remove-Item -Force "$botHome/.gitconfig"
# .ssh 只在里面确实没有你要保留的密钥时才删
Remove-Item -Recurse -Force "$botHome/.ssh"
```

工作区若是 git checkout，`.git/info/exclude` 里可能留着这一段，可一并删掉（幂等，删了不影响别的东西）：

```text
# P6 shell isolation seed files
.gitconfig
.npm-cache/
.ssh/
```

## 7. 验证与回滚

- 单测：`test/shell-isolation.test.ts`（13 条）—— 前 9 条在开关 `=1` 下断言 P6 原行为，后 4 条断言默认关
  （`HOME` 不变、不 seed、6C 不触发、只有 `win32 + 1` 才开）。
- 人工核对（Windows，开关关）：`echo $HOME` 是真实主目录；`git ls-remote --heads origin` 能成功；
  `ls -a <workspace>` 没有新种子文件。
- 回滚：删掉 `PI_BOT_SHELL_ISOLATION` 并重启进程即回到默认（与 Linux 一致）。要回到旧行为就再设回 `1`。
  没有数据迁移、没有 schema 变化，工作区里已 seed 的文件仍按 §6 手动处理。

## 8. bash 在 Windows 上的其它差异（与开关无关）

这几条不随开关变，原先写在 `bash` 工具描述里。工具描述有「每个 ≤ 90 字」的硬上限
（`test/tool-description-norm.test.ts` 的 `GLOBAL_LIMIT`），塞不进第二行 Windows 专属文案，所以留在这里 ——
模型遇到 Windows 上建链接 / 跨工具传路径的问题时 `read` 本文即可。

- **跨工具传路径用相对或绝对路径**：默认关时 bash 的 `~` 与文件工具（`read`/`write`/`edit`/`glob`）的 `~` 都指宿主主目录，
  但两边的 cwd 与分隔符口径不同，别把 `~` 当「工作区」拼给另一个工具。
- **`ln -s` 会退化成复制**（MSYS 默认）：`ln -s a b` 不建符号链接，而是把 `a` 复制成 `b`。要真链接用
  `cmd //c mklink`（文件）或 `mklink /D`（目录），可能要开发者模式或管理员权限。
- **审批口径**：`rm -rf /`、管道进 shell 这类危险命令永远拦；「引用工作区外路径」只有开关打开时才额外弹卡
  （默认关见 §3、打开见 §4）。

提示词里**不写** `PI_BOT_SHELL_ISOLATION` 这类内部变量名：模型设了无效，写进工具描述只会误导。
