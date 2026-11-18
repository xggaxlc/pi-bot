# 底座授权交互桥与受保护 HTTP（尚无通用 UI）

`src/runtime/auth-interaction.ts` 将 pi-ai 1.5.0 的 `AuthInteraction` 转成可序列化、短生命周期的步骤，供后续受保护的 Web 适配层使用。它不实现 OAuth、回调监听、凭据存储或 broker，不改变现有模型目录与服务监听地址。

## 使用契约

- 生产调用方使用 `AuthSessionService(manager)`，以可信传输层持有的 owner 对象启动一次授权；它创建桥并调用 `manager.login(providerId, type, bridge, options)`，不直接持有 runtime。`getDeviceId` 必须同步且跨重启稳定，应用名使用 pi-bot；此服务不生成或持久化设备身份。
- `snapshot()` 仅包含最近 32 个通知和当前待答步骤；覆盖所有 `AuthEvent` 以及 `manual_code` / `select` / `text` / `secret`。快照是深复制，外部不可修改内部状态。
- 用 `answer(promptId, value)` 单次消费步骤；错误、已取消或已消费的 id 返回 false。select 只接受选项 id；答案不放入快照或历史。
- 全流程取消调用 `close()`；单步骤的 `prompt.signal` 只取消该步骤（例如浏览器回调先完成）。无论登录成功还是失败，调用方都必须在 finally 中 `close()` 清除临时通知。桥不拥有定时器，过期与断开策略由调用方实现。
- 回调是实例自有属性，而非仅定义在原型上：1.5.0 的 `ModelRuntime.login()` 会展开 `{ ...interaction, signal }`。原型方法会在此处丢失。实际 runtime + mock provider 测试覆盖这个边界。
- `ModelRuntime.login()` 返回凭据，某些底座错误也可能包含凭据。**不要**把其返回值或原始错误传给 Web、SSE、会话条目或日志。只有桥的快照是此组件的传输格式。`ModelManager.login()/logout()`（下面「模型可用性基础」的 `AuthOperationError`）已经替调用方做掉这一层：不返回凭据、不透出底座原始错误；直接拿 `ModelRuntime` 的调用方仍要自己脱敏。
- auth URL、device code 和手动回调内容同样是敏感临时数据：快照不是公开状态，不得持久化。桥不负责 URL 导航安全或渲染；前端应按不可信第三方输入处理。

## 尚未接入（不应据此宣称订阅可用）

