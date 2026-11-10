# AGENTS.local.md（本部署专用，不入库）

> 复制为仓库根的 `AGENTS.local.md` 后填写。本文件已在 `.gitignore` 中。事实以本文件为准，红线以 AGENTS.md 为准。
> 下面全是占位符，不要把尖括号里的字当成真实环境。

## 生产实例
- 机器：`<prod-host>`（`<prod-ip-or-dns>`）
- 端口：`<prod-port>`
- 代码目录：`<prod-code-dir>`
- 数据目录（PI_BOT_DATA）：`<prod-data-dir>`
- 服务名：`<systemd 单元名 / launchd label / 其他>`
- 自动重启：`<由服务管理器拉起 / 不自动重启 / 其他>`
- 升级方式与负责人：`<谁>` 通过 `<网页 UI / pi-bot update / 其他>` 执行；Agent 不得升级或重启

## 开发 / QA 实例
- 机器：`<dev-host>`
- 共用工作区：`<shared-workspace-dir>`（不在里面切分支、不 pull、不 `npm ci`）
- worktree 根目录：`<worktree-root>`
- 常驻 dev：代码 `<dev-workspace>`，数据 `<dev-data-dir>`，端口 `<dev-port>`
- QA 验收：代码 `<qa-workspace>`，数据 `<qa-data-dir>`，端口 `<qa-port>`
- 并行任务：数据 `<worktree-data>/<slug>`，端口从 `<task-port-start>` 递增，开工前确认空闲
- 开发数据绝不从生产复制

## 禁止连接的主机
- `<host-a>`：`<原因>`
- 未列出的 `~/.ssh/config` 主机：`<默认禁止 / 允许>`

## 临时文件
- 位置：`<scratch/ 或 /tmp/...>`

## 本机特有的坑
- `<可选：机器规格、进程托管差异、其他>`
