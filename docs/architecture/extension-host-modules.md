# Feature Extensions 内部模块图（`extension-host` / `extension-authoring`）

`src/runtime/extension-host.ts` 和 `src/runtime/extension-authoring.ts` 仍是对外 facade：公开导出集合与调用方 import 路径不变。第一刀已把（H1）–（H4）与（A1）–（A4）整块搬到同目录兄弟文件；第二刀再把 Host HTTP 路由搬到 `extension-host-http.ts`、把 `testDraft` 搬到 `extension-authoring-test.ts`。服务类本体（H5 / A5）仍留在 facade，公开 API 只留薄委托或再导出。

这两个模块仍然独立：宿主管运行时与进程，自研管草稿 / 检验 / 导入。不要合成一个包，也不要新建共同的 `src/runtime/extensions/`。只允许 `extension-authoring*` → `extension-host*`；宿主内部模块不要 import 自研模块。协议约定见 [`../../skills/plugin-author/references/host-protocol.md`](../../skills/plugin-author/references/host-protocol.md)；产品行为见 [`../specs/feature-extensions.md`](../specs/feature-extensions.md)。`Platform` 里的挂载位置见 [`backend-structure.md`](backend-structure.md)「`Platform` 的组成」。

## 1. 现状：公开导出与仓库内真实引用方

引用方按全仓库 `rg` 实查（含动态 `import()`、再导出、测试）。「产品代码」指 `src/`；测试单独列出。没有外部导入的导出符仍属公开 API，拆分后必须经 facade 再导出，不能当死代码删掉。

### 1.1 `src/runtime/extension-host.ts`

| 导出 | 种类 | 产品代码引用 | 测试引用 |
| --- | --- | --- | --- |
| `USER_EXTENSIONS_REMINDER_EXTENSION` | value 常量（`'user-extensions-reminders'`） | **无 TS 导入**。仅文件内 `buildReminderExtension()` 使用。`test/prompt-extract-finish.test.ts` 与 `test/extension-host-lifecycle.test.ts` 用字面量比较扩展名，不 import 该常量 | 无直接导入 |
| `EXT_NONCE_ENV` | value 常量（`'PI_BOT_EXT_NONCE'`） | **无 TS 导入**。facade 只从 `extension-host-process.ts` 再导出；写入子进程环境、以及拼启动失败改法，都在进程管理器里。技能文档与 Changelog 写的是环境变量名本身，不是这个导出 | 测试扩展的 `/health` 读 `process.env.PI_BOT_EXT_NONCE`，不 import 该常量 |
| `SecretRefStore` | value 类 | 无外部产品导入；`ExtensionHostService.secretRefs` 在类内构造。`invokeCardAction` / `POST /host/secrets/save` 走这个实例 | `test/extension-host-store-and-context.test.ts` **value** 动态导入，单测一次性、作用域绑定与 TTL |
| `ExtensionConversationContext` | type | `src/runtime/platform-boot.ts` **type-only** 导入，作为 `buildExtensionConversationContext()` 的返回类型。`ExtensionHostRuntimeBindings.conversationContextOf` 也用它 | 无直接导入；`test/extension-host-store-and-context.test.ts` 测的是 `platform-boot` 的 `buildExtensionConversationContext` |
| `ExtensionHostOptions` | type | **无外部导入**；只作构造函数参数（`platform.ts` 与各测试用对象字面量，靠结构类型） | 无直接导入 |
| `ExtensionHostRuntimeBindings` | type | **无外部导入**；`start(bindings)` 的参数类型。`platform.ts` 在 `start()` 里传入对象字面量 | 无直接导入 |
| `ExtensionHostService` | value 类 | **value**：`src/runtime/platform.ts`（构造并挂 `readonly extensionHost`）、`src/runtime/extension-authoring.ts`（`ExtensionAuthoringOptions.host`）、`src/runtime/extension-authoring-test.ts`（`testDraft` 里再 `new` 一只临时宿主）。**type-only**：`src/routes/extensions.ts`（`registerExtensions` 的 `hostProvider.extensionHost`） | value：见下方测试清单 |

未从本文件导入、但经 `Platform.extensionHost` 或注入的鸭子类型调用公开成员的产品代码：