1. 随机、可撤销的浏览器会话与受保护 HTTP 已接入（下面「HTTP 契约」）；通用 UI 尚未接入。本组件不是完整订阅能力。
2. ~~所有 ModelRuntime.create 路径明确使用 PI_BOT_DATA 下的 authPath / modelsStorePath~~ —— 已由 [#402](https://github.com/xggaxlc/pi-bot/pull/402) 落地：`ModelManager` 的初始化、热重载与异常恢复统一显式传 `<PI_BOT_DATA>/model-runtime/auth.json` 与 `model-runtime/models-store.json`；本 PR 的集成测试仍只用独立临时文件。
3. ~~ModelManager 的异步可用性刷新/同步菜单快照~~ —— 见下节；断连 409、不回落 API Key 的发送契约仍未接入。
4. 独立订阅 provider 命名空间、账号目录、健康/降级和成本/上下文边界提示。

## 模型可用性基础

`ModelManager.list()` 保留显式 `models.json` provider 的现有目录语义（包括无 key 的 local provider），再按 provider/id 去重合并实例凭据所认证的额外聊天模型。额外目录仅由 `listCredentials()` 的 provider 经 `getAvailable(providerId)` 验证后生成；环境变量本身不扩展菜单。无配置且无实例凭据仍为 `[]`，不读 CLI 授权、不写/删除共享 models.json。

初始化、`reload()`、`refreshAvailability()`、`login()`、`logout()` 按调用顺序使用同一个队列。授权时在队列执行阶段读取 runtime，不缓存旧实例。登录/登出无论成功失败（包括 `CredentialSynchronizationError`）都在队列内同步认证目录，且不返回凭据。授权后的同步失败清空认证额外项并递增版本、向 caller 报失败；不能把可能已写入的凭据假定为未发生或已撤销。失败统一从 `ModelManager` 边界抛出 `AuthOperationError`：原始失败保留为主（消息以原始错误开头、`cause` 是它的脱敏副本），同步失败单独挂在 `synchronizationError`；副作用用 `credentialCommitted` / `credentialWriteFailed` / `catalogSyncFailed` 三个标记表达，登录路径的消息固定带「凭据可能已写入，需要人工核对实例 auth.json」。**底座错误带出的凭据不出边界**：`CredentialSynchronizationError.credential`（OAuth access/refresh 或 API key）不会出现在我们抛出的错误里，`cause` 与 `AggregateError.errors` 链同样是脱敏副本（只留标量字段和 `name`/`message`/`stack`，`credential`、`apiKey`、`access`、`refresh`、`token`、`secret`、`password`、`authorization` 一律丢弃）。脱敏只在这一侧做，不改 pi-ai / pi-coding-agent 的错误形状（其它 SDK 消费者可能依赖它）；将来日志、SSE 或 HTTP 层即使序列化这个 error，也拿不到凭据。显式 `refreshAvailability()` 的失败仍保留上次目录/版本；热重载先准备完整候选后发布，失败不换实例。同步读取不执行异步鉴权，显式配置的 keyless 模型不受影响。该基础不保证账号动态目录或发送不会选择 API Key。

## 临时授权服务与传输边界

`AuthSessionService` 只保留一个尝试。`start(owner, providerId, type, options)` 返回随机句柄，`snapshot/answer/cancel` 同时校验句柄和 owner 对象身份。owner 是可信传输层保留的内存 capability，不是客户端提交的会话 id，也不是会话条目 id。跨 owner 查询不返回任何状态。服务不存答案、凭据或原始异常；只有 running/succeeded/failed/cancelled/expired 状态。桥快照仍含敏感 URL/code，仅能送给 owner，不可写日志、SSE 广播或历史。

**单实例凭据边界**：HTTP 注册器持有一个 `AuthSessionService` 和一个尝试槽。凭据与 ModelManager 属于实例而非多租户账号，因此不同浏览器发起并行登录返回 409；完成/失败后可由新尝试替换旧句柄。不能通过按浏览器创建独立 runtime 绕开同一凭据存储的串行化。此功能面向有访问密码的实例管理员，不是多租户账号隔离。

默认五分钟过期；完成/失败/取消/过期都会清除步骤和通知。HTTP 绑定浏览器注册表，退出和注册表过期取消交互；关掉页面或断网不会被服务器误认成退出，而是保留到超时（没有长连接断连协议）。取消立即关闭交互、使迟到答复失败，但**不释放 ModelManager 队列直到底座 promise 真正结束**，避免未结束的凭据变更与 reload 交叉。实际 pi-ai 会把 provider promise 与取消竞争，并阻止迟到返回值写入凭据；这一点也有真实 runtime 回归。若 runtime promise 本身仍未结束，新尝试会保持 busy、reload 会等待；不报告授权成功、不启动旁路 runtime。取消不是凭据回滚：已落盘的凭据只能由明确 logout 移除。

旧 v1 cookie 同秒签发不唯一的结论已由 #409 的 v2 随机 256-bit 会话取代，旧 cookie 需重新登录。普通访问密码仍可选：无密码 LAN 聊天和现有 Bearer 普通 API 不变，但这两类请求没有授权 owner，不能调用本节敏感 HTTP。

### HTTP 契约

`routes/provider-auth.ts` 由 server 在现有 auth/writeGuard 后注册。所有 `/api/provider-auth/*` 要求 `browserSessionOwner(c)` 且注册表仍有效，响应 `Cache-Control: no-store`；不接受 body/header/IP 自报 owner；任何 `Authorization: Bearer`（哪怕没有 token）都判为非浏览器身份，不回退到 Cookie 的 owner。严格 JSON schema 拒绝额外字段，异步解析请求体后再次核验 owner。跨浏览器句柄统一 404；未登录 401、无密码/Bearer 403、忙或步骤重放 409。跨站 Origin 403、非 JSON 写体 415 沿用全局闸门。

- `GET /api/provider-auth/methods`：仅投影当前 runtime 的静态 provider auth 元数据（providerId、交互方式 type/name），不序列化 provider 对象或凭据。
- `POST /api/provider-auth/start`：`{providerId,type}`，仅允许静态声明的交互方式，返回 202 `{id}`。owner hash 只在进程内映射到对象 capability，不传给服务或客户端。
- `GET /api/provider-auth/:id`：仅同 owner 可获取短期 state/interaction。通知 URL/device code 是敏感授权步骤，但没有凭据/答案/原始异常；不得进入日志、SSE 或历史。
- `POST /api/provider-auth/:id/answer`：`{stepId,value}`，最多 16 KiB，步骤只消费一次。
- `POST /api/provider-auth/:id/cancel`：幂等取消当前尝试；无法取消其他 owner 的尝试。
- `POST /api/provider-auth/logout`：`{providerId}`，显式移除实例 provider 凭据并刷新可用目录。另一个 owner 正在授权时返回 409；先取消交互，再在 ModelManager 同一队列中 logout，防迟到写入与 reload 竞态。失败只发通用提示，不序列化 SDK 异常。

浏览器 `/api/auth/logout` 的注册表撤销会同步通知传输层取消；过期定时器复查持久注册表，因此滑动续期不会误删有效会话（有可控时钟回归用例：续期后定时器按新 expires 重排、授权保持 running；续期撞上 logout 或注册表写失败按会话失效返回 401 并清 Cookie，写失败仍留 error 日志）。授权总超时仍独立限制为五分钟。取消不是已落盘凭据的回滚；显式 provider logout 才删除凭据。没有新 OAuth/listener/broker，没有旧 runtime 缓存。

底座三个最小补丁（显式无本地监听回调模式、完整 provider alias 命名空间、OpenAI 账号 refreshModels）已向有 fork 能力的维护者发出[具体请求与验收标准](https://github.com/xggaxlc/pi-bot/pull/401#issuecomment-6965131511)。等待其确认包版本/commit 或上游批准，不以旧 broker 绕过。

## 隔离验证

```bash
node scripts/with-test-isolation.mjs npm run check
```

启动器采用环境变量允许列表，不继承 PI_*、SSH_AUTH_SOCK 或 API key；在仓库 scratch 下新建 HOME、数据、agent、临时目录，设置 PI_BOT_TEST=1 / PI_OFFLINE=1，结束后清理。它不是真实授权或网络访问的沙箱：测试仍须 mock 所有网络、SSH 和订阅流程。新增回归故意注入假 socket/agent/key，验证子进程导入任何产品模块前它们已被移除，隔离目录也已替换。工作区路径过长仍可能超出 Unix socket 限制，需使用短路径 worktree（不要因此改用生产 socket）。

## 已核实的底座约束

依据 npm lock 安装的 @earendil-works/pi-ai / pi-coding-agent 1.5.0 类型及实现：

- `providers/openai.js` 的 `openaiProvider()` 固定 id=openai，静态模型数组，没有账号 `refreshModels`；不能把接口存在等同于 OpenAI 已支持账号动态目录。
- `auth/oauth/openai-chatgpt.js` 固定回调 1455，在 notify(auth_url) 和 prompt(manual_code) 之前先启动监听。EADDRINUSE 有明确错误，但手动输入不是端口冲突的兜底。
- 已有上游讨论：[多登录端口冲突 #10265](https://github.com/earendil-works/pi/issues/10265)、[固定端口 #7515](https://github.com/earendil-works/pi/issues/7515)、[历史补丁 #7532](https://github.com/earendil-works/pi/pull/7532)。不重复提交同题 Issue，不假定关闭代表支持无监听模式。
- 上游 CONTRIBUTING 要求先获得维护者批准再提 PR。后续底座补丁须先协调，不通过重造 OAuth 绕开这些边界。

本组件承接 [#389](https://github.com/xggaxlc/pi-bot/pull/389) 的通用交互要求；[#400](https://github.com/xggaxlc/pi-bot/pull/400) 继续作为旧实现归档，不是本组件依赖。
