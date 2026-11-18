# Codex订阅（SDK legacy）与 API key 共存

**可用范围：** 复用锁定的 `@earendil-works/pi-ai@1.5.0` 原生 `openai-codex` provider，设备登录、模型选择、推理、刷新、取消与退出形成完整链路；与 `openai` API key 共存。不是 direct ChatGPT 登录，也不是旧自定义订阅部署的自动迁移或生产切换许可。真实账号尚未验收。

## 纠正此前准备树的结论

本文件旧版“必须等待 SDK fork/别名才能共存、设备码暂不展示”的结论**已被取代**。`openaiProvider()` 确实只存一份凭据，但公开的 `@earendil-works/pi-ai/providers/openai-codex` 已提供独立的原生 provider，`providers/all` 默认注册它。不是改写 `model.provider`，也不需要双 runtime、复制 OAuth、私有依赖补丁或旧 broker。

此前的 UI 准备提交安全保留；失败开发轮留下的 device event 白名单、同步完成标志等改动已接续。未采纳未经用户同意的 OpenAI 订阅/API key 二选一方案；direct `openai` OAuth 在此 HTTP 产品入口隐藏且拒绝启动，不会默认替代已有两条连接。当前 SDK 未提供的 direct 无监听回调与动态账号目录是另一范围，不阻塞这条明确标注 legacy 的原生 Codex 路径。

协调与独立证据背景：
https://github.com/xggaxlc/pi-bot/pull/412#issuecomment-6967741778

## 身份、目录与费用

| 连接 | SDK provider / credential key | API | 入口 |
| --- | --- | --- | --- |
| OpenAI API key | `openai` | SDK 原生 OpenAI API | 手动输入 key |
| Codex订阅（SDK legacy） | `openai-codex` | `openai-codex-responses` | SDK 原生设备登录 |

Codex 使用 `https://chatgpt.com/backend-api/codex/responses`，不是 direct ChatGPT grant/endpoint。一个实例的 `ModelRuntime` 与 `auth.json` 同时保存两份原生凭据；Bot/线程按完整 `(provider, modelId)` 选择，不使用可变全局 runtime，不修改 SDK 的模型身份。所有 Bot 共享实例凭据，不是浏览器私有账号或多租户隔离。

目录只取 SDK provider 的权威静态清单；不从旧账号目录搬运全部 slug、不自行猜窗口或成本。1.5.0 的原生 `openai-codex` 清单为：

- `gpt-5.6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`
- `gpt-6-astra`, `gpt-6-luna`, `gpt-6-sol`
- `gpt-6.1-sol`, `gpt-6.1-terra`

可复核来源：`pi-ai/dist/providers/openai-codex.models.js` 与 `openaiCodexProvider().getModels()`。窗口、token 上限与费用元数据沿用该清单，不新增应用侧数值表；这些是 SDK 元数据/估算，**不代表账号权限、套餐上限、实际收费或免费承诺**。未知数据不补猜值。登录成功后 authenticated catalog 增加该 provider，退出后清除；显式配置的其他模型照常保留。

## 登录与退出

模型厂商设置中优先显示 Codex 和 OpenAI API key，其他通用厂商折叠。显示是否保存实例 OAuth/key 凭据（不代表远端账号验证）。同厂商重新登录需确认覆盖影响，退出需确认；不同厂商互不退出。

`ModelManager.login()` 仅对原生 `openai-codex` 的 SDK `select` 提示选择 `device_code`；其余未知交互直接失败，不回落 browser/callback 方式。SDK 负责生成/轮询/换 token/刷新。设备登录不创建 callback listener，无 1455 端口要求。

交互仅存服务端临时 capability 与前端组件内存；不进入会话、localStorage、sessionStorage、URL、SSE、日志或持久快照。`device_code` 事件经运行时字段白名单投影，只保留 `type`、`userCode` 和 `verificationUri`，后两者只在 owner 校验的 `no-store` 响应中展示；额外注入的 `deviceAuthId`、`device_code`、轮询/换 token 秘密全部丢弃。验证码是用户展示码，不是服务器轮询秘密。官方链接必须 HTTPS、无 URL 凭据，用户显式点击，禁 opener/referrer。

敏感入口仅允许启用访问密码后的独立浏览器会话；无密码 LAN 与 Bearer 均拒绝账号管理，普通聊天行为不变。status/answer/cancel 的跨浏览器访问均 404；浏览器会话撤销/过期终止交互。

取消/过期立即清交互、abort 原生登录，但保持运行时串行队列直到凭据操作与目录同步真正 settle；HTTP `settled` 将此屏障显式传给 UI。卸载发送 keepalive cancel；start 在卸载后才返回也会取消新句柄。断网关闭页面只能尽力取消，服务端最长五分钟结束交互；取消不会回滚已写入凭据，需显式退出。网络失败保留取消句柄供重试，已撤销/替换的句柄在前端过期，不无限轮询。结束与退出后重新读取凭据元数据/模型目录，不保留旧设备码或答案。

