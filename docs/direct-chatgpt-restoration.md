# Direct ChatGPT 订阅恢复（已合入 master）

本文件记录 direct ChatGPT 浏览器授权的恢复与其后续补齐。**已不是候选**：#421（`aa3be1a`）把 direct 授权、单卡账号目录与「设置页不再暴露 Codex 设备登录」一起合入 master，随后的补丁 PR 补回了它顺手删掉的「其他厂商授权」入口、过期的架构文档与 409 文案。

## 已实现

- 独立的原生 `openai` ModelRuntime 承载 direct OAuth；既有的 API-key runtime/配置不变。SDK 负责浏览器 PKCE/state、回调校验、换 token、锁定刷新与凭据存储，不复制 OAuth、不引入 broker、不补丁依赖、不私有 import。
- 稳定应用身份 `chatgpt-subscription` 在进入原生 SDK 查表前解码；原生 provider 仍是 `openai`，推理保留账号模型的精确 ID。Models 门面显式分发 list/type/auth/stream/complete/deferred/image/classifier 操作，没有可变全局连接选择器，并保留应用需要的 ModelRuntime 方法。凭据落在 `<data>/model-runtime/direct/auth.json`。
- 账号目录用既有的 direct 资源契约（`https://api.openai.com/v1/models`，`models[].slug`），只带 SDK 解析出的 direct 凭据，走既有 DNS 钉扎 guard、零跳转、有界响应与超时。失败保留同一连接的上一份目录并标 stale；**登录成功后才替换目录**，登录中途取消或失败保留原账号目录（否则卡片会「已连接但没有模型 chips」）。登出清空账号目录。
- 只有原生目录里具备精确 Responses 元数据的 ID 可运行；其余发现到的 ID 显示为**能力未知 / 暂不可选**，不猜思考档位、窗口、输出上限或成本，不做近似 ID 匹配。
- （**#421–#422 形态，已被 #423 取代**）设置页是「ChatGPT 订阅」单卡（状态、账号模型 chips、重新登录/更换账号/真实刷新/断开连接）加一个「其他厂商授权」折叠区：只列没有专属入口的厂商（`anthropic`、`github-copilot`、`openrouter`、`xai`、`azure`、`amazon-bedrock` 等），每项显示 provider 名、`未连接` / `已连接（账号授权）` / `已连接（API key）` 与登录/登出按钮，复用同一套 `providerAuth` 状态机。`openai`、`openai-codex`、`chatgpt-subscription` 不出现在折叠区，避免同一授权两个入口。API key 仍在各自的厂商卡里配置，保留厂商级「刷新模型」。
- **#423 起的形态**：设置页分「订阅账号」「API Key 厂商与自定义端点」「聊天菜单显示模型」三段。订阅账号默认只显示已连接账号（无连接时只有一行引导 + 「连接订阅账号」），展开后是统一选择器，列出 pi-ai 原生支持的 OAuth / 订阅登录：`chatgpt-subscription`（浏览器直连）、`anthropic`（Claude Pro/Max）、`openai-codex`（设备码）、`github-copilot`、`kimi-coding`、`xai`、`meta`、`openrouter`、`radius`。纯 API Key 厂商（含 `azure`、`amazon-bedrock`）不再出现在授权区；`openai` 仍只在下方 API Key 厂商列表里，避免同一授权两个入口。
- Codex 设备登录：#423 起在订阅选择器里重新有独立入口「OpenAI Codex」（设备码，无需 1455 端口）；HTTP 授权接口照旧接受该 provider，已写入的 `openai-codex` 凭据与 `openai-codex/*` 模型继续可用。
- 无密码局域网与 Bearer 模式不能管理账号：订阅区只显示提示、选择器整块不渲染，普通聊天行为不变。
- 409 `subscription_unavailable` 的文案指向当下可执行的动作：重新连接 ChatGPT 订阅并刷新模型目录（不再提「检查 Codex 登录或旧模型引用迁移」）。
- 断开后即使已持有模型引用也不再派发请求；绝不回退到 API key。旧的 legacy 凭据不会被自动撤销、读取迁移或改写。

## 范围与遗留限制

1. HTTP 侧有真实 Bot Harness 的 direct/key 并发测试，以及 mock 回调的原生浏览器授权：端口冲突重试、取消、刷新、401 隔离与登出；重新登录后取消保留旧目录也在 HTTP 集成里覆盖。
2. 新出现的未知模型（包括任何用户提到的具体新模型）不宣称可用，只以精确 ID 展示并标注能力未知。既有 SDK 模型配置保留，未加通用能力编辑器；不把 32k/4096/免费 之类默认值当作厂商事实。
3. 目录仍在内存，启动/重载会异步刷新并在同步后更新选择器；失败标 stale/unavailable，不当成成功缓存。账号邮箱不从 token 里解码（SDK `CredentialInfo` 只有 provider/type），卡片只说「已连接账号」。
4. SDK 的 direct 浏览器授权需要服务器 1455 回调端口；粘贴完整回调只是 SDK 已有的竞态，不是免监听方案。端口占用的原因与重试指引通过安全 error-code 投影给出，HTTP 集成覆盖「端口冲突 → 取消 → 成功后重试」。
5. OpenAI 官网的授权应用命名/额度控制与真实账号兼容性未验收。`agentName: pi-bot` 只是 SDK 支持的展示提示，不是复用旧应用私有注册的授权。
6. direct 目录形状来自旧 direct 应用的契约与匹配的 SDK 资源/scope；没有发起真实账号请求。应用目录适配仍需维护者在 #415 语境下认可。
7. 取消发生在目录网络阶段时仍由既有 guard 超时兜底，不是可独立 abort 的 fetch。SDK direct scope 使用 chat Responses；其它原生操作保持 SDK 明确的 unsupported 行为。不宣称任意扩展/虚拟 provider 的兼容矩阵。

## 验证

Node 26.13.0，allowlist 隔离 runner，独立 HOME/data/agent/tmp，test/offline 模式。新增账号流量全部 mock，不触碰生产数据、凭据、broker 或真实订阅请求。

- `npm run check`：**pass 2201 / fail 0 / skip 0**，oxlint 0 warning 0 error；类型、临时 web 构建/预压缩、deploy-facts、rg 全过（基线 2200，本 PR 新增一条前端用例）。
- `npm run test:empty-home`：**pass 2201 / fail 0 / skip 0**。
- `npm run prompt:snapshot`：**5/5**，与快照一致且全部在预算内。
- 前端手验（隔离 Chrome，180 / 390 / 1280 三档宽度，浅色）：折叠区默认收起、可展开，6 条厂商/状态/按钮正确，三档横向溢出均为零；未写 `public/`。
- 实际负对照（逐项临时移除后失败，均已还原）：去掉折叠区厂商过滤 → 前端用例红；去掉订阅卡里的折叠区渲染 → 接线断言红；把 direct `clear()` 放回登录开始 → 取消重新登录后目录 `empty`，HTTP 集成红；把 409 文案改回旧句 → 订阅用例红。
- 未做部署、重启、自动登出、数据迁移或生产改动。
