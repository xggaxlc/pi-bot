# Feature Extensions 内部模块图（`extension-host` / `extension-authoring`）

`src/runtime/extension-host.ts`（约 2487 行）和 `src/runtime/extension-authoring.ts`（约 1675 行）拆分前的活地图。本文只描述**当前代码里已经存在的职责边界**，供下一拆分批按块搬走；本批不拆文件、不搬代码、不改产品行为。

这两个文件仍是独立模块：宿主管运行时与进程，自研管草稿 / 检验 / 导入。拆分时不要合成一个包，也不要顺手收缩 `PluginServices` 或改分层允许清单。对外导出集合与装配点保持稳定；调用方继续从现有 facade 路径导入。协议约定见 [`../../skills/plugin-author/references/host-protocol.md`](../../skills/plugin-author/references/host-protocol.md)；产品行为见 [`../specs/feature-extensions.md`](../specs/feature-extensions.md)。`Platform` 里的挂载位置见 [`backend-structure.md`](backend-structure.md)「`Platform` 的组成」。

行号以写本文时的源文件为准，后续拆分批若只搬家、不改逻辑，应同时改本文。

## 1. 现状：公开导出与仓库内真实引用方

引用方按全仓库 `rg` 实查（含动态 `import()`、再导出、测试）。「产品代码」指 `src/`；测试单独列出。没有外部导入的导出符仍属公开 API，拆分后必须经 facade 再导出，不能当死代码删掉。

### 1.1 `src/runtime/extension-host.ts`

| 导出 | 种类 | 产品代码引用 | 测试引用 |
| --- | --- | --- | --- |
| `USER_EXTENSIONS_REMINDER_EXTENSION` | value 常量（`'user-extensions-reminders'`） | **无 TS 导入**。仅文件内 `buildReminderExtension()` 使用。`test/prompt-extract-finish.test.ts` 与 `test/extension-host.test.ts` 用字面量比较扩展名，不 import 该常量 | 无直接导入 |
| `EXT_NONCE_ENV` | value 常量（`'PI_BOT_EXT_NONCE'`） | **无 TS 导入**。仅文件内写入子进程环境、拼启动失败改法。技能文档与 Changelog 写的是环境变量名本身，不是这个导出 | 测试扩展的 `/health` 读 `process.env.PI_BOT_EXT_NONCE`，不 import 该常量 |
| `SecretRefStore` | value 类 | 无外部产品导入；`ExtensionHostService.secretRefs` 在类内构造。`invokeCardAction` / `POST /host/secrets/save` 走这个实例 | `test/extension-host.test.ts` **value** 动态导入，单测一次性、作用域绑定与 TTL |
| `ExtensionConversationContext` | type | `src/runtime/platform-boot.ts` **type-only** 导入，作为 `buildExtensionConversationContext()` 的返回类型。`ExtensionHostRuntimeBindings.conversationContextOf` 也用它 | 无直接导入；`test/extension-host.test.ts` 测的是 `platform-boot` 的 `buildExtensionConversationContext` |
| `ExtensionHostOptions` | type | **无外部导入**；只作构造函数参数（`platform.ts` 与各测试用对象字面量，靠结构类型） | 无直接导入 |
| `ExtensionHostRuntimeBindings` | type | **无外部导入**；`start(bindings)` 的参数类型。`platform.ts` 在 `start()` 里传入对象字面量 | 无直接导入 |
| `ExtensionHostService` | value 类 | **value**：`src/runtime/platform.ts`（构造并挂 `readonly extensionHost`）、`src/runtime/extension-authoring.ts`（`ExtensionAuthoringOptions.host`，以及 `testDraft` 里再 `new` 一只临时宿主）。**type-only**：`src/routes/extensions.ts`（`registerExtensions` 的 `hostProvider.extensionHost`） | value：见下方测试清单 |

未从本文件导入、但经 `Platform.extensionHost` 或注入的鸭子类型调用公开成员的产品代码：

