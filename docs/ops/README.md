# ops/

怎么干活、怎么发布的通用步骤。本部署的目录、端口、服务名、升级方式见仓库根 `AGENTS.local.md`，不在这里。

- [dev-workflow.md](dev-workflow.md)：从写代码到发布的通用动作（worktree、门禁、PR、发版、生产升级流水线）。
- 备份与回收站：[../backups.md](../backups.md)。

发布专页（`release.md`）本轮不单拆，避免和 `dev-workflow.md` §4 / §5 两套口径。具体值只写在 `AGENTS.local.md`。

## 守护进程的建议（不提交 unit 文件）

服务单元不进仓库（D-a / D-b）：各机器的目录、用户、服务名不同，仓库里放一份「看起来能用」的 unit 反而会被复制错。
下面只是**建议值**，占位符按本机替换。

```ini
[Service]
# 崩溃退出码是 1（`uncaughtException` 走的就是这条，D153），只有非 0 才会被拉起。
Restart=on-failure
RestartSec=5
# 工作目录不是必需的，但 `node --import tsx` 按 cwd 解析 tsx，从仓库根启动最稳。
WorkingDirectory=<repo>
ExecStart=<node> --import tsx <repo>/src/server.ts
Environment=PI_BOT_DATA=<data-dir>
Environment=PI_BOT_PORT=<port>
```

- **不要**配 `Restart=always`：正常停机（`SIGTERM` → 退出码 0）不该被立刻拉起来，否则 `pi-bot stop` 之后的窗口里
  会有两个写者抢 `runtime.db`（进程间有 pid 锁，会拒绝启动并留日志，但那是噪音）。
- `SIGINT` / `SIGTERM` 会走 `platform.stop()` 并以 0 退出；崩溃路径自己 stop 然后退 **1**。
- 探活：`GET /health` 永远 200（只代表进程活着，升级的 `waitForHealth` 也只看它）；要给监控看的深检查是
  `GET /health?deep=1`，失败返回 **503**。两者都不需要鉴权，正文里没有路径 / pid / 端口。
- `pi-bot doctor` 不检查 systemd（worktree 和容器里没有这个单元，会误报）。

## 命令沙箱（D233）

本机 `bash` 的每条命令默认放进黑名单式沙箱（只遮数据目录、`~/.pi`、`~/.ssh`、`~/.aws`、`~/.gnupg`，网络放通）。

- **Linux** 要装 bubblewrap（`apt install bubblewrap` / `dnf install bubblewrap`，需要 0.5 以上，`--perms` 从那一版开始有），并且内核允许非特权 user namespace。容器里跑、或 unit 里加了 `RestrictNamespaces=` 一类加固时常常起不来。
- **macOS** 用系统自带的 `/usr/bin/sandbox-exec`，不用装东西（**未实测**，见 D233）。
- 起不来不会阻止启动：启动日志一行 `WARN 命令沙箱不可用…`，`pi-bot doctor` 一行 `⚠️ [命令沙箱]`，运行时退回「命令文本里的禁区路径直接拒绝」，普通命令不会因此变成要审批。
- 排障时可以在网页「设置 → 安全」里关掉，或手改 `<data-dir>/security.yaml` 加一行 `sandbox: false`。这个文件在硬禁区里，Bot 的工具改不了。
