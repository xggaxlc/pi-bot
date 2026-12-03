# ops/

怎么干活、怎么评测与发布的通用步骤。本部署的目录、端口、服务名、升级方式见仓库根 `AGENTS.local.md`，不在这里。

- [`dev-workflow.md`](dev-workflow.md)：从写代码到发布的通用动作（worktree、门禁、PR、发版、生产升级与回滚检查）。
- [`prompt-eval.md`](prompt-eval.md)：真模型提示词行为评测（`blocking` / `observational` 分档、配置与判据）。
- [`release.md`](release.md)：发版两条命令（`release-prepare.sh` 在主开发机跑门禁与版本、`release-publish.sh` 在发布机推 master / tag / Release）、notes 格式与占位符、失败恢复与手动回退。
- [`win-upgrade-win32.md`](win-upgrade-win32.md)：Windows 上「立即更新」的 restart 步骤（守护启动/停止的 win32 分支、沙箱验证配方、风险与回滚）。
- [`shell-isolation-win32.md`](shell-isolation-win32.md)：Windows 上 bash 的 `HOME` 隔离（P6，**默认关** = 与 Linux 一致）：`PI_BOT_SHELL_ISOLATION` 开关两侧的行为、seed 产物、git/ssh 代价与清理命令。
- 备份与回收站：[`../backups.md`](../backups.md)。
- 历史大版本切换交接单：[`../release/README.md`](../release/README.md)（一次性复核快照 [`cleanup-audit-2026-11-12.md`](../archive/cleanup-audit-2026-11-12.md) 已归档）。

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