- `src/runtime/platform.ts`：装配；`start({ registry, harness, botIdOf, botExists, whoIs, conversationContextOf })` / `stop()`；把 `toolRiskOf`、`onConversationReset`、`clearConversation`、`purgeBotData`、`db.getCard` / `getEntryTelemetry` / `recordEntryTelemetry` 接到协作依赖；把 `this.extensionHost` 作为 `userExtensions` 交给线程启动；用户消息路径调用 `closeCardsOnUserMessage`。
- `src/runtime/platform-boot.ts`：不 import 这个类；`userExtensions` 是鸭子类型（`runtimeExtensionsForBot` / `renderFrozenPromptForBot`），由 `platform.ts` 把宿主实例传进去。`buildExtensionConversationContext` 只 import 上下文 **类型**。
- `src/runtime/threads.ts`：同样不 import 本文件，经 `userExtensions` 调用上述两个方法。
- `src/routes/extensions.ts`：`listExtensions`、`isSafeMode`、`reload`、`getExtension`、`getLogs`、`getExtensionDir`、`extensionsDir`、`updateExtensionState`、`isBuiltinExtension`、`uninstallExtension`、`assertStateScopeAccess`、`db.getState` / `listState`、`invokeCardAction` / `invokePanelAction` / `invokeCommandAction`、`readInspectorPanelHtml`。
- `src/server.ts`：bootstrap 的 `listExtensions()`；`extensionHost.db.pruneRetention()`（保留策略）；会话卡片列表走 `db.listRecentCardsForConversation`。
- `src/runtime/maintenance.ts`：注释里指向 `extensionHost.db.pruneRetention()`，实现由 `server.ts` 注入。
- `src/runtime/extension-authoring.ts`：还调用 `isReservedBuiltinExtensionId`、`db.getRegistry` / `upsertRegistry`；`testDraft` 对临时宿主调用 `probeExtension` 以及工具 / 卡片动作入口。

直接导入本模块的测试：

| 文件 | 导入方式 | 符号 |
| --- | --- | --- |
| `test/extension-host.test.ts` | 动态 `import()` | `ExtensionHostService`、`SecretRefStore`；另从 `platform-boot.js` 测 `buildExtensionConversationContext` |
| `test/extensions-host-hardening.test.ts` | 动态 `import()` | `ExtensionHostService`（同文件也导入 authoring） |
| `test/extensions-review-hardening.test.ts` | 动态 `import()` | `ExtensionHostService` |
| `test/extensions-routes-and-cards.test.ts` | 动态 `import()` | `ExtensionHostService` |
| `test/extensions-phase3.test.ts` | 动态 `import()` | `ExtensionHostService` |
| `test/extensions-authoring.test.ts` | 动态 `import()` | `ExtensionHostService` |
| `test/extensions-import-git.test.ts` | 静态 value | `ExtensionHostService` |
| `test/extensions-builtin-perf-metrics.test.ts` | 静态 value | `ExtensionHostService` |

`web/src/lib/extExpr.ts` 只在注释里提到本文件，没有导入。

公开字段（调用方按实例用，不是独立导出）：`db`、`secretRefs`、`extensionsDir`、可选 `builtinExtensionsDir`。拆分后这些仍须挂在 `ExtensionHostService` 上，不能改成只从深路径拿。

### 1.2 `src/runtime/extension-authoring.ts`

