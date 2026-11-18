# ChatGPT 订阅（direct 浏览器授权与 Codex legacy）与 API key 共存

**可用范围：** 同一实例可以同时持有三种 OpenAI 侧连接，彼此不覆盖：

| 连接 | 应用身份 → 原生 provider | 凭据位置 | 入口 |
| --- | --- | --- | --- |
| ChatGPT 订阅（direct） | `chatgpt-subscription` → 原生 `openai`（独立 runtime） | `<data>/model-runtime/direct/auth.json` | 设置页「订阅与账号授权 → ChatGPT 订阅（浏览器直连）」 |
| OpenAI Codex（设备登录） | `openai-codex`（`@earendil-works/pi-ai` 原生） | `<data>/model-runtime/auth.json` | 设置页「订阅与账号授权 → OpenAI Codex」设备验证码登录 |
| OpenAI API key | `openai` | `<data>/model-runtime/auth.json` / `models.json` | 下方「API Key 厂商与自定义端点」厂商卡 |

direct 授权自 #421 起在产品里可用；它不再是「隐藏且拒绝启动」的状态，也不是旧自定义订阅部署的自动迁移或生产切换许可。真实账号的套餐、额度与账单仍由 OpenAI 决定，本仓库不作承诺。

## 纠正此前准备树的结论

本文件旧版的两条结论**都已被取代**：

1. 「必须等待 SDK fork/别名才能共存」——`@earendil-works/pi-ai/providers/openai-codex` 已提供独立的原生 provider，`providers/all` 默认注册它；不需要改写 `model.provider`、双 runtime 或私有补丁。
2. 「direct `openai` OAuth 在此 HTTP 产品入口隐藏且拒绝启动」——#421 恢复了 direct ChatGPT 浏览器授权。现在的边界是：`src/routes/provider-auth.ts` 仍然只对**裸 `openai`** 关闭 OAuth（`p.id !== 'openai'` 的过滤，避免同一厂商两个 OAuth 入口），direct 授权走独立应用身份 `chatgpt-subscription`，其 OAuth 元数据来自原生 `openai` provider。

当前 SDK 仍未提供的 direct 无监听回调被确认为真实限制：浏览器授权需要服务器 1455 回调端口，粘贴完整回调地址也不能绕过占用。

协调与独立证据背景：
https://github.com/xggaxlc/pi-bot/pull/412#issuecomment-6967741778

## 身份、目录与费用

一个实例的 `ModelRuntime` 通过 `connectModels()` 门面同时暴露 base 原生 provider 与 `chatgpt-subscription`。Bot/线程按完整 `(provider, modelId)` 选择，不使用可变全局 runtime，不修改 SDK 的模型身份。所有 Bot 共享实例凭据，不是浏览器私有账号或多租户隔离。

direct 账号目录：

- 来源 `https://api.openai.com/v1/models`，只带 SDK 解析出的 direct 凭据（`Bearer <access token>`），走既有 DNS 钉扎 guard、零跳转、有界响应与超时；key 风格的 `data[]` 不被当作本账号契约。
- 只有 ID 在原生目录里有精确 `openai-responses` 元数据的条目才可运行；其余条目只展示**精确 ID + 能力未知（暂不可选）**，不猜思考档位、窗口、输出上限或成本。
- 目录只存内存。刷新失败保留同一连接的上一份目录并标 `stale`；**登录成功后才替换目录**，登录中途取消/失败保留原账号目录（否则卡片会「已连接但没有模型 chips」）。
- 退出或登录成功换号会清空账号目录；登出不会回滚已写入的凭据以外的任何东西。

Codex legacy 目录只取 SDK provider 的权威静态清单：`gpt-5.6-luna`、`gpt-5.6-sol`、`gpt-5.6-terra`、`gpt-6-astra`、`gpt-6-luna`、`gpt-6-sol`、`gpt-6.1-sol`、`gpt-6.1-terra`。可复核来源：`pi-ai/dist/providers/openai-codex.models.js` 与 `openaiCodexProvider().getModels()`。这些是 SDK 元数据/估算，**不代表账号权限、套餐上限、实际收费或免费承诺**。

## 登录与退出

设置页「模型厂商与配置」分为三个清晰分区，职责不重叠：

