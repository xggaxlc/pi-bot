# 后端结构

路由层、设置注册表、插件边界，以及从 AGENTS 挪走的命令和构建约定。红线条款仍在仓库根 `AGENTS.md`。

## 栈

- 后端：Node + TypeScript（ESM），Hono，运行时是 `@earendil-works/pi-durable`（conversation / entry / task 语义）。
- 前端：`web/` 独立 package（Vite + React + Tailwind），构建产物输出到 `public/`（**不入库**）。
- 数据目录：`PI_BOT_DATA`，默认 `~/.pi-bot`。三库分工见 [`data-model.md`](data-model.md)。
- 端口：`PI_BOT_PORT`，默认 **3210**。开发实例不要用这个端口。

插件只提供工具和提示词段，不注册路由。路由模块不写业务：不补参数校验、不重排 `if`、不改 `await` 顺序。Service 之间的目标边界在 [`../refactor/00-overview.md`](../refactor/00-overview.md)（Collab → Memory/Env，Routine → Collab，不反向）；那是方案，不是已经拆完的现状。现状仍是 `Platform` 上的方法加 `src/routes/*`。

## 命令

AGENTS 只留交付门禁。其余命令原来在同一节：

```bash
npm run check                     # 门禁一条龙：typecheck + check:web + test
npm run typecheck                 # 只覆盖 src/，不覆盖 web/
npm run check:web                 # 前端 tsc --noEmit + vite build 到 /tmp/pi-bot-web-check + 生成并校验预压缩 .gz/.br
npm test                          # 全量单测（自动带 PI_BOT_TEST=1 物理隔离防护）
npm run prompt:snapshot           # 提示词黄金快照 + 长度预算（改提示词/工具描述后 `-- --update` 重生成）
npm run build:web                 # 生产构建，写 public/（只在生产发布链路用；验证构建走 check:web）
npm run dev                       # watch 模式（会成为 live 实例，慎用）
node bin/pi-bot.mjs status        # 查看运行时 PID 锁状态与探活
node bin/pi-bot.mjs doctor        # 系统诊断（Node 版本 / sharp 原生包 / 三库 / 端口占用）
node bin/pi-bot.mjs logs -f       # 追踪服务日志
```

**交付前 `npm run check` 必须全绿（至少 `typecheck` + `check:web`）。** 不要用 `build:web` 当检查：`emptyOutDir` 会清空 `public/`。

装依赖一律 `npm ci`。`npm install` 在 npm 11 上会把两个 `package-lock.json` 顶层的 `"version"` 从 `1.0.0` 刷成 `package.json` 的版本号，工作区变脏，生产目录的 ff-only 发布会失败。只有增删依赖才 `npm install <pkg>` 并提交 lock；bump 版本时顺手对齐两个 lock 的 `"version"`。不要在共用工作区里 `npm ci`：会拆掉别人正在跑的 `node_modules`。

## 路由层（`src/routes/*.ts`，D129）

- **一个域一个文件**，每个导出 `export function registerX(app: Hono, platform: Platform): void`（没有 `await` 就返回 `void`），`server.ts` 原位只留一行 `registerX(app, platform)` + 段 banner。
- **模块里只注册路由，不写业务逻辑**。加一条路由 = 在对应域模块里加，不要新建「大杂烩」文件。**路径 / 方法 / 状态码 / query 名 / 请求响应形状 / 错误文案一律不改**（拆分时的约束；新路由按新需求写，但不要顺便改旧的）。
- **共享 HTTP 工具放 `src/routes/http.ts`**（现为 `parseJsonBody`、`templateFailure`）。**路由模块不许 import `server.ts`**（会成环）；需要 `platform` 就从 `registerX` 的参数拿。
- **写请求闸门**（D132）：`src/routes/write-guard.ts` 在 `server.ts` 里于所有路由之前 `app.use`。写请求（POST/PUT/PATCH/DELETE）跨站 Origin → 403，带体但不是 `application/json` → 415。新增接受 multipart / 二进制体的接口，必须在 `MULTIPART_ROUTES` 登记；前端写请求一律走 `api()`（自带 JSON 头）。测试里的写请求带体时要带 `content-type: application/json`。额外允许的来源用环境变量 `PI_BOT_ALLOWED_ORIGINS`（逗号分隔的完整 origin，默认空）。
- `server.ts` 留着：`onError`、bootstrap、system（version / update-status / upgrade / models）、`GET /api/events`（SSE）、`app.route('/', createHealthRouter())`、两条 `app.use`、`serve()`、`shutdown`，以及**末尾的 `export { app, platform }`**（测试从 `../src/server.js` 拿它）；`parseJsonBody` 由 server.ts 再导出，外部 import 路径不变。
- 拆分史：Step 1 线程与消息（`threads.ts`）→ Step 2 Bot / 分组 / 模板 / 技能 / 环境 / 工作目录 → Step 3 settings / providers / mcp / tasks / schedules / approvals / audit / memory / plugins。搬家证明方法见 D129（方法+路径清单 diff 必须为空）。

## 设置

