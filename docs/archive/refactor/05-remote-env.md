# 05 · 核心五：远程机器系统（pi-env）

> 代码基线 `b59d744`。【事实】=读代码验证；【推断】=未运行验证；【待测】=需实测。

## 0. 结论

1. **底座选对了**：用 `@earendil-works/pi-env` 的 `RemoteExecutionEnv` + `sshConnection`（懒连接、失败后下次重试）+ 应用自己的 `known_hosts`（`<data>/ssh/known_hosts`，固定别名 `pi-env-<id>`）。远程命令也过 security 审批（approvals.ts:220-222，带 `[ssh:<machine>]` 标签）【事实】。
2. **体验最大问题：远程是“另一套工具”，不是“另一台电脑”**。现在是 5 个 `remote_*` 工具每次带 `machine` 参数，与本地 `bash/read/write/edit` 平行（plugins/remote-tools.ts:61-301）；而 pi-durable 的 `env` 回调本来就能为**每个会话**返回不同的 `ExecutionEnv`（platform.ts:421-434 已算出 `botId` 却未使用，恒返回 `NodeExecutionEnv`）。目标：**把远程机器绑定为会话/Bot 的执行环境**，同一套工具直接在远程跑——这才是“Bot 有自己的机器”的体验。
3. **安全默认值要改**：探测接口默认 **TOFU 自动信任主机密钥**（environments-pool.ts:139 `autoAccept !== false`；routes/environments.ts:128-131）。pi-env README 明确要求“把指纹给主人线下比对后再 accept”。**R-b 已落地（D139）**：默认不信任，未知主机回 `host_key_unknown` + sha256 指纹，人核对后走 `POST /api/environments/:id/accept`；`autoAccept: true` 只剩显式调用方（CLI）使用。用户决策 C5-2。
4. **稳定性**：`bash` 与 `remote_bash` 都没有默认超时（shell.ts:5 `createBashTool()` 无参数；remote_bash `timeout` 可选）【事实】。**更正 TODO P0 第 2 条**：pi-durable 1.5.0 的 `NodeExecutionEnv` 已以 detached 方式启动并在超时/中止时 `process.kill(-pid,'SIGKILL')` 杀整个进程组；pi-env daemon 同样杀进程组（pi-env docs/semantics.md:53-54）。真正缺的是**默认超时**，以及 `setsid`/`nohup &` 主动脱离进程组的进程（这些任何方案都杀不到，需要资源上限兜底）。
5. **远程机器列表在每次运行开始时进提示词**：每次拿 DM 或开始一次工单运行，`ensureMaxTurns` 都重算 `instructionsFor`（threads.ts:333、384-386；work.ts:272），其中同步 `loadEnvironments()` 读 YAML，并渲染整段 `<remote-environments>`（threads.ts:255-258）。不是每次模型请求都读（r1 更正，见 [review-response-r1.md](review-response-r1.md) R1-1）。配置一改，所有会话下一次运行的提示词都会变【事实】。

---

## 1. 现状【事实】

| 组件 | 位置 | 说明 |
|---|---|---|
| 配置 | `<data>/environments.yaml`（config.ts:40）；domain/environments.ts（372 行） | `id/name/description/host/port/user/identityFile/cwd/enabled`；全局，不分 Bot |
| 连接池 | runtime/environments-pool.ts（189 行） | 每个 env 一个 `sshConnection` 句柄，配置变化时重建；`probe` 用一次性 `connectSsh` |
| 主机密钥 | 同上 101-116 + routes/environments.ts | scan / accept / forget；`HostKeyChangedError` → 409 |
| 工具 | plugins/remote-tools.ts（385 行），插件 `remote-tools` alwaysOn（plugins/index.ts:42） | `remote_bash/read/write/edit/list_dir`；路径限定在 env.cwd 之下（`resolveRemotePath`） |
| 审批 | runtime/approvals.ts:220-222 | `remote_bash` 与本地 shell 同一套危险命令规则 |
| 提示词 | threads.ts:39-60、255-258 | 列出全部启用的机器 + “本地工具只在本机运行”等准则 |
| 本地执行环境 | platform.ts:421-434 | 恒为 `NodeExecutionEnv({cwd})`；cwd = Bot 工作区或 home（domain/store.ts:622-628） |

