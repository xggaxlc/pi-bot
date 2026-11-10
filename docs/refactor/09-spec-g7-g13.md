# G-1a / G-7 / G-8 / G-10b / G-11 / G-13 · 实施规格

> 基线 `origin/master` @ `0b73c9f`。行号以这棵树为准；[09-gaps.md](09-gaps.md) 里的行号已经漂了，不要照抄。
> 本篇只定这六项。不改代码、不新编号。C9-2（每日预算）维持 09 的「先不做」。
> [00-overview.md](00-overview.md) Phase 2 表的验收仍指向 09 §2。本篇是实施规格，不改那张表。

## 0. 结论

| 实现 | 项 | 为什么 |
|---|---|---|
| 单独 PR | G-1a | 只动闸门，要能单独 revert |
| **跟 C1-f2，不单独开 PR** | G-7 | 日汇总挂在「一次 run 结束」。今天 `cost` 写在三张即将删除的表上 |
| 单独 PR | G-8 | 只动 `bot.yaml` 和建会话。不改已有会话的 `pi.agent` |
| 单独 PR | G-10b | 一篇 ops 说明 + 一个默认值快照。没有运行时行为 |
| **跟 C1-i，不单独开 PR** | G-11 | 绑定点是拆出来的 Service 入口。同一 PR 两个提交 |
| **单独 PR（不跟 W-c0）** | G-13 | 页面用 W-c0 已经渲染出来的那份。W-c0 已合并（PR #103），没有可挂的未合并单 |

G-13 不要塞进「下一个前端 PR」。浏览器起不来和渲染测试失败必须能分开 revert。

## 1. G-1a DNS rebinding（单独 PR）

**和 D132 不是同一件事。** D132（[decisions-history.md](../archive/decisions-history.md)）的 `writeGuard`（`src/routes/write-guard.ts:80-91`，挂在 `src/server.ts:57`）只看写请求：`Origin` 的 host:port 与 `Host` 一致就放行。rebinding 之后这两个头都是攻击者的域名，比较是通过的。GET（含 `/api/events`）根本不进这道闸。Origin 闸门防的是「另一个网站」，Host 白名单防的是「这个名字我们认不认」。

**改哪个文件。** `src/routes/write-guard.ts` 加 `hostGuard`；`src/server.ts:57` 在写闸门**之前**挂到 `*`。不要塞进 `writeGuard` 的写方法分支，否则 GET 仍裸奔。`src/cli/status.ts:70` 的探活 URL 不用改（它已经是 `127.0.0.1`）。

**改成什么。** `Host`（没有则看 `:authority`）先按 `normalizeHost` 的规则丢掉带路径、空白、userinfo 的值（`:41-48`）。然后只放行：

- `net.isIP` 认的字面量（IPv6 去掉方括号再认）。十进制、十六进制的「假 IP」不是字面量，拒绝。端口不参与比较。
- `localhost` 与 `*.localhost`（大小写不敏感）。
- `PI_BOT_ALLOWED_HOSTS` 里的主机名。逗号或空白分隔，**不要 scheme、不要端口、不要通配**。带 `https://` 的项告警后丢弃，不要悄悄剥掉。非法项的处理同 `parseAllowedOrigins`（`:52-62`）。空 = 只有上面两条。

失败：`421`，`{ code: 'misdirected_host' }`。正文不列出白名单，也不回显 `Host`。**不读** `X-Forwarded-Host` / `X-Forwarded-For`：攻击者自己就能带。反代若把外部主机名原样写成 `Host`，把那个名字配进环境变量；若反代把 `Host` 改写成上游 IP，字面量规则已经盖住。

**默认值与迁移。** 没有 `settings.yaml` / `bot.yaml` 字段。环境变量在进程启动时解析一次，改完要重启（与 `PI_BOT_ALLOWED_ORIGINS` 相同）。升级须知写一句：用 IP、`localhost`、`127.0.0.1` 打开的人不用做事；用 MagicDNS 或反代主机名打开的人，**升级前**设 `PI_BOT_ALLOWED_HOSTS`，否则那些请求变 421。名单为空时启动打一行 info，每个请求不打。