| 导出 | 种类 | 产品代码引用 | 测试引用 |
| --- | --- | --- | --- |
| `GitCloneRunner` | type | **无外部导入**；`ExtensionAuthoringOptions.gitCloneRunner` 的可选注入点 | `test/extensions-import-git.test.ts` **type** 导入，构造 mock runner |
| `DnsLookupFn` | type | **无外部导入**；`options.dnsLookup` 的可选注入点，默认 `dns.promises.lookup` | 无直接导入（测试若注入也靠结构类型） |
| `InstallFromGitInput` | type | 无外部导入；`installFromGit` 的参数 | 无直接导入 |
| `ExtensionAuthoringOptions` | type | 无外部导入；构造函数参数 | 无直接导入 |
| `ExtensionBackupInfo` | type | 无外部导入；`listBackups` / inspect 详情使用 | 无直接导入 |
| `ExtensionValidationReport` | type | 无外部导入；`validateDirectory` 与 inspect 详情使用 | 无直接导入 |
| `ExtensionInspectListResult` / `ExtensionInspectDetailResult` / `ExtensionInspectFileResult` / `ExtensionInspectResult` | type | 无外部导入；`inspect` 的返回联合 | 无直接导入 |
| `SaveDraftInput` / `SaveDraftResult` | type | 无外部导入；`saveDraft` 的入参/出参 | 无直接导入 |
| `TestDraftToolCall` / `TestDraftCardAction` / `TestDraftInput` / `TestDraftResult` | type | 无外部导入；`testDraft` 的入参/出参 | 无直接导入 |
| `ApplyDraftInput` / `ApplyDraftResult` | type | 无外部导入；`applyDraft`、`installFromDirectory`、`installFromGit` 的出参 | 无直接导入 |
| `RollbackResult` | type | 无外部导入；`rollback` 出参 | 无直接导入 |
| `ManageExtensionInput` / `ManageExtensionResult` | type | 无外部导入；`manage` 的入参/出参 | 无直接导入 |
| `validateGitCloneUrl` | value 函数 | 仅文件内 `installFromGit` 调用 | `test/extensions-import-git.test.ts` **value** 导入，单测协议 / 凭据 / 内网拒绝 |
| `validateGitRef` | value 函数 | 仅文件内 `installFromGit` 调用 | 同上，与 `validateGitSubpath` 同一用例 |
| `validateGitSubpath` | value 函数 | 仅文件内 `installFromGit` 调用 | 同上 |
| `ExtensionAuthoringService` | value 类 | **value**：`src/runtime/platform.ts`（构造并挂 `readonly extensionAuthoring`，把 `host: this.extensionHost` 打进去）。**type-only**：`src/routes/extensions.ts`、`src/runtime/platform-services.ts`、`src/runtime/services.ts`（`PluginServices.extensionAuthoring?`） | 见下方测试清单 |

未从本文件导入、但经实例调用的产品代码：

- `src/routes/extensions.ts`：`installFromDirectory`（zip 导入）、`installFromGit`、`listBackups`、`rollback`。HTTP 路由**没有** `inspect` / `saveDraft` / `testDraft` / `applyDraft` / `manage`；那些走插件。
- `src/plugins/extensions-mgmt.ts`：经 `Pick<PluginServices, 'extensionAuthoring'>` 调用 `inspect`、`saveDraft`、`testDraft`、`applyDraft`、`rollback`、`manage`（对应 `ext_inspect` / `ext_save` / `ext_test` / `ext_apply` / `ext_manage`）。不 import 本模块。
- `src/runtime/platform-services.ts`：`buildPluginServices()` 在依赖里有 authoring 时把它写进 `PluginServices`。
- `src/runtime/services.ts`：只声明 `PluginServices` 上的可选字段类型。

直接导入本模块的测试：

| 文件 | 导入方式 | 符号 |
| --- | --- | --- |
| `test/extensions-import-git.test.ts` | 静态 | `ExtensionAuthoringService`、`validateGitCloneUrl`、`validateGitRef`、`validateGitSubpath`、`type GitCloneRunner` |
| `test/extensions-builtin-perf-metrics.test.ts` | 静态 value | `ExtensionAuthoringService` |
| `test/extensions-review-hardening.test.ts` | 动态 `import()` | `ExtensionAuthoringService` |
| `test/extensions-phase3.test.ts` | 动态 `import()` | `ExtensionAuthoringService` |
| `test/extensions-routes-and-cards.test.ts` | 动态 `import()` | `ExtensionAuthoringService` |
| `test/extensions-host-hardening.test.ts` | 动态 `import()` | `ExtensionAuthoringService` |
| `test/extensions-authoring.test.ts` | 动态 `import()` | `ExtensionAuthoringService` |

### 1.3 现状依赖方向

```
platform.ts  ──value──►  ExtensionHostService
             ──value──►  ExtensionAuthoringService  ──value──►  ExtensionHostService
platform-boot.ts  ─type─►  ExtensionConversationContext
routes/extensions.ts  ─type─►  两个 Service
platform-services.ts / services.ts  ─type─►  ExtensionAuthoringService
plugins/extensions-mgmt.ts  ──经 PluginServices──►  ExtensionAuthoringService（不 import 文件）
threads.ts / platform-boot.ts  ──经 userExtensions 鸭子类型──►  HostService 的两个方法

extension-host.ts  ──value──►  plugins/external-content.ts   （分层允许清单已登记）
extension-authoring.ts  ──value──►  plugins/net-guard.ts     （分层允许清单已登记）
extension-host.ts  不 import  extension-authoring.ts
```