数据流：`模型 → remote_bash(machine, command) → resolveRemoteEnvironment（每次读 YAML）→ pool.getRemoteExecutionEnv → exec(stream) → 结果`。

---

## 2. 问题

### 2.1 体验

| # | 问题 | 证据 |
|---|---|---|
| E1 | **两套工具**：模型要在 `bash` 与 `remote_bash(machine=…)` 之间选择，每次带机器名；`grep/find/ls` 等本地工具没有远程版（只有 5 个） | remote-tools.ts 5 个工具；提示词第 55-58 行专门教模型区分 |
| E2 | **没有“这个 Bot 用哪台机器”**：机器全局共享，所有 Bot 看到所有机器；“dev Bot 默认在 dev-vps 上干活”只能写进人设 | `RemoteEnvironmentConfig` 无 bot 绑定；BotConfig 无 env 字段 |
| E3 | **自动信任主机密钥**：添加机器后点“测试连接”即写入 known_hosts，用户没看到指纹 | environments-pool.ts:139-149 |
| E4 | **长命令无反馈**：remote_bash 流式输出到 `api.output`，但超时为空时一直等（见 S1） | remote-tools.ts:66、74-86 |
| E5 | **技能/文件不跟着走**：技能脚本、`send_file` 产物都在服务器本地；远程上生成的文件要先读回来（R-d 之后用会话绑的执行环境的 `read`；R-e / D179 已删掉 `remote_read`） | 【推断】 |

### 2.2 性能与稳定

| # | 问题 | 证据 |
|---|---|---|
| S1 | **无默认超时**：本地 `bash`（pi-durable `createBashTool()` 无默认 timeout，`BashToolOptions` 只有 `commandPrefix/prepare`，tools/bash.d.ts:30-33）与 `remote_bash` 都可能永远等 | 【事实】；TODO.md:352-356 有一次实际事故记录（4 个残留 node 进程、load 11） |
| S2 | **脱离进程组的后代杀不掉**：`setsid`、双 fork 守护化的进程不在进程组内 | 【推断】；【待测：`bash -c 'setsid sleep 600 &'` 后 abort，`pgrep sleep`】 |
| S3 | **连接健康不可见**：池里句柄失效时只体现在下一次调用报错；UI 没有“在线/离线” | environments-pool.ts 无心跳【事实】 |
| S4 | 每次远程工具调用都 `loadEnvironments()` 读 YAML；每次运行开始重算 instructions 时也读一次 | remote-tools.ts:8；threads.ts:255【事实】；开销小【推断】，但提示词稳定性受影响 |
| S5 | 无单 Bot 资源上限（CPU/进程数） | TODO.md:368-371 |

### 2.3 可维护

| # | 问题 | 证据 |
|---|---|---|
| M1 | 自写了 `resolveRemotePath` 沙箱（含 Windows 盘符处理），而 `RemoteExecutionEnv` 的语义与 `NodeExecutionEnv` 一致——如果远程成为会话 env，路径约束应与本地共用一套（security 插件的 `isInside`，domain/security.ts:155） | remote-tools.ts:21-58 |
| M2 | 5 个 remote 工具与本地工具重复实现 read/write/edit 的参数与输出格式 | 【事实】 |

---

## 3. 目标设计

### 3.1 概念：Environment（执行环境）

```
Environment = { id, kind: 'local' | 'ssh', host…, cwd, enabled, hostKey: { fingerprints, acceptedAt, acceptedBy } }
Bot.defaultEnv?: envId           // 新：Bot 默认在哪台机器上干活（缺省 local）
Conversation.env?: envId         // 新：单个会话/工单可覆盖（派活时可指定）
```