## 失效与健康状态

发送前按 **有效线程 agent.model** 检查订阅凭据，由 SDK 执行锁定刷新；缺登录、刷新失败、未知 Codex 模型和旧 `chatgpt-subscription` 引用返回 409 `subscription_unavailable`，不提交用户消息，不静默改为 key/default 模型。请求中途的 401/网络错误由真实 SDK/Harness 作为模型失败结算，不伪装成同步 409。

订阅 Bot 的自动备用模型切换禁用，即使配置了 API-key fallback 且遇到网络错误也不得偷偷改变计费连接；手动选择另一模型仍是显式用户行为。刷新并发锁和独立 credential namespace 由原生 SDK 负责。

`/health.subscription.preflight` 仅是内存中的最近一次发送前凭据检查：`unchecked` / `ready` / `unavailable`，**不是远端账号或推理连通探测**。health 不触发 OAuth、不读出凭据/账号 id；unavailable 时 `status=degraded`，普通 `/health` 仍 200，deep 才 503，其他 API/LAN 服务不受影响。登录/退出后重置为 unchecked。请求中途的 401 仍应从失败轮次查看，不把先前 preflight ready 当作请求成功。

## 旧部署迁移：刻意不自动执行

旧 `chatgpt-subscription/<slug>` 的 Bot、默认模型引用均保留身份并 fail closed；不会因 SDK 目录缺项而回退到付费/default 模型。没有自动改写、删除旧凭据、复制生产数据或删除旧分支。

真实迁移仍需用户另行授权与账号验收：先按运维流程备份（数据库用 `VACUUM INTO`），重新设备登录；逐项核对旧 slug 到 SDK 模型的明确映射，不支持的项列出而非换个近似模型；两只 Bot 分别使用 key/订阅发送并验证刷新/退出；确认范围后再由独立运维者升级。当前 PR **不能宣称旧生产可直接迁移**。

## 可复核验收

所有门禁使用 `scripts/with-test-isolation.mjs` 允许列表隔离 HOME/data/agent/tmp，Node 26.13.0、`PI_BOT_TEST=1`、`PI_OFFLINE=1`，不继承生产 PI/socket/SSH/API keys。仅隔离夹具中的假密码/假凭据；真实 SDK，OAuth/推理网络全部 mock allowlist，不访问旧 broker。

```bash
node scripts/with-test-isolation.mjs npm run check
node scripts/with-test-isolation.mjs npm run test:empty-home
node scripts/with-test-isolation.mjs npm run prompt:snapshot
node scripts/with-test-isolation.mjs node node_modules/tsx/dist/cli.mjs --test \
  test/subscription-coexist.test.ts test/provider-auth-http.test.ts \
  test/auth-session.test.ts test/auth-interaction.test.ts test/web-provider-auth.test.ts
```

`test/subscription-coexist.test.ts` 走真实访问密码登录、原生 SDK key/设备登录 HTTP、目录、两 Bot 并发 Harness/SSE、独立 Authorization/account header、一次并发刷新、双向退出、订阅 401、断网不切备用 key、失败刷新 409、health 与旧引用拒绝。测试将 callback createServer 设为抛错，阻止真实 WebSocket 并验证 SDK SSE fallback；拒绝所有未列入的 fetch 端点。HTTP/历史/health 扫描无假秘密、账号 id 或用户设备码外泄（用户设备码仅 owner 交互可见）。

真实隔离 Chrome/mock 服务器手验：访问密码登录、键盘输入 key、Codex 成功/失败、元数据与目录刷新、离线取消失败后恢复网络重试、设置卸载取消后可再登录；1280px 桌面与 390×844 深浅色截图，390px DOM 横向溢出为零。仅桌面 Chrome 的窄屏等效布局，不声称真实 iOS Safari 验收。截图/日志留在任务 worktree 的 `scratch/coexist-*`、`scratch/codex-*`，不含真实用户数据，不提交运行数据。

实际负对照（逐项临时移除后失败，均恢复）：

1. 去掉 HTTP owner 匹配：跨浏览器返回 200 而非 404，测试红。
2. 去掉设备事件字段白名单：HTTP 捕获注入的假轮询秘密，测试红。
3. 仅跳过失败分支清理：失败快照残留设备码，测试红。
4. 去掉订阅不切备用的 guard：真实 Harness 下一轮调用 API-key provider，被凭据/计费隔离断言捕获，测试红。

最终门禁数字与提交/PR 见 PR 的验收章节；不得把 mock/浏览器夹具结果当成真实账号、套餐或生产迁移验收。