这一单向关系是拆分后也必须保住的：`testDraft` 会再 `new ExtensionHostService`，宿主模块不能反向依赖自研模块。

## 2. 内部职责聚类

按现有函数 / 类 / 状态自然分组，不是另造一层。行号含该组所属的常量与未导出辅助类型。

### 2.1 宿主（`extension-host.ts`）

**（H1）密钥引用。** `SecretRefEntry`、`SecretRefStore`（`create` / `consume` / `revoke` / `has` / `clear` / `sweepExpired`）、`DEFAULT_SECRET_REF_TTL_MS`（约 100–166 行，TTL 常量在 73 行）。内存、短 TTL、单次消费，明文只留在主进程，绑定 `(botId, extId, cardId)`。服务字段 `secretRefs` 在 `invokeCardAction` 里拦截卡片 `type: 'secret'` 字段（以服务器上已存的 `card.blocks` 为准，不信客户端自报类型）；`invokePanelAction` 禁止面板路径携带明文 secret；`POST /host/secrets/save` 用 `consume(secretRef, extId)` 兑付。`MAX_HOST_SECRET_LIST`（90 行）限制 `GET /host/secrets/list` 的返回条数，和引用金库是相邻策略，但列表走的是 `listBotSecrets` 注入，不是 `SecretRefStore`。

**（H2）进程生命周期 / 端口 / nonce。** 常量：启动 / 调用 / 空闲 / 关闭超时、daemon 退避、`MAX_CONSECUTIVE_CRASHES`、`EXT_NONCE_ENV`、`MAX_SQUAT_RETRIES`、日志环大小。类型：`RunningProcess`、`PortOwnerMismatchError`。函数：`readEchoedNonce`、`killProcessTree`、`allocateFreePort`。类私有方法：`ensureProcess`、`spawnProcess`、`startExtensionProcess`、`handleUnexpectedExit`、`stopProcess`、`stopProcessesInParallel`、`reapIdleProcesses`（约 68–77、96–98、182–191、266–318、2073–2469 行）。要点：端口是 bind-close 再交给子进程；`/health` 必须回显启动 nonce，只认 HTTP 200 不够；nonce 不匹配就换端口 + 换 token，最多 squatting 重试 2 次；不回显的旧式扩展直接启动失败。子进程环境会清掉 `isBlockedMcpProcessEnvVar` 命中的键，再注入 `PI_BOT_EXT_*` / Host URL 与 token。`detached: true` 以便 `process.kill(-pid)` 收掉进程组。连续 3 次意外退出熔断为 `tripped` 并发 `notice`；daemon 在熔断前按退避重启。`probeExtension`（877–894 行）是对已运行进程做 `/health` + nonce 校验的公开入口。

**（H3）HTTP JSON 读写与截断。** `readJsonBody`、`readLimitedResponseText`、`truncateLlmBlocksToBytes`、`sendJson`，以及 `MAX_HOST_BODY_BYTES`、`MAX_TOOL_OUTPUT_BYTES`、`MAX_TOOL_RESPONSE_BYTES`、`MAX_REPLY_TEXT_LEN`、`MAX_TOOL_ERROR_LEN`、`MAX_CONFIG_JSON_BYTES`（约 78–85、320–427 行）。给 Host HTTP 与对子进程的 `fetch` 共用：限体积、截断 LLM 块、统一 JSON 响应。`timingSafeEquals`（258–264 行）给 `authenticateHostRequest` 比对 Bearer Host token，不属于「读写正文」，但和 Host HTTP 鉴权在同一条链上。