**挡得住：** 经典 rebinding。页面来自攻击者域名，DNS 再指到本机，浏览器认为仍是同源，`Origin` 与 `Host` 都是该域名。该域名不在名单里，写和 GET 都是 421，读 `/api/events` 也读不到。

**挡不住：** 名单里那个名字自己的 DNS 被抢走（操作者把攻击者域名写进了名单，或名单上的名字被污染）——这就是「同源下还剩的重绑定窗口」，只存在于已放行的名字；局域网直接打 IP（G-1b）；不带 `Origin` 的 curl（G-1c）；已经用允许的 IP 打开的合法页面。没有「先解析通过、连接时再解析」的窗口：我们是被连接的一方，只认 `Host` 字符串。

**验证。** 单测直接调 `hostGuard`。现有 `test/server-write-guard.test.ts:13` 在 import `server` 之前把夹具主机名 `bot-host.example.ts.net` 写进 `PI_BOT_ALLOWED_HOSTS`，否则那些用例会从 200 变成 421。这是夹具，不是放宽默认。下表的「不是 421」只表示过了 Host 闸；写请求仍要过 Origin 闸。

| Host | 转发头 | 结果 |
|---|---|---|
| `192.0.2.10`、`192.0.2.10:3210`、`[2001:db8::1]:3210` | 无 | 不是 421 |
| `localhost`、`localhost:3210` | 无 | 不是 421 |
| `bot-host.example.ts.net:8443`（未配置） | 无 | 421。端口不改变名字是否在名单里 |
| `evil.example` | `X-Forwarded-Host: 127.0.0.1` | 421 |
| `127.0.0.1:3210` | `X-Forwarded-Host: evil.example` | 不是 421 |
| 缺 Host | 无 | 421 |

同一 Host 下 GET `/health` 与 POST `/api/bots` 同进同出。`http://127.0.0.1/health` 仍是 200。

**回滚。** revert 这一个 PR。没有配置、没有表。环境变量留着也没人读。

## 2. G-7 用量（跟 C1-f2，不单独开 PR）

**从哪来。** 助手消息上的 `usage`（已安装的 pi-ai 1.5.0，`dist/types.d.ts` 的 `Usage`）。pi-durable 按会话累进 `pi.usage`（`UsageDoc`，键 `provider/modelId`，压缩调用也在里面）。不要扫转录自己加。今天能看到的花费只有工单、分身、定时运行行上的 `cost`；定时那条是把 `usage.cost.total` 加总（`src/runtime/scheduler.ts:180-183`）。DM 没有这列。

**口径。** 上下文环是 `input + cacheRead + cacheWrite`（`src/runtime/live-view.ts:221-223`，注释 `:198`、`:246`），表示这一次塞进窗口的 prompt，不是消耗。用量「总 token」是 `input + output + cacheRead + cacheWrite`，与 pi-ai 的 `totalTokens` 同式。`cacheRead` / `cacheWrite` 不要再加进 `input`。`reasoning` 已含在 `output` 里，不加第二次。`cacheWrite1h` 已含在 `cacheWrite` 里。命中比例 = `cacheRead / (input + cacheRead + cacheWrite)`，分母 0 则空，不要写成 0%。`pi.usage.tools` 不进表。`cost` 用 `usage.cost.total`（供应商实报优先，否则目录估价）；这一天只要有一笔不是实报，`estimated=1`。

**存哪。** `bot.db` 新表，不放 `runtime.db`：

```sql
CREATE TABLE usage_daily (
  day TEXT NOT NULL, bot_id TEXT NOT NULL, model TEXT NOT NULL,
  input INTEGER NOT NULL, output INTEGER NOT NULL,
  cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
  cost REAL NOT NULL, calls INTEGER NOT NULL, estimated INTEGER NOT NULL,
  PRIMARY KEY (day, bot_id, model)
);
```

`day` 是 `YYYY-MM-DD`，按 `resolveDefaultTimezone()`（`src/domain/cron.ts:79`，进程时区，取不到就是 UTC）切。API 带回这个时区名。改时区不重分旧行。不回填历史。不建逐次明细。

