# 订阅授权集成：收口契约（尚未达到部署验收）

当前分支是完整功能的准备树，不是可用订阅的交付声明，也不能据此将仍依赖订阅的部署切到 master。HTTP 基线是已合入的 #412；后续保持一个 base=master 的完整 PR，不继续 stack。

## 已有前端接线

模型厂商设置中区分账号登录与 API key，通过现有 `api()` 调用 `/api/provider-auth/*`。交互只留组件内存，不进入会话、localStorage、sessionStorage、URL、日志或快照。输入使用不自动补全的隐蔽输入；每个 stepId 重挂载清空答案。外部授权链接仅 HTTPS、无 URL 凭据，用户显式点击，新窗口禁 opener/referrer。状态轮询仅在设置展开且页面可见时运行。

无访问密码模式不显示操作按钮；服务器拒绝的 Bearer/无独立浏览器会话显示禁用解释，不影响普通聊天。当前实例的账号凭据供所有 Bot 共用，不是浏览器私有账号，也不是多租户隔离。每个 provider 只有一种凭据，覆盖风险必须确认；这不是解决订阅/API key 独立命名空间的替代方案。

设置卸载会尽力发送 keepalive cancel，start 在卸载后才返回也必须取消新句柄。断网、浏览器强退不能保证取消到达；服务端五分钟超时只终止交互，不回滚已落盘凭据。取消失败保留句柄，允许显式重试。成功、失败、取消、过期后清掉旧输入/交互；后续必须核查目录同步已结束，不能用 UI 提前刷新代替服务端串行落盘屏障。

`device_code` 事件在 SDK 类型中只有可展示的 `userCode` 与 verificationUri，不包含服务器轮询秘密。维护侧“device code 不进响应体”的语义尚未确认，因此本准备树不展示任何设备码，明确提示取消。不能将这种受限行为当成设备登录已经支持。

## 实际底座缺口与最小变更契约

锁定并安装 `@earendil-works/pi-ai@1.5.0`；在独立 worktree `npm ci` 后直接检查发布的 d.ts 和实现。另外 `npm view @earendil-works/pi-ai version` 返回 **1.5.2**，已 `npm pack @earendil-works/pi-ai@1.5.2` 并解包复核：LoginOptions、openaiProvider 签名及必起 1455/无 fetchModels 的行为均未改变；不盲等也不为无关版本更新 lock。

| 必要能力 | 当前实际接口/实现 | 最小接受契约及验收 |
| --- | --- | --- |
| 无监听的 LAN manual callback | `auth/types.d.ts` 的 LoginOptions 只有 getDeviceId/agentName；`auth/oauth/openai-chatgpt.js` 在发 URL 前调用 startCallbackServer；占用 1455 就失败 | SDK LoginOptions 增明确 manual 模式，绝不调用 listen；仍由 SDK 生成 PKCE、校验完整 origin/path/state/client_id、交换和刷新 token。mock listen 一旦被调用即失败；busy-port 用例不访问真实 1455 |
| API key 与订阅独立命名空间 | `providers/openai.d.ts` 的 openaiProvider() 无参数；CredentialStore 注释及实现都是每 provider 一个 type-tagged credential | 官方 factory/alias 同时改变 provider id、所有模型归属、凭据、ModelsStore 和请求路由；两个别名并存，登出订阅不触碰 API key；不允许仅改 model.provider，不允许缺订阅时悄悄退 API key |
| 当前账号目录 | 通用 `Provider.refreshModels`/createProvider.fetchModels 已存在，但内置 openai factory 只有静态 OPENAI_MODELS/filterAllModels，没有账号 fetch | fork 指明受支持账号 list 来源、visibility=list、unknown context/cost 的表示；SDK 发布目录，Bot 不猜模型窗口/成本、不造 OAuth 协议/目录缓存；失败取消/登出后目录无陈旧认证项 |

协调请求（只发一次，不重复上游现有 Issue）：
https://github.com/xggaxlc/pi-bot/pull/412#issuecomment-6967233173

请求明确 fork 维护者负责发布版本/commit，或批准在其 fork 上提出同一补丁并给仓库与范围；否则确认当前不能替换保留订阅的部署。没有批准不发布依赖包，也不绕过底座 CONTRIBUTING 对提 PR 的批准要求。

## 本准备树验证（不是完整订阅验收）

全部命令经 `scripts/with-test-isolation.mjs` 允许列表隔离 HOME/data/agent/tmp，Node 26.13.0、PI_BOT_TEST=1/PI_OFFLINE=1，不继承生产 PI/socket/SSH/API key，网络 OAuth 全 mock。

- `npm run check`：2189/2189，前后端类型、web 构建、部署事实、rg、lint 全绿，lint 0 warnings/errors。
- `npm run test:empty-home`：2189/2189。
- `npm run prompt:snapshot`：5 个场景一致，无更新。
- 11 个新增前端测试，包含真实 SSR 控件/密码禁用/链接过滤和 mock API 状态机；加已有真实 runtime+mock provider HTTP 测试的聚焦运行合计 12/12。
- 实际负对照：临时去掉卸载后 start 取消保护，用例 FAIL（缺少 cancel）；临时去掉链接 scheme/凭据保护，用例 FAIL（javascript URL 非 undefined）。均恢复后完整门禁通过。
- 另在 scratch 解包的 **1.5.2** 上准备四处最小 manual callback 变更，未改安装依赖、未发布。SDK 原有 PKCE/state/origin/path/client_id/token exchange 复用；禁止 Server.listen 的 mock 证明成功交换、错误回调拒绝、默认 busy listener 行为不变，3/3。实际移除 manual 分支后 3/3 变红，再恢复为 3/3。此 proof 不等于别名/账号目录已解决。
- 尚无浏览器 E2E、深浅主题/iOS 截图、真实账号、发送 409/health 负对照验收；不得把 SSR/mock 测试当作这些已完成。

## 完整 PR 合入前尚须完成的门槛

- 将 fork 支持版本锁入依赖，在同一分支完成别名、manual 模式、账号目录的真实 SDK mock 联调；不能仅凭通用 UI 测试称订阅可用。
- 发送阶段订阅失联返回 409，不回落其他 credential；health 降级但普通 API、LAN 可用。
- 登录成功/失败/取消直到凭据队列和目录同步全部结束；真正网络离线与页面卸载的取消仅尽力，文案一致。
- owner 跨浏览器 status/answer/cancel 均 404，访问密码真实注册登录，不手写 Cookie。凭据、答案、秘密 device code 在 HTTP/日志/快照负向扫描为零；device user_code 规则需维护者确认。
- mock 浏览器完整操作、深浅色、窄屏/iOS 等效布局、键盘操作和无数据截图；本准备树尚无浏览器验收截图。
- 登录/登出、owner、安全投影、失联 fail-closed 的实际移除保护负对照，最终树 check、empty-home、prompt:snapshot 全量数字。
- 真实账号仅安全交接验收，不在聊天收集 token，也不读取现有部署凭据。已登录实例切换可能需要重新登录，备份与部署由运维者在明确授权后执行。