**（H4）reminder / LLM / card 清洗。** `sanitizeConfigValue` / `sanitizeConfigObject`（丢掉 `__proto__` / `constructor` / `prototype`）、`appendReminderToMessage`、`sanitizeReminderText`（剥 `extension-reminder` / `system-reminder` 标签）、`sanitizeLlmBlocks`、`extractBlocksFromPanelState`、`isValidCardStatus`，以及 `EXTENSION_REMINDER_TAG_RE`、`VALID_CARD_STATUSES`、`FORBIDDEN_CONFIG_KEYS`（约 86–88、228–256、429–483 行）。这里是对 `plugins/external-content.js` 的实际依赖点：`wrapExternal`、`wrapLlmBlocks`、`neutralizeIdentityPrefixes`、`neutralizeProtocolTags`、`sanitizeXmlAttr`。`buildReminderExtension`（1593–1641 行）把清洗后的 reminder 接到最后一条 user / toolResult 上，热路径只读 `db.getCachedReminders`（零 SQLite IO），总量受 `EXT_REMINDER_MAX_TOTAL` 限制。

**（H5）HostService 本体。** `LoadedExtensionRecord`、`ExtensionConversationContext`、`ExtensionHostOptions`、`ExtensionHostRuntimeBindings`、`ExtensionHostService`（168–226、497–1591、1643–2071、2471–2487 行）。这一组拥有磁盘发现与 Registry 同步，以及对外的产品入口：

- 生命周期：`start` / `reload` / `loadFromDir` / `unloadExtension` / `stop`；`safeMode`（`PI_BOT_SAFE_MODE=1`）跳过全部用户扩展，但仍安装 reminder 扩展。
- 查询与配置：`listExtensions`、`getExtension`、`getExtensionDir`、`isBuiltinExtension`、`isReservedBuiltinExtensionId`、`getLogs`、`updateExtensionState`、`uninstallExtension`、`resolveConfig`。
- 会话与卡片：`runtimeExtensionsForBot`、`renderFrozenPromptForBot`、`toolRiskOf`、`clearConversation`、`onConversationReset`、`purgeBotData`、`closeCardsOnUserMessage`、`resolveConversationContext`、`resolveBotIdFallback`。
- 调用：`invokeTool`、`invokeCardAction`、`invokePanelAction`、`invokeCommandAction`、`readInspectorPanelHtml`。工具执行走子进程 `/tool/:name`，输出经（H4）+（H3）清洗截断；`terminate` 只在 `threadKind === 'dm'` 时放行。
- Registry：`syncRegistryForExtension` 把 `ext:<id>` 工具的 `execute` 接到 `invokeTool`；`uninstallFromRegistry` 对应卸掉。
- Host HTTP：`ensureHostServer` 在环回地址上 `listen(0)`；`authenticateHostRequest`、`assertConversationAccess`、公开的 `assertStateScopeAccess`（与 `GET /api/ext/:extId/state` 共用判据）、`handleHostRequest`。路由为 `GET /host/state`、`GET /host/secrets/list`、`POST /host/state`、`POST /host/reminder`、`POST /host/cards`、`POST /host/cards/:cardId/update`、`POST /host/reply`、`POST /host/secrets/save`。

（H5）会调用（H1）–（H4），但发现 / 启用 / 会话策略 / Registry 接线本身不属于那四组。

### 2.2 自研（`extension-authoring.ts`）

**（A1）路径与草稿限额。** 常量 `MAX_DRAFT_FILES`、`MAX_FILE_BYTES`、`MAX_TOTAL_DRAFT_BYTES`、`MAX_IMPORT_FILES`、`MAX_IMPORT_FILE_BYTES`、`MAX_READ_BYTES`；`builtinIdConflictError`、`assertSafeExtId`（`EXTENSION_ID_RE` 且必须等于 `path.basename`）、`normalizeRelativeFilePath`（拒绝绝对路径、`.` / `..`、默认拒绝 `.git` 与 `node_modules`）、`isInsideDir`、`hasSymlinkInRelativePath`（约 38–43、58–60、264–317 行）。`validateDirectory` 里对 `manifest.json`、入口文件、inspector HTML 的符号链接与越界检查也属于这一组的规则，方法本身在服务类上。