- **订阅账号（`ProviderAccounts` + `SubscriptionAuthGrid`）**：
  - 默认只展示**已连接**的订阅账号卡片（无连接时仅显示一行引导与「连接订阅账号」按钮，不铺开 9 张空卡片）；
  - 点击「连接订阅账号」展开选择器，列出全部 `pi-ai` 原生支持的 OAuth / 订阅登录方式：`chatgpt-subscription`（浏览器直连）、`anthropic`（Claude Pro/Max）、`openai-codex`（设备码登录，无需 1455 端口）、`github-copilot`、`kimi-coding`、`xai`、`meta`、`openrouter`、`radius`，复用同一套 `providerAuth` 状态机，不再混入 30+ 个纯 API Key 厂商；`openai` 不在该网格重复出现。
- **API Key 厂商与自定义端点（`ProvidersTab` + `EditProviderModal`）**：官方预设（过滤掉纯 OAuth 的 `openai-codex`）与自定义兼容端点（Ollama / vLLM / OneAPI 等），保留厂商级「刷新模型」、连通测试、以及未知能力模型的核实编辑；页顶提供统一「同步最新模型」动作（强制同步 `pi.dev` 最新在线模型并重读本地配置）。
- **聊天菜单显示模型（`ModelVisibilitySettings`）**：收拢于底部，过滤聊天模型选择器展示项。

无密码局域网与 Bearer 模式不能管理账号：卡片只显示提示、折叠区整块不渲染，普通聊天行为不变。

`ModelManager.login()` 仅对原生 `openai-codex` 的 SDK `select` 提示选择 `device_code`；其余未知交互直接失败，不回落 browser/callback 方式。Codex 设备登录不创建 callback listener，无 1455 端口要求；direct 浏览器授权反之必须有 1455 回调端口，占用时以 `callback_port_unavailable` 明确报错并提示重试，粘贴回调不能绕过。

交互仅存服务端临时 capability 与前端组件内存；不进入会话、localStorage、sessionStorage、URL、SSE、日志或持久快照。`device_code` 事件经运行时字段白名单投影，只保留 `type`、`userCode` 和 `verificationUri`，后两者只在 owner 校验的 `no-store` 响应中展示；额外注入的 `deviceAuthId`、`device_code`、轮询/换 token 秘密全部丢弃。验证码是用户展示码，不是服务器轮询秘密。官方链接必须 HTTPS、无 URL 凭据，用户显式点击，禁 opener/referrer。

敏感入口仅允许启用访问密码后的独立浏览器会话；status/answer/cancel 的跨浏览器访问均 404；浏览器会话撤销/过期终止交互。

取消/过期立即清交互、abort 原生登录，但保持运行时串行队列直到凭据操作与目录同步真正 settle；HTTP `settled` 将此屏障显式传给 UI。卸载发送 keepalive cancel；start 在卸载后才返回也会取消新句柄。断网关闭页面只能尽力取消，服务端最长五分钟结束交互；取消不会回滚已写入凭据，需显式退出。网络失败保留取消句柄供重试，已撤销/替换的句柄在前端过期，不无限轮询。结束与退出后重新读取凭据元数据/模型目录，不保留旧设备码或答案。

## 失效与健康状态

发送前按 **有效线程 agent.model** 检查订阅凭据（`chatgpt-subscription` 与 `openai-codex` 都走这条检查），由 SDK 执行锁定刷新；缺登录、刷新失败、未知 Codex 模型和旧 `chatgpt-subscription` 引用返回 409 `subscription_unavailable`，不提交用户消息，不静默改为 key/default 模型。该 409 的文案指向当下可执行的动作——**重新连接 ChatGPT 订阅并刷新模型目录**——不再指向已不存在的 Codex 登录入口或旧引用迁移。请求中途的 401/网络错误由真实 SDK/Harness 作为模型失败结算，不伪装成同步 409。

订阅 Bot 的自动备用模型切换禁用，即使配置了 API-key fallback 且遇到网络错误也不得偷偷改变计费连接；手动选择另一模型仍是显式用户行为。刷新并发锁和独立 credential namespace 由原生 SDK 负责。

`/health.subscription.preflight` 仅是内存中的最近一次发送前凭据检查：`unchecked` / `ready` / `unavailable`，**不是远端账号或推理连通探测**。health 不触发 OAuth、不读出凭据/账号 id；unavailable 时 `status=degraded`，普通 `/health` 仍 200，deep 才 503，其他 API/LAN 服务不受影响。登录/退出后重置为 unchecked。请求中途的 401 仍应从失败轮次查看，不把先前 preflight ready 当作请求成功。