- 所有全局设置定义在 `src/domain/settings.ts` 的 `SETTINGS` 注册表（schema 驱动：`group/label/type/default/overridable/min/max`）。
- 分层：`global(settings.yaml) → bot(bot.yaml overrides) → 运行时`。**不存在 team 层**（D22/D23）：设置分层只有这三层；记忆作用域只有 `user` / `bot`。
- **压缩阈值是例外**：`global(compaction.triggerTokens，默认 400000) → 按模型(settings.yaml **顶层** `modelCompaction: { "<provider>/<modelId>": tokens }`) → 运行时 90% 窗口兜底`。**Bot 级不覆盖压缩**（模型可在会话内切换，per-bot 阈值会漂移，见 D14）。
- `modelCompaction` 与 `keys` 平级，**不要塞进 `keys` 子树**；读写走 `readModelCompaction()` / `writeModelCompaction()` / `triggerTokensForModel()`。
- **新增设置 = 加一条 spec**，不要在每个 UI 里手写字段。
- `src/domain/store.ts` 的 `BOT_FIELDS` 白名单必须包含 `overrides`，否则保存 Bot 会抹掉覆盖值。

## 插件边界

现在注入提示词的插件（`src/plugins/`）：

- `identity`：`soul` 段读 Bot 的 `SOUL.md`；`workspace-rules` 段在工作目录下依次找 `AGENTS.md`、`CLAUDE.md`，**取第一个非空文件整份注入**（`plugins/identity.ts`）。T-k 还没做：还不会按 `【必读】` 截断，也不会自动追加 `AGENTS.local.md`。所以挂在本仓库上的 Bot 今天仍会吃到整份 AGENTS。截断上线之后，红线章节必须全文留下，其余只留标题。
- `memory`：`memory-guide` 段。其中还有一句要求把通用坑写进旧版「已知坑」那一节（节号已经没了）。坑表现在在 [`pitfalls.md`](pitfalls.md)，AGENTS 只留索引。改插件正文会动提示词快照，本轮文档 PR 不动它。
- `skills`：技能索引。缓存见下一节。

路由不要调用插件的内部函数来绕过 Service。底座 API（pi-durable）不许猜：先读 `node_modules/@earendil-works/*/dist/**/*.d.ts`。曾经写过不存在的 `harness.submissionByRequest`，编译失败，live 崩溃，用户失联。

## 技能索引缓存（K-a）

`src/domain/skills-cache.ts`：`indexFor` / `catalogFor` 按根目录记住扫描结果。插件、`GET /api/skills/:botId` 与 platform 共用同一个 domain 层实例（不挂在 `Platform` 上）。校验键 = 根目录 `mtimeMs:size` + 根目录下每个条目 `SKILL.md` 的 `mtimeMs:size`（只 `statSync`，不 `readFile`）。**改索引逻辑（扫描规则、frontmatter 解析、根目录解析）必须同步改 `rootSignature`**，否则磁盘改动不会失效。`skill_read` 读正文不走缓存。基准：`npx tsx scripts/bench-skills.ts`（/tmp 造 80 个技能，冷/热 p50/p99）。

## 前端构建与静态资源

这些原来写在 AGENTS 的技术约定里（构建与静态资源），不是路由，但改错会让用户白屏：

- `web/vite.config.ts` 的 `emptyOutDir: true`：`public/` 必须只放构建产物（不要提交任何被跟踪文件）。`public/assets` 里的旧 hash 由它清掉。
- **前端构建产物必须带 `.gz` / `.br`，缺了构建就失败**（W-a）：`web/scripts/precompress.mjs <outDir>` 在 `vite build` 之后跑（`build:web` 和 `check:web` 都接了），对 `assets/*.js|css` 与 `index.html` 生成预压缩文件并校验齐全。`serveStatic({ precompressed: true })` 找不到 `.gz`/`.br` 时会**静默回退**到未压缩、不报错，所以校验只能放在构建里。脚本只认参数里的 outDir（不要硬编码 `../public`）；只校验不生成用 `--verify`。验证构建一律 `npm run check:web`（产物落 `/tmp`）。
- 安全区 padding：`.pt-safe` / `.pb-safe` 会覆盖同名方向 padding。与 `p-*` 共用时写成 `pt-[calc(1rem_+_env(safe-area-inset-top,0px))]`（`calc` 里 `+` 两侧必须有空格，Tailwind 用下划线转义）。
- 图片：客户端降采样到 2000px 内；**压完不比原图小就回退原图**；GIF 超限阻断不静默丢帧；服务端 sharp 兜底自动降采样至 2000px 盒内并剥离 EXIF。
- 前端测试不要写死 `../web/src`。import / 读源码 / 渲染走 `test/helpers/web.ts`：`importWeb()`、`readWebSource()`、`renderUi()`。目录一重排（W-f）写死的路径会整批 ENOENT。样例 `test/web-render.test.ts`。

## 远程主机密钥（D139）

`EnvironmentsPool.probe()` 的 `autoAccept` 默认 **false**。未知主机返回 409 `host_key_unknown` + sha256 指纹，只有用户点「我已核对，信任该主机」（`POST /api/environments/:id/accept`）才写 `ssh/known_hosts`。**不要为了少一步把默认值改回自动信任。** `environments.yaml` 里的 `hostKey` 只是审计/展示记录，**不是信任来源**（信任只看 `known_hosts`）。主机密钥**变化**永远不自动接受（409 `HostKeyChangedError`），换了机器就先 `forget` 再重新核对。

新机器点「测试连接」后「在线」圆点保持灰色是有意的：到服务器上 `ssh-keygen -lf <hostkey>.pub` 核对一致再点确认。`host_key_changed` 说明远端密钥真的变了，不是网络抖动。