**（A2）git URL / ref 校验与 clone。** `GIT_REF_RE`、`hasControlChar`、`validateGitCloneUrl`、`validateGitRef`、`validateGitSubpath`、`GitCloneRunner`、`DnsLookupFn`、`InstallFromGitInput`、`defaultGitCloneRunner`（约 62–81、412–598 行）。URL 只允许 `http://` / `https://`，拒绝 `file://`、`ssh://`、`ext::`、嵌入凭据、option 注入、空白与控制字符；默认还走 `net-guard` 拒内网 / 环回 / 元数据地址（`PI_BOT_ALLOW_PRIVATE_FETCH=1` 时放行，与其它出站策略相同）。`installFromGit`（服务方法，1546–1661 行）在校验后再解析一次 DNS，把 `host → address` 交给 `http.curloptResolve` 钉死，减轻 DNS rebinding；老 git 若忽略该键，只靠克隆后 `directoryBytes` ≤ `MAX_GIT_CLONE_BYTES`（50 MiB）限制损失。clone 使用 `--depth=1`、关掉 hooks / symlink / LFS / 凭据 / SSH、禁止跟随重定向，并经（A3）清环境。

**（A3）环境清洗与命令超时。** `scrubProcessEnv`（过滤 `isBlockedMcpProcessEnvVar`，可选剥前缀）、`runCommandWithTimeout`（超时 `SIGKILL`，stdout/stderr 截到 8_000 字符），以及 `SYNTAX_CHECK_TIMEOUT_MS`、`NPM_INSTALL_TIMEOUT_MS`、`GIT_CLONE_TIMEOUT_MS`（约 45–47、319–330、487–532 行）。调用方：`validateDirectory` 对 node 入口做 `node --check`；`testDraft` 可选 `npm install --omit=dev --ignore-scripts`；`defaultGitCloneRunner` 跑 `git clone`（剥 `GIT_` 前缀后再注入白名单 git 环境）。

**（A4）目录复制、交换与备份。** `listFilesRecursive`、`copyDirectoryTree`（跳过符号链接，可设文件数 / 单文件 / 总字节上限）、`directoryBytes`、`swapDirectoryAtomic`（先把目标改名到临时备份，失败再改回去）、`MAX_BACKUPS_PER_EXT`、`MAX_GIT_CLONE_BYTES`；服务上的 `liveDirOf` / `draftDirOf` / `backupsDirOf`、`listBackups`、`backupLiveDirectory`、`listDraftIds`（约 44、52、332–410、600–631、654–693、1279–1315、1663–1675 行）。`saveDraft` / `applyDraft` / `rollback` / `installFromDirectory` 都经「写 staging → 原子交换」这条路，备份上限 3 份。

**（A5）AuthoringService 本体。** 选项与全部 Input/Result 类型、`DEFAULT_SAMPLE_TELEMETRY`、`ExtensionAuthoringService`（76–249、251–262、633–1661 行，其中路径/备份私有方法已归入 A4）。公开操作：

- `validateDirectory`：清单、id 与目录名一致、入口 / HTML 越界与语法检查、常驻工具警告。
- `inspect`：无 id 返回列表（含草稿与备份计数、safeMode）；有 id 返回详情或单文件（`live` / `draft`，读上限 `MAX_READ_BYTES`）。
- `saveDraft`：可选 `cloneFrom` 活目录、增量或 `replaceAll`、删除列表、文件数字节上限；`package.json` 字节级不变时保留旧 `node_modules`。
- `testDraft`：`host.isSafeMode()` 时直接拒绝（临时宿主会以 `safeMode: false` 起，单靠宿主闸门不够）。`runtime === 'none'` 只渲染 footer 表达式；`runtime === 'node'` 拷到临时目录、再 `new ExtensionHostService`，用短超时与内存密钥，跑 `probeExtension` 和请求的 tool / card action。
- `applyDraft` / `rollback`：备份活目录后原子换入，再 `host.reload()`；apply 可改 enabled/scope/config 并丢掉草稿。
- `manage`：卸载（内置扩展拒绝）或转发 `host.updateExtensionState`。
- `installFromDirectory` / `installFromGit`：校验后导入；默认不启用（同 id 升级沿用原开关），先写 registry 再 `reload()`，避免 daemon 先拉起再停。

## 3. 建议的拆分边界