**谁写。** 一次 run 结束时取该会话 `UsageDoc` 的前后差，加进今天的行。差量为负或对不上就记日志并跳过这一笔，不要把整天加爆。DM 没有工单行，不能只挂在 `work_items.cost` 上。C1-f2 之后工单 / 分身 / 定时的 `cost` 只写 `work_items` 一列（[01-spec-workitems-migration.md](01-spec-workitems-migration.md) 的 `cost REAL`）。日表放在**同一个 PR 的后一个提交**，挂到那时唯一的 run 结束点，再加 DM。不写进迁移函数。步骤 7（DROP 旧表）之前，没有这张表也必须能启动。

**UI。** 本篇不做，Phase 3 再说。`GET /api/usage?from&to` 返回行，默认最近 7 天，闭区间，带 `timezone`。读失败用固定 `code`，不要把 SQLite 原文给前端（G-16 的教训）。设置不加 tab。[07-web.md](07-web.md) 的「上下文用量」是环，进开发者视图；禁止和日表画在同一个组件里。预算和超限排队都不做。

**接口形状。** `GET /api/usage` 返回 `{ timezone, rows }`。每行是表里的列，再加上由这些列算出来的 `totalTokens` 和 `cacheHitRatio`，算完不落库，避免两套数字。`from` / `to` 非法或 `from > to` 是 400。不要按 Bot 过滤成另一条路由：调用方拿到行之后自己加。

**验证。** 脚本化模型两轮：第二轮的 `cacheRead` 进日表，也进比例的分子；环的单测仍是三数相加，不含 `output`。DM 与一条定时运行各有行，`calls` 是助手响应次数不是会话数。中间发生压缩时，差量里要有它。同一 run 写两次（重放）不得把差量再加一遍：以 run 的 entry 范围为界，或记下这次已经入账的 entry id。

**回滚。** 只 revert 这一个提交，然后 `DROP TABLE usage_daily`。`work_items.cost` 不动。旧代码不读这张表。

## 3. G-8 备用模型（单独 PR）

**什么时候切。** 底座先重试：`DEFAULT_RETRY_POLICY` 开着、最多 3 次、间隔从 2 秒起（pi-durable `harness/agent.js`）。我们只看重试耗尽后的 `model_error`。判定用 pi-ai 的 `isRetryableAssistantError`（`generation.js:627` 已经在用）。不要再包一层自己的重试循环。

- 切：429 / 500 / 502 / 503 / 504 / 520 / 524，以及过载、超时、连接失败。
- 同一 provider 不切：`insufficient_quota`、`billing`、`quota exceeded`。换模型还是那把钥匙。
- 备用模型换了 provider 时，配额也算可切。
- 永不切：401 / 403、`no_model`、`turn_limit`、上下文溢出、用户中止。

**不许改已经有上下文的会话。** 模型与思考档在 `applyThread` → `configure` 时写进 `pi.agent`（`src/runtime/threads.ts:291`，选择在 `:145-153`）。`ensureAgentChange`（`:326`）故意不刷新这两项。启动回填也不碰，免得改掉旧会话的模型（`:468`）。失败时底座先 `appendAssistant` 再标 `model_error`（`generation.js:635` 然后 `:647`），等失败后再换，转录里已经有主模型的一条。thoughtSignature、思考档钳制（`effectiveThinkingLevel`，`:172`）和窗口都会对不上。pi-ai 对 Anthropic 的输出中途 fallback 是直接抛错。所以不存在「本轮换模型接着答」。

**改哪个文件。** `src/domain/types.ts` 的 `BotConfig`（`model` 在 `:37`）加可选 `fallbackModel`，形状与 `ModelRef` 相同。`src/domain/store.ts:76` 的 `BOT_FIELDS` 加上它；`getBot`（`:243`）读出来；每一处 `writeYaml` 都要带上，否则任意一次保存会把键丢掉。`threads.ts` 的 `applyThread` 是唯一换模型的地方。