- **pi-durable 映射**：`HarnessOptions.env(target)` 回调按 `conversation.env ?? bot.defaultEnv ?? 'local'` 返回 `NodeExecutionEnv` 或 `pool.getRemoteExecutionEnv(env)`。于是 `bash/read/write/edit/grep/find/ls` 全部在目标机器执行，**零新工具**。（pi-durable 的 `ExecutionEnv` 就是为此设计，pi-env README 首句：“an agent's tools run on another machine… while the Durable worker, its storage and credentials stay local”。）
- **`remote_*` 工具的去留**：保留 `remote_bash(machine, command)` 作为“临时去另一台机器看一眼”的逃生口（deferred，见 3.4），其余 4 个删除（read/write/edit/list_dir 由会话 env 覆盖）。决策 C5-1。
- 会话的环境写进 `app.thread` 文档（`env` 字段），UI 会话头部显示“🖥 dev-vps”，可切换（切换 = 下一轮生效）。

### 3.2 安全

- **主机密钥**：添加/探测时**默认不自动信任**；接口返回 `host_key_unknown` + 指纹，UI 展示指纹与“我已核对”按钮 → `accept`。保留 `autoAccept: true` 仅供 CLI 显式使用。
- **路径约束**：远程会话的 cwd 约束与本地一致，统一走 security 的 `isInside` 规则（policy 以 env 维度配置）。
- **审批标签**：所有在远程 env 执行的危险操作，审批卡片显示机器名（沿用 `[ssh:<id>]`）。

### 3.3 超时与资源

| 项 | 设计 |
|---|---|
| 默认超时 | 包装 `createBashTool()` 的注册对象，在执行前把缺省 `timeout` 填为设置值（默认 600 秒，`settings.tools.bashTimeoutSec`）；`remote_bash` 同。超时返回明确错误“超时 600s，已终止进程组”【事实（R-a 已实现）：`ToolRegistration.execute` 可包装，上游 `BashToolOptions` 只有 `commandPrefix`/`prepare`，包装 `execute` 是唯一入口；实现见 `src/plugins/tool-timeout.ts`、D136】 |
| 进程组 | 已由 pi-durable / pi-env 保证（见结论 4），不重复实现；在 TODO 里更正描述 |
| 脱组进程 | 本地：可选 `commandPrefix` 设置 `ulimit -u`（进程数）/`ulimit -t`（CPU 秒）；远程：文档建议在远端用 systemd 用户 slice 限额（运维侧，不进代码）。决策 C5-3 |
| 长时间无输出 | 与 01 的“工作项心跳”合并：工具输出、commit 都刷新 `last_activity_at`，超过 N 分钟推 DM 提醒（TODO.md:364-367 P1） |

### 3.4 提示词与工具暴露

- `<remote-environments>` 从每轮 `instructions` 移出：改为（a）会话头部一行“当前执行环境：dev-vps（/home/me/proj）”，只在建会话 / 切换环境时写入；（b）可用机器列表通过 `env_list` 工具按需获取。配合 pi-durable deferred tools，`remote_bash`、`env_list` 默认 deferred。
- 连接健康：`EnvironmentsPool` 暴露 `status(envId)`（最近一次成功时间、最近错误），UI 机器列表显示在线状态；**不做**后台心跳（避免无谓 SSH 连接），只在打开设置页时探测。

### 3.5 文件与技能跨机

- `send_file` 支持远程 env：从远程读取后投递（复用 `env.readFile`）。
- 技能：`skill_read` 返回内容（见 04 §3.4），远程执行时模型直接在远端写脚本运行。第一期不做目录同步。

---

## 4. 迁移步骤