- `src/runtime/platform.ts`：装配；`start({ registry, harness, botIdOf, botExists, whoIs, conversationContextOf })` / `stop()`；把 `toolRiskOf`、`onConversationReset`、`clearConversation`、`purgeBotData`、`db.getCard` / `getEntryTelemetry` / `recordEntryTelemetry` 接到协作依赖；把 `this.extensionHost` 作为 `userExtensions` 交给线程启动；用户消息路径调用 `closeCardsOnUserMessage`。
- `src/runtime/platform-boot.ts`：不 import 这个类；`userExtensions` 是鸭子类型（`runtimeExtensionsForBot` / `renderFrozenPromptForBot`），由 `platform.ts` 把宿主实例传进去。`buildExtensionConversationContext` 只 import 上下文 **类型**。
- `src/runtime/threads.ts`：同样不 import 本文件，经 `userExtensions` 调用上述两个方法。
- `src/routes/extensions.ts`：`listExtensions`、`isSafeMode`、`reload`、`getExtension`、`getLogs`、`getExtensionDir`、`extensionsDir`、`updateExtensionState`、`isBuiltinExtension`、`uninstallExtension`、`assertStateScopeAccess`、`db.getState` / `listState`、`invokeCardAction` / `invokePanelAction` / `invokeCommandAction`、`readInspectorPanelHtml`。
- `src/server.ts`：bootstrap 的 `listExtensions()`；`extensionHost.db.pruneRetention()`（保留策略）；会话卡片列表走 `db.listRecentCardsForConversation`。
- `src/runtime/maintenance.ts`：注释里指向 `extensionHost.db.pruneRetention()`，实现由 `server.ts` 注入。
- `src/runtime/extension-authoring.ts`：还调用 `isReservedBuiltinExtensionId`、`db.getRegistry` / `upsertRegistry`。`testDraft` 的实现在 `extension-authoring-test.ts`，对临时宿主调用 `probeExtension` 以及工具 / 卡片动作入口；facade 上只留薄委托。

直接导入本模块的测试：

| 文件 | 导入方式 | 符号 |
| --- | --- | --- |
| `test/extension-host-lifecycle.test.ts` | 动态 `import()` | `ExtensionHostService` |
| `test/extension-host-store-and-context.test.ts` | 动态 `import()` | `SecretRefStore`；另从 `platform-boot.js` 测 `buildExtensionConversationContext` |
| `test/extension-host-regressions-and-caps.test.ts` | 动态 `import()` | `ExtensionHostService` |
| `test/extensions-host-hardening.test.ts` | 动态 `import()` | `ExtensionHostService`（同文件也导入 authoring） |
| `test/extensions-review-hardening.test.ts` | 动态 `import()` | `ExtensionHostService` |
| `test/extensions-routes-and-cards.test.ts` | 动态 `import()` | `ExtensionHostService` |
| `test/extensions-phase3-authoring-and-routes.test.ts` | 经 phase3 harness 再导出（harness 内动态 `import()`） | `ExtensionHostService` |
| `test/extensions-phase3-frontend-and-regressions.test.ts` | 经 phase3 harness 再导出（harness 内动态 `import()`） | `ExtensionHostService` |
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
| `test/extensions-phase3-authoring-and-routes.test.ts` | 经 phase3 harness 再导出（harness 内动态 `import()`） | `ExtensionAuthoringService` |
| `test/extensions-routes-and-cards.test.ts` | 动态 `import()` | `ExtensionAuthoringService` |
| `test/extensions-host-hardening.test.ts` | 动态 `import()` | `ExtensionAuthoringService` |
| `test/extensions-authoring.test.ts` | 动态 `import()` | `ExtensionAuthoringService` |

### 1.3 现状依赖方向

```
platform.ts  ──value──►  ExtensionHostService          (./extension-host.ts)
             ──value──►  ExtensionAuthoringService     (./extension-authoring.ts)
                                                ──value──►  ExtensionHostService
platform-boot.ts  ─type─►  ExtensionConversationContext
routes/extensions.ts  ─type─►  两个 Service
platform-services.ts / services.ts  ─type─►  ExtensionAuthoringService
plugins/extensions-mgmt.ts  ──经 PluginServices──►  ExtensionAuthoringService（不 import 文件）
threads.ts / platform-boot.ts  ──经 userExtensions 鸭子类型──►  HostService 的两个方法

extension-host-sanitize.ts  ──value──►  domain/external-content.ts
extension-authoring-git.ts  ──value──►  domain/net-guard.ts
extension-host*  不 import  extension-authoring*
```