**改成什么。** 没有这个键 = 不启用。旧文件不改写。进程内一个标记：「主模型宕了」，合格的 `model_error` 之后置上，10 分钟或主模型下一次成功后清除。只活在内存里，重启即没，不进 `bot.db`。

`applyThread` 看到标记，这次 `configure` 就用备用模型，思考档按备用模型重钳，不回写 `bot.yaml`。新工单、`createTaskWorkerConversation`（`platform.ts:751`）、定时任务每次新建的 worker（`scheduler.ts:1020` 一带）因此生在备用模型上，并写一条 `app.note`：`主模型不可用，这个会话用 <provider>/<modelId>。` 已有的 DM 和已有工单会话保持原模型，文案仍是 `failureCopy` 的「模型服务出错：…」（`src/runtime/turn-limit.ts` 的 `PROVIDER_ERROR_REASON` 支）。备用也失败就停，不换第三个，也不把这条新会话改回主模型。

**标记怎么走。** 一个进程一份，键是 Bot id，不要全局一个开关（别的 Bot 没坏）。置上之后只影响下一次 `applyThread`。不要在失败的那次 run 里面 `configure`。主模型下一次成功指的是：仍然绑在主模型上的会话（老 DM）跑完一轮并产出了正常助手消息。备用会话的成功不算，否则标记会被备用自己清掉。

**验证。**

- 无 `fallbackModel` 时与现在一致，`bot.yaml` 不多这个键。
- 新会话 + 主模型 503：`pi.agent.model` 是备用，思考档是钳过的值，时间线有那一句。
- 已有一条助手消息的会话 + 503：模型不变，没有这句 note，`failure_reason` 仍是 `provider_error`。
- 同 provider 的配额文案不置标记；401 不置。
- 备用也 503：只有一句 note，没有第三次切换。
- 保存 Bot 别的字段之后 `fallbackModel` 还在。
- 老 DM 在主模型上成功一轮之后，再建的会话回到主模型。

**回滚。** revert。旧代码读 yaml 时忽略未知键；下一次按 `BOT_FIELDS` 保存会丢掉 `fallbackModel`。没有表。内存标记随进程消失。

## 4. G-10b 依赖大版本（单独 PR）

实现是新文件 `docs/ops/upgrade-deps.md`（本篇不链接它，它还不存在）加一个快照脚本。不改 `package.json` 里的版本号。

**`npm outdated`（根目录和 `web/` 分开跑）：**

- **必须：** `npm audit` 有可用修复的 high / critical，且修复落在已经接受的 semver 范围内。
- **可选：** 非底座的 minor / patch，changelog 没有不兼容项（hono、sharp、yaml、tsx、web 的 react 栈）。
- **不升：** 任何 major，除非这篇 ops 里写了原因。
- **不升：** web 的 TypeScript 维持 5、根目录维持 7，不要顺手拉齐。
- **不升：** 底座一次一起看，不单升一个。名单是 `package.json` 里的 `@earendil-works/pi-ai`、`pi-durable`、`pi-coding-agent`、`pi-env`、`pi-schema`、`chord`，现在都是 `^1.5.0`。

`outdated` 只是清单。某一行出现在「必须」里，也不等于这周就要升：先过下面的红线。

**底座红线。** 改 lockfile 之前先读 `.d.ts` diff，至少：`pi-durable` 的 `HarnessSettings`、`RunFailureReason`、`ConversationRetryPolicy`；`pi-ai` 的 `Usage` 和 `utils/retry.d.ts`。代码注释里引用的行号在同一个 PR 改掉。任务定义的 version 变了，就走 00 已有的 `migrate()` 演练（停机、在途检查、两份库备份），不要另写一套升级器。

**现有门禁不够。** `npm test`、`npm run check:web`、`npm run prompt:snapshot`（不要 `--update`，除非提示词是有意改的）能抓住提示词和工具 schema。抓不住底座默认值。`platform.ts` 的 `settings()`（约 `:430`）只覆盖了 `toolExecution`、`afterFailedRun` 和压缩。重试次数、压缩的 `reserveTokens` 用的是底座默认（今天是 3 次 / 2 秒，以及 `reserveTokens: 16384`）。默认一变，快照和全量测试都可以仍是绿的，压缩时机和失败体感已经变了。