对外路径保持 `src/runtime/extension-host.ts` 与 `src/runtime/extension-authoring.ts`。不要新建与 facade 同名的目录（`extension-host.ts` 与 `extension-host/` 并存会让 ESM / TypeScript 解析含糊）。内部模块用兄弟文件。

建议的宿主文件：

| 拟议文件 | 搬走什么 | 依赖方向 |
| --- | --- | --- |
| `src/runtime/extension-host-secrets.ts` | （H1）`SecretRefStore` 及其类型、TTL 常量 | 不依赖其它 host 模块 |
| `src/runtime/extension-host-sanitize.ts` | （H4）配置 / reminder / LLM / card 清洗；`truncateLlmBlocksToBytes` 与它操作同一批 `LlmBlock`，建议一并放这里 | → `plugins/external-content.ts`（今日允许清单要在拆分批改指向这个新文件，本批不动清单） |
| `src/runtime/extension-host-http-io.ts` | （H3）`readJsonBody` / `readLimitedResponseText` / `sendJson` 与体积上限；`timingSafeEquals` | 不依赖其它 host 模块 |
| `src/runtime/extension-host-process.ts` | （H2）端口、nonce、进程组、启动探测、空闲回收、熔断与并行关闭。宜抽成协作类（例如进程管理器），由服务持有 `records` / `processes` / 超时选项等依赖，而不是把私有方法留在 facade 再转发一层 | → http-io（读 `/health` 正文）；不 import authoring、不 import sanitize 的业务策略 |
| `src/runtime/extension-host.ts`（facade） | （H5）`ExtensionHostService`、公开类型、reminder 扩展、Registry 同步、Host HTTP 路由装配、生命周期与 invoke\*。再导出（H1）–（H4）的公开符号；薄装配：构造 `SecretRefStore` / 进程管理器并注入 bindings | → 上述四个内部模块 |

建议的自研文件：

| 拟议文件 | 搬走什么 | 依赖方向 |
| --- | --- | --- |
| `src/runtime/extension-authoring-paths.ts` | （A1）限额常量、id / 相对路径 / 越界 / 符号链接、`builtinIdConflictError` | 不依赖其它 authoring 模块 |
| `src/runtime/extension-authoring-cmd.ts` | （A3）`scrubProcessEnv`、`runCommandWithTimeout`、语法 / npm / git 超时常量 | → `domain/mcp-secrets.ts`；被 git clone 与服务使用 |
| `src/runtime/extension-authoring-git.ts` | （A2）三个 `validateGit*`、`GitCloneRunner` / `DnsLookupFn`、`defaultGitCloneRunner`、`InstallFromGitInput` | → `plugins/net-guard.ts`（允许清单在拆分批改指向）、→ cmd |
| `src/runtime/extension-authoring-fs.ts` | （A4）列举 / 复制 / 体积 / 原子交换、备份上限与克隆体积上限 | 可不依赖 git；服务与 clone 后体检使用 `directoryBytes` |
| `src/runtime/extension-authoring.ts`（facade） | （A5）`ExtensionAuthoringService` 与全部 Input/Result 类型再导出、`validateDirectory` / `inspect` / `saveDraft` / `testDraft` / `applyDraft` / `rollback` / `manage` / `install*`。薄装配：注入 `host`、`gitCloneRunner`、`dnsLookup` | → 上述四个内部模块，以及 **value** `./extension-host.js` |

**必须留在 facade 的：** 两个 `*Service` 类、今日已导出的全部公开符号（含目前没有外部导入的类型与常量）、构造函数与 `start` 装配语义、`ExtensionHostService` 的公开字段（`db` / `secretRefs` / 目录）。`handleHostRequest` 与 `testDraft` 因为要紧耦合服务状态，第一刀可以留在 facade，不必为了文件数再拆一刀 HTTP 路由器。

**调用方 import 路径：保持不变。** 现有产品与测试都从 `../runtime/extension-host.js`、`../runtime/extension-authoring.js`（或 `src/runtime/...`）导入。优先 facade 再导出。没有理由让 `routes/`、`platform.ts`、`platform-boot.ts`、`platform-services.ts`、`services.ts` 或测试改去深路径。若有人主张必须改路径，需要先列出第 1 节全部引用方并单独论证；本文不建议那样做。

