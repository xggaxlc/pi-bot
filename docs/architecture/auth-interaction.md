# 底座授权交互桥（基础组件，尚未开放 Web 登录）

`src/runtime/auth-interaction.ts` 将 pi-ai 1.5.0 的 `AuthInteraction` 转成可序列化、短生命周期的步骤，供后续受保护的 Web 适配层使用。它不实现 OAuth、回调监听、凭据存储或 broker，不改变现有模型目录与服务监听地址。

## 使用契约

- 每次登录创建一个 `AuthInteractionBridge`，传给 `ModelRuntime.login(providerId, 'oauth', bridge, { agentName: 'pi-bot', getDeviceId })`。`getDeviceId` 必须同步且跨重启稳定。
- `snapshot()` 仅包含最近 32 个通知和当前待答步骤；覆盖所有 `AuthEvent` 以及 `manual_code` / `select` / `text` / `secret`。快照是深复制，外部不可修改内部状态。
- 用 `answer(promptId, value)` 单次消费步骤；错误、已取消或已消费的 id 返回 false。select 只接受选项 id；答案不放入快照或历史。
- 全流程取消调用 `close()`；单步骤的 `prompt.signal` 只取消该步骤（例如浏览器回调先完成）。无论登录成功还是失败，调用方都必须在 finally 中 `close()` 清除临时通知。桥不拥有定时器，过期与断开策略由调用方实现。
- 回调是实例自有属性，而非仅定义在原型上：1.5.0 的 `ModelRuntime.login()` 会展开 `{ ...interaction, signal }`。原型方法会在此处丢失。实际 runtime + mock provider 测试覆盖这个边界。
- `ModelRuntime.login()` 返回凭据，某些底座错误也可能包含凭据。**不要**把其返回值或原始错误传给 Web、SSE、会话条目或日志。只有桥的快照是此组件的传输格式。
- auth URL、device code 和手动回调内容同样是敏感临时数据：快照不是公开状态，不得持久化。桥不负责 URL 导航安全或渲染；前端应按不可信第三方输入处理。

## 尚未接入（不应据此宣称订阅可用）

1. 会话绑定、同源闸门、受保护路由、超时/断开取消及 UI；桥本身不能作为未鉴权 endpoint 暴露。
2. ~~所有 ModelRuntime.create 路径明确使用 PI_BOT_DATA 下的 authPath / modelsStorePath~~ —— 已由 [#402](https://github.com/xggaxlc/pi-bot/pull/402) 落地：`ModelManager` 的初始化、热重载与异常恢复统一显式传 `<PI_BOT_DATA>/model-runtime/auth.json` 与 `model-runtime/models-store.json`；本 PR 的集成测试仍只用独立临时文件。
3. ModelManager 的异步可用性刷新/同步菜单快照，以及断连 409、不回落 API Key 的发送契约。
4. 独立订阅 provider 命名空间、账号目录、健康/降级和成本/上下文边界提示。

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