| PR | 内容 | 数据迁移 | 回滚 | 生产影响 |
|---|---|---|---|---|
| R-a | 默认超时（bash/remote_bash）+ 设置项 + 明确错误文案；更正 TODO P0#2 描述（仓库里没有 `powershell` 工具，未新造）**已完成：分支 `fix/bash-default-timeout`，D136** | 无 | 回退 | 超过 10 分钟的命令会被杀——**需在发布说明里写明**，长任务应自己传 `timeout` |
| R-b | 主机密钥默认不自动信任 + UI 指纹确认 | 已信任的 known_hosts 不变 | 回退 | 新加机器多一步确认 **已完成：分支 `fix/hostkey-manual-trust`，D139（后端与最小 UI 同 PR，理由见下）** |
| R-c | `remote-environments` 移出每轮提示词 + `env_list` 工具 | 无 | 回退 | 提示词变短、更稳定 |
| R-d | `Bot.defaultEnv` / 会话 `env` + `env` 回调路由到 `RemoteExecutionEnv` + UI 会话头部 | `bot.yaml` 新可选字段；缺省 local，行为不变 | 回退后字段被忽略 | 新能力（opt-in） |
| R-e | 删除 `remote_read/write/edit/list_dir`，`remote_bash` 改 deferred **已完成：PR #231，D179** | 无 | 回退 | 工具集变化（模型提示词）；快照零 diff |
| R-f | `send_file` 远程源 + 连接状态 UI | 无 | 回退 | 新能力 |
| R-g | 资源上限（`commandPrefix` ulimit，可配，默认关） | 无 | 关闭 | 无 |

依赖：R-a、R-b 为 Phase 0；R-c 依赖 04/02 的“提示词稳定”统一方案；R-d 是 Phase 3 的主项，R-e 依赖 R-d 稳定一个版本。

**R-b 有意把后端与 UI 合成一个 PR**（07 §3 原本拆成 R-b / W-r1 两个）：只上后端会让「添加机器 → 测试连接」在 W-r1 落地前变成死路——用户看到 409 却没有任何入口接受指纹。因此 R-b 的最小指纹确认 UI 与后端同 PR 交付；W-r1 剩余的美化（在线状态、会话环境切换）仍按 07 的后续排期。

---

## 5. 风险与取舍

1. **远程作为会话 env 后，“本地工具在本机”这一心智被打破**：靠 UI 头部与提示词一行明示当前环境；`send_file`、记忆、技能文件仍在服务器本地——在工具描述里写清“文件类工具作用于当前执行环境”。
2. **SSH 断线时整个会话的工具都失败**：`sshConnection` 失败后下次重试（pi-env 语义）；工具错误要带“机器 dev-vps 不可达”的明确文案；可一键切回 local。
3. **长连接数**：每个 env 一个连接，多会话共享（现状如此）；`RemoteExecutionEnv` 的并发上限【待测：同一连接并发 10 个 exec 的表现】。
4. **默认超时会误杀合法长任务**（编译、数据处理）：默认 10 分钟 + 可配 + 错误文案提示“需要更长请传 timeout”。
5. **不做**：Docker/容器 env、多跳跳板机、远程桌面。

---

## 6. 验收标准

| 项 | 标准 | 测试 |
|---|---|---|
| 默认超时 | `bash` 不传 timeout 执行 `sleep 99999`，设置 2 秒时 ≈2 秒返回错误，且 `pgrep -f 'sleep 99999'` 为空 | `test/bash-timeout.test.ts`（本地 env，临时目录） |
| 进程组 | `bash -c 'sleep 600 & sleep 600'` 中止后两个 sleep 都消失（回归保护上游行为） | 同上 |
| 主机密钥 | 未知主机 probe 返回 409 `host_key_unknown` 含指纹；未调用 accept 前 known_hosts 不变；accept 后写入并记录指纹与时间；已信任主机不弹确认；密钥变化仍 409 | `test/environments-hostkey.test.ts`（mock `doConnectSsh` / `scanHostKey`，已有 protected 钩子） |
| 会话 env | Bot.defaultEnv=mock-remote 时 `bash` 走 RemoteExecutionEnv（注入假 Connection） | `test/env-routing.test.ts` |
| 提示词 | 修改 environments.yaml 后，已存在会话的 instructions 不变 | `test/prompt-stability.test.ts`（与 02/04 共用） |
| 不回退本机 | 远程不可达时工具报错，绝不在本机执行（保留现有“Never falls back”保证） | 现有 remote 测试 |