这一单向关系必须保住：`testDraft` 会再 `new ExtensionHostService`，宿主模块不能反向依赖自研模块。产品代码与测试继续从 facade 路径导入，不要改去兄弟文件的深路径。

## 2. 已落地的文件与职责

按现有函数 / 类 / 状态自然分组后的第二刀结果。下面列的是当前文件，不再用拆分前的行号。

### 2.1 宿主

| 文件 | 职责 |
| --- | --- |
| `src/runtime/extension-host-secrets.ts` | （H1）`SecretRefStore` 及其类型、TTL 常量。不依赖其它 host 模块。 |
| `src/runtime/extension-host-sanitize.ts` | （H4）配置 / reminder / LLM / card 清洗 helper（`sanitizeConfig*`、`appendReminderToMessage`、`sanitizeReminderText`、`sanitizeLlmBlocks`、`extractBlocksFromPanelState`、`isValidCardStatus` 及所属常量 / 正则），以及 `truncateLlmBlocksToBytes`（与同一批 `LlmBlock` 放在一起）。这里是对 `domain/external-content.ts` 的实际依赖点；facade 与 Host HTTP 协作类需要的 `wrapExternal` / `wrapLlmBlocks` / `neutralize*` / `sanitizeXmlAttr` / `isValidCardStatus` 都从此直导，不经 facade 转一手。`buildReminderExtension` **留在 facade**。 |
| `src/runtime/extension-host-http-io.ts` | （H3）`readJsonBody` / `readLimitedResponseText` / `sendJson` 与体积上限，以及 `timingSafeEquals`。只做底层 I/O，不承载路由。不依赖其它 host 模块。 |
| `src/runtime/extension-host-process.ts` | （H2）端口、nonce、进程组、启动探测、空闲回收、熔断与并行关闭。抽成 `ExtensionProcessManager` 协作类，由服务构造并注入 `records` / 超时 / `ensureHostServer` / `getHostPort` / `resolveConfig` 等依赖。自己导入 `domain/mcp-secrets.ts` 的 `isBlockedMcpProcessEnvVar` 做子进程环境清洗；可依赖 http-io，但不 import authoring，也不 import sanitize 的业务策略，更不与 `extension-host-http.ts` 互相 import。公开再导出 `EXT_NONCE_ENV`（写入子进程环境发生在这里）。 |
| `src/runtime/extension-host-http.ts` | Host HTTP 路由协作类 `ExtensionHostHttp`。搬走 `ensureHostServer`、`authenticateHostRequest`、`assertConversationAccess`、`assertStateScopeAccess`、`handleHostRequest`，以及服务器字段 `hostServer` / `hostServerPromise` / `hostPort`。走已有 http-io 与 sanitize；`db` / `events` / bindings / `listBotSecrets` / `secretRefs` / `saveBotSecret` / `resolveBotIdFallback` / token 查表经 deps 注入。不 import facade、process 或 authoring。 |
| `src/runtime/extension-host.ts`（facade） | （H5）`ExtensionHostService`、公开类型、`USER_EXTENSIONS_REMINDER_EXTENSION`、`buildReminderExtension`、Registry 同步、生命周期与 invoke*。再导出（H1）–（H4）的公开符号；薄装配：构造 `SecretRefStore` / `ExtensionHostHttp` / `ExtensionProcessManager`，把 process 的 `ensureHostServer` / `getHostPort` 指向协作类，把 token 查表注入 HTTP 协作类。`assertStateScopeAccess` 是转给协作类的薄委托（`GET /api/ext/:extId/state` 与 `/host/state` 共用同一份实现）；`handleHostRequest` 不在 facade 留包装器。`stop()` 请协作类关闭 loopback server。公开字段 `db` / `secretRefs` / `extensionsDir` / 可选 `builtinExtensionsDir` 仍挂在服务上。`resolveBotIdFallback` 仍留服务类（invoke* 也在用）。 |