`threads.ts` / `plugins/extensions-mgmt.ts` 本来就不 import 这两个文件，拆分不应迫使它们改为深路径。

## 4. 风险与不做

- **循环依赖。** 只允许 `extension-authoring*` → `extension-host*`。宿主内部模块不要 import 自研模块。`testDraft` 对 `ExtensionHostService` 的再构造必须继续走 facade 或宿主内部类型，不能把临时宿主装配搬进宿主模块再回调自研。
- **测试语义。** 上表里的测试直接 `new` 服务、注入 `gitCloneRunner` / 密钥函数 / 短超时，并断言 nonce、熔断、safeMode、git 拒绝规则、草稿与卡片路径。拆分不得改这些断言所锁的行为，也不得把静态 / 动态导入改成深路径「图省事」。
- **安全边界不得放宽。** 至少包括：`SecretRefStore` 的单次消费、TTL 与 `(botId, extId, cardId)` 绑定，卡片 secret 只按服务器 schema 拦截；Host Bearer 的 timing-safe 比对；`/health` nonce（不回显即失败，不匹配则换端口换 token）；子进程环境清洗与入口文件不得越出扩展目录；git URL/ref/subpath 校验、DNS 钉死、克隆体积上限、禁用 hooks / symlink / 凭据 / SSH；路径越界与符号链接拒绝；`PI_BOT_SAFE_MODE=1` 覆盖 `testDraft`；导入默认不启用。
- **不要把 host 和 authoring 合成一个包**，也不要新建共同的 `src/runtime/extensions/` 把两边揉在一起。
- **不要顺手收缩 `PluginServices`**，不要改剩余分层允许清单。今日清单里是整文件路径 `runtime/extension-host.ts → plugins/external-content.ts` 与 `runtime/extension-authoring.ts → plugins/net-guard.ts`；拆分批必须把条目改到真正 import 的新文件，那是拆分批的事，不是本批、也不是「先收一刀允许清单」。
- **不要改** ci.yml、`BACKUP_TARGETS`、可见状态用词、DDL / schema、`markdownRuntime`，也不要改 `docs/specs/entropy-governance.md` 正文。

## 5. 下一批拆分的 Deletion Test

每一刀都要能回答「原文件里对应实现是不是已经不在了」，而不是多一层转发。

1. **整块搬走，而不是包一层。** 每个新文件必须包含从原文件删掉的那一整块实现（函数体、类体、所属常量）。原文件若仍出现同名函数，只允许 `export { SecretRefStore, EXT_NONCE_ENV, ... } from './extension-host-secrets.js'` 这种再导出，或构造函数里 `this.secretRefs = new SecretRefStore(...)`、`this.processes = new ProcessManager(...)` 这种薄装配。禁止「facade 方法里再调一发已搬走的原实现」或「新文件 import 旧文件做转发」。
2. **facade 只剩再导出 + 薄装配。** `extension-host.ts` / `extension-authoring.ts` 路径与文件名不变；允许保留服务类本体（H5 / A5）直到它也瘦到可维护。服务类若仍很大，可以第二刀再拆 Host HTTP，但第一刀至少要让（H1）–（H4）与（A1）–（A4）从原文件消失。
3. **公开导出集合不变。** 第 1 节表格里的每一个导出（包括当前没有外部导入的类型和常量）都必须仍可从原路径 import。用 `tsc` 与现有测试的导入语句作门禁，不要靠「搜一下没用就删」。
4. **行为不变。** 现有扩展测试（第 1 节清单）加全量 `npm run check` 必须仍绿。至少抽查：`SecretRefStore` 单测、nonce 抢占 / 旧式扩展失败、`validateGit*` 用例、`testDraft` 在 safeMode 下被拒、导入默认不启用、进程组关闭。
5. **允许清单与层扫描一并改。** 拆分 PR 里更新 `scripts/check-import-layers.mjs` 的两条路径，使它们指向真正 import `external-content` / `net-guard` 的新文件；不要为了过门禁把 import 留在 facade 当幌子。
6. **调用方路径不变。** `git grep` 产品代码与测试里不应新出现 `extension-host-secrets.js` 这类深路径（内部模块互相引用除外）。若出现，先改回 facade。
