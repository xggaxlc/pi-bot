# ModelRuntime 实例状态隔离

`ModelManager` 的初始化、热重载、初始化异常恢复统一显式传入：

- `authPath`: `<PI_BOT_DATA>/model-runtime/auth.json`
- `modelsStorePath`: `<PI_BOT_DATA>/model-runtime/models-store.json`
- `modelsPath`: `resolveModelsJsonPath()` 的结果；异常恢复传 `null` 禁止再次读取默认配置。

`models.json` 的配置来源没有迁移：仍然支持 `PI_MODELS_PATH`，默认仍是 CLI 的 `~/.pi/agent/models.json`。这是有意保留的现有配置接口；其中的 API key、环境变量引用、命令引用、自定义 provider 和 headers 均交给底座原样解释。本改动隔离的是可变凭据和目录缓存，不声称隔离管理员显式配置的命令/环境变量。

底座 1.5.0 在 `modelsPath: null` 时使用内存 models store，即使提供了 `modelsStorePath`，恢复路径也不会写目录缓存。正常路径的缓存不再写在 models.json 旁边。恢复路径仍保留内置目录供显式 resolve，`list()` 的配置 provider 过滤规则不变。

## 兼容性与人工迁移

不复制、不修改 CLI auth.json 或旧 models-store.json。仅存在 CLI auth.json 中的登录将不再隐式供 pi-bot 使用；models.json 内已有 API key 不受影响。需要订阅的部署应在通用登录接线完成后重新授权。若确需迁移存量凭据，必须由用户选择账号、先备份目标实例文件，再通过经过审核的离线迁移流程写入；本 PR 不实现迁移，也不提供 CLI 凭据 fallback。旧目录缓存只是缓存，不必迁移。

## 为什么本 PR 不改可用性语义

这是独立于 #401 的隔离修复，基于 master，不带交互桥提交。核对了底座 1.5.0 的 `CreateModelRuntimeOptions`、`checkAuth`、`getAvailable`、`getAvailableSnapshot` 和 provider composer 实现：

- `checkAuth`/`getAvailable` 是异步的，不能在同步 `list()` 中直接消费 Promise；create 已等待初始化 availability refresh。
- 可用性检查会解析配置中的环境引用，命令 key 则可被标为 configured 而不实际执行命令；它不等于网络连通性或推理成功。
- 当前 `list()` 列出配置 provider 的目录，而不要求凭据存在。自定义无鉴权本地 provider、缺失环境变量但仍需在 UI 中编辑的 provider 都可能因此可见。直接替换成 available snapshot 将改变这一产品语义，不能作为隔离修复偷偷引入。
- 环境中意外存在的 key 不得越过配置 provider 白名单；缺少模型配置仍必须返回 `[]`。读取失败时的现有目录 fallback 也未更改。

下一块应独立明确“已配置目录”和“已认证可用”的接口分工，再处理异步刷新、失败保留旧快照及登录后的更新。不以类型强转、自定义 provider 或自建 OAuth 兼容层掩盖差异。