要点（行为未改）：端口是 bind-close 再交给子进程；`/health` 必须回显启动 nonce，只认 HTTP 200 不够；nonce 不匹配就换端口 + 换 token，最多 squatting 重试 2 次；不回显的旧式扩展直接启动失败。子进程环境会清掉 `isBlockedMcpProcessEnvVar` 命中的键，再注入 `PI_BOT_EXT_*` / Host URL 与 token。`detached: true` 以便 `process.kill(-pid)` 收掉进程组。连续 3 次意外退出熔断为 `tripped` 并发 `notice`。`probeExtension` 仍是 facade 上对已运行进程做健康检查的公开入口，内部走进程管理器的 `ensureProcess`。

### 2.2 自研

| 文件 | 职责 |
| --- | --- |
| `src/runtime/extension-authoring-paths.ts` | （A1）限额常量、id / 相对路径 / 越界 / 符号链接、`builtinIdConflictError`、`assertSafeExtId`。不依赖其它 authoring 模块。 |
| `src/runtime/extension-authoring-cmd.ts` | （A3）`scrubProcessEnv`、`runCommandWithTimeout`、语法 / npm / git 超时常量。依赖 `domain/mcp-secrets.ts`。 |
| `src/runtime/extension-authoring-git.ts` | （A2）三个 `validateGit*`、`GitCloneRunner` / `DnsLookupFn`、`defaultGitCloneRunner`、`InstallFromGitInput`，以及 `resolveGitClonePins`（DNS 解析 + 拒内网，供 `installFromGit` 使用，让 facade 不必再 import `net-guard`）。依赖 `domain/net-guard.ts` 与 cmd。 |
| `src/runtime/extension-authoring-fs.ts` | （A4）列举 / 复制 / 体积 / 原子交换、备份上限与克隆体积上限，以及备份列举 / 活目录备份 / 草稿 id 列举。 |
| `src/runtime/extension-authoring-test.ts` | `testDraft` 实现本体，以及 `TestDraftToolCall` / `TestDraftCardAction` / `TestDraftInput` / `TestDraftResult`。value 导入 `./extension-host.js` 来 `new ExtensionHostService`（这是定案允许的方向；禁止反向依赖）。不 import 旧 authoring facade。 |
| `src/runtime/extension-authoring.ts`（facade） | （A5）`ExtensionAuthoringService` 与全部 Input/Result 类型（含从 fs / git / test 再导出的类型），以及 `validateDirectory` / `inspect` / `saveDraft` / `applyDraft` / `rollback` / `manage` / `install*`。`testDraft` 是注入 `host` / 草稿目录 / `validateDirectory` 的薄委托。薄装配：注入 `host`、`gitCloneRunner`、`dnsLookup`。继续 value 导入 `./extension-host.js`。 |

`validateDirectory` 里对 `manifest.json`、入口文件、inspector HTML 的符号链接与越界检查仍在服务方法上，但规则函数来自 paths。`testDraft` 在 `host.isSafeMode()` 时直接拒绝（临时宿主会以 `safeMode: false` 起，单靠宿主闸门不够）。导入默认不启用（同 id 升级沿用原开关）。

## 3. 模块之间的依赖方向

```
extension-host.ts
  → extension-host-secrets.ts        （无内部依赖）
  → extension-host-http-io.ts        （无内部依赖）
  → extension-host-sanitize.ts       → domain/external-content.ts
  → extension-host-process.ts        → domain/mcp-secrets.ts
                                     （不 import authoring / sanitize / http 路由）
  → extension-host-http.ts           → extension-host-http-io.ts
                                     → extension-host-sanitize.ts
                                     → extension-host-secrets.ts（类型）
                                     （不 import process / facade / authoring）

extension-authoring.ts
  → extension-authoring-paths.ts     （无内部依赖）
  → extension-authoring-cmd.ts       → domain/mcp-secrets.ts
  → extension-authoring-fs.ts
  → extension-authoring-git.ts       → domain/net-guard.ts
                                     → extension-authoring-cmd.ts
  → extension-authoring-test.ts      → extension-host.ts（value）
                                     → extension-authoring-cmd / fs / paths
  → extension-host.ts                （value）
```