**补什么。** `scripts/check-harness-defaults.mjs` 把 `DEFAULT_RETRY_POLICY`、`DEFAULT_COMPACTION_POLICY`、`DEFAULT_RESTART_LIMIT` 与 `test/__snapshots__/harness-defaults.json` 对拍，不一致就失败。快照只存这三个导出的 JSON，不要把整份 `.d.ts` 拷进去。更新快照的 PR 要写明哪一项变了、要不要在 `settings()` 里钉死。脚本挂进本地的 `npm test` 之前那一步即可，不必单独上 CI。

**升级当天的顺序。**

1. 读 `.d.ts` diff 和上游 changelog。
2. 再改 lockfile。
3. 默认值快照。
4. `npm test`。
5. `npm run typecheck`。
6. `npm run check:web`。
7. `npm run prompt:snapshot`。

有一个红就不合。提示词快照的 diff 若不是这次要的，把 lockfile 退回去，不要用 `--update` 把漂移收进仓库。

**回滚。** 依赖 PR revert lockfile。带了任务版本迁移时，回滚仍是 00 的「恢复两份库 + 装回旧版本」。

## 5. G-11 日志关联（跟 C1-i，不单独开 PR）

**字段。** `botId`、`conversationId`、`taskId`、`traceId`。没有就不出现，不要写空串。有任务 id 时 `traceId` 就用它；否则一条 HTTP 请求一个 `randomBytes(4)` 的 hex。不另造追踪系统。

**改哪个文件。** `src/log.ts` 的 `emit`（`:7-10`）读 `AsyncLocalStorage`。新增 `runWithLogContext`，与外层合并而不是覆盖掉没传来的键。24 处 `createLogger` 一个都不改。显式加参数能穿过底座的阶段恢复，但要改全部调用，本项不付。

**ALS 的代价。** 底座阶段在新 tick 上恢复，HTTP 中间件放进存储的上下文到不了模型调用。绑定必须在我们自己的每个阶段开头再进一次。这些入口要等 C1-i 落到 `ConversationService` / `CollabService`（[01-bot-session-collab.md](01-bot-session-collab.md)）。提前包在 `platform.ts` 上，搬家时还得再挪。所以跟 C1-i，不单独开。

提交 2 要包的入口就这几个，多一个都不包：

- 用户发消息、停这一轮（今天在 `platform.ts` 的发送 / `abortThread`）。
- 工单的 open / run / report（`src/runtime/assignment.ts` 的阶段函数）。
- 定时运行的 open（`scheduler.ts` 建 worker 的那一相）。
- HTTP 中间件只放 `traceId`，不放 bot。闸门日志因此没有会话字段。

**同一 PR 两个提交。** 提交 1 纯搬移，方法清单 diff 为空，这是 C1-i 的验收。提交 2 只动 `log.ts`、`src/cli/index.ts`、`src/cli/logs.ts`，以及那几个 Service 入口的包裹。不要夹进搬家 diff。

**格式与量。** 默认仍是 `[时间] LEVEL scope: message`，上下文字段利用 `emit` 已经会拼上的那段 JSON，例如后面跟 `{"botId":"pi-bot","conversationId":"42","traceId":"42"}`。`extra` 是 `Error` 或字符串时跟在 JSON 后面，不要揉进同一个对象（请求配置上可能有钥匙）。`extra` 已经是普通对象时，上下文键先放，同名键以调用方传入的为准。`PI_BOT_LOG_FORMAT=json` 才把整行换成一个对象 `{time,level,scope,message,...ids}`；其它值当没设。不新增 info 行，不用量、不打提示词、不打工具正文。一天的行数应当和现在同一量级，只是每行长了一截。

**过滤。** `pi-bot logs` 今天没有 `--work`（解析在 `src/cli/index.ts:132`，读文件在 `src/cli/logs.ts`）。加上 `--work <id>`，只匹配 JSON 里的 `"taskId"` 或 `"conversationId"` 整段，不把整行当子串。生产若走 journald，这个旗标够不着：`locateLogFile` 本来也找不到 journal。本项不接 `journalctl`。