## 旧部署迁移：刻意不自动执行

旧 `chatgpt-subscription/<slug>` 的 Bot、默认模型引用均保留身份并 fail closed；不会因 SDK 目录缺项而回退到付费/default 模型。没有自动改写、删除旧凭据、复制生产数据或删除旧分支。

真实迁移仍需用户另行授权与账号验收：先按运维流程备份（数据库用 `VACUUM INTO`），重新授权；逐项核对旧 slug 到现有模型的明确映射，不支持的项列出而非换个近似模型；两只 Bot 分别使用 key/订阅发送并验证刷新/退出；确认范围后再由独立运维者升级。

## 可复核验收

所有门禁使用 `scripts/with-test-isolation.mjs` 允许列表隔离 HOME/data/agent/tmp，Node 26.13.0、`PI_BOT_TEST=1`、`PI_OFFLINE=1`，不继承生产 PI/socket/SSH/API keys。仅隔离夹具中的假密码/假凭据；真实 SDK，OAuth/推理网络全部 mock allowlist，不访问旧 broker。

```bash
node scripts/with-test-isolation.mjs npm run check
node scripts/with-test-isolation.mjs npm run test:empty-home
node scripts/with-test-isolation.mjs npm run prompt:snapshot
node scripts/with-test-isolation.mjs node node_modules/tsx/dist/cli.mjs --test \
  test/direct-http.test.ts test/direct-models.test.ts test/subscription-coexist.test.ts \
  test/provider-auth-http.test.ts test/auth-session.test.ts test/auth-interaction.test.ts \
  test/web-provider-auth.test.ts
```

- `test/direct-http.test.ts`：1455 端口冲突重试、取消、两 Bot 并发 Harness（direct 与 key 共用实例不串流）、刷新、401 隔离、登出不碰 key；已连接账号再点「重新登录」后取消，旧目录原样保留。
- `test/direct-models.test.ts`：账号目录发现、原生路由、未知能力不可选、stale 保留、登出隔离。
- `test/subscription-coexist.test.ts`：真实访问密码登录、原生 SDK key/设备登录 HTTP、目录、两 Bot 并发 Harness/SSE、独立 Authorization/account header、一次并发刷新、双向退出、订阅 401、断网不切备用 key、失败刷新 409（含新文案断言）、health 与旧引用拒绝。
- `test/web-provider-auth.test.ts`：统一订阅选择器（`SubscriptionAuthGrid`）只列 OAuth/订阅厂商（`openai` / `chatgpt-subscription` 不进选择器，纯 API Key 厂商也不进）、状态与按钮、运行中全禁用；无密码与 Bearer 模式下整块订阅区不渲染且无按钮；`oauthAuthProviders()` 的过滤与排序另有独立断言。（#423 之前这一条断言的是「其他厂商授权」折叠区。）

#421 的隔离 Chrome/mock 服务器手验覆盖：访问密码登录、键盘输入 key、direct 成功/失败、元数据与目录刷新、离线取消失败后恢复网络重试、设置卸载取消后可再登录。授权区在 #422 那轮补丁里用隔离 Chrome 在 180 / 390 / 1280 三档宽度复验：订阅卡 + 「其他厂商授权」折叠区（默认收起、可展开、6 条厂商状态与按钮正确），三档 DOM 横向溢出均为零。均为桌面 Chrome 的窄屏等效布局，不声称真实 iOS Safari 验收。

实际负对照（逐项临时移除后失败，均恢复）：

1. 把 `oauthAuthProviders()` 的 OAuth 过滤放宽成不过滤：纯 API Key 厂商（夹具里的 `deepseek`）混进订阅选择器，`web-provider-auth` 红。
2. 从 `ProviderAccounts` 里去掉 `<SubscriptionAuthGrid` 渲染：面板里再无通用授权入口，前端用例的接线断言红。
3. 把 direct `clear()` 放回登录开始时：取消重新登录后目录变 `empty`、chips 丢失，`direct-http` 红。
4. 把 409 文案改回「检查 Codex 登录或旧模型引用的迁移」：`subscription-coexist` 红。