不要新建与 facade 同名的目录（`extension-host.ts` 与 `extension-host/` 并存会让 ESM / TypeScript 解析含糊）。

**必须留在 facade 的：** 两个 `*Service` 类、今日已导出的全部公开符号（含目前没有外部导入的类型与常量）、构造函数与 `start` 装配语义、`ExtensionHostService` 的公开字段（`db` / `secretRefs` / 目录）。`assertStateScopeAccess` 与 `testDraft` 作为公开 API，服务类上只留薄委托；`handleHostRequest` 不再出现在 facade。

**调用方 import 路径保持不变。** 现有产品与测试都从 `../runtime/extension-host.js`、`../runtime/extension-authoring.js`（或 `src/runtime/...`）导入。

## 4. 风险与不做

- **循环依赖。** 只允许 `extension-authoring*` → `extension-host*`。宿主内部模块不要 import 自研模块。`testDraft` 对 `ExtensionHostService` 的再构造必须继续走 facade 或宿主内部类型，不能把临时宿主装配搬进宿主模块再回调自研。
- **测试语义。** 上表里的测试直接 `new` 服务、注入 `gitCloneRunner` / 密钥函数 / 短超时，并断言 nonce、熔断、safeMode、git 拒绝规则、草稿与卡片路径。拆分不得改这些断言所锁的行为，也不得把静态 / 动态导入改成深路径「图省事」。
- **安全边界不得放宽。** 至少包括：`SecretRefStore` 的单次消费、TTL 与 `(botId, extId, cardId)` 绑定，卡片 secret 只按服务器 schema 拦截；Host Bearer 的 timing-safe 比对；`/health` nonce（不回显即失败，不匹配则换端口换 token）；子进程环境清洗与入口文件不得越出扩展目录；git URL/ref/subpath 校验、DNS 钉死、克隆体积上限、禁用 hooks / symlink / 凭据 / SSH；路径越界与符号链接拒绝；`PI_BOT_SAFE_MODE=1` 覆盖 `testDraft`；导入默认不启用。
- **不要把 host 和 authoring 合成一个包**，也不要新建共同的 `src/runtime/extensions/` 把两边揉在一起。
- **不要顺手收缩 `PluginServices`**。当年拆 module 时改到真正 import 文件的边，现已落到 `runtime/extension-host-sanitize.ts → domain/external-content.ts`、`runtime/extension-authoring-git.ts → domain/net-guard.ts`。分层门禁已无允许清单；`runtime` 不得值导入 `plugins`、`db` 不得导入 `runtime`、`domain` 不得值导入 `plugins` 均为阻断规则且均为 0 边。
- **不要改** ci.yml、可见状态用词、DDL / schema、`markdownRuntime`，也不要改 `docs/specs/entropy-governance.md` 正文。`BACKUP_TARGETS` 已在第 36 批纳入 `memory.db`，本段不再冻结它。

## 5. 后续拆分的 Deletion Test

第一刀已经让（H1）–（H4）与（A1）–（A4）从两个 facade 消失；第二刀再让 Host HTTP 路由与 `testDraft` 的实现本体离开 facade。服务类本体仍在 facade。若再继续瘦服务类，每一刀都要能回答「原文件里对应实现是不是已经不在了」，而不是多一层转发。

1. **整块搬走，而不是包一层。** 每个新文件必须包含从原文件删掉的那一整块实现。原文件若仍出现同名函数，只允许 `export { ... } from './xxx.js'` 再导出，或构造函数里的薄装配。禁止「facade 方法里再调一发已搬走的原实现」或「新文件 import 旧文件做转发」。
2. **公开导出集合不变。** 第 1 节表格里的每一个导出都必须仍可从原 facade 路径 import。用 `tsc` 与现有测试的导入语句作门禁。
3. **行为不变。** 现有扩展测试加全量 `npm run check` 必须仍绿。至少抽查：`SecretRefStore` 单测、nonce 抢占 / 旧式扩展失败、`validateGit*` 用例、`testDraft` 在 safeMode 下被拒、导入默认不启用、进程组关闭。
4. **调用方路径不变。** `git grep` 产品代码与测试里不应新出现 `extension-host-secrets.js` 这类深路径（内部模块互相引用除外）。