**验证。**

- 用户发一条消息时，既有的那行日志带 `botId` 和 `conversationId`。
- Host 闸门的拒绝日志不带这两个字段（请求还没有会话）。
- 未设置 `PI_BOT_LOG_FORMAT` 时行首仍是 `[时间] LEVEL`。
- `--work` 能滤出该会话。
- `--work` 滤不出「正文里只是提到这个 id」的行。
- `extra` 为 `Error` 时，栈还在，但 JSON 里没有 `request` 或钥匙字段。

**回滚。** revert 提交 2。没有表。旧行照旧能读。

## 6. G-13 浏览器冒烟（单独 PR）

**跑什么。** 临时数据目录，端口选一个没人听的（避开 3210 生产、3211 dev、3212 QA）。模型用与 `test/fixtures/dialog-race-child.mts` 同类的脚本化 HTTP，固定回复 `smoke-ok`，不调真实厂商、不读本机钥匙。打开首页，标题是 `Pi-Bot`（`web/index.html`）。在 `#chat-input`（`web/src/components/Composer.tsx`）送出一条消息。20 秒内页面正文出现 `smoke-ok`。

不测派工单、工作卡、全部停止。那三件是别的 PR。W-c0 的 `react-dom/server` 继续负责卡片长什么样。本项只证明浏览器里真的走通了一次发送。09 里「派一个后台任务 → 全部停止」那条不在这里做：全部停止还没落地，冒烟会红在别人的活上。

「看卡片」在本项里就是助手那条回复出现在时间线上，不是工作卡组件。

工作卡的两种形态已经由 `test/web-render-workcard.test.ts` 钉住。不要为了冒烟去点「全部停止」。

**用什么。** 本机 `google-chrome` 或 `chromium`：`--headless=new --disable-gpu --remote-debugging-port=0`。Node 用 CDP 建页、`Input.insertText`、回车，然后轮询 DOM。

**不加 Playwright。** 通过条件是一个选择器加一个字符串。Playwright 要多一个浏览器下载和一份 devDependency，CI 还得缓存它。W-c0 已经定过渲染测试不添依赖。以后若要测拖拽、下载、多标签，再单独立项论证，不要借这次冒烟把依赖引进来。

**不进 CI，也不进 pre-push。** Actions 额度不稳；00 的 P-a 已经把「CI 挂了本地脚本还在」写成前提。pre-push 今天只跑 `check:web`（`.githooks/pre-push`）。加上浏览器会让没装 Chrome 的 worktree 推不上去。新脚本 `npm run smoke:web`：找不到浏览器就退出码 2，并打印「未找到 Chrome/Chromium」。发版前人跑一次。不写 git 钩子，不改 `ci.yml`。

**步骤。** 脚本自己选端口：从高位任意绑一个再关掉，不要写死 3213。先起脚本化模型，再起 pi-bot（`PI_BOT_DATA` 指向 `mkdtemp`，`PI_BOT_PORT` 用刚选的端口）。等 `/health` 200 再开浏览器。发完看到 `smoke-ok` 就把浏览器、pi-bot、脚本化模型三个进程都结束。`try/finally` 里杀，不要只在成功路径杀。

**通过判据。**

- `/health` 为 200，并且是在打开浏览器之前。
- 页面上有 `#chat-input`。
- 发送后 20 秒内出现 `smoke-ok`。
- 脚本退出码 0，临时目录删掉。
- 超时、页面未捕获异常、健康检查失败：退出码 1。
- 三个子进程在 `finally` 里都已退出，端口可以立刻再绑。
- 不把截图提交进仓库。
- 找不到浏览器是退出码 2，不是失败。发版清单里把 2 当成没跑，不要当成绿。

**回滚。** revert。没有新依赖，没有数据。CI 里没有人调用它。

## 7. 待拍板

没有。不新编号。三件容易被当成还没定，这里写死：主机名默认不放行（要放行就防不住 rebinding）；已有上下文的会话不自动换模型；冒烟不进 CI、也不进 pre-push。
